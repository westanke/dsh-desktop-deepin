<#
.SYNOPSIS
  Windows 默认插件补齐（对应 Linux 版 install-plugins.sh）。
.DESCRIPTION
  用自举下载的私有 node/npm 把四个默认插件装到 dsh 的 npm 全局 prefix。
  已装的不覆盖版本；单个失败不阻断；全程不抛未处理异常。
  由 launch.js 在启动时调用，用户不必手动跑。
#>
$ErrorActionPreference = 'Continue'

$LocalAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
$RuntimeDir   = Join-Path $LocalAppData 'dsh-deepin-shell\runtime'
$NpmGlobal    = Join-Path $RuntimeDir 'npm-global'
$LogFile      = Join-Path $LocalAppData 'dsh-deepin-shell\plugins.log'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LogFile) | Out-Null

function Log($m) { $line = "[plugins] $m"; Write-Host $line; Add-Content -Path $LogFile -Value "$((Get-Date).ToString('s')) $line" -ErrorAction SilentlyContinue }

$Packages = @('@xmanrui/dsh-im', 'dsh-remote-bridge', 'dsh-armory', 'dshmarket')

# 找私有 node（自举后一定在 runtime\node-v*\node.exe）
$NodeBin = $null
if (Test-Path $RuntimeDir) {
  $NodeBin = Get-ChildItem -Path $RuntimeDir -Filter 'node.exe' -Recurse -File -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $NodeBin) { $NodeBin = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $NodeBin) { Log '未找到 node，跳过插件补齐'; exit 0 }
$NodeDir = Split-Path -Parent $NodeBin
$NpmCli = Join-Path $NodeDir 'node_modules\npm\bin\npm-cli.js'
if (-not (Test-Path $NpmCli)) { Log '未找到 npm-cli.js，跳过插件补齐'; exit 0 }

$env:npm_config_prefix = $NpmGlobal
$env:npm_config_registry = 'https://registry.npmmirror.com'
foreach ($pkg in $Packages) {
  try {
    Log "检查/安装 $pkg"
    & $NodeBin $NpmCli install -g $pkg 2>&1 | ForEach-Object { Log $_ }
  } catch {
    Log "WARN: $pkg 安装失败（不影响其它插件）：$($_.Exception.Message)"
  }
}
Remove-Item Env:\npm_config_prefix -ErrorAction SilentlyContinue
Remove-Item Env:\npm_config_registry -ErrorAction SilentlyContinue
Log '插件补齐完成'
exit 0
