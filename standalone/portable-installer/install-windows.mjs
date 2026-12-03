// Both Windows entry points run this file with the Node bundled for their architecture.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCodex } from './package/bin/install.mjs';

const installer = fileURLToPath(new URL('package/bin/install.mjs', import.meta.url));

function run(command, args, env) {
  const result = spawnSync(command, args, { stdio: 'inherit', env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Installation failed (exit ' + (result.status ?? result.signal) + ').');
}

function install() {
  if (process.platform !== 'win32') throw new Error('This Yosh installer requires Windows.');
  // Windows PowerShell 5.1 must discover its own modules when started by pwsh 7.
  // This process also launches the Store lookup and handles installs with an existing Codex.
  delete process.env.PSModulePath;
  let codex;
  try {
    codex = findCodex(process.platform, process.env.PATH || '');
  } catch (error) {
    if (!error.message.startsWith('Codex CLI is required.')) throw error;
  }
  if (codex) {
    run(process.execPath, [installer, '--bundle-node'], process.env);
    return;
  }

  console.log('Getting the official OpenAI Codex CLI for this Windows user...');
  const stage = mkdtempSync(join(tmpdir(), 'yosh-codex-'));
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Keep the official installer's PATH for Yosh registration in the same process.
  // A website caller also needs the new Codex bin in its current PowerShell session.
  const script = `
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $url = 'https://github.com/openai/codex/releases/download/rust-v0.173.0/install.ps1'
    $file = $env:YOSH_OPENAI_INSTALLER
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file -TimeoutSec 120
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne '0d6c945a94341a1e1cc411fcbf544578b2817a4fa8912f5930605ad60bcd8452') {
      throw 'The official Codex installer failed SHA-256 verification.'
    }
    & ([ScriptBlock]::Create([IO.File]::ReadAllText($file))) -Release '0.173.0'
    & $env:YOSH_BUNDLED_NODE $env:YOSH_PACKAGE_INSTALLER '--bundle-node'
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ($env:YOSH_CODEX_BIN_OUTPUT) {
      $cli = Get-Command -CommandType Application -Name codex.exe -ErrorAction Stop | Select-Object -First 1
      [IO.File]::WriteAllText($env:YOSH_CODEX_BIN_OUTPUT, [IO.Path]::GetDirectoryName($cli.Path))
    }
  `;
  try {
    run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      ...process.env,
      CODEX_NON_INTERACTIVE: '1',
      YOSH_BUNDLED_NODE: process.execPath,
      YOSH_PACKAGE_INSTALLER: installer,
      YOSH_OPENAI_INSTALLER: join(stage, 'codex-install.ps1'),
      YOSH_CODEX_BIN_OUTPUT: process.argv[2] || ''
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  install();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
