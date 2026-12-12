import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { hash } from '../authority/authority-policy';
import { readBoundedResourceDelivery } from '../resources/read-market-snapshot';
import { readCrossmintCheckout } from './crossmint';
import { crossmintInputDigest, CrossmintRunTermsSchema, crossmintRunPath, prepareCrossmintCancel, prepareCrossmintGuestPriceCheck, prepareCrossmintPriceCheck, prepareCrossmintPurchaseRun } from './crossmint-requests';
import { CrossmintReviewTerms, reviewObservedCrossmintCheckout } from './crossmint-review';

const operatorInput = z.object({
  requestId: z.uuid(), providerProjectId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  providerUserId: z.string().regex(/^[a-zA-Z0-9_.:@|+-]{1,200}$/), terms: CrossmintRunTermsSchema,
  reviewTerms: CrossmintReviewTerms, serverKey: z.string().regex(/^sk_production_[A-Za-z0-9_-]{1,512}$/).optional(),
  approval: z.object({ purpose: z.enum(['one_price_check_only','one_checkout_to_payment_review']), expiresAt: z.iso.datetime({offset:true}),
    freshSubjectWithoutPaymentMethods: z.literal(true),
    fee: z.enum(['accept_one_run_up_to_5_us_cents','verified_unused_free_quota']), feeCheckedAt: z.iso.datetime({offset:true}),
  }).strict().optional(),
  originalRunId: z.string().optional(),
  isolatedGuest: z.literal(true).optional(),
}).strict();
const target = z.object({
  exactProductUrl: z.string().max(1024), verifiedUntil: z.iso.datetime({offset:true}),
  enforcement: z.enum(['merchant_disables_order_submission', 'guest_card_authorization_required_before_order']),
  evidenceRef: z.string().trim().min(1).max(180),
}).strict();
export const CrossmintQuoteTargets = z.object({ targets: z.array(target).max(50) }).strict();
export type CrossmintQuoteAction = 'prepare' | 'start' | 'read' | 'recover' | 'cancel';

