// Test either the current build over loopback HTTP or the website against published release hashes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

assert.equal(process.platform, 'win32');
assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Run on a disposable Windows runner');
const entry = process.argv[2];
const source = process.env.YOSH_TEST_SOURCE;
assert.ok(['powershell', 'pwsh', 'zip'].includes(entry));
assert.ok(['website', 'candidate'].includes(source));
const directory = join(process.env.RUNNER_TEMP, 'yosh-installer');
const archives = readdirSync(directory).filter(name => name.endsWith('.zip'));
assert.equal(archives.length, 1);
const archive = archives[0];
const archivePath = join(directory, archive);
const archiveRoute = '/downloads/' + archive;
const official = 'https://2049-web.vercel.app';

async function runInstall(origin, archiveHash, bootstrapHash) {
  assert.match(archiveHash, /^[a-f0-9]{64}$/);
  assert.match(bootstrapHash, /^[a-f0-9]{64}$/);
  const script = fileURLToPath(new URL('windows-install.ps1', import.meta.url));
  const shell = entry === 'pwsh' ? 'pwsh.exe' : 'powershell.exe';
  const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-File', script, entry, origin, archive, archiveHash, bootstrapHash], {
    stdio: 'inherit',
    env: {
      ...process.env,
      CODEX_HOME: join(process.env.RUNNER_TEMP, 'Yosh Codex'),
      YOSH_PORTABLE_DATA_PARENT: join(process.env.RUNNER_TEMP, 'Yosh Devnet')
    }
  });
  const [status] = await once(child, 'close');
  assert.equal(status, 0, 'Windows installation or Codex verification failed');
}

if (source === 'website') {
  const tag = process.env.YOSH_TEST_RELEASE;
  assert.match(tag, /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Specify the public release tag for this installer version');
  const response = await fetch('https://github.com/Niri7981/Yosh/releases/download/' + tag + '/SHA256SUMS', { signal: AbortSignal.timeout(60_000) });
  assert.equal(response.status, 200);
  const lines = (await response.text()).trim().split(/\r?\n/);
  const hashes = new Map(lines.map(line => {
    const [, hash, name] = /^([a-f0-9]{64})  (.+)$/.exec(line);
    return [name, hash];
  }));
  await runInstall(official, hashes.get(archive), hashes.get('win.ps1'));
} else {
  const candidate = readFileSync(join(directory, 'win.ps1'), 'utf8');
  assert.ok(candidate.includes(official + archiveRoute));
  const archiveHash = readFileSync(archivePath + '.sha256', 'utf8').split(/\s+/)[0];
  const server = createServer((request, response) => {
    if (request.url === '/win.ps1') {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end(script);
    } else if (request.url === archiveRoute) {
      response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': statSync(archivePath).size });
      createReadStream(archivePath).pipe(response);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const script = candidate.replace(official + archiveRoute, origin + archiveRoute);
  try {
    await runInstall(origin, archiveHash, createHash('sha256').update(script).digest('hex'));
  } finally {
    server.close();
  }
}
