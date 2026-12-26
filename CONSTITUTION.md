# DSH Deepin/UOS Shell 项目宪法

本文件是本项目的最高工程约定（governing document）。它规定不可协商的原则、约束与可度量标准，
以及这些原则如何约束后续的功能开发、代码评审、发版和 AI 协作。

- 宪法是**活文档，但极少变更**。修改需要用户明确同意，并在同一提交中说明原因。
- 与具体命令、目录细节、当前任务相关的内容放 [`AGENTS.md`](AGENTS.md)；面向人的使用说明放
  [`README.md`](README.md)。宪法只保留「无论谁来做、做多久都成立」的约束。
- 每条原则都尽量写成**可验证**的陈述；「应该优雅」「尽量最佳实践」这类无法核对的空话不写入。

> 来源说明：结构参考 GitHub Spec Kit 的 `/constitution`（原则 / 约束 / 可度量标准 / 治理）与
> Linux Foundation 旗下 Agentic AI Foundation 维护的 AGENTS.md 约定（单一入口、短小、精确命令、
> 红线、活文档）。只采纳与本工程相符的部分，不照搬模板。

---

## 第一条 平台边界（不可协商）

1. **Deepin / UOS 是第一目标平台**，不是顺带支持。时区、终端模拟器、目录对话框、首次信任提示
   等适配以 UOS 20（glibc 2.31 / GLIBCXX_3.4.25）与 Deepin 25 实测为准，不得为「理论上更通用」
   而牺牲这两套系统的可用性。
2. **发布矩阵固定**：Linux 只发 deb（amd64 + arm64）；Windows 只发 NSIS `.exe`（x64 + ARM64）。
   **不提供 macOS 安装包**，也不接受要求补 macOS 产物的问题。
3. **界面与文案全中文**：应用菜单、右键菜单、托盘、通知、启动页、错误提示都必须是中文；新增
   可见文本时同步保持中文，不得引入未翻译的英文界面文案。
4. 平台差异统一收敛到 `src/platform.js` 与启动脚本（`tools/launch.js` / `tools/bootstrap.ps1`），
   业务模块不散落 `process.platform` 判断。新增平台相关行为必须有对应的平台测试。

## 第二条 技术选型冻结

1. **选 Electron，不选 Tauri 2，也不选任何基于系统 WebView 的替代桌面壳**（含 Go 系壳，如 MyGo、
   Wails、webview/webview）。理由是可测的依赖事实，不是偏好：
   - Tauri 2 在 Linux 强制依赖 `libwebkit2gtk-4.1`，而目标系统 UOS 20 的源里只有 `4.0`，装不上；
   - 即便退用系统自带的 WebKitGTK（UOS 20 实测 `2.38.6.0-deepin1`），其 JS 引擎也不支持正则后行
     断言 lookbehind（`(?<=` / `(?<!)`；需 WebKit 2.42+ / Safari 16.4+），而现代 DSH 前端大量
     使用（primitives bundle 中 `(?<=` 280 处、`(?<!` 442 处）——插件 bundle 解析即失败，UI 报
     `Failed to load plugins`。这一限制与编译期是否使用 cgo 无关：Go 系壳能 `CGO_ENABLED=0`
     交叉编译三平台，但运行时仍 dlopen 系统 WebKit，同样跑不动；
   - 系统 WebView 版本碎片化，行为无法统一预期；社区预编译二进制的 glibc/GLIBCXX 基线高于目标系统。
   Electron 自带 Chromium，把不确定性从用户系统搬进自己的包。除非目标系统 WebKit 基线整体升级且经
   实测验证，否则不重开此决策。实测依据见
   `investigations/调查-MyGo壳WebKit版本硬限制-20261219.md`。
2. **只加载官方 Web UI**：页面经 `dsh-app://app/` 协议由壳域转发到内核，请求带本次启动票据。
   不得把内核端口直接暴露成页面域名，也不得绕过协议层直连。
3. **不锁内核版本**：壳用系统里可运行的 `dsh` 作为内核（可用 `launcher.systemDsh` 指定），不下载
   bundled 版本；内核「能跑就行」。Node 与 Electron 才做最低版本校验（Node ≥ 22.24、Electron ≥ 33）。
