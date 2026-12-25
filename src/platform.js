/**
 * 平台适配。纯函数 + 只读探测，尽量不依赖 Electron。
 *
 * Linux/Deepin/UOS 专属坑：
 *  1. /etc/timezone 是 Asia/Beijing / PRC 等 Chromium 不认的名字 → 映射为 Asia/Shanghai
 *  2. 终端模拟器缺失 → 按固定顺序降级
 *  3. 原生目录对话框（zenity/kdialog）不一定存在 → 探测后降级浏览模式
 *  4. 首次双击「是否信任该应用」提示 → 文档说明（见 README）
 *
 * Windows 适配（v1.1 新增）：PATH 分隔符、可执行文件后缀、用户配置目录、
 * 内核 bin.js 兜底路径都按平台分流；默认参数仍按 Linux，保持既有测试与
 * 行为不变。所有函数接受显式 platform/host 注入，便于单测。
 * @module platform
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

/** 当前是否 Windows。可注入 platform 覆盖（测试用）。 */
export function isWindows(platform = process.platform) {
  return platform === 'win32'
}

/** PATH 分隔符：Windows 分号，POSIX 冒号。 */
export function pathDelimiter(platform = process.platform) {
  return isWindows(platform) ? ';' : ':'
}

/** 可执行文件后缀：Windows 上 node/dsh 是 .exe/.cmd。 */
export function exeSuffix(platform = process.platform) {
  return isWindows(platform) ? '.exe' : ''
}

/**
 * Unix PATH 兜底：保证 /usr/bin、/bin 等系统目录存在，再按需前插 nodeBinDir。
 * 与 Windows 的 repairWindowsPath 对称，防止上游裁剪 PATH 导致裸名 bash/node ENOENT。
 */
export function ensureUnixSystemPath(pathValue, { nodeBinDir = '', platform = process.platform } = {}) {
  if (isWindows(platform)) return pathValue ?? ''
  const parts = String(pathValue ?? '').split(':').filter(Boolean)
  const systemDirs = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
  return [...new Set([...(nodeBinDir ? [nodeBinDir] : []), ...parts, ...systemDirs])].join(':')
}

/** POSIX 下解析 bash 绝对路径（避免裁剪 PATH 时裸名 'bash' ENOENT）。 */
export function systemBash({ exists = existsSync } = {}) {
  for (const candidate of ['/bin/bash', '/usr/bin/bash']) {
    try { if (exists(candidate)) return candidate } catch { /* 继续找 */ }
  }
  return 'bash'
}

/**
 * 用户覆盖份配置目录。
 * - Windows：%APPDATA%\dsh-deepin-shell\config.json（APPDATA 优先，退化到 home\AppData\Roaming）
 * - POSIX：~/.config/dsh-deepin-shell/config.json
 * @param {string} home
 * @param {Record<string, string|undefined>} env
 * @param {string} platform
 */
export function userConfigPath(home, env = process.env, platform = process.platform) {
  if (isWindows(platform)) {
    const appData = env.APPDATA || joinWin(home, 'AppData', 'Roaming')
    return joinWin(appData, 'dsh-deepin-shell', 'config.json')
  }
  return joinPosix(home, '.config', 'dsh-deepin-shell', 'config.json')
}

/**
 * 私有运行时目录（自举下载 Node/Electron/dsh 的地方）。
 * - Windows：%LOCALAPPDATA%\dsh-deepin-shell\runtime
 * - POSIX：~/.dsh-desktop/runtime
 * 必须与 bootstrap.ps1 / bootstrap.sh 的落点一致。
 */
export function runtimeDir(home, env = process.env, platform = process.platform) {
  if (isWindows(platform)) {
    const local = env.LOCALAPPDATA || joinWin(home, 'AppData', 'Local')
    return joinWin(local, 'dsh-deepin-shell', 'runtime')
  }
  return joinPosix(home, '.dsh-desktop', 'runtime')
}

/**
 * Electron userData 默认目录。
 * - Windows：%LOCALAPPDATA%\dsh-deepin-shell\data-shell
 * - POSIX：~/.local/share/dsh-deepin-shell/data-shell
 */
export function userDataDir(home, env = process.env, platform = process.platform) {
  if (isWindows(platform)) {
    const local = env.LOCALAPPDATA || joinWin(home, 'AppData', 'Local')
    return joinWin(local, 'dsh-deepin-shell', 'data-shell')
  }
  return joinPosix(home, '.local', 'share', 'dsh-deepin-shell', 'data-shell')
}

/** Windows 路径拼接（反斜杠），供上面的纯函数用。 */
function joinWin(...parts) {
  return parts.filter(Boolean).join('\\').replace(/[\\/]+/g, '\\')
}
/** POSIX 路径拼接（正斜杠）。 */
function joinPosix(...parts) {
  return parts.filter(Boolean).join('/').replace(/\/+/g, '/')
}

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
export function resolveTimezone({ env = process.env, etcTimezone, platform = process.platform } = {}) {
  const explicit = env.TZ
  if (typeof explicit === 'string' && explicit.length > 0) return normalizeTimezone(explicit)
  // Windows 没有 /etc/timezone，交给 Chromium 自己按系统时区处理。
  if (isWindows(platform)) return undefined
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
 * @param {string} [platform] - 测试可注入 'win32'
 */
export function which(name, pathValue = process.env.PATH ?? '', platform = process.platform) {
  const sep = isWindows(platform) ? '\\' : '/'
  if (name.includes('/') || name.includes('\\')) return existsSync(name) ? name : null
  // Windows 上 PATH 里可能是 "C:\Program Files\nodejs" 这种带反斜杠的目录，
  // 分隔符是分号；同名 .exe/.cmd/.bat 都要认。
  const exts = isWindows(platform) ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of pathValue.split(pathDelimiter(platform))) {
    if (dir.length === 0) continue
    for (const ext of exts) {
      const candidate = joinPath(dir, name + ext, sep)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

/** 极简路径拼接，避免为纯字符串逻辑引入 path 模块耦合到测试。 */
function joinPath(dir, name, sep = '/') {
  return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`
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
export function resolveDirectoryPicker({ configured = 'auto', lookup = (name) => which(name), platform = process.platform }) {
  if (configured === 'native') return 'native'
  if (configured === 'browse') return 'browse'
  // auto 一律保持 native（=不输出禁用 patch，让官方 auto 行原样工作）。
  //
  // DSH 官方的 dsh-host-directory-picker-auto 会自行按平台探测：本地有 zenity/kdialog
  // 选 native、远程/无原生工具选 browse，且它的浏览器半部**始终**占满三个 directoryFlow
  // 槽位（侧栏「+ 添加工作区」依赖这些槽位）。一旦我们用 patch 禁用 auto 行，连占槽的
  // 浏览器半部一起禁掉，「添加工作区」入口就消失（issue IL3QIA 的 Windows 案例）。
  //
  // 此前 Linux/UOS 分支在「无 zenity/kdialog」时返回 browse 并禁用 auto —— UOS 恰好
  // 两者都没有，于是也踩了同一个坑：没有「添加工作区」。其实官方 auto 在无原生工具时
  // 自己就会选 browse 交互，根本不需要我们禁用它。所有平台统一不干预。
  void lookup
  void platform
  return 'native'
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
