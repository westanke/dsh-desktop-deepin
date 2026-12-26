# DSH Deepin/UOS Shell

面向 Deepin / UOS（并支持 Windows x64 / ARM64）的 Electron 桌面壳。本项目从零重写，不沿用旧 `dsh-desktop-deepin` 的代码——但**仓库就是旧的 `dsh-desktop-deepin`（三平台地址不变），旧代码作为历史提交保留**；源码位于 `src/`、`renderer/`，配置见 `config.json`。壳本身只负责把 DSH 内核包装成一个原生桌面应用：启动内核、加载官方 Web UI、提供托盘与右键菜单，并在 Deepin/UOS 上处理一系列系统差异。升级与自动更新见第 12.1 节，Windows 安装见第 14 节。

## 1. 定位与支持范围

- **Deepin / UOS 是第一目标平台，不是顺带支持。** 时区、终端、目录对话框、信任提示等适配都是按这两套系统实测结果设计的（见第 3 节）。
- **Linux**：Deepin / UOS / Debian 系发行版，发布 deb（amd64 + arm64）。
- **Windows**：x64 与 ARM64，发布 NSIS `.exe` 安装包（见第 14 节）。
- **不提供 macOS 安装包。**

> 界面文案（应用菜单、右键菜单、托盘、通知、启动页与错误提示）全部为中文。应用菜单见 `src/app-menu.js`，右键菜单见 `src/context-menu.js`。
>
> 任务完成通知默认开启（`config.json` 的 `notifyOnComplete: true`）。完成信号来自内核 `$events` 事件流的 `api-session/status`（running `true→false`），不再是脆弱的 DOM 文本猜测，因此不会因流式输出的帧间抖动误弹；通知正文附最后一轮回复摘要与本轮调用的工具名，同一会话 60 秒节流。原理见 `src/task-events.js`，接线见 `src/main.js` 的 `startTaskEventWatch`。不想要可改为 `false`。托盘 tooltip 仍实时显示「生成中」。

## 2. 为什么是 Electron，而不是 Tauri 2 或其它系统 WebView 壳

| 约束 | 实际情况 | 结论 |
| --- | --- | --- |
| Tauri 2 的 Linux 依赖 | 强制依赖 `libwebkit2gtk-4.1` | UOS 20 的源里只有 `4.0`，依赖装不上 |
| 系统 WebView 的 JS 引擎 | UOS 20 实测 WebKitGTK `2.38.6.0-deepin1`，不支持正则后行断言 lookbehind（`(?<=` / `(?<!)`；需 2.42+ / Safari 16.4+），而现代 DSH 前端大量使用（primitives bundle 中 `(?<=` 280 处、`(?<!` 442 处） | 插件 bundle 解析即失败，UI 报 `Failed to load plugins`；退用系统自带 WebView 也跑不动现代前端 |
| 版本碎片化 | 各发行版、各版本内置 WebView 不一致 | 行为无法统一预期 |
| 老系统基线 | UOS 20 为 glibc 2.31 / GLIBCXX_3.4.25 | 社区预编译二进制要求更高，直接跑不起来 |
| Electron 方案 | 自带 Chromium 运行时 | 把不确定性从用户系统搬进自己的包，只管分发这一份 |

代价是包体变大；处理方式是把大块运行时从 deb 里拆出去按需下载（见第 6 节），让安装包本身保持约 160KB。

这条限制同样适用于 MyGo / Wails 等基于系统 WebView 的 Go 系壳：它们编译期确实 `CGO_ENABLED=0`、可在一台机器上交叉编译三平台，但运行时仍要 dlopen 系统 WebKitGTK，在本机 2.38 上一样跑不起现代 DSH 前端——**「无 cgo 交叉编译」和「跑得动前端」是两回事**。实测依据见 `investigations/调查-MyGo壳WebKit版本硬限制-20261219.md`。

## 3. Deepin / UOS 专属坑与处理

