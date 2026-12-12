import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { hash } from '../../src/modules/authority/authority-policy';
import { enableCheckoutReview, productPurchase, productPurchaseTables, prepareProductCardApproval, revokeCheckoutReview, setProductCheckoutPaused } from '../../src/modules/commerce/product-purchase';
import { parseCrossmintCheckout } from '../../src/modules/commerce/crossmint';

const principal = {cardMemberId:randomUUID(),connectionId:randomUUID(),connectionGeneration:1};
const input = {requestId:randomUUID(),productUrl:'https://goods.example/products/art',productLabel:'Art',
  quantity:1,provider:'crossmint',currency:'USD',maximumMinor:'100',fulfillment:'digital'};
const ids = {providerProjectId:'test-project',providerUserId:'test-buyer',buyerProfileId:'test-profile'};
const account = () => ({...ids,serverKey:'sk_production_fixture'});
const now = () => Date.parse('2028-01-01T00:00:00Z');
const expiresAt = '2028-01-01T00:10:00Z';
function permit(draft: {checkoutId:string;binding:string}) {
  return {checkoutId:draft.checkoutId,binding:draft.binding,fee:'verified_unused_free_quota',feeCheckedAt:new Date(now()).toISOString(),expiresAt,
    target:{exactProductUrl:input.productUrl,verifiedUntil:expiresAt,enforcement:'guest_card_authorization_required_before_order',evidenceRef:'guest-checkout-test'}};
}
const paymentRequest = {type:'input_response',requestId:'pay_req',request:{expiresAt,interaction:{kind:'payment',purpose:'checkout_payment',
  method:'card',merchant:{url:'https://goods.example/checkout',countryCode:'US',name:'Goods'},
  amount:{kind:'exact',currency:'USD',value:'1.00',breakdown:[{kind:'item',quantity:'1',label:'Art',amount:'1.00'}]}}}};

