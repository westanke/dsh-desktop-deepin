/**
 * 内核子进程：spawn / 停止 / token 捕获 / 输出订阅。
 *
 * 关键点（都是从实测踩坑里来）：
 *  - Unix 上子进程独立进程组，停止时向 -pid 发信号，连同内核 spawn 的工具
 *    子进程一起带走，不留孤儿；Windows 用 taskkill /T。
 *  - token 从**原始** stdout chunk 抓（LogBuffer 读取时会脱敏，抓晚了就没了）。
 *  - 只有主动 stop() 之外的退出才通知监听方（窗口已开时内核死了必须可见）。
 * @module kernel-process
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { LogBuffer } from './log-redact.js'
import { extractKernelOrigin, extractWebToken } from './kernel-args.js'
import { systemBin } from './win-system.js'

/**
 * spawn 选项。独立进程组是避免孤儿进程的关键。
 * @param {object} options
 * @param {string} options.cwd
 * @param {Record<string, string>} options.env
 * @param {string} [options.platform]
 */
export function buildSpawnOptions({ cwd, env, platform = process.platform }) {
  return {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: platform !== 'win32',
  }
}

/**
 * 向 OS 申请一个空闲 TCP 端口。
 *
 * 释放到内核 bind 之间有不可避免的竞态窗口，所以就绪探测必须确认内核
 * **真的在应答**（见 readiness.js），不能只看端口开着。
 * @param {string} host
 * @returns {Promise<number>}
 */
export function findFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('无法确定空闲端口')))
        return
      }
      const { port } = address
      server.close(() => resolve(port))
    })
  })
}

/** 一次内核启动的句柄；stop 后不可复用， thereby isRunning 绑定了本次启动身份。 */
export class KernelProcess {
  /** @param {number} logLimit */
  constructor(logLimit = 2000) {
    this._child = null
    this._args = null
    this._log = new LogBuffer(logLimit)
    this._failure = null
    this._exited = false
    this._exitCode = null
    this._stopping = false
    this._webToken = null
    this._kernelOrigin = null
    this._pendingOutput = ''
    /** @type {Array<(info:{code:number|null,signal:string|null})=>void>} */
    this._exitListeners = []
    /** @type {Array<(line:string)=>void>} */
    this._outputListeners = []
  }

  /**
   * @param {object} options
   * @param {string} options.nodePath
   * @param {string[]} options.args
   * @param {Record<string,string>} options.env
   * @param {string} options.cwd
   */
  start({ nodePath, args, env, cwd }) {
    if (this._child !== null) throw new Error('该内核进程已经启动过')
    const child = spawn(nodePath, args, buildSpawnOptions({ cwd, env }))
    this._child = child
    this._args = args

    // spawn 失败不经过 throw，也不 reject；没有 listener 就是 unhandled error。
    child.on('error', (error) => {
      this._failure = error
      this._exited = true
      this._log.push(`内核启动失败：${error.message}`)
    })
    child.on('exit', (code, signal) => {
      this._exited = true
      this._exitCode = code
      this._log.push(`内核退出，退出码=${String(code)} 信号=${String(signal)}`)
      if (!this._stopping) {
        for (const listener of this._exitListeners) listener({ code, signal })
      }
    })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => this._onStdout(String(chunk)))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      this._log.push(String(chunk))
      this._emitLines(String(chunk))
    })
  }

  /** @param {string} chunk */
  _onStdout(chunk) {
    this._log.push(chunk)
    this._emitLines(chunk)
    this._pendingOutput += chunk
    if (this._webToken === null) {
      this._webToken = extractWebToken(this._pendingOutput)
      this._kernelOrigin = extractKernelOrigin(this._pendingOutput)
    }
    if (this._pendingOutput.length > 4096) this._pendingOutput = this._pendingOutput.slice(-512)
  }

  /** @param {string} chunk 按行推送脱敏后的输出 */
  _emitLines(chunk) {
    if (this._outputListeners.length === 0) return
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim() === '') continue
      for (const listener of this._outputListeners) {
        try {
          listener(line)
        } catch {
          // 单个监听者抛错不能拖垮内核输出订阅。
        }
      }
    }
  }

  isRunning() {
    return this._child !== null && !this._exited
  }

  /** @param {(info:{code:number|null,signal:string|null})=>void} listener */
  onUnexpectedExit(listener) {
    this._exitListeners.push(listener)
  }

  /** @param {(line:string)=>void} listener @returns {()=>void} unsubscribe */
  onOutput(listener) {
    this._outputListeners.push(listener)
    return () => {
      const index = this._outputListeners.indexOf(listener)
      if (index >= 0) this._outputListeners.splice(index, 1)
    }
  }

  get pid() { return this._child?.pid }
  get args() { return this._args }
  get exitCode() { return this._exitCode }
  get failure() { return this._failure }
  webToken() { return this._webToken }
  kernelOrigin() { return this._kernelOrigin }
  logText() { return this._log.text() }

  /**
   * 停止内核及其子进程。
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   */
  async stop({ timeoutMs = 5000 } = {}) {
    const child = this._child
    if (child === null || this._exited) return
    this._stopping = true
    const { pid } = child
    if (pid === undefined) return

    // 平台注入只在测试里用；运行时用 process.platform。
    const platform = this._platformOverride ?? process.platform
    const exited = new Promise((resolve) => child.once('exit', resolve))

    if (platform === 'win32') {
      await new Promise((resolve) => {
        // 裁剪后的 PATH 可能不含 System32，按名字 spawn('taskkill') 会 ENOENT
        // 并被静默吞掉，只杀直接子进程、残留孙进程占住 npm-global 文件（IL5VIJ）。
        const taskkill = systemBin('taskkill.exe', { platform }) ?? 'taskkill'
        spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
          .on('exit', () => resolve(undefined))
          .on('error', () => resolve(undefined))
      })
    } else {
      try {
        process.kill(-pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
    }

    await Promise.race([exited, delay(timeoutMs)])
    if (!this._exited) {
      child.kill('SIGKILL')
      await Promise.race([exited, delay(1000)])
    }
  }

  /** 仅供测试注入平台分支。 */
  setPlatformOverride(platform) { this._platformOverride = platform }
}

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}
