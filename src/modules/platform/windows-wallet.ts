import { ensurePortableProfile } from '../portable/profile';
import { windowsDevnetWallet } from './windows-wallet-store';

export async function runWindowsWalletCli(action: 'init-devnet' | 'status') {
  if (process.platform !== 'win32' || !['init-devnet', 'status'].includes(action)) throw Error('WINDOWS_WALLET_COMMAND_UNAVAILABLE');
  return windowsDevnetWallet(action, ensurePortableProfile());
}
