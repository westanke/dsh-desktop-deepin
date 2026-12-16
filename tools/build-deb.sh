#!/usr/bin/env bash
# 手工用 dpkg-deb 构建「只含壳代码」的 deb（约 160KB）。
#
# 不走 electron-builder：它的职责是把 Electron 打进包，而本项目的决定是
# Electron / Node / dsh 全部按需下载到用户目录。所以包里只有纯文本壳代码、
# 桌面项、图标与维护者脚本；不含 node_modules、不含 runtime、不含 Electron。
#
# 布局：
#   /opt/dsh-deepin-shell/                 壳代码（src / renderer / tools / config.json / package.json）
#   /opt/dsh-deepin-shell/bin/dsh-deepin-shell   启动包装脚本（找 Node → exec launch.js）
#   /usr/bin/dsh-deepin-shell              → 上述包装脚本的符号链接
#   /usr/share/applications/dsh-deepin-shell.desktop
#   /usr/share/icons/hicolor/scalable/apps/dsh-deepin-shell.svg
#   DEBIAN/{control,postinst,prerm,postrm}
#
# 用法：bash tools/build-deb.sh [arch] [version]
#   arch 默认 amd64，version 默认取 package.json；
#   CI 打 tag 时传 `bash tools/build-deb.sh arm64 1.0.0`。
#   产物：release/dsh-deepin-shell_<version>_<arch>.deb
#
set -uo pipefail

SCRIPT_PATH="${BASH_SOURCE[0]}"
SCRIPT_DIR="${SCRIPT_PATH%/*}"
[ "$SCRIPT_DIR" = "$SCRIPT_PATH" ] && SCRIPT_DIR="."
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PKG_NAME="dsh-deepin-shell"
ARCH="${1:-amd64}"
OUTPUT_DIR="$ROOT/release"
# 暂存目录刻意放在 release/ 下而不是 debian/ 下：debian/ 是维护者脚本的
# 源文件目录，若把它当暂存并 rm -rf 重建，就会把源文件删掉（老项目的坑）。
STAGE="$OUTPUT_DIR/.stage"
DEB_FILE=""

