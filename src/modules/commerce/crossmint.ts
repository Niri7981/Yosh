import { z } from 'zod';
import { crossmintInputDigest, crossmintRunPath } from './crossmint-requests';
import { readBoundedResourceDelivery } from '../resources/read-market-snapshot';

// Agent Checkouts only runs in production. This adapter reads a previously bound run.
// It has no create, message, card enrollment, order intent or payment operation.
const checkoutOrigin = 'https://www.crossmint.com';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const status = z.enum(['queued', 'running', 'awaiting_input', 'succeeded', 'blocked', 'failed', 'cancelled']);
const decimal = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);
const label = z.string().trim().min(1).max(120).regex(/^[\p{L}\p{M}\p{N} .,'’()&+:/_-]+$/u);
const quoteLine = z.object({
  kind: z.enum(['item', 'tax', 'shipping', 'fee']),
  label, quantity: z.string().regex(/^[1-9]\d{0,2}$/).optional(), amount: decimal.optional(),
  pending: z.literal(false).optional(), included: z.boolean().optional(),
  discounts: z.array(z.object({ amount: z.string().regex(/^-(0|[1-9]\d{0,15})(\.\d{1,2})?$/) })).max(20).optional(),
});
const quoteRequest = z.object({
  type: z.literal('input_response'), requestId: id,
  request: z.object({
    expiresAt: z.iso.datetime({ offset: true }),
    interaction: z.object({
      kind: z.literal('payment'), purpose: z.literal('checkout_payment'), method: z.literal('card'),
      amount: z.object({ kind: z.literal('exact'), currency: z.literal('USD'), value: decimal, breakdown: z.array(quoteLine).min(1).max(64) }),
      merchant: z.object({ url: z.string().url().max(512), name: z.string().refine(value => value === value.trim()).pipe(label), countryCode: z.string().regex(/^[A-Z]{2}$/) }),
    }),
  }),
});
const purchaseResult = z.object({
  outcome: z.literal('succeeded'),
  purchase: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('confirmed_without_receipt') }),
    z.object({ kind: z.literal('receipt_captured'), receipt: z.object({
      total: z.object({ amount: decimal, currency: z.literal('USD') }),
      merchantOrderId: z.string().regex(/^[A-Za-z0-9#_-]{1,100}$/).optional(),
    }) }),
  ]),
});
const header = z.object({ runId: id, status, input: z.unknown().optional(), requiredAction: z.unknown().optional(), result: z.unknown().optional(), reason: z.unknown().optional() });
const failures = z.enum(['reconciliation_required', 'cost_limit', 'accounting_unavailable', 'cancelled', 'model_error',
  'runtime_error', 'browser_session_lost', 'browser_location_unsupported', 'input_expired']);
const blocked = z.enum(['policy.max_cost_exceeded', 'product.item_unavailable', 'product.requested_option_unavailable',
  'merchant.fulfillment_unavailable', 'merchant.human_verification_required', 'merchant.access_blocked',
  'merchant.payment_declined', 'merchant.checkout_error', 'merchant.no_safe_path']);

function cents(amount: string): bigint {
  const [whole, fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.padEnd(2, '0'));
}

function exactQuote(raw: unknown, fulfillment: 'physical' | 'digital') {
  const parsed = quoteRequest.safeParse(raw);
  if (!parsed.success) return;
  const action = parsed.data;
  const { amount, merchant } = action.request.interaction;
  const url = new URL(merchant.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port) return;
  const items: { label: string; quantity: string; amountMinor: string }[] = [];
  const subtotal = { item: 0n, shipping: 0n, tax: 0n, fee: 0n };
  let hasShipping = false;
  let hasTax = false;
  let taxIncluded = false;
  for (const line of amount.breakdown) {
    if (line.kind === 'tax') hasTax = true;
    if (line.kind === 'shipping') hasShipping = true;
    if (line.kind !== 'item' && (line.quantity !== undefined || line.discounts !== undefined)) return;
    if (line.included) {
      if (line.kind !== 'tax' || line.amount !== undefined) return;
      taxIncluded = true;
      continue;
    }
    if (line.amount === undefined) return;
    let value = cents(line.amount);
    if (line.kind === 'item') {
      if (!line.quantity) return;
      // Item amounts already cover the entire quantity. Discounts are negative line adjustments.
      for (const discount of line.discounts ?? []) value += cents(discount.amount);
      if (value < 0n) return;
      items.push({ label: line.label, quantity: line.quantity, amountMinor: String(value) });
    }
    subtotal[line.kind] += value;
  }
  const total = cents(amount.value);
  if (!items.length || (fulfillment === 'physical' && (!hasTax || !hasShipping)) || (fulfillment === 'digital' && subtotal.shipping !== 0n) || total <= 0n ||
      subtotal.item + subtotal.shipping + subtotal.tax + subtotal.fee !== total) return;
  return {
    requestId: action.requestId, expiresAt: action.request.expiresAt,
    merchantUrl: merchant.url, merchantOrigin: url.origin, merchantName: merchant.name, merchantCountry: merchant.countryCode, items,
    // Equal totals can conceal a change from delivery to pickup. Preserve the reviewed
    // line labels and their values in the digest and in the owner's price breakdown.
    charges: amount.breakdown.filter(line => line.kind !== 'item').map(line => ({
      kind: line.kind, label: line.label, included: line.included === true,
      amountMinor: line.amount === undefined ? null : String(cents(line.amount)),
    })),
    itemSubtotalMinor: String(subtotal.item), shippingMinor: String(subtotal.shipping),
    taxMinor: String(subtotal.tax), taxIncluded, feeMinor: String(subtotal.fee), totalMinor: String(total), currency: amount.currency,
  };
}

