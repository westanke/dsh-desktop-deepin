#!/usr/bin/env node
/**
 * Node 启动器：读配置 → 解析 Electron 绝对路径 → 补齐运行时与默认插件 →
 * spawn Electron 主进程 src/main.js → 把退出码/信号原样交给上层。
 *
 * 为什么用 Node 而不是纯 shell：package.json 声明 "type": "module"、入口是
 * src/main.js；直接 import 项目自己的 config.js 读配置，比 shell 里 grep
 * 片段更稳，也避免把「Electron 路径解析」在两处各写一遍。
 *
 * 本脚本只依赖 Node 内置模块 + 项目自己的纯函数模块，可在任意 ≥18 的 Node 上跑。
 * 真正要求 ≥22.24 的是内核，由 bootstrap.sh / bootstrap.ps1 保证。
 * Windows（v1.1）：自举改调 bootstrap.ps1，Electron 名为 electron.exe，
 * PATH 分隔符为分号；Linux 行为完全不变。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, openSync, closeSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, platform } from 'node:os'

import { loadConfig } from '../src/config.js'
import { ensureKernel } from '../src/kernel-ensure.js'
import { isWindows, pathDelimiter, runtimeDir, ensureUnixSystemPath } from '../src/platform.js'
import { repairWindowsPath } from '../src/win-system.js'
import { initLog, appendLog, logPath, formatLine } from '../src/win-log.js'

const IS_WIN = isWindows(platform())
const DELIM = pathDelimiter(platform())
// 上游（开机启动文件夹 → launcher.vbs → launcher.bat）可能传入只含私有 node 目录的
// PATH，连 System32 都没有；先修复本进程 PATH，否则后面 spawn powershell/bash 都 ENOENT。
if (IS_WIN) {
  process.env.PATH = repairWindowsPath(process.env.PATH, { env: process.env, platform: 'win32' })
} else {
  // Linux/UOS 同样可能继承被裁剪的 PATH，补齐 /usr/bin:/bin 保证 bootstrap.sh 可运行。
  process.env.PATH = ensureUnixSystemPath(process.env.PATH)
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const SHELL_ROOT = resolve(__dirname, '..')
const MAIN_ENTRY = join(SHELL_ROOT, 'src', 'main.js')
// 与 bootstrap.ps1 / bootstrap.sh 的落点一致（配置里的绝对路径优先，这里只是降级扫描用）。
const RUNTIME_DIR = runtimeDir(homedir(), process.env, platform())

// 启动日志统一到安装根 dsh.log（续四问题二）：控制台仍输出（--console 诊断可见），
// 同时追加到统一日志；IS_WIN 才落盘（Linux/UOS 保留原样，避免行为漂移）。
// 初始化在 main() 里做，这里只闭包引用 dshLogRoot（null=未初始化，跳过落盘）。
let dshLogRoot = null
const log = (...parts) => {
  const msg = parts.join(' ')
  process.stdout.write(`[dsh-launch] ${msg}\n`)
  if (IS_WIN && dshLogRoot) appendLog(dshLogRoot, 'launch', msg)
}
const fail = (...parts) => {
  const msg = parts.join(' ')
  process.stderr.write(`[dsh-launch] ${msg}\n`)
  if (IS_WIN && dshLogRoot) appendLog(dshLogRoot, 'launch', `错误：${msg}`)
}

/**
 * 解析 Electron：配置指定（绝对路径优先）→ 私有 runtime 目录（版本号最大的）→ PATH。
 * @param {string} configured
 * @returns {string | null}
 */
