import { readPaymentHistory } from './crossmint-payment-channel';
import { crossmintPaymentMessageId } from './crossmint-requests';
import { readProductTestPayment } from './product-test-payment';
import { stagingTable, stagingStatus, validateStagingItem } from './product-staging';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { hash } from '../authority/authority-policy';
import { SpendPrincipalSchema, type SpendPrincipal } from '../authority/spend-grant';
import { CrossmintQuoteTargets, operateCrossmintCheckoutForReview, operateCrossmintQuote } from './crossmint-quote-operator';
import { ProductPurchaseInput, ProductPurchaseLookup } from './product-purchase-contract';
import { prepareCrossmintCardIntent } from './crossmint-card-intent';
import { crossmintMerchantEvidence } from './crossmint-review';

export const CheckoutAccount = z.object({
  serverKey: z.string().regex(/^sk_production_[A-Za-z0-9_-]{1,512}$/),
  providerProjectId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  providerUserId: z.string().regex(/^[a-zA-Z0-9_.:@|+-]{1,200}$/),
  buyerProfileId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
}).strict();
export const CheckoutPermit = CheckoutAccount.omit({serverKey:true}).extend({
  checkoutId: z.uuid(), binding: z.string().regex(/^[0-9a-f]{64}$/),
  purpose: z.enum(['one_checkout_to_payment_review','one_price_check_only']), freshSubjectWithoutPaymentMethods: z.literal(true),
  isolatedGuest: z.literal(true).optional(),
  fee: z.enum(['verified_unused_free_quota','accept_one_run_up_to_5_us_cents']), feeCheckedAt: z.iso.datetime({offset:true}),
  expiresAt: z.iso.datetime({offset:true}), target: CrossmintQuoteTargets.shape.targets.element,
}).strict();
const GuestPriceApproval = CheckoutPermit.pick({checkoutId:true,binding:true,fee:true,feeCheckedAt:true,expiresAt:true,target:true});

export function productPurchaseTables(db: DatabaseSync) {
  db.exec(`PRAGMA busy_timeout=4000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS product_requests(
      checkout_id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_id TEXT NOT NULL, binding TEXT NOT NULL,
      terms TEXT NOT NULL, permit TEXT, UNIQUE(owner,request_id));
    CREATE TABLE IF NOT EXISTS product_review_quotes(
      checkout_id TEXT PRIMARY KEY, digest TEXT NOT NULL, quote TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS product_checkout_control(
      id INTEGER PRIMARY KEY CHECK (id=1), paused INTEGER NOT NULL CHECK (paused IN (0,1)))`);
}

function hasCheckoutClaim(db: DatabaseSync, checkoutId: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='price_checks' AND type='table'").get() &&
    db.prepare('SELECT 1 FROM price_checks WHERE request_id=?').get(checkoutId));
}

