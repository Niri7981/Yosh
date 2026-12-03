# Build input for the website's /win.ps1. The ZIP builder pins version and digest.
# The script block keeps installer variables and preferences out of the caller's scope.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        throw 'This Yosh installer requires Windows.'
    }

    $version = '__YOSH_WINDOWS_VERSION__'
    $expectedHash = '__YOSH_WINDOWS_SHA256__'
    if ($expectedHash -notmatch '^[0-9a-f]{64}$') { throw 'The Yosh installer is missing its release checksum.' }
    $source = "https://2049-web.vercel.app/downloads/__YOSH_WINDOWS_ARCHIVE__"

    # Machine scope selects the OS architecture even in a 32-bit PowerShell.
    $architecture = [Environment]::GetEnvironmentVariable('PROCESSOR_ARCHITECTURE', 'Machine')
    if (!$architecture) { $architecture = $env:PROCESSOR_ARCHITEW6432 }
    if (!$architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
    $cpu = switch ($architecture) {
        'AMD64' { 'x64' }
        'ARM64' { 'arm64' }
        default { throw "Yosh requires x64 or ARM64 Windows. Detected '$architecture'." }
    }

    $stage = Join-Path ([IO.Path]::GetTempPath()) ('yosh-install-' + [Guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($stage)
    try {
        $archive = Join-Path $stage 'release.zip'
        $extract = Join-Path $stage 'package-files'
        Write-Host "Downloading Yosh $version for Windows..."
        Invoke-WebRequest -UseBasicParsing -Uri $source -OutFile $archive -TimeoutSec 600
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expectedHash) {
            throw 'The Yosh download failed SHA-256 verification. Rerun the install command to download it again.'
        }
        Expand-Archive -LiteralPath $archive -DestinationPath $extract
        $node = Join-Path $extract "runtime\$cpu\node.exe"
        $installer = Join-Path $extract 'install-windows.mjs'
        $codexPathFile = Join-Path $stage 'codex-bin.txt'
        & $node $installer $codexPathFile
        if ($LASTEXITCODE -ne 0) { throw "The Yosh installer exited with code $LASTEXITCODE." }
        if (Test-Path -LiteralPath $codexPathFile -PathType Leaf) {
            $codexBin = [IO.File]::ReadAllText($codexPathFile)
            if (($env:Path -split ';') -notcontains $codexBin) { $env:Path += ";$codexBin" }
        }

        # Child processes cannot refresh the shell that launched the installer.
        $local = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [Environment]::GetFolderPath('LocalApplicationData') }
        $bin = Join-Path $local 'Yosh Portable\bin'
        if ((Test-Path -LiteralPath (Join-Path $bin 'yosh.cmd') -PathType Leaf) -and (($env:Path -split ';') -notcontains $bin)) {
            $env:Path += ";$bin"
        }
    } finally {
        Remove-Item -LiteralPath $stage -Force -Recurse -ErrorAction Continue
    }
}
