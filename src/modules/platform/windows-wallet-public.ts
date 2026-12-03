import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { address } from '@solana/kit';

export const publicFilename = 'devnet-public.json';

export function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}

export async function checkedWalletDirectory(directory: string, create = false) {
  const wallet = join(directory, 'wallet');
  if (create) await mkdir(wallet, { recursive: true, mode: 0o700 });
  try {
    if (!(await lstat(wallet)).isDirectory() || await realpath(wallet) !== wallet) throw Error('WINDOWS_WALLET_DIRECTORY_INVALID');
    return wallet;
  } catch (error) {
    if (!create && hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

export async function readItem(path: string, maximum: number) {
  try {
    if (!(await lstat(path)).isFile()) throw Error('WINDOWS_WALLET_ITEM_INVALID');
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      if (size < 1 || size > maximum) throw Error('WINDOWS_WALLET_ITEM_INVALID');
      const data = await file.readFile();
      if (data.length !== size) throw Error('WINDOWS_WALLET_ITEM_INVALID');
      return data;
    } finally { await file.close(); }
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

export async function readWindowsDevnetPublicWallet(directory: string): Promise<string | null> {
  const wallet = await checkedWalletDirectory(directory);
  const data = wallet && await readItem(join(wallet, publicFilename), 512);
  if (!data) return null;
  try {
    const view: unknown = JSON.parse(data.toString('utf8'));
    if (view && typeof view === 'object' && 'version' in view && view.version === 1
      && 'network' in view && view.network === 'devnet' && 'address' in view && typeof view.address === 'string') {
      return address(view.address);
    }
  } catch { /* Reject damaged metadata, including a malformed public key. */ }
  throw Error('WINDOWS_WALLET_PUBLIC_RECORD_INVALID');
}
