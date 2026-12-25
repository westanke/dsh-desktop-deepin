#!/usr/bin/env bash
# 运行时自举：探测 Electron / Node / dsh 内核，缺失时从国内源下载到用户私有目录。
#
# 为什么必须是纯 bash：本脚本的职责就是「检查 Node 在不在，缺了把它装上」。
# 若它自己需要 Node 才能运行，Node 缺失时便陷入自举死循环。故只用
# bash + coreutils + curl/wget + tar/unzip，不依赖 jq，也不写 /tmp
# （所有临时文件与日志都落在 ~/.dsh-desktop 内）。
#
# 检测顺序：成功印记 → 配置指定路径 → PATH → 常见安装位置 → 私有 runtime 目录。
# 全部就绪后把解析出的绝对路径写回「用户覆盖份」配置：
#   ~/.config/dsh-deepin-shell/config.json（改动前备份为 config.json.bak-bootstrap）
# 全局份 /opt/.../config.json 保持只读，不碰系统目录、不需要 root。
#
# 用法：
#   bash tools/bootstrap.sh check       只检测，报告缺什么（有缺失 exit 1）
#   bash tools/bootstrap.sh install     检测并补齐缺失项，成功后写回配置
#   bash tools/bootstrap.sh run         保证就绪后启动壳
#   bash tools/bootstrap.sh --postinst  deb postinst 后台静默下载（只写日志）
#
# 环境变量：
#   DSH_NO_POSTINST_DOWNLOAD=1   --postinst 模式直接跳过（批量部署 / 离线机）
#   NODE_WANT / ELECTRON_WANT    覆盖要下载的固定版本（一般不用改）
#
set -uo pipefail

# ── 路径（用参数展开取目录，不依赖外部 dirname）──────────────────────────
SCRIPT_PATH="${BASH_SOURCE[0]}"
SCRIPT_DIR="${SCRIPT_PATH%/*}"
[ "$SCRIPT_DIR" = "$SCRIPT_PATH" ] && SCRIPT_DIR="."
SHELL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
GLOBAL_CONFIG="$SHELL_DIR/config.json"
# 注意：src/config.js 的 defaultUserConfigPath() 固定用 $HOME/.config，
# 不读 XDG_CONFIG_HOME。这里必须与它逐字一致，否则写回的配置壳读不到。
USER_CONFIG_DIR="${HOME}/.config/dsh-deepin-shell"
USER_CONFIG="$USER_CONFIG_DIR/config.json"
USER_HOME_DIR="${HOME}/.dsh-desktop"
RUNTIME_DIR="$USER_HOME_DIR/runtime"
MARKER="$USER_HOME_DIR/.bootstrap-ok"
LOCK_DIR="$RUNTIME_DIR/.bootstrap-install.lock"
# manifest：记录本壳建到 ~/.local/bin 的软链，卸载时据此精确删除，
# 不误删用户自己的同名命令。每行格式：<链接名>\t<目标路径>
LINKS_MANIFEST="$USER_HOME_DIR/.local-bin-links"
LOCAL_BIN="$HOME/.local/bin"

# ── 版本要求 ────────────────────────────────────────────────────────────
# Node 门槛精确到 patch：内核用了 zlib.createZstdDecompress，22.24.0 起才有；
# 旧版只比 major.minor 会把 22.19 误判为达标。
NODE_WANT="${NODE_WANT:-v24.24.0}"
NODE_MIN="${NODE_MIN:-v22.24.0}"
ELECTRON_WANT="${ELECTRON_WANT:-v45.3.0}"
ELECTRON_MIN="${ELECTRON_MIN:-v33.0.0}"

# ── 国内镜像（顺序即优先级；主源失败自动切备用源）────────────────────────
NODE_MIRRORS=(
  "https://npmmirror.com/mirrors/node"
  "https://mirrors.huaweicloud.com/nodejs"
)
ELECTRON_MIRRORS=(
  "https://npmmirror.com/mirrors/electron"
  "https://mirrors.huaweicloud.com/electron"
)
NPM_REGISTRY="https://registry.npmmirror.com"

# ── 日志与输出 ──────────────────────────────────────────────────────────
VERBOSE=1
LOG_FILE="$USER_HOME_DIR/bootstrap.log"
mkdir -p "$USER_HOME_DIR" 2>/dev/null || true
# 追加而非清空：保留上一次内核更新的失败现场，便于排查「检测有新版但装不上」。
printf '\n===== %s bootstrap.sh %s =====\n' "$(date '+%Y-%m-%d %H:%M:%S')" "${1:-check}" >>"$LOG_FILE" 2>/dev/null || true

log() {
  local msg="$*"
  printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$msg" >>"$LOG_FILE" 2>/dev/null || true
  [ "$VERBOSE" -eq 1 ] && printf '%s\n' "$msg"
}
ok()   { log "  [OK]   $*"; }
bad()  { log "  [FAIL] $*"; }
info() { log "  ·      $*"; }
die()  { bad "$*"; exit 1; }

have() { command -v "$1" >/dev/null 2>&1; }

# 基础命令预检：缺了就没法自举，必须明确报出来而不是中途神秘失败。
require_basics() {
  local missing="" c
  for c in mkdir rm cp mv sed grep head date chmod tar; do
    have "$c" || missing="$missing $c"
  done
  if ! have curl && ! have wget; then missing="$missing curl/wget"; fi
  if [ -n "$missing" ]; then
    bad "缺少基础命令：${missing# }"
    bad "请先安装：sudo apt install coreutils sed grep tar gzip curl unzip ca-certificates"
    return 1
  fi
  return 0
}

# 下载到文件（curl 优先，wget 兜底；跟随重定向、有限重试）。
# 统一进度显示：curl/wget 自带进度条只在 tty 下出现，而本脚本常在
# postinst 后台（stderr 全部进日志）或桌面启动器（无终端）里跑，那时
# 内置进度条要么被吞、要么刷一屏控制字符。这里自己按字节数报进度：
#   - 已知总大小（Content-Length）：报百分比，tty 用 \r 原地刷新，
#     非 tty 每跨 5% 写一行到日志（可 tail -f）。
#   - 未知总大小：报已下载 MB 数。
# 进度一律走 stderr，绝不污染 fetch 的 stdout（校验清单用 $(...) 取内容）。
human_size() {
  awk -v n="${1:-0}" 'BEGIN{
    if (n>=1048576) printf "%.1f MB", n/1048576
    else if (n>=1024) printf "%.0f KB", n/1024
    else printf "%d B", n
  }'
}

