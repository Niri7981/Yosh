import { isIP } from 'node:net';
import { z } from 'zod';
import { hash } from '../authority/authority-policy';
import type { reviewCrossmintCheckout } from './crossmint-review';

// Request builders hold no credentials. The checkout transport sends only owner-bound runs.
const checkoutPath = '/api/unstable/agent-checkouts';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export function crossmintRunPath(runId: string) {
  // The provider mounts profile collections next to individual runs.
  if (!id.safeParse(runId).success || ['buyer-profiles', 'browser-profiles'].includes(runId.toLowerCase()))
    throw Error('CROSSMINT_READ_BINDING_INVALID');
  return checkoutPath + '/' + runId;
}

const productLink = z.string().max(1024).refine(value => {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return false;
  return url.href === value && url.pathname.length > 1 && !isIP(url.hostname) &&
    /^[a-z\d-]+(?:\.[a-z\d-]+)+$/.test(url.hostname) && !/\.(?:localhost|local|internal|lan)$/.test(url.hostname);
});

export const CrossmintRunTermsSchema = z.object({
  productUrl: productLink, quantity: z.number().int().min(1).max(100),
  maximumMinor: z.string().regex(/^[1-9]\d{0,17}$/), buyerProfileId: id.optional(),
  fulfillment: z.enum(['physical', 'digital']).optional(),
}).strict();
export type CrossmintRunTerms = z.infer<typeof CrossmintRunTermsSchema>;

function prepareRun(input: CrossmintRunTerms, purpose: 'quote' | 'purchase') {
  const parsed = CrossmintRunTermsSchema.safeParse(input);
  if (!parsed.success || (!parsed.data.buyerProfileId && (purpose !== 'quote' || parsed.data.fulfillment !== 'digital')))
    throw Error('CROSSMINT_RUN_TERMS_INVALID');
  const { maximumMinor, quantity, productUrl, buyerProfileId } = parsed.data;
  const cents = BigInt(maximumMinor);
  const amount = String(cents / 100n) + '.' + String(cents % 100n).padStart(2, '0');
  const delivery = parsed.data.fulfillment === 'digital' ? 'for digital delivery only, without shipping' : 'with standard shipping';
  const task = purpose === 'quote'
    ? `Price ${quantity} of this item ${delivery}. Stop at the card payment request. Do not pay or place an order.${buyerProfileId ? '' : ' Do not invent buyer details.'}`
    : `Buy ${quantity} of this item ${delivery}. Request card authorization from the app. Never use another payment method or a saved merchant login.`;
  return {
    method: 'POST' as const, path: checkoutPath,
    body: { request: { startUrl: productUrl, task }, constraints: { maxCost: { amount, currency: 'USD' as const } }, ...(buyerProfileId ? {buyerProfileId} : {}) },
  };
}

export function prepareCrossmintPriceCheck(terms: CrossmintRunTerms, correlation?: string) {
  return correlatedRun(prepareRun(terms, 'quote'), 'quote', correlation);
}
export function prepareCrossmintGuestPriceCheck(terms: CrossmintRunTerms, correlation?: string) {
  if (terms.buyerProfileId || terms.fulfillment !== 'digital') throw Error('CROSSMINT_RUN_TERMS_INVALID');
  const plan = prepareCrossmintPriceCheck(terms, correlation);
  return { ...plan, body: { ...plan.body, offerAlternatives: false as const } };
}
export function prepareCrossmintPurchaseRun(terms: CrossmintRunTerms, correlation?: string) {
  return correlatedRun(prepareRun(terms, 'purchase'), 'checkout', correlation);
}
function correlatedRun(plan: ReturnType<typeof prepareRun>, label: string, correlation?: string) {
  if (correlation === undefined) return plan;
  if (!z.uuid().safeParse(correlation).success) throw Error('CROSSMINT_QUOTE_REFERENCE_INVALID');
  return { ...plan, body: { ...plan.body, request: { ...plan.body.request,
    task: plan.body.request.task + (label === 'checkout' ? ' Stop before placing the order and wait for express payment approval from the app.' : '') +
      ' Yosh ' + label + ' reference ' + correlation + '.' } } };
}
export function prepareCrossmintCancel(runId: string) {
  return { method: 'POST' as const, path: crossmintRunPath(runId) + '/cancel' };
}

// The echo identifies the original URL/cap/task/profile reference. No identity, address,
// session, cookie or merchant instructions are retained from the input object.
export function crossmintInputDigest(input: unknown): string | undefined {
  const echo = z.object({
    request: z.object({ startUrl: productLink, task: z.string().min(1).max(500) }).strict(),
    constraints: z.object({ maxCost: z.object({ amount: z.string().regex(/^(0|[1-9]\d{0,15})\.\d{2}$/), currency: z.literal('USD') }).strict() }).strict(),
    buyerProfileId: id.optional(),
    offerAlternatives: z.literal(false).optional(),
  }).strict().safeParse(input);
  return echo.success ? hash(echo.data) : undefined;
}

export function crossmintPaymentMessageId(sourceOrderId: string, requestId: string) {
  if (!digest.safeParse(sourceOrderId).success || !id.safeParse(requestId).success) throw Error('CROSSMINT_RESPONSE_BINDING_INVALID');
  return 'msg_' + hash(['crossmint.input_response', sourceOrderId, requestId]);
}

const responseBinding = z.object({
  purchaseRun: CrossmintRunTermsSchema, correlation: z.uuid().optional(), sourceOrderId: digest, quoteDigest: digest, requestId: id,
  messageId: z.string().regex(/^msg_[a-zA-Z0-9_-]{1,124}$/), orderIntentId: z.uuid(),
}).strict();
export type CrossmintResponseBinding = z.infer<typeof responseBinding>;

/** Construct the documented single-use payment message for a private transport rehearsal.
 * The caller owns the approved order-intent reference and stable original message ID.
 * A message body confers no authority to transmit it to the provider. */
export function prepareCrossmintPaymentResponse(review: Awaited<ReturnType<typeof reviewCrossmintCheckout>>,
  binding: CrossmintResponseBinding, now = Date.now) {
  const parsed = responseBinding.safeParse(binding);
  if (!parsed.success || review.review !== 'ready_for_owner_review' || review.providerStatus !== 'awaiting_input')
    throw Error('CROSSMINT_RESPONSE_BINDING_INVALID');
  const original = parsed.data;
  const expected = prepareCrossmintPurchaseRun(original.purchaseRun, original.correlation);
  if (original.messageId !== crossmintPaymentMessageId(original.sourceOrderId, original.requestId) ||
      review.inputDigest !== hash(expected.body) || review.sourceOrderId !== original.sourceOrderId ||
      review.quoteDigest !== original.quoteDigest || review.quote.requestId !== original.requestId ||
      review.quote.items.length !== 1 || review.quote.items[0].quantity !== String(original.purchaseRun.quantity) ||
      review.quote.merchantOrigin !== new URL(original.purchaseRun.productUrl).origin ||
      BigInt(review.quote.totalMinor) > BigInt(original.purchaseRun.maximumMinor) || Date.parse(review.quote.expiresAt) <= now())
    throw Error('CROSSMINT_ORIGINAL_REQUEST_MISMATCH');
  return {
    method: 'POST' as const, path: crossmintRunPath(review.runId) + '/messages',
    body: { id: original.messageId, parts: [{ type: 'input_response' as const, action: 'submit' as const,
      requestId: original.requestId, response: { kind: 'payment' as const, orderIntentId: original.orderIntentId } }] },
  };
}
