$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

$bundledNode = Join-Path $PSScriptRoot 'runtime\node.exe'
$packaged = (Test-Path -LiteralPath $bundledNode -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'yanlu-install.json') -PathType Leaf)
$runtime = if ($packaged) { $bundledNode } else { 'node' }
$env:YANLU_HOSTED = '1'
if (-not $env:YANLU_ORIGIN -and -not $env:YANLU_EMBEDDED) { $env:YANLU_EMBEDDED = '1' }
if (-not $env:YANLU_PORT) { $env:YANLU_PORT = '8766' }
if ($packaged -and -not $env:YANLU_ORIGIN) { $env:YANLU_ORIGIN = "http://localhost:$($env:YANLU_PORT)" }
if (-not $env:YANLU_DATA_DIR) {
    if ($packaged) {
        $encoding = [Console]::OutputEncoding
        try {
            [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
            $program = 'import { desktopPaths } from "./desktop-paths.mjs"; console.log(JSON.stringify(desktopPaths(process.cwd()).data))'
            $data = $program | & $runtime --input-type=module -
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            $env:YANLU_DATA_DIR = $data | ConvertFrom-Json
        } finally {
            [Console]::OutputEncoding = $encoding
        }
    } else {
        $env:YANLU_DATA_DIR = Join-Path $PSScriptRoot 'data-hosted'
    }
}
$database = Join-Path $env:YANLU_DATA_DIR 'workbench.sqlite'
function Test-HostedSetupComplete {
    param([string]$DatabaseFile)
    if (-not (Test-Path -LiteralPath $DatabaseFile -PathType Leaf)) { return $false }
    $check = @'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  const users = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND lower(name) = 'users'").get();
  console.log(Boolean(users && db.prepare('SELECT 1 FROM users LIMIT 1').get()));
} finally { db.close(); }
'@
    $completed = $check | & $runtime --no-warnings --input-type=module - $DatabaseFile
    if ($LASTEXITCODE -ne 0 -or $completed -cnotin @('true', 'false')) {
        throw '无法读取自托管账号状态。请检查数据库路径和文件权限。'
    }
    return $completed -ceq 'true'
}

if (-not $env:YANLU_ADMIN_PASSWORD -and -not (Test-HostedSetupComplete $database)) {
    $env:YANLU_ADMIN_USER = Read-Host '设置初始管理员用户名'
    $password = Read-Host '设置初始密码，至少 12 个字符' -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
    try { $env:YANLU_ADMIN_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
}
try {
    & $runtime (Join-Path $PSScriptRoot 'server.mjs')
    exit $LASTEXITCODE
} finally {
    Remove-Item Env:YANLU_ADMIN_PASSWORD -ErrorAction SilentlyContinue
}
