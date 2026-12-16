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
 * 真正要求 ≥22.24 的是内核，由 bootstrap.sh 保证。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

import { loadConfig } from '../src/config.js'
import { ensureKernel } from '../src/kernel-ensure.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SHELL_ROOT = resolve(__dirname, '..')
const MAIN_ENTRY = join(SHELL_ROOT, 'src', 'main.js')
const RUNTIME_DIR = join(homedir(), '.dsh-desktop', 'runtime')

const log = (...parts) => process.stdout.write(`[dsh-launch] ${parts.join(' ')}\n`)
const fail = (...parts) => process.stderr.write(`[dsh-launch] ${parts.join(' ')}\n`)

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
      const candidate = join(RUNTIME_DIR, dir, 'electron')
      if (existsSync(candidate)) return candidate
    }
  }
  const seen = new Set()
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    const candidate = join(dir, 'electron')
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** 同步跑一个 tools/ 下的 bash 脚本，stdio 直接继承，便于用户看到进度。 */
function runBash(script, args = []) {
  return spawnSync('bash', [join(__dirname, script), ...args], {
    cwd: SHELL_ROOT,
    stdio: 'inherit',
    env: process.env,
  })
}

function reloadConfig() {
  return loadConfig({ shellRoot: SHELL_ROOT, home: homedir() })
}

function main() {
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
      fail(`运行时自举失败（退出码 ${result.status}），请查看 ~/.dsh-desktop/bootstrap.log`)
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
    fail('仍无法定位 Electron。请手动执行：bash tools/bootstrap.sh install')
    process.exit(5)
  }

  // 内核就绪：系统没装 dsh（postinst 跳过预下载/下载失败/离线后补装 Electron）
  // 时，跑一次 bootstrap 补齐，而不是让主进程直接报「未找到内核」。
  const ensured = ensureKernel({ config, runBash, reloadConfig, log, fail, bootstrapCommand: 'visible-install' })
  config = ensured.config
  if (!ensured.check.ok) {
    fail(`内核不可用（${ensured.check.reason ?? 'unknown'}）。请执行：bash tools/bootstrap.sh install`)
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
  const args = [...extraArgs, MAIN_ENTRY]
  const env = { ...process.env }
  if (config.launcher?.nodeBinDir && !env.PATH?.startsWith(config.launcher.nodeBinDir)) {
    env.PATH = `${config.launcher.nodeBinDir}:${env.PATH || ''}`
  }

  log(`启动 Electron：${electron}`)
  log(`主进程入口：${MAIN_ENTRY}`)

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
      // 子进程被信号终止时，把同一信号转发给自身，保持与直接运行 Electron
      // 一致的退出语义（上层拿到 128+signal）。
      try {
        process.kill(process.pid, signal)
      } catch {
        process.exit(128)
      }
      return
    }
    process.exit(code ?? 0)
  })

  // 父进程收到终止信号时转给 Electron，让它有机会走 before-quit 收内核。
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