# report_progress <label> <done_bytes> <total_bytes|0> <final 0|1>
report_progress() {
  local label="$1" done="${2:-0}" total="${3:-0}" final="${4:-0}"
  local line
  if [ "$total" -gt 0 ]; then
    local pct=$(( done * 100 / total ))
    [ "$pct" -gt 100 ] && pct=100
    line="$(printf '  ↓ %-12s %3d%%  %s / %s' "$label" "$pct" "$(human_size "$done")" "$(human_size "$total")")"
  else
    line="$(printf '  ↓ %-12s %s 已下载' "$label" "$(human_size "$done")")"
  fi
  if [ -t 2 ]; then
    # 交互终端：原地刷新；结束时补一个换行，避免和后续日志挤在一行。
    printf '\r%s' "$line" >&2
    [ "$final" -eq 1 ] && printf '\n' >&2
  else
    # 非 tty（后台/日志）：节流到每 5% 或结束写一行，避免刷屏。
    if [ "$total" -gt 0 ]; then
      local pct=$(( done * 100 / total ))
      local bucket=$(( pct / 5 ))
      if [ "$final" -eq 1 ] || [ "$bucket" -ne "${_progress_bucket:--1}" ]; then
        _progress_bucket="$bucket"
        printf '%s  %s\n' "$(date '+%H:%M:%S')" "$line" >&2
      fi
    elif [ "$final" -eq 1 ]; then
      printf '%s  %s\n' "$(date '+%H:%M:%S')" "$line" >&2
    fi
  fi
}

# fetch <url> <dest> [label]
# label 非空即显示进度。后台启动下载，前台轮询目标文件大小并报进度。
fetch() {
  local url="$1" dest="$2" label="${3:-}"
  if have curl; then
    [ -n "$label" ] && info "下载 $label：开始（国内源，断点不续，失败自动换源）"
    local part="$dest.part" pid rc cur last=0 total=0
    rm -f "$part" 2>/dev/null || true
    curl -fSL --retry 2 --connect-timeout 20 --max-time 900 -o "$part" "$url" 2>>"$LOG_FILE" &
    pid=$!
    # 尽力拿 Content-Length：HEAD 请求，失败就当未知大小（只报字节数）。
    total="$(curl -fsSIL --connect-timeout 10 --max-time 25 "$url" 2>/dev/null \
      | tr -d '\r' | awk 'tolower($1)=="content-length:"{v=$2} END{print v+0}')"
    [ "$total" -gt 0 ] || total=0
    _progress_bucket=-1
    while kill -0 "$pid" 2>/dev/null; do
      cur="$(stat -c %s "$part" 2>/dev/null || printf 0)"
      [ -n "$label" ] && report_progress "$label" "$cur" "$total" 0
      last="$cur"
      sleep 0.7
    done
    wait "$pid"; rc=$?
    cur="$(stat -c %s "$part" 2>/dev/null || printf "$last")"
    if [ -n "$label" ] && [ "$rc" -eq 0 ]; then
      # 收尾报 100%（没拿到总长时用最终大小当分母，显示满格）。
      report_progress "$label" "$cur" "$([ "$total" -gt 0 ] && printf '%s' "$total" || printf '%s' "$cur")" 1
    fi
    if [ "$rc" -eq 0 ] && [ -f "$part" ]; then
      mv "$part" "$dest" || return 1
      return 0
    fi
    rm -f "$part" 2>/dev/null || true
    return "${rc:-1}"
  elif have wget; then
    [ -n "$label" ] && info "下载 $label：开始（wget）"
    wget -q -T 30 -t 2 -O "$dest" "$url" 2>>"$LOG_FILE"
  else
    return 1
  fi
}

# 校验下载产物的 sha256：期望值取自同镜像的 SHASUMS256.txt。
# 拿不到清单时降级为「仅信 HTTPS 来源」并明确告警（不阻断下载）。
verify_sha256() {
  local file="$1" name="$2" mirror="$3" version="$4" manifest dest
  have sha256sum || { info "无 sha256sum，跳过校验（仅信 HTTPS 来源）"; return 0; }
  dest="$RUNTIME_DIR/SHASUMS256.$name.txt"
  manifest="$(fetch "$mirror/$version/SHASUMS256.txt" "$dest" \
    && grep -E "^[0-9a-f]{64}[[:space:]]+\\*?$name\$" "$dest" | awk '{print $1}')" || true
  rm -f "$dest" 2>/dev/null || true
  if [ -z "$manifest" ]; then
    info "未获得 $name 的校验值，跳过校验（仅信 HTTPS 来源）"
    return 0
  fi
  local actual
  actual="$(sha256sum "$file" | awk '{print $1}')"
  if [ "$actual" = "$manifest" ]; then ok "sha256 校验通过：$name"; return 0; fi
  bad "sha256 校验失败：$name（期望 $manifest，实际 $actual）"
  return 1
}

# uname -m → 官方压缩包架构标签。
arch_label() {
  local a; a="$(uname -m 2>/dev/null || echo x86_64)"
  case "$a" in x86_64) printf 'x64' ;; aarch64|arm64) printf 'arm64' ;; *) printf '%s' "$a" ;; esac
}

# 读配置里的某个字符串值（纯 grep/sed，不依赖 node/jq）。
config_value() {
  local key="$1" v=""
  [ -f "$USER_CONFIG" ] && v="$(sed -n "s/.*\"${key}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$USER_CONFIG" | head -1)"
  [ -z "$v" ] && [ -f "$GLOBAL_CONFIG" ] && v="$(sed -n "s/.*\"${key}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$GLOBAL_CONFIG" | head -1)"
  printf '%s' "$v"
}