| 现象 | 处理 |
| --- | --- |
| `/etc/timezone` 写成 `Asia/Beijing`、`PRC`、`China`、`Asia/Chongqing` 等 Chromium 不认的名字，页面时间错乱 | 映射为 `Asia/Shanghai`；显式环境变量 `TZ` 优先，无法识别的值原样透传。实现：`src/platform.js` 的 `resolveTimezone` / `TZ_ALIASES` |
| 系统没有终端模拟器 | 按 `deepin-terminal` → `x-terminal-emulator` → `gnome-terminal` → `konsole` → `xfce4-terminal` 顺序降级；五个都没有则回退后台补齐方式，不依赖可见终端。实现：`src/platform.js` 的 `pickTerminal` / `TERMINAL_CANDIDATES` |
| 没有 `zenity` / `kdialog`，原生目录选择对话框打不开 | 自动降级为浏览模式，并且**后端与客户端 surface 成对挂载**（缺一个侧栏就不渲染）；「+ 添加工作区」入口仍保留。实现：`src/platform.js` 的 `resolveDirectoryPicker` + `src/shell-patch.js` |
| 首次双击被系统问「是否信任该应用」 | 这是 Deepin/UOS 的首次运行确认，点「信任」即可，不是启动失败；后续不再询问 |

## 4. 验证环境

| 环境 | 版本信息 |
| --- | --- |
| UOS Desktop 20 Professional | 专业版 `Y2020E0001`，内核 `4.19.0-amd64-desktop`，海光 C86-3G，`x86_64`，glibc 2.31 |
| Deepin | Deepin 25 |

## 5. 界面同源与原生交互

- 页面通过 `dsh-app://app/` 加载，与官方桌面壳同源。DevTools 里看到的是壳域，而不是每换一次内核端口就变一次的 `127.0.0.1:<port>`；相对路径请求由协议层转发到内核并带上本次启动的票据。实现：`src/shell-protocol.js`。
- 原生中文右键菜单（`src/context-menu.js`）：
  - 可编辑处：撤销 / 重做 / 剪切 / 复制 / 粘贴 / 全选，按 `editFlags` 可用性置灰；
  - 选中文字（不可编辑处）：只给「复制」；
  - 无选中且不可编辑：不弹菜单。
- 全中文应用菜单栏（`src/app-menu.js`）：产品名 / 编辑 / 视图 / 窗口及全部子项，覆盖 Electron 默认的英文菜单。
- **图标全统一**（`src/app-icon.js`）：桌面图标、任务栏图标、开始菜单图标、托盘图标、窗口图标、通知图标全部来自同一个 SVG 源 `resources/icon.svg`，由它导出 16/24/32/48/64/128/256 七种尺寸 PNG（`resources/icons/`），没有第二套图、也没有空图标：
  - 托盘用 32px、窗口/通知用 256px（运行时从 `/opt/dsh-deepin-shell/resources/` 读取）；
  - deb 安装时把同一批图标写进 `/usr/share/icons/hicolor/<尺寸>/apps/dsh-deepin-shell.png` 与 `scalable/apps/`，桌面项 `Icon=dsh-deepin-shell` 由此解析，因此启动器 / 任务栏 / 菜单显示的是同一张图。

## 6. 轻量安装包与按需下载

### 6.1 包里只有壳代码

deb 安装包约 **160KB**，只含壳代码与配置。运行时组件按需下载，不随包分发：

| 组件 | 量级 |
| --- | --- |
| Electron（自带 Chromium） | 约 364MB（下载约 180MB） |
| Node | 约 25MB |
| DSH 内核 | 约 30MB |

### 6.2 postinst 后台预下载

安装时 `postinst` 以后台方式、以安装用户身份预下载缺失组件，装完即可用。不需要时可在安装前设置环境变量 `DSH_NO_POSTINST_DOWNLOAD=1` 跳过。预下载日志：`~/.dsh-desktop/bootstrap-postinst.log`。

### 6.3 下载耗时预期

| 缺失情况 | 下载量 | 预期耗时 |
| --- | --- | --- |
| 只缺 Node | 约 25MB | 十几秒 |
| 只缺内核 | 约 30MB | 几十秒 |
| 只缺 Electron | 约 180MB | 几分钟（最常见） |
| 三者都缺 | 约 235MB | 几分钟 |

下载只发生一次，后续启动直接复用。

### 6.4 国内源

| 组件 | 主源 | 备源 |
| --- | --- | --- |
| Node | `npmmirror.com/mirrors/node` | `mirrors.huaweicloud.com/nodejs` |
| Electron | `npmmirror.com/mirrors/electron` | `huaweicloud` 镜像 |
| DSH 内核 | `registry.npmmirror.com` | — |

## 7. 开箱自带的四个插件

首次启动（以及每次升级）自动补齐；已安装的不覆盖用户现有版本，升级后缺失的会补回。

