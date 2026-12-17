<#
.SYNOPSIS
  dsh-deepin-shell 的 Windows 运行时自举脚本（对应 Linux 版 bootstrap.sh）。
.DESCRIPTION
  只下载缺失的运行时到用户私有目录（不碰系统目录、不需要管理员），写回用户配置：
    - Node     v24.24.0  win-x64 / win-arm64  ← npmmirror，备用华为云
    - Electron v45.3.0   win32-x64 / win32-arm64 ← npmmirror，备用华为云
    - dsh 内核 通过 npm 全局装到私有 prefix    ← registry.npmmirror.com
  已装的不覆盖；下载进度可见；失败不抛未处理异常。

  用法（通常由 launch.js 调用，用户不必手动跑）：
    powershell -NoProfile -ExecutionPolicy Bypass -File bootstrap.ps1 [install|visible-install] [-Arch x64|arm64]
.PARAMETER Command
  install / visible-install（本脚本两者等价，进度都写到控制台与日志）。
.PARAMETER Arch
  目标架构 x64 或 arm64。缺省时按 PROCESSOR_ARCHITECTURE 推断。
#>
param(
  [Parameter(Position = 0)] [string] $Command = 'install',
  [string] $Arch = ''
)

$ErrorActionPreference = 'Stop'

# ── 常量 ────────────────────────────────────────────────────────────────
$NODE_WANT      = 'v24.24.0'
$ELECTRON_WANT  = 'v45.3.0'
$NODE_MIRRORS   = @('https://npmmirror.com/mirrors/node', 'https://mirrors.huaweicloud.com/nodejs')
$ELECTRON_MIRRORS = @('https://npmmirror.com/mirrors/electron', 'https://mirrors.huaweicloud.com/electron')
$NPM_REGISTRY   = 'https://registry.npmmirror.com'

$HomeDir        = $env:USERPROFILE
$LocalAppData   = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HomeDir 'AppData\Local' }
$AppData        = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $HomeDir 'AppData\Roaming' }
$RuntimeDir     = Join-Path $LocalAppData 'dsh-deepin-shell\runtime'
$UserConfigDir  = Join-Path $AppData 'dsh-deepin-shell'
$UserConfig     = Join-Path $UserConfigDir 'config.json'
$GlobalConfig   = Join-Path (Split-Path -Parent $PSScriptRoot) 'config.json'
$LogFile        = Join-Path $LocalAppData 'dsh-deepin-shell\bootstrap.log'
$Marker         = Join-Path $LocalAppData 'dsh-deepin-shell\.bootstrap-ok'

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LogFile) | Out-Null
New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null

function Log($msg) {
  $line = "[bootstrap] $msg"
  Write-Host $line
  Add-Content -Path $LogFile -Value "$((Get-Date).ToString('s')) $line" -ErrorAction SilentlyContinue
}

function Fail($msg) { Log "ERROR: $msg"; throw $msg }

# ── 架构 ────────────────────────────────────────────────────────────────
function Resolve-Arch {
  if ($Arch -match '^(x64|arm64)$') { return $Arch.ToLower() }
  # 安装包固定架构优先：构建脚本在包根写入 .arch（x64 / arm64），
  # 避免 x64-on-ARM64（WoW64）下 PROCESSOR_ARCHITECTURE 误报。
  $archFile = Join-Path (Split-Path -Parent $PSScriptRoot) '.arch'
  if (Test-Path $archFile) {
    $pinned = (Get-Content $archFile -Raw).Trim().ToLower()
    if ($pinned -match '^(x64|arm64)$') { return $pinned }
  }
  switch ($env:PROCESSOR_ARCHITECTURE) {
    'AMD64' { return 'x64' }
    'ARM64' { return 'arm64' }
    default { return 'x64' }
  }
}
$TargetArch = Resolve-Arch
Log "目标架构：$TargetArch"

# ── 下载文件（带进度）───────────────────────────────────────────────────
function Download-File([string[]]$Urls, [string]$Dest) {
  foreach ($url in $Urls) {
    try {
      Log "下载 $url"
      $ProgressPreference = 'SilentlyContinue'  # 加速 Invoke-WebRequest
      Invoke-WebRequest -Uri $url -OutFile $Dest -UseBasicParsing -TimeoutSec 600
      if ((Test-Path $Dest) -and ((Get-Item $Dest).Length -gt 0)) { return $true }
    } catch {
      Log "  源失败：$($_.Exception.Message)"
    }
  }
  return $false
}

# ── 解压 zip ────────────────────────────────────────────────────────────
function Expand-Zip([string]$Zip, [string]$Dest) {
  if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest -ErrorAction SilentlyContinue }
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Dest)
}

# ── 探测已有组件 ────────────────────────────────────────────────────────
function Find-Existing([string]$Name) {
  foreach ($dir in ($env:PATH -split ';')) {
    if (-not $dir) { continue }
    foreach ($ext in @('.exe', '.cmd', '.bat', '')) {
      $candidate = Join-Path $dir "$Name$ext"
      if (Test-Path $candidate) { return $candidate }
    }
  }
  return $null
}

$NodeBin = ''
$ElectronBin = ''
$DshBin = ''

# 先试已装的
$existingNode = Find-Existing 'node'
if ($existingNode) {
  try {
    $v = & $existingNode --version 2>$null
    if ($v -match '^v(\d+)\.(\d+)') {
      if (([int]$Matches[1] -gt 22) -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -ge 24)) {
        $NodeBin = $existingNode
      }
    }
  } catch {}
}

