/**
 * 主进程编排：把配置、平台适配、内核治理、协议层、UI 串起来。
 *
 * 启动顺序（对应需求文档「启动过程可见」）：
 *   1. 注册 dsh-app 特权 scheme（必须在建窗口前）
 *   2. app.whenReady → 建窗口并立刻加载启动页（窗口先出现）
 *   3. 解析配置/运行时/时区/目录选择器策略 → 写 shell.patch
 *   4. 申请空闲端口 → spawn 内核 → 从 stdout 抓 token/origin
 *   5. 就绪探测（真实 HTTP 响应）→ 把协议层 origin/token 切到新内核
 *   6. 注入 DOM 观察脚本 → loadURL(dsh-app://app/)
 *   内核输出全程脱敏、按 120ms 批推到启动页；崩溃走指数退避重启。
 *
 * 本文件是唯一依赖 Electron 的模块；其余模块保持零 Electron 依赖、可单测。
 * @module main
 */

import { app, BrowserWindow, dialog, Menu, Notification, ipcMain, nativeTheme, protocol, shell, Tray } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'

import { loadConfig } from './config.js'
import { resolveTimezone, resolveDirectoryPicker, pickTerminal, pathDelimiter, runtimeDir, isWindows, ensureUnixSystemPath, systemBash } from './platform.js'
import { detectKernel, detectRuntime, NODE_MIN, ELECTRON_MIN, kernelBinFromDsh } from './runtime-detect.js'
import { buildKernelArgs, buildKernelEnv } from './kernel-args.js'
import { KernelProcess, findFreePort } from './kernel-process.js'
import { waitForReady, waitForToken, makeAuthenticatedProbe } from './readiness.js'
import { RestartPolicy } from './supervisor.js'
import { redact } from './log-redact.js'
import { registerShellScheme, installShellProtocol, kernelTicket, authenticateWebHost, rewriteWebSocketHeaders, SCHEME, HOST_KERNEL } from './shell-protocol.js'
import { buildMenuTemplate } from './context-menu.js'
import { createLogBatcher, STAGES, elapsedScript } from './loading-page.js'
import { buildShellPatch, hasBrowsePair } from './shell-patch.js'
import { OBSERVER_SOURCE } from './dom-observer.js'
import { buildAppMenuTemplate } from './app-menu.js'
import { windowIconPath, trayIconPath } from './app-icon.js'
import { isPlatformLoginUrl, withPlatformLoginTheme } from './platform-login.js'
import { openFrame, parseAccountFrame, withTheme, REMOTE_STREAM_MUX_PATH } from './account-stream.js'
import {
  openEventsFrame, parseEventFrame, trackCompletion, buildRpcBody, parseRpcResponse,
  extractSummary, extractTitle, composeNotification,
} from './task-events.js'
import { randomUUID } from 'node:crypto'
import { checkForUpdate, downloadDeb, buildInstallMessage, resolveUpdateOptions } from './update.js'
import {
  DEB_INSTALL_MODES, resolveDebInstallPlan, buildManualInstallCommand,
  commandExists, compareVersions, runDebInstall,
} from './deb-install.js'
import { spawnSync } from 'node:child_process'
import {
  fetchLatestKernelVersion, isKernelUpdateAvailable, parseKernelVersion,
  kernelUpdateMessage, kernelUpToDateMessage, kernelCheckFailedMessage, kernelUpdatedMessage,
  kernelUpdateFailedMessage, kernelVerifyFailedMessage,
  runKernelUpdateScript,
} from './kernel-update.js'
import { buildTrayMenuTemplate } from './tray-menu.js'
import { repairWindowsPath, systemBin } from './win-system.js'
import { LAN_HOST_AUTO, LAN_PORT_SAME, pickLanAddress, startLanProxy, lanTrustedAuthority } from './lan-proxy.js'
import {
  PAIRING_REQUESTS_METHOD, DECIDE_PAIRING_METHOD, normalizePairingRequests,
  buildPairingDecisionDialog, pairingResultText,
} from './pairing-approval.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SHELL_ROOT = join(__dirname, '..')
const RENDERER_ROOT = join(SHELL_ROOT, 'renderer')
const START_URL = 'dsh-app://app/'
const LOADING_URL = 'dsh-app://shell/loading.html'
// 与 tools/installer.nsi 的 APP_ID、快捷方式 System.AppUserModel.ID 保持一致（IL5VP5）：
// 必须在显示任何 UI 之前设置，Windows 任务栏才会把窗口归到 app.ico 对应的应用组。
const APP_USER_MODEL_ID = 'dsh-deepin-shell'
if (isWindows() && typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId(APP_USER_MODEL_ID)
}

// ── 单实例 + 独立 userData（issue IL3QIA 续三问题二）──────────────────
// 没有单实例锁时，用户因界面未显示而反复双击 → 多个 Electron 主进程争用默认
// %APPDATA%\Electron 的 GPU/磁盘缓存 → 一堆 "Unable to create cache" 错误日志、
// 多个托盘与内核进程。第二实例直接退出并唤起主实例窗口。
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    } else if (app.isReady()) {
      mainWindow = createWindow()
    }
  })
}
// Chromium 数据落到独立目录，不占默认 %APPDATA%\Electron（也避免与业务 workspaces 混放）。
// 必须在 app.whenReady() 之前设置。用户显式配置的 userDataDir 仍是内核 data-shell 的落点，
// Electron 自身数据固定放其下的 electron-user-data 子目录。
const electronUserData = join(homedir(), '.config', 'dsh-deepin-shell', 'electron-user-data')
try {
  mkdirSync(electronUserData, { recursive: true })
  app.setPath('userData', electronUserData)
} catch (error) {
  console.error('[dsh-shell] 设置 userData 失败：', error?.message ?? error)
}

// 建窗口前注册特权 scheme。
registerShellScheme(protocol)

/** @type {BrowserWindow|null} */
let mainWindow = null
/** @type {Tray|null} */
let tray = null
/** @type {KernelProcess|null} */
let kernel = null
/** @type {object} */
let config = {}
/** @type {{kernelOrigin: string|null, tickets?: Map<string,string>}} */
const protoState = { kernelOrigin: null }
/** @type {RestartPolicy|null} */
let restartPolicy = null
let kernelStartToken = 0 // 每次启动自增，用于 isCurrent 判定
let shuttingDown = false
let appBusy = false
let kernelUpdateInProgress = false
const recoveryTimes = []
/** @type {WebSocket|null} 账号流连接（登录时自动打开系统浏览器） */
let accountSocket = null
/** 账号流代次：重启内核时自增，旧连接的重连定时器据此停止 */
let accountWatchGeneration = 0
/** 已经打开过浏览器的授权链接，避免重复弹浏览器 */
const openedAttempts = new Set()
/** @type {WebSocket|null} 任务事件流连接（$events，驱动准确的完成通知） */
let eventsSocket = null
/** 任务事件流代次：重启内核时自增，旧连接的重连定时器据此停止 */
let eventsWatchGeneration = 0
/** @type {{host:string, port:number, url:string, close:()=>Promise<void>}|null} 局域网反代实例 */
let lanProxy = null
/** @type {string|null} 当前内核可信的局域网地址（--trusted-host） */
let lanHost = null
/** @type {Array<{id:string, code:string, display:string}>} 待批准配对请求 */
let pendingPairings = []
/** @type {NodeJS.Timeout|null} 配对请求轮询定时器 */
let pairingPollTimer = null
/** 已弹过通知的配对码，避免重复打扰 */
const notifiedPairingCodes = new Set()
/** 每个会话的 running 状态，用于判定 api-session/status true→false 完成跳变 */
const sessionStates = new Map()
/** 每个会话上次弹通知的时间戳，节流用（同一会话 60s 内不重复弹） */
const lastNotifiedAt = new Map()
const logBatcher = createLogBatcher({
  intervalMs: 120,
  emit(lines) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.executeJavaScript(
        `window.__dshLog && window.__dshLog(${JSON.stringify(lines.map(redact))})`,
      ).catch(() => {})
    }
  },
})

