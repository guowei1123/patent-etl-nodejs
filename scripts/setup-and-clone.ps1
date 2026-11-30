#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$Destination,
    [string]$Repository = 'https://github.com/guowei1123/patent-etl-nodejs.git',
    [switch]$Configure,
    [switch]$ChooseProject
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$OutputEncoding = [Console]::OutputEncoding
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$installationLock = $null
$ownsInstallationLock = $false

function Update-ProcessPath {
    $env:Path = @($env:Path, [Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User')) -join ';'
    foreach ($folder in @('nodejs', 'Git\cmd', 'Go\bin')) {
        $candidate = Join-Path $env:ProgramFiles $folder
        if (Test-Path -LiteralPath $candidate) { $env:Path += ';' + $candidate }
    }
}
function Invoke-GitWithRetry([string[]]$Arguments) {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        & git -c http.version=HTTP/1.1 @Arguments
        if ($LASTEXITCODE -eq 0) { return }
        if ($attempt -lt 3) {
            Write-Host "Git 操作失败，5 秒后重试（$attempt/3）。请确认能够访问 GitHub。"
            Start-Sleep -Seconds 5
        }
    }
    throw 'GitHub 项目下载连续失败，请检查网络连接。已有项目可通过安装入口选择原项目目录继续安装。'
}
function Install-WingetPackage([string]$Id, [switch]$Interactive) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw '未找到 winget，请安装或更新 Windows“应用安装程序”。' }
    $options = @('install', '--id', $Id, '--exact', '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements')
    if ($Interactive) { $options += '--interactive' }
    & winget @options
    if ($LASTEXITCODE -eq 3010) { throw '软件安装完成，需要重启 Windows 后重新运行安装程序。' }
    if ($LASTEXITCODE -ne 0) { throw "安装 $Id 失败，退出代码：$LASTEXITCODE。" }
    Update-ProcessPath
}
function Ensure-Command([string]$Command, [string]$Id) {
    if (-not (Get-Command $Command -ErrorAction SilentlyContinue)) {
        Write-Host "正在安装 $Command，请按系统提示完成安装……"
        Install-WingetPackage $Id
    }
    if (-not (Get-Command $Command -ErrorAction SilentlyContinue)) { throw "找不到 $Command，请重新打开窗口运行。" }
}
function New-LocalSecret {
    $bytes = New-Object byte[] 24
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $random.GetBytes($bytes) } finally { $random.Dispose() }
    return ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
}
function Read-LoginPassword {
    while ($true) {
        $first = Read-Host '请设置工作台登录密码（至少 8 位，仅限英文字母、数字、下划线、点、连字符）' -AsSecureString
        $second = Read-Host '请再次输入登录密码' -AsSecureString
        $firstPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($first)
        $secondPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($second)
        try {
            $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($firstPtr)
            $confirmation = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($secondPtr)
            if ($password -cne $confirmation) { Write-Host '两次密码不一致，请重新输入。'; continue }
            if ($password -notmatch '^[A-Za-z0-9_.-]{8,}$') { Write-Host '密码格式不符合要求，请重新输入。'; continue }
            return $password
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($firstPtr)
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($secondPtr)
            $first.Dispose()
            $second.Dispose()
        }
    }
}
function Find-Psql {
    $cmd = Get-Command psql.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $found = Get-ChildItem -Path (Join-Path $env:ProgramFiles 'PostgreSQL\*\bin\psql.exe') -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
    if ($found) { return $found.FullName }
    return $null
}
function Set-EnvValue([string]$Content, [string]$Key, [string]$Value) {
    $pattern = '(?m)^' + [regex]::Escape($Key) + '=.*\r?$'
    if ($Content -notmatch $pattern) { return $Content.TrimEnd() + "`r`n" + $Key + '=' + $Value + "`r`n" }
    return [regex]::Replace($Content, $pattern, [System.Text.RegularExpressions.MatchEvaluator]{ param($m) $Key + '=' + $Value })
}
function Get-EnvValue([string]$Content, [string]$Key) {
    $entries = [regex]::Matches($Content, '(?m)^' + [regex]::Escape($Key) + '=([^\r\n]*)')
    if ($entries.Count -eq 0) { throw "配置缺少 $Key。" }
    $value = $entries[$entries.Count - 1].Groups[1].Value.Trim()
    if ($value.StartsWith('"') -and $value.EndsWith('"')) {
        return $value.Substring(1, $value.Length - 2).Replace('\$', '$')
    }
    if ($value.StartsWith("'") -and $value.EndsWith("'")) { return $value.Substring(1, $value.Length - 2) }
    return ($value -split '#', 2)[0].TrimEnd()
}
function Install-LocalMinio([string]$Executable) {
    if (Test-Path -LiteralPath $Executable) {
        & $Executable --version | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "已有 MinIO 程序无法运行，请检查 $Executable。" }
        return
    }
    $url = 'https://dl.min.io/server/minio/release/windows-amd64/minio.exe'
    $downloadPath = $Executable + '.download'
    try {
        Write-Host '正在尝试下载并校验 MinIO……'
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $downloadPath -TimeoutSec 120
        $response = Invoke-WebRequest -UseBasicParsing -Uri ($url + '.sha256sum') -TimeoutSec 30
        $checksum = [regex]::Match([string]$response.Content, '(?i)\b[a-f0-9]{64}\b').Value
        if (-not $checksum -or (Get-FileHash -Algorithm SHA256 -LiteralPath $downloadPath).Hash -ne $checksum) { throw 'MinIO 下载校验失败。' }
        Move-Item -LiteralPath $downloadPath -Destination $Executable
        return
    } catch {
        Write-Host '预编译下载不可用，改为安装 Go 并从 MinIO 官方源码构建，首次执行需要较长时间。'
    }
    Ensure-Command 'go' 'GoLang.Go'
    $goVersion = (& go env GOVERSION) -replace '^go', ''
    if ($LASTEXITCODE -ne 0) { throw 'Go 无法运行，请检查安装。' }
    if ([version]$goVersion -lt [version]'1.24.0') {
        Install-WingetPackage 'GoLang.Go'
    }
    $previousBin = $env:GOBIN
    $previousProxy = $env:GOPROXY
    try {
        $env:GOBIN = Split-Path -Parent $Executable
        $configuredProxy = & go env GOPROXY
        if ($LASTEXITCODE -ne 0) { throw '无法读取 Go 模块代理配置。' }
        if (-not $configuredProxy -or $configuredProxy -eq 'https://proxy.golang.org,direct') {
            $env:GOPROXY = 'https://goproxy.cn|https://proxy.golang.org|direct'
        } else {
            $env:GOPROXY = $configuredProxy + '|https://goproxy.cn|direct'
        }
        Write-Host '正在下载并构建 MinIO，模块下载包含国内镜像和备用来源……'
        & go install 'github.com/minio/minio@RELEASE.2025-09-07T16-13-09Z'
        if ($LASTEXITCODE -ne 0) { throw 'MinIO 源码构建失败，请查看上方 Go 错误。若提示连接超时，请检查 Go 模块代理和 GitHub 的网络访问后重试。' }
    } finally {
        $env:GOBIN = $previousBin
        $env:GOPROXY = $previousProxy
    }
    if (-not (Test-Path -LiteralPath $Executable)) { throw '构建后找不到 minio.exe。' }
}
function Save-InstallState {
    $json = $script:installState | ConvertTo-Json
    $temporary = $script:installStatePath + '.tmp'
    [IO.File]::WriteAllText($temporary, $json, (New-Object Text.UTF8Encoding $false))
    Move-Item -LiteralPath $temporary -Destination $script:installStatePath -Force
}
function Save-InstallerConfig([string]$Content, [string]$Stage) {
    $temporary = $script:envFile + '.tmp'
    [IO.File]::WriteAllText($temporary, $Content, (New-Object Text.UTF8Encoding $false))
    Move-Item -LiteralPath $temporary -Destination $script:envFile -Force
    if ($Stage) {
        $script:installState[$Stage] = $true
        Save-InstallState
    }
}
function Get-DependencyFingerprint([string]$Directory, [string]$NodeVersion) {
    $fingerprint = $NodeVersion + '|pnpm@10.32.1'
    foreach ($name in @('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml')) {
        $fingerprint += '|' + (Get-FileHash -LiteralPath (Join-Path $Directory $name)).Hash
    }
    return $fingerprint
}
function Install-ProjectDependencies {
    Write-Host '正在按 package.json 安装依赖，锁文件不一致时自动同步……'
    $previousColor = $env:FORCE_COLOR
    try {
        $env:FORCE_COLOR = '0'
        & corepack pnpm install --no-frozen-lockfile --reporter=append-only
        $exitCode = $LASTEXITCODE
    } finally { $env:FORCE_COLOR = $previousColor }
    if ($exitCode -ne 0) {
        throw "依赖安装失败（退出代码 $exitCode）。请查看上方 pnpm 错误，修复后重新运行安装程序。"
    }
}
function ConvertTo-EnvLiteral([string]$Value) {
    if ($Value -match '[\r\n"\\]') { throw '输入包含换行、双引号或反斜杠，请改用其他值或稍后手动配置。' }
    return '"' + $Value.Replace('$', '\$') + '"'
}
function Read-SecretValue([string]$Prompt) {
    while ($true) {
        $secret = Read-Host $Prompt -AsSecureString
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
        try { $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer); $secret.Dispose() }
        if ([string]::IsNullOrWhiteSpace($value)) { Write-Host '此项不能为空，请重新输入。'; continue }
        if ($value -match '[\r\n"\\]') { Write-Host '不支持换行、双引号或反斜杠，请重新输入。'; continue }
        return $value
    }
}
function Read-RequiredValue([string]$Prompt) {
    while ($true) {
        $value = (Read-Host $Prompt).Trim()
        if ([string]::IsNullOrWhiteSpace($value)) { Write-Host '此项不能为空，请重新输入。'; continue }
        if ($value -match '[\r\n"\\]') { Write-Host '不支持换行、双引号或反斜杠，请重新输入。'; continue }
        return $value
    }
}
function Configure-UserOptions([string]$Content, [bool]$RequireFtp = $false) {
    Write-Host 'FTP 账号获取：访问 https://ipdps.cnipa.gov.cn/#/Login 注册并登录知识产权数据资源公共服务系统。'
    Write-Host '在下载中心查看 FTP 地址及使用说明；FTP 用户名和密码以该系统提供的信息为准。'
    Write-Host '如使用单位提供的数据源，请联系管理员获取对应 FTP 账号。'
    if ($RequireFtp -or ($Configure -and (Read-Host '是否修改 FTP 配置？输入 Y 修改，其他内容保留') -match '^[Yy]$')) {
        $hostValue = Read-Host 'FTP 地址（留空沿用配置模板）'
        if ($hostValue.Trim()) { $Content = Set-EnvValue $Content 'CNIPA_FTP_HOST' (ConvertTo-EnvLiteral $hostValue.Trim()) }
        while ($true) {
            $portValue = (Read-Host 'FTP 端口（留空使用 21）').Trim()
            if (-not $portValue) { $portValue = '21' }
            $number = 0
            if ([int]::TryParse($portValue, [ref]$number) -and $number -ge 1 -and $number -le 65535) { break }
            Write-Host '端口须为 1 到 65535 的整数。'
        }
        $Content = Set-EnvValue $Content 'CNIPA_FTP_PORT' $portValue
        $Content = Set-EnvValue $Content 'CNIPA_FTP_USER' (ConvertTo-EnvLiteral (Read-RequiredValue 'FTP 用户名'))
        $Content = Set-EnvValue $Content 'CNIPA_FTP_PASSWORD' (ConvertTo-EnvLiteral (Read-SecretValue 'FTP 密码（输入时不显示）'))
        Write-Host '数据根目录按发明授权、实用新型、发明申请顺序填写，以英文逗号分隔；留空保留模板中的目录。'
        $paths = Read-Host 'FTP 数据根目录'
        if ($paths.Trim()) { $Content = Set-EnvValue $Content 'CNIPA_FTP_DATA_PATHS' (ConvertTo-EnvLiteral $paths.Trim()) }
        Save-InstallerConfig $Content 'FtpConfigured'
    }
    Write-Host '默认白名单会过滤数据：满足 IPC 或实体白名单之一的专利才会导入。'
    if (($Configure -or -not $script:installState.FilterConfigured) -and (Read-Host '是否自定义白名单？输入 Y 配置，其他内容保留当前设置') -match '^[Yy]$') {
        Write-Host '请输入英文逗号分隔的内容；可将其中一项留空，但两项不能同时为空。'
        do {
            $ipc = (Read-Host 'IPC 分类号白名单').Trim()
            $entities = (Read-Host '申请人、发明人或专利权人关键词白名单').Trim()
            if (-not $ipc -and -not $entities) { Write-Host '两项都为空将无法匹配专利，请至少填写一项。' }
        } while (-not $ipc -and -not $entities)
        $Content = Set-EnvValue $Content 'PATENT_FILTER_IPC_WHITELIST' (ConvertTo-EnvLiteral $ipc)
        $Content = Set-EnvValue $Content 'PATENT_FILTER_ENTITY_WHITELIST' (ConvertTo-EnvLiteral $entities)
    }
    Save-InstallerConfig $Content 'FilterConfigured'
    Write-Host 'AI 检索式生成功能可选；不配置不会阻止专利下载和导入。'
    if (($Configure -or -not $script:installState.AiConfigured) -and (Read-Host '是否现在配置 AI 服务？输入 Y 配置，其他内容跳过') -match '^[Yy]$') {
        $apiBase = Read-RequiredValue '兼容 OpenAI 的 API 地址（例如 https://api.example.com/v1）'
        $model = Read-RequiredValue '聊天模型名称'
        $apiKey = Read-SecretValue 'API 密钥（输入时不显示）'
        $Content = Set-EnvValue $Content 'OPENAI_BASE_URL' (ConvertTo-EnvLiteral $apiBase)
        $Content = Set-EnvValue $Content 'OPENAI_CHAT_MODEL' (ConvertTo-EnvLiteral $model)
        $Content = Set-EnvValue $Content 'OPENAI_API_KEY' (ConvertTo-EnvLiteral $apiKey)
    }
    Save-InstallerConfig $Content 'AiConfigured'
    return $Content
}

