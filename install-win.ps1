#!/usr/bin/env pwsh
# Antigravity Workbench — Windows x64 零编译一键本地安装/更新脚本
# 用法: powershell -ExecutionPolicy Bypass -File .\install-win.ps1 [-SyncUser] [-NoRelaunch] [-NoOpen] [-NoDesktopShortcut]
[CmdletBinding()]
param(
    [switch]$SyncUser,
    [switch]$NoRelaunch,
    [switch]$NoOpen,
    [switch]$NoDesktopShortcut,
    [switch]$Help,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs
)

$ErrorActionPreference = 'Stop'
try {
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

# 兼容 Unix 风格 CLI 参数（例如通过 bat 传入 --sync-user）
foreach ($a in @($ExtraArgs)) {
    switch ($a) {
        '--sync-user' { $SyncUser = $true }
        '--no-relaunch' { $NoRelaunch = $true }
        '--no-open' { $NoOpen = $true }
        '--no-desktop-shortcut' { $NoDesktopShortcut = $true }
        '-h' { $Help = $true }
        '--help' { $Help = $true }
        default {
            if ($a) {
                Write-Host "[ERROR] 未知参数: $a" -ForegroundColor Red
                exit 1
            }
        }
    }
}

if ($Help) {
    Write-Host @'
Antigravity Workbench Windows x64 一键安装脚本（无需 Visual Studio / Git）

用法:
  双击「一键安装.bat」，或在 PowerShell 执行:
  powershell -ExecutionPolicy Bypass -File .\install-win.ps1 [选项]

选项:
  -SyncUser / --sync-user                   用安装包内的 user/ 配置覆盖本机已有的运行配置
  -NoRelaunch / --no-relaunch               缺失时仍安装，但不启动或重启 Antigravity
  -NoOpen / --no-open                       安装完成后不自动打开「Antigravity 控制台.exe」
  -NoDesktopShortcut / --no-desktop-shortcut 不在桌面创建控制台快捷方式（仍创建开始菜单快捷方式）
'@
    exit 0
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$HomeDir = $env:USERPROFILE
if (-not $HomeDir) {
    $HomeDir = [Environment]::GetFolderPath('UserProfile')
}
$LocalAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HomeDir 'AppData\Local' }
$AppData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $HomeDir 'AppData\Roaming' }

$WorkspaceDir = Join-Path $HomeDir '.gemini\antigravity\workbench-source'
$RuntimeDir = Join-Path $HomeDir '.gemini\antigravity\workbench-theme'
$AppDisplayName = 'Antigravity 控制台'
$AppExeName = "$AppDisplayName.exe"
$SrcAppExe = Join-Path $ScriptDir $AppExeName
$DestAppDir = Join-Path $LocalAppData "Programs\$AppDisplayName"
$DestAppExe = Join-Path $DestAppDir $AppExeName

if (-not (Test-Path -LiteralPath (Join-Path $ScriptDir 'install.mjs')) -or -not (Test-Path -LiteralPath (Join-Path $ScriptDir 'core\daemon.mjs'))) {
    Write-Host '[ERROR] 当前目录缺少 install.mjs 或 core\daemon.mjs，请在解压后的安装包目录中运行本脚本。' -ForegroundColor Red
    exit 1
}

function Test-SupportedNode {
    param([string]$BinPath)
    if (-not $BinPath -or -not (Test-Path -LiteralPath $BinPath -PathType Leaf)) {
        return $false
    }
    try {
        $ver = & $BinPath -p 'process.versions.node' 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $ver) { return $false }
        $version = $ver.Trim()
        return $version -match '^[0-9]+\.[0-9]+\.[0-9]+$' -and [version]$version -ge [version]'22.13.0'
    } catch {
        return $false
    }
}

$NodeRoot = Join-Path $HomeDir '.gemini\antigravity\runtime'
$ManagedNode = Join-Path $NodeRoot 'node\node.exe'

# 此函数同时嵌入 Windows 控制台，必须独立于安装脚本上下文。
function Expand-NodeArchive {
    param([string]$Archive, [string]$Destination, [string]$Top)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $root = [IO.Path]::GetFullPath($Destination) + '\'
    $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
    try {
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName.Replace('\', '/')
            if (-not $name.StartsWith("$Top/", [StringComparison]::Ordinal) -or
                $name -match '(^|/)\.\.(/|$)|:|//') { throw "非法 ZIP 路径 $name" }
            $relative = $name.Substring($Top.Length + 1)
            if (!$relative) { continue }
            $path = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $relative))
            if (!$path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { throw "ZIP 路径越界 $name" }
            if ($name.EndsWith('/')) { continue }
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $path)
        }
    } finally { $zip.Dispose() }
}

