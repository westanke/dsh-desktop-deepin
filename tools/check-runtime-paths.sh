#!/usr/bin/env bash
# 校验 start-shell.sh 与 tools/bootstrap.sh 的运行时候选名单是否一致。
#
# 两处必须是同一份名单：bootstrap 负责「装」，start-shell.sh 负责「认」。
# 名单一旦漂移，bootstrap 装好的运行时 start-shell.sh 认不出，表现为
# 「下载完启动还是说缺 node」（issue #1 的近亲）。这个脚本把那份一致性
# 变成可以断言的东西，而不是靠人记得同步。
#
# 用法：bash tools/check-runtime-paths.sh
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
start="$here/../start-shell.sh"
bootstrap="$here/bootstrap.sh"
plugins="$here/install-plugins.sh"

fail=0
say_ok()   { printf '  ✅ %s\n' "$*"; }
say_bad()  { printf '  ❌ %s\n' "$*"; fail=1; }

# 版本管理器相关的模式：两处都必须出现，否则某类用户（nvm/fnm/volta/asdf）
# 的运行时在其中一处永远找不到。
patterns=(
  '.nvm/versions/node'
  '.fnm/node-versions'
  '.volta/bin'
  '.asdf/installs/nodejs'
  '.asdf/shims'
)

printf 'start-shell.sh vs bootstrap.sh 运行时候选一致性\n\n'
for p in "${patterns[@]}"; do
  in_start=$(grep -c -- "$p" "$start" 2>/dev/null || echo 0)
  in_boot=$(grep -c -- "$p" "$bootstrap" 2>/dev/null || echo 0)
  if [ "$in_start" -gt 0 ] && [ "$in_boot" -gt 0 ]; then
    say_ok "$p → 两处都有（start:$in_start boot:$in_boot）"
  else
    say_bad "$p → 缺失（start:$in_start boot:$in_boot）"
  fi
done

printf '\n内核识别（桌面壳 shim vs 真内核）\n'
# 桌面壳把「启动壳自己」的命令发布成 ~/.local/bin/dsh（src/cli-command.js），
# 与真内核同名，而 ~/.local/bin 通常排在 PATH 最前。两个脚本都必须识破它，
# 否则 install-plugins.sh 会拿壳 shim 当内核 —— 真机症状是它打印
# 「使用内核: /home/wangke/.local/bin/dsh」，与 start-shell.sh 打印的
# 「dsh : /usr/local/nodejs/bin/dsh」不一致，随后 pnpm 四层兜底全塌。
for f in "$start" "$plugins"; do
  if grep -q '^is_desktop_shell_shim() {' "$f" 2>/dev/null; then
    say_ok "$(basename "$f") 具备内核真伪判据"
  else
    say_bad "$(basename "$f") 缺少内核真伪判据（is_desktop_shell_shim）"
  fi
done

line_of() { grep -n "$2" "$1" 2>/dev/null | head -1 | cut -d: -f1; }
# PATH 兜底必须早于第一次 detect：GUI 会话（DDE 不读 ~/.bashrc）漏掉 node 的
# bin 目录，晚了 command -v pnpm/npm/corepack 已经落空，插件补装必报
# 「没有 pnpm，且自动安装失败」。
guard="$(line_of "$start" '^ensure_node_bin_on_path$')"
first_detect="$(line_of "$start" '^detect$')"
if [ -n "$guard" ] && [ -n "$first_detect" ] && [ "$guard" -lt "$first_detect" ]; then
  say_ok "PATH 兜底早于 detect（第 ${guard} 行 < 第 ${first_detect} 行）"
else
  say_bad "PATH 兜底缺失或晚于 detect（guard=${guard:-无} detect=${first_detect:-无}）"
fi

# 插件脚本必须以 start-shell.sh 探测到的内核为准。两处日志不一致的根因就是
# 这条传参缺失，而不是 PATH 顺序 —— 实测：PATH 完整的登录 shell 里，
# `command -v dsh` 同样被壳 shim 抢占。
if grep -q 'export DSH_KERNEL_BIN' "$start" 2>/dev/null \
   && grep -q 'DSH_KERNEL_BIN:-' "$plugins" 2>/dev/null; then
  say_ok "内核路径经 DSH_KERNEL_BIN 传给插件脚本"