4. 新增依赖必须是纯 JS 或已验证能在目标系统加载；引入原生模块前确认其预编译产物的 GLIBCXX /
   glibc 上限不高于目标系统。不因「社区流行」引入装不上的依赖。

## 第三条 轻量包与可预期安装

1. **deb 只含壳代码**（约 160KB）：Electron / Node / dsh 内核不进包，由用户目录下的按需下载补齐。
   任何把大块运行时塞回 deb 的改动都必须先推翻本条。
2. **下载只走国内源优先**：Node 用 npmmirror（备华为云）、Electron 用 npmmirror（备华为云）、
   dsh 内核用 `registry.npmmirror.com`。不得默认指向 `nodejs.org` / GitHub Releases /
   `registry.npmjs.org` 作为首选源。
3. **下载一次、后续零检测**：就绪后把解析出的绝对路径写回 `config.json`（备份 `.bak-bootstrap`），
   之后启动不得重复探测/下载。
4. 安装后预下载以**安装用户身份**后台执行，日志写 `~/.dsh-desktop/bootstrap-postinst.log`；
   `DSH_NO_POSTINST_DOWNLOAD=1` 可关。运行时只写 `~/.dsh-desktop/`，**不碰系统目录、不需要 root**。
5. 下载进度必须可见（终端百分比 / 日志分级）；无图形环境自动降级为前台下载，不得卡死或静默失败。

## 第四条 运行契约

1. **端口由系统分配**，不固定 19387；就绪判定以真实 HTTP 应答为准，不把「端口开着」当就绪。
2. `launcher.systemDsh` 指向的绝对路径失效时（升级/清理后残留）自动降级到 PATH 与常见目录探测，
   不得卡死在「未找到内核」；探测内核版本时把 `nodeBinDir` 注入 PATH，避免 `#!/usr/bin/env node`
   软链脚本在干净 PATH 下误报「无法运行」。
3. 系统里没有可用 dsh 时，启动前跑一次 `bootstrap.sh visible-install` 补齐，而不是直接报错。
4. **任务完成通知基于内核事件流**（`$events` 的 `api-session/status`，running `true→false`），
   不靠 DOM 文本猜测；通知附最后一轮回复摘要与工具名，同一会话 60 秒节流。可经
   `notifyOnComplete: false` 关闭。任何「优化」不得退回逐元素读 `textContent` 的整页扫描。
5. 启动页窗口先出现、内核后启动，阶段文本原地更新、计时跨阶段连续；内核输出脱敏后按 120ms
   批量推送，不逐条发 IPC。
6. **图标单一来源**：所有位置图标来自 `resources/icon.svg` 导出的七种尺寸 PNG，不得出现第二套图
   或空图标。

## 第五条 用户数据与边界（保护性约束）

1. **不覆盖用户已有内容**：插件补齐不覆盖用户已装版本；`~/.local/bin` 软链不覆盖用户已有同名命令；
   升级一律不删运行时与软链。
2. **卸载清理精确到本壳建的项**：`remove`/`purge` 时按 `~/.dsh-desktop/.local-bin-links` manifest
   删除软链，且校验目标仍指向本壳 runtime 才删；用户改指向的软链、会话、凭据、用户覆盖配置一律保留。
3. **凭据边界**：token/口令只由脚本或服务从指定凭据文件读取，模型只使用路径与安全状态；
   不得读取凭据正文、输出认证头、转储环境变量，也不得把凭据写进命令、日志、报告或包内。
4. 用户数据目录（会话、配置、凭据、插件）位于用户目录；卸载清理不得连带删除用户会话与凭据。
5. **隐私内容一律不公开（2026-12-20 用户定）**：账号、密码、真实 IP（含 IPv6）、手机号码、
   Git 令牌/配对码等隐私或凭据，**不得出现在代码、文档、图片/截图、提交信息或 Release 正文中**；
   对外一律脱敏成占位符或文档示例地址。确需本机留档放仓库根 `private/`（`.gitignore` 已拉黑，
   不纳入 git 管理）；历史万一已入库，须彻底清理 git 历史，不能只 `git rm` 了事。

