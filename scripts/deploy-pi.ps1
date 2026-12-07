[CmdletBinding()]
param(
    [string]$PiHost = $(if ($env:PI_HOST) { $env:PI_HOST } else { 'root@192.168.1.68' }),
    [string]$PiDir  = $(if ($env:PI_DIR)  { $env:PI_DIR }  else { '/root/emp' }),
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

foreach ($cmd in @('ssh', 'tar')) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        throw "Required command '$cmd' was not found on PATH."
    }
}

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$TempArchive = Join-Path ([System.IO.Path]::GetTempPath()) ("emp-deploy-{0}.tar.gz" -f [System.Guid]::NewGuid().ToString('N'))

$Excludes = @(
    '.git',
    '.DS_Store',
    'node_modules',
    'dist',
    'src-tauri',
    'references',
    'rewrite',
    '__pycache__',
    'dev_server.py',
    'ideas.md',
    'package.json',
    'package-lock.json',
    'scripts'
)

try {
    Write-Host "Packaging $RootDir..."
    $tarArgs = @('-czf', $TempArchive)
    foreach ($ex in $Excludes) {
        $tarArgs += "--exclude=$ex"
    }
    $tarArgs += @('-C', $RootDir, '.')

    & tar @tarArgs
    if ($LASTEXITCODE -ne 0) {
        throw "tar failed with exit code $LASTEXITCODE"
    }

    if ($DryRun) {
        Write-Host "Dry run archive contents:"
        & tar -tzf $TempArchive
        return
    }

    $escapedDir = $PiDir.Replace("'", "'`"`'`"`'")
    $remoteScript = @"
set -eu
TMP_DIR=`$(mktemp -d)
trap 'rm -rf "`$TMP_DIR"' EXIT
tar -xzf - -C "`$TMP_DIR"
mkdir -p '$escapedDir'
if command -v rsync >/dev/null 2>&1; then
  rsync -a --no-owner --no-group --delete "`$TMP_DIR/" '$escapedDir/'
else
  find '$escapedDir' -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  cp -a "`$TMP_DIR/." '$escapedDir/'
fi
echo "Rebuilding and restarting emp container on `$(hostname)..."
cd '$escapedDir' && docker compose up -d --build
"@
    $remoteScriptLf = $remoteScript -replace "`r`n", "`n"
    $remoteB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($remoteScriptLf))
    $remoteBootstrap = "sh -c 'f=`$(mktemp); printf %s $remoteB64 | base64 -d > `$f; sh `$f; rc=`$?; rm -f `$f; exit `$rc'"

    Write-Host "Syncing $RootDir -> ${PiHost}:${PiDir} and rebuilding on Pi..."
    # Use cmd.exe raw file redirection so PowerShell 5.1 does not corrupt binary stdin,
    # while keeping sync + rebuild inside a single SSH session (one password prompt).
    $cmdLine = "ssh `"$PiHost`" `"$remoteBootstrap`" < `"$TempArchive`""
    & cmd.exe /d /c $cmdLine
    if ($LASTEXITCODE -ne 0) {
        throw "Deployment over SSH failed with exit code $LASTEXITCODE"
    }

    Write-Host "Done! emp is live on port 6767."
}
finally {
    if (Test-Path -LiteralPath $TempArchive) {
        Remove-Item -LiteralPath $TempArchive -Force -ErrorAction SilentlyContinue
    }
}