/** 把内部英文 reason 码翻译成中文，避免英文进入错误弹窗。 */
function reasonZh(reason) {
  const map = {
    'not-found': '未找到',
    'version-unknown': '版本未知',
    'not-runnable': '无法运行',
    'too-old': '版本过低',
    ok: '正常',
    ready: '就绪',
    timeout: '超时',
    'process-gone': '进程已退出',
  }
  return map[reason] ?? String(reason)
}

function stage(text) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.executeJavaScript(
      `window.__dshStage && window.__dshStage(${JSON.stringify(text)})`,
    ).catch(() => {})
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    show: true,
    // 菜单栏无实用价值（功能都在托盘），且 Windows 上固定占窗口顶部一行（issue IL3QIA 续四问题三）：
    // autoHideMenuBar 让菜单默认收起（按 Alt 才临时显示），removeMenu 彻底移除。
    autoHideMenuBar: true,
    backgroundColor: '#f7f9fc',
    icon: windowIconPath() ?? undefined,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  })
  // 彻底移除窗口菜单栏（续四问题三；功能都在托盘，去掉不丢能力）。
  win.removeMenu()
  win.loadURL(LOADING_URL)
  // 双保险（issue IL3QIA 续三问题三）：即使将来某启动路径继承了隐藏显示状态，
  // 首帧就绪时也显式 show，保证 isVisible()=true、不依赖托盘点击才出现。
  win.once('ready-to-show', () => {
    if (!win.isDestroyed() && !win.isVisible()) win.show()
  })
  // 关窗不退出：拦截 close，隐藏到托盘（退出走托盘菜单/退出码，shuttingDown 为真才放行）。
  // 之前只有 closed→null、无 close 拦截，点 X 直接销毁窗口、托盘又无 click 监听，
  // 导致「关了就再也点不出来」（issue IL3QIA 续二问题四）。
  win.on('close', (event) => {
    if (!shuttingDown) {
      event.preventDefault()
      win.hide()
    }
  })
  win.on('closed', () => { mainWindow = null })

  // WebSocket 鉴权头改写（关键）：内核前端从 __DSH_TRANSPORT__.streamBaseUrl
  // 拿到内核 origin 后直连 ws://127.0.0.1:<port>。但页面活在 dsh-app://app 域，
  // 浏览器发出的 Origin 是 dsh-app://app、且不会带上内核域的 dsh-auth cookie ——
  // 内核 Connection.admit() 两者都要校验，于是连接被拒、前端无限重连（黑屏/无对话）。
  // 这里在 ws/wss 请求发出前把 Origin/Cookie/Sec-Fetch-Site 改写成内核可接受的形式。
  win.webContents.session.webRequest.onBeforeSendHeaders({ urls: ['ws://*/*', 'wss://*/*'] }, (details, callback) => {
    const origin = protoState.kernelOrigin
    if (win.webContents.id !== details.webContentsId || !origin) {
      callback({})
      return
    }
    const headers = Object.fromEntries(
      Object.entries(details.requestHeaders).map(([name, value]) => [name.toLowerCase(), value]),
    )
    if (headers.origin !== `${SCHEME}://${HOST_KERNEL}`) {
      callback({})
      return
    }
    const rewritten = rewriteWebSocketHeaders(headers, {
      kernelOrigin: origin,
      ticketOf: () => kernelTicket(protoState),
    })
    if (rewritten === headers) {
      callback({})
      return
    }
    callback({ requestHeaders: rewritten })
  })

  // 原生右键菜单：由渲染页上报可编辑/选中状态与 editFlags。
  win.webContents.on('context-menu', (_event, params) => {
    const editable = Boolean(params.isEditable)
    const hasText = typeof params.selectionText === 'string' && params.selectionText.trim().length > 0
    const template = buildMenuTemplate({
      editable,
      hasText,
      flags: {
        undo: params.editFlags?.canUndo ?? true,
        redo: params.editFlags?.canRedo ?? true,
        cut: params.editFlags?.canCut ?? true,
        copy: params.editFlags?.canCopy ?? true,
        paste: params.editFlags?.canPaste ?? true,
        selectAll: params.editFlags?.canSelectAll ?? true,
      },
    })
    if (template) Menu.buildFromTemplate(template).popup({ window: win })
  })

  // 渲染进程崩溃自愈（有上限）。
  win.webContents.on('render-process-gone', () => {
    const now = Date.now()
    for (let i = recoveryTimes.length - 1; i >= 0; i -= 1) {
      if (now - recoveryTimes[i] > (config.renderer?.recoveryWindowMs ?? 60000)) recoveryTimes.splice(i, 1)
    }
    if (recoveryTimes.length < (config.renderer?.maxRecoveries ?? 3)) {
      recoveryTimes.push(now)
      win.reload()
    }
  })
  return win
}

function installProtocol() {
  installShellProtocol(protocol, {
    rendererRoot: RENDERER_ROOT,
    kernelOriginOf: () => protoState.kernelOrigin,
    tokenOf: () => kernel?.webToken() ?? null,
    state: protoState,
  })
}

/** 准备 shell.patch（目录选择器降级时成对挂载），返回要传给内核的 --patch 路径。 */
function prepareShellPatch(userDataDir) {
  const strategy = resolveDirectoryPicker({ configured: config.kernel?.directoryPicker ?? 'auto' })
  // 固定默认工作区父目录：内核首次启动靠 powershell（Windows）/xdg-user-dir（Linux）
  // 探测「文档」目录，在精简系统/受限账户上探测失败就报「无法创建默认工作区」，
  // 且 browse 选择对话框在部分版本点击无响应 → 用户卡死在首次启动。给一个已存在的
  // 绝对路径让它直接建 <dir>/deepseek-harness/default-workspace，跳过系统探测。
  const documentsDirectory = join(userDataDir, 'workspaces')
  mkdirSync(documentsDirectory, { recursive: true })
  const yaml = buildShellPatch({ strategy, documentsDirectory })
  if (strategy === 'browse' && !hasBrowsePair(yaml)) {
    throw new Error('shell.patch 缺少目录选择器的成对挂载，侧栏「+ 添加工作区」将不可用')
  }
  const path = join(userDataDir, 'shell.patch.yml')
  writeFileSync(path, yaml, 'utf8')
  return path
}

