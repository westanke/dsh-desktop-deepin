/**
 * Windows 系统目录与系统命令解析（纯函数 + 注入）。
 *
 * 背景（issue IL5VIJ）：从「启动」文件夹 → launcher.vbs → launcher.bat →
 * launch.js 拉起的 GUI 进程，继承到的 PATH 可能只有私有 node 目录，
 * 连 System32 都没有，按名字 spawn('powershell.exe') / spawn('taskkill')
 * 直接 ENOENT。这里统一补齐系统目录，并把系统命令解析成绝对路径。
 * @module win-system
 */

import { existsSync } from 'node:fs'
import { win32 } from 'node:path'
import { isWindows, pathDelimiter } from './platform.js'

/** Windows PATH 里必须存在的系统目录（相对 %SystemRoot%）。 */
export const WIN_SYSTEM_SUBDIRS = Object.freeze([
  'System32',
  'System32\\WindowsPowerShell\\v1.0',
  'SysWOW64',
  'SysWOW64\\WindowsPowerShell\\v1.0',
  '',
])

/**
 * 返回 Windows 系统目录绝对路径列表（去重、只保留能拼出路径的项）。
 * @param {Record<string, string|undefined>} env
 */
export function windowsSystemDirs(env = process.env) {
  const root = (env.SystemRoot || env.WINDIR || 'C:\\Windows').replace(/\\+$/, '')
  return [...new Set(WIN_SYSTEM_SUBDIRS.map((sub) => (sub ? win32.join(root, sub) : root)))]
}

/**
 * 修复 Windows PATH：先补系统目录，再按需把 nodeBinDir 放到最前。
 * 非 Windows 平台原样返回。
 *
 * @param {string|undefined} pathValue
 * @param {object} [opts]
 * @param {string} [opts.nodeBinDir]
 * @param {Record<string, string|undefined>} [opts.env]
 * @param {string} [opts.platform]
 */
export function repairWindowsPath(pathValue, {
  nodeBinDir = '',
  env = process.env,
  platform = process.platform,
} = {}) {
  if (!isWindows(platform)) return pathValue ?? ''
  const delim = pathDelimiter(platform)
  const parts = String(pathValue ?? '').split(delim).filter(Boolean)
  const systemDirs = windowsSystemDirs(env)
  // 保留原有顺序，把缺失的系统目录补在后面；nodeBinDir 放最前。
  const merged = [...new Set([...(nodeBinDir ? [nodeBinDir] : []), ...parts, ...systemDirs])]
  return merged.join(delim)
}

/**
 * 解析 Windows 系统命令的绝对路径（优先 System32，其次 PowerShell 子目录等）。
 * 找不到时返回 null，调用方决定是否退回裸命令名。
 *
 * @param {string} name - 例如 'powershell.exe' / 'taskkill.exe'
 * @param {object} [opts]
 * @param {Record<string, string|undefined>} [opts.env]
 * @param {(p:string)=>boolean} [opts.exists]
 * @param {string} [opts.platform]
 */
export function systemBin(name, {
  env = process.env,
  exists = existsSync,
  platform = process.platform,
} = {}) {
  if (!isWindows(platform) || !name) return null
  for (const dir of windowsSystemDirs(env)) {
    const candidate = win32.join(dir, name)
    try {
      if (exists(candidate)) return candidate
    } catch { /* 权限异常时继续找下一个目录 */ }
  }
  return null
}
