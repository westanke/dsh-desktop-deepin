/**
 * dsh 内核版本检查与更新决策（纯函数 + 注入）。
 *
 * 与 update.js 的区别：update.js 检查的是**壳自身**的 Release（deb/exe），
 * 本模块检查的是 **dsh 内核 npm 包**（@deepseek-ai/dsh），两者完全独立。
 *
 * 设计：
 *  - 版本号精确比较：支持 rc / beta 等预发布后缀（v0.3.0-rc.2 < v0.3.0-rc.3
 *    < v0.3.0），不能像粗比较那样把后缀抹掉，否则 rc 升级会被误判为无新版。
 *  - 最新版本从国内源 registry.npmmirror.com 的 /latest 读取，与自举安装同源。
 *  - 网络请求、命令执行、配置读写全部注入，本模块无 Electron / 进程依赖，便于单测。
 * @module kernel-update
 */

import { spawn } from 'node:child_process'
import { openSync, closeSync } from 'node:fs'
import { repairWindowsPath } from './win-system.js'

/** dsh 内核包名与国内源（与 bootstrap 的 NPM_REGISTRY 同源）。 */
export const KERNEL_PACKAGE = '@deepseek-ai/dsh'
export const KERNEL_REGISTRY = 'https://registry.npmmirror.com'

/** 最新版本查询 URL。可注入 base 便于测试。 */
export function latestUrl(base = KERNEL_REGISTRY) {
  return `${base.replace(/\/$/, '')}/${KERNEL_PACKAGE}/latest`
}

/**
 * 把版本串解析成可精确比较的结构。
 * 支持：v0.3.0 / 0.3.0-rc.3 / 0.3.0-beta.1 / 1.2 / v1.2.3+build。
 * 预发布后缀的优先级：正式版 > rc > beta > alpha；同类型按数字比。
 *
 * @param {string} version
 * @returns {{nums:number[], pre:{kind:string, num:number}|null}}
 */
export function parseKernelVersion(version) {
  const raw = String(version ?? '').trim().replace(/^v/, '')
  // 拆掉构建元数据（+xxx）
  const core = raw.split('+')[0]
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[-_.]?(alpha|beta|rc|pre)[-_.]?(\d+))?/i.exec(core)
  if (!m) return { nums: [0, 0, 0], pre: null }
  const nums = [Number(m[1]), Number(m[2]), m[3] !== undefined ? Number(m[3]) : 0]
  let pre = null
  if (m[4]) {
    pre = { kind: m[4].toLowerCase(), num: m[5] !== undefined ? Number(m[5]) : 0 }
  }
  return { nums, pre }
}

const PRE_ORDER = { alpha: 0, beta: 1, pre: 2, rc: 3 }

/**
 * 精确比较 a 与 b：a > b 返回 1，相等 0，a < b 返回 -1。
 * 处理预发布：0.3.0-rc.3 < 0.3.0；rc.2 < rc.3；rc < 正式版。
 * @param {string} a
 * @param {string} b
 */
export function compareKernelVersion(a, b) {
  const av = parseKernelVersion(a)
  const bv = parseKernelVersion(b)
  for (let i = 0; i < 3; i += 1) {
    if (av.nums[i] !== bv.nums[i]) return av.nums[i] > bv.nums[i] ? 1 : -1
  }
  // 主版本相同：都没有预发布 → 相等
  if (!av.pre && !bv.pre) return 0
  // 有预发布的版本低于正式版
  if (!av.pre) return 1
  if (!bv.pre) return -1
  const ao = PRE_ORDER[av.pre.kind] ?? 2
  const bo = PRE_ORDER[bv.pre.kind] ?? 2
  if (ao !== bo) return ao > bo ? 1 : -1
  if (av.pre.num !== bv.pre.num) return av.pre.num > bv.pre.num ? 1 : -1
  return 0
}

/** latest > current ？仅当最新严格更新时才提示。 */
export function isKernelUpdateAvailable(latest, current) {
  if (!latest || !current) return false
  return compareKernelVersion(latest, current) > 0
}

/**
 * 从 npm registry /latest 响应里提取版本号。
 * @param {unknown} json
 * @returns {string|null}
 */