# 三段版本号比较：a >= b 。容忍前缀 v 与后缀（rc 等）。
version_ge3() {
  local a="$1" b="$2" av bv am an ap bm bn bp
  av="$(printf '%s' "$a" | sed -n 's/^v\{0,1\}\([0-9][0-9]*\)\.\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2 \3/p')"
  bv="$(printf '%s' "$b" | sed -n 's/^v\{0,1\}\([0-9][0-9]*\)\.\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2 \3/p')"
  [ -n "$av" ] || av="0 0 0"
  [ -n "$bv" ] || bv="0 0 0"
  read -r am an ap <<<"$av"
  read -r bm bn bp <<<"$bv"
  : "${am:=0}"; : "${an:=0}"; : "${ap:=0}"
  : "${bm:=0}"; : "${bn:=0}"; : "${bp:=0}"
  [ "$am" -gt "$bm" ] && return 0
  [ "$am" -lt "$bm" ] && return 1
  [ "$an" -gt "$bn" ] && return 0
  [ "$an" -lt "$bn" ] && return 1
  [ "$ap" -ge "$bp" ]
}

# Electron 版本：优先读包内 version 文件（纯文本、零进程开销）。
# 不能只信 `electron --version`：当 ELECTRON_RUN_AS_NODE=1 被上层 Electron
# 继承时，它报的是内捆 Node 版本（实测 45.3.0 被报成 v22.x），会误判为缺失
# 而白白触发一次约 180MB 的重复下载。故用 env -u 显式清掉该变量。
electron_version() {
  local bin="$1" vf v=""
  vf="${bin%/*}/version"
  [ -f "$vf" ] && v="$(head -1 "$vf" 2>/dev/null || true)"
  [ -z "$v" ] && v="$(env -u ELECTRON_RUN_AS_NODE "$bin" --version 2>/dev/null || true)"
  case "$v" in v*) ;; *) [ -n "$v" ] && v="v$v" ;; esac
  case "$v" in v*.*.*) ;; *) [ -n "$v" ] && v="$v.0" ;; esac
  printf '%s' "$v"
}

node_version() {
  local bin="$1" v
  v="$("$bin" --version 2>/dev/null || true)"
  case "$v" in v*) ;; *) [ -n "$v" ] && v="v$v" ;; esac
  case "$v" in v*.*.*) ;; *) [ -n "$v" ] && v="$v.0" ;; esac
  printf '%s' "$v"
}

# 桌面壳可能发布一个名为 dsh 的 shim（exec electron 壳目录）。它与真内核
# 同名且常排在 PATH 最前，拿它跑 plugin 命令等于再拉起一个壳。判据取
# 「文件很小 + 含 electron」同时成立，避免误伤真内核的 bin.js。
is_shell_shim() {
  local f="${1:-}" size
  [ -n "$f" ] && [ -f "$f" ] || return 1
  size="$(wc -c <"$f" 2>/dev/null || echo 0)"
  [ "${size:-0}" -lt 4096 ] || return 1
  grep -q 'electron' "$f" 2>/dev/null
}

# 定位可执行文件：配置值 → PATH → 候选绝对路径。
locate() {
  local configured="$1" name="$2"; shift 2
  if [ -n "$configured" ] && [ -x "$configured" ] && ! is_shell_shim "$configured"; then
    printf '%s' "$configured"; return 0
  fi
  if have "$name"; then
    local p; p="$(command -v "$name" 2>/dev/null || true)"
    if [ -n "$p" ] && ! is_shell_shim "$p"; then printf '%s' "$p"; return 0; fi
  fi
  local c
  for c in "$@"; do
    if [ -x "$c" ] && ! is_shell_shim "$c"; then printf '%s' "$c"; return 0; fi
  done
  return 1
}

# ── 检测结果 ────────────────────────────────────────────────────────────
NODE_BIN=""; ELECTRON_BIN=""; DSH_BIN=""

# 成功印记：三项都已就绪时记下绝对路径，下次启动零探测直接复用。
load_marker() {
  [ -f "$MARKER" ] || return 1
  local e n d
  e="$(sed -n 's/^electron=//p' "$MARKER" | head -1)"
  n="$(sed -n 's/^node=//p' "$MARKER" | head -1)"
  d="$(sed -n 's/^dsh=//p' "$MARKER" | head -1)"
  [ -x "$e" ] && [ -x "$n" ] && [ -x "$d" ] || return 1
  NODE_BIN="$n"; ELECTRON_BIN="$e"; DSH_BIN="$d"
  return 0
}

save_marker() {
  mkdir -p "$USER_HOME_DIR" 2>/dev/null || true
  {
    printf 'electron=%s\n' "$ELECTRON_BIN"
    printf 'node=%s\n' "$NODE_BIN"
    printf 'dsh=%s\n' "$DSH_BIN"
  } >"$MARKER" 2>/dev/null || true
}