function Save-NodeFile {
    param([string]$Resource, [string]$Destination, [long]$Limit)
    $request = [Net.HttpWebRequest]::Create("https://nodejs.org/dist/$Resource")
    $request.AllowAutoRedirect = $false
    $request.Timeout = 30000
    $request.ReadWriteTimeout = 30000
    $response = $request.GetResponse()
    try {
        if ([int]$response.StatusCode -ne 200) { throw "Node.js HTTP 状态异常，禁止重定向" }
        $length = $response.ContentLength
        if ($length -gt $Limit) { throw 'Node.js 下载超过大小限制' }
        $stream = $response.GetResponseStream()
        $output = [IO.File]::Create($Destination)
        try {
            $buffer = New-Object byte[] 65536
            $timer = [Diagnostics.Stopwatch]::StartNew()
            $last = -1
            $size = 0
            while (($count = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                $size += $count
                if ($size -gt $Limit) { throw 'Node.js 下载超过大小限制' }
                $output.Write($buffer, 0, $count)
                $seconds = $timer.Elapsed.TotalSeconds
                if ($seconds -gt 300) { throw 'Node.js 下载超时' }
                if ($seconds - $last -ge 0.5 -or $size -eq $length) {
                    $percent = if ($length -gt 0) { '{0:P1}' -f ($size / $length) } else { '下载中' }
                    Write-Host ('Node.js {0} {1:F2} MB · {2:F2} MB/s' -f $percent, ($size / 1MB), ($size / 1MB / [Math]::Max(0.001, $seconds)))
                    $last = $seconds
                }
            }
            if (!$size -or ($length -ge 0 -and $size -ne $length)) { throw 'Node.js 下载长度不符' }
        } finally { $output.Dispose() }
    } finally { $response.Close() }
}

function Install-PrivateNode {
    $cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    $arch = switch ($cpu) {
        'ARM64' { 'arm64' }
        'AMD64' { 'x64' }
        default { throw "不支持的 Windows 芯片架构 $cpu" }
    }
    $id = [Guid]::NewGuid().ToString()
    $stage = Join-Path $NodeRoot ".staging-$id"
    $backup = Join-Path $NodeRoot ".bak-$id"
    $target = Join-Path $NodeRoot 'node'
    $candidate = Join-Path $stage 'node'
    $archive = Join-Path $stage 'node.zip'
    $sums = Join-Path $stage 'sums'
    [void][IO.Directory]::CreateDirectory($stage)
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Save-NodeFile 'latest-v22.x/SHASUMS256.txt' $sums 1MB
        $pattern = '^([a-fA-F0-9]{64})\s+(node-v(22\.[0-9]+\.[0-9]+)-win-' + $arch + '\.zip)\r?$'
        $match = [regex]::Match([IO.File]::ReadAllText($sums), "(?m)$pattern")
        if (!$match.Success -or [version]$match.Groups[3].Value -lt [version]'22.13.0') {
            throw '未找到符合要求的官方 Node.js 22.x (>= 22.13.0)'
        }
        $filename = $match.Groups[2].Value
        Save-NodeFile "v$($match.Groups[3].Value)/$filename" $archive 128MB
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $match.Groups[1].Value) {
            throw 'Node.js SHA-256 校验失败'
        }
        Expand-NodeArchive $archive $candidate ([IO.Path]::GetFileNameWithoutExtension($filename))
        if (!(Test-SupportedNode (Join-Path $candidate 'node.exe'))) { throw '解压后的 Node.js 版本不合格' }
        $existing = [IO.Directory]::Exists($target)
        if ($existing) { [IO.Directory]::Move($target, $backup) }
        try { [IO.Directory]::Move($candidate, $target) }
        catch {
            if ($existing) { [IO.Directory]::Move($backup, $target) }
            throw
        }
        if ($existing) { Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue }
    } finally { Remove-Item -LiteralPath $stage -Recurse -Force }
}