/** 解析内核入口的 bin.js 绝对路径。 */
function resolveKernelBinPath(dshPath) {
  const candidates = kernelBinFromDsh(dshPath)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  // 从私有运行时的 lib/bin.js 约定兜底（Linux/Windows 落点由 platform 决定）。
  const runtime = runtimeDir(homedir(), process.env)
  try {
    for (const dir of readdirSync(runtime).sort().reverse()) {
      if (!/^node-v/.test(dir)) continue
      const known = join(runtime, dir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
      if (existsSync(known)) return known
      // Windows：npm 全局装在 <runtime>\npm-global\node_modules\@deepseek-ai\dsh
      const knownWin = join(runtime, 'npm-global', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
      if (existsSync(knownWin)) return knownWin
    }
  } catch { /* 目录不存在时忽略，走下面的报错 */ }
  throw new Error(`无法定位内核入口 lib/bin.js（dsh=${dshPath}）`)
}

/** 用系统内核模式启动一次；返回是否成功就绪。 */
async function launchKernel() {
  const token = ++kernelStartToken
  stage(STAGES.preparing)
  await stopLanProxy()
  refreshTrayMenu()
  lanHost = null

  // 运行时探测。
  const electronCheck = detectRuntime({
    configured: config.launcher?.electron ?? '',
    names: ['electron'],
    min: ELECTRON_MIN,
  })
  const nodeCheck = detectRuntime({
    configured: '',
    names: ['node'],
    min: NODE_MIN,
  })
  const kernelCheck = detectKernel({
    systemDsh: config.launcher?.systemDsh ?? '',
    nodeBinDir: config.launcher?.nodeBinDir ?? '',
  })
  // 配置里写死的 systemDsh 可能随升级/清理而失效；detectKernel 已自动降级到
  // PATH + 常见目录探测，这里把“配置失效”显示出来，用户可据此修正配置。
  if (kernelCheck.configuredMissing && kernelCheck.ok) {
    logBatcher.push(`[info] 配置 launcher.systemDsh 指向的内核不存在，已自动改用 ${kernelCheck.path}；建议修正该配置项以避免每次探测。`)
  }
  if (!kernelCheck.ok) {
    throw new Error(`未找到可运行的内核 dsh（${reasonZh(kernelCheck.reason)}）。请安装 dsh 或配置 launcher.systemDsh`)
  }
  // Node/Electron 不达标只警告：系统内核模式下 nodeBinDir 可能已给出可用 node。
  // 配置里的 nodeBinDir 可能因升级/清理残留而指向一个没有 node 的目录——直接 spawn
  // 会 ENOENT 让内核起不来。存在性校验不通过就回退到已探测到的可用 node。
  const nodeBin = config.launcher?.nodeBinDir
  const nodeExe = isWindows() ? 'node.exe' : 'node'
  const nodeInConfig = nodeBin ? join(nodeBin, nodeExe) : ''
  const nodePath = (nodeInConfig && existsSync(nodeInConfig)) ? nodeInConfig : (nodeCheck.path ?? nodeExe)

  const userDataDir = config.launcher?.userDataDir ?? join(homedir(), '.local', 'share', 'dsh-deepin-shell', 'data-shell')
  mkdirSync(userDataDir, { recursive: true })
  const patchPath = prepareShellPatch(userDataDir)

  const dshHome = config.kernel?.homeSubdir ?? join(homedir(), '.dsh')
  mkdirSync(dshHome, { recursive: true })
  const tz = resolveTimezone({})
  const port = await findFreePort('127.0.0.1')
  const binPath = resolveKernelBinPath(kernelCheck.path)

  // 局域网入口（默认关闭）：内核继续绑 loopback，壳给内核加 --trusted-host，
  // 再在单个具体局域网 IP 上反代到内核，本地与局域网同时可用。
  const lanConfig = config.lan ?? {}
  if (lanConfig.enabled === true) {
    try {
      lanHost = pickLanAddress({ configured: lanConfig.host ?? LAN_HOST_AUTO })?.host ?? null
    } catch (error) {
      throw new Error(`局域网入口配置有误：${error.message}`)
    }
    if (!lanHost) logBatcher.push('[lan] 未找到可用私有局域网地址，仅启用本地访问')
  }

  const args = buildKernelArgs({
    binPath,
    port,
    profile: config.kernel?.profile ?? 'web',
    noOpen: config.kernel?.noOpen !== false,
    patchFiles: [patchPath],
    trustedHosts: lanHost ? [lanTrustedAuthority(lanHost)] : [],
  })
  const env = buildKernelEnv({
    base: { ...process.env },
    dshHome,
    telemetryMode: config.launcher?.telemetryMode ?? 'DISABLED',
    tz,
    nodeBinDir: config.launcher?.nodeBinDir ?? undefined,
    pathDelimiter: pathDelimiter(),
  })

  const kp = new KernelProcess()
  kernel = kp
  kp.onOutput((line) => {
    if (token !== kernelStartToken) return
    logBatcher.push(line)
  })

  stage(STAGES.starting)
  kp.start({ nodePath, args, env, cwd: dshHome })

  if (kp.failure) throw new Error(`内核进程启动失败：${kp.failure.message}`)

  stage(STAGES.waiting)
  // 先抓 origin（端口由内核绑定；即使抓取失败也用申请的 port 兜底）。
  const originFallback = `http://127.0.0.1:${port}`
  const isCurrent = () => token === kernelStartToken && kp.isRunning() && !shuttingDown
  kp.onUnexpectedExit(() => {
    if (!shuttingDown && token === kernelStartToken) scheduleRestart()
  })

  const readinessTimeout = config.supervisor?.readinessTimeoutMs ?? 240000

  // 1) 等内核 stdout 打印 token + origin（announceReady 已发生，webserver 已挂载）。
  const announced = await waitForToken({
    tokenOf: () => kp.webToken(),
    originOf: () => kp.kernelOrigin(),
    isCurrent,
    timeoutMs: readinessTimeout,
  })
  if (!announced) {
    throw new Error(`内核未在时限内打印启动 token（${isCurrent() ? '超时' : '进程退出'}）。日志尾部：${redact(kp.logText()).slice(-600)}`)
  }
  // 内核打印的 origin 优先（尊重 TLS/自定义 host），否则用申请的 port 兜底。
  const origin = announced.origin ?? originFallback

  // 2) 带 token 探测就绪：新版内核根路径要求认证，裸 GET 会得 401，必须带 token。
  //    GET /?token=… → 303（换票据）即证明内核在应答且认证已就绪。
  const result = await waitForReady({
    url: `${origin}/`,
    isCurrent,
    probe: makeAuthenticatedProbe(() => kp.webToken()),
    timeoutMs: readinessTimeout,
  })
  if (!result.ok || !isCurrent()) {
    throw new Error(`内核未在时限内就绪（${reasonZh(result.reason)}，探测 ${result.attempts} 次，最后状态 ${result.status ?? '无响应'}）`)
  }

  // 3) 用启动 token 换取浏览器票据（303 + Set-Cookie）。WS 鉴权依赖它。
  const jar = await authenticateWebHost(origin, announced.token)
  if (!jar || jar.size === 0) {
    throw new Error('内核就绪但 token 换票据失败（未拿到 303 + Set-Cookie），WebSocket 将无法鉴权')
  }
  if (protoState.tickets) {
    protoState.tickets.clear()
    for (const [k, v] of jar) protoState.tickets.set(k, v)
  }

  protoState.kernelOrigin = origin

  if (lanHost) {
    try {
      await startLanProxyForKernel({
        host: lanHost,
        kernelPort: Number(new URL(origin).port) || port,
        requestedPort: lanConfig.port ?? LAN_PORT_SAME,
      })
      refreshTrayMenu()
    } catch (error) {
      logBatcher.push(`[lan] 局域网入口启动失败，本地访问不受影响：${error.message}`)
    }
  }

  // 账号流：登录时自动打开系统浏览器（issue #4 最后一环）。
  // 必须在 cookie 票据就位后连接——WS 端点靠 dsh-auth cookie 鉴权。
  startAccountWatch(origin)
  // 任务事件流：订阅内核 $events，用 api-session/status 的 true→false 准确判定任务完成。
  // 取代此前不可靠的 DOM 猜测（流式 chunk 之间短暂空闲会误弹）。
  startTaskEventWatch(origin)

  stage(STAGES.ready)

  // 最短启动页展示。
  const minMs = config.splashMinMs ?? 0
  if (minMs > 0) await new Promise((r) => setTimeout(r, minMs))

  // 加载页面并注入 DOM 观察脚本（优化版）。
  // 完成通知已改由内核 $events 事件流驱动（见 startTaskEventWatch），DOM 观察脚本
  // 只保留“忙/闲”上报（托盘 tooltip）与平台登录链接发现，不再负责完成通知。
  if (mainWindow && !mainWindow.isDestroyed()) {
    await mainWindow.loadURL(START_URL).catch(() => {})
    mainWindow.webContents.executeJavaScript(
      OBSERVER_SOURCE,
    ).catch(() => {})
  }
  restartPolicy?.reset()
}

/** 关闭当前局域网反代（内核重启 / 退出时调用）。 */
async function stopLanProxy() {
  stopPairingPolling()
  const proxy = lanProxy
  lanProxy = null
  if (proxy) await proxy.close().catch(() => {})
}

function stopPairingPolling() {
  if (pairingPollTimer) {
    clearInterval(pairingPollTimer)
    pairingPollTimer = null
  }
  pendingPairings = []
  notifiedPairingCodes.clear()
  refreshTrayMenu()
}

/**
 * 桌面壳网页被内核的 dshDesktop 分支隐藏了「设置 → 远程连接」及配对批准弹窗，
 * 所以由壳以 owner cookie 轮询内核配对请求，并在托盘提供原生批准入口。
 */
function startPairingPolling(kernelStartId) {
  stopPairingPolling()
  let inFlight = false
  const poll = async () => {
    if (inFlight || kernelStartId !== kernelStartToken || shuttingDown || !lanProxy) return
    const origin = protoState.kernelOrigin
    const cookie = kernelTicket(protoState)
    if (!origin || !cookie) return
    inFlight = true
    try {
      const res = await remoteCall(origin, cookie, PAIRING_REQUESTS_METHOD, {})
      if (kernelStartId !== kernelStartToken || shuttingDown) return
      if (!res.ok) return
      const requests = normalizePairingRequests(res.value)
      const changed = requests.length !== pendingPairings.length
        || requests.some((r, i) => r.id !== pendingPairings[i]?.id)
      pendingPairings = requests
      for (const req of requests) {
        if (notifiedPairingCodes.has(req.code)) continue
        notifiedPairingCodes.add(req.code)
        if (Notification.isSupported()) {
          new Notification({
            title: 'DSH 局域网配对请求',
            body: `配对码 ${req.display}：请在托盘「批准配对请求」中核对并允许/拒绝`,
          }).show()
        }
      }
      if (changed) refreshTrayMenu()
    } finally {
      inFlight = false
    }
  }
  void poll()
  pairingPollTimer = setInterval(poll, 3000)
  pairingPollTimer.unref?.()
}

/** 托盘「批准配对请求」：核对配对码后调内核 decidePairing。 */
async function approvePairingFromTray() {
  const origin = protoState.kernelOrigin
  const cookie = kernelTicket(protoState)
  if (!origin || !cookie) {
    showError('内核尚未就绪，无法处理配对请求')
    return
  }
  const fresh = await remoteCall(origin, cookie, PAIRING_REQUESTS_METHOD, {})
  if (!fresh.ok) {
    showError(`读取配对请求失败：${fresh.error}`)
    return
  }
  const requests = normalizePairingRequests(fresh.value)
  pendingPairings = requests
  refreshTrayMenu()
  if (!requests.length) {
    dialog.showMessageBox({
      type: 'info', title: '局域网配对',
      message: '当前没有待批准的配对请求',
      detail: '在局域网设备的浏览器打开本机的局域网地址并申请配对后，这里会出现配对码。',
      buttons: ['好'],
    }).catch(() => {})
    return
  }
  let request = requests[0]
  if (requests.length > 1) {
    const choice = await dialog.showMessageBox({
      type: 'question', title: '选择要处理的配对请求',
      message: '有多个待批准的配对请求，请选择其中一个：',
      buttons: [...requests.map((r) => r.display), '取消'], cancelId: requests.length,
    })
    if (choice.response === requests.length) return
    request = requests[choice.response]
  }
  const answer = await dialog.showMessageBox(buildPairingDecisionDialog(request))
  if (answer.response === 2) return
  const decision = answer.response === 0 ? 'allow' : 'deny'
  const result = await remoteCall(origin, cookie, DECIDE_PAIRING_METHOD, { id: request.id, decision })
  const text = result.ok ? pairingResultText(result.value) : `批准失败：${result.error}`
  dialog.showMessageBox({ type: result.ok ? 'info' : 'warning', title: '局域网配对', message: text, buttons: ['好'] }).catch(() => {})
  if (pairingPollTimer) void remoteCall(origin, cookie, PAIRING_REQUESTS_METHOD, {})
}

/**
 * 内核就绪后启动局域网反代。优先与内核共用动态端口（不同本地 IP 可同端口监听），
 * 同端口被占则退到该网卡上的独立空闲端口；绝不绑定通配地址。
 */
async function startLanProxyForKernel({ host, kernelPort, requestedPort }) {
  const token = kernelStartToken
  const tryStart = (listenPort) => startLanProxy({ host, port: listenPort, upstreamPort: kernelPort })
  let proxy
  if (requestedPort === LAN_PORT_SAME || requestedPort === undefined || requestedPort === null || requestedPort === '') {
    try {
      proxy = await tryStart(kernelPort)
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error
      const fallbackPort = await findFreePort(host)
      proxy = await tryStart(fallbackPort)
      logBatcher.push(`[lan] 局域网同端口被占用，改用独立端口 ${fallbackPort}`)
    }
  } else {
    const explicit = Number(requestedPort)
    if (!Number.isInteger(explicit) || explicit <= 0 || explicit > 65535) {
      throw new Error(`lan.port 必须是 ${LAN_PORT_SAME} 或合法端口号，收到：${String(requestedPort)}`)
    }
    proxy = await tryStart(explicit)
  }
  if (token !== kernelStartToken || shuttingDown) {
    await proxy.close()
    return
  }
  lanProxy = proxy
  // 只写地址与端口，绝不把启动 token 写进日志（红线：不打印凭据正文）。
  logBatcher.push(`[lan] 局域网入口已启用：${proxy.url}（明文 HTTP，仅限可信局域网；在托盘「批准配对请求」核对配对码）`)
  startPairingPolling(token)
}

/** 把干净的局域网地址复制到剪贴板（不含 token，配对由 owner 在内核批准）。 */
async function copyLanUrlToClipboard() {
  if (!lanProxy) return
  const { clipboard } = await import('electron')
  clipboard.writeText(lanProxy.url)
  dialog.showMessageBox({
    type: 'info',
    title: '局域网访问地址',
    message: `已复制：${lanProxy.url}`,
    detail: '同一局域网的设备用浏览器打开该地址，在登录页申请配对，由本机的「设置 → 远程连接」批准后即可访问。明文 HTTP，仅限可信局域网。',
    buttons: ['好'],
  }).catch(() => {})
}

/** 局域网入口就绪/关闭后重建托盘菜单。 */
function refreshTrayMenu() {
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate(makeTrayMenuTemplate()))
}

/** 托盘菜单模板（初始化与局域网入口就绪后共用，避免两处漂移）。 */
function makeTrayMenuTemplate() {
  return buildTrayMenuTemplate({
    shellRoot: SHELL_ROOT,
    accelerator: config.tray?.summonAccelerator,
    lanUrl: lanProxy?.url ?? null,
    pendingPairings,
    actions: {
      toggleWindow: () => {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) mainWindow.hide()
        else showMainWindow()
      },
      checkUpdate: () => { checkForUpdates().catch((error) => showError(String(error?.message ?? error))) },
      checkKernelUpdate: () => { checkKernelUpdate().catch((error) => showError(String(error?.message ?? error))) },
      reload: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload() },
      copyLanUrl: () => { copyLanUrlToClipboard().catch((error) => showError(String(error?.message ?? error))) },
      approvePairing: () => { approvePairingFromTray().catch((error) => showError(String(error?.message ?? error))) },
      quit: () => { shuttingDown = true; app.quit() },
    },
    onError: (message) => {
      dialog.showMessageBox({ type: 'warning', title: '开机启动设置失败', message, buttons: ['好'] }).catch(() => {})
    },
  })
}

