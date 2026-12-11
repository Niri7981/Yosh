import { expect, it, vi } from 'vitest';
import { prepareCrossmintPriceCheck, prepareCrossmintPurchaseRun, prepareCrossmintCancel,
  prepareCrossmintPaymentResponse, crossmintPaymentMessageId } from '../../src/modules/commerce/crossmint-requests';
import { parseCrossmintCheckout } from '../../src/modules/commerce/crossmint';
import { crossmintMerchantEvidence, reviewObservedCrossmintCheckout, reviewCrossmintCheckout } from '../../src/modules/commerce/crossmint-review';

const terms = { productUrl: 'https://stationer.example/products/pencil', quantity: 1, maximumMinor: '265', buyerProfileId: 'buyer_profile_fixture' };
const readBinding = { runId: 'run_fixture', serverKey: 'sk_production_fixture', providerUserId: 'fixtureOwner' };
const ownerTerms = { merchantOrigin: 'https://stationer.example', productLabel: 'Pencil', quantity: '1', currency: 'USD', maximumMinor: '265' };
const now = () => Date.parse('2028-01-01T00:00:00Z');
const expiresAt = '2028-01-01T00:10:00Z';
const action = {
  type: 'input_response', requestId: 'req_fixture', request: { expiresAt, interaction: {
    kind: 'payment', purpose: 'checkout_payment', method: 'card',
    amount: { kind: 'exact', value: '2.65', currency: 'USD', breakdown: [
      { kind: 'item', label: 'Pencil', quantity: '1', amount: '2.00' },
      { kind: 'tax', label: 'Tax', amount: '0.15' }, { kind: 'shipping', label: 'Shipping', amount: '0.50' },
    ] }, merchant: { name: 'Stationer', countryCode: 'US', url: 'https://stationer.example/store' },
  } },
};

async function review(input: unknown, status = 'awaiting_input') {
  const transport = vi.fn(async (request: RequestInfo | URL) => {
    expect(request).toBeInstanceOf(Request);
    if (!(request instanceof Request)) throw Error();
    expect(request.method).toBe('GET');
    return Response.json({ runId: readBinding.runId, status, input, requiredAction: action });
  });
  const result = await reviewCrossmintCheckout(readBinding, ownerTerms, transport, now);
  expect(transport).toHaveBeenCalledTimes(1);
  return result;
}

it('builds inert price and purchase requests using an operator cap and saved buyer profile', () => {
  for (const plan of [prepareCrossmintPriceCheck(terms), prepareCrossmintPurchaseRun(terms)]) {
    expect(plan).toMatchObject({ method: 'POST', path: '/api/unstable/agent-checkouts', body: {
      request: { startUrl: terms.productUrl }, constraints: { maxCost: { amount: '2.65', currency: 'USD' } }, buyerProfileId: terms.buyerProfileId } });
    expect(plan.body).not.toHaveProperty('browser');
    expect(plan).not.toHaveProperty('headers');
  }
  expect(prepareCrossmintPriceCheck(terms).body.request.task).not.toBe(prepareCrossmintPurchaseRun(terms).body.request.task);
  expect(prepareCrossmintCancel(readBinding.runId)).toEqual({ method: 'POST', path: '/api/unstable/agent-checkouts/run_fixture/cancel' });
  for (const runId of ['buyer-profiles', 'browser-profiles', '../123']) expect(() => prepareCrossmintCancel(runId)).toThrow('CROSSMINT_READ_BINDING_INVALID');
  for (const productUrl of ['https://127.0.0.1/test', 'https://localhost/test', 'https://user:pass@store.example/product',
    'http://stationer.example/product', 'https://stationer.example/product?session=PRIVATE']) {
    expect(() => prepareCrossmintPurchaseRun({ ...terms, productUrl })).toThrow(/^CROSSMINT_RUN_TERMS_INVALID$/);
  }
  expect(() => prepareCrossmintPriceCheck({ ...terms, maximumMinor: '0' })).toThrow('CROSSMINT_RUN_TERMS_INVALID');
});