export type CrossmintCheckoutObservation = {
  runId: string;
  status: z.infer<typeof status>;
  inputDigest?: string;
  quote?: NonNullable<ReturnType<typeof exactQuote>>;
  receipt?: { totalMinor: string; currency: 'USD'; merchantOrderId?: string };
  resultKind?: 'receipt_captured' | 'confirmed_without_receipt';
  issue?: z.infer<typeof failures> | z.infer<typeof blocked> | 'input_or_quote_unavailable' | 'unrecognized_result';
};

// Project allowlisted evidence only. Merchant confirmation and receipts never prove physical delivery.
export function parseCrossmintCheckout(runId: string, value: unknown, fulfillment: 'physical' | 'digital' = 'physical'): CrossmintCheckoutObservation {
  const result = header.safeParse(value);
  if (!result.success || result.data.runId !== runId) throw Error('CROSSMINT_CHECKOUT_INVALID');
  const run = result.data;
  const observation: CrossmintCheckoutObservation = { runId: run.runId, status: run.status };
  const inputDigest = crossmintInputDigest(run.input);
  if (inputDigest) observation.inputDigest = inputDigest;
  if (run.status === 'awaiting_input') {
    const quote = exactQuote(run.requiredAction, fulfillment);
    return quote ? { ...observation, quote } : { ...observation, issue: 'input_or_quote_unavailable' };
  }
  if (run.status === 'succeeded') {
    const outcome = purchaseResult.safeParse(run.result);
    if (!outcome.success) return { ...observation, issue: 'unrecognized_result' };
    const purchase = outcome.data.purchase;
    observation.resultKind = purchase.kind;
    if (purchase.kind === 'receipt_captured') {
      const { total, merchantOrderId } = purchase.receipt;
      observation.receipt = { totalMinor: String(cents(total.amount)), currency: total.currency, merchantOrderId };
    }
  }
  if (run.status === 'failed') observation.issue = failures.safeParse(run.reason).data ?? 'unrecognized_result';
  if (run.status === 'blocked') {
    const outcome = z.object({ outcome: z.literal('blocked'), code: blocked }).safeParse(run.result);
    observation.issue = outcome.data?.code ?? 'unrecognized_result';
  }
  return observation;
}

export type CrossmintReadBinding = Readonly<{ runId: string; providerUserId: string; serverKey: string; fulfillment?: 'physical' | 'digital' }>;

export async function readCrossmintCheckout(binding: CrossmintReadBinding, fetchImpl = fetch): Promise<CrossmintCheckoutObservation> {
  // The caller loads the original run and owning Crossmint user from trusted local configuration.
  if (!/^[A-Za-z0-9_.:@|+-]{1,200}$/.test(binding.providerUserId)
      || !/^sk_production_[A-Za-z0-9_-]{1,512}$/.test(binding.serverKey)) throw Error('CROSSMINT_READ_BINDING_INVALID');
  const request = new Request(checkoutOrigin + crossmintRunPath(binding.runId), {
    method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(10_000),
    headers: { accept: 'application/json', 'X-API-KEY': binding.serverKey, 'x-crossmint-user-id': binding.providerUserId },
  });
  const response = await fetchImpl(request).catch(() => { throw Error('CROSSMINT_READ_UNAVAILABLE'); });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) throw Error('CROSSMINT_READ_DENIED');
    if (response.status === 404) throw Error('CROSSMINT_RUN_NOT_FOUND');
    throw Error('CROSSMINT_READ_UNAVAILABLE');
  }
  const value = await readBoundedResourceDelivery(response, { format: 'json', mimeTypes: ['application/json'], maxBytes: 65_536 })
    .catch(() => { throw Error('CROSSMINT_CHECKOUT_INVALID'); });
  const observation = parseCrossmintCheckout(binding.runId, value, binding.fulfillment);
  // Merchant-controlled labels and order references can contain reflected request data.
  if (JSON.stringify(observation).includes(binding.serverKey)) throw Error('CROSSMINT_CHECKOUT_INVALID');
  return observation;
}