/**
 * 订阅内核 account/watch 流：登录进入 waiting-browser 时，自动用系统浏览器打开授权链接。
 *
 * 这是 issue #4 修复的最后一环。注入 dshDesktop 后内核走 desktop 分支、不再自己
 * window.open，而是把 authorizeUrl 放进流里，等壳来打开（官方壳同款做法）。
 * 没有它，用户就卡在「等待登录 / 复制登录链接手动打开」对话框。
 *
 * @param {string} origin - 内核 origin（http://127.0.0.1:<port>）
 */
function startAccountWatch(origin) {
  // 自增代次：让上一次内核的重连定时器与旧 socket 全部失效。
  const generation = ++accountWatchGeneration
  if (accountSocket) {
    try { accountSocket.close() } catch { /* ignore */ }
    accountSocket = null
  }
  const cookie = kernelTicket(protoState)
  if (!origin || !cookie) return

  const wsUrl = new URL(REMOTE_STREAM_MUX_PATH, origin)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const streamId = randomUUID()
  let retryTimer = null

  const connect = () => {
    if (generation !== accountWatchGeneration || shuttingDown) return
    let ws
    try {
      // Node/Electron 主进程的全局 WebSocket；带内核签名 cookie 与同源 origin。
      ws = new WebSocket(wsUrl.href, { headers: { cookie, origin } })
    } catch {
      retryTimer = setTimeout(connect, 1500)
      return
    }
    accountSocket = ws
    ws.onopen = () => {
      try { ws.send(openFrame(streamId)) } catch { /* ignore */ }
    }
    ws.onmessage = (event) => {
      if (generation !== accountWatchGeneration) return
      const parsed = parseAccountFrame(String(event.data ?? ''), streamId)
      if (parsed === null || parsed.phase !== 'waiting-browser') return
      const url = withTheme(parsed.authorizeUrl, nativeTheme.shouldUseDarkColors)
      if (url === null || openedAttempts.has(url)) return
      openedAttempts.add(url)
      if (openedAttempts.size > 20) openedAttempts.clear()
      shell.openExternal(url).catch(() => undefined)
    }
    ws.onerror = () => { try { ws.close() } catch { /* ignore */ } }
    ws.onclose = () => {
      if (generation === accountWatchGeneration && !shuttingDown) {
        retryTimer = setTimeout(connect, 1500)
      }
    }
  }
  connect()
}