it('builds one stable original payment message and refuses changed or unproven bindings', async () => {
  const input = prepareCrossmintPurchaseRun(terms).body;
  const checked = await review(input);
  if (checked.review !== 'ready_for_owner_review') throw Error();
  expect(checked.quote.merchantUrl).toBe('https://stationer.example/store');
  const original = { purchaseRun: terms, sourceOrderId: checked.sourceOrderId, quoteDigest: checked.quoteDigest,
    requestId: 'req_fixture', messageId: crossmintPaymentMessageId(checked.sourceOrderId, 'req_fixture'),
    orderIntentId: '613be68d-ed75-49ab-88f2-4843429b3d41' };
  const message = prepareCrossmintPaymentResponse(checked, original, now);
  expect(message).toEqual({ method: 'POST', path: '/api/unstable/agent-checkouts/run_fixture/messages',
    body: { id: original.messageId, parts: [{ type: 'input_response', action: 'submit', requestId: 'req_fixture',
      response: { kind: 'payment', orderIntentId: original.orderIntentId } }] } });
  expect(prepareCrossmintPaymentResponse(checked, original, now)).toEqual(message);
  for (const patch of [{ requestId: 'req_other' }, { quoteDigest: 'b'.repeat(64) }, { sourceOrderId: 'a'.repeat(64) },
    { messageId: 'msg_a_different_retry' }, { purchaseRun: { ...terms, buyerProfileId: 'other' } },
    { purchaseRun: { ...terms, maximumMinor: '264' } }]) {
    expect(() => prepareCrossmintPaymentResponse(checked, { ...original, ...patch }, now)).toThrow('CROSSMINT_ORIGINAL_REQUEST_MISMATCH');
  }
  for (const raw of [prepareCrossmintPriceCheck(terms).body, undefined, { ...input, browser: { profileId: 'store-session' } }]) {
    const incompatible = await review(raw);
    expect(() => prepareCrossmintPaymentResponse(incompatible, original, now)).toThrow('CROSSMINT_ORIGINAL_REQUEST_MISMATCH');
  }
  const stopped = await review(input, 'cancelled');
  expect(() => prepareCrossmintPaymentResponse(stopped, original, now)).toThrow('CROSSMINT_RESPONSE_BINDING_INVALID');
  expect(() => prepareCrossmintPaymentResponse(checked, { ...original, orderIntentId: 'PRIVATE_DATA' }, now))
    .toThrow(/^CROSSMINT_RESPONSE_BINDING_INVALID$/);
  expect(() => prepareCrossmintPaymentResponse(checked, original, () => Date.parse(expiresAt))).toThrow('CROSSMINT_ORIGINAL_REQUEST_MISMATCH');
});

it('matches the correlation of the original merchant checkout when preparing its payment response', async () => {
  const correlation = '613be68d-ed75-49ab-88f2-4843429b3d41';
  const checked = await review(prepareCrossmintPurchaseRun(terms,correlation).body);
  if (checked.review !== 'ready_for_owner_review') throw Error('Expected payment request');
  const original = {purchaseRun:terms,correlation,sourceOrderId:checked.sourceOrderId,quoteDigest:checked.quoteDigest,
    requestId:checked.quote.requestId,messageId:crossmintPaymentMessageId(checked.sourceOrderId,checked.quote.requestId),
    orderIntentId:'98fe12c0-2fa4-43cd-8c5a-58d883c549ea'};
  expect(prepareCrossmintPaymentResponse(checked,original,now).path).toBe('/api/unstable/agent-checkouts/run_fixture/messages');
  for (const other of [undefined,original.orderIntentId])
    expect(() => prepareCrossmintPaymentResponse(checked,{...original,correlation:other},now)).toThrow('CROSSMINT_ORIGINAL_REQUEST_MISMATCH');
});

it('reconciles only the original merchant outcome without inferring settlement or delivery', () => {
  const binding = { runId: readBinding.runId, providerUserId: readBinding.providerUserId };
  const checked = (status: string, raw: object) => reviewObservedCrossmintCheckout(binding, ownerTerms,
    parseCrossmintCheckout(binding.runId, { runId: binding.runId, status, ...raw }), now);
  const receipt = (amount: string, merchantOrderId?: string) => checked('succeeded', { result: { outcome: 'succeeded',
    purchase: { kind: 'receipt_captured', receipt: { total: { amount, currency: 'USD' }, merchantOrderId } } } });
  const valid = receipt('2.65', 'merchant-123');
  const expected = { sourceOrderId: valid.sourceOrderId, totalMinor: '265' };
  expect(crossmintMerchantEvidence(valid, expected)).toEqual({ state: 'receipt_matches', merchantOrderId: 'merchant-123' });
  expect(crossmintMerchantEvidence(receipt('2.65'), expected).state).toBe('order_id_missing');
  expect(crossmintMerchantEvidence(receipt('2.64', 'merchant-123'), expected).state).toBe('receipt_mismatch');
  expect(crossmintMerchantEvidence(checked('succeeded', { result: { outcome:'succeeded', purchase: { kind: 'confirmed_without_receipt' } } }), expected).state)
    .toBe('confirmed_without_receipt');
  expect(crossmintMerchantEvidence(checked('failed', { reason: 'reconciliation_required' }), expected).state).toBe('reconciliation_required');
  expect(crossmintMerchantEvidence(checked('running', {}), expected).state).toBe('no_receipt');
  expect(() => crossmintMerchantEvidence(valid, { ...expected, sourceOrderId: 'b'.repeat(64) })).toThrow('CROSSMINT_ORIGINAL_REQUEST_MISMATCH');
  expect(() => reviewObservedCrossmintCheckout(binding, ownerTerms, { runId:'other', status:'queued' }, now)).toThrow('CROSSMINT_CHECKOUT_INVALID');
});
