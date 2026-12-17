/**
 * 配置读取：全局 config.json（随包，只读）+ 每用户覆盖份，合并后展开路径。
 *
 * 设计要点：
 *  - global 份里带 `_comment*` 说明字段，读取时全部忽略。
 *  - 用户覆盖份优先；它可以是完整副本，也可以是只含少量键的片段。这里做
 *    **浅合并**：用户份里出现的顶层段整体替换，未出现的段继承全局。
 *  - `~` 只展开在路径字段（见 PATH_FIELDS），且只认 `~` 与 `~/` 前缀。
 *  - 相对路径以壳根目录为基准解析。
 *
 * 全部纯函数，接受可注入的 home / shellRoot，便于单测。
 * @module config
 */

import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { userConfigPath } from './platform.js'

/**
 * 读 JSON 文本并去掉 UTF-8 BOM。
 *
 * Windows 上 bootstrap.ps1（PowerShell 5.1）用 `Set-Content -Encoding UTF8`
 * 写回用户配置，那个编码会带 BOM（EF BB BF）。Node 的 JSON.parse 不认 BOM，
 * 首字符 U+FEFF 会直接抛 "Unexpected token"，导致下次启动读配置全线崩溃。
 * 全局份、用户份都要过这道去 BOM。
 */
function readJsonNoBom(filePath) {
  let text = readFileSync(filePath, 'utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return JSON.parse(text)
}

/** 需要展开 `~` 并把相对路径锚定到壳根目录的字段路径。 */
export const PATH_FIELDS = [
  'launcher.electron',
  'launcher.systemDsh',
  'launcher.nodeBinDir',
  'launcher.userDataDir',
  'kernel.homeSubdir',
]

/**
 * 取一个点分路径的值。
 * @param {object} obj
 * @param {string} dotted
 */
export function getPath(obj, dotted) {
  return dotted.split('.').reduce((acc, key) => (
    acc !== null && typeof acc === 'object' ? acc[key] : undefined
  ), obj)
}

/** 写一个点分路径的值（原地）。 */
export function setPath(obj, dotted, value) {
  const parts = dotted.split('.')
  let cursor = obj
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]
    if (cursor[key] === null || typeof cursor[key] !== 'object') cursor[key] = {}
    cursor = cursor[key]
  }
  cursor[parts[parts.length - 1]] = value
}

/**
 * 剥掉所有 `_comment` 开头的键（递归）。
 * @param {unknown} value
 */
export function stripComments(value) {
  if (Array.isArray(value)) return value.map(stripComments)
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const [key, child] of Object.entries(value)) {
      if (key.startsWith('_comment')) continue
      out[key] = stripComments(child)
    }
    return out
  }
  return value
}

/**
 * 浅合并：以 base 为底，overlay 里出现的顶层键整体覆盖。
 */
export function mergeConfig(base, overlay) {
  const result = { ...base }
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (key.startsWith('_comment')) continue
    result[key] = value
  }
  return result
}

/**
 * 展开单个路径值：`~` → home；相对路径 → shellRoot 下。
 * @param {unknown} raw
 * @param {string} home
 * @param {string} shellRoot
 * @returns {string | undefined}
 */
export function expandPath(raw, home, shellRoot) {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  let value = raw
  if (value === '~') value = home
  else if (value.startsWith('~/')) value = join(home, value.slice(2))
  if (!isAbsolute(value)) value = resolve(shellRoot, value)
  return value
}

/**
 * 对配置里声明的路径字段做展开。
 */
export function expandPaths(config, { home = homedir(), shellRoot } = {}) {
  const out = structuredClone(config)
  for (const field of PATH_FIELDS) {
    const raw = getPath(out, field)
    const expanded = expandPath(raw, home, shellRoot)
    if (expanded !== undefined) setPath(out, field, expanded)
  }
  return out
}

/**
 * 从磁盘读取并合成最终配置。
 *
 * @param {object} options
 * @param {string} options.shellRoot - 壳根目录（含 config.json）
 * @param {string} [options.globalConfig] - 全局配置路径，默认 <shellRoot>/config.json
 * @param {string} [options.userConfig] - 用户覆盖份路径
 * @param {string} [options.home] - home 目录
 * @param {string} [options.platform] - 平台（默认 process.platform；测试可注入）
 * @param {Record<string, string|undefined>} [options.env] - 环境变量（默认 process.env）
 * @returns {object} 展开后的配置（不含注释字段）
 */
export function loadConfig({ shellRoot, globalConfig, userConfig, home = homedir(), platform = process.platform, env = process.env }) {
  const globalPath = globalConfig ?? join(shellRoot, 'config.json')
  const globalRaw = readJsonNoBom(globalPath)
  let overlay = {}
  const userPath = userConfig ?? userConfigPath(home, env, platform)
  try {
    overlay = readJsonNoBom(userPath)
  } catch {
    // 用户覆盖份不存在是正常的首次启动状态。
  }
  const merged = mergeConfig(stripComments(globalRaw), stripComments(overlay))
  return expandPaths(merged, { home, shellRoot })
}

/** 默认的每用户覆盖份路径（平台相关）。 */
export function defaultUserConfigPath(home = homedir(), platform = process.platform, env = process.env) {
  return userConfigPath(home, env, platform)
}
