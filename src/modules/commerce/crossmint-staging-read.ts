import { z } from 'zod';
import { readBoundedResourceDelivery } from '../resources/read-market-snapshot';

const collection = 'https://staging.crossmint.com/api/unstable/order-intents';
const binding = z.object({
  clientKey: z.string().max(8192).regex(/^ck_staging_[\x21-\x7e]+$/),
  ownerJwt: z.string().max(16384).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
  description: z.string().trim().min(1).max(256),
}).strict();
const intentId = z.union([z.uuid(), z.string().regex(/^oi_[a-zA-Z0-9_-]{1,125}$/)]);
const identity = z.object({ orderIntentId: intentId, description: z.string().trim() });
const entries = z.array(identity);
const page = z.object({
  data: entries,
  nextCursor: z.string().nullish(),
  previousCursor: z.string().nullish(),
}).strict();

/** Private owner-side read. The caller validates the returned resource and only exposes its summary. */
export async function getStagingAllowanceForReview(input: z.input<typeof binding>, fetchImpl = fetch) {
  const parsed = binding.safeParse(input);
  if (!parsed.success) throw Error('CROSSMINT_STAGING_READ_INPUT_INVALID');
  const { clientKey, ownerJwt, description } = parsed.data;

  async function read(url: string): Promise<unknown> {
    const request = new Request(url, {
      method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
      headers: {
        accept: 'application/json', origin: 'http://localhost:3000',
        'x-api-key': clientKey, authorization: 'Bearer ' + ownerJwt,
      },
    });
    let response: Response;
    try { response = await fetchImpl(request); }
    catch { throw Error('CROSSMINT_STAGING_READ_UNAVAILABLE'); }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) throw Error('CROSSMINT_STAGING_READ_DENIED');
      if (response.status === 404) throw Error('CROSSMINT_STAGING_ALLOWANCE_NOT_FOUND');
      throw Error('CROSSMINT_STAGING_READ_UNAVAILABLE');
    }
    if (response.headers.has('link')) {
      await response.body?.cancel().catch(() => {});
      throw Error('CROSSMINT_STAGING_READ_INCOMPLETE');
    }
    return readBoundedResourceDelivery(response, { format: 'json', mimeTypes: ['application/json'], maxBytes: 65_536 })
      .catch(() => { throw Error('CROSSMINT_STAGING_RESPONSE_INVALID'); });
  }

  const list = await read(collection);
  const parsedPage = page.safeParse(Array.isArray(list) ? { data: list } : list);
  if (!parsedPage.success) throw Error('CROSSMINT_STAGING_RESPONSE_INVALID');
  if (parsedPage.data.nextCursor || parsedPage.data.previousCursor) throw Error('CROSSMINT_STAGING_READ_INCOMPLETE');
  const matches = parsedPage.data.data.filter(item => item.description === description);
  if (matches.length === 0) throw Error('CROSSMINT_STAGING_ALLOWANCE_NOT_FOUND');
  if (matches.length > 1) throw Error('CROSSMINT_STAGING_ALLOWANCE_AMBIGUOUS');
  const { orderIntentId } = matches[0];
  const raw = await read(collection + '/' + orderIntentId);
  const exact = identity.safeParse(raw);
  if (!exact.success || exact.data.orderIntentId !== orderIntentId || exact.data.description !== description)
    throw Error('CROSSMINT_STAGING_RESPONSE_INVALID');
  return { orderIntentId, raw };
}
