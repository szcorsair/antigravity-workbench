﻿#!/usr/bin/env pwsh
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
  -NoRelaunch / --no-relaunch               只完成部署与控制台安装，不重启 Antigravity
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
        $parts = ($ver.Trim()) -split '\.'
        if ($parts.Count -lt 2) { return $false }
        $major = [int]$parts[0]
        $minor = [int]$parts[1]
        return ($major -gt 22) -or ($major -eq 22 -and $minor -ge 13)
    } catch {
        return $false
    }
}

function Resolve-NodeExecutable {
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
    Write-Host '[ERROR] 未找到可用的 Node.js (>= 22.13.0)。' -ForegroundColor Red
    Write-Host '        请先安装 Node.js 22+ LTS（例如在终端运行: winget install OpenJS.NodeJS.LTS 或前往 https://nodejs.org/ 下载安装），完成后重新运行本脚本。' -ForegroundColor Yellow
    exit 1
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

if (-not $NoRelaunch) {
    $hasClient = $false
    foreach ($c in @(
        (Join-Path $LocalAppData 'Programs\Antigravity\Antigravity.exe'),
        (Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe'),
        (Join-Path $LocalAppData 'Programs\Antigravity - Insiders\Antigravity - Insiders.exe'),
        (Join-Path $env:ProgramFiles 'Antigravity - Insiders\Antigravity - Insiders.exe')
    )) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { $hasClient = $true; break }
    }
    if (-not $hasClient) {
        # 允许自定义安装路径，通过 install.mjs status 进一步确认
        try {
            $statusOut = & $NodeBin --disable-warning=ExperimentalWarning (Join-Path $WorkspaceDir 'install.mjs') status 2>$null
            if ($LASTEXITCODE -eq 0 -and $statusOut) {
                $st = $statusOut | ConvertFrom-Json
                if ($st.antigravity.appExists) { $hasClient = $true }
            }
        } catch {}
    }

    if ($hasClient) {
        Write-Host '[5/5] 以 CDP 模式启动/重启 Antigravity...' -ForegroundColor Cyan
        & $NodeBin --disable-warning=ExperimentalWarning (Join-Path $WorkspaceDir 'install.mjs') relaunch
        $relaunchRc = $LASTEXITCODE
        if ($relaunchRc -eq 2) {
            Write-Host '[WARN] 检测到正在进行的 Agent 对话，已跳过自动重启。稍后可在「Antigravity 控制台」点击“以 CDP 启动/重启客户端”。' -ForegroundColor Yellow
        } elseif ($relaunchRc -ne 0) {
            Write-Host "[WARN] 自动重启返回状态码 $relaunchRc，可稍后打开「Antigravity 控制台」手动点击重启。" -ForegroundColor Yellow
        }
    } else {
        Write-Host '[5/5] 未检测到已安装的 Antigravity 客户端，请先安装官方客户端后再通过控制台启动。' -ForegroundColor Yellow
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
