#!/usr/bin/env bash
# AtomGit 自己的打包入口：不依赖 GitHub Actions，也不复用 GitHub 的 deb。
#
# 用法：
#   bash tools/package-atomgit.sh                 # 用 package.json 版本，打 amd64 + arm64
#   bash tools/package-atomgit.sh 0.2.24          # 指定版本
#   bash tools/package-atomgit.sh --skip-tests    # 跳过单元测试（只建议本地调试）
#
# CI（.gitcode/workflows/package-atomgit.yml）调用同一个脚本，保证本地与
# AtomGit runner 打出来的包完全同源。产物在 release/。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION=""
SKIP_TESTS=0
for arg in "$@"; do
  case "$arg" in
    --skip-tests) SKIP_TESTS=1 ;;
    -h|--help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    --*) echo "未知参数: $arg" >&2; exit 2 ;;
    *) VERSION="$arg" ;;
  esac
done

if [ -z "$VERSION" ]; then
  VERSION="$(node -p "require('./package.json').version")"
fi
case "$VERSION" in
  *[!0-9A-Za-z.+-]*) echo "版本号不合法: $VERSION" >&2; exit 2 ;;
esac

command -v dpkg-deb >/dev/null 2>&1 || { echo "缺少 dpkg-deb（dpkg 工具）" >&2; exit 1; }

NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
NODE_MINOR="$(node -v | sed 's/^v//' | cut -d. -f2)"
if [ "$NODE_MAJOR" -lt 24 ] || { [ "$NODE_MAJOR" -eq 24 ] && [ "$NODE_MINOR" -lt 22 ]; }; then
  echo "Node $(node -v) 低于内核地板 24.22.3" >&2
  exit 1
fi

if [ "$SKIP_TESTS" -ne 1 ]; then
  echo "== 单元测试门禁 =="
  npm test
fi

assert_deb_permissions() {
  local deb="$1"
  echo "检查 $deb 包内文件权限…"
  local bad
  bad="$(dpkg-deb -c "$deb" | awk '
    $6 !~ /^\.$|\.\/DEBIAN\// && $1 ~ /^-/ &&
    substr($1, 8, 3) != "r--" && substr($1, 8, 3) != "r-x" {print $1, $6}')"
  if [ -n "$bad" ]; then
    echo "发现其他用户不可读的文件（装到 /opt 会 EACCES）：" >&2
    echo "$bad" >&2
    exit 1
  fi
  echo "OK 包内全部文件对其他用户可读"
}

for arch in amd64 arm64; do
  echo "== 打 $arch deb（$VERSION）=="
  bash tools/build-deb.sh "$arch" "$VERSION"
  deb="release/DeepSeek-Harness-Desktop-${VERSION}-${arch}.deb"
  [ -f "$deb" ] || { echo "找不到预期产物 $deb" >&2; exit 1; }
  assert_deb_permissions "$deb"
done

echo
echo "AtomGit 打包完成："
ls -lh release/*"$VERSION"*.deb
