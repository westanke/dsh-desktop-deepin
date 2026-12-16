/**
 * 启动页：窗口先出现、内核在后面启动，全程显示进度。
 *
 * 实现要点：主进程**原地改文本**而不是换页——换页会重建文档、计时归零、
 * 中间态一闪而过。页面暴露 window.__dshStage() 与 window.__dshLog()，
 * 主进程通过 executeJavaScript 调用它们改 DOM。内核输出经脱敏后按 120ms
 * 批推送，避免每条日志一次 IPC。
 * @module loading-page
 */

/** 阶段文案。 */
export const STAGES = Object.freeze({
  preparing: '正在准备启动…',
  starting: '正在启动内核…',
  waiting: '正在等待内核就绪…',
  ready: '就绪，正在加载界面…',
  failed: '内核启动失败',
})

/**
 * 日志批处理器：把 (时间, 文本) 攒到 flush，按 intervalMs 批量交给 emit。
 * 纯逻辑，便于单测。
 *
 * @param {object} options
 * @param {number} [options.intervalMs]
 * @param {(lines:string[])=>void} options.emit
 * @param {() => number} [options.now]
 * @param {(cb:Function, ms:number)=>any} [options.setTimer]
 */
export function createLogBatcher({ intervalMs = 120, emit, now = () => Date.now(), setTimer = (cb, ms) => setTimeout(cb, ms) }) {
  /** @type {string[]} */
  let buffer = []
  let timer = null
  function flush() {
    if (buffer.length === 0) return
    const lines = buffer
    buffer = []
    timer = null
    emit(lines)
  }
  return {
    push(line) {
      buffer.push(String(line))
      // 防止日志洪泛把 buffer 撑爆：超过 500 行强制 flush。
      if (buffer.length >= 500) flush()
      else if (timer === null) timer = setTimer(flush, intervalMs)
    },
    flush,
    /** 生成 __dshLog 调用脚本（分批，一次 executeJavaScript 推多行）。 */
    script(lines) {
      return `window.__dshLog && window.__dshLog(${JSON.stringify(lines)})`
    },
    _now: now,
  }
}

/**
 * 生成注入到启动页的“逐秒计时”脚本片段：跨页面切换连续计数。
 * @param {number} elapsedSec
 */
export function elapsedScript(elapsedSec) {
  return `window.__dshElapsed && window.__dshElapsed(${Math.max(0, Math.floor(elapsedSec))})`
}