/**
 * 订阅内核 Gateway 的 `$events` 流：用内核自己发出的
 * api-session/status(sessionId, running) 判定“一轮任务完成”（running true→false），
 * 再以一元 session/wait 取最后回复摘要、session/projections 取会话标题，弹出具体通知。
 *
 * 这是替代 DOM 猜测的准确方案：DOM 里“生成中”标记在流式 token 间会短暂消失，
 * 误判成完成而反复误弹；内核事件不会。owner cookie 可直接订阅 $events，无需额外授权。
 *
 * @param {string} origin - 内核 origin
 */
function startTaskEventWatch(origin) {
  const generation = ++eventsWatchGeneration
  if (eventsSocket) {
    try { eventsSocket.close() } catch { /* ignore */ }
    eventsSocket = null
  }
  sessionStates.clear()
  lastNotifiedAt.clear()
  const cookie = kernelTicket(protoState)
  if (!origin || !cookie) return

  const wsUrl = new URL(REMOTE_STREAM_MUX_PATH, origin)
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  const streamId = randomUUID()
  let retryTimer = null

  const connect = () => {
    if (generation !== eventsWatchGeneration || shuttingDown) return
    let ws
    try {
      ws = new WebSocket(wsUrl.href, { headers: { cookie, origin } })
    } catch {
      retryTimer = setTimeout(connect, 1500)
      return
    }
    eventsSocket = ws
    ws.onopen = () => {
      try { ws.send(openEventsFrame(streamId)) } catch { /* ignore */ }
    }
    ws.onmessage = (event) => {
      if (generation !== eventsWatchGeneration) return
      const parsed = parseEventFrame(String(event.data ?? ''), streamId)
      if (!parsed || parsed.kind !== 'emit') return
      const done = trackCompletion(sessionStates, parsed.event, parsed.args)
      if (done?.completed) {
        notifyTaskComplete(origin, cookie, done.sessionId)
      }
    }
    ws.onerror = () => { try { ws.close() } catch { /* ignore */ } }
    ws.onclose = () => {
      if (generation === eventsWatchGeneration && !shuttingDown) {
        retryTimer = setTimeout(connect, 1500)
      }
    }
  }
  connect()
}