detect() {
  if load_marker; then
    info "命中就绪印记：$MARKER"
    return 0
  fi
  local cfg_electron cfg_dsh cfg_nodebin node_dir
  cfg_electron="$(config_value electron || true)"
  cfg_dsh="$(config_value systemDsh || true)"
  cfg_nodebin="$(config_value nodeBinDir || true)"

  NODE_BIN="$(locate "${cfg_nodebin:+$cfg_nodebin/node}" node \
    /usr/local/bin/node /usr/bin/node /usr/local/nodejs/bin/node \
    /usr/local/node/bin/node /snap/bin/node \
    /opt/node/bin/node /opt/nodejs/bin/node /opt/node-*/bin/node /opt/node*/bin/node \
    /opt/apps/*/files/bin/node /opt/*/bin/node \
    /home/linuxbrew/.linuxbrew/bin/node \
    "${HOME}/.nvm/versions/node/"*/bin/node \
    "${HOME}/.fnm/node-versions/"*/installation/bin/node \
    "${HOME}/.volta/bin/node" \
    "${HOME}/.asdf/installs/nodejs/"*/bin/node "${HOME}/.asdf/shims/node" \
    "${HOME}/.local/bin/node" \
    "$RUNTIME_DIR"/node-*/bin/node || true)"

  ELECTRON_BIN="$(locate "$cfg_electron" electron \
    /usr/bin/electron /usr/local/bin/electron /usr/lib/electron/electron \
    /opt/electron/electron /opt/electron*/electron /opt/*/electron \
    /opt/apps/*/files/bin/electron /snap/bin/electron /usr/share/electron/electron \
    "${HOME}/.local/bin/electron" "${HOME}/.local/share/electron/"*/electron \
    "${HOME}/.nvm/versions/node/"*/lib/node_modules/electron/dist/electron \
    "$RUNTIME_DIR"/electron-*/electron || true)"
  # 私有目录可能同时躺着多版：挑版本号最大的，别让字典序靠前的旧版被选中。
  if [ -n "$ELECTRON_BIN" ]; then
    local e_best="" e_ver="" ec ev
    for ec in "$RUNTIME_DIR"/electron-*/electron; do
      [ -x "$ec" ] || continue
      ev="$(electron_version "$ec")"
      if [ -z "$e_best" ] || version_ge3 "$ev" "$e_ver"; then e_best="$ec"; e_ver="$ev"; fi
    done
    if [ -n "$e_best" ] && version_ge3 "$e_ver" "$(electron_version "$ELECTRON_BIN")"; then
      ELECTRON_BIN="$e_best"
    fi
  fi

  # dsh 优先在 Node 同目录找：npm -g 装完就在那儿。
  node_dir=""
  [ -n "$NODE_BIN" ] && node_dir="${NODE_BIN%/*}"
  DSH_BIN="$(locate "$cfg_dsh" dsh \
    ${node_dir:+"$node_dir/dsh"} \
    "$RUNTIME_DIR/npm-global/bin/dsh" \
    /usr/local/bin/dsh /usr/bin/dsh /usr/local/nodejs/bin/dsh \
    /opt/nodejs/bin/dsh /opt/node/bin/dsh /opt/*/bin/dsh /snap/bin/dsh \
    "${HOME}/.local/bin/dsh" "${HOME}/.local/share/pnpm/dsh" \
    "${HOME}/.nvm/versions/node/"*/bin/dsh \
    "${HOME}/.volta/bin/dsh" "${HOME}/.asdf/shims/dsh" || true)"

  # 已装但只找到入口脚本（lib/bin.js）也要认。
  if [ -z "$DSH_BIN" ]; then
    local candidate
    for candidate in \
      "$RUNTIME_DIR/npm-global/lib/node_modules/@deepseek-ai/dsh/lib/bin.js" \
      ${node_dir:+"${node_dir%/bin}/lib/node_modules/@deepseek-ai/dsh/lib/bin.js"} \
      /usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js \
      /usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js; do
      [ -f "$candidate" ] && { DSH_BIN="$candidate"; break; }
    done
  fi
}

report() {
  log "运行时检测："
  if [ -n "$NODE_BIN" ]; then
    local v; v="$(node_version "$NODE_BIN")"
    if version_ge3 "$v" "$NODE_MIN"; then ok "Node      $v   $NODE_BIN"
    else bad "Node      $v   $NODE_BIN  (需要 ≥ $NODE_MIN)"; NODE_BIN=""; fi
  else
    bad "Node      未找到  (需要 ≥ $NODE_MIN)"
  fi

  if [ -n "$ELECTRON_BIN" ]; then
    local v; v="$(electron_version "$ELECTRON_BIN")"
    if version_ge3 "$v" "$ELECTRON_MIN"; then ok "Electron  $v   $ELECTRON_BIN"
    else bad "Electron  $v   $ELECTRON_BIN  (需要 ≥ $ELECTRON_MIN)"; ELECTRON_BIN=""; fi
  else
    bad "Electron  未找到  (需要 ≥ $ELECTRON_MIN)"
  fi

  if [ -n "$DSH_BIN" ]; then ok "dsh 内核   $DSH_BIN"
  else bad "dsh 内核   未找到  (需要能运行的任意版本)"; fi
  log ""
}

missing() {
  local m=""
  [ -z "$NODE_BIN" ] && m="$m node"
  [ -z "$ELECTRON_BIN" ] && m="$m electron"
  [ -z "$DSH_BIN" ] && m="$m dsh"
  printf '%s' "${m# }"
}

# ── 安装：Node ──────────────────────────────────────────────────────────
install_node() {
  log "下载 Node $NODE_WANT（国内镜像优先）…"
  mkdir -p "$RUNTIME_DIR" || return 1
  local arch file dest mirror url ok_mirror=""
  arch="$(arch_label)"
  file="node-${NODE_WANT}-linux-${arch}.tar.gz"
  dest="$RUNTIME_DIR/$file"
  for mirror in "${NODE_MIRRORS[@]}"; do
    url="$mirror/$NODE_WANT/$file"
    info "$url"
    rm -f "$dest" 2>/dev/null || true
    if fetch "$url" "$dest" "Node $NODE_WANT" && verify_sha256 "$dest" "$file" "$mirror" "$NODE_WANT"; then
      ok_mirror="$mirror"; break
    fi
    bad "该镜像失败或校验未过，换备用源"
  done
  [ -n "$ok_mirror" ] && [ -f "$dest" ] || { bad "所有 Node 镜像均下载失败"; return 1; }

  if ! have tar; then bad "缺少 tar，无法解压"; return 1; fi
  tar -xzf "$dest" -C "$RUNTIME_DIR" || { bad "Node 解压失败"; return 1; }
  rm -f "$dest" 2>/dev/null || true
  NODE_BIN="$RUNTIME_DIR/node-${NODE_WANT}-linux-${arch}/bin/node"
  chmod +x "$NODE_BIN" 2>/dev/null || true
  local v; v="$(node_version "$NODE_BIN")"
  if ! version_ge3 "$v" "$NODE_MIN"; then
    bad "下载到的 Node 版本不达标：$v（需要 ≥ $NODE_MIN）"; return 1
  fi
  ok "Node 已就位：$v  $NODE_BIN"
  return 0
}

