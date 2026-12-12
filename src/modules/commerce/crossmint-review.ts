import { z } from 'zod';
import { atomicAmount } from '../authority/atomic-money';
import { hash } from '../authority/authority-policy';
import { SandboxQuoteSchema, type SandboxQuote } from './order-contract';
import { readCrossmintCheckout, type CrossmintReadBinding, type CrossmintCheckoutObservation } from './crossmint';

// Local operator supplies the requested terms. A matching observation can be shown for
// review. Consumer code cannot convert this read result into an execution permit.
export const CrossmintReviewTerms = z.object({
  merchantOrigin: z.string().url().max(256).refine(value => {
    const url = URL.parse(value);
    return url?.protocol === 'https:' && url.origin === value;
  }), productLabel: z.string().trim().min(1).max(120), quantity: z.string().regex(/^[1-9]\d{0,2}$/),
  currency: z.literal('USD'), maximumMinor: z.string().regex(/^[1-9]\d{0,17}$/),
  previousQuoteDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict();

export async function reviewCrossmintCheckout(binding: CrossmintReadBinding, rawTerms: unknown, fetchImpl = fetch, now = Date.now) {
  const terms = CrossmintReviewTerms.parse(rawTerms);
  return reviewObservedCrossmintCheckout(binding, terms, await readCrossmintCheckout(binding, fetchImpl), now);
}

export function reviewObservedCrossmintCheckout(binding: Pick<CrossmintReadBinding, 'runId' | 'providerUserId'>,
  rawTerms: unknown, observed: CrossmintCheckoutObservation, now = Date.now) {
  if (observed.runId !== binding.runId) throw Error('CROSSMINT_CHECKOUT_INVALID');
  const terms = CrossmintReviewTerms.parse(rawTerms);
  const { quote } = observed;
  const sourceOrderId = hash(['crossmint', binding.providerUserId, observed.runId]);
  const base = { sourceOrderId, inputDigest: observed.inputDigest, provider: 'crossmint', access: 'read_only', runId: observed.runId, providerStatus: observed.status,
    issue: observed.issue ?? null, merchantOrderId: observed.receipt?.merchantOrderId ?? null,
    receiptTotalMinor: observed.receipt?.totalMinor ?? null, receiptCurrency: observed.receipt?.currency ?? null,
    providerResult: observed.resultKind ?? null } as const;
  if (!quote) return { ...base, review: 'no_exact_quote' } as const;
  const digest = hash([binding.providerUserId, observed.runId, quote]);
  const matches = quote.merchantOrigin === terms.merchantOrigin && quote.items.length === 1 &&
    quote.items[0].label === terms.productLabel && quote.items[0].quantity === terms.quantity && quote.currency === terms.currency;
  let review: 'ready_for_owner_review' | 'quote_expired' | 'item_or_merchant_changed' | 'above_cap' | 'quote_changed';
  if (Date.parse(quote.expiresAt) <= now()) review = 'quote_expired';
  else if (!matches) review = 'item_or_merchant_changed';
  else if (atomicAmount(quote.totalMinor) > atomicAmount(terms.maximumMinor)) review = 'above_cap';
  else if (terms.previousQuoteDigest && terms.previousQuoteDigest !== digest) review = 'quote_changed';
  else review = 'ready_for_owner_review';
  return { ...base, review, quoteDigest: digest, quote };
}

type ReviewedCheckout = Awaited<ReturnType<typeof reviewCrossmintCheckout>>;
type OperatorOrderTerms = Pick<SandboxQuote, 'requestId' | 'taskId' | 'product' | 'destinationRef'>;

/** Only call with a review computed by the backend and the operator's order references.
 * A successful mapping can reserve simulated USD. Crossmint has no submit adapter. */
export function crossmintSandboxQuote(reviewed: ReviewedCheckout, terms: OperatorOrderTerms, now = Date.now): SandboxQuote {
  if (reviewed.review !== 'ready_for_owner_review') throw Error('CROSSMINT_QUOTE_NOT_MATCHED');
  const { quote } = reviewed;
  const expiresAt = Date.parse(quote.expiresAt);
  if (expiresAt <= now()) throw Error('CROSSMINT_QUOTE_EXPIRED');
  return SandboxQuoteSchema.parse({
    protocol: 'commerce_sandbox', provider: 'crossmint', currency: quote.currency,
    requestId: terms.requestId, taskId: terms.taskId, product: terms.product, destinationRef: terms.destinationRef,
    sourceDigest: reviewed.quoteDigest, sourceOrderId: reviewed.sourceOrderId, merchant: new URL(quote.merchantOrigin).hostname,
    quantity: Number(quote.items[0].quantity), itemsMinor: quote.itemSubtotalMinor, taxMinor: quote.taxMinor,
    shippingMinor: quote.shippingMinor, feesMinor: quote.feeMinor, amount: quote.totalMinor, expiresAt,
  });
}

/** Compare merchant evidence for the original order. This comparison cannot confirm
 * settlement, shipment, delivery or refund. A mismatch leaves the order unresolved. */
export function crossmintMerchantEvidence(review: ReviewedCheckout, original: { sourceOrderId: string; totalMinor: string }) {
  if (review.sourceOrderId !== original.sourceOrderId || !/^[1-9]\d{0,17}$/.test(original.totalMinor))
    throw Error('CROSSMINT_ORIGINAL_REQUEST_MISMATCH');
  if (review.issue === 'reconciliation_required') return { state: 'reconciliation_required', merchantOrderId: null } as const;
  if (review.providerResult === 'confirmed_without_receipt') return { state: 'confirmed_without_receipt', merchantOrderId: null } as const;
  if (review.providerResult !== 'receipt_captured') return { state: 'no_receipt', merchantOrderId: null } as const;
  if (review.receiptCurrency !== 'USD' || review.receiptTotalMinor !== original.totalMinor)
    return { state: 'receipt_mismatch', merchantOrderId: null } as const;
  if (!review.merchantOrderId) return { state: 'order_id_missing', merchantOrderId: null } as const;
  return { state: 'receipt_matches', merchantOrderId: review.merchantOrderId } as const;
}
