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
$InstallRoot    = Split-Path -Parent $PSScriptRoot
# 统一日志（续四问题二）：优先写 launch.js 传来的 $env:DSH_LOG_FILE（安装根 dsh.log，UTF-8），
# 不再双写 bootstrap.log 两份。独立手动运行本脚本时兜底用安装根 dsh.log。
$UnifiedLog     = if ($env:DSH_LOG_FILE) { $env:DSH_LOG_FILE } else { Join-Path $InstallRoot 'dsh.log' }
$InstallLogFile = $UnifiedLog  # 保留变量名兼容下方 Fail() 的提示文案
$Marker         = Join-Path $LocalAppData 'dsh-deepin-shell\.bootstrap-ok'

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $UnifiedLog) | Out-Null
New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null

# UTF-8（无 BOM）追加：PowerShell 5.1 Add-Content 默认 ANSI/GBK，显式 UTF8 避免与
# launch.js/electron 的 UTF-8 混排乱码（续四问题二编码混杂）。
function Log($msg) {
  $line = "[bootstrap] $msg"
  Write-Host $line
  $stamp = "$((Get-Date).ToString('s')) $line"
  Add-Content -Path $UnifiedLog -Value $stamp -Encoding utf8 -ErrorAction SilentlyContinue
}

function Fail($msg) {
  Log "ERROR: $msg"
  Log "失败，请把日志文件发给支持：$InstallLogFile"
  throw $msg
}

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
# ── 诊断摘要：日志开头记录环境，排障时一眼看清 ──────────────────────────
Log "===== 自举开始 $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ====="
Log "日志位置：$InstallLogFile"
Log "PowerShell: $($PSVersionTable.PSVersion) / $($PSVersionTable.PSEdition)"
Log "进程架构: $env:PROCESSOR_ARCHITECTURE；目标架构: $TargetArch"
Log "用户目录: $HomeDir"
Log "运行时目录: $RuntimeDir"
Log "脚本目录: $PSScriptRoot"
Log "目标架构：$TargetArch"

# ── 下载文件（带进度）───────────────────────────────────────────────────
function Download-File([string[]]$Urls, [string]$Dest) {
  foreach ($url in $Urls) {
    try {
      Log "下载 $url"
      $ProgressPreference = 'SilentlyContinue'  # 加速 Invoke-WebRequest
      Invoke-WebRequest -Uri $url -OutFile $Dest -UseBasicParsing -TimeoutSec 600
      if ((Test-Path $Dest) -and ((Get-Item $Dest).Length -gt 0)) {
        Log "  下载完成：$(Split-Path -Leaf $Dest)，$([math]::Round((Get-Item $Dest).Length / 1MB, 1)) MB"
        return $true
      }
    } catch {
      Log "  源失败：$($_.Exception.Message)"
    }
  }
  return $false
}

# 递归找 exe：解压后无论 zip 顶层有没有多包一层，都能定位到真正的 exe。
# 旧版没有展平逻辑、下载到的 zip 结构变化、或用户拿到旧安装包时，这一层是兜底。
function Find-Exe([string]$Root, [string]$Name) {
  $direct = Join-Path $Root $Name
  if (Test-Path $direct) { return $direct }
  $found = Get-ChildItem -Path $Root -Filter $Name -File -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.FullName }
  return $null
}

# ── 解压 zip ────────────────────────────────────────────────────────────
function Expand-Zip([string]$Zip, [string]$Dest) {
  # 下载可能被代理/网关换成 HTML 错误页（几 KB），先挡一道，避免解压出垃圾。
  $minBytes = 1024 * 1024
  if (-not (Test-Path $Zip) -or (Get-Item $Zip).Length -lt $minBytes) {
    Fail "下载的压缩包无效（小于 1MB）：$Zip —— 可能是网络被拦截，请换网络后重试"
  }
  Log "解压 $(Split-Path -Leaf $Zip) → $Dest"
  if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest -ErrorAction SilentlyContinue }
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  try {
    [System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Dest)
  } catch {
    Fail "解压失败（压缩包损坏或不完整）：$($_.Exception.Message) —— 删除 $Zip 后重试会自动重新下载"
  }
  # 不再 Move-Item 展平顶层目录：那个步骤在 node_modules 上会撞「访问被拒绝」
  # （Windows  Defender/索引/占用），而且完全没必要 —— Find-Exe 会递归定位真正的 exe，
  # 无论 zip 顶层多包几层都能找到。搬文件这一步既危险又多余，彻底移除。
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
  # 双层布局（node-vX\node-vX\node.exe）下 Test-Path $dest\node.exe 恒 false，
  # 会每次重启都重新解压覆盖。用 Find-Exe 递归判已存在才复用。
  $NodeBin = Find-Exe $dest 'node.exe'
  if (-not $NodeBin) { Expand-Zip $zip $dest; $NodeBin = Find-Exe $dest 'node.exe' }
  if (-not $NodeBin) { Fail "解压后未找到 node.exe：$dest —— 已递归搜索仍无，请删除 $zip 后重试" }
  Log "Node 就绪：$NodeBin"
} else {
  Log "复用已装 Node：$NodeBin"
}
$NodeBinDir = Split-Path -Parent $NodeBin

