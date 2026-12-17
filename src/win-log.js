/**
 * Windows 启动日志统一模块（issue IL3QIA 续四问题二）。
 *
 * 目标：启动链路的四个分散日志文件（bootstrap.log ×2、plugins.log、electron.log）
 * 合并成安装根目录一个 `dsh.log`；每次新的主实例启动先 truncate 重建，写会话头；
 * 同一时刻重复双击（单实例锁拒绝的第二个实例）只追加一行，不清空正在用的日志。
 * 全部 UTF-8（无 BOM），统一 `<本地时间> [tag] 内容` 行格式。
 *
 * 纯逻辑（路径、会话头、truncate 判定、行格式化）拆成函数便于单测；
 * fs 副作用集中在 initLog/sessionLog/appendLog，由 launch.js 调用。
 * @module win-log
 */
import { existsSync, appendFileSync, writeFileSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 统一日志文件名（安装根目录）。 */
export const LOG_NAME = 'dsh.log'
/** 会话标记文件名（记录最近一次主实例启动的毫秒时间戳）。 */
export const SESSION_NAME = '.dsh-log-session'
/** 视为「重复启动」的时间窗（毫秒）：此窗口内的再次启动只追加、不 truncate。 */
export const DEDUPE_WINDOW_MS = 5000

/** 统一日志绝对路径。 */
export function logPath(shellRoot) {
  return join(shellRoot, LOG_NAME)
}

/** 会话标记绝对路径。 */
export function sessionPath(shellRoot) {
  return join(shellRoot, SESSION_NAME)
}

/**
 * 是否应 truncate 重建日志：没有标记、标记损坏、或距上次启动超过去重窗口 → 重建。
 * 窗口内的重复启动（用户连点图标）返回 false，避免清空第一实例正在写的日志。
 */
export function shouldTruncate(shellRoot, now = Date.now()) {
  const marker = sessionPath(shellRoot)
  if (!existsSync(marker)) return true
  try {
    const ts = Number(readFileSync(marker, 'utf8').trim())
    return !Number.isFinite(ts) || now - ts > DEDUPE_WINDOW_MS
  } catch {
    return true
  }
}

/** 格式化一行：`<本地时间> [tag] 内容`。 */
export function formatLine(tag, message, date = new Date()) {
  return `${formatTime(date)} [${tag}] ${message}\n`
}

function formatTime(d) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * 初始化日志：按 shouldTruncate 决定是否重建，写会话头，刷新会话标记。
 * @returns {{path:string, fresh:boolean}}
 */
export function initLog(shellRoot, { tag = 'launch', version = '', pid = 0, now = Date.now() } = {}) {
  const path = logPath(shellRoot)
  const fresh = shouldTruncate(shellRoot, now)
  if (fresh) {
    writeFileSync(path, formatLine(tag, `===== 本次启动 ${new Date(now).toLocaleString()} / v${version} / PID ${pid} =====`, new Date(now)), 'utf8')
  } else {
    appendFileSync(path, formatLine(tag, `重复启动 PID ${pid}（单实例锁将拒绝，日志不清空）`, new Date(now)), 'utf8')
  }
  try { writeFileSync(sessionPath(shellRoot), String(now), 'utf8') } catch { /* 标记失败不影响日志 */ }
  return { path, fresh }
}

/** 追加一行到统一日志（UTF-8）。失败静默，日志不该让启动失败。 */
export function appendLog(shellRoot, tag, message) {
  try {
    appendFileSync(logPath(shellRoot), formatLine(tag, message), 'utf8')
  } catch { /* ignore */ }
}

/** 旧日志文件清单（升级时提示用户可清理；不自动删，避免误删用户数据）。 */
export function legacyLogs(localAppData, shellRoot) {
  return [
    join(localAppData, 'dsh-deepin-shell', 'bootstrap.log'),
    join(localAppData, 'dsh-deepin-shell', 'plugins.log'),
    join(shellRoot, 'bootstrap.log'),
    join(shellRoot, 'runtime', 'electron.log'),
  ]
}
