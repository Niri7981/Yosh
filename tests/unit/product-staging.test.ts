import { submitProductTestPayment } from '../../src/modules/commerce/product-test-payment';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { productPurchase } from '../../src/modules/commerce/product-purchase';
import { issueStagingTicket, stagingItem } from '../../src/modules/commerce/product-staging';
import { stagingOwnerAction } from '../../src/modules/commerce/product-staging-owner';

const clock = () => Date.parse('2027-01-01T00:00:00Z');
async function setup(path = ':memory:') {
  const db = new DatabaseSync(path);
  const principal = {cardMemberId:randomUUID(),connectionId:randomUUID(),connectionGeneration:1};
  const input = {environment:'staging',requestId:randomUUID(),provider:'crossmint',quantity:1,
    productUrl:stagingItem.productUrl,productLabel:stagingItem.productLabel,fulfillment:'digital',currency:'USD',maximumMinor:'100'};
  const options = {db,principal,online:true,now:clock,paused:() => false,account:() => {throw Error('production account accessed');}};
  const draft = await productPurchase({...options,input,action:'request'});
  const ticket = issueStagingTicket(db,draft.checkoutId,clock());
  const owner = {checkoutId:draft.checkoutId,ticket,jwt:'header.payload.signature'};
  const id = randomUUID();
  const observed = {orderIntentId:id, description:'Yosh staging ' + draft.checkoutId, paymentMethodId:'pm_one',
    merchant:stagingItem.merchant, status:'active',expiresAt:new Date(clock()+1800_000).toISOString(),
    amount:{currency:'USD',total:'1.00',available:'1',spent:'0',reserved:'0'},rails:[
      {rail:'agentic-token',provider:'vic',status:'active',credentialFormats:['card']}]};
  const calls = {post:0, loseReply:false, tamper:false};
  const transport: typeof fetch = vi.fn(async (resource:RequestInfo | URL) => {
    const req = new Request(resource);
    expect(new URL(req.url).origin).toBe('https://staging.crossmint.com');
    expect(req.headers.get('authorization')).toBe('Bearer ' + owner.jwt);
    const path = new URL(req.url).pathname;
    if (path.endsWith('/payment-methods')) return Response.json({data:[{paymentMethodId:'pm_one',card:{brand:'Visa',last4:'4242'}}]});
    if (req.method === 'POST' && path.endsWith('/order-intents')) {
      expect(await req.json()).toEqual({paymentMethodId:'pm_one',amount:{value:'1.00',currency:'USD'},
        merchant:observed.merchant,description:observed.description,expiresAt:observed.expiresAt});
      calls.post++;
      if (calls.loseReply) throw Error('connection lost after acceptance');
      return Response.json(observed,{status:201});
    }
    if (path.endsWith('/order-intents')) return Response.json([observed]);
    if (!path.endsWith('/order-intents/'+id)) throw Error('unexpected endpoint');
    return Response.json(calls.tamper ? {...observed,merchant:{...observed.merchant,name:'Different merchant'}} : observed);
  });
  const config = {transport,clientKey:'ck_staging_fixture',now:clock,paused:() => false};
  const view = await stagingOwnerAction(db,{...owner,action:'view'},config);
  const approve = {...owner,action:'approve',paymentMethodId:'pm_one',binding:view.order.binding};
  return {db,draft,owner,approve,options,input,observed,config,calls};
}

it('binds one test order to the saved Visa and independent official GET; concurrent confirmation creates at most one allowance',async () => {
  const {db,approve,owner,options,input,config,calls} = await setup();
  await Promise.allSettled([stagingOwnerAction(db,approve,config),stagingOwnerAction(db,approve,config)]);
  await expect(stagingOwnerAction(db,{...owner,action:'refresh'},config)).resolves.toMatchObject({order:{status:'verified'}});
  const status = await productPurchase({...options,action:'status',input:{requestId:input.requestId}});
  expect(status).toMatchObject({status:'verified',environment:'staging',quoteSource:'test_fixture',lastObservation:{spentMinor:'0'}});
  for (const secret of [owner.ticket,owner.jwt,'pm_one','ck_staging_fixture']) expect(JSON.stringify(status)).not.toContain(secret);
  expect(calls.post).toBe(1);
  await expect(productPurchase({...options,action:'request',input:{...input,environment:undefined}})).rejects.toThrow('CONFLICT');
  await expect(productPurchase({...options,action:'status',principal:{...options.principal,cardMemberId:randomUUID()},input:{requestId:input.requestId}})).rejects.toThrow('NOT_FOUND');
  db.close();
});

it('rejects swapped amount, product, local confirmation, origin project, ticket expiry, wrong card and pause before dispatch',async () => {
  const {db,approve,input,options,config,calls} = await setup();
  for (const patch of [{productLabel:'Other'},{quantity:2},{maximumMinor:'99'},{productUrl:'https://another.example/item'}])
    await expect(productPurchase({...options,action:'request',input:{...input,...patch}})).rejects.toThrow();
  for (const patch of [{binding:'0'.repeat(64)},{ticket:'x'.repeat(43)},{paymentMethodId:'pm_other'}])
    await expect(stagingOwnerAction(db,{...approve,...patch},config)).rejects.toThrow();
  for (const patch of [{paused:() => true},{clientKey:'ck_production_fake'},{now:() => clock()+1800_000}])
    await expect(stagingOwnerAction(db,approve,{...config,...patch})).rejects.toThrow();
  expect(calls.post).toBe(0);
  db.close();
});

