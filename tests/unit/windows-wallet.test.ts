import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { windowsDataProtection, type WindowsDataProtection } from '../../src/modules/platform/windows-dpapi';
import { readWindowsDevnetPublicWallet } from '../../src/modules/platform/windows-wallet-public';
import { windowsDevnetWallet } from '../../src/modules/platform/windows-wallet-store';
import { runWindowsWalletCli } from '../../src/modules/platform/windows-wallet';

const roots: string[] = [];
async function newProfile() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'yosh-wallet-candidate-')));
  roots.push(directory);
  return { directory, accountId: randomUUID() };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

// Fixture ciphertexts are random handles. No private wallet material is saved by the test adapter.
function fixtureProtection() {
  const saved = new Map<string, { bytes: Buffer; account: string }>();
  const protection: WindowsDataProtection = async (op, input, accountId) => {
    if (op === 'protect') {
      const handle = randomBytes(32);
      saved.set(handle.toString('hex'), { bytes: Buffer.from(input), account: accountId });
      return handle;
    }
    const entry = saved.get(input.toString('hex'));
    if (!entry || entry.account !== accountId) throw Error('fixture account or ciphertext mismatch');
    return Buffer.from(entry.bytes);
  };
  return vi.fn(protection);
}

it('initializes a single Devnet signer across races and verifies its public identity on reopen', async () => {
  const profile = await newProfile();
  const protection = fixtureProtection();
  expect(await windowsDevnetWallet('status', profile, protection)).toEqual({ network: 'devnet', address: null, initialized: false });
  expect(protection).not.toHaveBeenCalled();
  const [a, b] = await Promise.all([1, 2].map(() => windowsDevnetWallet('init-devnet', profile, protection)));
  expect(a).toEqual(b);
  expect(a.address).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  expect(await windowsDevnetWallet('status', profile, protection)).toEqual(a);
  protection.mockClear();
  expect(await readWindowsDevnetPublicWallet(profile.directory)).toBe(a.address);
  expect(protection).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(join(profile.directory, 'wallet/devnet-public.json'), 'utf8')))
    .toEqual({ version: 1, network: 'devnet', address: a.address });
});

it('preserves ciphertext across a partial init, a wrong account, bad metadata, and lost credentials', async () => {
  const profile = await newProfile();
  const protection = fixtureProtection();
  const first = await windowsDevnetWallet('init-devnet', profile, protection);
  const publicPath = join(profile.directory, 'wallet/devnet-public.json');
  const secretPath = join(profile.directory, 'wallet/devnet.dpapi');
  const original = await readFile(secretPath);
  await unlink(publicPath);
  await expect(windowsDevnetWallet('status', profile, protection)).rejects.toThrow('WINDOWS_WALLET_INIT_INCOMPLETE');
  expect(await windowsDevnetWallet('init-devnet', profile, protection)).toEqual(first);
  await expect(windowsDevnetWallet('init-devnet', { ...profile, accountId: randomUUID() }, protection)).rejects.toThrow();
  await writeFile(publicPath, JSON.stringify({ version: 1, network: 'devnet', address: '11111111111111111111111111111111' }));
  await expect(windowsDevnetWallet('init-devnet', profile, protection)).rejects.toThrow('WINDOWS_WALLET_PUBLIC_KEY_MISMATCH');
  await expect(windowsDevnetWallet('status', profile, protection)).rejects.toThrow('does not match');
  expect(await readFile(secretPath)).toEqual(original);
  await unlink(secretPath);
  await expect(windowsDevnetWallet('init-devnet', profile, protection)).rejects.toThrow('WINDOWS_WALLET_SECRET_MISSING');
});

it.skipIf(process.platform === 'win32')('refuses to initialize a Windows wallet on other operating systems', async () => {
  await expect(runWindowsWalletCli('init-devnet')).rejects.toThrow('WINDOWS_WALLET_COMMAND_UNAVAILABLE');
  await expect(windowsDataProtection('protect', Buffer.alloc(64), randomUUID())).rejects.toThrow('WINDOWS_DATA_PROTECTION_UNAVAILABLE');
});

it.skipIf(process.platform !== 'win32')('round trips a disposable signer through the in-box Windows DPAPI and refuses copied account data', async () => {
  const profile = await newProfile();
  vi.stubEnv('YOSH_PORTABLE_DATA_PARENT', profile.directory);
  const wallet = await runWindowsWalletCli('init-devnet');
  expect(wallet.initialized).toBe(true);
  expect(await runWindowsWalletCli('status')).toEqual(wallet);
  expect(await runWindowsWalletCli('init-devnet')).toEqual(wallet);
  const probe = randomBytes(32);
  const encrypted = await windowsDataProtection('protect', probe, profile.accountId);
  expect(encrypted).not.toEqual(probe);
  expect(await windowsDataProtection('unprotect', encrypted, profile.accountId)).toEqual(probe);
  await expect(windowsDataProtection('unprotect', encrypted, randomUUID())).rejects.toThrow('WINDOWS_DATA_PROTECTION_UNAVAILABLE');
}, 45_000);
