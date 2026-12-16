/**
 * 重启守护：内核意外退出时按指数退避重启，滚动窗口计数。
 * 纯逻辑（不碰进程），便于单测；实际的 KernelProcess 由调用方注入。
 * @module supervisor
 */

/** 指数退避延迟：base * 2^attempt，封顶 max。 */
export function backoffDelay(attempt, { baseDelayMs = 2000, maxDelayMs = 30000 } = {}) {
  if (attempt < 0) throw new RangeError('重试次数不能小于 0')
  return Math.min(maxDelayMs, baseDelayMs * (2 ** attempt))
}

/**
 * 滚动窗口内是否还能再重启。
 *
 * @param {number[]} exitTimes - 历史退出时间（ms）
 * @param {number} now
 * @param {object} options
 * @param {number} options.maxRestartsInWindow
 * @param {number} options.restartWindowMs
 * @returns {{ allowed: boolean, recent: number[] }}
 */
export function canRestart(exitTimes, now, { maxRestartsInWindow = 5, restartWindowMs = 600000 } = {}) {
  const recent = exitTimes.filter((t) => now - t < restartWindowMs)
  return { allowed: recent.length < maxRestartsInWindow, recent }
}

/**
 * 无状态决策器：给定当前状态，决定这次退出是否重启、延迟多少。
 * 调用方负责记录退出时间、真正 sleep、执行重启。
 */
export class RestartPolicy {
  constructor(options = {}) {
    this.maxRestartsInWindow = options.maxRestartsInWindow ?? 5
    this.restartWindowMs = options.restartWindowMs ?? 600000
    this.baseDelayMs = options.baseDelayMs ?? 2000
    this.maxDelayMs = options.maxDelayMs ?? 30000
    /** @type {number[]} */
    this.exitTimes = []
  }

  /**
   * @param {number} now
   * @returns {{ restart: boolean, delayMs: number }}
   */
  onUnexpectedExit(now = Date.now()) {
    const decision = canRestart(this.exitTimes, now, {
      maxRestartsInWindow: this.maxRestartsInWindow,
      restartWindowMs: this.restartWindowMs,
    })
    this.exitTimes = decision.recent
    if (!decision.allowed) return { restart: false, delayMs: 0 }
    const attempt = decision.recent.length
    const delayMs = backoffDelay(attempt, {
      baseDelayMs: this.baseDelayMs,
      maxDelayMs: this.maxDelayMs,
    })
    this.exitTimes.push(now)
    return { restart: true, delayMs }
  }

  /** 一次成功就绪后重置退避计数（但保留窗口语义由 exitTimes 自然过期）。 */
  reset() {
    this.exitTimes = []
  }
}
