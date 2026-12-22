#requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('Check', 'Start', 'Import', 'Stop', 'Configure')]
    [string]$Action = 'Check',
    [string]$Bundle,
    [string]$Bin = 'D:\PostgreSQL\bin'
)

$ErrorActionPreference = 'Stop'
if (!$Bundle) { $Bundle = Join-Path $PSScriptRoot '../outputs/offline-image-repair-export' }
$Bundle = [IO.Path]::GetFullPath($Bundle)
$data = Join-Path $Bundle 'pgdata'
$port = 5434
$user = 'offline_repair'
$database = 'patent_repair_offline'
$endpoint = @('-h', '127.0.0.1', '-p', "$port", '-U', $user)
$native = @{}
foreach ($name in 'initdb', 'pg_ctl', 'pg_controldata', 'psql', 'createdb') {
    $native[$name] = Join-Path $Bin "$name.exe"
    if (!(Test-Path -LiteralPath $native[$name] -PathType Leaf)) { throw "PostgreSQL executable missing: $($native[$name])" }
}
function Invoke-Postgres([string]$name, [string[]]$arguments) {
    & $native[$name] @arguments
    if ($LASTEXITCODE -ne 0) { throw "$name failed with exit code $LASTEXITCODE" }
}
function Start-OfflineDatabase {
    if (!(Test-Path -LiteralPath (Join-Path $data 'PG_VERSION'))) {
        Invoke-Postgres 'initdb' @('-D', $data, '-U', $user, '-W', '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C')
    }
    & $native['pg_ctl'] status -D $data
    if ($LASTEXITCODE -ne 0) {
        Invoke-Postgres 'pg_ctl' @('-D', $data, '-l', (Join-Path $Bundle 'postgresql-offline.log'), '-o', "-p $port -h 127.0.0.1", '-w', 'start')
    }
}

if ($Action -eq 'Stop') {
    if (!(Test-Path -LiteralPath (Join-Path $data 'PG_VERSION'))) { throw 'Offline cluster does not exist.' }
    Invoke-Postgres 'pg_ctl' @('-D', $data, '-m', 'fast', '-w', 'stop')
    exit 0
}

$manifest = Get-Content -LiteralPath (Join-Path $Bundle 'manifest.json') -Raw | ConvertFrom-Json
if ($manifest.version -ne 1 -or [int]$manifest.counts.patents -le 0) { throw 'Offline export missing or invalid.' }
foreach ($name in 'schema.sql', 'sync_batches.bin', 'patent.bin', 'image_asset.bin', 'patent_image.bin', 'pending.jsonl') {
    if (!(Test-Path -LiteralPath (Join-Path $Bundle $name) -PathType Leaf)) { throw "Incomplete bundle: $name" }
}
if ($Action -eq 'Check') {
    $manifest | ConvertTo-Json -Depth 5
    exit 0
}
if ($Action -eq 'Configure' -and !(Test-Path -LiteralPath (Join-Path $data 'PG_VERSION'))) {
    throw 'Run the offline import before configuring the workbench.'
}
Start-OfflineDatabase
if ($Action -eq 'Start') {
    Write-Host "Offline cluster: 127.0.0.1:$port / $database"
    exit 0
}

$secret = Read-Host "Password for $user on port $port" -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
$previousPassword = $env:PGPASSWORD
$previousEncoding = $env:PGCLIENTENCODING
try {
    $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    $env:PGCLIENTENCODING = 'UTF8'
    $previousLocale = $env:LC_ALL
    try {
        $env:LC_ALL = 'C'
        $controlData = Invoke-Postgres 'pg_controldata' @('-D', $data)
    } finally {
        $env:LC_ALL = $previousLocale
    }
    $localId = [regex]::Match(($controlData -join "`n"), '(?m)^Database system identifier:\s*(\d+)').Groups[1].Value
    $serverId = Invoke-Postgres 'psql' ($endpoint + @('-X', '-d', 'postgres', '-At', '-c',
        'SELECT system_identifier FROM pg_control_system()'))
    if (!$localId -or $serverId -ne $localId) { throw "Port $port is not the offline cluster." }
    $found = Invoke-Postgres 'psql' ($endpoint + @('-X', '-d', 'postgres', '-At', '-c', "SELECT 1 FROM pg_database WHERE datname='patent_repair_offline'"))
    if ($found -ne '1') {
        if ($Action -eq 'Configure') { throw 'Run the offline import before configuring the workbench.' }
        Invoke-Postgres 'createdb' ($endpoint + @($database))
    }
    $existing = Invoke-Postgres 'psql' ($endpoint + @('-X', '-d', $database, '-At', '-c', "SELECT to_regclass('cnipa.patent') IS NOT NULL"))
    if ($Action -eq 'Configure') {
        if ($existing -ne 't') { throw 'Run the offline import before configuring the workbench.' }
        $file = Join-Path $PSScriptRoot '../data/patent-image-repair-db-password.json'
        [IO.File]::WriteAllText($file, (ConvertTo-Json -InputObject $env:PGPASSWORD -Compress))
        Write-Host 'Workbench repair connection saved. Restart the workbench to apply it.'
        exit 0
    }
    if ($existing -eq 't') { throw 'The offline database already contains a patent table. Existing work was preserved.' }
    Push-Location -LiteralPath $Bundle
    try {
        Invoke-Postgres 'psql' ($endpoint + @('-X', '-d', $database, '--single-transaction',
            '-v', 'ON_ERROR_STOP=1', '-v', "patents=$([int]$manifest.counts.patents)",
            '-v', "images=$([int]$manifest.counts.images)", '-v', "assets=$([int]$manifest.counts.assets)",
            '-f', 'schema.sql', '-f', (Join-Path $PSScriptRoot 'offline-image-repair-import.sql')))
    } finally { Pop-Location }
    Write-Host "Ready: 127.0.0.1:$port / $database / $user"
} finally {
    $env:PGPASSWORD = $previousPassword
    $env:PGCLIENTENCODING = $previousEncoding
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