# ── 下载 Node ───────────────────────────────────────────────────────────
if (-not $NodeBin) {
  $file = "node-$NODE_WANT-win-$TargetArch.zip"
  $zip = Join-Path $RuntimeDir $file
  $urls = $NODE_MIRRORS | ForEach-Object { "$_/$NODE_WANT/$file" }
  if (-not (Test-Path $zip)) { if (-not (Download-File $urls $zip)) { Fail "Node 下载失败（已试全部镜像）" } }
  $dest = Join-Path $RuntimeDir "node-$NODE_WANT-win-$TargetArch"
  if (-not (Test-Path (Join-Path $dest 'node.exe'))) { Expand-Zip $zip $dest }
  $NodeBin = Join-Path $dest 'node.exe'
  if (-not (Test-Path $NodeBin)) { Fail "解压后未找到 node.exe：$NodeBin" }
  Log "Node 就绪：$NodeBin"
} else {
  Log "复用已装 Node：$NodeBin"
}
$NodeBinDir = Split-Path -Parent $NodeBin

# ── 下载 Electron ───────────────────────────────────────────────────────
$electronDirName = "electron-$ELECTRON_WANT-win32-$TargetArch"
$electronDest = Join-Path $RuntimeDir $electronDirName
$ElectronBin = Join-Path $electronDest 'electron.exe'
if (Test-Path $ElectronBin) {
  Log "复用已装 Electron：$ElectronBin"
} else {
  $file = "electron-$ELECTRON_WANT-win32-$TargetArch.zip"
  $zip = Join-Path $RuntimeDir $file
  $urls = $ELECTRON_MIRRORS | ForEach-Object { "$_/$ELECTRON_WANT/$file" }
  if (-not (Test-Path $zip)) { if (-not (Download-File $urls $zip)) { Fail "Electron 下载失败（已试全部镜像）" } }
  Expand-Zip $zip $electronDest
  if (-not (Test-Path $ElectronBin)) { Fail "解压后未找到 electron.exe：$ElectronBin" }
  Log "Electron 就绪：$ElectronBin"
}

# ── 安装 dsh 内核（npm 全局装到私有 prefix）────────────────────────────
$NpmGlobalPrefix = Join-Path $RuntimeDir 'npm-global'
$NpmCmd = Join-Path $NodeBinDir 'npm.cmd'
$DshCmd = Join-Path $NpmGlobalPrefix 'dsh.cmd'
# update-dsh：强制重装最新版（覆盖已有），用于「检查内核版本→同意更新」流程。
# 注意 @latest 即使已装同名版本也会重新拉取，确保升级到 registry 最新。
$ForceUpdate = ($Command -eq 'update-dsh')
if ($ForceUpdate -or -not (Test-Path $DshCmd)) {
  if ($ForceUpdate) { Log "更新 dsh 内核到最新版（registry.npmmirror.com，强制覆盖）…" }
  New-Item -ItemType Directory -Force -Path $NpmGlobalPrefix | Out-Null
  Log "安装 dsh 内核（registry.npmmirror.com）…"
  $env:npm_config_prefix = $NpmGlobalPrefix
  $env:npm_config_registry = $NPM_REGISTRY
  $env:npm_config_allow_scripts = '@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs'
  & $NodeBin (Join-Path $NodeBinDir 'node_modules\npm\bin\npm-cli.js') install -g '@deepseek-ai/dsh@latest' 2>&1 | ForEach-Object { Log $_ }
  Remove-Item Env:\npm_config_allow_scripts -ErrorAction SilentlyContinue
  Remove-Item Env:\npm_config_prefix -ErrorAction SilentlyContinue
  Remove-Item Env:\npm_config_registry -ErrorAction SilentlyContinue
}
if (Test-Path $DshCmd) {
  $DshBin = $DshCmd
  Log "dsh 内核就绪：$DshBin"
} else {
  Log "WARN: dsh 内核安装未找到 $DshCmd（内核补齐将在下次启动再试）"
}

# ── 写回用户配置 ────────────────────────────────────────────────────────
function Write-Config {
  New-Item -ItemType Directory -Force -Path $UserConfigDir | Out-Null
  if (Test-Path $UserConfig) {
    Copy-Item -Force $UserConfig "$UserConfig.bak-bootstrap" -ErrorAction SilentlyContinue
    $cfg = Get-Content $UserConfig -Raw | ConvertFrom-Json
  } elseif (Test-Path $GlobalConfig) {
    $cfg = Get-Content $GlobalConfig -Raw | ConvertFrom-Json
  } else {
    Fail "找不到全局配置：$GlobalConfig"
  }
  if (-not $cfg.launcher) { $cfg | Add-Member -NotePropertyName launcher -NotePropertyValue @{} }
  if ($ElectronBin) { $cfg.launcher | Add-Member -Force -NotePropertyName electron -NotePropertyValue $ElectronBin }
  if ($NodeBinDir) { $cfg.launcher | Add-Member -Force -NotePropertyName nodeBinDir -NotePropertyValue $NodeBinDir }
  if ($DshBin) { $cfg.launcher | Add-Member -Force -NotePropertyName systemDsh -NotePropertyValue $DshBin }
  $cfg | ConvertTo-Json -Depth 20 | Set-Content $UserConfig -Encoding UTF8
  Log "已写回用户配置：$UserConfig"
}
Write-Config

New-Item -ItemType File -Force -Path $Marker | Out-Null
Log "自举完成。日志：$LogFile"
exit 0