# ── 安装：Electron ──────────────────────────────────────────────────────
install_electron() {
  log "下载 Electron $ELECTRON_WANT（约 180MB，国内镜像优先）…"
  if ! have unzip; then bad "缺少 unzip，无法解压 Electron（请 apt install unzip）"; return 1; fi
  mkdir -p "$RUNTIME_DIR" || return 1
  local arch file dest mirror url ok_mirror=""
  arch="$(arch_label)"
  file="electron-${ELECTRON_WANT}-linux-${arch}.zip"
  dest="$RUNTIME_DIR/$file"
  for mirror in "${ELECTRON_MIRRORS[@]}"; do
    url="$mirror/$ELECTRON_WANT/$file"
    info "$url"
    rm -f "$dest" 2>/dev/null || true
    if fetch "$url" "$dest" "Electron $ELECTRON_WANT" && verify_sha256 "$dest" "$file" "$mirror" "$ELECTRON_WANT"; then
      ok_mirror="$mirror"; break
    fi
    bad "该镜像失败或校验未过，换备用源"
  done
  [ -n "$ok_mirror" ] && [ -f "$dest" ] || { bad "所有 Electron 镜像均下载失败"; return 1; }

  local target="$RUNTIME_DIR/electron-${ELECTRON_WANT}"
  mkdir -p "$target" || return 1
  unzip -q -o "$dest" -d "$target" || { bad "Electron 解压失败"; return 1; }
  rm -f "$dest" 2>/dev/null || true
  ELECTRON_BIN="$target/electron"
  chmod +x "$ELECTRON_BIN" 2>/dev/null || true
  local v; v="$(electron_version "$ELECTRON_BIN")"
  if ! version_ge3 "$v" "$ELECTRON_MIN"; then
    bad "下载到的 Electron 版本不达标：$v（需要 ≥ $ELECTRON_MIN）"; return 1
  fi
  ok "Electron 已就位：$v  $ELECTRON_BIN"
  return 0
}

# 让自举下来的 Node 排在 PATH 最前：npm / dsh / pnpm 的首行都是
# #!/usr/bin/env node，靠 PATH 找解释器。PATH 上若有旧 node（UOS 自带 10.x），
# Node 24 的 npm 11 会被旧解释器启动而立刻失败。
# 注意：NODE_BIN 可能是 ~/.local/bin/node 这样的软链，必须解析到真实路径，
# 否则会把 ~/.local/bin（里面可能有断链的 npm）顶到 PATH 首位。
use_node_bin_on_path() {
  [ -n "$NODE_BIN" ] || return 0
  local real_node node_dir
  real_node="$(readlink -f "$NODE_BIN" 2>/dev/null || printf '%s' "$NODE_BIN")"
  node_dir="${real_node%/*}"
  if [ "${PATH%%:*}" != "$node_dir" ]; then PATH="$node_dir:$PATH"; fi
  export PATH
  DSH_NODE_BIN="$node_dir"; export DSH_NODE_BIN
}

# 选出「安装 dsh 要用的 npm」，回显绝对路径；失败返回 1。
#
# 道理很简单：dsh 是 npm 包（@deepseek-ai/dsh），它和 npm 都靠
# `#!/usr/bin/env node` 启动。若 node 是本脚本自动下载的（落在 $RUNTIME_DIR），
# 就必须用「这个 node 同目录自带的 npm」来装最新版 dsh——既保证 npm 跑在
# 达标版本的 node 上（内核需 ≥22.24），也保证装出的 dsh 运行时能复用它。
# 自动下载的 node 若缺自带 npm，说明 node 安装不完整：此时绝不退化到系统
# npm（它可能绑定系统的旧 node，装出来的 dsh 直接跑不起来），而是直接失败。
# 系统自带 node（不在 $RUNTIME_DIR）则允许退到 PATH 里的 npm。
select_npm_bin() {
  local node_bin="${1:-$NODE_BIN}" runtime="${2:-$RUNTIME_DIR}"
  [ -n "$node_bin" ] || return 1
  # 解析 node 真实路径：NODE_BIN 可能是 ~/.local/bin/node 软链，其同目录的
  # npm 往往是断链；真实 runtime/bin 下才有配套的 npm。
  local real_node node_dir npm_bin
  real_node="$(readlink -f "$node_bin" 2>/dev/null || printf '%s' "$node_bin")"
  node_dir="${real_node%/*}"
  npm_bin="$node_dir/npm"
  if [ -x "$npm_bin" ]; then printf '%s' "$npm_bin"; return 0; fi
  case "$real_node" in
    "$runtime"/*) return 1 ;;   # 自动下载的 node 缺 npm = 安装不完整，不 fallback
  esac
  npm_bin="$(command -v npm 2>/dev/null || true)"
  [ -n "$npm_bin" ] && { printf '%s' "$npm_bin"; return 0; }
  return 1
}

# 从当前生效的 dsh 入口反推它所属的 npm prefix（真实目录）。
# 关键：机器可能存在多份 @deepseek-ai/dsh（首次自举装进 node-vX，
# 后来 update-dsh 装进 npm-global）。更新必须落在「壳实际在用」的那份，
# 否则会出现「检测到新版 → 提示更新成功 → 重启后版本没变」。
resolve_dsh_prefix() {
  local bin="${1:-}" real prefix
  [ -n "$bin" ] || return 1
  real="$(readlink -f "$bin" 2>/dev/null || printf '%s' "$bin")"
  case "$real" in
    */lib/node_modules/@deepseek-ai/dsh/*|*/lib/node_modules/@deepseek-ai/dsh)
      prefix="${real%%/lib/node_modules/@deepseek-ai/dsh*}"
      ;;
    */node_modules/@deepseek-ai/dsh/*|*/node_modules/@deepseek-ai/dsh)
      prefix="${real%%/node_modules/@deepseek-ai/dsh*}"
      ;;
    *) return 1 ;;
  esac
  [ -n "$prefix" ] && [ "$prefix" != "$real" ] && { printf '%s' "$prefix"; return 0; }
  return 1
}

