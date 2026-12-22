#requires -Version 5.1
[CmdletBinding()]
param([ValidateSet('Database')][string]$Action = 'Database')

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if ([IO.Path]::GetPathRoot($project) -ine 'D:\') {
    throw 'This launcher must be run from the project on D:.'
}
$root = Join-Path $project 'data/d-import'
$data = Join-Path $root 'pgdata'
$credential = Join-Path $root 'credential'
$bin = 'D:\PostgreSQL\bin'
$dbPort = 5432
$role = 'patent_import'
$database = 'patent_import_d'
$connectionArgs = @('-h', '127.0.0.1', '-p', "$dbPort", '-U', $role, '-w')

function Invoke-Pg([string]$program, [string[]]$arguments) {
    & (Join-Path $bin "$program.exe") @arguments
    if ($LASTEXITCODE -ne 0) { throw "$program failed ($LASTEXITCODE)." }
}

function Assert-ImportPortAvailable {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $dbPort)
    try {
        $listener.ExclusiveAddressUse = $true
        $listener.Start()
    } catch [Net.Sockets.SocketException] {
        throw "Port $dbPort is already in use. Release it before starting the D: database."
    } finally {
        $listener.Stop()
    }
}

foreach ($exe in 'postgres', 'initdb', 'pg_ctl', 'pg_controldata', 'psql', 'createdb') {
    if (!(Test-Path -LiteralPath (Join-Path $bin "$exe.exe") -PathType Leaf)) {
        throw "PostgreSQL executable missing: $bin\$exe.exe"
    }
}
[IO.Directory]::CreateDirectory($root) | Out-Null
$lock = [IO.File]::Open((Join-Path $root 'startup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$previousPassword = $env:PGPASSWORD
try {
    $initialized = Test-Path -LiteralPath (Join-Path $data 'PG_VERSION')
    $running = $false
    $runningPort = ''
    if ($initialized) {
        & (Join-Path $bin 'pg_ctl.exe') status -D $data | Out-Null
        $running = $LASTEXITCODE -eq 0
        if ($running) {
            $runningPort = (Get-Content -LiteralPath (Join-Path $data 'postmaster.pid') -TotalCount 4)[3].Trim()
        }
    }
    if ($runningPort -ne "$dbPort") { Assert-ImportPortAvailable }
    if (Test-Path -LiteralPath $credential) {
        $secret = (Get-Content -LiteralPath $credential -Raw).Trim() | ConvertTo-SecureString
    } else {
        if ($initialized) { throw 'The D: import database credential is missing.' }
        $generated = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
        $secret = ConvertTo-SecureString $generated -AsPlainText -Force
        $secret | ConvertFrom-SecureString | Set-Content -LiteralPath $credential -Encoding ASCII -NoNewline
    }
    $password = [Net.NetworkCredential]::new('', $secret).Password
    $env:PGPASSWORD = $password
    if (!$initialized) {
        $passwordFile = [IO.Path]::GetTempFileName()
        try {
            [IO.File]::WriteAllText($passwordFile, $password)
            Invoke-Pg 'initdb' @('-D', $data, '-U', $role, '--auth=scram-sha-256',
                '--encoding=UTF8', '--locale=C', '--pwfile', $passwordFile)
        } finally {
            Remove-Item -LiteralPath $passwordFile -Force
        }
    }
    if ($running -and $runningPort -ne "$dbPort") {
        $clients = Invoke-Pg 'psql' @('-X', '-h', '127.0.0.1', '-p', $runningPort, '-U', $role,
            '-w', '-d', 'postgres', '-At', '-c',
            "SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()")
        if ($clients -ne '0') { throw 'Close the D: workbench and its database sessions before changing its port.' }
        Invoke-Pg 'pg_ctl' @('-D', $data, '-m', 'smart', '-w', '-t', '10', 'stop')
        $running = $false
    }
    if (!$running) {
        Invoke-Pg 'pg_ctl' @('-D', $data, '-l', (Join-Path $root 'postgresql.log'),
            '-o', "-p $dbPort -h 127.0.0.1", '-w', 'start')
    }
    $previousLocale = $env:LC_ALL
    try {
        $env:LC_ALL = 'C'
        $controlData = Invoke-Pg 'pg_controldata' @('-D', $data)
    } finally {
        $env:LC_ALL = $previousLocale
    }
    $localId = [regex]::Match(($controlData -join "`n"), '(?m)^Database system identifier:\s*(\d+)').Groups[1].Value
    $serverId = Invoke-Pg 'psql' ($connectionArgs + @('-X', '-d', 'postgres', '-At', '-c',
        'SELECT system_identifier FROM pg_control_system()'))
    if (!$localId -or $serverId -ne $localId) {
        throw "Port $dbPort is not serving the configured D: import database."
    }
    $found = Invoke-Pg 'psql' ($connectionArgs + @('-X', '-d', 'postgres', '-At', '-c', "SELECT 1 FROM pg_database WHERE datname='patent_import_d'"))
    if ($found -ne '1') { Invoke-Pg 'createdb' ($connectionArgs + @($database)) }
    Invoke-Pg 'psql' ($connectionArgs + @('-X', '-d', $database, '-At', '-c', 'SELECT current_database(), inet_server_port()'))
} finally {
    $env:PGPASSWORD = $previousPassword
    $lock.Dispose()
}