/**
 * 一元 Remote 调用：POST /api/<method>，client-request envelope + cookie。
 * 返回 parseRpcResponse 的结果（{ok:true,value} 或 {ok:false,error}）。
 */
async function remoteCall(origin, cookie, method, args, timeoutMs = 8000) {
  try {
    const { rpcId, body } = buildRpcBody(method, args)
    const response = await fetch(`${origin}/api/${method}`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', cookie },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` }
    return parseRpcResponse(await response.text(), rpcId)
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/** 收到任务完成信号后，补取具体信息（标题 + 最后回复 + 工具名）并弹通知。 */
async function notifyTaskComplete(origin, cookie, sessionId) {
  if (config.notifyOnComplete === false) return
  const now = Date.now()
  if (now - (lastNotifiedAt.get(sessionId) ?? 0) < 60000) return
  lastNotifiedAt.set(sessionId, now)
  if (lastNotifiedAt.size > 50) lastNotifiedAt.clear()

  // session/wait：任务已 idle，会立即返回最后一轮助手输出（newest first）。
  // session/projections：取会话标题。两者互不依赖，并行请求。
  const [wait, projections] = await Promise.all([
    remoteCall(origin, cookie, 'session/wait', { sessionId, maxMessages: 8 }),
    remoteCall(origin, cookie, 'session/projections', { sessionId }),
  ])
  const summary = wait.ok ? extractSummary(wait.value) : { text: '', tools: [] }
  const title = projections.ok ? extractTitle(projections.value) : null
  const notice = composeNotification({ title, summary, sessionId })
  if (Notification.isSupported()) {
    new Notification({ title: notice.title, body: notice.body, icon: windowIconPath() ?? undefined }).show()
  }
}

function showError(message) {
  stage(STAGES.failed)
  const params = new URLSearchParams({ msg: message, log: redact(kernel?.logText() ?? '') })
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.loadURL(`${LOADING_URL.replace('loading.html', 'error.html')}?${params.toString()}`).catch(() => {})
  }
}

function scheduleRestart() {
  if (shuttingDown || !restartPolicy) return
  const decision = restartPolicy.onUnexpectedExit()
  if (!decision.restart) {
    showError('内核多次重启后仍无法恢复，请检查日志或重装运行时。')
    return
  }
  stage(`内核意外退出，${Math.round(decision.delayMs / 1000)} 秒后重启…`)
  setTimeout(() => {
    if (!shuttingDown) launchKernel().catch((error) => showError(String(error?.message ?? error)))
  }, decision.delayMs)
}

/** 安装全中文应用菜单栏（覆盖 Electron 默认的英文 File/Edit/View）。 */

/**
 * 「检查更新」：按 config.updates 依次查三平台 Release，发现新版则下载 deb/exe；
 * Linux 弹窗给出 sudo apt install 命令，Windows 直接询问是否拉起 NSIS 安装程序。
 * 全程绕过主动轮询，只在用户点击时联网。
 * 任一环节失败都给明确提示，不静默吞掉。
 */
async function checkForUpdates() {
  // 每次点击「检查更新」都重读用户配置：改完配置无需重启壳即可生效；
  // 读失败退回内存中的启动配置，避免磁盘瞬时异常打断手动检查。
  let liveConfig = config
  try { liveConfig = reloadConfig() } catch { /* 用已加载的配置兜底 */ }
  const updates = resolveUpdateOptions(liveConfig.updates)
  const current = app.getVersion()
  // updates.enabled 只表示是否启用自动更新；用户主动点「检查更新」时不应被它挡住。
  // 旧版用户覆盖份里残留 enabled:false 也不会再让更新检查永久失效。
  const disabledNote = updates.enabled === false
    ? '\n\n（配置中 updates.enabled=false，此处仅为手动检查，未开启自动更新。）'
    : ''

  let found
  try {
    found = await checkForUpdate({
      providers: updates.providers, owner: updates.owner, repo: updates.repo,
      current, arch: process.arch, platform: process.platform,
      providerOwners: updates.providerOwners,
    })
  } catch (error) {
    await dialog.showMessageBox({
      type: 'warning', title: '检查更新失败',
      message: `无法连接更新源：${String(error?.message ?? error)}`, buttons: ['好'],
    })
    return
  }

  if (!found) {
    await dialog.showMessageBox({
      type: 'info', title: '已是最新版本',
      message: `当前 v${current} 已是最新版本。${disabledNote}`, buttons: ['好的'],
    })
    return
  }

  const answer = await dialog.showMessageBox({
    type: 'info',
    title: '发现新版本',
    message: `发现新版本 ${found.version}（来源：${found.provider}）。\n是否现在下载？${disabledNote}`,
    buttons: ['下载', '稍后'],
    defaultId: 0, cancelId: 1,
  })
  if (answer.response !== 0) return

  const win = isWindows()
  try {
    const rawDir = updates.downloadDir || (win
      ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'dsh-deepin-shell', 'updates')
      : '~/.dsh-desktop/updates')
    const destDir = rawDir === '~' || rawDir === '~/.dsh-desktop/updates'
      ? join(homedir(), '.dsh-desktop', 'updates')
      : (rawDir.startsWith('~/') ? join(homedir(), rawDir.slice(2)) : rawDir)
    mkdirSync(destDir, { recursive: true })
    const { path } = await downloadDeb({
      url: found.asset.url,
      destDir,
      fileName: found.asset.name,
      fsImpl: { writeFileSync },
    })
    const message = buildInstallMessage({
      version: found.version, installerPath: path, provider: found.provider, platform: process.platform,
    })
    if (win) {
      const installAnswer = await dialog.showMessageBox({
        type: 'info', title: '下载完成', message,
        buttons: ['立即安装', '稍后'], defaultId: 0, cancelId: 1,
      })
      if (installAnswer.response !== 0) return
      // ShellExecute 不依赖 PATH，GUI 进程可直接拉起 NSIS 安装界面。
      const openError = await shell.openPath(path)
      if (openError) {
        await dialog.showMessageBox({
          type: 'warning', title: '无法启动安装程序',
          message: `无法启动安装程序：${openError}\n\n请手动双击运行：\n${path}`,
          buttons: ['好'],
        })
        return
      }
      // 主动退出旧版，避免自升级时占用安装目录文件。
      shuttingDown = true
      app.quit()
      return
    }
    await installDownloadedDeb({ path, version: found.version, provider: found.provider, message })
  } catch (error) {
    await dialog.showMessageBox({
      type: 'warning', title: '下载失败',
      message: `新版${win ? '安装包' : ' deb'}下载失败：${String(error?.message ?? error)}\n\n你可以稍后从项目 Release 页手动下载。`,
      buttons: ['好'],
    })
  }
}

/**
 * 把下载好的 deb 装上去：体验等同于用户自己双击这个 deb 文件。
 *
 * 首选系统的图形包安装器（Deepin/UOS 的「软件包安装器」、Debian/Ubuntu 的 GDebi）——
 * 双击 deb 时系统拉起的就是它，密码由 polkit 弹窗输入，不需要用户开终端敲命令。
 * 没有图形安装器时退到 pkexec（同样是 polkit 弹密码框，仍免终端），
 * 再不行才给出手动命令。
 *
 * @param {object} opts
 * @param {string} opts.path - 已下载的 deb 绝对路径
 * @param {string} opts.version - 目标版本
 * @param {string} [opts.provider] - 更新源
 * @param {string} [opts.message] - 下载完成提示正文
 */
async function installDownloadedDeb({ path, version, provider, message }) {
  const plan = resolveDebInstallPlan({ lookup: (name) => (commandExists(name) ? name : null) })
  if (plan.mode === DEB_INSTALL_MODES.MANUAL) {
    // 没有任何图形安装器：退回到「给命令 + 复制到剪贴板」。
    await dialog.showMessageBox({
      type: 'info', title: '下载完成', message, buttons: ['好的'],
    })
    try {
      const { clipboard } = await import('electron')
      clipboard.writeText(buildManualInstallCommand(path))
    } catch { /* 剪贴板不可用时忽略，命令已在提示里给出 */ }
    return
  }

  const answer = await dialog.showMessageBox({
    type: 'info',
    title: '下载完成',
    message: `${message}\n\n现在打开「${plan.label}」完成升级？（等同于双击该 deb 文件，密码在系统弹窗中输入）`,
    buttons: ['立即安装', '稍后'],
    defaultId: 0, cancelId: 1,
  })
  if (answer.response !== 0) {
    // 用户选择稍后：仍把命令复制到剪贴板，方便随时手动装。
    try {
      const { clipboard } = await import('electron')
      clipboard.writeText(buildManualInstallCommand(path))
    } catch { /* 忽略 */ }
    return
  }

  try {
    await runDebInstall(plan, path)
  } catch (error) {
    await dialog.showMessageBox({
      type: 'warning', title: '无法启动安装器',
      message: `启动「${plan.label}」失败：${String(error?.message ?? error)}\n\n请手动执行：\n${buildManualInstallCommand(path)}`,
      buttons: ['好'],
    })
    return
  }
  // 安装器已拉起：提示用户完成后重启应用。
  await dialog.showMessageBox({
    type: 'info',
    title: '安装器已打开',
    message: `请在「${plan.label}」窗口中确认并输入密码完成升级。\n\n安装完成后重新启动本应用即可使用 ${version}。`,
    buttons: ['好的'],
  })
  // 后台盯着已装版本：装完直接问要不要重启，省得用户自己判断。
  watchUpgradeApplied(version)
}

/**
 * 读已安装的壳版本（dpkg），读不到返回 null。
 * @returns {string | null}
 */
function installedShellVersion() {
  try {
    const res = spawnSync('dpkg-query', ['-W', '-f=${Version}', 'dsh-deepin-shell'], { encoding: 'utf8' })
    if (res.status !== 0) return null
    const value = String(res.stdout ?? '').trim()
    return value || null
  } catch {
    return null
  }
}

/**
 * 轮询已装版本，装到目标版本后询问是否立即重启应用。
 *
 * 图形安装器是独立进程，壳这边拿不到它的退出码，只能看系统里的包版本。
 * @param {string} version - 目标版本（可带 v 前缀）
 */
function watchUpgradeApplied(version, { timeoutMs = 30 * 60 * 1000, intervalMs = 3000 } = {}) {
  const target = String(version ?? '').replace(/^v/i, '')
  const deadline = Date.now() + timeoutMs
  const timer = setInterval(() => {
    if (shuttingDown) { clearInterval(timer); return }
    if (Date.now() > deadline) { clearInterval(timer); return }
    const current = installedShellVersion()
    if (!current || compareVersions(current, target) < 0) return
    clearInterval(timer)
    dialog.showMessageBox({
      type: 'info', title: '升级完成',
      message: `已升级到 v${current}。是否立即重启应用？`,
      buttons: ['立即重启', '稍后'], defaultId: 0, cancelId: 1,
    }).then((answer) => {
      if (answer.response !== 0) return
      shuttingDown = true
      app.relaunch()
      app.quit()
    }).catch(() => {})
  }, intervalMs)
  timer.unref?.()
}

/** 重新读取配置（更新内核后重载路径用）。 */
function reloadConfig() {
  return loadConfig({ shellRoot: SHELL_ROOT, home: homedir() })
}

/** 取当前已装内核的版本串（探测失败返回 null）。 */
function localKernelVersion() {
  try {
    const check = detectKernel({
      systemDsh: config.launcher?.systemDsh ?? '',
      nodeBinDir: config.launcher?.nodeBinDir ?? '',
    })
    return check.ok && check.version ? String(check.version).trim() : null
  } catch {
    return null
  }
}

/**
 * 「检查内核更新」：对比国内源上的 @deepseek-ai/dsh 最新版。
 * 与 checkForUpdates（壳自身 deb/exe）完全独立。发现新版→弹窗征询→同意后
 * 用国内源下载安装（停内核避免占用）→重载配置→重启内核使新版生效。
 * 只在用户点击时联网，不做后台轮询。
 */
async function checkKernelUpdate() {
  if (kernelUpdateInProgress) return
  kernelUpdateInProgress = true
  try {
    const current = localKernelVersion()
    if (!current) {
      await dialog.showMessageBox({
        type: 'warning', title: '检查内核更新',
        message: '未找到可运行的 dsh 内核，无法检查版本。请先启动一次内核或运行运行时自举。',
        buttons: ['好'],
      })
      return
    }
    const result = await fetchLatestKernelVersion()
    if (!result.version) {
      await dialog.showMessageBox({
        type: 'warning', title: '检查内核更新',
        message: kernelCheckFailedMessage(result.error), buttons: ['好'],
      })
      return
    }
    const latest = result.version
    if (!isKernelUpdateAvailable(latest, current)) {
      await dialog.showMessageBox({
        type: 'info', title: '检查内核更新',
        message: kernelUpToDateMessage(current), buttons: ['好的'],
      })
      return
    }

    const answer = await dialog.showMessageBox({
      type: 'info', title: '发现内核新版本',
      message: kernelUpdateMessage({ current, latest }),
      buttons: ['更新', '稍后'], defaultId: 0, cancelId: 1,
    })
    if (answer.response !== 0) return

    // 专用日志（追加，不清空）：bootstrap.log 里还混着启动自举，更新失败现场单独留档。
    const logDir = join(homedir(), '.dsh-desktop')
    const logPath = join(logDir, 'kernel-update.log')
    try {
      mkdirSync(logDir, { recursive: true })
      writeFileSync(logPath, `\n===== ${new Date().toISOString()} 更新内核 ${current} → ${latest} =====\n`, 'utf8')
    } catch { /* 日志目录不可写时仍继续更新，只影响诊断信息 */ }

    // 停当前内核，避免 Windows 上文件被占用、Linux 上旧进程继续占用端口。
    stage('正在更新内核…')
    try {
      if (kernel) await kernel.stop()
    } catch { /* 停止失败也继续尝试更新 */ }

    const win = isWindows()
    const script = win
      ? join(SHELL_ROOT, 'tools', 'bootstrap.ps1')
      : join(SHELL_ROOT, 'tools', 'bootstrap.sh')
    const args = win
      ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'update-dsh']
      : [script, 'update-dsh']
    // Windows 下按名字 spawn powershell.exe 在裁剪后的 PATH 里会 ENOENT（IL5VIJ）：
    // 解析到 System32\WindowsPowerShell\v1.0 下的绝对路径，并补齐子进程 PATH。
    const cmd = win ? (systemBin('powershell.exe', { env: process.env }) ?? 'powershell.exe') : systemBash()
    const updateEnv = {
      ...process.env,
      PATH: win
        ? repairWindowsPath(process.env.PATH, {
          nodeBinDir: config.launcher?.nodeBinDir || '',
          env: process.env,
        })
        : ensureUnixSystemPath(process.env.PATH, { nodeBinDir: config.launcher?.nodeBinDir || '' }),
    }
    const run = await runKernelUpdateScript({ cmd, args, cwd: SHELL_ROOT, logPath, env: updateEnv })

    let failure = null
    if (!run.ok) {
      failure = kernelUpdateFailedMessage({ error: run.error, logPath })
    } else {
      // 关键：不能只凭脚本退出码报成功。必须重新读配置并核对实际版本——
      // 机器存在多份内核时，旧实现可能只更新了另一份，导致「更新成功」却仍是旧版。
      let after = null
      try {
        config = reloadConfig()
        after = localKernelVersion()
      } catch { /* 继续用旧配置重启 */ }
      if (isKernelUpdateAvailable(latest, after)) {
        failure = kernelVerifyFailedMessage({ current: after, latest, logPath })
      }
    }

    if (!failure) {
      // 等内核真正起来再报成功，避免「提示已更新」后紧接着跳到错误页。
      try {
        if (!shuttingDown) await launchKernel()
      } catch (error) {
        failure = kernelUpdateFailedMessage({
          error: `内核重启失败：${String(error?.message ?? error)}`, logPath,
        })
      }
    } else {
      // 无论更新成功与否都尝试把内核拉起来，避免用户停在无内核状态。
      if (!shuttingDown) launchKernel().catch((error) => showError(String(error?.message ?? error)))
    }

    if (failure) {
      await dialog.showMessageBox({
        type: 'warning', title: '内核更新失败', message: failure, buttons: ['好'],
      })
    } else {
      await dialog.showMessageBox({
        type: 'info', title: '内核已更新',
        message: kernelUpdatedMessage(latest), buttons: ['好的'],
      })
    }
  } finally {
    kernelUpdateInProgress = false
  }
}