err() { printf '✖ %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

[ -f "$ROOT/package.json" ] || err "找不到 package.json"
command -v dpkg-deb >/dev/null 2>&1 || err "缺少 dpkg-deb（请先装 dpkg）"

# 版本号：第二个参数优先，否则以 package.json 为准（debian/control 的 Version 会被同步覆盖）。
VERSION="${2:-$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -1)}"
[ -n "$VERSION" ] || err "无法从 package.json 读出版本号"
DEB_FILE="$OUTPUT_DIR/${PKG_NAME}_${VERSION}_${ARCH}.deb"

# ── 清空并重建暂存目录（不写 /tmp）──────────────────────────────────────
rm -rf "$STAGE" || err "无法清理暂存目录：$STAGE"
trap 'rm -rf "$STAGE" 2>/dev/null || true' EXIT
mkdir -p "$STAGE/DEBIAN" "$STAGE/opt/$PKG_NAME" "$OUTPUT_DIR" || err "创建暂存目录失败"
APP_DIR="$STAGE/opt/$PKG_NAME"

# ── 复制壳代码：只进纯文本，不进任何依赖/运行时 ─────────────────────────
say "复制壳代码…"
[ -d "$ROOT/src" ] && cp -r "$ROOT/src" "$APP_DIR/src" || err "缺少 src/"
[ -d "$ROOT/renderer" ] && cp -r "$ROOT/renderer" "$APP_DIR/renderer" || err "缺少 renderer/"
[ -d "$ROOT/tools" ] && cp -r "$ROOT/tools" "$APP_DIR/tools" || err "缺少 tools/"
# 图标随壳一起装进 /opt：运行时窗口/托盘从 <shell>/resources/ 读取（app-icon.js）。
[ -d "$ROOT/resources" ] && cp -r "$ROOT/resources" "$APP_DIR/resources" || err "缺少 resources/"
cp "$ROOT/config.json" "$APP_DIR/config.json" || err "缺少 config.json"
cp "$ROOT/package.json" "$APP_DIR/package.json" || err "缺少 package.json"

# 明确排除：测试、构建脚本自身、依赖目录、运行时缓存、版本控制。
find "$APP_DIR/src" -name '*.test.js' -delete 2>/dev/null || true
rm -f "$APP_DIR/tools/build-deb.sh" 2>/dev/null || true
rm -rf "$APP_DIR/tools/node_modules" "$APP_DIR/node_modules" "$APP_DIR/runtime" 2>/dev/null || true

# 体积守卫：确保重依赖/运行时没有被误打进包。
if find "$APP_DIR" -type d \( -name node_modules -o -name runtime -o -name .git \) 2>/dev/null | grep -q .; then
  err "暂存目录里出现了 node_modules/runtime/.git，拒绝打包"
fi

# 权限兜底：dpkg-deb --root-owner-group 只改 owner，不改 mode。
# a+rX 给普通用户可读可进，且不会给普通 .js 乱加执行位。
chmod -R a+rX "$APP_DIR" || err "修正权限失败"
chmod 0755 "$APP_DIR/tools/bootstrap.sh" "$APP_DIR/tools/install-plugins.sh" 2>/dev/null || true
chmod 0644 "$APP_DIR/config.json" "$APP_DIR/package.json" 2>/dev/null || true

# ── 启动包装脚本 ────────────────────────────────────────────────────────
# /usr/bin/dsh-deepin-shell 是指向它的符号链接。它负责在「连 Node 都没有」
# 的机器上先用纯 bash 自举脚本把 Node/Electron 装好，再 exec Node 启动器。
say "写启动包装脚本…"
mkdir -p "$APP_DIR/bin"
cat >"$APP_DIR/bin/dsh-deepin-shell" <<WRAPPER
#!/bin/sh
# dsh-deepin-shell 启动入口（由 /usr/bin/dsh-deepin-shell 软链过来）。
ROOT="/opt/$PKG_NAME"
NODE=""
if [ -n "\${DSH_NODE_BIN:-}" ] && [ -x "\$DSH_NODE_BIN/node" ]; then
  NODE="\$DSH_NODE_BIN/node"
elif command -v node >/dev/null 2>&1; then
  NODE="\$(command -v node)"
else
  for d in "\$HOME"/.dsh-desktop/runtime/node-*/bin; do
    [ -x "\$d/node" ] && { NODE="\$d/node"; break; }
  done
fi
if [ -z "\$NODE" ]; then
  # 纯 bash 自举，不需要 Node 先行；只写用户目录，不需要 root。
  bash "\$ROOT/tools/bootstrap.sh" visible-install || exit 1
  for d in "\$HOME"/.dsh-desktop/runtime/node-*/bin; do
    [ -x "\$d/node" ] && { NODE="\$d/node"; break; }
  done
fi
[ -n "\$NODE" ] || { echo "无法定位 Node，请执行：bash \$ROOT/tools/bootstrap.sh install" >&2; exit 1; }
exec "\$NODE" "\$ROOT/tools/launch.js" "\$@"
WRAPPER
chmod 0755 "$APP_DIR/bin/dsh-deepin-shell"

# ── DEBIAN 控制与维护者脚本 ─────────────────────────────────────────────
say "写 DEBIAN/…"
sed "s/^Version: .*/Version: $VERSION/" "$ROOT/debian/control" >"$STAGE/DEBIAN/control" \
  || err "缺少 debian/control"
sed -i "s/^Architecture: .*/Architecture: $ARCH/" "$STAGE/DEBIAN/control"
for f in postinst prerm postrm; do
  [ -f "$ROOT/debian/$f" ] || err "缺少 debian/$f"
  cp "$ROOT/debian/$f" "$STAGE/DEBIAN/$f"
  chmod 0755 "$STAGE/DEBIAN/$f"
done

# ── 桌面项、图标、启动链接 ──────────────────────────────────────────────
say "写桌面项与图标（单一 SVG 源导出多尺寸，桌面/任务栏/菜单统一）…"
mkdir -p "$STAGE/usr/bin" "$STAGE/usr/share/applications" \
  "$STAGE/usr/share/icons/hicolor/scalable/apps"
cp "$ROOT/resources/dsh-deepin-shell.desktop" \
  "$STAGE/usr/share/applications/dsh-deepin-shell.desktop" || err "缺少 resources/dsh-deepin-shell.desktop"
cp "$ROOT/resources/icon.svg" \
  "$STAGE/usr/share/icons/hicolor/scalable/apps/dsh-deepin-shell.svg" || err "缺少 resources/icon.svg"
chmod 0644 "$STAGE/usr/share/applications/dsh-deepin-shell.desktop" \
  "$STAGE/usr/share/icons/hicolor/scalable/apps/dsh-deepin-shell.svg"
# 各固定尺寸 PNG：任务栏/启动器/菜单在不同 DPI 下取用，全部由同一 SVG 导出。
for size in 16 24 32 48 64 128 256; do
  d="$STAGE/usr/share/icons/hicolor/${size}x${size}/apps"
  mkdir -p "$d"
  cp "$ROOT/resources/icons/icon-${size}.png" "$d/dsh-deepin-shell.png" \
    || err "缺少 resources/icons/icon-${size}.png（请先用 rsvg-convert 从 icon.svg 导出）"
  chmod 0644 "$d/dsh-deepin-shell.png"
done
ln -s "/opt/$PKG_NAME/bin/dsh-deepin-shell" "$STAGE/usr/bin/dsh-deepin-shell" \
  || err "创建 /usr/bin 启动链接失败"

# ── 打包 ────────────────────────────────────────────────────────────────
say "打包 $DEB_FILE …"
# -Zgzip：Deepin 20 / dpkg 1.19 不认识 zstd 的 control.tar.zst；gzip 是
# 所有 dpkg 版本的最小公约数，而本包才 100KB 出头，压缩率差异可忽略。
dpkg-deb --build -Zgzip --root-owner-group "$STAGE" "$DEB_FILE" || err "dpkg-deb 打包失败"

# ── 报告 ────────────────────────────────────────────────────────────────
SIZE_H="$(du -h "$DEB_FILE" | cut -f1)"
SIZE_B="$(wc -c <"$DEB_FILE" | tr -d ' ')"
say ""
say "✅ 完成：$DEB_FILE"
say "   体积：$SIZE_H（$SIZE_B 字节）"
# 期望约 160KB；超过 1MB 说明混进了不该有的东西，明确告警。
if [ "${SIZE_B:-0}" -gt 1048576 ]; then
  say "   ⚠ 体积超过 1MB，请检查是否把依赖/运行时打进包了"
fi
say ""
