/**
 * 运行时探测：Node / Electron / dsh 内核的版本校验与路径解析。
 *
 * 需求口径（以需求文档为准）：
 *  - Electron ≥ 33
 *  - Node ≥ 22.24（内核用了 zlib.createZstdDecompress，更早起不来）
 *  - dsh 内核：不设上下限，探测到能跑的就用（"能跑就行"）
 *
 * 纯函数 + 只读探测，便于单测。
 * @module runtime-detect
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { which, pathDelimiter, isWindows, exeSuffix } from './platform.js'

export const NODE_MIN = Object.freeze({ major: 22, minor: 24, patch: 0 })
export const ELECTRON_MIN = Object.freeze({ major: 33, minor: 0, patch: 0 })

/**
 * 解析版本号里的 major/minor/patch。容忍前缀 v、后缀 -rc.2 等。
 * @param {string} version
 * @returns {{major:number, minor:number, patch:number}}
 */
export function parseVersion(version) {
  const m = /v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version))
  return {
    major: m ? Number(m[1]) : 0,
    minor: m ? Number(m[2]) : 0,
    patch: m?.[3] !== undefined ? Number(m[3]) : 0,
  }
}

/** a ≥ b ？三段比较。 */
export function versionGte(a, b) {
  const av = typeof a === 'string' ? parseVersion(a) : a
  const bv = typeof b === 'string' ? parseVersion(b) : b
  if (av.major !== bv.major) return av.major > bv.major
  if (av.minor !== bv.minor) return av.minor > bv.minor
  return av.patch >= bv.patch
}

/**
 * 运行一条命令取版本号，失败返回 null。
 * pathValue 可注入 PATH：全局装的 dsh 是 `#!/usr/bin/env node` 脚本，桌面
 * 启动器的干净 PATH 里没有 node 时，必须把 nodeBinDir 加进去才跑得通。
 */
function readVersion(bin, args = ['--version'], pathValue = process.env.PATH) {
  try {
    return execFileSync(bin, args, {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, PATH: pathValue },
    }).trim()
  } catch {
    return null
  }
}

/**
 * 探测某个可执行文件，返回 { path, version, ok }。
 * @param {string|null} configured - 配置里指定的绝对路径（空=自动）
 * @param {string[]} names - 自动检测时的候选命令名
 * @param {object} min - 最低版本
 * @param {(bin:string)=>string|null} read - 版本读取函数（可注入测试）
 * @param {(name:string)=>string|null} find - 查找函数（可注入测试）
 */
export function detectRuntime({ configured = '', names = [], min, read = readVersion, find = (n) => which(n) }) {
  const path = configured && configured.length > 0
    ? (existsSync(configured) ? configured : null)
    : names.map((n) => find(n)).find((p) => p !== null) ?? null
  if (path === null) return { path: null, version: null, ok: false, reason: 'not-found' }
  const version = read(path)
  if (version === null) return { path, version: null, ok: false, reason: 'version-unknown' }
  if (!versionGte(version, min)) return { path, version, ok: false, reason: 'too-old' }
  return { path, version, ok: true, reason: 'ok' }
}

/**
 * 除 PATH 之外再搜这几个常见位置。桌面启动器（.desktop）继承的 PATH 往往很干净，
 * 而 pnpm / npm 全局安装的内核常落在 ~/.local/bin 或私有 runtime 下；只靠 PATH
 * 会误报“未找到内核”。目录存在性逐个校验，缺的不算命中。
 */