# ── 安装：dsh 内核（系统内核模式下不会走到这里）────────────────────────
# 固定装到 $RUNTIME_DIR/npm-global，绝不写系统目录、不需要 root。
# 入口为 $RUNTIME_DIR/npm-global/bin/dsh，src/runtime-detect.js 的
# kernelBinFromDsh() 第一条候选正好能从它推到 lib/bin.js。
install_dsh() {
  local prefix="${1:-$RUNTIME_DIR/npm-global}"
  log "安装 dsh 内核（npm 国内源，装到 $prefix）…"
  [ -n "$NODE_BIN" ] || { bad "需要先有 Node"; return 1; }
  use_node_bin_on_path

  local npm_bin logf rc
  mkdir -p "$prefix" || return 1
  # 必须用「自动下载的 node 自带的 npm」装最新版 dsh，绝不退化到系统 npm。
  npm_bin="$(select_npm_bin "$NODE_BIN" "$RUNTIME_DIR")" || {
    bad "无法定位与 Node 配套的 npm（node=$NODE_BIN）；自动下载的 Node 应自带 npm，请检查其安装是否完整"
    return 1
  }
  ok "用 Node 配套的 npm 安装 dsh：$npm_bin"

  logf="$RUNTIME_DIR/npm-install-dsh.log"
  : >"$logf" 2>/dev/null || true
  if ! "$npm_bin" --version >>"$logf" 2>&1; then
    bad "npm 无法运行（PATH 首位：${PATH%%:*}）；详见 $logf"
    return 1
  fi
  info "npm 安装日志：$logf"
  # 实时转发 npm 输出：tty 下能看到 npm 自己的进度条；非 tty 也按行进日志。
  # npm 依赖下载可能几十秒到几分钟，必须让用户看到"在动"而不是干等。
  local started; started="$(date +%s)"
  info "正在安装 @deepseek-ai/dsh@latest（下载依赖中，可能几十秒）…"
  # 显式允许内核必需的原生模块脚本（node-pty/koffi/protobufjs 等），
  # 不依赖用户 ~/.npmrc 里是否恰好配过 allow-scripts——新用户首次自举同样要能用。
  "$npm_bin" install --global --prefix "$prefix" --registry "$NPM_REGISTRY" \
    --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs \
    --progress=true @deepseek-ai/dsh@latest 2>&1 | tee -a "$logf" >&2
  rc=${PIPESTATUS[0]}
  info "dsh 安装命令结束，用时 $(( $(date '+%s') - started )) 秒"
  if [ "$rc" -ne 0 ]; then
    bad "npm 安装 dsh 失败（退出码 $rc），最后 15 行："
    tail -n 15 "$logf" 2>/dev/null | sed 's/^/    | /' >>"$LOG_FILE" 2>/dev/null || true
    [ "$VERBOSE" -eq 1 ] && tail -n 15 "$logf" 2>/dev/null | sed 's/^/    | /'
    return 1
  fi
  if [ -x "$prefix/bin/dsh" ]; then DSH_BIN="$prefix/bin/dsh"
  elif [ -f "$prefix/lib/node_modules/@deepseek-ai/dsh/lib/bin.js" ]; then
    DSH_BIN="$prefix/lib/node_modules/@deepseek-ai/dsh/lib/bin.js"
  else
    bad "npm 报成功但找不到 dsh 入口"; return 1
  fi
  ok "dsh 已装到 $DSH_BIN"
  return 0
}

# ── 写回用户覆盖份配置 ─────────────────────────────────────────────────
# 把自动下载的运行时命令软链到 ~/.local/bin，让系统里其它程序也能用上
# node/npm/npx/pnpm/pnpx/corepack/dsh。要点：
#   - 只链「指向本壳 runtime」的目标；已存在同名命令但不是本壳软链的不碰；
#   - 每条写入 manifest，卸载时据此精确删除（见 postrm）；
#   - 幂等：重复调用只会刷新本壳建的软链，不乱动用户文件。
link_runtime_to_local_bin() {
  mkdir -p "$LOCAL_BIN" 2>/dev/null || { bad "无法创建 $LOCAL_BIN"; return 1; }

  local node_bin="${NODE_BIN:-}"
  [ -n "$node_bin" ] && [ -x "$node_bin" ] || node_bin="$(ls -d "$RUNTIME_DIR"/node-*/bin/node 2>/dev/null | sort -V | tail -1)"
  [ -n "$node_bin" ] || { info "未找到自动下载的 node，跳过软链。"; return 0; }
  # 解析到真实 node 目录：若 node_bin 是 ~/.local/bin/node 软链，其同目录的
  # npm/dsh 可能是断链，绝不能拿它们当建链源。
  local real_node node_dir
  real_node="$(readlink -f "$node_bin" 2>/dev/null || printf '%s' "$node_bin")"
  node_dir="${real_node%/*}"

  # 收集 (链接名 -> 目标) 对。dsh 优先用当前生效的 DSH_BIN，
  # 否则按 npm-global → node 同目录顺序找，避免 ~/.local/bin/dsh 指向旧副本。
  local pairs=""
  local name target
  for name in node npm npx pnpm pnpx corepack; do
    target="$node_dir/$name"
    [ -e "$target" ] && pairs="$pairs $name:$target"
  done
  local dsh_target="${DSH_BIN:-}"
  if [ -z "$dsh_target" ] || [ ! -e "$dsh_target" ]; then
    dsh_target=""
    for dsh_target in \
    "$RUNTIME_DIR/npm-global/bin/dsh" \
    "$RUNTIME_DIR/npm-global/lib/node_modules/@deepseek-ai/dsh/lib/bin.js" \
    "$node_dir/dsh"; do
      [ -e "$dsh_target" ] && break
    done
  fi
  if [ -n "$dsh_target" ] && [ -e "$dsh_target" ]; then
    pairs="$pairs dsh:$dsh_target"
  fi

  local tmp="${LINKS_MANIFEST}.tmp" made=0
  : >"$tmp" 2>/dev/null || true
  for pair in $pairs; do
    name="${pair%%:*}"; target="${pair#*:}"
    # 建链目标统一解析成真实绝对路径，避免复制相对软链（如 npm 的
    # ../lib/node_modules/npm/bin/npm-cli.js）到 ~/.local/bin 后变断链。
    local real_target; real_target="$(readlink -f "$target" 2>/dev/null || printf '%s' "$target")"
    target="$real_target"
    local link="$LOCAL_BIN/$name"
    if [ -L "$link" ]; then
      # 软链：断链一律重建；指向本壳 runtime 的重建；指向别处的有效软链保留。
      if [ -e "$link" ]; then
        local cur; cur="$(readlink -f "$link" 2>/dev/null || true)"
        case "$cur" in
          "$RUNTIME_DIR"/*) : ;;
          *) info "跳过 $name：$LOCAL_BIN/$name 指向 $cur（非本壳创建）。"; continue ;;
        esac
      fi
    elif [ -e "$link" ]; then
      info "跳过 $name：$LOCAL_BIN/$name 已存在真实文件（非本壳创建）。"; continue
    fi
    ln -sfn "$target" "$link" 2>/dev/null || { bad "软链失败：$link -> $target"; continue; }
    printf '%s\t%s\n' "$name" "$target" >>"$tmp"
    made=$((made + 1))
  done
  mv "$tmp" "$LINKS_MANIFEST" 2>/dev/null || true
  ok "已把 $made 个运行时命令软链到 $LOCAL_BIN（记录于 $LINKS_MANIFEST）"
  return 0
}

# ── 写回用户覆盖份配置 ─────────────────────────────────────────────────
# 底子：用户份已有则继承，否则复制全局份（保留全部字段与 _comment 说明）。
# 改动前备份为 config.json.bak-bootstrap（cp -n：首次备份不被后续覆盖）。
writeback() {
  mkdir -p "$USER_CONFIG_DIR" || return 1
  local tmp="$USER_CONFIG_DIR/.config.json.bootstrap.$$"
  if [ -f "$USER_CONFIG" ]; then
    cp -n "$USER_CONFIG" "$USER_CONFIG.bak-bootstrap" 2>/dev/null || true
    cp "$USER_CONFIG" "$tmp" || return 1
  else
    cp "$GLOBAL_CONFIG" "$tmp" 2>/dev/null || { bad "找不到全局配置：$GLOBAL_CONFIG"; return 1; }
  fi

  # sed 定点替换，保留格式与注释字段；若用户份是「只含少量键的片段」导致
  # 键不存在，则在有 Node 时用 Node 做一次规范插入（仍不依赖 jq）。
  set_kv() {
    local key="$1" value="$2" esc
    esc="$(printf '%s' "$value" | sed 's/[&/\\]/\\&/g')"
    if grep -q "\"${key}\"" "$tmp" 2>/dev/null; then
      sed -i "s|\"${key}\"[[:space:]]*:[[:space:]]*\"[^\"]*\"|\"${key}\": \"${esc}\"|" "$tmp"
    elif [ -n "$NODE_BIN" ]; then
      "$NODE_BIN" -e '
        const fs = require("fs")
        const [file, key, value] = process.argv.slice(1)
        const cfg = JSON.parse(fs.readFileSync(file, "utf8"))
        cfg.launcher = cfg.launcher || {}
        cfg.launcher[key] = value
        fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n")
      ' "$tmp" "$key" "$value" 2>>"$LOG_FILE"
    else
      info "配置缺少键 $key，且无可用 Node 插入，已跳过"
    fi
  }

  [ -n "$ELECTRON_BIN" ] && set_kv electron "$ELECTRON_BIN"
  [ -n "$NODE_BIN" ] && set_kv nodeBinDir "${NODE_BIN%/*}"
  if [ -n "$DSH_BIN" ]; then
    case "$DSH_BIN" in
      */bin.js) : ;;
      *) DSH_BIN="$(command -v "$DSH_BIN" 2>/dev/null || printf '%s' "$DSH_BIN")" ;;
    esac
    set_kv systemDsh "$DSH_BIN"
  fi
  mv "$tmp" "$USER_CONFIG" || { bad "写回配置失败"; return 1; }
  ok "已写回用户配置：$USER_CONFIG（备份：$USER_CONFIG.bak-bootstrap）"
  return 0
}

