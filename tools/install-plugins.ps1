<#
.SYNOPSIS
  Windows 默认插件补齐（对应 Linux 版 install-plugins.sh）。
.DESCRIPTION
  用私有 node 跑 DSH 内核的 plugin add 命令，把默认插件装进当前 profile
  （profile 的 package.json dependencies + node_modules + bundle），而不是
  npm install -g 到全局目录 —— 后者只在磁盘上有目录，DSH 根本不可见（issue IL3QIA）。
  已装的不覆盖版本；单个失败不阻断；全程不抛未处理异常。
  由 launch.js 在启动时调用，用户不必手动跑。
#>
$ErrorActionPreference = 'Continue'

$LocalAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
$RuntimeDir   = Join-Path $LocalAppData 'dsh-deepin-shell\runtime'
$InstallRoot  = Split-Path -Parent $PSScriptRoot
# 统一日志（续四问题二）：写 launch.js 传来的 dsh.log（UTF-8），不再单独追加 plugins.log。
$UnifiedLog   = if ($env:DSH_LOG_FILE) { $env:DSH_LOG_FILE } else { Join-Path $InstallRoot 'dsh.log' }
$LogFile      = $UnifiedLog  # 兼容旧引用
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $UnifiedLog) | Out-Null

function Log($m) { $line = "[plugins] $m"; Write-Host $line; Add-Content -Path $UnifiedLog -Value "$((Get-Date).ToString('s')) $line" -Encoding utf8 -ErrorAction SilentlyContinue }

# 默认插件清单（npm 真实包名）。dsh-connect-workbuddy 把本机 WorkBuddy 模型接入 DSH。
$Packages = @('@xmanrui/dsh-im', 'dsh-remote-bridge', 'dsh-armory', 'dshmarket', 'dsh-connect-workbuddy')
$PackagesMarker = ([BitConverter]::ToString(
  [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($Packages -join '|'))
) -replace '-', '').Substring(0, 12)

# ── 找私有 node 与 DSH 内核入口 bin.js ──────────────────────────────────
# node 按版本号倒序（v24 > v9），字典序会把 v9 排在 v24 前面。
$NodeBin = $null
if (Test-Path $RuntimeDir) {
  $NodeBin = Get-ChildItem -Path $RuntimeDir -Filter 'node.exe' -Recurse -File -ErrorAction SilentlyContinue |
    Sort-Object { $m=[regex]::Match($_.FullName,'node-v(\d+)\.(\d+)'); @([int]$m.Groups[1].Value,[int]$m.Groups[2].Value) } -Descending |
    Select-Object -First 1 -ExpandProperty FullName
}
if (-not $NodeBin) { $NodeBin = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $NodeBin) { Log '未找到 node，跳过插件补齐'; exit 0 }
$NodeDir = Split-Path -Parent $NodeBin

# 内核 bin.js：bootstrap 把 @deepseek-ai/dsh 装到 npm-global 或 node 的 node_modules。
# 递归找 @deepseek-ai\dsh\lib\bin.js，两个布局都覆盖。
$KernelBin = $null
foreach ($base in @((Join-Path $RuntimeDir 'npm-global'), $NodeDir)) {
  if (-not (Test-Path $base)) { continue }
  $cand = Get-ChildItem -Path $base -Filter 'bin.js' -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match '@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$' } |
    Select-Object -First 1 -ExpandProperty FullName
  if ($cand) { $KernelBin = $cand; break }
}
if (-not $KernelBin) { Log '未找到 DSH 内核 bin.js，跳过插件补齐'; exit 0 }
Log "内核入口：$KernelBin"