try {
    if (-not [Environment]::Is64BitOperatingSystem -or [IntPtr]::Size -ne 8) {
        throw '请使用 64 位 Windows 和 64 位 PowerShell 运行此安装程序。'
    }
    $installerDirectory = Split-Path -Parent $MyInvocation.MyCommand.Path
    foreach ($name in @('start-project.ps1', '一键启动项目.bat')) {
        if (-not (Test-Path -LiteralPath (Join-Path $installerDirectory $name))) { throw "缺少 $name，请完整解压包含安装和启动文件的新安装包。" }
    }
    if ([string]::IsNullOrWhiteSpace($Destination)) {
        $installerPath = $PSCommandPath
        if ([string]::IsNullOrWhiteSpace($installerPath)) {
            $installerPath = $MyInvocation.MyCommand.Path
        }
        if ([string]::IsNullOrWhiteSpace($installerPath)) {
            throw '无法确定安装文件位置，请双击一键安装项目.bat，或通过 -Destination 指定安装目录。'
        }
        $Destination = Join-Path (Split-Path -Parent $installerPath) 'patent-etl-nodejs'
    }
    $target = [IO.Path]::GetFullPath($Destination)
    $projectLocationFile = Join-Path $installerDirectory 'project-location.txt'
    if ($ChooseProject) {
        if (Test-Path -LiteralPath $projectLocationFile) {
            $savedProject = (Get-Content -LiteralPath $projectLocationFile -Raw -Encoding UTF8).Trim()
            if ($savedProject -and (Test-Path -LiteralPath (Join-Path $savedProject 'package.json'))) {
                $target = [IO.Path]::GetFullPath($savedProject)
            }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $target 'package.json'))) {
            Write-Host '如果此前已安装过，请选择原来的 patent-etl-nodejs 项目目录，以继续使用已保存的配置和安装进度。'
            $existingProject = (Read-Host '输入已有项目目录的完整路径，直接回车则下载新项目').Trim().Trim('"')
            if ($existingProject) {
                if (-not (Test-Path -LiteralPath (Join-Path $existingProject 'package.json'))) { throw '选择的目录中找不到 package.json，请填写项目文件夹的完整路径。' }
                $target = [IO.Path]::GetFullPath($existingProject)
            }
        }
    }
    Write-Host "本次使用的项目目录：$target"
    $hashProvider = [Security.Cryptography.SHA256]::Create()
    try { $lockHash = [BitConverter]::ToString($hashProvider.ComputeHash([Text.Encoding]::UTF8.GetBytes($target.ToLowerInvariant()))).Replace('-', '') }
    finally { $hashProvider.Dispose() }
    $installationLock = New-Object Threading.Mutex($false, ('Local\PatentEtlInstall-' + $lockHash))
    try { $ownsInstallationLock = $installationLock.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $ownsInstallationLock = $true }
    if (-not $ownsInstallationLock) { throw '该目录的安装程序已经在运行，请返回原安装窗口。' }
    Ensure-Command 'node' 'OpenJS.NodeJS.LTS'
    Ensure-Command 'git' 'Git.Git'
    $nodeVersion = & node -p 'process.versions.node'
    if ($LASTEXITCODE -ne 0) { throw 'Node.js 无法运行，请检查安装。' }
    if ([version]$nodeVersion -lt [version]'22.0.0') {
        Write-Host '正在升级 Node.js，以支持项目使用的 Node.js 22 功能……'
        Install-WingetPackage 'OpenJS.NodeJS.LTS'
        $nodeVersion = & node -p 'process.versions.node'
        if ($LASTEXITCODE -ne 0 -or [version]$nodeVersion -lt [version]'22.0.0') { throw '请完成 Node.js 升级并重新运行安装程序。' }
    }
    $hasFiles = (Test-Path -LiteralPath $target) -and @(Get-ChildItem -LiteralPath $target -Force).Count -gt 0
    if ($hasFiles) {
        if (-not (Test-Path -LiteralPath (Join-Path $target '.git'))) { throw "目标目录中已有其他文件：$target。请指定其他安装目录。" }
        $remote = & git -C $target remote get-url origin
        if ($LASTEXITCODE -ne 0 -or $remote -ne $Repository) { throw "目标目录已存在且不是预期仓库：$target。请检查目录后重试。" }
        if (-not (Test-Path -LiteralPath (Join-Path $target 'package.json'))) {
            $workingFiles = @(Get-ChildItem -LiteralPath $target -Force | Where-Object { $_.Name -ne '.git' })
            if ($workingFiles.Count -gt 0) { throw "仓库未完整检出且目录中已有文件，请检查 $target 中的 Git 状态后重试。" }
            Write-Host '继续获取并检出上次未完成的仓库……'
            Invoke-GitWithRetry -Arguments @('-C', $target, 'fetch', '--depth=1', 'origin', 'HEAD')
            & git -C $target checkout --detach FETCH_HEAD
            if ($LASTEXITCODE -ne 0) { throw '检出仓库失败，请检查 Git 状态。' }
        }
        Write-Host '已找到项目，继续安装。'
    } else {
        Invoke-GitWithRetry -Arguments @('clone', '--depth=1', '--single-branch', '--', $Repository, $target)
    }
    [IO.File]::WriteAllText($projectLocationFile, $target, (New-Object Text.UTF8Encoding $false))
    Set-Location -LiteralPath $target
    $legacyDirectory = Join-Path $target 'data\local-services'
    $stateDirectory = Join-Path $target '.local-services'
    if ((Test-Path -LiteralPath (Join-Path $legacyDirectory 'minio-data')) -or
        (Test-Path -LiteralPath (Join-Path $legacyDirectory 'install-state.json'))) {
        $stateDirectory = $legacyDirectory
    }
    New-Item -ItemType Directory -Path $stateDirectory -Force | Out-Null
    $script:installStatePath = Join-Path $stateDirectory 'install-state.json'
    $script:installState = @{}
    if (Test-Path -LiteralPath $script:installStatePath) {
        try {
            $savedState = Get-Content -LiteralPath $script:installStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($property in $savedState.PSObject.Properties) { $script:installState[$property.Name] = $property.Value }
        } catch { Write-Host '安装进度记录无法读取，将重新检查已有文件和服务。' }
    }
    foreach ($name in @('start-project.ps1', '一键启动项目.bat')) {
        $source = Join-Path $installerDirectory $name
        $destinationFile = Join-Path $target ('scripts\' + $name)
        if ([IO.Path]::GetFullPath($source) -ne [IO.Path]::GetFullPath($destinationFile) -and
            (-not (Test-Path -LiteralPath $destinationFile) -or (Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $destinationFile).Hash)) {
            Copy-Item -LiteralPath $source -Destination $destinationFile -Force
        }
    }
    if (-not (Get-Command corepack -ErrorAction SilentlyContinue)) {
        & npm install --global corepack
        if ($LASTEXITCODE -ne 0) { throw 'Corepack 安装失败，请检查网络和权限。' }
        Update-ProcessPath
    }
    $dependencyFingerprint = Get-DependencyFingerprint $target $nodeVersion
    if ($script:installState.Dependencies -ne $dependencyFingerprint -or -not (Test-Path -LiteralPath 'node_modules\next\package.json') -or -not (Test-Path -LiteralPath 'node_modules\.modules.yaml')) {
        & corepack prepare pnpm@10.32.1 --activate
        if ($LASTEXITCODE -ne 0) { throw '准备 pnpm 失败。' }
        Install-ProjectDependencies
        $script:installState.Dependencies = Get-DependencyFingerprint $target $nodeVersion
        Save-InstallState
    } else { Write-Host '项目依赖已安装且配置未变化，跳过依赖安装。' }

    $psql = Find-Psql
    if (-not $psql) {
        Write-Host '正在安装 PostgreSQL。请在安装向导中保留默认端口 5432，设置并记住 postgres 密码。'
        Install-WingetPackage 'PostgreSQL.PostgreSQL.16' -Interactive
        $psql = Find-Psql
        if (-not $psql) { throw '未找到 PostgreSQL 客户端，请检查安装并重试。' }
    }
    $databaseServices = @(Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue)
    if ($databaseServices.Count -eq 1 -and $databaseServices[0].Status -ne 'Running') {
        Start-Service -Name $databaseServices[0].Name
        $databaseServices[0].WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
    }
    $script:envFile = Join-Path $target '.env'
    if (-not (Test-Path -LiteralPath $envFile)) {
        $credential = Get-Credential -UserName 'postgres' -Message '输入本机 PostgreSQL 的 postgres 账号及安装时设置的密码'
        if (-not $credential) { throw '需要 PostgreSQL 登录信息。' }
        $password = $credential.GetNetworkCredential().Password
        if ($password -notmatch '^[A-Za-z0-9_.-]+$' -or $credential.UserName -notmatch '^[A-Za-z0-9_]+$') { throw '请使用仅包含英文字母、数字、下划线、点或连字符的数据库密码。' }
        $env:PGPASSWORD = $password
        $env:PGCONNECT_TIMEOUT = '5'
        try {
            $exists = & $psql -w -h 127.0.0.1 -p 5432 -U $credential.UserName -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='patent_etl'"
            if ($LASTEXITCODE -ne 0) { throw '无法连接 PostgreSQL，请确认数据库服务、用户名和密码。' }
            if (($exists | Out-String).Trim() -eq '1') {
                if ((Read-Host '本机已有 patent_etl 数据库。输入 Y 使用该数据库继续，其他内容退出') -notmatch '^[Yy]$') { exit 0 }
            }
        } finally {
            Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
            Remove-Item Env:PGCONNECT_TIMEOUT -ErrorAction SilentlyContinue
        }
        Write-Host '请为工作台设置登录密码，登录账号默认为 admin。输入时密码不会显示。'
        $loginPassword = Read-LoginPassword
        $config = [IO.File]::ReadAllText((Join-Path $target '.env.example'))
        $settings = @{
            CNIPA_PG_HOST = '127.0.0.1'; CNIPA_PG_PORT = '5432'; CNIPA_PG_DB = 'patent_etl'
            CNIPA_PG_USER = $credential.UserName; CNIPA_PG_PASSWORD = $password
            OBJECT_STORAGE_TYPE = 'minio'; MINIO_ENDPOINT = 'http://127.0.0.1:9000'
            MINIO_BUCKET_NAME = 'patent-images'; MINIO_REGION = 'us-east-1'
            MINIO_ACCESS_KEY = 'patent' + (New-LocalSecret).Substring(0, 10); MINIO_SECRET_KEY = New-LocalSecret
            AUTH_USERNAME = 'admin'; AUTH_PASSWORD = $loginPassword; SESSION_SECRET_KEY = New-LocalSecret
            CLASSIFICATION_STORE = 'postgres'; REDIS_URL = ''
            CNIPA_FTP_USER = ''; CNIPA_FTP_PASSWORD = ''; OPENAI_API_KEY = ''
        }
        foreach ($key in $settings.Keys) { $config = Set-EnvValue $config $key $settings[$key] }
        Save-InstallerConfig $config ''
        $config = Configure-UserOptions $config $true
    } else {
        $config = [IO.File]::ReadAllText($envFile)
        $needsFtp = -not (Get-EnvValue $config 'CNIPA_FTP_USER') -or -not (Get-EnvValue $config 'CNIPA_FTP_PASSWORD')
        if ($Configure -or $needsFtp -or -not $script:installState.FilterConfigured -or -not $script:installState.AiConfigured) {
            $config = Configure-UserOptions $config $needsFtp
        }
    }
    if ((Get-EnvValue $config 'CLASSIFICATION_STORE') -eq 'redis') {
        Write-Host '现有配置使用 Redis 分类字典。切换到 PostgreSQL 后，分类数据需要单独导入。'
        if ((Read-Host '输入 Y 将现有配置切换到 PostgreSQL，其他内容退出') -notmatch '^[Yy]$') { exit 0 }
        $config = Set-EnvValue $config 'CLASSIFICATION_STORE' 'postgres'
        [IO.File]::WriteAllText($envFile, $config, (New-Object Text.UTF8Encoding $false))
    }
    $pgHost = Get-EnvValue $config 'CNIPA_PG_HOST'
    $pgPort = Get-EnvValue $config 'CNIPA_PG_PORT'
    $pgUser = Get-EnvValue $config 'CNIPA_PG_USER'
    $pgDb = Get-EnvValue $config 'CNIPA_PG_DB'
    if ($pgHost -notin @('127.0.0.1', 'localhost') -or $pgPort -ne '5432' -or $pgDb -ne 'patent_etl') { throw '此安装流程使用本机 5432 端口和 patent_etl 数据库，请检查已有 .env 是否适用。' }
    if ((Get-EnvValue $config 'OBJECT_STORAGE_TYPE') -ne 'minio' -or (Get-EnvValue $config 'MINIO_ENDPOINT') -notmatch '^http://(localhost|127\.0\.0\.1):9000/?$' -or (Get-EnvValue $config 'MINIO_BUCKET_NAME') -ne 'patent-images') { throw '此安装流程使用本机 9000 端口的 MinIO 和 patent-images 桶，请检查已有 .env 是否适用。' }
    $env:PGPASSWORD = Get-EnvValue $config 'CNIPA_PG_PASSWORD'
    $env:PGCONNECT_TIMEOUT = '5'
    try {
        $exists = & $psql -w -h $pgHost -p $pgPort -U $pgUser -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='patent_etl'"
        if ($LASTEXITCODE -ne 0) { throw '无法连接 PostgreSQL，请检查 .env 和数据库服务。' }
        if (($exists | Out-String).Trim() -ne '1') {
            & $psql -w -h $pgHost -p $pgPort -U $pgUser -d postgres -c 'CREATE DATABASE patent_etl'
            if ($LASTEXITCODE -ne 0) { throw '创建数据库失败，请检查 PostgreSQL 权限。' }
        }
    } finally {
        Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
        Remove-Item Env:PGCONNECT_TIMEOUT -ErrorAction SilentlyContinue
    }
    $minioUser = Get-EnvValue $config 'MINIO_ACCESS_KEY'
    $minioPassword = Get-EnvValue $config 'MINIO_SECRET_KEY'
    $binDir = $stateDirectory
    $minioData = Join-Path $binDir 'minio-data'
    New-Item -ItemType Directory -Path $minioData -Force | Out-Null
    $minioExe = Join-Path $binDir 'minio.exe'
    Install-LocalMinio $minioExe
    $listener = Get-NetTCPConnection -LocalPort 9000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($listener) {
        $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
        if ($owner.ExecutablePath -ne $minioExe) { throw '9000 端口已被其他程序占用，请检查后重试。' }
    } else {
        $env:MINIO_ROOT_USER = $minioUser
        $env:MINIO_ROOT_PASSWORD = $minioPassword
        try { Start-Process -FilePath $minioExe -ArgumentList @('server', ('"' + $minioData + '"'), '--address', '127.0.0.1:9000', '--console-address', '127.0.0.1:9001') -WindowStyle Hidden } finally {
            Remove-Item Env:MINIO_ROOT_USER -ErrorAction SilentlyContinue
            Remove-Item Env:MINIO_ROOT_PASSWORD -ErrorAction SilentlyContinue
        }
    }
    $env:LOCAL_MINIO_USER = $minioUser
    $env:LOCAL_MINIO_PASSWORD = $minioPassword
    try {
        $js = 'const Minio=require("minio"); const c=new Minio.Client({endPoint:"127.0.0.1",port:9000,useSSL:false,accessKey:process.env.LOCAL_MINIO_USER,secretKey:process.env.LOCAL_MINIO_PASSWORD}); (async()=>{for(let i=0;i<30;i++){try{if(!await c.bucketExists("patent-images"))await c.makeBucket("patent-images","us-east-1");return}catch(e){if(i===29)throw e;await new Promise(r=>setTimeout(r,2000))}}})().catch(e=>{console.error(e.message);process.exit(1)})'
        $encodedJs = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($js))
        & node -e "eval(Buffer.from('$encodedJs','base64').toString())"
        if ($LASTEXITCODE -ne 0) { throw 'MinIO 启动或存储桶初始化失败，请检查端口和配置。' }
    } finally {
        Remove-Item Env:LOCAL_MINIO_USER -ErrorAction SilentlyContinue
        Remove-Item Env:LOCAL_MINIO_PASSWORD -ErrorAction SilentlyContinue
    }
    if ((Read-Host '是否打开 .env 检查或补充配置？输入 Y 打开，其他内容跳过') -match '^[Yy]$') {
        Start-Process -FilePath 'notepad.exe' -ArgumentList ('"' + $envFile + '"') -Wait
    }
    if ((Read-Host '输入 Y 启动工作台') -notmatch '^[Yy]$') { Write-Host "安装已完成：$target"; exit 0 }
    Write-Host '正在启动工作台，请访问 http://localhost:3000。'
    & (Join-Path $target 'scripts\start-project.ps1') -ProjectPath $target
    if ($LASTEXITCODE -ne 0) { throw '启动失败，请检查上方日志和配置。' }
} catch {
    Write-Host "错误：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
} finally {
    if ($ownsInstallationLock) { $installationLock.ReleaseMutex() }
    if ($installationLock) { $installationLock.Dispose() }
}