| 插件 | npm 包名 | 作用 |
| --- | --- | --- |
| IM | `@xmanrui/dsh-im` | 9 个 IM 通道 |
| 市场 | `dshmarket` | 可视化市场 |
| 远程桥接 | `dsh-remote-bridge` | 远程桥接 |
| 全能面板 | `dsh-armory` | Skill / MCP / Expert / Plugin 统一面板 |

决策逻辑：`src/plugins.js`；期望清单也写在 `config.json` 的 `plugins` 段。

## 8. 启动过程可见

窗口先出现，内核在后面启动，全程显示进度，不是先卡住再整页跳出：

- 阶段文案（正在准备 / 正在启动内核 / 正在等待就绪 / 就绪 / 失败）由主进程原地改文本，计时与日志跨阶段连续；
- 内核输出脱敏后按 **120ms 批量推送**，避免每条日志一次 IPC；
- 实现位于 `src/loading-page.js`，页面侧接口为 `window.__dshStage()` 与 `window.__dshLog()`；页面模板见 `renderer/loading.html`。

## 9. 运行契约

- **端口系统分配**：向系统申请空闲端口，不固定使用 `19387`，避免与用户自己启动的内核冲突；就绪判定以真实 HTTP 应答为准，不把「端口开着」当就绪（`src/kernel-process.js`、`src/readiness.js`）。
- **系统内核模式**：使用系统里可用的 `dsh` 作为内核（可用 `launcher.systemDsh` 指定），不另下载 bundled 版本，也不锁内核版本（`src/runtime-detect.js`）。
- **内核探测容错**：`launcher.systemDsh` 若指向的路径不存在（升级/清理后残留的旧绝对路径），不会让启动卡死在「未找到内核」——自动降级到 PATH 与常见目录（`~/.local/bin`、私有 runtime 的 `node-*/bin`、`npm-global/bin` 等）探测，并在启动日志里提示配置项已失效。探测内核版本时会把 `nodeBinDir` 注入 PATH，避免桌面启动器的干净 PATH 下 `#!/usr/bin/env node` 软链脚本因找不到 node 而误报「无法运行」。
- **内核自动补齐**：系统里没有可用 dsh 时，启动前会跑一次 `bootstrap.sh visible-install` 补齐内核，而不是直接抛「未找到内核」。已装的不覆盖。
- **下载进度可见**：Node / Electron 下载显示实时百分比（终端里 `\r` 原地刷新，日志里每 5% 一行）；dsh 与插件的 npm 安装实时转发输出并计时。真正需要下载时，`visible-install` 会按 `deepin-terminal → x-terminal-emulator → gnome-terminal → konsole → xfce4-terminal` 弹一个**可见终端窗口**显示进度，外层等完成标记再启动；运行时已就绪时零弹窗、无图形显示时自动降级为前台下载（进度进日志）。装包后的 `postinst` 后台预下载仍保持静默。不依赖 Python。**deepin-terminal 专用**：它不认 GNOME 的 `-- bash -lc` 参数（会弹空窗口），必须用 `-C/--run-script` 传脚本并加 `--keep-open` 让窗口执行后保留，进度才看得见；`x-terminal-emulator` 若软链到 deepin-terminal 同样走 `-C`。
- **运行时软链到 `~/.local/bin`**：运行时就绪后把 `node`/`npm`/`npx`/`pnpm`/`pnpx`/`corepack`/`dsh` 软链到 `~/.local/bin`，让系统里其它程序也能用；只链指向本壳 runtime 的目标，不覆盖用户已有的同名命令，并把建的链记录在 `~/.dsh-desktop/.local-bin-links`。
- **卸载清理**：`remove`/`purge` 时按 manifest 精确删除本壳建的软链（校验目标仍指向本壳 runtime，不误删用户改指向的）与本壳下载的 runtime；`upgrade` 一律不删。会话、凭据、用户覆盖配置保留。
- **`~` 展开**：配置里的路径字段支持 `~` 展开为 `$HOME`，相对路径锚定到壳根目录（`src/config.js` 的 `PATH_FIELDS`）。
- 内核以独立进程组启动，退出时连同它派生的工作进程一起回收，不留孤儿；意外退出按指数退避重启，超出滚动窗口次数后展示错误页。

## 10. 两个已处理的坑

### 10.1 侧栏「+ 添加工作区」消失

**原因**：Linux 上无 `zenity` / `kdialog` 时，目录选择器从内核的自动实现降级为浏览模式，但只挂了 Host 后端，没挂客户端 surface。一个目录选择器由两个 Loader entry 组成：