# ── 主流程 ─────────────────────────────────────────────────────────────
cmd="${1:-check}"
case "$cmd" in
  --postinst)
    VERBOSE=0
    LOG_FILE="$USER_HOME_DIR/bootstrap-postinst.log"
    : >"$LOG_FILE" 2>/dev/null || true
    if [ "${DSH_NO_POSTINST_DOWNLOAD:-}" = "1" ]; then
      log "DSH_NO_POSTINST_DOWNLOAD=1，跳过后台预下载。"
      exit 0
    fi
    cmd="install"
    ;;
esac

# 在可见终端里跑 install：桌面启动器双击时没有终端，下载进度只能进日志，
# 用户看到的就是「卡住」。这里在真的需要下载时弹一个系统终端窗口，让
# 进度条、百分比、npm 输出都在窗口里可见。复用需求文档既定的终端降级链。
# 只包装「确实需要下载」的情形；运行时已就绪时零弹窗、零等待。
visible_install() {
  detect
  if [ -z "$(missing)" ]; then
    ok "全部就绪，无需下载（无需打开下载窗口）。"
    return 0
  fi

  # 有图形显示才弹窗；SSH / 无 DISPLAY / 强制关闭时退化为前台 install。
  if [ "${DSH_NO_VISIBLE_TERMINAL:-}" = "1" ] \
     || { [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; }; then
    info "无图形显示或已禁用可见终端，前台下载（进度见日志：$LOG_FILE）。"
    bash "$SCRIPT_PATH" install
    return $?
  fi

  local term="" t
  for t in deepin-terminal x-terminal-emulator gnome-terminal konsole xfce4-terminal; do
    if command -v "$t" >/dev/null 2>&1; then term="$t"; break; fi
  done
  if [ -z "$term" ]; then
    info "未找到可用终端模拟器，前台下载（进度见日志：$LOG_FILE）。"
    bash "$SCRIPT_PATH" install
    return $?
  fi

  # 完成标记：终端里 install 结束后写它，外层据此判断下载完成并继续启动。
  local done="$RUNTIME_DIR/.visible-install.done"
  rm -f "$done" 2>/dev/null || true
  local inner="bash '$SCRIPT_PATH' install; rc=\$?; printf '%s' \"\$rc\" >'$done'; exit \$rc"
  info "在 $term 中打开下载窗口（进度在终端里可见）…"
  case "$term" in
    # deepin-terminal 不认 GNOME 的 `-- cmd` 形式，用它自己的 -C/--run-script；
    # --keep-open 让命令跑完后窗口留着，进度和结果用户都看得见。
    deepin-terminal) "$term" -C "$inner" --keep-open >/dev/null 2>&1 & ;;
    konsole)         "$term" -e bash -lc "$inner" >/dev/null 2>&1 & ;;
    xfce4-terminal)  "$term" -e "bash -lc '$inner'" >/dev/null 2>&1 & ;;
    # x-terminal-emulator 在 Deepin 上常是 deepin-terminal 的别名，同样按 -C 传；
    # 若其背后是 gnome-terminal，-C 不被识别，故先探测其真实身份。
    x-terminal-emulator)
      local xte_target; xte_target="$(readlink -f "$(command -v x-terminal-emulator)" 2>/dev/null || true)"
      case "$xte_target" in
        *deepin*) "$term" -C "$inner" --keep-open >/dev/null 2>&1 & ;;
        *)        "$term" -- bash -lc "$inner" >/dev/null 2>&1 & ;;
      esac
      ;;
    *)               "$term" -- bash -lc "$inner" >/dev/null 2>&1 & ;;
  esac

  # 轮询标记，最多等 15 分钟（Electron 180MB 慢网留足余量）。
  local waited=0 rc=0
  while [ "$waited" -lt 900 ] && [ ! -f "$done" ]; do
    sleep 2
    waited=$((waited + 2))
  done
  if [ -f "$done" ]; then
    rc="$(cat "$done" 2>/dev/null || printf 0)"
    rm -f "$done" 2>/dev/null || true
    return "$rc"
  fi
  bad "下载窗口在 ${waited}s 内未返回完成标记，继续启动以避免永久卡住；进度见 $LOG_FILE"
  return 1
}

