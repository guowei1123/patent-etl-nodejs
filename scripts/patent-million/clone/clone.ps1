param([Parameter(Mandatory=$true)][ValidateSet('Prepare','Copy','Merge','Stop')]$Action)
$ErrorActionPreference='Stop'
$env:LC_ALL='C'
$toolDrive=[IO.Path]::GetPathRoot($PSScriptRoot)
$external='C:\postgresql\index_tablespace\index_tablespace'
$oid='6168381'
function Assert-LocalDisk($letter){
 $volume=[IO.DriveInfo]::new($letter)
 if($volume.DriveType -ne 'Fixed'){throw '请将工具和副本放在电脑本地磁盘'}
 $device=Get-Partition -DriveLetter $letter[0] | Get-Disk
 if(!$device -or $device.BusType -in @('USB','SD','MMC','1394')){throw '请复制整个工具文件夹到电脑本地后运行，不能从外接硬盘启动'}
}
function Get-SourceDrive {
 $letter=(Ask-Value '移动硬盘盘符' 'E').TrimEnd('\').TrimEnd(':')
 if($letter -notmatch '^[A-Za-z]$'){throw '请输入单个盘符'}
 $drive=$letter+':\'
 if($drive -eq $toolDrive){throw '请从电脑本地运行，移动硬盘只能用于存放数据'}
 if(!(Test-Path "$($drive)PostgreSQL\pg15-data\PG_VERSION")){throw '未找到移动硬盘源库，请检查盘符'}
 return $drive
}
function Ask-Value($label,$default){
 $v=Read-Host "$label [$default]"
 if(!$v){return $default}
 return $v.Trim()
}
function Get-PasswordText($label){
 $secret=Read-Host $label -AsSecureString
 if(!$secret.Length){throw '密码不能为空'}
 return [Net.NetworkCredential]::new('',$secret).Password
}
function Assert-LocalProgram($file){
 $path=(Get-Item -LiteralPath $file -Force).FullName
 if($path -notmatch '^[a-z]:\\'){throw '程序必须位于本机磁盘'}
 Assert-LocalDisk ([IO.Path]::GetPathRoot($path))
 while($path.Length -gt 3){
  if((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw "程序路径包含重定向 $path"}
  $path=Split-Path -LiteralPath $path
 }
}
function Find-Bin {
 foreach($p in @("$env:LOCALAPPDATA\PatentPlatform\runtimes\postgresql\bin",'D:\postgresql\bin',"$env:ProgramFiles\PostgreSQL\15\bin",'C:\postgresql\bin') + @((Get-Command pg_ctl.exe -ErrorAction SilentlyContinue).Source | ForEach-Object {if($_){Split-Path $_}})){
  if(!(Test-Path "$p\pg_ctl.exe")){continue}
  try{Assert-LocalProgram "$p\pg_ctl.exe"}catch{continue}
  if((& "$p\pg_ctl.exe" --version) -match ' 15\.'){return $p}
 }
 $p=Read-Host '输入 PostgreSQL 15 的 bin 目录'
 Assert-LocalProgram "$p\pg_ctl.exe"
 if(!$p -or ((& "$p\pg_ctl.exe" --version) -notmatch ' 15\.')){throw '需要 PostgreSQL 15'}
 return $p
}
function Get-ClusterState($path){
 if((Get-Content "$path\PG_VERSION" -Raw).Trim() -ne '15'){throw "库版本不是 PostgreSQL 15 $path"}
 $env:LANG='C'
 $env:LC_MESSAGES='C'
 $env:LANGUAGE='C'
 $info=@(& "$bin\pg_controldata.exe" -D $path)
 $rc=$LASTEXITCODE
 if($rc -ne 0){throw "pg_controldata 读取失败，退出码 $rc，目录 $path。请检查上方错误和读取权限。"}
 $details=($info | Select-Object -First 4) -join ' / '
 $matchId=[regex]::Match(($info -join [Environment]::NewLine),'(?im)^\s*Database system identifier\s*:\s*(\d+)\s*$')
 if(!$matchId.Success){throw "无法识别 pg_controldata 的标识字段 $path，输出 $details"}
 if($matchId.Groups[1].Value -ne '7666002499693204912'){throw "实际库标识 $($matchId.Groups[1].Value)，预期 7666002499693204912，已停止 $path"}
 $line=$info -match '^\s*Database cluster state\s*:'
 if(!$line){throw "无法识别数据库状态 $path，输出 $details"}
 return ([string]$line -replace '^\s*Database cluster state\s*:\s*','').Trim()
}
function Assert-SourceSnapshot($path,$expected){
 if($expected -notmatch '^[0-9A-F]{64}$'){throw 'prepared.txt 标记格式错误'}
 if((Get-Content -LiteralPath "$path\PG_VERSION" -Raw).Trim() -ne '15'){throw '外盘库版本不符'}
 if(Test-Path -LiteralPath "$path\postmaster.pid"){throw '外盘存在运行标记，禁止复制'}
 $actual=(Get-FileHash -LiteralPath "$path\global\pg_control" -Algorithm SHA256 -ErrorAction Stop).Hash
 if($actual -ne $expected){throw "外盘控制文件与准备标记不同，停止复制。实际 $actual，预期 $expected"}
 # 已在原电脑确认干净关闭的快照。其他快照仍需调用 PostgreSQL 检查。
 if($expected -ne '723EE24516FEFED3E12CA0BF984EEB0E4E9A2E5C59E0A5C2ADA64FD202D44409'){
  if((Assert-Offline $path) -ne $expected){throw '外盘数据库状态改变'}
 }
 Write-Host '外盘控制文件与准备标记一致。'
}
function Assert-Offline($path){
 $state=Get-ClusterState $path
 if($state -ne 'shut down' -or (Test-Path "$path\postmaster.pid")){throw "数据库状态 $state 或存在运行标记。请在原电脑运行 00，禁止手动删除 postmaster.pid。"}
 return (Get-FileHash -LiteralPath "$path\global\pg_control").Hash
}
function Copy-Tree($src,$dest,[switch]$Cluster){
 $opts=@('/E','/XJ','/COPY:DAT','/DCOPY:DAT','/R:2','/W:2','/MT:4','/NP','/NFL','/NDL')
 if($Cluster){$opts+=@('/XD',"$src\pg_tblspc")}
 Write-Host "复制 $src 到 $dest，完成后将核对大小和时间"
 & robocopy.exe $src $dest @opts
 if($LASTEXITCODE -ge 8){throw 'Robocopy 复制失败'}
 & robocopy.exe $src $dest @opts /L
 if($LASTEXITCODE -ne 0){throw '复查发现差异，请检查可用空间和权限后重试'}
}
function Assert-Link($path,$target){
 $links=@(Get-ChildItem -LiteralPath "$path\pg_tblspc" -Force)
 if($links.Count -ne 1 -or $links[0].Name -ne $oid -or $links[0].LinkType -ne 'Junction' -or [string]$links[0].Target -ne $target){throw '表空间链接不符合预期'}
 if(!(Test-Path "$target\PG_15_202209061")){throw '索引表空间缺失'}
}
function Assert-Plain($path){
 if((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw "不支持重定向目录 $path"}
 if(Get-ChildItem -LiteralPath $path -Force -Recurse -Attributes ReparsePoint | Select-Object -First 1){throw "存在额外链接 $path"}
}
Assert-LocalProgram $PSCommandPath
Set-Location -LiteralPath $PSScriptRoot
$bin=Find-Bin
Assert-LocalProgram "$bin\pg_controldata.exe"
Assert-LocalProgram "$bin\postgres.exe"
if($Action -eq 'Prepare'){
 $drive=Get-SourceDrive
 if($drive -ne 'E:\'){throw '原电脑服务绑定 E 盘，请核对移动硬盘盘符'}
 $source=Join-Path $drive 'PostgreSQL\pg15-data'
 $bundle=Join-Path $drive '整库复制与百万合并'
 if(!(Test-Path $bundle)){New-Item -ItemType Directory -Path $bundle | Out-Null}
 $marker="$bundle\prepared.txt"
 Assert-Link $source $external
 Assert-Plain $external
 $links=@(Get-ChildItem -LiteralPath $source -Force -Recurse -Attributes ReparsePoint)
 if($links.Count -ne 1 -or $links[0].FullName -ne "$source\pg_tblspc\$oid"){throw '发现其他外部路径，停止复制'}
 $svc=Get-CimInstance Win32_Service -Filter "Name='postgresql-x64-15'"
 $state=Get-ClusterState $source
 Write-Host "E 盘源库状态 $state，服务状态 $($svc.State)"
 if($svc.PathName -notmatch ' -D "E:\\PostgreSQL\\pg15-data"(\s|$)'){throw '服务路径不符，未操作服务'}
 if($svc.State -eq 'Stopped' -and ($state -ne 'shut down' -or (Test-Path "$source\postmaster.pid"))){
  if($state -notin @('in production','in crash recovery','shutting down','shut down')){throw "无法自动处理状态 $state"}
  if(Test-Path "$source\postmaster.pid"){
   $oldPid=[int](Get-Content "$source\postmaster.pid" -First 1)
   if(Get-Process -Id ([Math]::Abs($oldPid)) -ErrorAction SilentlyContinue){throw '标记中的进程仍存在，请人工检查，未启动服务'}
  }
  if([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains 5433){throw '5433 已被占用，未启动服务'}
  if((Read-Host '请关闭项目及其他写入任务。输入 RECOVER 允许原电脑启动 E 盘服务完成恢复，随后正常停库并备份索引') -cne 'RECOVER'){throw '已取消，尚未备份'}
  $proc=Start-Process "$env:SystemRoot\System32\sc.exe" -ArgumentList 'start','postgresql-x64-15' -Verb RunAs -WindowStyle Hidden -PassThru -Wait
  if($proc.ExitCode){throw '启动服务失败，请查看源库 log 目录'}
  $deadline=(Get-Date).AddMinutes(30)
  do{
   Start-Sleep -Seconds 5
   $svc=Get-Service postgresql-x64-15
   if($svc.Status -eq 'Stopped' -or (Get-Date) -gt $deadline){throw '未确认恢复完成，请检查源库日志和服务状态，切勿拔盘'}
   Write-Host "等待 PostgreSQL 恢复 $($svc.Status)"
  }until($svc.Status -eq 'Running' -and (Get-ClusterState $source) -eq 'in production' -and (Test-Path "$source\postmaster.pid") -and (Get-Content "$source\postmaster.pid" -Raw).Trim().EndsWith('ready'))
  $svc=Get-CimInstance Win32_Service -Filter "Name='postgresql-x64-15'"
 }
 if($svc.State -eq 'Running'){
  if($svc.PathName -notmatch ' -D "E:\\PostgreSQL\\pg15-data"(\s|$)'){throw '服务路径发生变化，未停止服务'}
  Write-Host '即将正常停止 E 盘 PostgreSQL，请同意 Windows 授权提示。'
  $proc=Start-Process "$env:SystemRoot\System32\sc.exe" -ArgumentList 'stop','postgresql-x64-15' -Verb RunAs -WindowStyle Hidden -Wait -PassThru
  if($proc.ExitCode){throw '停库失败'}
  (Get-Service postgresql-x64-15).WaitForStatus('Stopped',[TimeSpan]::FromMinutes(10))
 }
 $hash=Assert-Offline $source
 $snapshot="$bundle\indexes-$hash"
 if(Test-Path $snapshot){Assert-Plain $snapshot}
 Copy-Tree $external $snapshot
 if((Assert-Offline $source) -ne $hash){throw '源库已变化，重新准备'}
 Set-Content -LiteralPath $marker -Value $hash -Encoding ascii
 Write-Host '准备完成。请安全弹出硬盘，切勿再次启动源库。'
 return
}
$root=(Ask-Value '测试电脑本地专用目录（仅用盘符及英文字母、数字、下划线或短横线）' 'D:\PatentMigration20261211').TrimEnd('\')
if($root -notmatch '^[A-Za-z]:\\[A-Za-z0-9_-]+(\\[A-Za-z0-9_-]+)*$'){throw '目录格式不正确'}
$disk=[IO.DriveInfo]::new($root.Substring(0,3))
Assert-LocalDisk $disk.Name
if($disk.DriveFormat -ne 'NTFS'){throw '请选择本地 NTFS 盘'}
for($parent=$root;$parent.Length -gt 3;$parent=Split-Path $parent){
 if((Test-Path -LiteralPath $parent) -and ((Get-Item -LiteralPath $parent -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw '目录包含链接'}
}
$data="$root\data"
$idx="$root\indexes"
$ready="$root\ready.txt"
if($Action -eq 'Copy' -or ($Action -eq 'Merge' -and !(Test-Path $ready))){
 if(Test-Path $ready){throw '已有完成副本，禁止覆盖，请运行 02'}
 Write-Host '尚无已验证的本地副本。将从移动硬盘复制，或核对手工复制的文件。'
 $drive=Get-SourceDrive
 if($disk.Name -eq $drive){throw '副本不能放在源盘'}
 $source=Join-Path $drive 'PostgreSQL\pg15-data'
 $bundle=Join-Path $drive '整库复制与百万合并'
 $marker="$bundle\prepared.txt"
 if(!(Test-Path $marker)){throw '缺少 prepared.txt，请先在原电脑本地运行 00 备份外部索引'}
 $hash=(Get-Content -LiteralPath $marker -Raw).Trim()
 Assert-SourceSnapshot $source $hash
 $snapshot="$bundle\indexes-$hash"
 Assert-Plain $snapshot
 $manual=$false
 if(Test-Path $root){
  if(!(Test-Path "$root\copying.txt")){
   if(!(Test-Path "$data\PG_VERSION") -or (Assert-Offline $data) -ne $hash){throw '请选择一个新目录，或将完整副本放入专用目录的 data 子目录'}
   if((Test-Path "$data\pg_tblspc") -and (Get-ChildItem "$data\pg_tblspc" -Force)){throw '手工副本 pg_tblspc 必须为空，请改用新目录自动复制，避免引用其他电脑的索引'}
   $manual=$true
  }elseif((Get-Content "$root\copying.txt" -Raw).Trim() -ne $hash){throw '已有不同快照，请选择新目录'}
  Assert-Plain $root
  if(Test-Path "$data\postmaster.pid"){throw '副本正在运行'}
 }else{
  $bytes=0L
  foreach($folder in @($source,$snapshot)){
   $items=Get-ChildItem -LiteralPath $folder -Force | Where-Object Name -ne pg_tblspc
   foreach($item in $items){
    if($item.PSIsContainer){$bytes+=(Get-ChildItem -LiteralPath $item.FullName -File -Force -Recurse | Measure-Object Length -Sum).Sum}else{$bytes+=$item.Length}
   }
  }
  Write-Host ('副本约 {0:N1} GiB，剩余空间 {1:N1} GiB。目标数据库另需暂存、合并和 WAL 空间。' -f ($bytes/1GB),($disk.AvailableFreeSpace/1GB))
  if($disk.AvailableFreeSpace -lt ($bytes+5GB)){throw '副本空间不足'}
  New-Item -ItemType Directory -Path $root | Out-Null
  Set-Content "$root\copying.txt" $hash -Encoding ascii
 }
 if($manual){
  & robocopy.exe $source $data /E /XJ /L /R:0 /W:0 /COPY:DAT /NFL /NDL /XD "$source\pg_tblspc"
  if($LASTEXITCODE -ne 0){throw '手工副本与源文件有差异，未启动。请改用新目录自动复制'}
 }else{Copy-Tree $source $data -Cluster}
 if($manual -and (Test-Path $idx)){
  & robocopy.exe $snapshot $idx /E /XJ /L /R:0 /W:0 /COPY:DAT /NFL /NDL
  if($LASTEXITCODE -ne 0){throw '手工复制的索引有差异，未启动'}
 }else{Copy-Tree $snapshot $idx}
 Assert-SourceSnapshot $source $hash
 if((Assert-Offline $data) -ne $hash){throw '本地副本控制文件与外盘快照不符，请保留目录核查'}
 New-Item -ItemType Directory -Path "$data\pg_tblspc" -Force | Out-Null
 New-Item -ItemType Junction -Path "$data\pg_tblspc\$oid" -Target $idx | Out-Null
 Assert-Link $data $idx
 Set-Content $ready $hash -Encoding ascii
 Write-Host '整库副本完成。原硬盘文件全部保留。'
 if($Action -eq 'Copy'){Write-Host '接下来可断开移动硬盘，在本机运行 02。';return}
}
if(!(Test-Path $ready)){throw '找不到本地副本，请核对目录'}
$env:SNAPSHOT=(Get-Content $ready -Raw).Trim()
if($env:SNAPSHOT -notmatch '^[0-9a-f]{64}$'){throw '副本未完成'}
Assert-Link $data $idx
$ctl="$bin\pg_ctl.exe"
function Stop-LocalClone {
 $pidInfo=Get-Content "$data\postmaster.pid"
 if($pidInfo[1].Replace('/','\') -ne $data -or $pidInfo[3] -ne '5436'){throw '实例不匹配，不能停库'}
 & $ctl stop -D $data -m fast -w -t 180
 if($LASTEXITCODE){throw '副本未正常关闭，请检查日志'}
}
if($Action -eq 'Stop'){Stop-LocalClone; return}
foreach($path in @($data,$idx,"$data\pg_tblspc")){
 if((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw "本地副本目录被重定向 $path"}
}
Assert-Plain $idx
foreach($item in (Get-ChildItem -LiteralPath $data -Force)){
 if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw "副本包含外部链接 $item"}
 if($item.PSIsContainer -and $item.Name -ne 'pg_tblspc'){Assert-Plain $item.FullName}
}
if((Test-Path "$root\clone.log") -and ((Get-Item "$root\clone.log" -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw '副本日志路径被重定向'}
$null=Assert-Offline $data
$actual=& "$bin\postgres.exe" -D $data -C data_directory
if($LASTEXITCODE -or !$actual -or $actual.Replace('/','\') -ne $data){throw '配置的数据目录未指向本地副本'}
if([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains 5436){throw '5436 已占用，请检查是否已有副本运行'}
$env:LOCAL_DATA=$data
$env:DST_PORT=Ask-Value '本机目标 PostgreSQL 端口' '5432'
if($env:DST_PORT -notmatch '^[1-9][0-9]{0,4}$' -or [int]$env:DST_PORT -in @(5436,5433,5434) -or [int]$env:DST_PORT -gt 65535){throw '端口无效或属于保留实例'}
$env:DST_DB=Ask-Value '目标数据库（需已初始化项目表）' 'patent_etl'
$env:DST_USER=Ask-Value '目标数据库管理员' 'postgres'
$node="$PSScriptRoot\node.exe"
if(!(Test-Path $node)){$node=(Get-Command node.exe).Source}
Assert-LocalProgram $node
& $ctl start -D $data -l "$root\clone.log" -o '-h 127.0.0.1 -p 5436 -c archive_mode=off -c logging_collector=off' -w -t 180
if($LASTEXITCODE){Get-Content "$root\clone.log" -Tail 12; throw '启动失败，请检查 clone.log 和副本状态'}
try{
 $env:SRC_PASS=Get-PasswordText '原硬盘库 postgres 密码'
 $env:DST_PASS=Get-PasswordText '目标库密码'
 & $node "$PSScriptRoot\direct.mjs"
 if($LASTEXITCODE){throw '任务未全部完成，请查看上方提示'}
}finally{
 $env:SRC_PASS=$null
 $env:DST_PASS=$null
 Stop-LocalClone
}

