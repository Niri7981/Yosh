import { z } from 'zod';

const merchant = z.object({
  name: z.string().min(1).max(150),
  url: z.string().max(512).refine(value => {
    const url = URL.parse(value);
    return url?.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  }),
  countryCode: z.string().regex(/^[A-Z]{2}$/),
});

const id = z.union([z.uuid(), z.string().regex(/^oi_[A-Za-z0-9_-]{1,125}$/)]);
const description = z.string().trim().min(1).max(500);
const timestamp = z.iso.datetime({ offset: true });
const expectedTerms = z.object({
  orderIntentId: id,
  description,
  merchant,
  totalMinor: z.string().regex(/^[1-9]\d{0,17}$/),
});
export type StagingAllowanceTerms = z.infer<typeof expectedTerms>;

// Provider balances are major-unit decimal strings. Accept finer display precision
// only when the discarded digits are all zero.
const usdMinor = z.string().max(32).regex(/^(0|[1-9]\d{0,15})(\.\d{1,2}0*)?$/)
  .transform(decimal => {
    const [dollars, fraction = ''] = decimal.split('.');
    return BigInt(dollars) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
  });

const observation = z.object({
  orderIntentId: id,
  description,
  merchant,
  amount: z.object({
    currency: z.enum(['USD', 'usd']),
    total: usdMinor,
    available: usdMinor,
    reserved: usdMinor,
    spent: usdMinor,
  }),
  status: z.enum(['active', 'cancelled', 'expired']),
  expiresAt: timestamp,
  createdAt: timestamp.nullish(),
  rails: z.array(z.object({
    rail: z.string().max(32),
    provider: z.string().max(32).optional(),
    status: z.string().max(40),
    credentialFormats: z.array(z.string().max(32)).max(10).optional(),
  })).max(20),
});

/**
 * Caller supplies the result of an authenticated GET on the staging host and
 * independently chosen terms. This observation carries no authority to purchase.
 */
export function reviewStagingAllowance(raw: unknown, expected: StagingAllowanceTerms, now = Date.now) {
  const terms = expectedTerms.safeParse(expected);
  const observed = observation.safeParse(raw);
  if (!terms.success) throw Error('CROSSMINT_STAGING_TERMS_INVALID');
  if (!observed.success) throw Error('CROSSMINT_STAGING_ALLOWANCE_INVALID');
  const record = observed.data;
  const target = terms.data;
  const amount = record.amount;
  if (record.orderIntentId !== target.orderIntentId || record.description !== target.description ||
      record.merchant.name !== target.merchant.name || record.merchant.countryCode !== target.merchant.countryCode ||
      new URL(record.merchant.url).href !== new URL(target.merchant.url).href || amount.total.toString() !== target.totalMinor)
    throw Error('CROSSMINT_STAGING_ALLOWANCE_MISMATCH');
  if (amount.total !== amount.available + amount.spent + amount.reserved)
    throw Error('CROSSMINT_STAGING_BALANCE_INVALID');

  const observedAt = now();
  const expiresAt = Date.parse(record.expiresAt);
  const createdAt = record.createdAt ? Date.parse(record.createdAt) : null;
  if (!Number.isFinite(new Date(observedAt).getTime()) || (createdAt !== null && createdAt >= expiresAt))
    throw Error('CROSSMINT_STAGING_TIME_INVALID');

  const visaRailActive = record.rails.some(rail => rail.rail === 'agentic-token' && rail.provider === 'vic' &&
    rail.status === 'active' && rail.credentialFormats?.includes('card'));
  const expired = record.status === 'expired' || expiresAt <= observedAt;
  let state: 'verified' | 'expired' | 'cancelled' | 'network_not_ready' | 'balance_changed';
  if (record.status === 'cancelled') state = 'cancelled';
  else if (expired) state = 'expired';
  else if (!visaRailActive) state = 'network_not_ready';
  else if (amount.available !== amount.total) state = 'balance_changed';
  else state = 'verified';

  return {
    environment: 'staging' as const,
    access: 'read_only' as const,
    state,
    providerStatus: record.status,
    merchant: target.merchant,
    currency: 'USD' as const,
    totalMinor: amount.total.toString(),
    availableMinor: amount.available.toString(),
    reservedMinor: amount.reserved.toString(),
    spentMinor: amount.spent.toString(),
    observedAt: new Date(observedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    createdAt: createdAt === null ? null : new Date(createdAt).toISOString(),
    lifetimeMs: createdAt === null ? null : expiresAt - createdAt,
    expired,
    visaRailActive,
  };
}