- 后端：`@deepseek-ai/dsh-host-directory-picker-browse`（提供 `ctx.directoryPicker`）；
- 客户端 surface：`@deepseek-ai/dsh-client-ui-directory-picker-browse`（占用 `sidebar.workspaces.directoryFlow` / `conversation.hero.workspace.directoryFlow` 槽位）。

只挂后端时槽位无占位者，「+ 添加工作区」与新会话页目录流都不渲染。正确处理是**禁用 auto 行 + 成对插入两行**，代码见 `src/shell-patch.js`。

若旧版本生成的补丁只有后端行，可手工把 `~/.local/share/dsh-deepin-shell/data-shell/shell.patch.yml`（即配置 `launcher.userDataDir` 对应目录）改为：

```yaml
- id: 'directory-picker'
  name: '@deepseek-ai/dsh-host-directory-picker-auto'
  disabled: true
- insert:
    - id: 'shell-directory-picker'
      name: '@deepseek-ai/dsh-host-directory-picker-browse'
    - id: 'shell-directory-picker-surface'
      name: '@deepseek-ai/dsh-client-ui-directory-picker-browse'
```

### 10.2 界面越用越卡

**原因**：旧版注入脚本为判断内核是否正在生成内容，读取页面上每个元素的 `textContent`；而 `textContent` 每次都把整棵子树重新拼一遍，一次判断等于「元素数 × 文本量」。1.1 万元素的长会话里一次判断 34–50ms，流式输出每秒触发十几次，吃掉约 40% 主线程。

**处理**：只遍历文本节点、跳过 `script`/`style` 等不渲染的节点，并用 `MutationObserver` 只重查变动子树、缓存命中的文本节点。单次判断降到 2.9ms（约 14.6×），长任务从 16 次降到 1 次。实现见 `src/dom-observer.js`。

## 11. 环境要求

| 项 | 要求 |
| --- | --- |
| Electron | ≥ 33 |
| Node | ≥ 22.24（内核使用 `zlib.createZstdDecompress`，更早起不来） |
| DSH 内核 | 任意可运行版本，不锁版本；探测到能跑的即用 |

运行时探测见 `src/runtime-detect.js`。

## 12. 安装、启动与配置

```bash
# 开发启动（package.json 的 start 脚本）
npm start                 # 等价于 node tools/launch.js

# 构建 deb（package.json 的 build:deb 脚本）
npm run build:deb         # 等价于 bash tools/build-deb.sh

# 跑单元测试
npm test                  # node --test tests/*.test.js
```

deb 安装完成后从应用菜单启动；首次双击若被问「是否信任该应用」选信任（见第 3 节）。

配置分两层：

1. 随包只读的全局配置：`config.json`；
2. 每用户覆盖份：`~/.config/dsh-deepin-shell/config.json`，只写要改的键即可，未写的段继承全局。

改配置不需要动代码。常用键：

| 键 | 含义 |
| --- | --- |
| `launcher.electron` | Electron 二进制路径，留空自动检测 |
| `launcher.systemDsh` | 系统 `dsh` 路径；留空自动检测，指向的路径失效时自动降级到常见位置（启动日志会提示） |
| `launcher.nodeBinDir` | 系统 Node 的 bin 目录，留空自动检测并加入 PATH |
| `launcher.userDataDir` | Electron userData 目录，默认 `~/.local/share/dsh-deepin-shell/data-shell` |
| `launcher.telemetryMode` | 传给内核的 `DSH_TELEMETRY_MODE`，默认 `DISABLED` |
| `kernel.homeSubdir` | `DSH_HOME` 位置，默认 `~/.dsh` |
| `kernel.profile` | 内核 profile，桌面模式用 `web` |
| `kernel.noOpen` | `true` 表示不让内核自开浏览器，由壳加载页面 |
| `kernel.directoryPicker` | `auto` / `native` / `browse` |
| `kernel.exitPolicy` | `ask-always` / `ask-if-busy` / `never` |
| `lan.enabled` | 是否开启局域网入口，默认 `false` |
| `lan.host` | `auto` 自动选首个私有 IPv4，或填本机具体私有 IPv4 / 唯一本地 IPv6 |
| `lan.port` | `same` 与内核共用动态端口（被占则退到独立端口），或填固定端口号 |

所有 `_comment` 开头的字段会被忽略。

