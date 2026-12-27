# Adds the castLabs EVS (VMP) signature to dist\win-unpacked and builds the installer.
# Before this: npm run pack:win, pip install castlabs-evs, and sign in to your EVS account.
# Set EVS_PYTHON to use a Python other than the default one.
$ErrorActionPreference = 'Stop'   # a missing python or npm must stop the script
Set-Location -LiteralPath (Split-Path $PSScriptRoot -Parent)
$py = if ($env:EVS_PYTHON) { $env:EVS_PYTHON } else { 'python' }
if (-not (Test-Path 'dist\win-unpacked\dogakey.exe')) { Write-Error 'dist\win-unpacked not found: run npm run pack:win first'; exit 1 }
& $py -m castlabs_evs.vmp sign-pkg dist\win-unpacked
if ($LASTEXITCODE -ne 0) { Write-Error 'VMP signing failed'; exit 1 }
& $py -m castlabs_evs.vmp verify-pkg dist\win-unpacked
if ($LASTEXITCODE -ne 0) { Write-Error 'VMP verification failed'; exit 1 }
npm run dist:win
if ($LASTEXITCODE -ne 0) { Write-Error 'installer build failed'; exit 1 }
