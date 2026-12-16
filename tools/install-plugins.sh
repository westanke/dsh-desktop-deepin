#!/usr/bin/env bash
# 默认插件补齐：首次启动与每次 deb 升级后，把四个社区插件装齐。
#
# 用法：
#   bash tools/install-plugins.sh            补装缺失的（幂等）
#   bash tools/install-plugins.sh check      只查询不安装：有缺失打印包名并 exit 1
#   bash tools/install-plugins.sh force      无视已装状态，全部重装
#
# 设计：
#   - 调用内核 plugin 管理器：dsh plugin --profile <profile> add <包名>
#     （--profile 必须跟在 plugin 后面；写成 `dsh --profile web plugin ...` 是错的）
#   - `dsh plugin add` 底层是 pnpm，不认 --registry，故用 npm_config_registry
#     环境变量把国内源传下去（实测传 --registry 会报 unknown option）
#   - 标记文件 ~/.dsh-desktop/.plugins-ok 记录「本壳版本下插件已齐」；
#     版本取自壳 package.json，升级后版本变化 → 重新查漏补缺
#   - 已装的不覆盖版本；单个插件失败只告警，脚本永远 exit 0，不阻断启动
#
# 环境变量：
#   DSH_PLUGIN_PROFILE / DSH_PROFILE   覆盖 kernel profile（默认读 config.json，兜底 web）
#   DSH_BIN                            显式指定内核可执行文件
#   DSH_PLUGIN_DRYRUN=1                只打印将执行的安装命令，不真正安装
#
set -uo pipefail

SCRIPT_PATH="${BASH_SOURCE[0]}"
SCRIPT_DIR="${SCRIPT_PATH%/*}"
[ "$SCRIPT_DIR" = "$SCRIPT_PATH" ] && SCRIPT_DIR="."
SHELL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MODE="${1:-}"
NPM_REGISTRY="https://registry.npmmirror.com"
MARKER="${HOME}/.dsh-desktop/.plugins-ok"
LOG_FILE="${HOME}/.dsh-desktop/plugins.log"
mkdir -p "${HOME}/.dsh-desktop" 2>/dev/null || true
: >"$LOG_FILE" 2>/dev/null || true

say()  { printf '%s\n' "$*"; }
ok()   { printf '  [OK]   %s\n' "$*"; }
bad()  { printf '  [FAIL] %s\n' "$*"; }
info() { printf '  ·      %s\n' "$*"; }
log()  { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG_FILE" 2>/dev/null || true; }
have() { command -v "$1" >/dev/null 2>&1; }

# 注意：check 模式的 stdout 会被调用方 $(...) 捕获，只能输出缺失包名；
# 因此所有过程信息在 check 模式下都走 stderr，或只在非 check 模式打印。
emit() { [ "$MODE" = "check" ] || say "$@"; }
emit_ok() { [ "$MODE" = "check" ] || ok "$@"; }
emit_bad() { [ "$MODE" = "check" ] || bad "$@"; }
emit_info() { [ "$MODE" = "check" ] || info "$@"; }

# ── profile ─────────────────────────────────────────────────────────────
cfg_value() {
  local key="$1" v=""
  [ -f "$USER_CONFIG_FILE" ] && v="$(sed -n "s/.*\"${key}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$USER_CONFIG_FILE" | head -1)"
  [ -z "$v" ] && [ -f "$SHELL_DIR/config.json" ] && v="$(sed -n "s/.*\"${key}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$SHELL_DIR/config.json" | head -1)"
  printf '%s' "$v"
}
USER_CONFIG_FILE="${HOME}/.config/dsh-deepin-shell/config.json"

PROFILE="${DSH_PLUGIN_PROFILE:-${DSH_PROFILE:-}}"
[ -n "$PROFILE" ] || PROFILE="$(cfg_value profile)"
[ -n "$PROFILE" ] || PROFILE="web"

# ── PATH 自救 ───────────────────────────────────────────────────────────
# postinst 经 runuser 调用时 PATH 很精简，node/npm/pnpm/corepack 会一起落空。
# 只追加到末尾，不抢用户已有命令的优先级；故意不补 ~/.local/bin（那里可能
# 躺着与真内核同名的桌面壳 shim）。
ensure_node_bin_on_path() {
  local d
  for d in "${DSH_NODE_BIN:-}" "${HOME}/.dsh-desktop/runtime/node-"*/bin \
           /usr/local/bin /usr/bin /usr/local/nodejs/bin /usr/local/node/bin \
           /opt/nodejs/bin /opt/node/bin /snap/bin "${HOME}/.local/share/pnpm"; do
    [ -n "$d" ] || continue
    { [ -x "$d/node" ] || [ -x "$d/pnpm" ] || [ -x "$d/npm" ]; } || continue
    case ":$PATH:" in *":$d:"*) ;; *) PATH="$PATH:$d" ;; esac
  done
  export PATH
}
ensure_node_bin_on_path