type JournalEntry = { binding: string; run_id: string | null; correlation: string | null };
function prepareJournal(db: DatabaseSync) {
  db.exec('PRAGMA busy_timeout=4000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS price_checks(request_id TEXT PRIMARY KEY, subject TEXT UNIQUE NOT NULL, binding TEXT NOT NULL,
      run_id TEXT UNIQUE, cancel_started INTEGER NOT NULL DEFAULT 0, approved_at INTEGER NOT NULL,
      fee_approval TEXT NOT NULL, approval_hash TEXT NOT NULL, correlation TEXT)`);
    if (!db.prepare('PRAGMA table_info(price_checks)').all().some(column => column.name === 'correlation'))
      db.exec('ALTER TABLE price_checks ADD COLUMN correlation TEXT');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
function safeInput(raw: unknown) {
  const result = operatorInput.safeParse(raw);
  if (!result.success) throw Error('CROSSMINT_QUOTE_CONFIG_INVALID');
  const v = result.data;
  if (new URL(v.terms.productUrl).origin !== v.reviewTerms.merchantOrigin ||
      String(v.terms.quantity) !== v.reviewTerms.quantity || v.terms.maximumMinor !== v.reviewTerms.maximumMinor)
    throw Error('CROSSMINT_QUOTE_TERMS_MISMATCH');
  return v;
}

async function post(path: string, body: unknown, key: string, buyer: string, transport: typeof fetch) {
  const response = await transport(new Request('https://www.crossmint.com' + path, {
    method: 'POST', headers: { 'X-API-KEY': key, 'x-crossmint-user-id': buyer, accept:'application/json','content-type':'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
    cache:'no-store', credentials:'omit', redirect:'error',
  }));
  if (response.status !== 202) {
    await response.body?.cancel().catch(() => {});
    throw Error('CROSSMINT_QUOTE_OUTCOME_UNKNOWN');
  }
  return response;
}

/** The caller opens a private, persistent operator database. The checkout capability is
 * confined here to one pre-authorized price check and cancellation. No response messages. */
export async function operateCrossmintQuote(action: CrossmintQuoteAction, raw: unknown, db: DatabaseSync,
  targets: unknown, transport = fetch, now = Date.now, beforeClaim?: () => void) {
  return operateRun('quote', action, raw, db, targets, transport, now, beforeClaim);
}

// Only the purchase workflow accepts this distinct, single-run owner permit. Merchant
// confirmation and card/order-intent submission are outside the transport's capabilities.
export function operateCrossmintCheckoutForReview(action: CrossmintQuoteAction, raw: unknown, db: DatabaseSync,
  targets: unknown, transport = fetch, now = Date.now) {
  return operateRun('checkout', action, raw, db, targets, transport, now);
}

async function operateRun(kind: 'quote' | 'checkout', action: CrossmintQuoteAction, raw: unknown, db: DatabaseSync,
  targets: unknown, transport: typeof fetch, now: () => number, beforeClaim?: () => void) {
  const config = safeInput(raw);
  if (config.isolatedGuest && kind !== 'quote') throw Error('CROSSMINT_QUOTE_CONFIG_INVALID');
  const build = config.isolatedGuest ? prepareCrossmintGuestPriceCheck :
    kind === 'quote' ? prepareCrossmintPriceCheck : prepareCrossmintPurchaseRun;
  const plan = build(config.terms);
  const binding = hash([config.providerProjectId, config.providerUserId, hash(plan.body), config.reviewTerms]);
  if (action === 'prepare') return { status:'prepared', correlation:null, requestId:config.requestId, binding, amountCapMinor:config.terms.maximumMinor, currency:'USD' };
  const key = config.serverKey;
  if (!key) throw Error('CROSSMINT_QUOTE_CREDENTIAL_REQUIRED');
  if (action !== 'recover' && config.originalRunId !== undefined) throw Error('CROSSMINT_QUOTE_ORIGINAL_REQUIRED');
  prepareJournal(db);
  const lookup = () => db.prepare('SELECT binding,run_id,correlation FROM price_checks WHERE request_id=?').get(config.requestId) as JournalEntry | undefined;
  let original = lookup();
  if (original && original.binding !== binding) throw Error('CROSSMINT_QUOTE_BINDING_CONFLICT');
  if (action === 'start') {
    // Crash or lost acknowledgement after this commit leaves a durable unknown. Retrying only
    // reads this marker. The buyer slot stays held until an original read confirms a safe terminal state.
    const permits = CrossmintQuoteTargets.safeParse(targets);
    const approval = config.approval;
    const verifyApproval = (at: number) => {
      const permit = permits.data?.targets.find(t => t.exactProductUrl === config.terms.productUrl && Date.parse(t.verifiedUntil) > at);
      if (!permit) throw Error('CROSSMINT_QUOTE_MERCHANT_NOT_VERIFIED');
      if (!approval || approval.purpose !== (kind === 'quote' ? 'one_price_check_only' : 'one_checkout_to_payment_review') ||
          Date.parse(approval.expiresAt) <= at || at < Date.parse(approval.feeCheckedAt) ||
          at - Date.parse(approval.feeCheckedAt) > 15 * 60_000) throw Error('CROSSMINT_QUOTE_OWNER_APPROVAL_REQUIRED');
      return { approval, permit };
    };
    const subject = hash([config.providerProjectId, config.providerUserId]);
    const correlation = randomUUID();
    const payload = build(config.terms,correlation).body;
    db.exec('BEGIN IMMEDIATE');
    try {
      original = lookup();
      if (original && original.binding !== binding) throw Error('CROSSMINT_QUOTE_BINDING_CONFLICT');
      if (!original) {
        beforeClaim?.();
        const claimedAt = now();
        const { approval, permit } = verifyApproval(claimedAt);
        const claim = db.prepare('INSERT OR IGNORE INTO price_checks(request_id,subject,binding,approved_at,fee_approval,approval_hash,correlation) VALUES(?,?,?,?,?,?,?)')
          .run(config.requestId,subject,binding,claimedAt,approval.fee,hash([binding,approval,permit]),correlation);
        if (!claim.changes) throw Error('CROSSMINT_QUOTE_ALREADY_CLAIMED');
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    if (original) return { status:original.run_id ? 'already_started' : 'unknown_lookup_original', runId: original.run_id, correlation:original.correlation };
    const send = () => post(plan.path,payload,key,config.providerUserId,transport);
    let pending: Promise<Response>;
    if (beforeClaim) {
      // Persist the claim first. Hold the write lock only through dispatch so a
      // confirmed pause or rotation cannot land between the final check and fetch.
      db.exec('BEGIN IMMEDIATE');
      try {
        beforeClaim();
        verifyApproval(now());
      } catch (error) {
        try {
          // There has been no HTTP call, so it is safe to release this claim.
          db.prepare('DELETE FROM price_checks WHERE request_id=? AND correlation=? AND run_id IS NULL')
            .run(config.requestId,correlation);
          db.exec('COMMIT');
        } catch (rollback) { db.exec('ROLLBACK'); throw rollback; }
        throw error;
      }
      pending = send();
      try { db.exec('COMMIT'); }
      catch (error) {
        db.exec('ROLLBACK');
        void pending.catch(() => {});
        throw error;
      }
    } else pending = send();
    try {
      const response = await pending;
      const result = await readBoundedResourceDelivery(response, { format:'json', mimeTypes:['application/json'],maxBytes:65_536 });
      const ack = z.object({ runId:z.string(), status:z.literal('queued'), input:z.unknown() }).parse(result);
      crossmintRunPath(ack.runId);
      if (ack.runId.includes(key) || crossmintInputDigest(ack.input) !== hash(payload)) throw Error();
      db.prepare('UPDATE price_checks SET run_id=? WHERE request_id=? AND run_id IS NULL').run(ack.runId,config.requestId);
      return { status:'started', runId:ack.runId, correlation };
    } catch { throw Error('CROSSMINT_QUOTE_OUTCOME_UNKNOWN'); }
  }
  if (!original) throw Error('CROSSMINT_QUOTE_ORIGINAL_REQUIRED');
  const runId = original.run_id ?? (action === 'recover' ? config.originalRunId : undefined);
  if (!runId || runId.includes(key) || (config.originalRunId && config.originalRunId !== runId)) throw Error('CROSSMINT_QUOTE_ORIGINAL_REQUIRED');
  // Previously recorded jobs with a known provider run still support exact GET. Older
  // unknown creates had no random echo marker and cannot be adopted by heuristic matching.
  if (!original.correlation && !original.run_id) throw Error('CROSSMINT_QUOTE_ORIGINAL_UNPROVABLE');
  const correlation = original.correlation;
  const inputDigest = hash(build(config.terms,correlation ?? undefined).body);
  const observed = await readCrossmintCheckout({runId, providerUserId:config.providerUserId,serverKey:key,fulfillment:config.terms.fulfillment}, transport);
  if (observed.inputDigest !== inputDigest) throw Error('CROSSMINT_QUOTE_ORIGINAL_MISMATCH');
  if (!original.run_id) {
    db.prepare('UPDATE price_checks SET run_id=? WHERE request_id=? AND run_id IS NULL').run(runId,config.requestId);
    original = lookup();
    if (original?.run_id !== runId) throw Error('CROSSMINT_QUOTE_ORIGINAL_MISMATCH');
  }
  const safelyBlocked = observed.status === 'blocked' && observed.issue !== 'unrecognized_result';
  if (observed.status === 'cancelled' || safelyBlocked) {
    // Keep the request row and its source binding forever. Release only the unique buyer slot
    // so a separately approved new quote can reuse the established provider identity.
    db.prepare("UPDATE price_checks SET subject='closed:' || request_id WHERE request_id=? AND run_id=?").run(config.requestId,runId);
  }
  if (action !== 'cancel' || ['blocked','failed','succeeded','cancelled'].includes(observed.status)) {
    const reviewed = reviewObservedCrossmintCheckout({runId,providerUserId:config.providerUserId},config.reviewTerms,observed,now);
    if (observed.status === 'succeeded' || observed.issue === 'reconciliation_required')
      return { ...reviewed, correlation, attention:'verify_original_merchant_order_and_payment' };
    return { ...reviewed, correlation };
  }
  const claim = db.prepare('UPDATE price_checks SET cancel_started=1 WHERE request_id=? AND run_id=? AND cancel_started=0').run(config.requestId,runId);
  if (!claim.changes) return { status:'cancel_already_requested_read_original', runId, correlation };
  try {
    const response = await post(prepareCrossmintCancel(runId).path,undefined,key,config.providerUserId,transport);
    const rawAck = await readBoundedResourceDelivery(response,{ format:'json',mimeTypes:['application/json'],maxBytes:8192 });
    const ack = z.object({ status:z.literal('accepted'),runId:z.literal(runId) }).safeParse(rawAck);
    if (!ack.success) throw Error();
    return { status:'cancellation_requested_read_original',runId,correlation };
  } catch { throw Error('CROSSMINT_QUOTE_CANCEL_UNKNOWN_READ_ORIGINAL'); }
}