function findElectron(configured) {
  if (configured) {
    const p = isAbsolute(configured) ? configured : resolve(SHELL_ROOT, configured)
    if (existsSync(p)) return p
  }
  if (existsSync(RUNTIME_DIR)) {
    const dirs = readdirSync(RUNTIME_DIR)
      .filter((name) => /^electron-v/.test(name))
      .sort()
      .reverse()
    for (const dir of dirs) {
      // Windows zip 解压后 exe 在根；Linux tarball 在 electron-vX/electron。
      for (const rel of IS_WIN ? ['electron.exe'] : ['electron']) {
        const candidate = join(RUNTIME_DIR, dir, rel)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  const seen = new Set()
  for (const dir of (process.env.PATH || '').split(DELIM)) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    const candidate = join(dir, IS_WIN ? 'electron.exe' : 'electron')
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 同步跑一个 tools/ 下的引导脚本，stdio 直接继承，便于用户看到进度。
 * Linux 跑 .sh（bash）；Windows 跑 .ps1（powershell，允许脚本执行策略）。
 */
/** 脚本名按平台改写扩展名：bootstrap.sh → bootstrap.ps1。 */
function scriptFor(script) {
  return IS_WIN ? script.replace(/\.sh$/, '.ps1') : script
}
function runBootstrap(script, args = []) {
  const resolved = scriptFor(script)
  if (IS_WIN) {
    return spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', join(__dirname, resolved), ...args,
    ], { cwd: SHELL_ROOT, stdio: 'inherit', env: process.env })
  }
  return spawnSync('bash', [join(__dirname, resolved), ...args], {
    cwd: SHELL_ROOT,
    stdio: 'inherit',
    env: process.env,
  })
}
// 保留旧名，ensureKernel 通过 runBash 注入点调用；传 .sh 名，内部按平台改写。
const runBash = runBootstrap

function reloadConfig() {
  return loadConfig({ shellRoot: SHELL_ROOT, home: homedir() })
}

function main() {
  // 统一日志初始化（续四问题二）：必须先于其它所有 log/fail 调用。
  if (IS_WIN) {
    dshLogRoot = SHELL_ROOT
    try {
      const shellPkg = JSON.parse(readFileSync(join(SHELL_ROOT, 'package.json'), 'utf8'))
      initLog(SHELL_ROOT, { tag: 'launch', version: shellPkg.version ?? '', pid: process.pid })
      // 传给子脚本（bootstrap/install-plugins）让它们写同一文件；缺失时它们各自兜底。
      process.env.DSH_LOG_FILE = logPath(SHELL_ROOT)
    } catch {
      // 初始化失败不阻断启动，log/fail 仍有控制台输出。
    }
  }
  let config
  try {
    config = reloadConfig()
  } catch (error) {
    fail(`配置读取失败：${error?.message ?? error}`)
    process.exit(2)
  }

  let electron = findElectron(config.launcher?.electron)
  if (!electron) {
    // visible-install：确实需要下载时弹一个可见终端窗口显示进度，
    // 已就绪则零弹窗直接返回；无图形显示时自动降级为前台下载。
    log('未找到 Electron，正在补齐运行时（国内源，仅首次下载）…')
    const result = runBash('bootstrap.sh', ['visible-install'])
    if (result.error) {
      fail(`无法启动自举脚本：${result.error.message}`)
      process.exit(3)
    }
    if (result.status !== 0) {
      const logFile = IS_WIN ? '%LOCALAPPDATA%\\dsh-deepin-shell\\bootstrap.log' : '~/.dsh-desktop/bootstrap.log'
      fail(`运行时自举失败（退出码 ${result.status}），请查看 ${logFile}`)
      process.exit(4)
    }
    // 自举会写回用户覆盖份配置，重新读一次才能拿到最新的 electron 路径。
    try {
      config = reloadConfig()
    } catch (error) {
      log(`重新读配置失败（继续用旧配置）：${error?.message ?? error}`)
    }
    electron = findElectron(config.launcher?.electron)
  }
  if (!electron) {
    // bootstrap.sh 在检测到另一个安装进程持锁时会 exit 0 跳过（本次不装），
    // 于是 reloadConfig 后仍可能没有 electron —— 此时最可能是并发安装还没完成。
    fail(IS_WIN
      ? '仍无法定位 Electron：可能另一个安装进程正在进行，请稍等几秒后重试；或手动运行 tools\\bootstrap.ps1'
      : '仍无法定位 Electron：可能另一个安装进程正在进行，请稍等几秒后重试；或手动执行 bash tools/bootstrap.sh install')
    process.exit(5)
  }

  // 内核就绪：系统没装 dsh（postinst 跳过预下载/下载失败/离线后补装 Electron）
  // 时，跑一次 bootstrap 补齐，而不是让主进程直接报「未找到内核」。
  const ensured = ensureKernel({
    config, runBash, reloadConfig, log, fail,
    bootstrapCommand: 'visible-install',
    bootstrapHint: IS_WIN ? '.\\tools\\bootstrap.ps1' : 'bash tools/bootstrap.sh install',
  })
  config = ensured.config
  if (!ensured.check.ok) {
    const detail = ensured.check.versionError ? `，原因：${ensured.check.versionError}` : ''
    fail(`内核不可用（${ensured.check.reason ?? 'unknown'}${detail}）。请执行：${IS_WIN ? 'tools\\bootstrap.ps1' : 'bash tools/bootstrap.sh install'}`)
    process.exit(8)
  }

  // 首次启动 / 升级后补齐四个默认插件。install-plugins.sh 自己保证
  // 「已装不覆盖、失败不阻断」，这里只看它有没有被配置关掉。
  if (config.plugins?.ensureOnStart !== false) {
    const result = runBash('install-plugins.sh')
    if (result.status !== 0) {
      log('插件补齐脚本返回非零，继续启动壳（失败不阻断）。')
    }
  }

  // 允许用环境变量给 Electron 追加参数，例如 --no-sandbox / --disable-gpu。
  const extraArgs = (process.env.DSH_ELECTRON_ARGS || '').split(/\s+/).filter(Boolean)
  // Electron app path：所有平台都传 SHELL_ROOT 目录（Electron 读根 package.json 的
  // main/type/version，app.getVersion() 才是真实壳版本）。此前 Linux/UOS 传 MAIN_ENTRY
  // 导致 appPath 落在 src/、读不到根 package.json → 检查更新显示 v45.3.0（Electron 版本），
  // 与 Windows 续三问题一同根因，一并修复。
  const appPath = SHELL_ROOT
  const args = [...extraArgs, appPath]
  const env = { ...process.env }
  // Windows：补齐 System32 / WindowsPowerShell\v1.0 后再前插 nodeBinDir（issue IL5VIJ）。
  if (IS_WIN) {
    env.PATH = repairWindowsPath(env.PATH, { nodeBinDir: config.launcher?.nodeBinDir || '', env: process.env })
  } else {
    env.PATH = ensureUnixSystemPath(env.PATH, { nodeBinDir: config.launcher?.nodeBinDir || '' })
  }

  log(`启动 Electron：${electron}`)
  log(`主进程入口：${appPath}`)

  // Windows：从架构上解耦控制台（issue IL3QIA 续二问题二）。
  // v1.2.1 的 hideConsoleWindow 用 PowerShell 子进程 hide 自己的控制台，隐藏不了
  // 祖父 cmd.exe /c launcher.bat 的窗口；且 ConPTY/Windows Terminal 下 P/Invoke
  // 隐藏伪控制台句柄也无效。根治：Electron 用 detached + windowsHide 独立启动，
  // stdio 重定向到日志文件（保留诊断），父 launch.js 随即退出 → cmd 窗口关闭，
  // Electron 成为独立 GUI 进程，由窗口/托盘控制生命周期。
  // 启动阶段（自举/插件/内核检查）的错误仍在 spawn 之前输出到可见控制台，不受影响。
  if (IS_WIN) {
    // Electron stdout/stderr 并入统一 dsh.log（续四问题二），不再单独写 electron.log。
    const electronLog = IS_WIN && dshLogRoot ? logPath(dshLogRoot) : join(RUNTIME_DIR, 'electron.log')
    let logFd
    try { logFd = openSync(electronLog, 'a') } catch { /* 日志失败不阻断启动 */ }
    /** @type {import('node:child_process').ChildProcess} */
    let child
    try {
      // 不能设 windowsHide:true（issue IL3QIA 续三问题三）：它让 Electron 主窗以
      // SW_HIDE 状态创建，即使 main.js 里 show:true 也 isVisible()=false，用户要点
      // 托盘才出来。electron.exe 是 GUI 子系统程序，detached + stdio 重定向已足够
      // 让 cmd 窗口随父退出而关闭，无需 windowsHide。
      child = spawn(electron, args, {
        cwd: SHELL_ROOT, env, detached: true,
        stdio: logFd === undefined ? 'ignore' : ['ignore', logFd, logFd],
      })
    } catch (error) {
      fail(`Electron 启动失败：${error?.message ?? error}`)
      if (logFd !== undefined) closeSync(logFd)
      process.exit(6)
    }
    let spawned = false
    child.once('spawn', () => { spawned = true })
    child.on('error', (error) => {
      // spawn 失败（可执行文件不存在等）：此刻父进程还在，错误可见。
      fail(`Electron 进程错误：${error.message}`)
      process.exitCode = 7
    })
    // unref 后父进程不被子进程挂住；给 error 事件一个极短窗口再退出，
    // 确保 spawn 同步失败能被 stderr 捕获到。
    child.unref()
    setTimeout(() => {
      if (logFd !== undefined) closeSync(logFd)
      if (!spawned) {
        // spawn 事件未到但也没 error（罕见），保守留窗口让用户看到状态。
        log('Electron 启动中（独立进程），启动器退出。')
      }
      process.exit(0)
    }, 300)
    return
  }

  // 非 Windows：保持前台父进程行为（Linux/UOS 由桌面会话管理，无 cmd 黑框问题）。
  /** @type {import('node:child_process').ChildProcess} */
  let child
  try {
    child = spawn(electron, args, { cwd: SHELL_ROOT, env, stdio: 'inherit' })
  } catch (error) {
    fail(`Electron 启动失败：${error?.message ?? error}`)
    process.exit(6)
  }

  child.on('error', (error) => {
    fail(`Electron 进程错误：${error.message}`)
    process.exitCode = 7
  })

  child.on('exit', (code, signal) => {
    if (signal) {
      try {
        process.kill(process.pid, signal)
      } catch {
        process.exit(128)
      }
      return
    }
    process.exit(code ?? 0)
  })

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      if (child && child.exitCode === null && !child.killed) {
        try {
          child.kill(signal)
        } catch {
          // 子进程可能刚好退出，忽略。
        }
      }
    })
  }
}

main()