# ── 标记快路径（对齐 Linux 版 install-plugins.sh）──────────────────────
# 壳每次启动都会调本脚本。正常启动且标记版本 == 当前内核版本时零开销返回，
# 不必每次都跑 plugin add（那会弹可见窗口、阻塞启动十几秒）。首次/内核升级才查漏。
# 标记额外带上默认插件清单的哈希：壳升级新增默认插件时即使内核版本未变，也会重新查漏。
$MarkerFile = Join-Path $LocalAppData 'dsh-deepin-shell\.plugins-ok'
# 版本标记取内核版本：内核随壳自举固定，profile 变化不影响标记语义。
$KernelVersion = ''
try {
  $pkgJson = Join-Path (Split-Path -Parent (Split-Path -Parent $KernelBin)) 'package.json'
  if (Test-Path $pkgJson) { $KernelVersion = (Get-Content $pkgJson -Raw -ErrorAction Stop | ConvertFrom-Json).version }
} catch {}
$MarkerVersion = ''
if (Test-Path $MarkerFile) { $MarkerVersion = (Get-Content $MarkerFile -TotalCount 1 -ErrorAction SilentlyContinue).Trim() }
$MarkerExpected = "$KernelVersion|$PackagesMarker"
if ($KernelVersion -and $MarkerVersion -eq $MarkerExpected) {
  Log "标记版本 $MarkerVersion 与当前内核一致，插件已齐，跳过检查"
  exit 0
}

# 内核 plugin add 底层是 pnpm，不认 --registry；用环境变量传国内源。
# 原生插件安装脚本会调 node；把 node 目录注入 PATH。
$env:npm_config_registry = 'https://registry.npmmirror.com'
$env:PATH = "$NodeDir$([IO.Path]::PathSeparator)$env:PATH"

# ── 确保 pnpm 可用（plugin add/list 底层走 pnpm，通过 PATH 解析）─────────
# 老用户升级 exe 时 bootstrap 不会重跑，所以这里每次都预检：缺 pnpm 就用随 Node
# 附带的 corepack 启用到 $NodeDir，本机 PATH 已注入 $NodeDir，内核子进程即可找到。
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  $CorepackCmd = Join-Path $NodeDir 'corepack.cmd'
  $PnpmCmd = Join-Path $NodeDir 'pnpm.cmd'
  if (Test-Path $CorepackCmd) {
    $env:COREPACK_NPM_REGISTRY = 'https://registry.npmmirror.com'
    Log '启用 pnpm（corepack，国内镜像）…'
    & $CorepackCmd enable pnpm --install-directory $NodeDir 2>&1 | ForEach-Object { Log $_ }
    if (Test-Path $PnpmCmd) { $env:PATH = "$NodeDir$([IO.Path]::PathSeparator)$env:PATH" }
    Remove-Item Env:\COREPACK_NPM_REGISTRY -ErrorAction SilentlyContinue
  }
}
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  Log 'WARN: 未找到 pnpm，插件安装大概率失败（内核 plugin add 依赖它）'
}

# 已装检测：以 profile 的 plugin list 为准（真正注册进 DSH 才算），
# 而不是全局 node_modules 目录是否存在（issue IL3QIA 根因）。
$ListOut = ''
try { $ListOut = (& $NodeBin $KernelBin plugin --profile web list 2>&1 | Out-String) } catch {}
function Is-Installed([string]$pkg) {
  $short = if ($pkg.StartsWith('@')) { $pkg.Substring($pkg.IndexOf('/') + 1) } else { $pkg }
  return ($ListOut -match [regex]::Escape($pkg) -or $ListOut -match [regex]::Escape($short))
}

$fail = 0
foreach ($pkg in $Packages) {
  if (Is-Installed $pkg) {
    Log "$pkg 已在 profile 中，跳过（不覆盖版本）"
    continue
  }
  try {
    Log "安装 $pkg 到 profile web …"
    & $NodeBin $KernelBin plugin --profile web add $pkg 2>&1 | ForEach-Object { Log $_ }
    # 重新安装后刷新清单再做一次确认
    $ListOut = (& $NodeBin $KernelBin plugin --profile web list 2>&1 | Out-String)
    if (-not (Is-Installed $pkg)) { $fail += 1 }
  } catch {
    Log "WARN: $pkg 安装失败（不影响其它插件）：$($_.Exception.Message)"
    $fail += 1
  }
}
Remove-Item Env:\npm_config_registry -ErrorAction SilentlyContinue
if ($fail -eq 0) {
  if ($KernelVersion) { Set-Content -Path $MarkerFile -Value $MarkerExpected -Encoding ASCII -ErrorAction SilentlyContinue }
  Log "插件补齐完成（标记 $MarkerExpected）"
} else {
  Log "$fail 个插件失败，下次启动会重试（未写标记）"
}
exit 0
