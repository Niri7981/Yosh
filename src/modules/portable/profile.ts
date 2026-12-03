import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const filename = 'portable-ledger.sqlite';
const applicationId = 0x594f5348; // "YOSH" in the SQLite application_id header.
const identity = z.object({ accountId: z.uuid(), memberId: z.uuid(), owner: z.string() });
export type PortableProfile = { directory: string; accountId: string; memberId: string };

function parentDirectory() {
  const override = process.env.YOSH_PORTABLE_DATA_PARENT;
  if (override !== undefined) {
    if (!isAbsolute(override)) throw new Error('PORTABLE_PROFILE_PARENT_INVALID');
    return override;
  }
  const home = userInfo().homedir;
  if (process.platform === 'win32') return join(home, 'AppData', 'Local');
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support');
  return join(home, '.local', 'share');
}
export function portableProfileDirectory() { return join(parentDirectory(), 'Yosh', 'Portable', 'Devnet'); }
export function portableLedgerFile(directory: string) { return join(directory, filename); }

function assertOwnedPath(path: string, directory: boolean) {
  const st = lstatSync(path);
  if (!(directory ? st.isDirectory() : st.isFile() && st.nlink === 1)
    || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0))) {
    throw new Error('PORTABLE_PROFILE_UNTRUSTED');
  }
}

export function ensurePortableProfile(): PortableProfile {
  const root = parentDirectory();
  mkdirSync(root, {recursive: true, mode: 0o700});
  let parent = realpathSync(root);
  for (const component of ['Yosh', 'Portable']) {
    parent = join(parent, component);
    mkdirSync(parent, {recursive: true, mode: 0o700});
    if (!lstatSync(parent).isDirectory()) throw new Error('PORTABLE_PROFILE_UNTRUSTED');
  }
  const directory = join(parent, 'Devnet');
  // Bind to the OS user and installation location so a copied profile cannot
  // silently attach a second account's history to the current installation.
  const user = userInfo();
  const owner = createHash('sha256').update(JSON.stringify([user.uid, user.username, user.homedir, directory])).digest('hex');
  if (!lstatSync(directory, {throwIfNoEntry: false})) {
    const stage = mkdtempSync(join(parent, '.devnet-init-'));
    try {
      const file = portableLedgerFile(stage);
      const db = new DatabaseSync(file);
      try {
        db.exec(`PRAGMA application_id=${applicationId};
          CREATE TABLE portable_identity (id INTEGER PRIMARY KEY CHECK(id=1), accountId TEXT NOT NULL, memberId TEXT NOT NULL, owner TEXT NOT NULL);`);
        db.prepare('INSERT INTO portable_identity VALUES (1,?,?,?)').run(randomUUID(), randomUUID(), owner);
      } finally { db.close(); }
      chmodSync(file, 0o600);
      try { renameSync(stage, directory); }
      catch (error) { if (!lstatSync(directory, {throwIfNoEntry: false})) throw error; }
    } finally { rmSync(stage, {recursive: true, force: true}); }
  }
  assertOwnedPath(directory, true);
  const file = portableLedgerFile(directory);
  assertOwnedPath(file, false);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(file + suffix, {throwIfNoEntry: false})) assertOwnedPath(file + suffix, false);
  }
  // Check the header before giving SQLite any access to an existing database.
  const fd = openSync(file, 'r');
  try {
    const header = Buffer.alloc(4);
    if (readSync(fd, header, 0, 4, 68) !== 4 || header.readUInt32BE() !== applicationId) throw new Error('PORTABLE_PROFILE_UNTRUSTED');
  } finally { closeSync(fd); }
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const result = identity.parse(db.prepare('SELECT accountId,memberId,owner FROM portable_identity WHERE id=1').get());
    if (result.owner !== owner) throw new Error('PORTABLE_PROFILE_UNTRUSTED');
    return {directory, accountId: result.accountId, memberId: result.memberId};
  } finally { db.close(); }
}
