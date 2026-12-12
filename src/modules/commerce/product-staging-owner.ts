import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { hash } from '../authority/authority-policy';
import { readBoundedResourceDelivery } from '../resources/read-market-snapshot';
import { getStagingAllowanceForReview } from './crossmint-staging-read';
import { reviewStagingAllowance } from './crossmint-staging-allowance';
import { checkStagingTicket, stagingItem, stagingStatus } from './product-staging';

const api = 'https://staging.crossmint.com/api/unstable';
const providerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const card = z.object({paymentMethodId:providerId, card:z.object({brand:z.string(),last4:z.string()}).nullish()});
const cards = z.object({data:z.array(card).max(100)});
const request = z.object({
  action:z.enum(['view','approve','refresh']),checkoutId:z.uuid(),ticket:z.string().max(80),
  jwt:z.string().max(16384).regex(/^[\w-]+\.[\w-]+\.[\w-]+$/),
  binding:z.string().regex(/^[a-f0-9]{64}$/).optional(),paymentMethodId:providerId.optional(),
}).strict();
const providerBinding = z.object({orderIntentId:providerId,paymentMethodId:providerId});
const verification = z.object({
  environment:z.literal('test'),publicApiKey:z.string().min(1).max(4096),allowanceId:providerId,
});
const pending = z.object({
  rails:z.array(z.object({rail:z.string(),provider:z.string().optional(),status:z.string(),
    credentialFormats:z.array(z.string()).optional()})), verificationConfig:verification.optional(),
});

export async function stagingOwnerAction(db: DatabaseSync, raw: unknown, options: {
  clientKey: string; paused: () => boolean; transport?: typeof fetch; now?: () => number;
}) {
  const input = request.parse(raw);
  if (!/^ck_staging_[\x21-\x7e]{1,8000}$/.test(options.clientKey)) throw Error('PRODUCT_STAGING_CONFIG_INVALID');
  const transport = options.transport ?? fetch;
  const now = options.now ?? Date.now;
  const {checkoutId,ticket,jwt} = input;
  const {state,binding,description,requestId} = checkStagingTicket(db,checkoutId,ticket,now());
  const project = hash(options.clientKey);
  if (state.project && state.project !== project) throw Error('PRODUCT_STAGING_TERMS_MISMATCH');

  async function call(path: string, body?: object) {
    const response = await transport(new Request(api + path,{
      method:body ? 'POST' : 'GET', redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(12_000),
      headers:{'x-api-key':options.clientKey, authorization:'Bearer ' + jwt,origin:'http://localhost:3000',
        accept:'application/json','content-type':'application/json'}, body:body ? JSON.stringify(body) : undefined,
    }));
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Error([401,403].includes(response.status) ? 'PRODUCT_STAGING_SIGN_IN_REQUIRED' : 'PRODUCT_STAGING_PROVIDER_UNAVAILABLE');
    }
    return readBoundedResourceDelivery(response,{format:'json',mimeTypes:['application/json'],maxBytes:65536});
  }
  const view = () => ({...stagingStatus(db,checkoutId,now()), binding,requestId,checkoutId});
  if (input.action === 'view' && !state.card_id) {
    const list = cards.parse(await call('/payment-methods'));
    const choices = list.data.filter(c => c.card?.brand.toLowerCase() === 'visa' && c.card.last4 === '4242')
      .map(c => ({id:c.paymentMethodId,label:'Visa •••• 4242'}));
    return {order:view(),cards:choices};
  }
  if (input.action === 'approve' && input.binding !== binding) throw Error('PRODUCT_STAGING_TERMS_MISMATCH');
  if (input.action === 'approve' && !state.card_id) {
    const list = cards.parse(await call('/payment-methods'));
    if (!input.paymentMethodId || !list.data.some(c => c.paymentMethodId === input.paymentMethodId &&
        c.card?.brand.toLowerCase() === 'visa' && c.card.last4 === '4242')) throw Error('PRODUCT_STAGING_TEST_CARD_REQUIRED');
    // No await between the pause/ticket check, atomic claim and dispatch.
    checkStagingTicket(db,checkoutId,ticket,now());
    if (options.paused()) throw Error('PRODUCT_CHECKOUT_PAUSED');
    const expiresAt = new Date(now() + 30 * 60_000).toISOString();
    const claim = db.prepare(`UPDATE staging_product_reviews SET card_id=?,project=?,valid_until=?
      WHERE checkout_id=? AND binding=? AND card_id IS NULL`)
      .run(input.paymentMethodId,project,expiresAt,checkoutId,binding);
    if (claim.changes) {
      const cents = BigInt(stagingItem.totalMinor);
      const value = String(cents / 100n) + '.' + String(cents % 100n).padStart(2,'0');
      const result = providerBinding.parse(await call('/order-intents',{
        paymentMethodId:input.paymentMethodId, amount:{value,currency:stagingItem.currency},
        merchant:stagingItem.merchant,description,expiresAt,
      }));
      if (result.paymentMethodId !== input.paymentMethodId) throw Error('PRODUCT_STAGING_TERMS_MISMATCH');
      db.prepare('UPDATE staging_product_reviews SET intent_id=? WHERE checkout_id=? AND (intent_id IS NULL OR intent_id=?)')
        .run(result.orderIntentId,checkoutId,result.orderIntentId);
    }
  }
  const current = checkStagingTicket(db,checkoutId,ticket,now()).state;
  if (!current.card_id) throw Error('PRODUCT_STAGING_OWNER_REQUIRED');
  // After an interrupted POST only recover the intent with this unique Yosh description.
  const original = current.intent_id
    ? {orderIntentId:providerId.parse(current.intent_id),raw:await call('/order-intents/' + providerId.parse(current.intent_id))}
    : await getStagingAllowanceForReview({clientKey:options.clientKey,ownerJwt:jwt,description},transport);
  const ids = providerBinding.parse(original.raw);
  if (ids.paymentMethodId !== current.card_id || ids.orderIntentId !== original.orderIntentId ||
      current.project !== project) throw Error('PRODUCT_STAGING_TERMS_MISMATCH');
  const report = reviewStagingAllowance(original.raw,{orderIntentId:original.orderIntentId,
    description,merchant:stagingItem.merchant,totalMinor:stagingItem.totalMinor},now);
  if (Date.parse(report.expiresAt) > Date.parse(String(current.valid_until))) throw Error('PRODUCT_STAGING_TERMS_MISMATCH');
  const result = db.prepare(`UPDATE staging_product_reviews SET intent_id=?,observation=?,revision=revision+1
    WHERE checkout_id=? AND binding=? AND revision=? AND (intent_id IS NULL OR intent_id=?)`)
    .run(ids.orderIntentId,JSON.stringify(report),checkoutId,binding,current.revision,ids.orderIntentId);
  if (!result.changes) throw Error('PRODUCT_STAGING_REFRESH_REQUIRED');
  const rails = pending.parse(original.raw);
  const network = rails.rails.find(r => r.rail === 'agentic-token' && r.provider === 'vic' && r.status === 'pending_verification');
  const verify = report.state === 'network_not_ready' && network && rails.verificationConfig ?
    {orderIntentId:ids.orderIntentId,rails:[network],verificationConfig:rails.verificationConfig} : null;
  return {order:view(),verify};
}
