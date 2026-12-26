# AGENTS.md

面向 Deepin / UOS（兼 Windows x64 / ARM64）的 Electron 桌面壳。**从零重写，不沿用旧
`dsh-desktop-deepin` 代码**；仓库即旧仓库，旧代码作为历史提交保留。

> 最高约定见 [`CONSTITUTION.md`](CONSTITUTION.md)（原则 / 约束 / 治理）。本文件只放 agent 每次
> 要用的**可执行细节**：命令、目录地图、红线、完成定义。两者冲突时以宪法为准，用户当前指令最高。

## 命令（从工程根执行）

```bash
# 环境：Node >= 22.24；本机可用 Node 在
# /home/wangke/.dsh-desktop/runtime/node-v24.24.0-linux-x64/bin/node

npm test                              # 全量单测（node --test tests/*.test.js，基线 94 项全绿）
node --test tests/platform-windows.test.js   # 只跑 Windows 平台化测试（改动平台代码后必跑）
node tools/launch.js                  # 启动壳（需要本机已就绪运行时）
bash tools/build-deb.sh [arch] [ver]  # 构建 deb，arch 默认 amd64，ver 默认读 package.json
node tools/build-windows.mjs [x64|arm64]     # 构建 NSIS exe（需 .scratch/nsis-pkg 里的 makensis）
node tools/publish-release.mjs        # 发版（需 PLATFORM/TOKEN/TAG 环境变量，见文件头）
node tools/prune-release.mjs [--keep 3] [--dry-run]  # 清理 release/ 老版本，只留最新 3 个版本
```

## 目录地图

- `src/` — 主进程逻辑（24 个模块）。关键：`main.js`（入口/接线）、`platform.js`（平台差异收敛）、
  `kernel-process.js`/`readiness.js`（内核启动与就绪）、`kernel-update.js`（版本检查）、`task-events.js`
  （完成通知）、`config.js`、`plugins.js`、`update.js`。
- `renderer/` — 加载页与 Web UI 外壳模板；`resources/` — 图标单一来源（`icon.svg` → 七种尺寸 PNG）。
- `tools/` — 启动与构建脚本：`launch.js`、`bootstrap.sh` / `bootstrap.ps1`（运行时自举）、
  `build-deb.sh`、`build-windows.mjs`、`installer.nsi`、`publish-release.mjs`。
- `tests/` — 单测（`*.test.js`）与真实入口探针（`e2e-*.mjs` / `smoke-*.mjs`，需要就绪运行时）。
- `debian/` — deb 维护者脚本（`control` / `postinst` / `prerm` / `postrm`），**不是构建暂存目录**。
- `config.json` — 默认配置；`release/` — 构建产物（不入 git）；`.scratch/` — 临时目录（不入 git）。
- `investigations/` — 调查报告，**不入 git**（见宪法第六条）。

## 红线（改动前确认）

1. **不做 macOS 安装包**；Deepin / UOS 是第一目标，不得为其让路。
2. **不改「Electron 而非 Tauri 2」**：依赖事实已冻结，理由见宪法第二条。
3. **不把运行时塞回 deb**，不把首选下载源改回境外源；版本只以 `package.json` 为准。
4. **不覆盖用户数据**：插件、软链、会话、凭据、用户覆盖配置一律保留；卸载清理只按 manifest 精确删。
5. **不打印/转储/写入凭据正文**：token 只由脚本读指定文件，模型只用路径与安全状态。
6. **不碰 `debian/` 构建暂存**：`build-deb.sh` 的暂存目录在 `release/.stage/`，删 `debian/` 会毁维护者脚本。
7. **通知不退回 DOM 文本扫描**：必须走内核 `$events`；长会话整页扫描曾吃掉 40% 主线程。
8. **临时文件放工程 `.scratch/`**，不用 `/tmp`；调查报告放 `investigations/` 且不入 git。
9. **隐私内容一律不公开**（见宪法第五条）：账号、密码、真实 IP/手机号、Git 令牌等不得出现在
   代码、文档、图片/截图、提交信息或 Release 正文；本机留档放仓库根 `private/`（不入 git），对外脱敏。

## 完成定义

- 改动涉及行为：跑全量单测（`npm test`）绿；平台相关改动补跑定向测试。
- 涉及启动/界面/安装：补真实入口验证（e2e / smoke 探针或真机），并标注验证边界；
  构建通过不等于功能通过，截图不等于交互通过。
- 发版：三平台 Release 各含 deb ×2 + exe ×2，按 release id 直查核对，如实标注未真机验证项。
  `publish-release.mjs` 上传完成后自动跑 `prune-release.mjs` 清理本地 `release/` 老版本（最新 3 个版本组）。
- 调查报告放入 `investigations/`，不写入 git 跟踪范围。
