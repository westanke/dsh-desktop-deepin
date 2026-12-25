/**
 * Linux 上「把下载好的 deb 装上去」的落地策略。
 *
 * 用户的真实期望是：点完「检查更新 → 下载」后，**像自己双击那个 deb 文件一样**
 * 直接把系统包安装器拉起来，在图形界面里确认、输密码、完成升级；而不是弹一串
 * `sudo apt install` 让用户自己复制到终端。Deepin / UOS 的默认处理器是
 * 「软件包安装器」（deepin-deb-installer），Debian / Ubuntu 常见的是 gdebi，
 * 两者都是图形界面 + polkit 授权，与双击 deb 的体验一致。
 *
 * 本模块只做「选谁、怎么拼参数、版本怎么比」的纯逻辑，不碰 Electron、
 * 不起进程，便于单测。
 *
 * @module deb-install
 */

import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { which } from './platform.js'

/** 常见的图形化 deb 安装器，按优先级排列。 */
export const DEB_GUI_INSTALLERS = Object.freeze([
  'deepin-deb-installer', // Deepin / UOS「软件包安装器」，双击 deb 的默认处理器
  'gdebi', // Debian / Ubuntu 通用图形安装器
])

/** 落地方式。 */
export const DEB_INSTALL_MODES = Object.freeze({
  /** 拉起图形安装器，等用户在界面里确认并授权。 */
  GUI: 'gui',
  /** 没有图形安装器时，用 pkexec 走 polkit 弹密码框，免终端完成安装。 */
  PKEXEC: 'pkexec',
  /** 都没有：退回复制命令给用户自己执行。 */
  MANUAL: 'manual',
})

/** GUI 进程从桌面启动时 PATH 可能很干净，兜底几个系统常规目录。 */
const EXTRA_BIN_DIRS = Object.freeze(['/usr/local/bin', '/usr/bin', '/bin'])

/**
 * 生成命令查找函数：先查当前 PATH，再查系统常规目录。
 *
 * @param {object} [options]
 * @param {string} [options.pathValue]
 * @returns {(name: string) => string | null}
 */
export function makeDebLookup({ pathValue = process.env.PATH ?? '' } = {}) {
  const full = [pathValue, ...EXTRA_BIN_DIRS].filter(Boolean).join(':')
  return (name) => which(name, full)
}

/**
 * 命令是否存在（绝对路径直接判断，相对路径走 PATH）。
 *
 * @param {string} name
 * @returns {boolean}
 */
export function commandExists(name) {
  if (name.includes('/')) return existsSync(name)
  return makeDebLookup()(name) !== null
}

/**
 * 选出可用的图形安装器。
 *
 * @param {(name: string) => string | null} lookup - 解析命令是否存在，返回路径或 null
 * @returns {string | null} 命中的命令名
 */
export function pickDebGuiInstaller(lookup) {
  for (const name of DEB_GUI_INSTALLERS) {
    if (lookup(name)) return name
  }
  return null
}

/**
 * 决定用哪种方式安装 deb。
 *
 * 优先级：图形安装器（与双击 deb 完全一致）> pkexec（polkit 弹密码框，
 * 仍然免终端）> 手动命令（最后兜底）。
 *
 * @param {object} [options]
 * @param {(name: string) => string | null} [options.lookup]
 * @returns {{mode: string, command: string, label: string}}
 */
export function resolveDebInstallPlan({ lookup = () => null } = {}) {
  const gui = pickDebGuiInstaller(lookup)
  if (gui) {
    return {
      mode: DEB_INSTALL_MODES.GUI,
      command: gui,
      label: gui === 'deepin-deb-installer' ? '软件包安装器' : 'GDebi',
    }
  }
  if (lookup('pkexec')) {
    return { mode: DEB_INSTALL_MODES.PKEXEC, command: 'pkexec', label: '系统授权安装' }
  }
  return { mode: DEB_INSTALL_MODES.MANUAL, command: '', label: '手动执行命令' }
}

/**
 * 拼出安装命令的参数。
 *
 * @param {{mode: string, command: string}} plan
 * @param {string} debPath - 已下载的 deb 绝对路径
 * @returns {string[]}
 */
export function buildDebInstallArgs(plan, debPath) {
  if (plan.mode === DEB_INSTALL_MODES.GUI) return [debPath]
  if (plan.mode === DEB_INSTALL_MODES.PKEXEC) return ['apt-get', 'install', '-y', debPath]
  return []
}

/**
 * 兜底时给用户复制到剪贴板的命令。
 *
 * @param {string} debPath
 * @returns {string}
 */
export function buildManualInstallCommand(debPath) {
  return `sudo apt install "${debPath}"`
}

/**
 * 比较两个版本串（忽略 v 前缀与后缀），a 大于 b 返回 1，相等 0，小于返回 -1。
 *
 * 只用于「装完没有 / 装到哪个版本」的判断，不做预发布排序（那是 kernel-update.js 的事）。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  const parse = (v) => {
    const core = String(v ?? '').trim().replace(/^v/i, '').split(/[-+]/)[0]
    const parts = core.split('.').map((n) => Number.parseInt(n, 10))
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0]
  }
  const av = parse(a)
  const bv = parse(b)
  for (let i = 0; i < 3; i += 1) {
    if (av[i] !== bv[i]) return av[i] > bv[i] ? 1 : -1
  }
  return 0
}

/**
 * 启动安装器。
 *
 * GUI 模式：拉起图形包安装器后立即返回（用户在界面里完成确认与授权），
 * 不能等它退出——图形安装器是独立进程，等它结束会长时间占住调用方。
 * PKEXEC 模式：pkexec 会弹 polkit 密码框，等它结束才知道装没装成，
 * 因此这一路等到退出码再返回。
 *
 * @param {{mode: string, command: string}} plan
 * @param {string} debPath
 * @param {{spawnImpl?: Function}} [options]
 * @returns {Promise<void>}
 */
export async function runDebInstall(plan, debPath, { spawnImpl = spawn } = {}) {
  const args = buildDebInstallArgs(plan, debPath)
  if (plan.mode === DEB_INSTALL_MODES.GUI) {
    await new Promise((resolve, reject) => {
      let child
      try {
        child = spawnImpl(plan.command, args, { detached: true, stdio: 'ignore' })
      } catch (error) {
        reject(error)
        return
      }
      child.on('error', reject)
      // 不等退出：图形安装器会一直开着等用户操作。
      child.unref?.()
      setTimeout(resolve, 600)
    })
    return
  }
  // pkexec：等它退出，才能判断授权是否通过。
  await new Promise((resolve, reject) => {
    const child = spawnImpl(plan.command, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) resolve()
      else reject(new Error(stderr.trim() || `安装程序退出码 ${code}`))
    })
  })
}