### 12.1 与旧项目 dsh-desktop-deepin 的关系 / 升级 / 自动更新

本仓库的 **github / gitee / atomgit 三个远端都叫 `dsh-desktop-deepin`**（地址不变），但代码已经是这个从零重写的新壳——旧代码作为历史提交保留。因此：

- **它取代旧项目**：旧 `deepseek-harness-desktop` 包（v0.2.x）停止维护，新壳 deb 的包名是 `dsh-deepin-shell`，但声明了 `Provides/Replaces/Conflicts: deepseek-harness-desktop`。
- **旧桌面能平滑升级到新版**：装了旧包的用户直接 `sudo apt install ./dsh-deepin-shell_<版本>_amd64.deb`，apt 会把旧包当作被替换，会话、配置与凭据（`~/.dsh`、`~/.dsh-desktop`）保留。
- **自动更新（检查 + 下载 + 拉起安装器）**：应用菜单和托盘都有「检查更新」，按 `config.json` 的 `updates.providers`（国内优先 Gitee → GitHub → AtomGit）依次查这三个仓库的 Release；发现比当前新的版本就下载 deb 到 `~/.dsh-desktop/updates/`，然后**直接拉起系统图形包安装器**（Deepin/UOS 的「软件包安装器」`deepin-deb-installer`、Debian/Ubuntu 的 `gdebi`），等价于用户自己双击那个 deb 文件：密码在系统授权弹窗里输入，不用开终端敲命令。系统里没有图形安装器时退到 `pkexec`（同样是 polkit 弹密码框），再不行才把 `sudo apt install "<绝对路径>"` 复制到剪贴板。装完壳会盯着系统里的包版本，装好直接问要不要重启。Linux deb 形态下这是最稳的升级方式，不做 electron-updater 的原地覆盖。
- `updates.enabled` 只管**自动更新**；手动点「检查更新」永远可用，不受它影响。旧版用户覆盖份里残留的 `enabled:false`、单数 `provider`、误写的仓库名 `dsh-deepin-shell` 都会在读取时被自动补齐/纠偏，不会让更新检查永久失效或 404。
- 本地 `release/` 产物滚动保留**最新 3 个版本组**：`tools/publish-release.mjs` 上传完三平台资产后自动调用 `node tools/prune-release.mjs`；也可手工执行（加 `--dry-run` 先看将删哪些文件）。同版本的预发布测试包（如 `1.4.3~lan2`）与原版归同一组，只删能解析出版本号的普通文件。

自动更新逻辑见 `src/update.js`（纯函数 + 注入式网络/文件，可单测），安装器选择与拉起见 `src/deb-install.js`（零 Electron 依赖、可单测），接线见 `src/main.js` 的 `checkForUpdates`。

### 12.2 本地与局域网同时访问

官方内核的 `--host` 只接受一个具体本机地址、拒绝通配，绑定局域网 IP 后 `127.0.0.1` 就访问不到同一内核。本壳用**反代**实现两端同时在：内核仍绑 `127.0.0.1`（桌面端协议转发、票据链路零改动），壳给内核注入 `--trusted-host <局域网IP>`，并在该具体 IP 上反向代理 HTTP 与 WebSocket 到内核，保留原始 `Host` / `Origin` 以通过内核的 Host/Origin 信任栅栏。

在每用户覆盖份 `~/.config/dsh-deepin-shell/config.json`（Windows 为 `%APPDATA%\dsh-deepin-shell\config.json`）里开启：

```json
{ "lan": { "enabled": true, "host": "auto", "port": "same" } }
```

重启壳后，本机照旧可用，局域网设备连同一 Wi-Fi 打开托盘「复制局域网地址」给出的地址（不含 token），在登录页申请配对。由于内核网页在 `dshDesktop` 环境下隐藏了「设置 → 远程连接」和配对批准弹窗，本壳改由托盘提供「批准配对请求（配对码）」：收到请求会弹系统通知，点开后核对两端配对码一致再「允许 / 拒绝」（以 owner cookie 调内核 `remoteConnection/pairingRequests` 与 `decidePairing`）。内核日志只写地址与端口，不写 token。

**安全边界**：只绑单个具体私有地址，不绑 `0.0.0.0`；明文 HTTP，且登录后是 owner 全权限，仅限可信局域网，不要把端口映射到公网。关闭 `lan.enabled` 即完全回到本地回环。

## 13. 源码结构

