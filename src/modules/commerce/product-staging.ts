import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { hash } from '../authority/authority-policy';
import { ProductPurchaseInput } from './product-purchase-contract';

// Agent Checkouts has no staging merchant checkout. The known fixture total is
// independent of agent input; only the card authorization goes to Crossmint.
export const stagingItem = {
  productLabel: 'April Coloring Page',
  productUrl: 'https://madewithhappy.myshopify.com/products/april-coloring-page',
  merchant: { name: 'Made with HAPPY', url: 'https://madewithhappy.myshopify.com', countryCode: 'US' },
  quantity: 1, currency: 'USD', totalMinor: '100', fulfillment: 'digital',
} as const;

export function validateStagingItem(terms: z.infer<typeof ProductPurchaseInput>) {
  if (terms.environment !== 'staging' || terms.productUrl !== stagingItem.productUrl ||
      terms.productLabel !== stagingItem.productLabel || terms.quantity !== stagingItem.quantity ||
      terms.fulfillment !== stagingItem.fulfillment || BigInt(terms.maximumMinor) < BigInt(stagingItem.totalMinor)) throw Error('PRODUCT_STAGING_TERMS_MISMATCH');
}

export function stagingTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS staging_product_reviews (
    checkout_id TEXT PRIMARY KEY, binding TEXT NOT NULL, ticket_hash TEXT, ticket_until INTEGER,
    card_id TEXT, project TEXT, valid_until TEXT, intent_id TEXT UNIQUE, observation TEXT, revision INTEGER NOT NULL DEFAULT 0)`);
}

export function stagingOrder(db: DatabaseSync, checkoutId: string) {
  if (!z.uuid().safeParse(checkoutId).success) throw Error('PRODUCT_STAGING_REQUEST_INVALID');
  const row = db.prepare('SELECT owner, binding, terms FROM product_requests WHERE checkout_id=?').get(checkoutId);
  if (!row) throw Error('PRODUCT_REQUEST_NOT_FOUND');
  const terms = ProductPurchaseInput.parse(JSON.parse(String(row.terms)));
  validateStagingItem(terms);
  if (row.binding !== hash([row.owner,terms])) throw Error('PRODUCT_STAGING_TERMS_MISMATCH');
  const binding = hash([checkoutId,row.binding,stagingItem]);
  db.prepare('INSERT OR IGNORE INTO staging_product_reviews(checkout_id,binding) VALUES (?,?)').run(checkoutId,binding);
  const state = db.prepare('SELECT * FROM staging_product_reviews WHERE checkout_id=?').get(checkoutId);
  if (!state || state.binding !== binding) throw Error('PRODUCT_STAGING_TERMS_MISMATCH');
  return { state, binding, requestId: terms.requestId, description: 'Yosh staging ' + checkoutId };
}

const evidence = z.object({
  state: z.enum(['verified','network_not_ready','balance_changed','expired','cancelled']),
  observedAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  spentMinor: z.string().regex(/^\d+$/), reservedMinor: z.string().regex(/^\d+$/),
}).strip();
export function stagingStatus(db: DatabaseSync, checkoutId: string, now = Date.now()) {
  const {state} = stagingOrder(db,checkoutId);
  const observation = state.observation ? evidence.parse(JSON.parse(String(state.observation))) : null;
  const status = observation && Date.parse(observation.expiresAt) <= now ? 'expired' :
    observation?.state ?? (state.card_id ? 'checking_original_authorization' : 'awaiting_owner_confirmation');
  return { environment:'staging' as const, quoteSource:'test_fixture' as const, ...stagingItem,
    status, lastObservation: observation };
}

// A local owner action opens the short-lived ticket. Agent status never returns it.
export function issueStagingTicket(db: DatabaseSync, checkoutId: string, now = Date.now()) {
  stagingTable(db);
  stagingOrder(db,checkoutId);
  const ticket = randomBytes(32).toString('base64url');
  db.prepare('UPDATE staging_product_reviews SET ticket_hash=?,ticket_until=? WHERE checkout_id=?')
    .run(hash(ticket),now + 30 * 60_000,checkoutId);
  return ticket;
}

export function checkStagingTicket(db: DatabaseSync, checkoutId: string, ticket: unknown, now: number) {
  if (typeof ticket !== 'string' || !/^[\w-]{43}$/.test(ticket)) throw Error('PRODUCT_STAGING_OWNER_REQUIRED');
  const row = db.prepare('SELECT ticket_hash,ticket_until FROM staging_product_reviews WHERE checkout_id=?').get(checkoutId);
  if (!row || row.ticket_hash !== hash(ticket) || Number(row.ticket_until) <= now) throw Error('PRODUCT_STAGING_OWNER_REQUIRED');
  return stagingOrder(db,checkoutId);
}
