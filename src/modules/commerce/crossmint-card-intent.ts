// Pure builders for the signed-in owner's protected card flow. Network access and
// credentials belong to the owner channel. MCP receives neither card reference.
import { z } from 'zod';
import type { reviewCrossmintCheckout } from './crossmint-review';

type ReviewedCheckout = Awaited<ReturnType<typeof reviewCrossmintCheckout>>;
// The API reference uses UUIDs; the official Agent Cards guide also uses pm_ references.
const methodId = z.union([z.uuid(), z.string().regex(/^pm_[a-zA-Z0-9_-]{1,125}$/)]);
const merchant = z.object({ name: z.string(), url: z.string(), countryCode: z.string() });
const decimal = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);
const intent = z.object({
  orderIntentId: z.uuid(), paymentMethodId: methodId, status: z.literal('active'), merchant,
  expiresAt: z.iso.datetime({ offset: true }),
  amount: z.object({ total: decimal, available: decimal, spent: decimal, reserved: decimal, currency: z.literal('USD') }),
  rails: z.array(z.object({ rail: z.string(), provider: z.string().optional(), status: z.string(), credentialFormats: z.array(z.string()).optional() })).max(20),
});

function minor(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}

export function prepareCrossmintCardIntent(review: ReviewedCheckout, paymentMethodId: string, now = Date.now) {
  if (review.review !== 'ready_for_owner_review' || !methodId.safeParse(paymentMethodId).success) throw Error('CROSSMINT_CARD_TERMS_INVALID');
  const time = now();
  const deadline = Date.parse(review.quote.expiresAt);
  if (!Number.isFinite(deadline) || deadline <= time) throw Error('CROSSMINT_QUOTE_EXPIRED');
  const cents = BigInt(review.quote.totalMinor);
  if (cents <= 0n) throw Error('CROSSMINT_CARD_TERMS_INVALID');
  const cardMerchant = { url: review.quote.merchantUrl, name: review.quote.merchantName, countryCode: review.quote.merchantCountry };
  return {
    method: 'POST' as const, path: '/api/unstable/order-intents' as const,
    body: { paymentMethodId, merchant: cardMerchant, description: 'Single checkout at ' + cardMerchant.name,
      amount: { value: (cents / 100n).toString() + '.' + (cents % 100n).toString().padStart(2,'0'), currency: review.quote.currency },
      expiresAt: new Date(Math.min(deadline, time + 5 * 60_000)).toISOString() },
  };
}

/** Re-read this exact new intent with the same authenticated buyer/project.
 * A suitable network rail being present does not prove the checkout selected it. */
export function verifyCrossmintCardIntent(prepared: ReturnType<typeof prepareCrossmintCardIntent>, expectedOrderIntentId: string,
  raw: unknown, now = Date.now): string {
  const parsed = intent.safeParse(raw);
  if (!parsed.success) throw Error('CROSSMINT_CARD_INTENT_UNAVAILABLE');
  const actual = parsed.data;
  const expected = prepared.body;
  const limit = minor(expected.amount.value);
  if (actual.orderIntentId !== expectedOrderIntentId || actual.paymentMethodId !== expected.paymentMethodId ||
      actual.merchant.url !== expected.merchant.url || actual.merchant.name !== expected.merchant.name ||
      actual.merchant.countryCode !== expected.merchant.countryCode || Date.parse(actual.expiresAt) > Date.parse(expected.expiresAt) ||
      Date.parse(actual.expiresAt) <= now() || minor(actual.amount.total) !== limit || minor(actual.amount.available) !== limit ||
      minor(actual.amount.reserved) !== 0n || minor(actual.amount.spent) !== 0n) throw Error('CROSSMINT_CARD_INTENT_CHANGED');
  if (!actual.rails.some(rail => rail.rail === 'agentic-token' &&
    (rail.provider === 'vic' || rail.provider === 'agentpay') && rail.status === 'active' && rail.credentialFormats?.includes('card')))
    throw Error('CROSSMINT_CARD_NETWORK_VERIFICATION_REQUIRED');
  return actual.orderIntentId;
}
