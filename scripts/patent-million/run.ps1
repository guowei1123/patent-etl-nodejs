param([ValidateSet('export','import')][string]$Action)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
function Read-Setting([string]$Label, [string]$Default) {
    $value = (Read-Host "$Label [$Default]").Trim()
    if ($value) { return $value }
    return $Default
}
$node = Join-Path $PSScriptRoot 'node.exe'
if (!(Test-Path -LiteralPath $node)) {
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
}
function Find-Postgres15Control {
    $candidates = @(
        (Join-Path $PSScriptRoot 'pgsql\bin\pg_ctl.exe')
        (Join-Path $env:ProgramFiles 'PostgreSQL\15\bin\pg_ctl.exe')
        'D:\PostgreSQL\bin\pg_ctl.exe'
        (Get-Command pg_ctl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1)
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf) -and
            ((& $candidate --version) -match 'PostgreSQL\) 15\.')) { return $candidate }
    }
    throw '本机未找到 PostgreSQL 15 的 pg_ctl.exe，请在装有 PostgreSQL 15 的原电脑运行 01。'
}
function Find-StagingDirectory {
    $paths = @(Get-PSDrive -PSProvider FileSystem | ForEach-Object {
        $candidate = Join-Path $_.Root 'PostgreSQL\pg15-data'
        $version = Join-Path $candidate 'PG_VERSION'
        if ((Test-Path -LiteralPath $version -PathType Leaf) -and
            (Get-Content -LiteralPath $version -Raw).Trim() -eq '15') {
            $candidate
        }
    } | Sort-Object -Unique)
    if (!$paths.Count) {
        throw '找不到原库 PostgreSQL\pg15-data。请连接存有 484 万条暂存专利的硬盘。postgresql待合并\批次1 属于另一份独立库。'
    }
    Write-Host "已发现 PostgreSQL 15 数据目录：$($paths -join '、')"
    $defaultDrive = if ($paths.Count -eq 1) { $paths[0].Substring(0,1) } else { 'E' }
    $letter = (Read-Setting '请选择存有 484 万条原暂存数据的盘符，例如 E' $defaultDrive).TrimEnd(':')
    if ($letter -notmatch '^[a-zA-Z]$') { throw '请只输入盘符字母。' }
    $selected = $letter + ':\PostgreSQL\pg15-data'
    if ($selected -notin $paths) { throw "未找到 $selected，请核对移动硬盘盘符。" }
    return $selected
}
function Test-SourceWriteAccess([string]$Directory) {
    $probe = Join-Path $Directory ('.export-check-' + [guid]::NewGuid().ToString('N'))
    try {
        $stream = [IO.FileStream]::new($probe, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write,
            [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
        $stream.Dispose()
    } catch {
        throw "当前账户无法在 $Directory 创建启动文件。请在原电脑使用已配置的 PostgreSQL 服务导出，或请管理员检查该目录的修改权限及硬盘写保护。"
    }
}
function Test-SourceListener {
    return [bool]([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
        Where-Object { $_.Port -eq 5433 })
}
$part = Read-Setting '分包编号 1 至 5，直接回车选择前 100 万条' '1'
if ($part -notmatch '^[1-5]$') { throw '编号必须为 1 至 5' }
$env:PGHOST = '127.0.0.1'
$env:PGDATABASE = 'patent_etl'
$env:PGUSER = 'postgres'
$startedDirectly = $false
if ($Action -eq 'export') {
    $env:PGPORT = '5433'
    $sourceDir = Find-StagingDirectory
    $env:PATENT_SOURCE_DIR = $sourceDir
    Write-Host "本次导出源库 $sourceDir，端口 5433"
    if (!(Test-SourceListener)) {
        if (Test-Path -LiteralPath (Join-Path $sourceDir 'postmaster.pid')) {
            throw '源库存在运行标记，请检查是否已在另一个端口启动。'
        }
        $service = Get-Service -Name 'postgresql-x64-15' -ErrorAction SilentlyContinue
        $imagePath = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\postgresql-x64-15' -ErrorAction SilentlyContinue).ImagePath
        $pattern = '(?:^|\s)-D\s+"?' + [regex]::Escape($sourceDir) + '\\?"?(?:\s|$)'
        if ($service -and ($imagePath -replace '/', '\') -match $pattern) {
            if ($service.Status -eq 'Stopped') {
                Write-Host '正在启动移动硬盘的 PostgreSQL 服务，请允许管理员授权。'
                $request = Start-Process -FilePath "$env:SystemRoot\System32\sc.exe" -Verb RunAs -WindowStyle Hidden -ArgumentList 'start','postgresql-x64-15' -PassThru -Wait
                if ($request.ExitCode -ne 0) { throw '数据库服务启动失败' }
            }
            $service.WaitForStatus('Running',[TimeSpan]::FromSeconds(60))
        } else {
            $control = Find-Postgres15Control
            Test-SourceWriteAccess $sourceDir
            $log = Join-Path $PSScriptRoot 'source-start.log'
            Write-Host '将用 PostgreSQL 15 临时启动移动硬盘源库，导出结束后自动关闭该实例。'
            & $control start -D $sourceDir -l $log -o '-h 127.0.0.1 -p 5433' -w -t 120
            if ($LASTEXITCODE -ne 0) {
                if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 6 | Out-Host }
                throw "源库启动失败，请查看 $log，核实服务状态后再拔盘。"
            }
            $startedDirectly = $true
        }
    }
    Write-Host "导出位置 $PSScriptRoot"
} else {
    $env:PGHOST = Read-Setting '公司数据库地址' '127.0.0.1'
    $env:PGPORT = Read-Setting '公司数据库端口' '5432'
    $env:PGDATABASE = Read-Setting '公司数据库名' 'patent_etl'
    $env:PGUSER = Read-Setting '公司数据库用户' 'postgres'
}
if ($env:PGPORT -notmatch '^[0-9]{1,5}$' -or [int]$env:PGPORT -notin 1..65535) { throw '端口错误' }
try {
    $secret = Read-Host "请输入 $env:PGUSER 的数据库密码" -AsSecureString
    $env:PGPASSWORD = [pscredential]::new($env:PGUSER,$secret).GetNetworkCredential().Password
    & $node (Join-Path $PSScriptRoot 'transfer.mjs') $Action $part
    if ($LASTEXITCODE -ne 0) { throw '操作中断，请核对上面的错误提示。' }
} finally {
    $env:PGPASSWORD = $null
    if ($startedDirectly) {
        & $control stop -D $sourceDir -m fast -w -t 120
        if ($LASTEXITCODE -ne 0) { throw '临时源库尚未确认停止，请先保留硬盘连接。' }
    } elseif ($Action -eq 'export') {
        Write-Host '拔盘前请先正常停止移动硬盘上的 PostgreSQL 服务。'
    }
}
