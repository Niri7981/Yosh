import { z } from 'zod';
import { smallJson } from '../http/local-request';
import type { SpendPrincipal } from '../authority/spend-grant';
import { openCrossmintOperatorDatabase, readCheckoutAccount } from './owner-files';
import { productPurchaseErrors } from './product-purchase-contract';
import { productPurchase } from './product-purchase';

export async function handleProductCheckout(request: Request, action: 'request' | 'status', options: {
  authenticate: (request: Request) => SpendPrincipal; directory: () => string; online: boolean; stagingOwnerPage?: boolean; paused: (member: string) => boolean;
  assertActive?: () => void;
}) {
  let principal: SpendPrincipal;
  try { principal = options.authenticate(request); }
  catch { return Response.json({code:'AGENT_UNAUTHORIZED'},{status:401}); }
  try {
    const input = await smallJson(request,4096);
    if (!options.stagingOwnerPage && z.object({environment:z.literal('staging')}).safeParse(input).success)
      return Response.json({code:'PRODUCT_STAGING_USE_COMMERCE_DEV'},{status:422});
    const directory = options.directory();
    const db = openCrossmintOperatorDatabase(directory);
    try {
      const result = await productPurchase({ db, principal, input, action, online:options.online,
        account: () => readCheckoutAccount(directory), paused: () => options.paused(principal.cardMemberId),
        assertActive: () => {
          options.assertActive?.();
          try {
            const current = options.authenticate(request);
            if (current.cardMemberId !== principal.cardMemberId || current.connectionId !== principal.connectionId ||
                current.connectionGeneration !== principal.connectionGeneration) throw Error();
          } catch { throw Error('AGENT_UNAUTHORIZED'); }
        } });
      return Response.json(result,{headers:{'cache-control':'no-store'}});
    } finally { db.close(); }
  } catch (error) {
    const code = error instanceof z.ZodError ? 'PRODUCT_INPUT_INVALID' :
      error instanceof Error && productPurchaseErrors.includes(error.message) ? error.message : 'PRODUCT_STATE_UNAVAILABLE';
    return Response.json({code},{status:code === 'AGENT_UNAUTHORIZED' ? 401 : code === 'PRODUCT_REQUEST_NOT_FOUND' ? 404 : code === 'PRODUCT_REQUEST_CONFLICT' ? 409 : 422});
  }
}