export function latestVersionFrom(json) {
  if (!json || typeof json !== 'object') return null
  const v = json.version
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
}

/**
 * 查询内核最新版本。fetchImpl 注入，失败返回 null 而不是抛（交由调用方决定提示）。
 * @param {object} options
 * @param {string} [options.base] - registry 基址
 * @param {(url:string)=>Promise<{ok:boolean,json:()=>Promise<any>}>} options.fetchImpl
 * @returns {Promise<{version:string|null, error?:string}>}
 */
export async function fetchLatestKernelVersion({ base = KERNEL_REGISTRY, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(latestUrl(base))
    if (!res?.ok) return { version: null, error: `HTTP ${res?.status ?? '?'}` }
    const version = latestVersionFrom(await res.json())
    if (!version) return { version: null, error: '响应缺少 version 字段' }
    return { version }
  } catch (error) {
    return { version: null, error: String(error?.message ?? error) }
  }
}

/**
 * 组装"发现内核新版"的提示文案（供 dialog 使用）。
 * @param {object} info
 * @param {string} info.current - 本地版本
 * @param {string} info.latest - 最新版本
 * @returns {string}
 */
export function kernelUpdateMessage({ current, latest }) {
  return `发现 dsh 内核新版本：当前 v${current}，最新 v${latest}。\n\n` +
    '同意后将用国内源下载并安装，随后重启内核使新版生效（重启会中断正在进行的任务）。\n是否现在更新？'
}

/** 已是最新 / 检查失败的短文案。 */
export function kernelUpToDateMessage(current) {
  return `dsh 内核已是最新版本（v${current}）。`
}
export function kernelCheckFailedMessage(error) {
  return `无法检查 dsh 内核版本：${error ?? '未知错误'}\n请检查网络后重试。`
}

/**
 * 判断一次内核更新流程的结果简述（供成功提示）。
 * @param {string} latest
 */
export function kernelUpdatedMessage(latest) {
  return `dsh 内核已更新到 v${latest} 并重新启动。`
}

/** 安装脚本报成功但重启后版本未变：不能把这种「假成功」告诉用户。 */
export function kernelVerifyFailedMessage({ current, latest, logPath }) {
  return `内核更新未完成：当前仍为 v${current ?? '未知'}，期望 v${latest}。\n` +
    `请查看更新日志：${logPath}\n原内核将尝试重新启动。`
}

/** 安装脚本失败或内核重启失败：给出日志路径便于定位。 */
export function kernelUpdateFailedMessage({ error, logPath }) {
  return `内核更新失败：${error ?? '未知错误'}\n` +
    `请查看更新日志：${logPath}\n原内核将尝试重新启动。`
}

/**
 * 异步执行 update-dsh，避免 spawnSync 阻塞 Electron 主进程（GUI 假死）。
 * 输出全部追加到专用日志；带超时，超时杀掉子进程并返回失败。
 * @param {{cmd:string, args:string[], cwd:string, logPath:string, timeoutMs?:number}} opts
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
export function runKernelUpdateScript({ cmd, args, cwd, logPath, timeoutMs = 600000, env }) {
  return new Promise((resolve) => {
    let fd
    try {
      fd = openSync(logPath, 'a')
    } catch (error) {
      resolve({ ok: false, error: `无法写入更新日志：${String(error?.message ?? error)}` })
      return
    }
    let child
    try {
      child = spawn(cmd, args, {
        cwd,
        env: env ?? { ...process.env, PATH: repairWindowsPath(process.env.PATH, { env: process.env }) },
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      })
    } catch (error) {
      closeSync(fd)
      resolve({ ok: false, error: `无法启动更新脚本：${String(error?.message ?? error)}` })
      return
    }
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { closeSync(fd) } catch { /* ignore */ }
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      finish({ ok: false, error: `更新脚本超时（${Math.round(timeoutMs / 1000)} 秒）` })
    }, timeoutMs)
    timer.unref?.()
    child.on('error', (error) => finish({ ok: false, error: String(error?.message ?? error) }))
    child.on('exit', (code, signal) => {
      if (code === 0) finish({ ok: true })
      else finish({ ok: false, error: `更新脚本退出码 ${code ?? 'null'}${signal ? `，信号 ${signal}` : ''}` })
    })
  })
}
