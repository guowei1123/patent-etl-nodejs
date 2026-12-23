param([ValidateSet('export','check','merge')][string]$Mode)
$ErrorActionPreference='Stop'
function Read-DefaultValue($label,$fallback){
  $answer=Read-Host "$label [$fallback]"
  if($answer.Trim()){return $answer.Trim()}
  return $fallback
}
Set-Location -LiteralPath $PSScriptRoot
$env:PGPORT=Read-DefaultValue '本机端口' '5432'
$env:PGDATABASE=Read-DefaultValue '数据库名' 'patent_import_d'
$env:PGUSER=Read-DefaultValue '数据库用户' 'postgres'
$scope='pending'
if($Mode -eq 'export'){
  $scope=Read-DefaultValue 'pending 仅待关联，history 含历史附图和待关联，all 含批次图和修复图等全部附图' 'pending'
}
$folder=Read-DefaultValue '本机迁移包目录（导出请选新目录）' (Join-Path $PSScriptRoot 'package')
$secure=Read-Host '数据库密码' -AsSecureString
try {
  $env:PGPASSWORD=[System.Net.NetworkCredential]::new('', $secure).Password
  & node.exe "$PSScriptRoot\run.mjs" $Mode $folder $scope
  if($LASTEXITCODE){throw '操作未完成，请检查上方信息'}
}finally{
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}