it('recovers the exact authorization after a lost POST and process restart, rejects mismatched readbacks',async () => {
  const dir = mkdtempSync(join(tmpdir(),'yosh-card-review-'));
  const path = join(dir,'db');
  try {
    const {db,approve,config,calls} = await setup(path);
    calls.loseReply = true;
    await expect(stagingOwnerAction(db,approve,config)).rejects.toThrow('connection lost');
    db.close();
    const recovered = new DatabaseSync(path);
    calls.tamper = true;
    await expect(stagingOwnerAction(recovered,approve,config)).rejects.toThrow('MISMATCH');
    calls.tamper = false;
    await expect(stagingOwnerAction(recovered,approve,config)).resolves.toMatchObject({order:{status:'verified'}});
    expect(calls.post).toBe(1);
    recovered.close();
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it('requires official Visa activation and expires cached observations',async () => {
  const {db,approve,owner,config,observed,input,options} = await setup();
  observed.rails[0].status = 'pending_verification';
  Object.assign(observed,{verificationConfig:{environment:'test',allowanceId:'allow_1',publicApiKey:'public'}});
  await expect(stagingOwnerAction(db,approve,config)).resolves.toMatchObject({order:{status:'network_not_ready'},verify:{verificationConfig:{environment:'test'}}});
  observed.rails[0].status = 'active';
  await expect(stagingOwnerAction(db,{...owner,action:'refresh'},config)).resolves.toMatchObject({order:{status:'verified'}});
  await expect(productPurchase({...options,now:() => clock()+1800_000,action:'status',input:{requestId:input.requestId}})).resolves.toMatchObject({status:'expired'});
  db.close();
});


it('submits the verified test authorization once and reads original merchant and separate payment evidence from the agent entry',async () => {
  const {db,approve,config,draft,input,options} = await setup();
  const submit = () => submitProductTestPayment(db,draft.checkoutId,() => false,clock);
  await expect(submit()).rejects.toThrow('ACTIVE_AUTHORIZATION');
  await stagingOwnerAction(db,approve,config);
  await expect(submitProductTestPayment(db,draft.checkoutId,()=>true,clock)).rejects.toThrow('ACTIVE_AUTHORIZATION');
  await expect(submitProductTestPayment(db,draft.checkoutId,()=>false,()=>clock()+1800_000)).rejects.toThrow('ACTIVE_AUTHORIZATION');
  expect(await submit()).toMatchObject({environment:'local_simulation',paidMinor:'100',reservedMinor:'0',merchantOrderId:'test-order-'+draft.checkoutId});
  const again = vi.fn();
  const original = await submitProductTestPayment(db,draft.checkoutId,()=>true,()=>clock()+1800_000,again);
  expect(again).not.toHaveBeenCalled();
  expect(await productPurchase({...options,input:{requestId:input.requestId},action:'status'})).toMatchObject({testPayment:original});
  expect(db.prepare('SELECT count(*) AS n FROM product_test_merchant').get()?.n).toBe(1);
  db.close();
});

it('retains reservation after ambiguous dispatch across restart and independently reconciles receipt and card posting',async () => {
  const dir=mkdtempSync(join(tmpdir(),'yosh-submit-test-'));
  try {
    const path=join(dir,'db');
    const {db,draft,approve,config}=await setup(path);
    await stagingOwnerAction(db,approve,config);
    const dispatch=vi.fn(()=>{throw Error('timed out');});
    expect(await submitProductTestPayment(db,draft.checkoutId,()=>false,clock,dispatch)).toMatchObject({paymentStatus:'unknown_lookup_original',reservedMinor:'100'});
    db.close();
    const reopened=new DatabaseSync(path);
    const lookup=()=>submitProductTestPayment(reopened,draft.checkoutId,()=>true,clock,dispatch);
    const row=reopened.prepare('SELECT * FROM product_test_payments').get()!;
    reopened.prepare('INSERT INTO product_test_merchant VALUES(?,?,?,?)').run(row.run,row.message,row.payment_request,JSON.stringify({
      runId:row.run,status:'succeeded',result:{outcome:'succeeded',purchase:{kind:'receipt_captured',receipt:{merchantOrderId:'test-late',total:{amount:'1.00',currency:'USD'}}}}}));
    expect(await lookup()).toMatchObject({paidMinor:'0',reservedMinor:'100',merchantOrderId:'test-late'});
    reopened.prepare('INSERT INTO product_test_card_postings VALUES(?,?,?,?)').run(row.message,row.intent_hash,'USD','100');
    expect(await lookup()).toMatchObject({paidMinor:'100',reservedMinor:'0',merchantOrderId:'test-late'});
    expect(dispatch).toHaveBeenCalledTimes(1);
    reopened.close();
  } finally {rmSync(dir,{recursive:true,force:true});}
});
