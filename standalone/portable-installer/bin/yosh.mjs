#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
try {
  if (args.length === 1 && ['--version', '-v'].includes(args[0])) {
    console.log(version);
  } else if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]))) {
    console.log('yosh --version');
    if (process.platform === 'win32') console.log('yosh wallet init-devnet\nyosh wallet status');
  } else if (process.platform === 'win32' && args.length === 2 && args[0] === 'wallet' && ['init-devnet', 'status'].includes(args[1])) {
    const { default: wallet } = await import('../dist/windows-wallet.cjs');
    console.log(JSON.stringify(await wallet.runWindowsWalletCli(args[1])));
  } else {
    throw new Error('Unknown command. Run yosh --help for the available commands.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