# ── 启用 pnpm（内核 `plugin --profile add` 底层依赖它）───────────────────
# DSH 的 plugin manager 装插件走 `pnpm add <spec>`，默认通过 PATH 解析 `pnpm`。
# 私有 Node 自带 corepack（含 pnpm shim）但未启用，PATH 里也没有 pnpm → 插件安装
# 每次都在 `pnpm list` 就失败。这里 enable 到 $NodeBinDir，并预热一次触发 pnpm
# 本体下载（国内镜像），确保 install-plugins.ps1 与内核子进程都能找到 pnpm。
$CorepackCmd = Join-Path $NodeBinDir 'corepack.cmd'
$PnpmCmd = Join-Path $NodeBinDir 'pnpm.cmd'
if (Test-Path $CorepackCmd) {
  $env:COREPACK_NPM_REGISTRY = 'https://registry.npmmirror.com'
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if (-not (Test-Path $PnpmCmd)) {
      Log "启用 pnpm（corepack，国内镜像）…"
      & $CorepackCmd enable pnpm --install-directory $NodeBinDir 2>&1 | ForEach-Object { Log $_ }
    }
    if (Test-Path $PnpmCmd) {
      # corepack 首次运行会把「about to download / Downloading …」进度写 stderr。
      # PowerShell 5.1 在 2>&1 下把每行 stderr 包成 NativeCommandError（红色报错文本，
      # 见 issue IL3QIA 续二报告问题一）；这里只取 stdout 的版本号，stderr 丢弃，
      # 用 $LASTEXITCODE 判真实成功与否，不再把错误对象拼进「就绪」文案。
      $pv = (& $PnpmCmd --version 2>$null | Out-String).Trim()
      if ($LASTEXITCODE -eq 0 -and $pv) {
        Log "pnpm 已就绪：$pv"
      } else {
        Log "WARN: pnpm --version 返回 $LASTEXITCODE，可能首次下载尚未完成（不影响后续插件安装）"
      }
    } else {
      Log "WARN: corepack 未生成 pnpm.cmd，插件安装可能失败"
    }
  } catch {
    Log "WARN: pnpm 启用失败：$($_.Exception.Message)（插件安装可能受影响）"
  } finally {
    $ErrorActionPreference = $prevEap
    Remove-Item Env:\COREPACK_NPM_REGISTRY -ErrorAction SilentlyContinue
  }
} else {
  Log "WARN: 未找到 corepack.cmd，跳过 pnpm 启用（插件安装可能失败）"
}

