import { randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { checkedWalletDirectory, hasCode, publicFilename, readItem, readWindowsDevnetPublicWallet } from './windows-wallet-public';
import { initializeProductWallet, loadProductWalletSigner, type WalletSecretStore } from '../app-wallet/product-wallet';
import { windowsDataProtection, type WindowsDataProtection } from './windows-dpapi';

const secretFilename = 'devnet.dpapi';

// Publish only a complete, flushed file. NTFS hard links provide create-only
// publication even when several initializers generate different candidate keys.
async function publishItem(wallet: string, name: string, bytes: Buffer) {
  const temp = join(wallet, randomUUID() + '.tmp');
  const file = await open(temp, 'wx', 0o600);
  try {
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await link(temp, join(wallet, name));
  } finally { await unlink(temp); }
}

export async function windowsDevnetWallet(action: 'init-devnet' | 'status', profile: { directory: string; accountId: string },
  protection: WindowsDataProtection = windowsDataProtection) {
  const { directory, accountId } = profile;
  const published = await readWindowsDevnetPublicWallet(directory);
  const wallet = await checkedWalletDirectory(directory, action === 'init-devnet');
  if (!wallet) return { network: 'devnet' as const, address: null, initialized: false };
  const path = join(wallet, secretFilename);
  const store: WalletSecretStore = {
    async read() {
      const blob = await readItem(path, 4096);
      if (!blob) {
        if (published) throw Error('WINDOWS_WALLET_SECRET_MISSING');
        return undefined;
      }
      const clear = await protection('unprotect', blob, accountId);
      try {
        const secret = clear.toString('utf8');
        if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(secret)) throw Error('WINDOWS_WALLET_ITEM_INVALID');
        return secret;
      } finally { clear.fill(0); }
    },
    async create(secret) {
      const clear = Buffer.from(secret, 'utf8');
      try { await publishItem(wallet, secretFilename, await protection('protect', clear, accountId)); }
      finally { clear.fill(0); }
    },
  };
  if (action === 'status') {
    if (published) await loadProductWalletSigner(published, store);
    else if (await readItem(path, 4096)) throw Error('WINDOWS_WALLET_INIT_INCOMPLETE');
    return { network: 'devnet' as const, address: published, initialized: published !== null };
  }
  const saved = await initializeProductWallet(store);
  const bytes = Buffer.from(JSON.stringify({ version: 1, network: 'devnet', address: saved.address }));
  if (!published) {
    try { await publishItem(wallet, publicFilename, bytes); }
    catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
  }
  if (await readWindowsDevnetPublicWallet(directory) !== saved.address) throw Error('WINDOWS_WALLET_PUBLIC_KEY_MISMATCH');
  return { network: 'devnet' as const, address: saved.address, initialized: true };
}
