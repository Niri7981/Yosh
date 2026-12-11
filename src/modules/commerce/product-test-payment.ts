import { transmitCrossmintPayment } from './crossmint-payment-channel';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { hash } from '../authority/authority-policy';
import { parseCrossmintCheckout } from './crossmint';
import { crossmintPaymentMessageId, prepareCrossmintPaymentResponse, prepareCrossmintPurchaseRun } from './crossmint-requests';
import { crossmintMerchantEvidence, reviewObservedCrossmintCheckout } from './crossmint-review';
import { stagingItem, stagingOrder, stagingStatus } from './product-staging';

function tables(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS product_test_payments(
    checkout TEXT PRIMARY KEY, binding TEXT NOT NULL, intent_hash TEXT UNIQUE NOT NULL,
    run TEXT UNIQUE NOT NULL, message TEXT UNIQUE NOT NULL, payment_request TEXT NOT NULL, amount TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('reserved','acknowledged','settled')));
    CREATE TABLE IF NOT EXISTS product_test_merchant(
    run TEXT PRIMARY KEY, message TEXT UNIQUE NOT NULL, payment_request TEXT NOT NULL, result TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS product_test_card_postings(
    message TEXT PRIMARY KEY, intent_hash TEXT NOT NULL, currency TEXT NOT NULL, amount TEXT NOT NULL);`);
}

// Isolated provider transport. Its only writable destination is the local test database.
const testOrigin = 'https://www.crossmint.com';
const paymentMessage = z.object({
  id:z.string(),parts:z.tuple([z.object({type:z.literal('input_response'),action:z.literal('submit'),requestId:z.string(),
    response:z.object({kind:z.literal('payment'),orderIntentId:z.uuid()}).strict()}).strict()]),
}).strict();

async function localSubmit(db: DatabaseSync, checkout: string, request: Request) {
  const run = 'fixture_' + checkout;
  const original = db.prepare('SELECT * FROM product_test_payments WHERE checkout=?').get(checkout);
  if (!original || original.run !== run || request.method !== 'POST' ||
      request.url !== testOrigin + '/api/unstable/agent-checkouts/'+run+'/messages') throw Error('PRODUCT_TEST_MESSAGE_MISMATCH');
  const body = paymentMessage.parse(await request.json());
  const part = body.parts[0];
  if (original.message !== body.id || original.payment_request !== part.requestId ||
      original.intent_hash !== hash(part.response.orderIntentId)) throw Error('PRODUCT_TEST_MESSAGE_MISMATCH');
  const result = {runId:run,status:'succeeded',result:{outcome:'succeeded',purchase:{kind:'receipt_captured',
    receipt:{merchantOrderId:'test-order-'+checkout,total:{amount:'1.00',currency:'USD'}}}}};
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO product_test_merchant VALUES(?,?,?,?)').run(run,body.id,part.requestId,JSON.stringify(result));
    db.prepare('INSERT INTO product_test_card_postings VALUES(?,?,?,?)').run(body.id,original.intent_hash,'USD',original.amount);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return Response.json({messageId:body.id,status:'accepted'},{status:202});
}

export function readProductTestPayment(db: DatabaseSync, checkout: string) {
  tables(db);
  const row = db.prepare('SELECT * FROM product_test_payments WHERE checkout=?').get(checkout);
  if (!row) return null;
  const {binding} = stagingOrder(db,checkout);
  if (binding !== row.binding) throw Error('PRODUCT_TEST_MESSAGE_MISMATCH');
  const remote = db.prepare('SELECT result FROM product_test_merchant WHERE run=? AND message=? AND payment_request=?')
    .get(row.run,row.message,row.payment_request);
  const posting = db.prepare('SELECT currency,amount FROM product_test_card_postings WHERE message=? AND intent_hash=?').get(row.message,row.intent_hash);
  let merchantOrderId: string | null = null;
  if (remote) {
    const observed = parseCrossmintCheckout(String(row.run),JSON.parse(String(remote.result)));
    const reviewed = reviewObservedCrossmintCheckout({runId:String(row.run),providerUserId:binding},reviewTerms(),observed);
    merchantOrderId = crossmintMerchantEvidence(reviewed,{sourceOrderId:hash(['crossmint',binding,row.run]),totalMinor:String(row.amount)}).merchantOrderId;
  }
  const settled = posting?.currency === 'USD' && posting.amount === row.amount;
  if (settled) db.prepare("UPDATE product_test_payments SET state='settled' WHERE checkout=? AND state!='settled'").run(checkout);
  const paid = settled || row.state === 'settled';
  return {environment:'local_simulation',checkoutId:checkout,runId:String(row.run),paymentRequestId:String(row.payment_request),
    paymentStatus:paid ? 'paid' : row.state === 'acknowledged' ? 'accepted_pending_payment' : 'unknown_lookup_original',
    currency:'USD', reservedMinor:paid ? '0' : String(row.amount),paidMinor:paid ? String(row.amount) : '0',
    merchantOrderId,fulfillment:'unverified'};
}

function reviewTerms() {
  return {merchantOrigin:stagingItem.merchant.url,productLabel:stagingItem.productLabel,quantity:'1',currency:'USD',maximumMinor:stagingItem.totalMinor};
}

export async function submitProductTestPayment(db:DatabaseSync, checkout:string, paused:()=>boolean, now=Date.now,
  dispatch:typeof localSubmit=localSubmit) {
  tables(db);
  const previous = readProductTestPayment(db,checkout);
  if (previous) return previous;
  db.exec('BEGIN IMMEDIATE');
  let message: ReturnType<typeof prepareCrossmintPaymentResponse>;
  try {
    const {state,binding} = stagingOrder(db,checkout);
    const existing = readProductTestPayment(db,checkout);
    if (existing) { db.exec('COMMIT'); return existing; }
    const authorization = stagingStatus(db,checkout,now());
    if (paused() || authorization.status !== 'verified' || !state.intent_id || !state.project ||
        authorization.lastObservation?.spentMinor !== '0' || authorization.lastObservation.reservedMinor !== '0')
      throw Error('PRODUCT_TEST_ACTIVE_AUTHORIZATION_REQUIRED');
    const runId = 'fixture_'+checkout;
    const requestId = 'pay_'+checkout;
    const purchaseRun = {productUrl:stagingItem.productUrl,quantity:1,maximumMinor:stagingItem.totalMinor,buyerProfileId:'fixture_owner',fulfillment:'digital' as const};
    const snapshot = {runId,status:'awaiting_input',input:prepareCrossmintPurchaseRun(purchaseRun,checkout).body,
      requiredAction:{type:'input_response',requestId,request:{expiresAt:authorization.lastObservation.expiresAt,
        interaction:{kind:'payment',purpose:'checkout_payment',method:'card',merchant:stagingItem.merchant,
          amount:{kind:'exact',currency:'USD',value:'1.00',breakdown:[{kind:'item',label:stagingItem.productLabel,quantity:'1',amount:'1.00'}]}}}}};
    const review = reviewObservedCrossmintCheckout({runId,providerUserId:binding},reviewTerms(),parseCrossmintCheckout(runId,snapshot,'digital'),now);
    if (review.review !== 'ready_for_owner_review') throw Error('PRODUCT_TEST_QUOTE_MISMATCH');
    const messageId = crossmintPaymentMessageId(review.sourceOrderId,requestId);
    message = prepareCrossmintPaymentResponse(review,{purchaseRun,correlation:checkout,sourceOrderId:review.sourceOrderId,
      quoteDigest:review.quoteDigest,requestId,messageId,orderIntentId:String(state.intent_id)},now);
    db.prepare("INSERT INTO product_test_payments VALUES(?,?,?,?,?,?,?,'reserved')")
      .run(checkout,binding,hash(state.intent_id),runId,messageId,requestId,review.quote.totalMinor);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  try {
    await transmitCrossmintPayment('fixture_'+checkout,{serverKey:'sk_production_local_fixture',providerUserId:'fixture_owner'},message,
      req=>dispatch(db,checkout,req));
    db.prepare("UPDATE product_test_payments SET state='acknowledged' WHERE checkout=? AND state='reserved'").run(checkout);
  } catch { /* Dispatch may have succeeded. Never post a second message. */ }
  return readProductTestPayment(db,checkout);
}
