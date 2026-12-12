$ErrorActionPreference = 'Stop'
$runtime = Join-Path $PSScriptRoot 'runtime\node.exe'
$launch = Join-Path $PSScriptRoot 'desktop-launcher.mjs'
$outputEncoding = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $serialized = & $runtime $launch --resolve-installed-tray
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $entry = $serialized | ConvertFrom-Json
} finally {
    [Console]::OutputEncoding = $outputEncoding
}
$env:YANLU_DATA_DIR = $entry.data
$env:YANLU_TRAY_PREFERENCE = $entry.trayPreference
& $entry.tray -WorkbenchRoot $PSScriptRoot
