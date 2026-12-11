import { expect, it } from 'vitest';
import { prepareCrossmintCardIntent, verifyCrossmintCardIntent } from '../../src/modules/commerce/crossmint-card-intent';
import { parseCrossmintCheckout } from '../../src/modules/commerce/crossmint';
import { reviewObservedCrossmintCheckout } from '../../src/modules/commerce/crossmint-review';

const instant = Date.parse('2028-01-01T00:00:00Z');
const now = () => instant;
const method = 'pm_private_fixture';
const orderIntentId = '6922ffd1-5886-4ce9-be45-4515e853daf8';
const merchant = { url: 'https://stationer.example/store', name: 'Stationer', countryCode: 'US' };
function quote(expiry = instant + 12 * 60_000, amount = '1.2') {
  const runId = 'run_fixture';
  const raw = { runId, status: 'awaiting_input', requiredAction: { type: 'input_response', requestId: 'req_fixture',
    request: { expiresAt: new Date(expiry).toISOString(), interaction: { kind: 'payment', purpose: 'checkout_payment',
      method: 'card', merchant, amount: { kind: 'exact', currency: 'USD', value: amount, breakdown: [
        { kind: 'item', label: 'Pencil', quantity: '1', amount },
        { kind: 'shipping', label: 'Shipping', amount: '0' }, { kind: 'tax', label: 'Tax', amount: '0' },
      ] } } } } };
  return reviewObservedCrossmintCheckout({ runId, providerUserId: 'buyer' },
    { merchantOrigin: 'https://stationer.example', productLabel:'Pencil', quantity:'1', currency:'USD', maximumMinor:'120' },
    parseCrossmintCheckout(runId, raw), now);
}
const cardRequest = () => prepareCrossmintCardIntent(quote(), method, now);
const response = () => ({ orderIntentId, paymentMethodId: method, status:'active', merchant,
  expiresAt: new Date(instant + 4 * 60_000).toISOString(),
  amount: { total:'1.2',available:'1.20',spent:'0',reserved:'0.0',currency:'USD' },
  rails: [{ rail:'agentic-token',provider:'vic',status:'active',credentialFormats:['card','network-token'] }] });

it('prepares the owner card request for the exact total, merchant and bounded expiry', () => {
  expect(cardRequest()).toEqual({ method:'POST', path:'/api/unstable/order-intents',
    body: { paymentMethodId: method, merchant, description:'Single checkout at Stationer', amount:{ value:'1.20',currency:'USD' },
      expiresAt:new Date(instant + 5 * 60_000).toISOString() } });
  expect(prepareCrossmintCardIntent(quote(instant + 1230, '0.01'), method, now).body).toMatchObject({
    expiresAt: new Date(instant + 1230).toISOString(), amount:{value:'0.01',currency:'USD'} });
  expect(() => prepareCrossmintCardIntent(quote(), method, () => instant + 12 * 60_000)).toThrow('CROSSMINT_QUOTE_EXPIRED');
  expect(() => prepareCrossmintCardIntent(quote(undefined, '1.21'), method, now)).toThrow('CROSSMINT_CARD_TERMS_INVALID');
});

it('accepts an untouched merchant-bound card-network intent and outputs only its opaque reference', () => {
  for (const provider of ['vic','agentpay']) {
    const raw = response();
    raw.rails[0].provider = provider;
    const checked = verifyCrossmintCardIntent(cardRequest(), orderIntentId,
      { ...raw, verificationConfig: { allowanceId:'private',publicApiKey:'private' } }, now);
    expect(checked).toBe(orderIntentId);
    expect(checked).not.toContain(method);
  }
});

it('rejects price, card, merchant, expiry and balance changes before exposing a reference', () => {
  const base = response();
  for (const patch of [
    { orderIntentId:'34965a3a-f679-4980-8b26-0008a6cb80a8' }, { paymentMethodId:'pm_another' },
    { merchant:{...merchant,url:'https://stationer.example/different'} }, { merchant:{...merchant,countryCode:'NZ'} },
    { amount:{...base.amount,total:'1.21',available:'1.21'} }, { amount:{...base.amount,available:'1.19'} },
    { amount:{...base.amount,reserved:'0.01'} }, { amount:{...base.amount,spent:'0.01'} },
    { expiresAt:new Date(instant).toISOString() }, { expiresAt:new Date(instant + 5 * 60_000 + 1).toISOString() },
  ]) expect(() => verifyCrossmintCardIntent(cardRequest(), orderIntentId, { ...base, ...patch }, now))
    .toThrow(/^CROSSMINT_CARD_INTENT_CHANGED$/);
  for (const patch of [{ amount:{...base.amount,currency:'EUR'} }, { status:'cancelled' }, { amount:{...base.amount,total:'1e0'} }])
    expect(() => verifyCrossmintCardIntent(cardRequest(), orderIntentId, { ...base,...patch }, now)).toThrow(/^CROSSMINT_CARD_INTENT_UNAVAILABLE$/);
});

it('refuses unsupported, unverified, fallback or non-card credential rails', () => {
  const base = response();
  for (const patch of [{ status:'pending_verification' }, { provider:'unsupported' }, { provider:undefined },
    { rail:'encrypted-card' }, { rail:'spt' }, { credentialFormats:['network-token'] }]) {
    const raw = { ...base, rails:[{...base.rails[0], ...patch}] };
    expect(() => verifyCrossmintCardIntent(cardRequest(), orderIntentId, raw, now)).toThrow(/^CROSSMINT_CARD_NETWORK_VERIFICATION_REQUIRED$/);
  }
});

it('refuses a raw number, key or free text in the payment method field with a stable redacted error', () => {
  for (const privateText of ['1234567890123456', 'sk_production_fixtureKey', 'private card number: 42']) {
    expect(() => prepareCrossmintCardIntent(quote(), privateText, now)).toThrow(/^CROSSMINT_CARD_TERMS_INVALID$/);
    expect(() => verifyCrossmintCardIntent(cardRequest(), orderIntentId, { ...response(), paymentMethodId:privateText }, now))
      .toThrow(/^CROSSMINT_CARD_INTENT_UNAVAILABLE$/);
  }
});