else
  say_bad "缺少 DSH_KERNEL_BIN 传递（start-shell.sh 导出 / install-plugins.sh 消费）"
fi

printf '\nnpm 调用环境（Gitee IKSSLI：UOS 1070 arm64 装 dsh 失败）\n'
# 这一组断言钉住同一件事：**npm 必须由自举下来的那个 Node 启动，失败原因必须留下。**
# Node 官方包的 bin/npm 是 `#!/usr/bin/env node` 的 JS 脚本，按 PATH 找解释器，不是
# 用旁边那个 node。bootstrap 以前只算出 NODE_BIN 的绝对路径就 exec npm，PATH 一直
# 没动 —— UOS / Debian 10 自带的 nodejs 10.24 占着 /usr/bin/node 时，Node 24 的
# npm 11 会被 Node 10 启动并立刻失败，输出又被 `>/dev/null 2>&1` 吞掉，用户只看到
# 一句「npm 安装失败」。改掉之后这几条断言就是「别改回去」的锁。
if grep -q '^use_node_bin_on_path() {' "$bootstrap" 2>/dev/null \
   && grep -q 'PATH="\$node_dir:\$PATH"' "$bootstrap" 2>/dev/null; then
  say_ok "bootstrap.sh 把自举 Node 的目录前置进 PATH（npm 的 shebang 才找得到正确的 node）"
else
  say_bad "bootstrap.sh 缺 use_node_bin_on_path / PATH 前置（npm 可能被系统旧 Node 启动）"
fi

dsh_body="$(sed -n '/^install_dsh() {/,/^}/p' "$bootstrap" 2>/dev/null)"
if printf '%s\n' "$dsh_body" | grep -q 'use_node_bin_on_path'; then
  say_ok "install_dsh 在调用 npm 前先前置 PATH"
else
  say_bad "install_dsh 没有在调用 npm 前前置 PATH"
fi
if printf '%s\n' "$dsh_body" | grep -q 'npm-install-dsh.log'; then
  say_ok "npm 安装输出落盘（npm-install-dsh.log）"
else
  say_bad "npm 安装输出仍没有日志（失败只能靠猜）"
fi
# 只检查真正装包的那一行（`install --global`）：自检 `npm --version` 的
# `>/dev/null 2>&1` 是正当的，不该被这条断言误伤。
install_line="$(printf '%s\n' "$dsh_body" | grep -F 'install --global' | head -1)"
if printf '%s\n' "$install_line" | grep -q '>>"\$log"'; then
  say_ok "npm install 的输出写进日志（不再被 /dev/null 丢弃）"
else
  say_bad "npm install 的输出没有写进日志（失败又会只剩一句话）"
fi

# 「闪退」：双击启动时 start-shell.sh 会借终端模拟器重跑自己，bootstrap 失败 →
# err → exit 1，窗口随即关闭，用户来不及看报错。pause_before_exit 只在
# DSH_BOOTSTRAP_IN_TTY=1 且有 tty 时等回车，不拖住 postinst / 无 tty 的路径。
if grep -q '^pause_before_exit() {' "$start" 2>/dev/null \
   && grep -qE '^err\(\)[[:space:]]*\{.*pause_before_exit' "$start" 2>/dev/null; then
  say_ok "start-shell.sh 出错时留住窗口（借终端重跑失败不再「闪退」）"
else
  say_bad "start-shell.sh 缺 pause_before_exit，或 err() 没调用它（借终端重跑会闪退）"
fi
if grep -q 'npm-install-dsh.log' "$start" 2>/dev/null; then
  say_ok "start-shell.sh 的失败提示指向 npm 日志"
else
  say_bad "start-shell.sh 的失败提示没有指向 npm 日志"
fi

printf '\n包内自带内核（offline deb）\n'
# 三个消费方必须指向同一条路径：start-shell（启动）、bootstrap（自检/补装）、
# build-deb（打包时把它塞进 /opt）。任一方漂移，离线包的表现就是「装了却还在
# 联网下内核」，或者 check 报缺内核。
BUNDLED_BIN_REL='resources/kernel/node_modules/@deepseek-ai/dsh/lib/bin.js'
for f in "$start" "$bootstrap" "$plugins"; do
  if grep -qF "$BUNDLED_BIN_REL" "$f" 2>/dev/null; then
    say_ok "$(basename "$f") 认包内自带内核"
  else
    say_bad "$(basename "$f") 不认包内自带内核（只有自带内核的机器上会误报未找到 dsh）"
  fi