| 路径 | 职责 |
| --- | --- |
| `src/main.js` | 主进程编排；唯一依赖 Electron 的模块 |
| `src/config.js` | 配置读取、注释剥离、浅合并、`~` 展开 |
| `src/lan-proxy.js` | 局域网地址探测、单地址 HTTP/WS 反向代理 |
| `src/platform.js` | 时区 / 终端 / 目录选择器适配 |
| `src/update.js` | 三平台版本查询、deb 下载、升级提示文案 |
| `src/deb-install.js` | Linux 升级落地：图形包安装器选择、拉起、版本比对 |
| `src/runtime-detect.js` | Node / Electron / 内核版本探测 |
| `src/kernel-args.js` | 内核 argv、环境变量、token/origin 抓取 |
| `src/kernel-process.js` | 内核子进程、端口申请、输出订阅、进程组回收 |
| `src/readiness.js` | 基于真实 HTTP 应答的就绪判定 |
| `src/supervisor.js` | 指数退避重启策略 |
| `src/shell-protocol.js` | `dsh-app://` 协议、鉴权票据与 WS 头改写 |
| `src/context-menu.js` | 中文原生右键菜单模板 |
| `src/loading-page.js` | 启动页阶段与日志批处理 |
| `src/dom-observer.js` | 注入渲染页的忙/闲观察脚本（性能修复版） |
| `src/shell-patch.js` | 目录选择器降级补丁生成与成对挂载校验 |
| `src/plugins.js` | 四插件补齐决策 |
| `src/log-redact.js` | 日志脱敏与有界缓冲 |
| `src/preload.cjs` | 最小只读的 `window.shell` 桥 |
| `renderer/` | 启动页、错误页 |
| `tools/`、`debian/` | 启动脚本与 deb 打包脚本 |
| `tools/installer.nsi`、`tools/build-windows.mjs` | Windows NSIS 安装脚本与构建器 |
| `tools/bootstrap.ps1`、`tools/install-plugins.ps1`、`launcher.bat` | Windows 自举、插件补齐与启动器 |
| `src/platform.js`（win 分支） | Windows 路径 / PATH 分隔符 / 时区适配 |
| `tests/core.test.js`、`tests/platform-windows.test.js` | 纯函数与平台适配单元测试 |

> **工程约定与调查**：最高约定见 [`CONSTITUTION.md`](CONSTITUTION.md)（原则 / 约束 / 治理），
> agent 可执行细节见 [`AGENTS.md`](AGENTS.md)（命令 / 目录地图 / 红线）。历次调查报告放在
> [`investigations/`](investigations/) 子目录，**不纳入 git 管理**；它们是历史记录，不是当前指令。

## 14. Windows 安装包（x64 / ARM64）

从 v1.1 起提供真正的 Windows `.exe` 安装包，两个架构：

| 文件 | 适用 |
| --- | --- |
| `dsh-deepin-shell-<版本>-win-x64-setup.exe` | 64 位 Intel/AMD Windows |
| `dsh-deepin-shell-<版本>-win-arm64-setup.exe` | ARM64 Windows（Surface / 骁龙本等） |

**安装**：双击exe → 选安装目录（默认 `%LOCALAPPDATA%\Programs\dsh-deepin-shell`，**不需要管理员**）→ 桌面与开始菜单自动建快捷方式。安装末尾会后台预下载运行时（国内源、静默、失败不阻断）；不想预下载可在安装前设环境变量 `DSH_NO_PREDOWNLOAD=1`。

**运行时**：与 Linux 同源——安装包只有约 190 KB，不含 Node / Electron / dsh 内核。首次启动（或安装末尾）由 `tools/bootstrap.ps1` 从国内源下载到 `%LOCALAPPDATA%\dsh-deepin-shell\runtime`：

| 组件 | 版本 | 来源 |
| --- | --- | --- |
| Node | v24.24.0 | npmmirror，备用华为云 |
| Electron | v45.3.0 | npmmirror，备用华为云 |
| dsh 内核 | 最新可用 | registry.npmmirror.com |