function Resolve-NodeExecutable {
    if (Test-SupportedNode $ManagedNode) { return $ManagedNode }
    $candidates = New-Object System.Collections.Generic.List[string]

    try {
        $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) { [void]$candidates.Add($cmd.Source) }
    } catch {}

    foreach ($p in @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path $LocalAppData 'Programs\nodejs\node.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
        $(if ($env:NVM_SYMLINK) { Join-Path $env:NVM_SYMLINK 'node.exe' }),
        (Join-Path $HomeDir '.volta\bin\node.exe'),
        (Join-Path $HomeDir 'scoop\apps\nodejs-lts\current\node.exe'),
        (Join-Path $HomeDir 'scoop\apps\nodejs\current\node.exe')
    )) {
        if ($p) { [void]$candidates.Add($p) }
    }

    foreach ($rootSpec in @(
        @{ Dir = $env:NVM_HOME; Rel = 'node.exe' },
        @{ Dir = (Join-Path $AppData 'nvm'); Rel = 'node.exe' },
        @{ Dir = (Join-Path $AppData 'fnm\node-versions'); Rel = 'installation\node.exe' },
        @{ Dir = (Join-Path $HomeDir '.fnm\node-versions'); Rel = 'installation\node.exe' },
        @{ Dir = (Join-Path $LocalAppData 'mise\installs\node'); Rel = 'node.exe' }
    )) {
        if ($rootSpec.Dir -and (Test-Path -LiteralPath $rootSpec.Dir -PathType Container)) {
            $subDirs = Get-ChildItem -LiteralPath $rootSpec.Dir -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
            foreach ($d in $subDirs) {
                [void]$candidates.Add((Join-Path $d.FullName $rootSpec.Rel))
            }
        }
    }

    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($cand in $candidates) {
        if (-not $cand -or -not $seen.Add($cand)) { continue }
        if (Test-SupportedNode -BinPath $cand) {
            return $cand
        }
    }
    return $null
}

$NodeBin = Resolve-NodeExecutable
if (-not $NodeBin) {
    Write-Host '[1/5] 正在补全私有 Node.js 22.x…'
    try { Install-PrivateNode }
    catch { throw "补全运行环境失败，请检查网络及写入权限。$($_.Exception.Message)" }
    $NodeBin = $ManagedNode
}
$NodeVer = (& $NodeBin -p 'process.versions.node').Trim()
Write-Host "[1/5] 检测到 Node.js v$NodeVer ($NodeBin)" -ForegroundColor Cyan