function installAppMenu() {
  const template = buildAppMenuTemplate({ platform: process.platform, appName: 'DeepSeek Harness' }, {
    showAbout: () => app.showAboutPanel(),
    checkUpdate: () => { checkForUpdates().catch((error) => showError(String(error?.message ?? error))) },
    checkKernelUpdate: () => { checkKernelUpdate().catch((error) => showError(String(error?.message ?? error))) },
    quit: () => { shuttingDown = true; app.quit() },
    reload: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload() },
    toggleDevTools: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.toggleDevTools() },
  })
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/**
 * 显示主窗口：窗口被意外销毁（如旧版遗留的 null）时重建，否则取消最小化并聚焦。
 * 托盘左键/双击与右键菜单统一走这里，避免「mainWindow 为 null 直接 return」的死角。
 */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow()
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function buildTray() {
  try {
    const iconPath = trayIconPath()
    if (!iconPath) {
      console.error('[shell] 托盘图标路径解析为空，跳过托盘创建（检查 resources/win/app.ico 是否随包）')
      return
    }
    tray = new Tray(iconPath)
    const menu = Menu.buildFromTemplate(makeTrayMenuTemplate())
    tray.setToolTip('DeepSeek Harness 桌面版')
    tray.setContextMenu(menu)
    // Windows 常用左键单击/双击托盘图标唤回窗口；Electron 不会因设了右键菜单就自动处理左键。
    tray.on('click', showMainWindow)
    tray.on('double-click', showMainWindow)
  } catch (error) {
    // 托盘在无桌面环境时可能不可用（Linux headless）；但 Windows 上创建失败通常是
    // 图标路径问题，必须留日志，否则又变成「静默没有托盘」难以排查。
    console.error('[shell] 托盘创建失败：', error?.message ?? error)
  }
}

