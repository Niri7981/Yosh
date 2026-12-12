import { expect, it, vi } from 'vitest';
import { getStagingAllowanceForReview } from '../../src/modules/commerce/crossmint-staging-read';

const collection = 'https://staging.crossmint.com/api/unstable/order-intents';
const input = { clientKey: 'ck_staging_fixture', ownerJwt: 'test.owner.signature', description: 'Pentel eraser test' };
const listed = { description: input.description, orderIntentId: '621d5012-5123-4647-9a26-7269e8a42f23' };
const fresh = { ...listed, amount: { total: '9.59' } };

it.each([[listed], { data: [listed], nextCursor: null }].map(list => ({ list })))(
  'reads the unique matching resource under the owner session, then returns its fresh details', async ({ list }) => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(list))
      .mockResolvedValueOnce(Response.json(fresh));
    await expect(getStagingAllowanceForReview(input, transport)).resolves.toEqual({ orderIntentId: listed.orderIntentId, raw: fresh });
    const requests = transport.mock.calls.map(([request]) => {
      if (!(request instanceof Request)) throw Error('Expected a Request');
      expect(request.method).toBe('GET');
      expect(request.body).toBeNull();
      expect(request.signal).toBeInstanceOf(AbortSignal);
      expect(request.redirect).toBe('error');
      expect(request.cache).toBe('no-store');
      expect(request.credentials).toBe('omit');
      expect(request.headers.get('authorization')).toBe('Bearer ' + input.ownerJwt);
      expect(request.headers.get('x-api-key')).toBe(input.clientKey);
      expect(request.headers.get('origin')).toBe('http://localhost:3000');
      return request.url;
    });
    expect(requests).toEqual([collection, collection + '/' + listed.orderIntentId]);
  });

it('supports prefixed order intent IDs without treating the ID as a URL or path', async () => {
  const record = { ...listed, orderIntentId: 'oi_staging-1' };
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([record])).mockResolvedValueOnce(Response.json(record));
  await expect(getStagingAllowanceForReview(input, transport)).resolves.toEqual({ orderIntentId: record.orderIntentId, raw: record });
});

it('matches padded labels from the provider in both the list and the fresh read', async () => {
  const record = { ...listed, description: '  ' + listed.description + '  ' };
  const exact = { ...fresh, description: listed.description + '\n' };
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([record])).mockResolvedValueOnce(Response.json(exact));
  await expect(getStagingAllowanceForReview(input, transport)).resolves.toEqual({ orderIntentId: listed.orderIntentId, raw: exact });
});

it.each([
  { data: [], error: 'ALLOWANCE_NOT_FOUND' },
  { data: [listed, listed], error: 'ALLOWANCE_AMBIGUOUS' },
  { data: [listed, { ...listed, orderIntentId: 'oi_other', description: listed.description + ' ' }], error: 'ALLOWANCE_AMBIGUOUS' },
  { data: { data: [listed], nextCursor: 'next' }, error: 'READ_INCOMPLETE' },
  { data: { data: [listed], unknownPagination: 2 }, error: 'RESPONSE_INVALID' },
  { data: [{ ...listed, orderIntentId: '../credentials' }], error: 'RESPONSE_INVALID' },
])('stops before the second GET on $error', async ({ data, error }) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(data));
  await expect(getStagingAllowanceForReview(input, transport)).rejects.toThrow('CROSSMINT_STAGING_' + error);
  expect(transport).toHaveBeenCalledTimes(1);
});

it.each([{ ...listed, description: 'different' }, { ...listed, orderIntentId: '88fe4970-7768-43d3-b439-47cbc05919c5' }])(
  'rejects a changed binding between the two GETs', async actual => {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([listed])).mockResolvedValueOnce(Response.json(actual));
    await expect(getStagingAllowanceForReview(input, transport)).rejects.toThrow('CROSSMINT_STAGING_RESPONSE_INVALID');
  });

it.each([
  { clientKey: 'ck_production_fixture' }, { clientKey: 'sk_staging_fixture' },
  { ownerJwt: 'missing' }, { ownerJwt: input.ownerJwt + '\r\nx-other: value' },
  { origin: 'https://example.org' },
])('rejects the wrong environment, credential format or an origin override before I/O', async changes => {
  const transport = vi.fn<typeof fetch>();
  await expect(getStagingAllowanceForReview({ ...input, ...changes }, transport)).rejects.toThrow('CROSSMINT_STAGING_READ_INPUT_INVALID');
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  [401, 'READ_DENIED'], [403, 'READ_DENIED'], [404, 'ALLOWANCE_NOT_FOUND'],
  [302, 'READ_UNAVAILABLE'], [503, 'READ_UNAVAILABLE'],
] as const)('maps status %d without returning provider errors', async (status, code) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ detail: input.ownerJwt }, { status }));
  await expect(getStagingAllowanceForReview(input, transport)).rejects.toEqual(Error('CROSSMINT_STAGING_' + code));
});

it('returns only a stable error on timeout and oversized JSON', async () => {
  const timeout = vi.fn<typeof fetch>().mockRejectedValue(Error(input.ownerJwt));
  await expect(getStagingAllowanceForReview(input, timeout)).rejects.toEqual(Error('CROSSMINT_STAGING_READ_UNAVAILABLE'));
  const tooLarge = vi.fn<typeof fetch>().mockResolvedValue(Response.json('x'.repeat(65_536)));
  await expect(getStagingAllowanceForReview(input, tooLarge)).rejects.toEqual(Error('CROSSMINT_STAGING_RESPONSE_INVALID'));
});