# ── 找真内核（跳过同名桌面壳 shim）─────────────────────────────────────
is_shell_shim() {
  local f="${1:-}" size
  [ -n "$f" ] && [ -f "$f" ] || return 1
  size="$(wc -c <"$f" 2>/dev/null || echo 0)"
  [ "${size:-0}" -lt 4096 ] || return 1
  grep -q 'electron' "$f" 2>/dev/null
}

DSH_BIN_ENV="${DSH_BIN:-}"
DSH_BIN=""
for c in "$DSH_BIN_ENV" "$(command -v dsh 2>/dev/null || true)" \
         "$(cfg_value systemDsh)" \
         "${HOME}/.dsh-desktop/runtime/npm-global/bin/dsh" \
         "${HOME}/.dsh-desktop/runtime/npm-global/lib/node_modules/@deepseek-ai/dsh/lib/bin.js" \
         "${HOME}/.dsh-desktop/runtime/node-"*/bin/dsh \
         "${HOME}/.dsh-desktop/runtime/node-"*/lib/node_modules/@deepseek-ai/dsh/lib/bin.js \
         /usr/local/bin/dsh /usr/bin/dsh /usr/local/nodejs/bin/dsh \
         /opt/nodejs/bin/dsh /opt/node/bin/dsh \
         "${HOME}/.nvm/versions/node/"*/bin/dsh \
         "${HOME}/.volta/bin/dsh" "${HOME}/.asdf/shims/dsh" \
         "${HOME}/.local/share/pnpm/dsh"; do
  [ -n "$c" ] || continue
  if [ -x "$c" ] || [ -f "$c" ]; then
    if ! is_shell_shim "$c"; then DSH_BIN="$c"; break; fi
  fi
done

if [ -z "$DSH_BIN" ]; then
  # 没有内核：check 视为「未知，不打扰」；安装模式也静默退出（bootstrap 装完会再触发）。
  emit_info "未找到 dsh 内核，跳过默认插件补齐（内核就绪后会再触发）。"
  exit 0
fi

# ── 标记文件快路径 ─────────────────────────────────────────────────────
# 正常启动且标记版本与当前壳版本一致 → 零开销返回，不必每次拉起 pnpm 查 list。
# 首次启动 / 升级（版本变化）/ force 才进入下面的查漏补缺。
CURRENT_VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
  "$SHELL_DIR/package.json" 2>/dev/null | head -1)"
MARKER_VERSION=""
[ -f "$MARKER" ] && MARKER_VERSION="$(head -1 "$MARKER" 2>/dev/null || true)"

if [ "$MODE" != "force" ] && [ "$MODE" != "check" ] \
   && [ -n "$CURRENT_VERSION" ] && [ "$MARKER_VERSION" = "$CURRENT_VERSION" ]; then
  emit_info "标记版本 $MARKER_VERSION 与当前一致，插件已齐，跳过检查。"
  exit 0
fi

# ── 默认插件清单（npm 真实包名）─────────────────────────────────────────
# @xmanrui/dsh-im 是 scoped 包；dshmarket 无连字符，别写成 dsh-market。
PLUGINS=("@xmanrui/dsh-im" dsh-remote-bridge dsh-armory dshmarket)

# 已装清单：一次查询，循环里查子串（含 scoped 包去掉 scope 的短名）。
LIST_OUT="$("$DSH_BIN" plugin --profile "$PROFILE" list 2>/dev/null || true)"
installed() {
  local pkg="$1" short="${1##*/}"
  printf '%s' "$LIST_OUT" | grep -q "$pkg" && return 0
  printf '%s' "$LIST_OUT" | grep -q "$short" && return 0
  return 1
}

if [ "$MODE" = "check" ]; then
  miss=""
  for pkg in "${PLUGINS[@]}"; do installed "$pkg" || miss="$miss $pkg"; done
  if [ -n "$miss" ]; then printf '%s\n' "${miss# }"; exit 1; fi
  exit 0
fi

