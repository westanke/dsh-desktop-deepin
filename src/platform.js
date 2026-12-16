/**
 * Deepin / UOS 平台适配。纯函数 + 只读探测，尽量不依赖 Electron。
 *
 * 覆盖需求文档里的四个 Deepin/UOS 专属坑：
 *  1. /etc/timezone 是 Asia/Beijing / PRC 等 Chromium 不认的名字 → 映射为 Asia/Shanghai
 *  2. 终端模拟器缺失 → 按固定顺序降级
 *  3. 原生目录对话框（zenity/kdialog）不一定存在 → 探测后降级浏览模式
 *  4. 首次双击「是否信任该应用」提示 → 文档说明（见 README）
 * @module platform
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

/** 终端模拟器降级顺序（需求文档指定）。 */
export const TERMINAL_CANDIDATES = Object.freeze([
  'deepin-terminal',
  'x-terminal-emulator',
  'gnome-terminal',
  'konsole',
  'xfce4-terminal',
])

/**
 * Chromium/Electron 不认识但 Deepin/UOS 上常见的时区名 → 规范化映射。
 * 注意：这不是完整 IANA 列表，只处理实测会出错的那几个。
 */
export const TZ_ALIASES = Object.freeze({
  'asia/beijing': 'Asia/Shanghai',
  'prc': 'Asia/Shanghai',
  'china': 'Asia/Shanghai',
  'utc': 'UTC',
  'asia/chongqing': 'Asia/Shanghai',
  'asia/shanghai': 'Asia/Shanghai',
})

/**
 * 决定该用哪个 TZ 值传给 Electron 子进程。
 *
 * 优先级：显式环境变量 TZ > 读 /etc/timezone 并映射。任何无法识别的值
 * 都原样返回（让 Chromium 自己决定），不擅自塞一个错的。
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string} [options.etcTimezone] - /etc/timezone 内容，便于测试注入
 * @returns {string | undefined} 需要设置的 TZ；undefined 表示不动
 */
export function resolveTimezone({ env = process.env, etcTimezone } = {}) {
  const explicit = env.TZ
  if (typeof explicit === 'string' && explicit.length > 0) return normalizeTimezone(explicit)
  let raw = etcTimezone
  if (raw === undefined) {
    try {
      raw = readFileSync('/etc/timezone', 'utf8')
    } catch {
      return undefined
    }
  }
  const name = raw.trim()
  if (name.length === 0) return undefined
  return normalizeTimezone(name)
}

/** 把单个时区名按别名表（大小写不敏感）规范化。 */
export function normalizeTimezone(name) {
  return TZ_ALIASES[name.toLowerCase()] ?? name
}

/**
 * PATH 中查找可执行文件。用 `command -v` 语义，纯 Node 实现，避免 shell 依赖。
 * @param {string} name
 * @param {string} [pathValue]
 */
export function which(name, pathValue = process.env.PATH ?? '') {
  if (name.includes('/')) return existsSync(name) ? name : null
  for (const dir of pathValue.split(':')) {
    if (dir.length === 0) continue
    const candidate = joinPath(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** 极简路径拼接，避免为纯字符串逻辑引入 path 模块耦合到测试。 */
function joinPath(dir, name) {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
}

/**
 * 按降级链挑第一个存在的终端模拟器。
 * @param {string[]} candidates
 * @param {(name: string) => string | null} lookup
 * @returns {string | null} 找到的终端命令名；全都没有返回 null
 */
export function pickTerminal(candidates = TERMINAL_CANDIDATES, lookup = (name) => which(name)) {
  for (const name of candidates) {
    if (lookup(name) !== null) return name
  }
  return null
}

/** 原生目录对话框工具，按优先级。 */
export const DIALOG_CANDIDATES = Object.freeze(['zenity', 'kdialog'])

/**
 * 决定目录选择器策略。
 *
 * 需求：Linux 无 zenity/kdialog 时降级为浏览模式，且**后端与客户端 surface
 * 成对挂载**（见 shell-patch.js）。这里只负责决定 auto 的落点。
 *
 * @param {object} options
 * @param {string} options.configured - 配置里的 directoryPicker 值
 * @param {(name: string) => string | null} [options.lookup]
 * @returns {'native' | 'browse'} 最终策略
 */
export function resolveDirectoryPicker({ configured = 'auto', lookup = (name) => which(name) }) {
  if (configured === 'native') return 'native'
  if (configured === 'browse') return 'browse'
  // auto：有任一原生工具就走原生，否则降级浏览。
  const hasNative = DIALOG_CANDIDATES.some((name) => lookup(name) !== null)
  return hasNative ? 'native' : 'browse'
}

/**
 * 在 deepin-terminal 等里打开一条命令（用于后台补齐下载的可见终端）。
 * 走 shell 引号转义，安全处理任意路径。
 * @param {string} terminal - 终端命令名
 * @param {string} command - 要在终端里执行的 shell 命令
 */
export function terminalLaunchArgs(terminal, command) {
  const quoted = `'${command.replaceAll("'", `'\\''`)}'`
  // deepin-terminal 不认 GNOME 的 `-- cmd`，要用它自己的 -C/--run-script；
  // --keep-open 让脚本跑完后窗口留着，用户能看清进度与结果。
  if (terminal === 'deepin-terminal') return ['-C', command, '--keep-open']
  if (terminal === 'konsole') return ['-e', 'bash', '-lc', command]
  if (terminal === 'xfce4-terminal') return ['-e', `bash -lc ${quoted}`]
  if (terminal === 'gnome-terminal') return ['--', 'bash', '-lc', command]
  // x-terminal-emulator 在 Deepin 上常是 deepin-terminal 的别名。
  return ['--', 'bash', '-lc', command]
}

/** 是否处于 SSH 会话（不自动打开浏览器）。 */
export function inSshSession(env = process.env) {
  return typeof env.SSH_CONNECTION === 'string' && env.SSH_CONNECTION.length > 0
}