Write-Host "[2/5] 同步项目源码到固定目录: $WorkspaceDir" -ForegroundColor Cyan
New-Item -ItemType Directory -Path $WorkspaceDir -Force | Out-Null
$NormScriptDir = [IO.Path]::GetFullPath($ScriptDir).TrimEnd('\')
$NormWorkspaceDir = [IO.Path]::GetFullPath($WorkspaceDir).TrimEnd('\')
if (-not $NormScriptDir.Equals($NormWorkspaceDir, [System.StringComparison]::OrdinalIgnoreCase)) {
    $SyncItems = @(
        'core',
        'user',
        'windows-app',
        'install.mjs',
        'install-win.ps1',
        '一键安装.bat',
        'package.json',
        'README.md',
        'LICENSE',
        'AGENTS.md'
    )
    foreach ($item in $SyncItems) {
        $src = Join-Path $ScriptDir $item
        $dst = Join-Path $WorkspaceDir $item
        if (-not (Test-Path -LiteralPath $src)) { continue }
        if (Test-Path -LiteralPath $dst) {
            Remove-Item -LiteralPath $dst -Recurse -Force
        }
        Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force
    }
}

$InstalledAppExe = $null
if (Test-Path -LiteralPath $SrcAppExe -PathType Leaf) {
    Write-Host "[3/5] 安装桌面控制台到: $DestAppExe" -ForegroundColor Cyan

    # 若控制台正在运行则先温和关闭，避免覆盖时文件句柄占用
    try {
        $runningCtrls = Get-Process -ErrorAction SilentlyContinue | Where-Object {
            try { $_.Path -and [IO.Path]::GetFullPath($_.Path).Equals([IO.Path]::GetFullPath($DestAppExe), [System.StringComparison]::OrdinalIgnoreCase) } catch { $false }
        }
        foreach ($proc in $runningCtrls) {
            [void]$proc.CloseMainWindow()
            if (-not $proc.WaitForExit(2000)) {
                Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
            }
        }
    } catch {}

    New-Item -ItemType Directory -Path $DestAppDir -Force | Out-Null
    Copy-Item -LiteralPath $SrcAppExe -Destination $DestAppExe -Force
    try { Unblock-File -LiteralPath $DestAppExe -ErrorAction SilentlyContinue } catch {}
    $InstalledAppExe = $DestAppExe

    # 持久化绑定控制台默认源码目录
    $RegPath = 'HKCU:\Software\AntigravityWorkbenchControl'
    New-Item -Path $RegPath -Force | Out-Null
    Set-ItemProperty -Path $RegPath -Name 'WorkspacePath' -Value $WorkspaceDir -Type String

    # 创建开始菜单与桌面快捷方式
    try {
        $wsh = New-Object -ComObject WScript.Shell
        $startMenuLnk = Join-Path $AppData "Microsoft\Windows\Start Menu\Programs\$AppDisplayName.lnk"
        $scStart = $wsh.CreateShortcut($startMenuLnk)
        $scStart.TargetPath = $DestAppExe
        $scStart.WorkingDirectory = $WorkspaceDir
        $scStart.IconLocation = "$DestAppExe,0"
        $scStart.Description = 'Antigravity Workbench 状态巡检与快速部署控制台'
        $scStart.Save()

        if (-not $NoDesktopShortcut) {
            $desktopDir = [Environment]::GetFolderPath('Desktop')
            if ($desktopDir -and (Test-Path -LiteralPath $desktopDir)) {
                $desktopLnk = Join-Path $desktopDir "$AppDisplayName.lnk"
                $scDesk = $wsh.CreateShortcut($desktopLnk)
                $scDesk.TargetPath = $DestAppExe
                $scDesk.WorkingDirectory = $WorkspaceDir
                $scDesk.IconLocation = "$DestAppExe,0"
                $scDesk.Description = 'Antigravity Workbench 状态巡检与快速部署控制台'
                $scDesk.Save()
            }
        }
    } catch {
        Write-Host "[WARN] 创建控制台快捷方式失败: $($_.Exception.Message)" -ForegroundColor Yellow
    }
} else {
    Write-Host "[3/5] 安装包内未附带预编译「$AppExeName」，跳过控制台安装" -ForegroundColor Yellow
}

Write-Host '[4/5] 部署运行目录、修补客户端快捷方式并注册 Windows 后台守护服务...' -ForegroundColor Cyan
$InstallArgs = @('--disable-warning=ExperimentalWarning', (Join-Path $WorkspaceDir 'install.mjs'), 'install')
if ($SyncUser) {
    $InstallArgs += '--sync-user'
}
& $NodeBin @InstallArgs
if ($LASTEXITCODE -ne 0) {
    Write-Host "[ERROR] install.mjs install 执行失败（退出码 $LASTEXITCODE）。" -ForegroundColor Red
    exit $LASTEXITCODE
}

$statusOut = & $NodeBin --disable-warning=ExperimentalWarning (Join-Path $WorkspaceDir 'install.mjs') status
if ($LASTEXITCODE -ne 0) { throw '无法检测官方客户端安装状态' }
$st = ($statusOut -join [Environment]::NewLine) | ConvertFrom-Json
if ($st.antigravity.appExists -isnot [bool]) { throw '缺少官方客户端安装状态' }
if (!$st.antigravity.appExists) {
    Write-Host '[5/5] 正在安装官方 Antigravity 客户端…'
    $clientArgs = @((Join-Path $WorkspaceDir 'install.mjs'), 'update-client')
    if ($NoRelaunch) { $clientArgs += '--no-relaunch' }
    & $NodeBin @clientArgs
    if ($LASTEXITCODE -ne 0) { throw '安装官方客户端失败，请检查上方日志并重试' }
} elseif (!$NoRelaunch) {
    Write-Host '[5/5] 以 CDP 模式启动/重启 Antigravity...' -ForegroundColor Cyan
    & $NodeBin --disable-warning=ExperimentalWarning (Join-Path $WorkspaceDir 'install.mjs') relaunch
    $relaunchRc = $LASTEXITCODE
    if ($relaunchRc -eq 2) {
        Write-Host '[WARN] 检测到正在进行的 Agent 对话，已跳过自动重启。稍后可在「Antigravity 控制台」点击“以 CDP 启动/重启客户端”。' -ForegroundColor Yellow
    } elseif ($relaunchRc -ne 0) {
        Write-Host "[WARN] 自动重启返回状态码 $relaunchRc，可稍后打开「Antigravity 控制台」手动点击重启。" -ForegroundColor Yellow
    }
} else {
    Write-Host '[5/5] 已按 -NoRelaunch 跳过客户端重启。' -ForegroundColor Cyan
}

Write-Host ''
Write-Host '==========================================' -ForegroundColor Green
Write-Host '安装完成！' -ForegroundColor Green
Write-Host "  固定源码目录: $WorkspaceDir"
Write-Host "  运行配置目录: $RuntimeDir"
if ($InstalledAppExe) {
    Write-Host "  桌面控制台:   $InstalledAppExe"
}
Write-Host '提示: 现在可以安全删除「下载」目录中的压缩包与解压文件夹。'
Write-Host '==========================================' -ForegroundColor Green

if (-not $NoOpen -and $InstalledAppExe -and (Test-Path -LiteralPath $InstalledAppExe -PathType Leaf)) {
    try {
        Start-Process -FilePath $InstalledAppExe -WorkingDirectory $WorkspaceDir
    } catch {
        Write-Host '[WARN] 无法自动拉起控制台，请手动从开始菜单或桌面打开「Antigravity 控制台」。' -ForegroundColor Yellow
    }
}
