import { randomUUID } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, expect, it, vi } from 'vitest';
import { ensurePortableProfile, portableLedgerFile, portableProfileDirectory } from '../../src/modules/portable/profile';
import { openPortableServer } from '../../src/modules/portable/server';
import { PurchaseLedger } from '../../src/modules/purchases/purchase-ledger';

const roots: string[] = [];
function freshParent() {
  const root = mkdtempSync(join(tmpdir(), 'yosh-portable-'));
  roots.push(root);
  vi.stubEnv('YOSH_PORTABLE_DATA_PARENT', root);
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true});
});
async function connect() {
  const runtime = openPortableServer();
  const client = new Client({name: 'portable-test', version: '1'});
  const [a,b] = InMemoryTransport.createLinkedPair();
  await runtime.server.connect(b);
  await client.connect(a);
  return { client, async call(name: string, args = {}) {
    const result = await client.callTool({name, arguments: args});
    if (result.isError) throw new Error(JSON.stringify(result.content));
    const item = Array.isArray(result.content) ? result.content[0] : undefined;
    if (!item || item.type !== 'text') throw new Error('Missing tool output');
    return JSON.parse(item.text);
  }, async close() { await client.close(); await runtime.server.close(); runtime.close(); } };
}
it('serves the OS-bound Devnet ledger, preserves identity and existing daily controls across restarts, and rejects a caller-selected principal', async () => {
  freshParent();
  const first = await connect();
  const profile = ensurePortableProfile();
  try {
    expect((await first.client.listTools()).tools.map(t => t.name).sort()).toEqual(
      ['get_spending_status', 'list_account_purchases', 'read_account_result']);
    expect(await first.call('get_spending_status')).toMatchObject({
      accountId: profile.accountId, agent: {id: profile.memberId, label: 'Codex'},
      environment: 'live_devnet', walletAddress: null, paymentExecutionAvailable: false, dailyLimitAtomic: null,
    });
    expect(await first.call('list_account_purchases')).toMatchObject({
      entries: [], nextBefore: null, totals: {paidAtomic: '0', reservedAtomic: '0'}
    });
    await expect(first.call('list_account_purchases', { memberId: randomUUID() })).rejects.toThrow();
    await expect(first.call('list_account_purchases', { from: 200, until: 100 })).rejects.toThrow('ACCOUNT_READ_INPUT_INVALID');
    await expect(first.call('read_account_result', { purchaseId: randomUUID() })).rejects.toThrow('ACCOUNT_RESULT_NOT_AVAILABLE');
  } finally { await first.close(); }
  const core = new PurchaseLedger(portableLedgerFile(profile.directory), {
    managed: true, mode: 'live_devnet', walletIdentity: 'portable:' + profile.accountId,
  });
  try { core.setDailyLimit('15000', 'live_devnet'); } finally { core.close(); }
  const reopened = await connect();
  try {
    expect(await reopened.call('get_spending_status')).toMatchObject({
      accountId: profile.accountId, agent: {id:profile.memberId}, dailyLimitAtomic: '15000',
    });
  } finally { await reopened.close(); }
  const db = new DatabaseSync(portableLedgerFile(profile.directory));
  try {
    expect(db.prepare('SELECT count(*) AS n FROM purchases').get()?.n).toBe(0);
    db.prepare("UPDATE card_members SET status='REVOKED' WHERE id=?").run(profile.memberId);
  } finally { db.close(); }
  expect(openPortableServer).toThrow('CARD_MEMBER_REVOKED');
});

it('rejects an unmarked ledger without opening or modifying it', () => {
  freshParent();
  const directory = portableProfileDirectory();
  mkdirSync(directory, {recursive:true, mode:0o700});
  const file = portableLedgerFile(directory);
  const sentinel = Buffer.alloc(130, 0x7f);
  writeFileSync(file,sentinel,{mode:0o600});
  expect(ensurePortableProfile).toThrow('PORTABLE_PROFILE_UNTRUSTED');
  expect(readFileSync(file)).toEqual(sentinel);
});

it('rejects another private profile copied from a different location', () => {
  freshParent();
  const first = ensurePortableProfile();
  freshParent();
  const destination = portableProfileDirectory();
  mkdirSync(dirname(destination), {recursive:true, mode:0o700});
  cpSync(first.directory, destination, {recursive:true});
  chmodSync(destination, 0o700);
  expect(ensurePortableProfile).toThrow('PORTABLE_PROFILE_UNTRUSTED');
});
