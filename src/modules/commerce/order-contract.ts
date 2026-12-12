import { z } from 'zod';
import { hash } from '../authority/authority-policy';
import { atomicAmount } from '../authority/atomic-money';

const minor = z.string().regex(/^(0|[1-9]\d{0,17})$/);
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
export const commerceOperation = 'commerce.order.purchase';
export const sandboxMoney = { network: 'commerce:sandbox', assetId: 'iso4217:USD', assetDecimals: 2 } as const;

// This test rail has no credentials, network transport or production counterpart.
export const SandboxQuoteSchema = z.object({
  protocol: z.literal('commerce_sandbox'), provider: z.enum(['fixture-store','crossmint','crossmint-rehearsal']), currency: z.literal('USD'),
  requestId: identifier, taskId: identifier, merchant: z.string().regex(/^[a-zA-Z0-9._-]{1,180}$/), product: identifier,
  sourceOrderId: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  sourceDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  quantity: z.number().int().positive().max(100), destinationRef: identifier,
  itemsMinor: minor, taxMinor: minor, shippingMinor: minor, feesMinor: minor, amount: minor,
  expiresAt: z.number().int().positive().safe(),
}).strict().refine(q => (q.provider !== 'fixture-store') === (q.sourceDigest !== undefined) && (q.provider !== 'fixture-store') === (q.sourceOrderId !== undefined), 'COMMERCE_SOURCE_BINDING_REQUIRED')
  .refine(q => atomicAmount(q.amount) > 0n &&
  [q.itemsMinor, q.taxMinor, q.shippingMinor, q.feesMinor].reduce((sum, part) => sum + atomicAmount(part), 0n) === atomicAmount(q.amount),
  'COMMERCE_TOTAL_INVALID');
export type SandboxQuote = z.infer<typeof SandboxQuoteSchema>;

export const SandboxOutcomeSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('declined'), purchaseId: z.uuid() }).strict(),
  z.object({ state: z.literal('settled'), purchaseId: z.uuid(), merchantOrderId: identifier, receiptId: identifier,
    currency: z.literal('USD'), totalMinor: minor, fulfillment: z.enum(['pending','fulfilled']) }).strict(),
]);
export type SandboxOutcome = z.infer<typeof SandboxOutcomeSchema>;

// Grant scope includes the specific request ID and every owner-reviewed checkout term.
export function sandboxGrantScope(quote: SandboxQuote) {
  return { ...sandboxMoney, providerId: quote.provider, resourceId: 'order-' + hash(SandboxQuoteSchema.parse(quote)),
    operation: commerceOperation, payTo: quote.merchant, paymentScheme: 'commerce_sandbox' } as const;
}

// The same identity is displayed before consent and reserved once consent is present.
export function rehearsalPurchaseId(wallet: string, principal: {cardMemberId: string; connectionId: string; connectionGeneration: number}, requestId: string) {
  return rehearsalUuid(['crossmint-rehearsal', wallet, principal.cardMemberId, principal.connectionId, principal.connectionGeneration, requestId]);
}

export function rehearsalUuid(parts: readonly unknown[]) {
  const hex = hash(parts);
  return [hex.slice(0,8), hex.slice(8,12), '8' + hex.slice(13,16), 'a' + hex.slice(17,20), hex.slice(20,32)].join('-');
}
