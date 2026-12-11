// Open owner-managed files only in the backend or the trusted owner CLI.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ConnectionSchema, connectionFile } from '../mcp/connection';

export function assertPrivateOwnerFile(fd: number, error: string) {
  const file = fstatSync(fd);
  if (!file.isFile() || file.uid !== process.getuid?.() || file.mode & 0o077 || file.nlink !== 1) throw Error(error);
  return file;
}

export function readPrivateOwnerJson(fd: number, maxBytes: number, error = 'CROSSMINT_PRIVATE_INPUT_REQUIRED'): unknown {
  if (assertPrivateOwnerFile(fd, error).size > maxBytes) throw Error(error);
  const bytes = Buffer.alloc(maxBytes + 1);
  let length = 0;
  while (length < bytes.length) {
    const n = readSync(fd, bytes, length, bytes.length - length, null);
    if (!n) break;
    length += n;
  }
  if (length > maxBytes) throw Error(error);
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, length)));
}

export function openCrossmintOperatorDatabase(directory: string) {
  const path = join(directory, 'operator.sqlite');
  for (const candidate of [path, path + '-journal', path + '-shm', path + '-wal']) {
    const stat = lstatSync(candidate, {throwIfNoEntry: false});
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077))
      throw Error('CROSSMINT_QUOTE_STATE_DIRECTORY_INVALID');
  }
  const fd = openSync(path, constants.O_NOFOLLOW | constants.O_CREAT | constants.O_RDWR, 0o600);
  try { assertPrivateOwnerFile(fd,'CROSSMINT_QUOTE_STATE_DIRECTORY_INVALID'); } finally { closeSync(fd); }
  return new DatabaseSync(path);
}

export function productStateDirectory(appDirectory: string) {
  const directory = join(appDirectory, 'Product Checkouts');
  mkdirSync(directory, {recursive:true,mode:0o700});
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw Error('PRODUCT_STATE_UNAVAILABLE');
  return directory;
}

// The Commerce Dev owner and MCP share this directory and never open Pay runtime data.
export function checkoutPreviewDirectory() {
  return productStateDirectory(join(homedir(),'Library/Application Support/Yosh Commerce Dev'));
}

export function readCheckoutAccount(directory: string) {
  const path = join(directory,'crossmint-account.json');
  if (!lstatSync(path,{throwIfNoEntry:false})) return undefined;
  const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return readPrivateOwnerJson(fd,4096,'PRODUCT_PROVIDER_CONFIG_INVALID'); } finally { closeSync(fd); }
}

export function readCommerceConnection(directory: string) {
  const fd = openSync(connectionFile(directory),constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const error = 'PRODUCT_CHECKOUT_CONNECTION_REQUIRED';
    const connection = ConnectionSchema.safeParse(readPrivateOwnerJson(fd,4096,error));
    if (!connection.success || !connection.data.capabilities.includes('request_purchase')) throw Error(error);
    return connection.data;
  } finally { closeSync(fd); }
}