function wireIpc() {
  ipcMain.on('shell:set-busy', (_e, busy) => {
    appBusy = Boolean(busy)
    if (tray) tray.setToolTip(appBusy ? 'DeepSeek Harness 桌面版（生成中）' : 'DeepSeek Harness 桌面版')
  })
  ipcMain.on('shell:notify', (_e, title, body) => {
    if (Notification.isSupported()) {
      new Notification({ title, body, icon: windowIconPath() ?? undefined }).show()
    }
  })
  ipcMain.on('shell:retry', () => launchKernel().catch((error) => showError(String(error?.message ?? error))))

  // 平台登录：内核把授权链接渲染成页面里的 <a>，DOM 观察脚本发现后经此桥交主进程。
  // 先白名单复核，再补主题，最后用系统浏览器打开 —— 只认 DeepSeek 平台授权地址。
  ipcMain.on('shell:open-login', (_e, raw) => {
    const url = withPlatformLoginTheme(raw, nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
    if (url === null || isPlatformLoginUrl(url) === null) {
      console.warn('[shell] 拒绝打开非平台授权链接')
      return
    }
    shell.openExternal(url).catch(() => undefined)
  })

  // 反馈问卷的 device_info（不读取任何密钥/凭据，只给环境描述）。
  ipcMain.handle('shell:device-info', () => {
    return `desktop=${process.platform};arch=${process.arch};shell=dsh-deepin-shell/${app.getVersion()}`
  })

  // 桌面 onboarding 只问“有没有密钥”，这里不读取值；用内核 home 下凭据文件是否存在近似判断。
  // 实际内核把凭据写在 ~/.dsh/.credentials.yaml（Windows 同样），不能只认旧的
  // credentials.json / auth.json，否则已登录用户仍被 onboarding 挡住。
  ipcMain.handle('shell:has-api-key', () => {
    try {
      const home = config.kernel?.homeSubdir ?? join(homedir(), '.dsh')
      return ['credentials.json', 'auth.json', '.credentials.yaml', 'credentials.yaml']
        .some((name) => existsSync(join(home, name)))
    } catch {
      return false
    }
  })
}

app.whenReady().then(() => {
  // 双保险：无单实例锁的第二实例即使 whenReady 意外触发，也不建窗口/内核。
  if (!gotLock) return
  try {
    config = reloadConfig()
  } catch (error) {
    showError(`配置读取失败：${error.message}`)
    return
  }
  restartPolicy = new RestartPolicy(config.supervisor ?? {})
  installProtocol()
  installAppMenu()
  wireIpc()
  mainWindow = createWindow()
  buildTray()

  launchKernel().catch((error) => showError(String(error?.message ?? error)))

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
})

app.on('before-quit', async () => {
  shuttingDown = true
  await stopLanProxy()
  if (kernel) await kernel.stop()
})

app.on('window-all-closed', () => {
  // 桌面壳常驻托盘，不随窗口关闭退出。
})
