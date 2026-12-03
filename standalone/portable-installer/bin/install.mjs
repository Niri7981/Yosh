#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, posix, win32 } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const serverName = 'yosh_portable';
const appFiles = ['package.json', 'THIRD-PARTY-NOTICES.txt', 'dist/verify-mcp.cjs', 'bin/yosh.mjs', 'dist/yosh-mcp.cjs', 'dist/windows-wallet.cjs'];

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Skip command-shell shims. npm on Windows installs a JavaScript entry beside its .cmd file.
export function findCodex(platform, pathValue, available = executable, storeLocation = windowsStoreCodex) {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  for (const value of pathValue.split(path.delimiter)) {
    const dir = windows ? value.replace(/^"(.*)"$/, '$1') : value;
    if (!path.isAbsolute(dir)) continue;
    const native = path.join(dir, windows ? 'codex.exe' : 'codex');
    if (available(native)) return [native];
    if (windows && available(path.join(dir, 'codex.cmd'))) {
      const modules = path.basename(dir).toLowerCase() === '.bin' ? path.dirname(dir) : path.join(dir, 'node_modules');
      const js = path.join(modules, '@openai', 'codex', 'bin', 'codex.js');
      if (available(js)) return [process.execPath, js];
    }
  }
  if (windows) {
    const store = storeLocation();
    if (store && win32.isAbsolute(store)) {
      for (const sub of ['app/resources/codex.exe', 'resources/codex.exe']) {
        const path = win32.join(store, sub);
        if (available(path)) return [path];
      }
    }
  } else {
    const desktop = ['/Applications/Codex.app/Contents/Resources/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'].find(available);
    if (desktop) return [desktop];
  }
  throw new Error('Codex CLI is required. Install it with npm install -g @openai/codex, open a new terminal, and run this installer again.');
}