it('binds the original intent to the stable member across credential rotation, and never calls a provider with an agent-supplied approval', async () => {
  const db = new DatabaseSync(':memory:');
  const transport = vi.fn(async () => Response.json({}));
  const options = {db,principal,input,action:'request' as const,online:true,paused:()=>false,account,transport,now};
  try {
    const draft = await productPurchase(options);
    expect(draft.status).toBe('awaiting_checkout_setup');
    expect((await productPurchase(options)).checkoutId).toBe(draft.checkoutId);
    await expect(productPurchase({...options,input:{...input,maximumMinor:'101'}})).rejects.toThrow('PRODUCT_REQUEST_CONFLICT');
    await expect(productPurchase({...options,input:{...input,approved:true}})).rejects.toThrow();
    const rotated = {...principal,connectionGeneration:2};
    const lookup = {...options,action:'status' as const,input:{requestId:input.requestId}};
    expect(await productPurchase({...lookup,principal:rotated})).toMatchObject({checkoutId:draft.checkoutId,binding:draft.binding});
    expect((await productPurchase({...options,principal:rotated})).checkoutId).toBe(draft.checkoutId);
    await expect(productPurchase({...lookup,principal:{...rotated,cardMemberId:randomUUID()}})).rejects.toThrow('PRODUCT_REQUEST_NOT_FOUND');
    expect(() => enableCheckoutReview(db,{...permit(draft),binding:'f'.repeat(64)},account())).toThrow('BINDING_CHANGED');
    expect(() => enableCheckoutReview(db,{...permit(draft),purpose:'unsupported'},account())).toThrow();
    enableCheckoutReview(db,permit(draft),account());
    expect((await productPurchase({...options,paused:()=>true})).status).toBe('checkout_paused');
    expect((await productPurchase({...options,online:false})).status).toBe('offline_draft');
    await expect(productPurchase({...options,account:()=>({...account(),providerProjectId:'other'})})).rejects.toThrow('BINDING_CHANGED');
    expect(transport).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('adopts a legacy connection-owned request without replacing its original binding', async () => {
  const db = new DatabaseSync(':memory:');
  const checkoutId = randomUUID();
  const owner = hash(principal);
  const binding = hash([owner,input]);
  try {
    productPurchaseTables(db);
    db.prepare('INSERT INTO product_requests VALUES(?,?,?,?,?,NULL)')
      .run(checkoutId,owner,input.requestId,binding,JSON.stringify(input));
    const lookup = {db,principal,input:{requestId:input.requestId},action:'status' as const,online:false,paused:()=>false,account};
    const other = {...principal,cardMemberId:randomUUID()};
    await expect(productPurchase({...lookup,principal:other})).rejects.toThrow('PRODUCT_REQUEST_NOT_FOUND');
    expect(await productPurchase(lookup)).toMatchObject({checkoutId,binding});
    const rotated = {...principal,connectionGeneration:2};
    expect(await productPurchase({...lookup,principal:rotated})).toMatchObject({checkoutId,binding});
    expect(await productPurchase({...lookup,principal:rotated,action:'request',input})).toMatchObject({checkoutId,binding});
    expect(db.prepare('SELECT count(*) AS count FROM product_requests').get()).toEqual({count:1});
  } finally { db.close(); }
});

it('starts one production-shaped checkout, reads only the original after restart, and returns an exact digital total',async () => {
  const dir = mkdtempSync(join(tmpdir(),'yosh-product-test-'));
  const filename = join(dir,'test.sqlite');
  let db = new DatabaseSync(filename);
  const providerQuote = structuredClone(paymentRequest);
  let payload:unknown;
  let receipt:unknown;
  let subject:string | null;
  let unblock!:()=>void;
  const gate = new Promise<void>(resolve=>{unblock=resolve;});
  const transport = vi.fn(async (request: RequestInfo | URL) => {
    if (!(request instanceof Request)) throw Error();
    const url = 'https://www.crossmint.com/api/unstable/agent-checkouts';
    if (request.method === 'POST') {
      expect(request.url).toBe(url);
      subject=request.headers.get('x-crossmint-user-id');
      expect(subject).toMatch(/^yosh-quote-[0-9a-f-]{36}$/);
      payload=await request.json();
      expect(payload).toMatchObject({offerAlternatives:false,request:{startUrl:input.productUrl,
        task:expect.stringMatching(/Price 1.*digital delivery.*Do not pay or place an order/)}});
      expect(payload).not.toHaveProperty('browser');
      expect(payload).not.toHaveProperty('buyerProfileId');
      await gate;
      return Response.json({runId:'run_original',status:'queued',input:payload},{status:202});
    }
    expect(request.method).toBe('GET'); expect(request.url).toBe(url+'/run_original');
    expect(request.headers.get('x-crossmint-user-id')).toBe(subject);
    return Response.json({runId:'run_original',input:payload,...(receipt ? {status:'succeeded',result:receipt} :
      {status:'awaiting_input',requiredAction:providerQuote})});
  });
  const base={principal,input,online:true,paused:()=>false,account,transport,now};
  try {
    const draft=await productPurchase({...base,db,action:'request'});
    enableCheckoutReview(db,permit(draft),account());
    const first=productPurchase({...base,db,action:'request'});
    const duplicate=await productPurchase({...base,db,action:'request'});
    expect(duplicate.status).toBe('unknown_lookup_original');
    expect(() => revokeCheckoutReview(db,draft.checkoutId)).toThrow('PRODUCT_CHECKOUT_ALREADY_STARTED');
    expect(() => enableCheckoutReview(db,permit(draft),account())).toThrow('PRODUCT_CHECKOUT_ALREADY_STARTED');
    unblock();
    expect((await first).status).toBe('started');
    db.close(); db=new DatabaseSync(filename);
    const result=await productPurchase({...base,db,action:'status',input:{requestId:input.requestId}});
    expect(result).toMatchObject({status:'price_review_ready',quote:{totalMinor:'100',shippingMinor:'0',currency:'USD'}});
    expect(JSON.stringify(result)).not.toContain('sk_production');
    expect((await productPurchase({...base,db,action:'request'})).status).toBe('price_review_ready');
    expect(transport).toHaveBeenCalledTimes(3);
    const approval = {db,checkoutId:draft.checkoutId,quoteDigest:('quoteDigest' in result ? result.quoteDigest : undefined)!,
      paymentMethodId:'pm_test_owner',account:account(),transport,now};
    await expect(prepareProductCardApproval(approval)).rejects.toThrow('PRODUCT_PAYMENT_QUOTE_ONLY');
    providerQuote.request.interaction.amount.value='0.99';
    providerQuote.request.interaction.amount.breakdown[0].amount='0.99';
    const changed=await productPurchase({...base,db,action:'status',input:{requestId:input.requestId}});
    expect(changed).toMatchObject({review:'quote_changed',quote:{totalMinor:'99'}});
    const saved = db.prepare('SELECT quote FROM product_review_quotes WHERE checkout_id=?').get(draft.checkoutId);
    expect(JSON.parse(String(saved?.quote)).totalMinor).toBe('100');
    receipt = {outcome:'succeeded',purchase:{kind:'receipt_captured',receipt:{total:{amount:'1.01',currency:'USD'},merchantOrderId:'ORDER_1'}}};
    expect(await productPurchase({...base,db,action:'status',input:{requestId:input.requestId}}))
      .toMatchObject({status:'succeeded',merchantEvidence:{state:'receipt_mismatch'}});
    receipt = {outcome:'succeeded',purchase:{kind:'receipt_captured',receipt:{total:{amount:'1.00',currency:'USD'},merchantOrderId:'ORDER_1'}}};
    expect(await productPurchase({...base,db,action:'status',input:{requestId:input.requestId}}))
      .toMatchObject({status:'succeeded',merchantEvidence:{state:'receipt_matches',merchantOrderId:'ORDER_1'}});
    expect(transport.mock.calls.filter(([r])=>r instanceof Request && r.method==='POST')).toHaveLength(1);
    const run={runId:'run_original',status:'awaiting_input',requiredAction:paymentRequest};
    expect(parseCrossmintCheckout(run.runId,run).quote).toBeUndefined();
    const value=structuredClone(run); value.requiredAction.request.interaction.amount.value='1.01';
    expect(parseCrossmintCheckout(run.runId,value,'digital').quote).toBeUndefined();
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});


it('rejects legacy starts and ineligible targets, and rechecks ownership, pause and permit at launch', async () => {
  const db = new DatabaseSync(':memory:');
  const transport = vi.fn<typeof fetch>(async () => { throw Error('no request expected'); });
  let paused = false;
  const options={db,principal,input,action:'request' as const,online:true,paused:()=>paused,account,transport,now};
  try {
    const draft = await productPurchase(options);
    const approval = permit(draft);
    db.prepare('UPDATE product_requests SET permit=? WHERE checkout_id=?').run(JSON.stringify({
      ...approval,...ids,purpose:'one_checkout_to_payment_review',freshSubjectWithoutPaymentMethods:true,
    }),draft.checkoutId);
    expect((await productPurchase(options)).status).toBe('awaiting_checkout_setup');
    expect(() => enableCheckoutReview(db,{...approval,providerUserId:ids.providerUserId},account())).toThrow();
    const physical = await productPurchase({...options,input:{...input,requestId:randomUUID(),fulfillment:'physical'}});
    expect(() => enableCheckoutReview(db,permit(physical),account())).toThrow('PRODUCT_PROVIDER_BINDING_CHANGED');
    enableCheckoutReview(db,approval,account());
    setProductCheckoutPaused(db,true);
    expect((await productPurchase(options)).status).toBe('checkout_paused');
    setProductCheckoutPaused(db,false);
    await expect(productPurchase({...options,assertActive:()=>{ paused = true; }})).rejects.toThrow('PRODUCT_CHECKOUT_PAUSED');
    paused = false;
    const check = vi.fn().mockImplementationOnce(()=>{}).mockImplementation(()=>{throw Error('PRODUCT_CHECKOUT_SHUTTING_DOWN');});
    await expect(productPurchase({...options,assertActive:check})).rejects.toThrow('PRODUCT_CHECKOUT_SHUTTING_DOWN');
    const atDispatch = vi.fn().mockReturnValueOnce(now()).mockReturnValue(Date.parse(expiresAt));
    await expect(productPurchase({...options,now:atDispatch})).rejects.toThrow('CROSSMINT_QUOTE_MERCHANT_NOT_VERIFIED');
    expect(db.prepare('SELECT count(*) AS count FROM price_checks').get()).toEqual({count:0});
    revokeCheckoutReview(db,draft.checkoutId);
    expect((await productPurchase(options)).status).toBe('awaiting_checkout_setup');
    expect(transport).not.toHaveBeenCalled();
  } finally { db.close(); }
});
