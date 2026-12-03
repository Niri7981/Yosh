param(
    [Parameter(Mandatory)][ValidateSet('zip', 'powershell', 'pwsh')][string]$Entry,
    [Parameter(Mandatory)][string]$Origin,
    [Parameter(Mandatory)][string]$ArchiveName,
    [Parameter(Mandatory)][string]$ArchiveHash,
    [Parameter(Mandatory)][string]$BootstrapHash
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Use a disposable Windows runner.' }
if ($Entry -eq 'pwsh') {
    if ($PSVersionTable.PSVersion.Major -ne 7) { throw 'PowerShell Core 7 expected.' }
} elseif ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
    throw 'Windows PowerShell 5.1 expected.'
}
if ((Get-Command codex,yosh -ErrorAction SilentlyContinue) -or
    (Test-Path -LiteralPath "$env:LOCALAPPDATA\Programs\OpenAI\Codex\bin\codex.exe")) { throw 'A clean Windows host is required.' }
$version = (Get-Content -Raw (Join-Path $PSScriptRoot '../package.json') | ConvertFrom-Json).version
$bootstrapFile = Join-Path $env:RUNNER_TEMP 'verified-win.ps1'
Invoke-WebRequest -UseBasicParsing "$Origin/win.ps1" -OutFile $bootstrapFile
if ((Get-FileHash $bootstrapFile).Hash -ne $BootstrapHash) { throw 'Bootstrap checksum mismatch.' }
New-Item -ItemType Directory -Path $env:CODEX_HOME -Force | Out-Null
if ($Entry -eq 'zip') {
    $archive = Join-Path $env:RUNNER_TEMP 'Download.zip'
    $extracted = Join-Path $env:RUNNER_TEMP 'Yosh extracted package'
    Invoke-WebRequest -UseBasicParsing "$Origin/downloads/$ArchiveName" -OutFile $archive
    if ((Get-FileHash $archive).Hash -ne $ArchiveHash) { throw 'Downloaded ZIP checksum mismatch.' }
    Expand-Archive -LiteralPath $archive -DestinationPath $extracted
    & (Join-Path $extracted 'Install-Windows.cmd')
    if ($LASTEXITCODE) { throw "ZIP installation failed: $LASTEXITCODE" }
    Remove-Item -Recurse -Force -LiteralPath $extracted
    Remove-Item -LiteralPath $archive
} else {
    irm "$Origin/win.ps1" | iex
    if ((yosh --version) -ne $version) { throw 'Yosh is unavailable in the original terminal.' }
    if ((codex --version) -notmatch '^codex-cli ') { throw 'Codex is unavailable in the original terminal.' }
}

$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
if ((yosh --version) -ne $version) { throw 'Fresh PATH or Yosh version mismatch.' }
if ((codex --version) -notmatch '^codex-cli ') { throw 'Codex is unavailable in the fresh terminal.' }
$registered = codex mcp get --json yosh_portable | ConvertFrom-Json
if ($LASTEXITCODE -or !$registered.enabled -or !(Test-Path -LiteralPath $registered.transport.command)) { throw 'Missing Codex registration.' }
$before = yosh wallet status | ConvertFrom-Json
if ($LASTEXITCODE -or $before.initialized -ne $false) { throw 'Unexpected initial Devnet state.' }
$wallet = yosh wallet init-devnet | ConvertFrom-Json
if ($LASTEXITCODE -or !$wallet.initialized -or !$wallet.address) { throw 'Devnet wallet initialization failed.' }
$read = yosh wallet status | ConvertFrom-Json
if ($LASTEXITCODE -or $read.address -ne $wallet.address) { throw 'Windows DPAPI readback failed.' }
irm "$Origin/win.ps1" | iex
if ((yosh --version) -ne $version) { throw 'Repeat installation failed.' }
$codexExe = (Get-Command codex.exe).Source
& $registered.transport.command (Join-Path $PSScriptRoot 'verify-codex-host.mjs') $codexExe
if ($LASTEXITCODE) { throw 'Real Codex host verification failed.' }
