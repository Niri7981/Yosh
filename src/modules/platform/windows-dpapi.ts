import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { win32 } from 'node:path';

export type WindowsDataProtection = (operation: 'protect' | 'unprotect', input: Buffer, accountId: string) => Promise<Buffer>;

// Windows PowerShell 5.1 is the in-box .NET Framework host. Only the fixed
// program and the non-secret account ID appear on its command line. Binary
// data travels on inherited pipes, outside PowerShell's object pipeline.
export const windowsDataProtection: WindowsDataProtection = (operation, input, accountId) => {
  if (process.platform !== 'win32' || !/^[A-Za-z0-9_-]{1,128}$/.test(accountId)
    || input.length === 0 || input.length > 4096 || !['protect', 'unprotect'].includes(operation)) {
    return Promise.reject(Error('WINDOWS_DATA_PROTECTION_UNAVAILABLE'));
  }
  // Resolve the Windows directory from the kernel namespace. An inherited
  // SystemRoot, PATH or current directory must never select a process that receives a signer.
  let systemRoot: string;
  try { systemRoot = realpathSync.native(String.raw`\\?\GLOBALROOT\SystemRoot`); }
  catch { return Promise.reject(Error('WINDOWS_DATA_PROTECTION_UNAVAILABLE')); }
  const executable = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const method = operation === 'protect' ? 'Protect' : 'Unprotect';
  const program = `
$ErrorActionPreference = 'Stop'
try {
  [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
  $stream = [IO.MemoryStream]::new()
  [Console]::OpenStandardInput().CopyTo($stream)
  $inputBytes = $stream.ToArray()
  $entropy = [Text.Encoding]::UTF8.GetBytes('Yosh/Portable/Devnet/v1/${accountId}')
  $result = [Security.Cryptography.ProtectedData]::${method}($inputBytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::OpenStandardOutput().Write($result, 0, $result.Length)
} catch { exit 1 }
finally {
  if ($inputBytes) { [Array]::Clear($inputBytes, 0, $inputBytes.Length) }
  if ($result) { [Array]::Clear($result, 0, $result.Length) }
  if ($stream) { $stream.Dispose() }
}`;
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(program, 'utf16le').toString('base64')], {
      windowsHide: true, timeout: 15_000, maxBuffer: 4096, encoding: 'buffer',
      cwd: win32.dirname(executable), env: { SystemRoot: systemRoot, WINDIR: systemRoot, NODE_ENV: 'production' },
    }, (error, output) => {
      if (error || output.length === 0) {
        output.fill(0);
        reject(Error('WINDOWS_DATA_PROTECTION_UNAVAILABLE'));
      } else resolve(output);
    });
    child.stdin?.on('error', () => { /* Exit status is checked above. */ });
    child.stdin?.end(input);
  });
};