done
if grep -qF 'resources/kernel' "$here/build-deb.sh" 2>/dev/null; then
  say_ok "build-deb.sh 会把 resources/kernel 打进 offline 包"
else
  say_bad "build-deb.sh 不打包 resources/kernel（offline 包仍缺内核）"
fi
# 自带内核不得被回填进用户配置：它是包的一部分，卸包后就是一条死路径。
# 两个脚本都要有判据，且各自在自己的回填路径上用它（start 走 DSH_WRITE，
# bootstrap 走把 DSH_BIN 置空）。
for f in "$start" "$bootstrap"; do
  if grep -q '^is_bundled_kernel() {' "$f" 2>/dev/null; then
    say_ok "$(basename "$f") 具备自带内核判据 is_bundled_kernel"
  else
    say_bad "$(basename "$f") 缺 is_bundled_kernel（自带内核会被写死进 config）"
  fi
done
if grep -qF 'set_user_kv systemDsh "$DSH_WRITE"' "$start" 2>/dev/null \
   && grep -qF 'if is_bundled_kernel "$DSH_BIN"; then' "$bootstrap" 2>/dev/null; then
  say_ok "两处回填都跳过自带内核（不会把 /opt 路径写进用户配置）"
else
  say_bad "回填没有跳过自带内核（卸包后 config 里会留死路径）"
fi

# offline 解包后必须用「确定路径」取回结果，不能再走 locate：
# locate 的签名是 (配置值, 命令名, 候选...)，单参数调用在 set -u 下因 $2 未绑定
# 而返回空 —— 症状是「解包成功却仍去联网下载」，而离线机上下载必失败。
if grep -qF 'node-${NODE_WANT}-linux-$(arch_label)/bin/node' "$bootstrap" 2>/dev/null \
   && grep -qF 'electron-${ELECTRON_WANT}/electron' "$bootstrap" 2>/dev/null; then
  say_ok "bootstrap.sh 解包后用确定路径回填（不再单参调用 locate）"
else
  say_bad "bootstrap.sh 解包后的路径回填可能又走了 locate（解包成功仍会联网）"
fi

printf '\n默认插件清单\n'
# 本仓的发布策略：出包即纯官方内核，不预置第三方插件（官方内核自带 MCP、
# 终端、搜索/获取、子智能体等）。要改策略就把这两条断言一起改。
if grep -q '^PLUGINS=()' "$plugins" 2>/dev/null; then
  say_ok "install-plugins.sh 默认清单为空（纯官方内核）"
else
  say_bad "install-plugins.sh 预置了第三方插件（默认应为空）"
fi
if grep -q 'PLUGINS\[@\]' "$plugins" 2>/dev/null; then
  say_ok "空清单有早退保护（不会为装插件去下载 pnpm）"
else
  say_bad "空清单缺早退保护（install 会白跑 ensure_pnpm）"
fi

printf '\n内核版本下发\n'
# 在线安装路径必须按锁版本装，不能 @latest：否则同一壳版本会出现
# 「在线装新/旧、离线带另一个」的错位，而版本号看上去一样。
if grep -qF 'kernel-pin.txt' "$here/build-deb.sh" 2>/dev/null \
   && grep -qF 'kernel-pin.txt' "$bootstrap" 2>/dev/null; then
  say_ok "构建写入锁版本、bootstrap 按它安装（在线/离线同一颗内核）"
else
  say_bad "内核锁版本没有随包下发（在线路径会装 @latest，与离线包错位）"
fi

printf '\n语法检查\n'
if bash -n "$start"; then say_ok "start-shell.sh 语法通过"; else say_bad "start-shell.sh 语法错误"; fi
if bash -n "$bootstrap"; then say_ok "bootstrap.sh 语法通过"; else say_bad "bootstrap.sh 语法错误"; fi
if bash -n "$plugins"; then say_ok "install-plugins.sh 语法通过"; else say_bad "install-plugins.sh 语法错误"; fi

printf '\n'
if [ "$fail" -eq 0 ]; then printf '结论：一致 ✅\n'; else printf '结论：不一致 ❌\n'; fi
exit "$fail"
