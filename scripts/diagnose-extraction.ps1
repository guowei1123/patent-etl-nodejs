#requires -Version 5.1
[CmdletBinding()]
param([string]$ProjectPath, [string]$BatchCode = 'CN-PA-TXTS-10-A-20260501')
$ErrorActionPreference = 'Stop'
$report = New-Object 'System.Collections.Generic.List[string]'
function Report([string]$Text) { $report.Add($Text); Write-Host $Text }
function Snapshot([string]$Directory) {
    $items = @(Get-ChildItem -LiteralPath $Directory -File -ErrorAction SilentlyContinue)
    $total = ($items | Measure-Object -Property Length -Sum).Sum
    Report ("文件数={0}，总字节={1}" -f $items.Count, $total)
    foreach ($item in ($items | Sort-Object LastWriteTime -Descending | Select-Object -First 8)) {
        Report ("{0} | {1} 字节 | {2:yyyy-MM-dd HH:mm:ss}" -f $item.Name, $item.Length, $item.LastWriteTime)
    }
}
try {
    Report ('检查时间：' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
    if (-not $ProjectPath) { $ProjectPath = (Read-Host '请输入实际项目根目录完整路径（其中应有 package.json）').Trim().Trim('"') }
    $root = (Resolve-Path -LiteralPath $ProjectPath).Path
    if (-not (Test-Path -LiteralPath (Join-Path $root 'package.json'))) { throw '该目录没有 package.json。' }
    if ($BatchCode -match '[/\\]' -or $BatchCode -eq '..') { throw '批次号不能包含路径分隔符。' }
    Report ('项目目录：' + $root)
    foreach ($entry in @(
        @{ File='lib/file-processor.ts'; Hash='09521B3B1DF7617D3247B47B8CBE518AB117FFA5457C0C048BE4982BDADAA261' },
        @{ File='lib/etl/process-step.ts'; Hash='9FB7475511F47DC453FFD528F0665DBBA1CB7E3C6BF986CF10A782B74185637A' }
    )) {
        $file = Join-Path $root $entry.File
        if (-not (Test-Path -LiteralPath $file)) { Report ('缺少文件：' + $entry.File); continue }
        $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
        Report ("{0}：与本次 v3 补丁一致={1}；SHA256={2}" -f $entry.File, ($hash -eq $entry.Hash), $hash)
    }
    Report '--- 端口 3000 对应进程及父进程（核对是否启动另一份项目）---'
    try {
        $listeners = @(Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue)
        foreach ($listenerId in @($listeners.OwningProcess | Select-Object -Unique)) {
            $processIdToCheck = $listenerId
            $visited = @{}
            for ($depth = 0; $depth -lt 6 -and $processIdToCheck -gt 0; $depth++) {
                if ($visited.ContainsKey($processIdToCheck)) { break }
                $visited[$processIdToCheck] = $true
                $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$processIdToCheck" -ErrorAction Stop
                if (-not $processInfo) { break }
                Report ("PID={0} Parent={1} Name={2} Exe={3}" -f $processInfo.ProcessId, $processInfo.ParentProcessId, $processInfo.Name, $processInfo.ExecutablePath)
                $processIdToCheck = $processInfo.ParentProcessId
            }
        }
        if ($listeners.Count -eq 0) { Report '没有发现监听 3000 的进程。' }
    } catch { Report ('进程信息无法读取：' + $_.Exception.Message) }
    $tempRoot = Join-Path $root 'data'
    $envFile = Join-Path $root '.env'
    if (Test-Path -LiteralPath $envFile) {
        $match = Get-Content -LiteralPath $envFile -Encoding UTF8 | Where-Object { $_ -match '^TEMP_DIR=' } | Select-Object -Last 1
        if ($match) {
            $configured = $match.Substring(9).Trim().Trim('"').Trim("'")
            if ($configured) {
                if ([IO.Path]::IsPathRooted($configured)) { $tempRoot = $configured }
                else { $tempRoot = Join-Path $root $configured }
            }
        }
    }
    Report ('按 .env 的 TEMP_DIR 推算的数据目录：' + $tempRoot)
    Report '注意：若进程环境或其他 .env 文件覆盖配置，以 v3 运行日志的实际输出目录为准。'
    $batchDirectory = Join-Path $tempRoot $BatchCode
    $extracted = Join-Path $batchDirectory 'extracted'
    try { $driveInfo = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($tempRoot)); Report ('磁盘可用字节：' + $driveInfo.AvailableFreeSpace) } catch { Report '未能读取磁盘可用空间。' }
    Report ('--- 批次目录：' + $batchDirectory + ' ---')
    Snapshot $batchDirectory
    Report ('--- extracted 第一次快照：' + $extracted + ' ---')
    Snapshot $extracted
    Report '等待 10 秒后再次检查；本工具不执行解压、不修改任务、不读取密码。'
    Start-Sleep -Seconds 10
    Report '--- extracted 第二次快照 ---'
    Snapshot $extracted
    Report '请同时提供页面是否出现“[解压诊断 v3]”及最新同步日志。文件一致只能证明磁盘补丁已替换，不能证明旧进程已加载新代码。'
} catch { Report ('检查未完成：' + $_.Exception.Message) }
$reportPath = Join-Path $PSScriptRoot ('解压检查结果_' + (Get-Date -Format 'yyyyMMdd_HHmmss') + '.txt')
try { [IO.File]::WriteAllLines($reportPath, $report.ToArray(), [Text.UTF8Encoding]::new($true)); Write-Host ('报告已保存：' + $reportPath) }
catch { Write-Host '报告保存失败，请截取当前窗口。' }