case "$cmd" in
  visible-install)
    # 静默模式（无 stderr tty），进度写日志；窗口里另起的子 bash 是 tty，显示实时进度。
    visible_install
    exit $?
    ;;
  check)
    detect
    report
    m="$(missing)"
    if [ -z "$m" ]; then ok "全部就绪。"; exit 0; fi
    bad "缺失：$m"
    info "补齐命令：bash $SCRIPT_DIR/bootstrap.sh install"
    exit 1
    ;;

  update-dsh)
    # 强制重装最新版内核（国内源），用于「检查内核版本→发现新版→用户同意」流程。
    # 必须更新「壳实际在用」的那份内核：配置里的 systemDsh 优先，其次印记里的路径，
    # 反推出 npm prefix 就地更新；仅当该 prefix 不可写时才退回私有 npm-global
    # 并由 writeback 把配置切到新路径。失败直接返回非零，由主进程提示用户。
    log "更新 dsh 内核到最新版（国内源）…"
    detect
    if [ -z "$NODE_BIN" ]; then
      bad "未找到 Node，无法更新内核；请先运行 bootstrap.sh install"
      exit 1
    fi
    active_dsh="$(config_value systemDsh || true)"
    [ -n "$active_dsh" ] || active_dsh="$DSH_BIN"
    target_prefix="$(resolve_dsh_prefix "$active_dsh" || true)"
    if [ -n "$target_prefix" ] && [ -w "$target_prefix" ]; then
      info "就地更新已启用内核：$active_dsh（prefix=$target_prefix）"
      install_dsh "$target_prefix" || { bad "内核更新失败，详见 $LOG_FILE"; exit 1; }
    else
      if [ -n "$target_prefix" ]; then
        info "已启用内核所在目录不可写：$target_prefix，改更新到私有目录并切换配置"
      fi
      install_dsh || { bad "内核更新失败，详见 $LOG_FILE"; exit 1; }
    fi
    detect
    report
    writeback || { bad "配置写回失败"; exit 1; }
    save_marker
    link_runtime_to_local_bin || info "软链到 $LOCAL_BIN 未完全成功，不影响壳启动。"
    ok "dsh 内核已更新到最新版。"
    exit 0
    ;;

  install|run)
    detect
    report
    m="$(missing)"
    if [ -z "$m" ]; then
      ok "全部就绪，无需下载。"
      # 印记丢失但运行时还在时，顺手补一次写回，保证配置与探测一致。
      if [ ! -f "$MARKER" ]; then writeback || true; save_marker; fi
      # 老版本升级上来时运行时已就绪但还没有软链/manifest，这里补建。
      if [ ! -f "$LINKS_MANIFEST" ]; then link_runtime_to_local_bin || true; fi
      if [ "$cmd" = "run" ]; then exec "$NODE_BIN" "$SHELL_DIR/tools/launch.js"; fi
      exit 0
    fi

    mkdir -p "$RUNTIME_DIR" 2>/dev/null || true
    # mkdir 原子互斥：postinst 后台任务与用户双击启动器可能同时进来，
    # 拿不到锁说明对方已在装，直接退出即可，避免争抢 .partial 产物。
    if ! mkdir "$LOCK_DIR" 2>/dev/null; then
      info "已有安装进程在下载（锁：$LOCK_DIR），本次跳过。"
      exit 0
    fi
    trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT INT TERM

    require_basics || exit 1
    bad "开始补齐缺失项：$m"
    failed=0
    case "$m" in *node*)     install_node     || failed=1 ;; esac
    case "$m" in *electron*) install_electron || failed=1 ;; esac
    # dsh 依赖 Node，故放在 Node 就绪之后再试。
    case "$m" in *dsh*)      install_dsh      || failed=1 ;; esac

    log ""
    if [ "$failed" -ne 0 ]; then
      bad "有项目未能就绪，请检查网络后重试：bash $SCRIPT_DIR/bootstrap.sh install"
      exit 1
    fi
    detect
    report
    writeback || { bad "配置写回失败"; exit 1; }
    save_marker
    link_runtime_to_local_bin || info "软链到 ~/.local/bin 未完全成功，不影响壳启动。"
    ok "运行时自举完成。日志：$LOG_FILE"

    # 运行时就绪后顺手补默认插件（dsh 已可用）；失败只告警不阻塞。
    if [ -f "$SCRIPT_DIR/install-plugins.sh" ]; then
      bash "$SCRIPT_DIR/install-plugins.sh" || info "插件补装未完全成功，不影响壳启动。"
    fi

    if [ "$cmd" = "run" ]; then exec "$NODE_BIN" "$SHELL_DIR/tools/launch.js"; fi
    exit 0
    ;;

  *)
    printf '用法：bootstrap.sh [check|install|run|visible-install|update-dsh|--postinst]\n' >&2
    exit 2
    ;;
esac