架构由包内 `.arch` 标记固定（x64 包只下 x64 运行时，ARM64 包只下 ARM64），避免 WoW64 场景自动检测选错。配置写回 `%APPDATA%\dsh-deepin-shell\config.json`，数据目录 `%LOCALAPPDATA%\dsh-deepin-shell\`，用户会话仍在 `%USERPROFILE%\.dsh`。

**卸载**：控制面板「应用和功能」或开始菜单「卸载」。只删本壳的安装目录、运行时与配置，保留 `%USERPROFILE%\.dsh` 里的会话与凭据。

**状态栏说明**：Windows 无 zenity/kdialog 概念，目录选择器固定走浏览模式；时区交给系统，不读 `/etc/timezone`。这些分支在 `src/platform.js`，由 `tests/platform-windows.test.js` 覆盖。

> 构建（维护者）：在 Linux 上 `apt-get download nsis nsis-common` 解包到 `.scratch/nsis-pkg`，再 `NSIS_ROOT=<该目录> node tools/build-windows.mjs`。NSIS 打包器是 x86 stub，产出的 exe 通吃 x64 / ARM64。

## 15. 检查 dsh 内核更新

应用菜单与托盘都有「检查内核更新」入口（与「检查更新」分开：后者更新的是壳自身的 deb/exe，**本节更新的是 dsh 内核 npm 包**）。点击后：

1. 从**国内源** `registry.npmmirror.com/@deepseek-ai/dsh/latest` 查最新版本；
2. 与本地内核版本精确比较（支持 `0.3.0-rc.2 → rc.3` 这类预发布递增；正式版 > rc > beta > alpha，不会把 rc 后缀抹掉误判）；
3. 无新版提示「已是最新」；有新版弹窗说明「当前版本 → 新版本」并提示「更新需重启内核，进行中的任务会中断」；
4. 用户点「更新」→ 停当前内核 → 用国内源 `npm install -g @deepseek-ai/dsh@latest` 装到私有目录 → 重载配置 → 自动重启内核生效；点「稍后」则不动。

只在用户点击时联网，不做后台轮询。全程国内源（与运行时自举同源），失败有明确提示且会尝试把内核重新拉起，不会让用户停在无内核状态。安装时显式带 `--allow-scripts` 允许 node-pty/koffi 等原生模块脚本，不依赖用户 npmrc。核心逻辑见 `src/kernel-update.js`，菜单接线见 `src/main.js` 的 `checkKernelUpdate`。

**更新落点与校验**：本机可能存在多份 `@deepseek-ai/dsh`（首次自举装进 `node-vX`，后续更新装进 `npm-global`）。`bootstrap.sh update-dsh` 会从配置 `systemDsh` 反推实际在用的 npm prefix 并就地更新，避免「检测到新版、提示更新成功、重启后仍是旧版」；主进程改为异步执行（不阻塞 GUI），安装后重读版本并核对是否真的达到最新版，再等内核重启完成才报成功。更新全程输出追加到 `~/.dsh-desktop/kernel-update.log`（Windows 为安装根 `dsh.log`），失败弹窗会给出日志路径。

## 16. 托盘「开机启动」开关

托盘右键菜单提供「开机启动」勾选项：勾选即开启，取消即关闭，状态随当前系统配置显示。

- Linux / Deepin / UOS：写删 `~/.config/autostart/dsh-deepin-shell.desktop`（XDG autostart，Exec 指向 `/usr/bin/dsh-deepin-shell` 或包内启动包装脚本，不需要 root）。
- Windows：写删 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 的「DeepSeek Harness 桌面壳」值，指向静默启动器 `launcher.vbs`（无黑框）。

写入失败会回滚勾选状态并弹窗提示原因。逻辑见 `src/autostart.js` 与 `src/tray-menu.js`。

## 17. Windows 启动链路与任务栏图标修复

- **PATH 补齐（IL5VIJ）**：开机启动链传入的 PATH 可能只含私有 node 目录，导致 `powershell.exe` / `taskkill.exe` 按名字启动 ENOENT。`launcher.bat`、`tools/launch.js` 与内核更新子进程都会补齐 `%SystemRoot%\System32`、`%SystemRoot%\System32\WindowsPowerShell\v1.0` 等系统目录；`src/win-system.js` 的 `systemBin()` 直接解析系统命令绝对路径（含 `System32\WindowsPowerShell\v1.0\powershell.exe`）。
- **任务栏图标（IL5VP5）**：`src/main.js` 在显示 UI 前调用 `app.setAppUserModelId('dsh-deepin-shell')`，安装器用 `tools/set-shortcut-appid.ps1` 给桌面/开始菜单快捷方式写入相同的 `System.AppUserModel.ID`，任务栏按钮因此使用 `app.ico` 而非通用 Electron/WScript 图标。