function run(program, args, options) {
  return spawnSync(program, args, { cwd: homedir(), encoding: 'utf8', windowsHide: true, timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'], ...options });
}
function powershellPath() {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
function windowsStoreCodex() {
  const result = run(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command',
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation"]);
  return result.status === 0 ? result.stdout.trim() : undefined;
}
function getRegistration(codex) {
  const result = run(codex[0], [...codex.slice(1), 'mcp', 'list', '--json'], { maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) throw new Error('Could not read the Codex MCP configuration. Check codex mcp list --json.');
  const registrations = JSON.parse(result.stdout);
  if (!Array.isArray(registrations) || registrations.some(record => typeof record?.name !== 'string')) {
    throw new Error('Codex returned an unexpected MCP configuration.');
  }
  return registrations.find(record => record.name === serverName);
}
function checkRegistration(record, node, entry) {
  if (!record) return;
  const transport = record.transport;
  if (record.enabled !== true || transport?.type !== 'stdio' || transport.command !== node ||
      transport.args?.length !== 1 || transport.args[0] !== entry || transport.cwd ||
      Object.keys(transport.env || {}).length || transport.env_vars?.length ||
      record.enabled_tools != null || record.disabled_tools?.length) {
    throw new Error('Codex already has a different or disabled yosh_portable entry. Inspect it with codex mcp get yosh_portable.');
  }
}
function digest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function safeExisting(path, kind) {
  try {
    const info = lstatSync(path);
    if (kind === 'file' ? info.isFile() : info.isDirectory()) return true;
    throw new Error('Unexpected file type at ' + path);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function installVersion(directory, bundleNode) {
  const files = appFiles.map(name => [name, join(packageRoot, name)]);
  if (bundleNode) files.push([process.platform === 'win32' ? 'node.exe' : basename(process.execPath), process.execPath]);
  if (!safeExisting(directory, 'directory')) {
    mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
    const stage = mkdtempSync(join(dirname(directory), '.install-'));
    try {
      for (const [file, source] of files) {
        mkdirSync(dirname(join(stage, file)), { recursive: true });
        copyFileSync(source, join(stage, file));
      }
      try {
        renameSync(stage, directory);
      } catch (error) {
        if (!safeExisting(directory, 'directory')) throw error;
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  for (const [file, source] of files) {
    const dest = join(directory, file);
    if (!safeExisting(dest, 'file') || digest(dest) !== digest(source)) {
      throw new Error('Existing version has different files at ' + directory + '.');
    }
  }
}

function writeLauncher(file, text) {
  try {
    writeFileSync(file, text, { flag: 'wx', mode: 0o755 });
  } catch (error) {
    if (error.code === 'EEXIST' && safeExisting(file, 'file') && readFileSync(file, 'utf8') === text) return;
    if (error.code === 'EEXIST') throw new Error('A different yosh command exists at ' + file);
    throw error;
  }
}
function shArgument(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
export function windowsLauncher(version) {
  // cmd.exe reads batch files using the current system code page. Keep this file
  // ASCII and let cmd resolve the Unicode per-user directory from its own path.
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z\d.-]+)?$/.test(version)) throw new Error('Invalid launcher version.');
  const root = '%~dp0..\\versions\\' + version;
  return '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"' + root + '\\node.exe" "' + root + '\\bin\\yosh.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n';
}
function checkShadowed(cliBin, windows) {
  const names = windows ? ['yosh.exe', 'yosh.com', 'yosh.bat', 'yosh.cmd', 'yosh.ps1'] : ['yosh'];
  const dest = join(cliBin, windows ? 'yosh.cmd' : 'yosh');
  for (const dir of (process.env.PATH || '').split(delimiter).filter(isAbsolute)) {
    for (const name of names) {
      const candidate = join(dir, name);
      const same = windows ? candidate.toLowerCase() === dest.toLowerCase() : candidate === dest;
      if (!same && executable(candidate)) throw new Error('An existing yosh command was found at ' + candidate + '.');
    }
  }
}
function enableMacPath(bin) {
  if ((process.env.PATH || '').split(':').includes(bin)) return;
  const shell = basename(process.env.SHELL || 'zsh');
  let profiles;
  if (shell === 'zsh') {
    const zdotdir = process.env.ZDOTDIR || homedir();
    profiles = [join(zdotdir, '.zshrc')];
  } else if (shell === 'bash') {
    const login = ['.bash_profile', '.bash_login', '.profile'].map(f => join(homedir(), f)).find(existsSync) || join(homedir(), '.bash_profile');
    profiles = [login, join(homedir(), '.bashrc')];
  } else if (shell === 'fish') {
    const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'fish', 'conf.d');
    mkdirSync(config, { recursive: true });
    writeLauncher(join(config, 'yosh-portable.fish'), 'fish_add_path --path "$HOME/.local/bin"\n');
    return;
  } else {
    throw new Error('Add ' + bin + ' to your shell PATH and rerun the installer.');
  }
  const line = 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac';
  for (const profile of profiles) {
    if (existsSync(profile) && readFileSync(profile,'utf8').split('\n').includes(line)) continue;
    writeFileSync(profile, '\n' + line + '\n', { flag:'a', mode:0o600 });
  }
}
function enableWindowsPath(bin) {
  const powershell = powershellPath();
  // Preserve unexpanded strings (such as %USERPROFILE%) and registry value kind.
  const command = [
    "$ErrorActionPreference='Stop'",
    "$key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
    "$raw=[string]$key.GetValue('Path','','DoNotExpandEnvironmentNames')",
    "$kind=if($key.GetValueNames() -contains 'Path'){$key.GetValueKind('Path')}else{[Microsoft.Win32.RegistryValueKind]::ExpandString}",
    "$bin=$env:YOSH_INSTALL_CLI_BIN",
    "if(($raw -split ';' | ForEach-Object {[Environment]::ExpandEnvironmentVariables($_).TrimEnd('\\')}) -notcontains $bin){",
    "  $new=if($raw){$raw.TrimEnd(';')+';'+$bin}else{$bin}",
    "  $key.SetValue('Path',$new,$kind)",
    "}",
    "$saved=[string]$key.GetValue('Path','')",
    "if(($saved -split ';' | ForEach-Object {[Environment]::ExpandEnvironmentVariables($_).TrimEnd('\\')}) -notcontains $bin){throw 'User PATH verification failed'}",
    "$key.Close()",
    "Add-Type -Namespace Yosh -Name UserEnvironment -MemberDefinition '[DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr window,uint msg,UIntPtr wParam,string value,uint flags,uint timeout,out UIntPtr result);'",
    "$result=[UIntPtr]::Zero",
    "[void][Yosh.UserEnvironment]::SendMessageTimeout([IntPtr]0xffff,0x1a,[UIntPtr]::Zero,'Environment',2,1000,[ref]$result)"
  ].join('\n');
  const result = run(powershell, ['-NoProfile','-NonInteractive','-Command',command], {
    env: { ...process.env,YOSH_INSTALL_CLI_BIN:bin }
  });
  if (result.status !== 0) throw new Error('Could not enable the user PATH. Add this directory to your Windows user PATH: ' + bin);
}

async function checkInstalledCommands({ directory, launcher, command, entry, version, windows }) {
  const temporary = mkdtempSync(join(dirname(directory), '.self-test-'));
  try {
    const direct = run(command, [join(directory, 'bin', 'yosh.mjs'), '--version'], { cwd: temporary });
    if (direct.status !== 0 || direct.stdout.trim() !== version) throw new Error('Installed Yosh CLI version check failed.');
    // Apply the PATH addition to this child. A running terminal keeps the PATH from before installation.
    const bin = dirname(launcher);
    const env = { ...process.env };
    const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
    env[pathKey] = [env[pathKey], bin].filter(Boolean).join(delimiter);
    const system = windows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/bin';
    const options = { cwd: temporary, env };
    const lookup = windows
      ? run(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command',
        "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Get-Command yosh -CommandType Application -ErrorAction Stop | Select-Object -First 1 -ExpandProperty Path"], options)
      : run(join(system, 'sh'), ['-c', 'command -v yosh'], options);
    const found = lookup.stdout?.trim().split(/\r?\n/)[0];
    const actual = found && realpathSync(found);
    const expected = realpathSync(launcher);
    const matches = windows ? actual?.toLowerCase() === expected.toLowerCase() : actual === expected;
    if (lookup.status !== 0 || !matches) {
      throw new Error('The yosh command resolves to another location on PATH.');
    }
    const result = windows
      ? run(join(system, 'cmd.exe'), ['/d', '/c', 'yosh --version'], options)
      : run('yosh', ['--version'], options);
    if (result.status !== 0 || result.stdout.trim() !== version) throw new Error('The yosh command on PATH failed its version check.');
    const { default: selfTest } = await import(pathToFileURL(join(directory, 'dist', 'verify-mcp.cjs')).href);
    await selfTest.verifyMcp(command, [entry], temporary, version);
  } finally {
    rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function install(args) {
  if (args.some(arg => arg !== '--bundle-node') || args.length > 1) throw new Error('Usage: yosh-portable-install [--bundle-node]');
  const windows = process.platform === 'win32';
  if (!windows && process.platform !== 'darwin') throw new Error('This package supports macOS and Windows.');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 5)) throw new Error('Install Node.js 24.5.0 or newer before running this installer.');
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.close();
  } catch {
    throw new Error('This Node.js installation needs built-in node:sqlite support.');
  }
  const { version } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z\d.-]+)?$/.test(version)) throw new Error('Unexpected package version.');
  const base = windows ? process.env.LOCALAPPDATA || join(homedir(),'AppData','Local') : join(homedir(),'Library','Application Support');
  if (!isAbsolute(base)) throw new Error('Expected an absolute per-user installation directory.');
  const root = join(base, 'Yosh Portable');
  const directory = join(root,'versions',version);
  const bin = windows ? join(root,'bin') : join(homedir(),'.local','bin');
  const bundleNode = windows || args.includes('--bundle-node');
  const node = bundleNode ? join(directory, windows ? 'node.exe' : basename(process.execPath)) : process.execPath;
  const entry = join(directory,'dist','yosh-mcp.cjs');
  const cli = join(directory,'bin','yosh.mjs');
  const launcher = join(bin, windows ? 'yosh.cmd' : 'yosh');
  const launcherText = windows ? windowsLauncher(version) : '#!/bin/sh\nexec ' + shArgument(node) + ' ' + shArgument(cli) + ' "$@"\n';
  const codex = findCodex(process.platform, process.env.PATH || '');
  checkShadowed(bin, windows);
  if (safeExisting(launcher, 'file') && readFileSync(launcher,'utf8') !== launcherText) throw new Error('A different yosh command exists at ' + launcher);
  checkRegistration(getRegistration(codex), node, entry);
  installVersion(directory, bundleNode);
  mkdirSync(bin, { recursive:true, mode:0o700 });
  writeLauncher(launcher, launcherText);
  if (windows) enableWindowsPath(bin);
  else enableMacPath(bin);
  await checkInstalledCommands({ directory, launcher, command: node, entry, version, windows });
  const registration = getRegistration(codex);
  checkRegistration(registration, node, entry);
  if (!registration) {
    const result = run(codex[0], [...codex.slice(1),'mcp','add',serverName,'--',node,entry]);
    if (result.status !== 0) throw new Error('Codex could not register yosh_portable. Check codex mcp and rerun the installer.');
  }
  const final = getRegistration(codex);
  if (!final) throw new Error('Codex did not persist the yosh_portable entry.');
  checkRegistration(final,node,entry);
  console.log('Installed Yosh ' + version + '. Open a new terminal and run yosh --version. Open a new Codex chat for yosh_portable.');
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  install(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
