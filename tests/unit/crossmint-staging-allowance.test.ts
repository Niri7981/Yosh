import { expect, it } from 'vitest';
import { reviewStagingAllowance } from '../../src/modules/commerce/crossmint-staging-allowance';

const now = () => Date.parse('2028-06-09T12:00:00Z');
const terms = {
  orderIntentId: '6922ffd1-5886-4ce9-be45-4515e853daf8',
  merchant: { name: 'Pentel', url: 'https://www.pentel.com', countryCode: 'US' },
  totalMinor: '959',
  description: 'Pentel eraser test',
};
const amount = { currency: 'USD', total: '9.59', available: '9.59', reserved: '0.00', spent: '0' };
const rail = { rail: 'agentic-token', provider: 'vic', status: 'active', credentialFormats: ['card'] };
const record = {
  orderIntentId: terms.orderIntentId, description: terms.description, merchant: terms.merchant,
  amount, rails: [rail], status: 'active', expiresAt: '2028-06-09T12:40:00Z',
};
function review(patch: Record<string, unknown> = {}) {
  return reviewStagingAllowance({ ...record, ...patch }, terms, now);
}

it('matches the original terms and returns only the whitelisted read-only observation', () => {
  expect(review({
    createdAt: '2028-06-09T19:40:00+08:00',
    merchant: { ...terms.merchant, url: 'https://www.pentel.com/' },
    amount: { ...amount, currency: 'usd', total: '9.590000' },
    paymentMethodId: 'private-reference', verificationConfig: { publicApiKey: 'private-key' },
    credential: { value: 'private-credential' }, rails: [{ ...rail, token: 'private-token' }],
  })).toEqual({
    state: 'verified', environment: 'staging', access: 'read_only', providerStatus: 'active',
    merchant: terms.merchant, currency: 'USD', totalMinor: '959', availableMinor: '959',
    reservedMinor: '0', spentMinor: '0', observedAt: '2028-06-09T12:00:00.000Z',
    createdAt: '2028-06-09T11:40:00.000Z', expiresAt: '2028-06-09T12:40:00.000Z',
    lifetimeMs: 3_600_000, expired: false, visaRailActive: true,
  });
  expect(review()).toMatchObject({ createdAt: null, lifetimeMs: null });
});

it('matches surrounding whitespace in the provider and owner descriptions while preserving internal text', () => {
  expect(reviewStagingAllowance({ ...record, description: '\nPentel eraser test  ' },
    { ...terms, description: '  Pentel eraser test\t' }, now).state).toBe('verified');
  expect(() => review({ description: 'Pentel  eraser test' })).toThrow(/^CROSSMINT_STAGING_ALLOWANCE_MISMATCH$/);
});

it('detects expiry at the time boundary and respects provider cancellation or early expiry', () => {
  expect(review({ expiresAt: '2028-06-09T12:00:00Z' })).toMatchObject({ state: 'expired', expired: true });
  expect(review({ status: 'expired' })).toMatchObject({ state: 'expired', expired: true });
  expect(review({ status: 'cancelled' }).state).toBe('cancelled');
  expect(() => review({ expiresAt: 'not a time' })).toThrow(/^CROSSMINT_STAGING_ALLOWANCE_INVALID$/);
  expect(() => review({ createdAt: '2028-06-09T12:41:00Z' })).toThrow(/^CROSSMINT_STAGING_TIME_INVALID$/);
});

it('requires the selected ID, intended merchant, description, and exact USD cap', () => {
  for (const patch of [
    { orderIntentId: 'oi_other' }, { description: 'unrelated intent' },
    { merchant: { ...terms.merchant, url: 'https://www.pentel.com.example' } },
    { merchant: { ...terms.merchant, url: 'https://www.pentel.com/shop/' } },
    { merchant: { ...terms.merchant, name: 'Other' } }, { merchant: { ...terms.merchant, countryCode: 'GB' } },
    { amount: { ...amount, total: '9.60', available: '9.60' } },
  ]) expect(() => review(patch)).toThrow(/^CROSSMINT_STAGING_ALLOWANCE_MISMATCH$/);
  for (const patch of [
    { merchant: undefined }, { amount: { ...amount, currency: 'EUR' } },
    { merchant: { ...terms.merchant, url: 'https://user@www.pentel.com' } },
    { merchant: { ...terms.merchant, url: 'https://www.pentel.com?token=fixture' } },
  ]) expect(() => review(patch)).toThrow(/^CROSSMINT_STAGING_ALLOWANCE_INVALID$/);
});

it('uses exact cents, rejects malformed or inconsistent balances and reports reservations and spending', () => {
  expect(review({ amount: { ...amount, available: '7.09', spent: '0.25', reserved: '2.25' } }))
    .toMatchObject({ state: 'balance_changed', availableMinor: '709', reservedMinor: '225', spentMinor: '25' });
  expect(() => review({ amount: { ...amount, available: '9.58' } })).toThrow(/^CROSSMINT_STAGING_BALANCE_INVALID$/);
  for (const invalid of ['9.5901', '0.001', '9e0', '-0.01', 9.59, 'NaN', '009.59'])
    expect(() => review({ amount: { ...amount, total: invalid } })).toThrow(/^CROSSMINT_STAGING_ALLOWANCE_INVALID$/);
  expect(reviewStagingAllowance({ ...record, amount: { ...amount, total: '1234567890123456.78', available: '1234567890123456.78' } },
    { ...terms, totalMinor: '123456789012345678' }, now).totalMinor).toBe('123456789012345678');
});

it('requires active Visa with card credential format, even when a fallback is active', () => {
  const fallback = { ...rail, rail: 'encrypted-card' };
  for (const patch of [{ status: 'pending_verification' }, { status: 'error' }, { provider: 'agentpay' },
    { rail: 'spt' }, { credentialFormats: ['network-token'] }, { credentialFormats: undefined }]) {
    expect(review({ rails: [{ ...rail, ...patch }, fallback] }))
      .toMatchObject({ state: 'network_not_ready', visaRailActive: false });
  }
});