# ── 确保 pnpm 可用 ─────────────────────────────────────────────────────
# 顺序：PATH 已有 → 与 dsh/node 同目录 → corepack 启用（显式走国内镜像）→
# npm 用户级安装（--prefix ~/.local，不碰系统目录、不需要 root）。
PNPM_BIN=""
ensure_pnpm() {
  local p ndir npm_bin corepack_bin
  p="$(command -v pnpm 2>/dev/null || true)"
  if [ -n "$p" ]; then PNPM_BIN="$p"; emit_info "pnpm: $p"; return 0; fi

  ndir="${DSH_BIN%/*}"
  for p in "$ndir/pnpm" "${HOME}/.dsh-desktop/runtime/node-"*/bin/pnpm \
           /usr/local/nodejs/bin/pnpm /usr/local/bin/pnpm /usr/bin/pnpm \
           /opt/nodejs/bin/pnpm /opt/node/bin/pnpm "${HOME}/.local/share/pnpm/pnpm"; do
    if [ -x "$p" ]; then
      export PATH="$(dirname "$p"):$PATH"; PNPM_BIN="$p"
      emit_info "pnpm: $p（已加入 PATH）"; return 0
    fi
  done

  corepack_bin="$(command -v corepack 2>/dev/null || true)"
  if [ -z "$corepack_bin" ] && [ -x "$ndir/corepack" ]; then corepack_bin="$ndir/corepack"; fi
  if [ -n "$corepack_bin" ]; then
    emit_info "未找到 pnpm，尝试用 corepack 启用（国内镜像）…"
    # corepack 只认 COREPACK_NPM_REGISTRY，不认 npm_config_registry。
    export COREPACK_NPM_REGISTRY="$NPM_REGISTRY"
    [ "${DSH_PLUGIN_DRYRUN:-}" = "1" ] || "$corepack_bin" enable pnpm >/dev/null 2>&1 || true
    p="$(command -v pnpm 2>/dev/null || true)"
    [ -z "$p" ] && [ -x "$ndir/pnpm" ] && { export PATH="$ndir:$PATH"; p="$ndir/pnpm"; }
    if [ -n "$p" ]; then
      emit_info "首次启用需下载 pnpm（国内镜像，通常 10~30 秒）…"
      [ "${DSH_PLUGIN_DRYRUN:-}" = "1" ] || "$p" --version >/dev/null 2>&1 || true
      PNPM_BIN="$p"; emit_ok "pnpm 已就绪：$p"; return 0
    fi
  fi

  npm_bin="$(command -v npm 2>/dev/null || true)"
  [ -z "$npm_bin" ] && [ -x "$ndir/npm" ] && npm_bin="$ndir/npm"
  if [ -n "$npm_bin" ] && [ -x "$npm_bin" ]; then
    emit_info "改为用户级安装 pnpm（~/.local，无需 root）…"
    if [ "${DSH_PLUGIN_DRYRUN:-}" != "1" ]; then
      "$npm_bin" install -g --prefix "$HOME/.local" pnpm --registry="$NPM_REGISTRY" >/dev/null 2>&1 || true
    fi
    if [ -x "$HOME/.local/bin/pnpm" ]; then
      export PATH="$HOME/.local/bin:$PATH"; PNPM_BIN="$HOME/.local/bin/pnpm"
      emit_ok "pnpm 已装到 $PNPM_BIN"; return 0
    fi
  fi
  return 1
}

# ── 安装模式 ───────────────────────────────────────────────────────────
emit_info "使用内核：$DSH_BIN"
emit_info "profile：$PROFILE"

if ! ensure_pnpm; then
  emit_bad "没有 pnpm 且自动安装失败——dsh plugin 依赖它，插件无法安装（不影响壳启动）。"
  exit 0
fi

emit ""
emit "════ 默认插件补齐（dsh-im / remote-bridge / armory / market）════"

fail=0
total="${#PLUGINS[@]}"
idx=0
for pkg in "${PLUGINS[@]}"; do
  idx=$((idx + 1))
  if [ "$MODE" != "force" ] && installed "$pkg"; then
    emit_ok "[$idx/$total] $pkg 已安装，跳过（不覆盖你的版本）"
    continue
  fi
  emit_info "[$idx/$total] 安装 $pkg …（下载依赖中，请稍候）"
  # 实时转发 npm/pnpm 进度到 stderr：tty 下直接可见，后台则进日志；
  # 仍保留最后 15 行用于失败诊断（写到临时文件，避免 $() 把进度吞掉）。
  local out_file="$HOME/.dsh-desktop/plugin-$pkg.install.log"
  : >"$out_file" 2>/dev/null || out_file=""
  if [ "${DSH_PLUGIN_DRYRUN:-}" = "1" ]; then
    emit_info "[dryrun] npm_config_registry=$NPM_REGISTRY $DSH_BIN plugin --profile $PROFILE add $pkg"
    rc=0
  else
    # 注意：不要把 --registry 传给 dsh plugin add（实测报 unknown option）。
    if [ -n "$out_file" ]; then
      npm_config_registry="$NPM_REGISTRY" "$DSH_BIN" plugin --profile "$PROFILE" add "$pkg" > >(tee -a "$out_file") 2>&1
      rc=${PIPESTATUS[0]}
      output="$(cat "$out_file" 2>/dev/null)"
    else
      npm_config_registry="$NPM_REGISTRY" "$DSH_BIN" plugin --profile "$PROFILE" add "$pkg"
      rc=$?
      output=""
    fi
  fi
  log "plugin add $pkg rc=$rc"
  if [ "$rc" -eq 0 ]; then
    emit_ok "[$idx/$total] $pkg 安装成功"
  else
    emit_bad "[$idx/$total] $pkg 安装失败（rc=$rc）："
    printf '%s\n' "$output" | sed 's/^/    | /' | tail -15 | while IFS= read -r line; do
      emit "$line"; log "$line"
    done
    fail=$((fail + 1))
  fi
done

if [ "$fail" -eq 0 ]; then
  emit_ok "默认插件全部就绪（profile=$PROFILE）"
  if [ -n "$CURRENT_VERSION" ]; then
    printf '%s\n' "$CURRENT_VERSION" >"$MARKER" 2>/dev/null || true
  fi
else
  emit_bad "$fail 个插件安装失败；可稍后手动执行：bash $SCRIPT_PATH force"
fi
# 失败不阻断启动：永远 0。
exit 0
