import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findCodex, windowsLauncher } from '../bin/install.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const output = join(repo, 'build.noindex/portable-installer');
const tgz = join(output, name + '-' + version + '.tgz');
const workspace = join(repo, 'build.noindex/portable-installer-validation');

function installedToolPath(dir) {
  const bin = join(dir, 'tools');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  for (const tool of ['npx', 'npm', 'codex']) {
    const executable = execFileSync('/usr/bin/which', [tool], {encoding: 'utf8'}).trim();
    symlinkSync(executable, join(bin, tool));
  }
  return [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
}

test('Windows resolves a native CLI, npm JS entry, or installed Store CLI with shell-free argv', () => {
  const prefix = String.raw`C:\Users\A & B\AppData\Roaming\npm`;
  const native = prefix + '\\codex.exe';
  const cmd = prefix + '\\codex.cmd';
  const js = prefix + '\\node_modules\\@openai\\codex\\bin\\codex.js';
  assert.deepEqual(findCodex('win32', '".;bad";"' + prefix + '"', f => f === native), [native]);
  assert.deepEqual(findCodex('win32', prefix, f => [cmd, js].includes(f)), [process.execPath, js]);
  const store = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_test`;
  const binary = store + '\\app\\resources\\codex.exe';
  assert.deepEqual(findCodex('win32',prefix, f => f === binary, () => store), [binary]);
  assert.throws(() => findCodex('win32',prefix,f => f === cmd,() => undefined), /Codex CLI is required/);
});
test('Windows launcher uses ASCII script-relative paths under Unicode and metacharacter user profiles', () => {
  const text = windowsLauncher(version);
  assert.match(text, /setlocal DisableDelayedExpansion\r\n/);
  assert.equal(Buffer.from(text, 'ascii').toString('utf8'), text);
  const relative = '%~dp0..\\versions\\' + version;
  assert.ok(text.includes('"' + relative + '\\node.exe" "' + relative + '\\bin\\yosh.mjs" %*'));
  assert.throws(() => windowsLauncher('0.1 & echo wrong'), /Invalid/);
});

test('packed npx installs to persistent paths, activates yosh, reuses Codex config, and refuses conflicts',
  { skip: process.platform !== 'darwin', timeout: 90_000 }, () => {
    mkdirSync(workspace,{recursive:true});
    const dir = mkdtempSync(join(workspace,"fresh $ & it's "));
    const home = join(dir,'user'), host = join(dir,'codex'), cache = join(dir,'npm cache');
    for (const path of [home,host,cache]) mkdirSync(path);
    const env = { PATH: installedToolPath(dir), HOME: home, CODEX_HOME: host, SHELL: '/bin/zsh',
      npm_config_cache: cache, npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false' };
    const run = (cmd, args) => spawnSync(cmd,args,{ env, cwd:home, encoding:'utf8', timeout:25_000 });
    const pass = (cmd, args) => {
      const result = run(cmd,args);
      assert.equal(result.status,0,result.error?.message || result.stderr);
      return result.stdout.trim();
    };
    const configFile = join(host,'config.toml');
    const codex = args => pass('codex',args);
    const install = () => pass('npx',['--yes','--package',tgz,'yosh-portable-install']);
    try {
      codex(['mcp','add','existing','--','other','custom']);
      const before = JSON.parse(codex(['mcp','get','--json','existing']));
      assert.match(install(),/Installed Yosh/);
      const config = readFileSync(configFile,'utf8');
      const profile = readFileSync(join(home,'.zshrc'),'utf8');
      const installed = JSON.parse(codex(['mcp','get','--json','yosh_portable']));
      const entry = installed.transport.args[0];
      assert.ok(entry.startsWith(join(home,'Library','Application Support','Yosh Portable','versions',version)));
      assert.equal(basename(entry),'yosh-mcp.cjs');
      const notices = readFileSync(join(dirname(dirname(entry)), 'THIRD-PARTY-NOTICES.txt'), 'utf8');
      assert.equal(notices, readFileSync(join(output, 'package', 'THIRD-PARTY-NOTICES.txt'), 'utf8'));
      assert.match(notices, /@modelcontextprotocol\/sdk@/);
      assert.match(notices, /GNU LESSER GENERAL PUBLIC LICENSE/);
      assert.ok(!entry.includes('npm cache'));
      assert.equal(installed.transport.command,process.execPath);
      assert.equal(pass('/bin/zsh',['-ic','yosh --version']),version);
      install();
      assert.equal(readFileSync(configFile,'utf8'),config);
      assert.equal(readFileSync(join(home,'.zshrc'),'utf8'),profile);
      rmSync(cache,{recursive:true});
      assert.equal(pass('/bin/zsh',['-ic','yosh --version']),version);
      assert.deepEqual(JSON.parse(codex(['mcp','get','--json','existing'])),before);
      codex(['mcp','add','yosh_portable','--','different','--existing']);
      const conflicting = readFileSync(configFile,'utf8');
      const failure = run('npx',['--yes','--package',tgz,'yosh-portable-install']);
      assert.notEqual(failure.status,0);
      assert.match(failure.stderr,/different or disabled/);
      assert.equal(readFileSync(configFile,'utf8'),conflicting);
      const launcher = join(home,'.local/bin/yosh');
      writeFileSync(launcher,'existing command\n');
      const cliConflict = run('npx',['--yes','--package',tgz,'yosh-portable-install']);
      assert.match(cliConflict.stderr,/different yosh command/);
      assert.equal(readFileSync(launcher,'utf8'),'existing command\n');
      assert.equal(readFileSync(configFile,'utf8'),conflicting);
    } finally {
      rmSync(dir,{recursive:true,force:true});
    }
  });

test('failed MCP initialization cleans the temporary ledger and stops before registration or success',
  { skip: process.platform !== 'darwin', timeout: 30_000 }, () => {
    mkdirSync(workspace, { recursive: true });
    const dir = mkdtempSync(join(workspace, 'failed-mcp-'));
    const pkg = join(dir, 'package'), home = join(dir, 'user'), host = join(dir, 'codex');
    try {
      cpSync(join(output, 'package'), pkg, { recursive: true });
      mkdirSync(home);
      mkdirSync(host);
      writeFileSync(join(pkg, 'dist/yosh-mcp.cjs'), 'process.exit(1);\n');
      const env = { PATH: installedToolPath(dir), HOME: home, CODEX_HOME: host, SHELL: '/bin/zsh' };
      const result = spawnSync(process.execPath, [join(pkg, 'bin/install.mjs')], { cwd: home, env, encoding: 'utf8', timeout: 25_000 });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /isolated Devnet startup/);
      assert.doesNotMatch(result.stdout, /Installed Yosh/);
      const versions = join(home, 'Library/Application Support/Yosh Portable/versions');
      assert.deepEqual(readdirSync(versions), [version]);
      const list = spawnSync('codex', ['mcp', 'list', '--json'], { cwd: home, env, encoding: 'utf8' });
      assert.equal(list.status, 0);
      assert.ok(!JSON.parse(list.stdout).some(entry => entry.name === 'yosh_portable'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