# ── 下载 Electron ───────────────────────────────────────────────────────
$electronDirName = "electron-$ELECTRON_WANT-win32-$TargetArch"
$electronDest = Join-Path $RuntimeDir $electronDirName
$ElectronBin = Find-Exe $electronDest 'electron.exe'
if ($ElectronBin) {
  Log "复用已装 Electron：$ElectronBin"
} else {
  $file = "electron-$ELECTRON_WANT-win32-$TargetArch.zip"
  $zip = Join-Path $RuntimeDir $file
  $urls = $ELECTRON_MIRRORS | ForEach-Object { "$_/$ELECTRON_WANT/$file" }
  if (-not (Test-Path $zip)) { if (-not (Download-File $urls $zip)) { Fail "Electron 下载失败（已试全部镜像）" } }
  Expand-Zip $zip $electronDest
  $foundElectron = Find-Exe $electronDest 'electron.exe'
  if ($foundElectron) { $ElectronBin = $foundElectron }
  else { Fail "解压后未找到 electron.exe：$electronDest —— 已递归搜索仍无，请删除 $zip 后重试" }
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
  # koffi 的原生编译脚本（cnoke.cjs）内部直接调 `node`，而私有 node 不在系统 PATH。
  # 把 NodeBinDir 放到 PATH 最前，让这类 install script 能找到 node（issue IL3Q4A）。
  $prevPath = $env:PATH
  if ($NodeBinDir -and ($env:PATH -notlike "$NodeBinDir*")) { $env:PATH = "$NodeBinDir;$env:PATH" }
  # npm 把 deprecation 等 warning 写到 stderr；在 $ErrorActionPreference='Stop' 下，
  # PowerShell 5.1 会把外部命令的 stderr 当 NativeCommandError 抛出，中断安装
  # （实测卡在 "npm warn deprecated node-domexception"）。临时降为 Continue，
  # 让 warning 正常记进日志，不影响安装。
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $NodeBin (Join-Path $NodeBinDir 'node_modules\npm\bin\npm-cli.js') install -g '@deepseek-ai/dsh@latest' 2>&1 | ForEach-Object { Log $_ }
    $npmExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
    $env:PATH = $prevPath
  }
  Log "npm 安装退出码：$npmExit"
  # update-dsh 是用户明确同意的升级流程：npm 失败必须返回非零，
  # 不能像首次自举那样只告警后 exit 0，否则主进程会误报「内核已更新」。
  if ($npmExit -ne 0) {
    if ($ForceUpdate) { Fail "内核更新失败：npm 安装返回 $npmExit，详见 $UnifiedLog" }
    Log "WARN: npm 安装返回 $npmExit，内核可能在下次启动补齐"
  }
  Remove-Item Env:\npm_config_allow_scripts -ErrorAction SilentlyContinue
  Remove-Item Env:\npm_config_prefix -ErrorAction SilentlyContinue
  Remove-Item Env:\npm_config_registry -ErrorAction SilentlyContinue
}
if (Test-Path $DshCmd) {
  $DshBin = $DshCmd
  Log "dsh 内核就绪：$DshBin"
} else {
  if ($ForceUpdate) { Fail "内核更新后未找到 $DshCmd，详见 $UnifiedLog" }
  Log "WARN: dsh 内核安装未找到 $DshCmd（内核补齐将在下次启动再试）"
}

# ── 写回用户配置 ────────────────────────────────────────────────────────
function Write-Config {
  New-Item -ItemType Directory -Force -Path $UserConfigDir | Out-Null
  # 用户覆盖份在 config.js 中是**顶层段整体覆盖**：若写入完整 config，
  # 会把新版全局 config.json 的 updates（Gitee 优先 / providerOwners）、
  # lan、tray 等新默认全部锁死在旧值。这里只写 launcher 三个探测到的绝对路径，
  # 且只在路径变化时改写，避免每次启动/升级覆盖用户对该段的其它设置。
  $desired = [ordered]@{}
  if ($ElectronBin) { $desired.electron = $ElectronBin }
  if ($NodeBinDir)  { $desired.nodeBinDir = $NodeBinDir }
  if ($DshBin)      { $desired.systemDsh = $DshBin }
  $existing = [ordered]@{}
  if (Test-Path $UserConfig) {
    try {
      $raw = Get-Content $UserConfig -Raw -Encoding UTF8
      if ($raw) {
        $parsed = $raw | ConvertFrom-Json
        if ($parsed -and $parsed.launcher) {
          foreach ($prop in $parsed.launcher.PSObject.Properties) {
            if (-not $prop.Name.StartsWith('_comment') -and $null -ne $prop.Value) {
              $existing[$prop.Name] = [string]$prop.Value
            }
          }
        }
      }
    } catch {
      Copy-Item -Force $UserConfig "$UserConfig.bak-bootstrap" -ErrorAction SilentlyContinue
    }
  }
  $unchanged = ($existing.Count -eq $desired.Count)
  if ($unchanged) {
    foreach ($k in $desired.Keys) {
      if (-not $existing.Contains($k) -or $existing[$k] -ne $desired[$k]) { $unchanged = $false; break }
    }
  }
  if ($unchanged) {
    Log "用户配置 launcher 运行时路径未变化，跳过回写：$UserConfig"
    return
  }
  $out = [PSCustomObject]@{ launcher = [PSCustomObject]$desired }
  # PS5.1 的 `Set-Content -Encoding UTF8` 会写 BOM（EF BB BF），Node 侧 JSON.parse
  # 读到 BOM 首字符会抛异常。用 .NET 的 UTF8Encoding($false) 写**无 BOM** 的 UTF-8。
  [IO.File]::WriteAllText($UserConfig, ($out | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
  Log "已写回用户配置（仅 launcher 段）：$UserConfig"
}
Write-Config

New-Item -ItemType File -Force -Path $Marker | Out-Null
Log "自举完成。日志：$UnifiedLog"
exit 0