function updateUnclaimedCheckout(db: DatabaseSync, checkoutId: string, update: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (hasCheckoutClaim(db, checkoutId)) throw Error('PRODUCT_CHECKOUT_ALREADY_STARTED');
    update();
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

export function setProductCheckoutPaused(db: DatabaseSync, paused: boolean) {
  productPurchaseTables(db);
  db.prepare('INSERT INTO product_checkout_control(id,paused) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET paused=excluded.paused')
    .run(Number(paused));
}

export function revokeCheckoutReview(db: DatabaseSync, checkoutId: string) {
  updateUnclaimedCheckout(db, checkoutId, () => {
    if (!db.prepare('UPDATE product_requests SET permit=NULL WHERE checkout_id=?').run(checkoutId).changes)
      throw Error('PRODUCT_REQUEST_NOT_FOUND');
  });
}

export function enableCheckoutReview(db: DatabaseSync, input: unknown, rawAccount: unknown) {
  const approval = GuestPriceApproval.parse(input);
  const account = CheckoutAccount.safeParse(rawAccount);
  if (!account.success) throw Error('PRODUCT_PROVIDER_CONFIG_INVALID');
  updateUnclaimedCheckout(db, approval.checkoutId, () => {
    const row = db.prepare('SELECT terms,binding FROM product_requests WHERE checkout_id=?').get(approval.checkoutId);
    if (!row || row.binding !== approval.binding) throw Error('PRODUCT_PROVIDER_BINDING_CHANGED');
    const terms = ProductPurchaseInput.parse(JSON.parse(String(row.terms)));
    if (terms.environment === 'staging' || terms.fulfillment !== 'digital' ||
        terms.productUrl !== approval.target.exactProductUrl) throw Error('PRODUCT_PROVIDER_BINDING_CHANGED');
    if (Date.parse(approval.expiresAt) <= Date.parse(approval.feeCheckedAt) ||
        Date.parse(approval.expiresAt) - Date.parse(approval.feeCheckedAt) > 15 * 60_000)
      throw Error('CROSSMINT_QUOTE_OWNER_APPROVAL_REQUIRED');
    // Allocate a separate provider subject for this permit. Existing app users and buyer
    // profiles are used only to read back legacy runs and never enter a new guest checkout.
    const permit = { ...approval, providerProjectId: account.data.providerProjectId,
      providerUserId: 'yosh-quote-' + randomUUID(), purpose:'one_price_check_only',
      isolatedGuest:true, freshSubjectWithoutPaymentMethods:true };
    db.prepare('UPDATE product_requests SET permit=? WHERE checkout_id=?').run(JSON.stringify(permit),approval.checkoutId);
  });
}

/** The authenticated member owns the order. Adopt rows written by its current legacy
 * connection before rotating that credential. Keep the original binding and permit. */
export function migrateProductRequestOwner(db: DatabaseSync, raw: SpendPrincipal) {
  const principal = SpendPrincipalSchema.parse(raw);
  const owner = hash(['commerce-member',principal.cardMemberId]);
  db.prepare('UPDATE product_requests SET owner=? WHERE owner=?').run(owner,hash(principal));
  return owner;
}

export async function productPurchase(options: {
  db: DatabaseSync; principal: SpendPrincipal; action: 'request' | 'status'; input: unknown;
  online: boolean; paused: () => boolean; account: () => unknown; assertActive?: () => void; transport?: typeof fetch; now?: () => number;
}) {
  const { db, action } = options;
  const request = action === 'request' ? ProductPurchaseInput.parse(options.input) : null;
  const parsed = request ?? ProductPurchaseLookup.parse(options.input);
  const {requestId} = parsed;
  const includeHistory = 'includePaymentHistory' in parsed && parsed.includePaymentHistory === true;
  if (request?.environment === 'staging') validateStagingItem(request);
  productPurchaseTables(db);
  const owner = migrateProductRequestOwner(db,options.principal);
  if (request) {
    const binding = hash([owner,request]);
    db.prepare('INSERT INTO product_requests(checkout_id,owner,request_id,binding,terms) VALUES(?,?,?,?,?) ON CONFLICT(owner,request_id) DO NOTHING')
      .run(randomUUID(),owner,requestId,binding,JSON.stringify(request));
  }
  const row = db.prepare('SELECT checkout_id,binding,terms,permit FROM product_requests WHERE owner=? AND request_id=?').get(owner,requestId);
  if (!row) throw Error('PRODUCT_REQUEST_NOT_FOUND');
  const terms = ProductPurchaseInput.parse(JSON.parse(String(row.terms)));
  if (request && hash(terms) !== hash(request)) throw Error('PRODUCT_REQUEST_CONFLICT');
  const checkoutId = String(row.checkout_id);
  const base = { checkoutId, requestId, binding:String(row.binding), provider:terms.provider, productUrl:terms.productUrl,
    productLabel:terms.productLabel, quantity:terms.quantity, fulfillment:terms.fulfillment, currency:terms.currency,
    maximumMinor:terms.maximumMinor };
  if (terms.environment === 'staging') {
    stagingTable(db);
    return { ...base, ...stagingStatus(db,checkoutId,options.now?.()), testPayment:readProductTestPayment(db,checkoutId) };
  }
  if (!options.online) return { ...base, status:'offline_draft' };
  if (!row.permit) return { ...base, status:'awaiting_checkout_setup' };
  const permit = CheckoutPermit.parse(JSON.parse(String(row.permit)));
  const account = options.account();
  const config = providerConfig(terms,base,permit,account);
  const priceOnly = permit.purpose === 'one_price_check_only';
  const operateRun = priceOnly ? operateCrossmintQuote : operateCrossmintCheckoutForReview;
  const paused = () => options.paused() || db.prepare('SELECT paused FROM product_checkout_control WHERE id=1').get()?.paused === 1;
  if (action === 'request' && permit.isolatedGuest && priceOnly && !paused()) {
    const started = await operateCrossmintQuote('start',config,db,{targets:[permit.target]},options.transport,options.now,() => {
      options.assertActive?.();
      if (paused()) throw Error('PRODUCT_CHECKOUT_PAUSED');
      const current = db.prepare('SELECT permit FROM product_requests WHERE checkout_id=?').get(checkoutId);
      if (current?.permit !== row.permit) throw Error('CROSSMINT_QUOTE_OWNER_APPROVAL_REQUIRED');
    });
    if (started.status !== 'already_started') return { ...base, status:started.status };
  }
  try {
    const result = await operateRun('read',config,db,{targets:[permit.target]},options.transport,options.now);
    if (!('review' in result)) throw Error('PRODUCT_STATE_UNAVAILABLE');
    recordOriginalQuote(db,checkoutId,result);
    const first = originalQuote(db,checkoutId);
    const quote = 'quote' in result ? result.quote : undefined;
    const review = result.review === 'ready_for_owner_review' && result.quoteDigest !== first?.digest ? 'quote_changed' : result.review;
    const merchantEvidence = first && !quote ? crossmintMerchantEvidence(result,{
      sourceOrderId:result.sourceOrderId,totalMinor:first.totalMinor,
    }) : undefined;
    const paymentHistory = includeHistory && first ? await productMessageEvidence(db,checkoutId,config,result,options.transport) : null;
    return { ...base, status:review === 'ready_for_owner_review' ? (priceOnly ? 'price_review_ready' : 'awaiting_payment_approval') : result.providerStatus,
      review, issue:result.issue, ...(includeHistory ? {paymentHistory} : {}), ...('quoteDigest' in result ? {quote,quoteDigest:result.quoteDigest} : {}),
      ...(merchantEvidence ? {merchantEvidence} : {}), merchantOrderId:result.merchantOrderId, providerResult:result.providerResult };
  } catch (error) {
    if (error instanceof Error && error.message === 'CROSSMINT_QUOTE_ORIGINAL_REQUIRED') {
      const status = hasCheckoutClaim(db, checkoutId) ? 'unknown_lookup_original' :
        !permit.isolatedGuest ? 'awaiting_checkout_setup' : paused() ? 'checkout_paused' : 'ready_to_start';
      return { ...base, status };
    }
    throw error;
  }
}

function providerConfig(terms: z.infer<typeof ProductPurchaseInput>,base: {binding:string;checkoutId:string},
  permit: z.infer<typeof CheckoutPermit>,rawAccount:unknown) {
  const account = CheckoutAccount.safeParse(rawAccount);
  if (!account.success) throw Error('PRODUCT_PROVIDER_CONFIG_INVALID');
  const { providerProjectId,providerUserId,buyerProfileId } = account.data;
  if (permit.binding !== base.binding || permit.checkoutId !== base.checkoutId || permit.providerProjectId !== providerProjectId ||
      (permit.isolatedGuest ? permit.purpose !== 'one_price_check_only' || permit.buyerProfileId !== undefined :
        permit.providerUserId !== providerUserId || permit.buyerProfileId !== buyerProfileId)) throw Error('PRODUCT_PROVIDER_BINDING_CHANGED');
  return { requestId:base.checkoutId,providerProjectId,providerUserId:permit.providerUserId, serverKey:account.data.serverKey,
    isolatedGuest:permit.isolatedGuest,
    terms:{ productUrl:terms.productUrl, quantity:terms.quantity, maximumMinor:terms.maximumMinor, fulfillment:terms.fulfillment, buyerProfileId:permit.buyerProfileId },
    reviewTerms:{ merchantOrigin:new URL(terms.productUrl).origin, productLabel:terms.productLabel, quantity:String(terms.quantity),
      currency:terms.currency, maximumMinor:terms.maximumMinor },
    approval:{ purpose:permit.purpose, expiresAt:permit.expiresAt, freshSubjectWithoutPaymentMethods:permit.freshSubjectWithoutPaymentMethods,
      fee:permit.fee, feeCheckedAt:permit.feeCheckedAt } };
}

export async function manageOriginalCheckout(db:DatabaseSync, checkoutId:string, action:'cancel'|'recover', account:unknown, originalRunId?:string) {
  const {config,permit} = originalProductCheckout(db,checkoutId,account);
  const operate = permit.purpose === 'one_price_check_only' ? operateCrossmintQuote : operateCrossmintCheckoutForReview;
  return operate(action,{...config,originalRunId},db,{targets:[permit.target]});
}


function originalProductCheckout(db:DatabaseSync, checkoutId:string, account:unknown) {
  const row = db.prepare('SELECT terms,binding,permit FROM product_requests WHERE checkout_id=?').get(checkoutId);
  if (!row) throw Error('PRODUCT_REQUEST_NOT_FOUND');
  if (!row.permit) throw Error('PRODUCT_CHECKOUT_SETUP_REQUIRED');
  const terms = ProductPurchaseInput.parse(JSON.parse(String(row.terms)));
  const permit = CheckoutPermit.parse(JSON.parse(String(row.permit)));
  return {terms,permit,config:providerConfig(terms,{binding:String(row.binding),checkoutId},permit,account)};
}

type Review = Extract<Awaited<ReturnType<typeof operateCrossmintCheckoutForReview>>, {review:string}>;

function recordOriginalQuote(db:DatabaseSync,checkoutId:string,result:Review) {
  if (result.review === 'ready_for_owner_review') {
    // A later poll or concurrent reader cannot silently replace what the owner was shown.
    db.prepare('INSERT INTO product_review_quotes(checkout_id,digest,quote) VALUES(?,?,?) ON CONFLICT(checkout_id) DO NOTHING')
      .run(checkoutId,result.quoteDigest,JSON.stringify(result.quote));
  }
}

function originalQuote(db:DatabaseSync,checkoutId:string) {
  const first = db.prepare('SELECT digest,quote FROM product_review_quotes WHERE checkout_id=?').get(checkoutId);
  if (!first) return undefined;
  const totals = z.object({ totalMinor:z.string().regex(/^[1-9]\d{0,17}$/) }).parse(JSON.parse(String(first.quote)));
  return {digest:String(first.digest),totalMinor:totals.totalMinor};
}

/** Private owner handoff. Re-read the original payment request, preserve the total
 * already shown, and pass only the expected intent terms to the signed-in UI. */
export async function prepareProductCardApproval(options: {
  db:DatabaseSync; checkoutId:string; quoteDigest:string; paymentMethodId:string; account:unknown; transport?:typeof fetch; now?:()=>number;
}) {
  const {db,checkoutId,quoteDigest,paymentMethodId,account} = options;
  const {config,permit,terms} = originalProductCheckout(db,checkoutId,account);
  if (permit.purpose !== 'one_checkout_to_payment_review') throw Error('PRODUCT_PAYMENT_QUOTE_ONLY');
  const first = originalQuote(db,checkoutId);
  if (!first || first.digest !== quoteDigest) throw Error('PRODUCT_PAYMENT_QUOTE_CHANGED');
  const result = await operateCrossmintCheckoutForReview('read',config,db,{targets:[permit.target]},options.transport,options.now);
  if (!('review' in result) || result.review !== 'ready_for_owner_review' ||
      db.prepare('SELECT cancel_started FROM price_checks WHERE request_id=?').get(checkoutId)?.cancel_started !== 0)
    throw Error('PRODUCT_PAYMENT_QUOTE_UNAVAILABLE');
  if (result.quoteDigest !== quoteDigest) throw Error('PRODUCT_PAYMENT_QUOTE_CHANGED');
  return {checkoutId,productUrl:terms.productUrl,fulfillment:terms.fulfillment,
    quoteDigest,result:result.quote,
    orderIntent:prepareCrossmintCardIntent(result,paymentMethodId,options.now)};
}


// Private read-only reconciliation, including cancelled price checks.
export async function originalProductPaymentHistory(db:DatabaseSync,checkoutId:string,account:unknown,transport=fetch) {
  const {config,permit} = originalProductCheckout(db,checkoutId,account);
  const operate = permit.purpose === 'one_price_check_only' ? operateCrossmintQuote : operateCrossmintCheckoutForReview;
  const result = await operate('read',config,db,{targets:[permit.target]},transport);
  if (!('review' in result)) throw Error('PRODUCT_STATE_UNAVAILABLE');
  return {checkoutId,providerStatus:result.providerStatus,purpose:permit.purpose,...await productMessageEvidence(db,checkoutId,config,result,transport)};
}

async function productMessageEvidence(db:DatabaseSync,checkoutId:string,config:ReturnType<typeof providerConfig>,result:Review,transport=fetch) {
  const row = db.prepare('SELECT quote FROM product_review_quotes WHERE checkout_id=?').get(checkoutId);
  if (!row) throw Error('PRODUCT_PAYMENT_QUOTE_UNAVAILABLE');
  const quote = z.object({requestId:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),totalMinor:z.string().regex(/^[1-9]\d*$/)}).parse(JSON.parse(String(row.quote)));
  const id = crossmintPaymentMessageId(result.sourceOrderId,quote.requestId);
  return {totalMinor:quote.totalMinor,currency:'USD',
    ...await readPaymentHistory(result.runId,{providerUserId:config.providerUserId,serverKey:config.serverKey},quote.requestId,id,transport)};
}