export function kernelSearchDirs(home = homedir(), nodeBinDir = '', platform = process.platform, env = process.env) {
  const runtimeDir = join(home, '.dsh-desktop', 'runtime')
  const dirs = [
    nodeBinDir,
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(runtimeDir, 'npm-global', 'bin'),
    '/usr/local/bin',
    '/usr/bin',
  ]
  if (isWindows(platform)) {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    dirs.push(
      join(appData, 'npm'),                       // npm 全局 bin（Windows 上 .cmd 在这）
      join(localAppData, 'dsh-deepin-shell', 'runtime', 'npm-global', 'bin'),
      join(runtimeDir, 'npm-global'),
    )
  }
  if (existsSync(runtimeDir)) {
    try {
      for (const name of readdirSync(runtimeDir).sort().reverse()) {
        if (/^node-/.test(name)) {
          dirs.push(join(runtimeDir, name, 'bin'))
          // Windows node zip 解压后 bin 内容在根，不在 bin/ 子目录。
          if (isWindows(platform)) dirs.push(join(runtimeDir, name))
        }
      }
    } catch { /* 目录不可读时忽略，仍搜上面的固定位置 */ }
  }
  return [...new Set(dirs.filter(Boolean))]
}

/** detectKernel 的默认查找：PATH（含 nodeBinDir）优先，再兜底常见目录。 */
function defaultDshFind(nodeBinDir, home, platform) {
  const delim = pathDelimiter(platform)
  return (name) => {
    const fromPath = which(name, [nodeBinDir, process.env.PATH].filter(Boolean).join(delim), platform)
    if (fromPath) return fromPath
    // Windows 上 dsh 可能是 dsh.cmd / dsh.exe，逐个后缀找。
    const exts = isWindows(platform) ? ['', '.cmd', '.exe', '.bat'] : ['']
    for (const dir of kernelSearchDirs(home, nodeBinDir, platform)) {
      for (const ext of exts) {
        const candidate = join(dir, name + ext)
        if (existsSync(candidate)) return candidate
      }
    }
    return null
  }
}

/**
 * dsh 内核只要存在且 --version 能跑通就算可用（不锁版本）。
 *
 * 关键修复：配置里 systemDsh 若指向一个不存在的路径，过去会直接 not-found，
 * 即使用户机器上别的路径有可用内核也视而不见——真机上配置残留/升级换路径时
 * 就会卡死在“未找到内核”。现在改为降级到自动探测，并通过 configuredMissing
 * 告知调用方“配置路径失效”，便于给出提示。
 */
export function detectKernel({
  systemDsh = '',
  nodeBinDir = '',
  find,
  read,
  home = homedir(),
  platform = process.platform,
} = {}) {
  const locate = find ?? defaultDshFind(nodeBinDir, home, platform)
  // 默认 reader 必须把 nodeBinDir 注入 PATH，否则 clean PATH 下软链脚本
  // （#!/usr/bin/env node）因找不到 node 而误报 not-runnable。
  const delim = pathDelimiter(platform)
  const versionReader = read ?? ((bin) => readVersion(
    bin, ['--version'], [nodeBinDir, process.env.PATH].filter(Boolean).join(delim),
  ))
  let path = null
  let configuredMissing = false
  if (systemDsh && systemDsh.length > 0) {
    if (existsSync(systemDsh)) {
      path = systemDsh
    } else {
      configuredMissing = true
    }
  }
  if (path === null) path = locate('dsh')
  if (path === null) {
    return { path: null, version: null, ok: false, reason: 'not-found', configuredMissing }
  }
  const version = versionReader(path)
  return version === null
    ? { path, version: null, ok: false, reason: 'not-runnable', configuredMissing }
    : { path, version, ok: true, reason: 'ok', configuredMissing }
}

/**
 * 从 dsh 可执行文件路径推到它的 lib/bin.js（内核入口）。
 * 兼容：直接是 node_modules/.bin 链接、或已是 lib/bin.js。
 * @param {string} dshPath
 */
export function kernelBinFromDsh(dshPath) {
  if (dshPath.endsWith('lib/bin.js')) return dshPath
  // npm 全局装的 dsh：真实入口在 ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js
  // 这里给出一个常见的解析顺序，运行时由调用方 fs.existsSync 校验。
  return [
    join(dshPath, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    join(dshPath, '..', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    // Windows npm 全局装到 <prefix>\dsh.cmd，包在 <prefix>\node_modules\@deepseek-ai\dsh
    join(dshPath, '..', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  ]
}