## 第六条 工程纪律（可度量）

1. **版本单一来源**：版本号以 `package.json` 的 `version` 为准；`debian/control`、
   `tools/installer.nsi`、`tools/build-windows.mjs`、README 中的版本引用必须与之一致，禁止多处手改导致漂移。
2. **测试门槛**：改动必须跑 `node --test tests/*.test.js` 全绿；新增可观察行为要有回归测试，
   纯函数至少覆盖边界与反例，不能只断言「未报错」。当前基线为 94 项全过。
3. **平台对称**：改 Linux 行为必须检查 Windows 不退化，反之亦然；测试命令为
   `node --test tests/platform-windows.test.js` 等定向套件。
4. **构建产物校验**：deb 构建后核对权限（EACCES guard）与 `.arch` 标记；exe 构建后核对架构标记；
   单测通过不等于功能通过，涉及界面/启动/安装的改动按第七条补真实入口验证。
5. **仓库卫生**：构建产物（`release/*.deb` 等）、运行时、依赖、日志、`.scratch/`、
   `investigations/` 不纳入 git（见 `.gitignore`）；工作临时文件放工程内 `.scratch/`，不用 `/tmp`。
6. **调查归置**：所有调查报告放工程根 `investigations/` 子目录，**不纳入 git 管理**；文件名形如
   `调查-<主题>-<YYYYMMDD>.md`。调查报告是历史记录，不是当前指令。

## 第七条 发版与三平台

1. **单一版本口径**：`package.json` 的 `version` 是唯一来源；`debian/control`、`installer.nsi`、
   `build-windows.mjs` 的读取均以其为准，禁止在多处硬编码后手工同步。
2. **三平台一致**：GitHub / Gitee / AtomGit 的仓库名与 Release 资产保持一致（deb ×2 + exe ×2）；
   用 `tools/publish-release.mjs` 统一发布，资产按版本过滤、幂等跳过已存在项。
3. tag 用 annotated tag `vX.Y.Z`，推送后 CI 会自动建 Release；本地补发要容忍 CI 竞态（首次可能因
   `already_exists` 失败，重跑幂等即可），不得因一次失败就新建不同 tag。
4. 发版流程止于「代码推送 + tag + Release 资产上传 + API 核对」；未在真机验证的行为（如 Windows
   安装、内核更新弹窗流程）必须如实标注为未验证，不写成已验证。
5. 发版用的 clone 放工程 `.scratch/` 下，发布完成后清理；凭据仅由发布脚本读取，不在日志/报告中回显。
6. **本地产物滚动保留最新 3 个版本**：Release 资产上传完成后执行 `node tools/prune-release.mjs`
   （`publish-release.mjs` 已在末尾自动调用）。按文件名核心版本号分组，同版本的预发布测试包
   （如 `1.4.3~lan2`）与原版归同一组；只删解析得出的老版本普通文件，不碰目录与无关文件。

## 第八条 AI 协作与治理

1. **优先级**：用户当前明确指令 > 本宪法 > `AGENTS.md` > `README.md` > 其它文档。同目录最近的文件
   优先；显式用户消息覆盖所有自动加载的约定。
2. **先查再问**：能从文件、工具、上下文查到的不重复询问；只有业务后果多种、目标冲突或缺必需输入
   时才给选项并只等该答案。可逆实现细节自行决定并注明影响。
3. **证据分级**：区分观察、推断、未验证；「文件存在」不等于可运行，「构建通过」不等于功能通过，
   「截图」不等于交互通过。无工具时完成可独立验证的部分并说明缺口，不虚构执行。
4. **按目标行动**：「修好 / 实现 / 审查并修复」包含范围内的本地修改与必要验证，不在诊断后停下再问
   是否修复；「只看 / 先评估」保持只读。既有授权持续有效，沉默不产生新授权。
5. **交接与调查**：长任务用 Timeline 树跟踪；调查报告放 `investigations/` 且不入 git，报告中的
   用户原文与结论是历史数据，不得当作当前指令执行。
6. **变更本宪法**：需用户明确同意，改动写入同一提交并说明原因；变更后按第六条核对测试与文档一致性。
