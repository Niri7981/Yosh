param(
    [Parameter(Mandatory)][ValidateSet('zip', 'powershell', 'pwsh', 'zip-pwsh', 'npm', 'npm-pwsh')][string]$Entry,
    [Parameter(Mandatory)][string]$Origin,
    [Parameter(Mandatory)][string]$ArchiveName,
    [Parameter(Mandatory)][string]$DownloadHash,
    [Parameter(Mandatory)][string]$BootstrapHash
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Use a disposable Windows runner.' }
if ($Entry -like '*pwsh') {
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
$npmEntry = $Entry -like 'npm*'
if ($npmEntry) {
    # The optional npm route assumes Node and Codex are already available on PATH.
    $fixture = Join-Path $env:RUNNER_TEMP 'Existing Codex'
    npm install --prefix $fixture --no-audit --no-fund --ignore-scripts '@openai/codex@0.173.0'
    if ($LASTEXITCODE) { throw 'Could not prepare the existing Codex installation.' }
    $codexBinary = @(Get-ChildItem -LiteralPath $fixture -File -Recurse -Filter codex.exe)
    if ($codexBinary.Count -ne 1) { throw 'Expected one native executable in the official Codex npm package.' }
    $prerequisites = (Split-Path (Get-Command node.exe).Source) + ';' + $codexBinary[0].DirectoryName
    $env:Path = "$prerequisites;$env:Path"
    if ((codex --version) -ne 'codex-cli 0.173.0') { throw 'Preinstalled Codex is not usable.' }
    $npmUrl = "$Origin/downloads/yosh.tgz"
    $npmDownload = Join-Path $env:RUNNER_TEMP 'verified-yosh.tgz'
    Invoke-WebRequest -UseBasicParsing $npmUrl -OutFile $npmDownload
    if ((Get-FileHash $npmDownload).Hash -ne $DownloadHash) { throw 'Downloaded npm package checksum mismatch.' }
    npx --yes $npmUrl
    if ($LASTEXITCODE) { throw 'First npm installation failed.' }
} elseif ($Entry -like 'zip*') {
    $archive = Join-Path $env:RUNNER_TEMP 'Download.zip'
    $extracted = Join-Path $env:RUNNER_TEMP 'Yosh extracted package'
    Invoke-WebRequest -UseBasicParsing "$Origin/downloads/$ArchiveName" -OutFile $archive
    if ((Get-FileHash $archive).Hash -ne $DownloadHash) { throw 'Downloaded ZIP checksum mismatch.' }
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
if ($npmEntry) { $env:Path = "$prerequisites;$env:Path" }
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
if ($npmEntry) {
    npx --yes $npmUrl
    if ($LASTEXITCODE) { throw 'Repeat npm installation failed.' }
} else {
    irm "$Origin/win.ps1" | iex
}
if ((yosh --version) -ne $version) { throw 'Repeat installation failed.' }
$codexExe = (Get-Command codex.exe).Source
& $registered.transport.command (Join-Path $PSScriptRoot 'verify-codex-host.mjs') $codexExe
if ($LASTEXITCODE) { throw 'Real Codex host verification failed.' }
