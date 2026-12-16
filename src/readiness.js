/**
 * 内核就绪判定。
 *
 * 两条纪律（实测踩坑）：
 *  1. 不把「端口开着」当就绪。webserver 启动时先 bind，之后插件还可能失败
 *     把进程带走；那一刻端口接受连接但没人应答，窗口指向它只会白屏。只有
 *     真正的 HTTP 响应才算数。
 *  2. 每次尝试都检查 isCurrent。若本次内核死了、别人占了端口，探测会拿到
 *     陌生人的 200——必须把它和「我在等的这次启动」绑定。
 * @module readiness
 */

/**
 * @typedef {object} ReadinessResult
 * @property {boolean} ok
 * @property {'ready'|'timeout'|'process-gone'} reason
 * @property {number} attempts
 * @property {number|null} status
 */

/**
 * @param {object} options
 * @param {string} options.url
 * @param {() => boolean} options.isCurrent
 * @param {(url:string, signal:AbortSignal)=>Promise<number|null>} options.probe
 * @param {number} [options.timeoutMs]
 * @param {number} [options.intervalMs]
 * @param {number} [options.attemptTimeoutMs]
 * @param {() => number} [options.now]
 * @param {(ms:number)=>Promise<void>} [options.sleep]
 * @returns {Promise<ReadinessResult>}
 */
export async function waitForReady({
  url,
  isCurrent,
  probe,
  timeoutMs = 90_000,
  intervalMs = 250,
  attemptTimeoutMs = 5_000,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const deadline = now() + timeoutMs
  let attempts = 0
  let lastStatus = null
  for (;;) {
    if (!isCurrent()) return { ok: false, reason: 'process-gone', attempts, status: lastStatus }
    if (now() >= deadline) return { ok: false, reason: 'timeout', attempts, status: lastStatus }
    attempts += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs)
    try {
      lastStatus = await probe(url, controller.signal)
    } catch {
      lastStatus = null
    } finally {
      clearTimeout(timer)
    }
    // await 之后再查一次：请求期间内核可能已死，此时的 200 不是它给的。
    if (!isCurrent()) return { ok: false, reason: 'process-gone', attempts, status: lastStatus }
    if (lastStatus !== null && isServing(lastStatus)) {
      return { ok: true, reason: 'ready', attempts, status: lastStatus }
    }
    if (now() >= deadline) return { ok: false, reason: 'timeout', attempts, status: lastStatus }
    await sleep(intervalMs)
  }
}

/**
 * 2xx/3xx 都算在应答（首次加载可能重定向）；5xx 不算。
 *
 * 401 也算：新版内核（0.3.x）根路径默认 `auth: required`，裸 GET 会得到
 * 401 —— 这恰恰证明 webserver 和认证插件都已挂载、内核在应答，而不是没起来。
 * 带 token 的探测会得到 303（换票据），同样落在 3xx 里。
 */
export function isServing(status) {
  return (status >= 200 && status < 400) || status === 401
}

/**
 * 等内核 stdout 打印出 token 与 origin（那一刻 announceReady 已发生）。
 * @param {object} options
 * @param {() => string|null} options.tokenOf
 * @param {() => string|null} options.originOf
 * @param {() => boolean} options.isCurrent
 * @param {number} [options.timeoutMs]
 * @param {number} [options.intervalMs]
 * @param {(ms:number)=>Promise<void>} [options.sleep]
 * @param {() => number} [options.now]
 * @returns {Promise<{token:string, origin:string|null}|null>} 超时/进程消失返回 null
 */
export async function waitForToken({
  tokenOf,
  originOf,
  isCurrent,
  timeoutMs = 240_000,
  intervalMs = 200,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
  const deadline = now() + timeoutMs
  while (now() < deadline) {
    if (!isCurrent()) return null
    const token = tokenOf()
    if (token) return { token, origin: originOf() }
    await sleep(intervalMs)
  }
  return null
}

/**
 * 造一个“带启动 token 的 HTTP 探测”：GET ?token=… → 303（换票据）= 就绪。
 * 每次调用都从 getter 读最新 token，适配 token 在等待过程中才出现的情形。
 * @param {() => string|null} tokenOf
 */
export function makeAuthenticatedProbe(tokenOf) {
  return async function authProbe(url, signal) {
    const token = tokenOf()
    try {
      const target = new URL(url)
      if (token) target.searchParams.set('token', token)
      const response = await fetch(target, { method: 'GET', signal, redirect: 'manual' })
      await response.body?.cancel()
      return response.status
    } catch {
      return null
    }
  }
}

/** 默认探测：一次 GET，返回状态码；连不上返回 null。 */
export async function httpProbe(url, signal) {
  try {
    const response = await fetch(url, { method: 'GET', signal, redirect: 'manual' })
    return response.status
  } catch {
    return null
  }
}
