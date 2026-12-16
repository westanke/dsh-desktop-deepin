/**
 * dsh-app:// 协议层：界面与官方壳同源。
 *
 * 页面在 `dsh-app://app/` 下加载，与官方桌面壳同一形态。相对路径请求由
 * 协议层拦截、转发到内核 origin 并带当次启动的 token；DevTools 里看到的
 * 域名是壳域，而不是每换一个内核端口就变一次的 127.0.0.1:<port>。
 *
 * 三条必须做对、否则黑窗口/无限 303 的契约（均为实测）：
 *  1. 首次 `GET /?token=` → 内核 303 + Set-Cookie 授权票据，之后靠 cookie。
 *     协议层要自己在转发里走完这次握手、把票据存进 jar 并在后续请求回放；
 *     丢 cookie 会陷入 303 → ./ 死循环。
 *  2. WebSocket 只能走 ws://，自定义 scheme 页面不能凭 document.baseURI
 *     拨号（会变成 ws://app/）。注入 __DSH_TRANSPORT__.streamBaseUrl 指向真实
 *     origin，并在 ws 请求头里把 Origin/Cookie 改写成内核可接受的形式。
 *  3. 转发保留 method/headers/body；只丢 hop-by-hop 与 Origin/Referer/Host。
 * @module shell-protocol
 */

/** scheme 需要的特权（作为标准安全源）。必须在建窗口前注册。 */
export const PRIVILEGES = Object.freeze({
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  stream: true,
  codeCache: true,
})

export const SCHEME = 'dsh-app'
export const HOST_SHELL = 'shell'
export const HOST_KERNEL = 'app'

/** shell 自带文档（loading/error）的 CSP：完全自包含，无外链。 */
export const SHELL_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
})

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/** 注册特权 scheme（Electron protocol.registerSchemesAsPrivileged）。 */
export function registerShellScheme(protocol) {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { ...PRIVILEGES } }])
}

/**
 * 提供 shell 自带静态文档，带路径穿越防护与 CSP 响应头。
 * @param {object} options
 * @param {string} options.url
 * @param {string} options.root
 */
export async function serveShellDocument({ url, root }) {
  const { readFile, stat } = await import('node:fs/promises')
  const { extname, resolve, sep } = await import('node:path')
  const parsed = new URL(url)
  try {
    await stat(root)
  } catch {
    return new Response(null, { status: 503, statusText: 'renderer directory missing' })
  }
  const pathname = parsed.pathname === '/' ? '/index.html' : parsed.pathname
  let target
  let body
  try {
    target = resolve(root, '.' + pathname)
    const dir = resolve(root)
    if (!target.startsWith(dir + sep)) return new Response(null, { status: 403 })
    body = await readFile(target)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    if (code === 'ENOENT') return new Response(null, { status: 404 })
    if (code === 'EACCES' || code === 'EPERM') return new Response(null, { status: 403 })
    throw error
  }
  const ext = extname(target)
  const headers = new Headers({ 'content-type': MIME[ext] ?? 'application/octet-stream' })
  if (ext === '.html') headers.set('content-security-policy', SHELL_CSP)
  return new Response(body, { headers })
}

/** 把 303 握手拿到的票据收集进 jar（按 cookie 名覆盖）。 */
export function collectCookies(response, jar) {
  const rawCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : [])
  for (const raw of rawCookies) {
    const pair = (raw.split(';', 1)[0] ?? '').trim()
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1))
  }
}

/** 把 jar 序列化成 Cookie 头。 */
export function cookieHeader(jar) {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

/**
 * 用启动 token 换取内核的浏览器票据。
 * 一次 GET /?token=… → 303 + Set-Cookie；其它状态都视为 token 被拒。
 * @param {string} origin
 * @param {string|null} token
 * @returns {Promise<Map<string,string>|null>}
 */
export async function authenticateWebHost(origin, token) {
  if (!token) return null
  const target = new URL(origin.replace(/\/$/, ''))
  target.searchParams.set('token', token)
  let response
  try {
    response = await fetch(target, { redirect: 'manual' })
  } catch {
    return null
  }
  await response.body?.cancel()
  if (response.status !== 303) return null
  const jar = new Map()
  collectCookies(response, jar)
  return jar.size > 0 ? jar : null
}

/**
 * 在 HTML 文档头部注入内核 client 期望的 transport global。
 * 值用 JSON.stringify 编码，避免脚本注入。
 * @param {string} html
 * @param {string} origin
 */
export function injectStreamBaseUrl(html, origin) {
  const transport = JSON.stringify({ ownsHost: true, streamBaseUrl: origin })
  return `<script>globalThis.__DSH_TRANSPORT__=${transport}</script>${html}`
}

/**
 * 转发一个 dsh-app://app/ 请求到内核。
 *
 * @param {object} options
 * @param {string} options.url - 完整请求 URL
 * @param {string} options.origin - 内核 origin
 * @param {string|null} options.token - 启动 token
 * @param {Request} [options.request]
 * @param {Map<string,string>} options.jar - 跨请求存活的票据罐
 * @param {number} [options.redirectLimit]
 */
export async function forwardToKernel({ url, origin, token, request, jar, redirectLimit = 5 }) {
  const parsed = new URL(url)
  if (parsed.hostname !== HOST_KERNEL) return new Response(null, { status: 404 })
  if (!token && jar.size === 0) return new Response(null, { status: 503 })
  const base = `${origin.replace(/\/$/, '')}${parsed.pathname}${parsed.search}`
  let target = new URL(base)

  // token 只在入口请求带；一旦有票据就靠 cookie，再带 token 会被当成新访客 → 无限 303。
  if (jar.size === 0 && token) target.searchParams.set('token', token)

  const headers = new Headers()
  if (request) {
    request.headers.forEach((value, name) => {
      const lower = name.toLowerCase()
      if (HOP_BY_HOP.has(lower) || lower === 'host' || lower === 'origin' || lower === 'referer') return
      headers.set(name, value)
    })
  }
  // 回放票据。
  if (jar.size > 0) headers.set('cookie', cookieHeader(jar))

  const method = request?.method ?? 'GET'
  const body = method === 'GET' || method === 'HEAD' ? undefined : request?.body
  /** @type {RequestInit & {duplex?: 'half'}} */
  const init = body === undefined
    ? { method, headers, redirect: 'manual' }
    : { method, headers, body, redirect: 'manual', duplex: 'half' }

  // 内核重启 / 端口重置 / 页面关闭时，这里会抛 ECONNRESET 之类的 fetch 错误。
  // 协议 handler 的异常会冒到终端成为未捕获堆栈（真机日志里见过），必须兜住：
  // 转成 502 让渲染页显示“网关错误”，而不是让异常泄漏。
  /** @type {Response} */
  let response
  try {
    response = await fetch(target, init)
    for (let hop = 0; hop < redirectLimit && isRedirect(response.status); hop += 1) {
      const location = response.headers.get('location')
      if (location === null) break
      collectCookies(response, jar)
      const next = new URL(location, target)
      const hopHeaders = new Headers(headers)
      if (jar.size > 0) hopHeaders.set('cookie', cookieHeader(jar))
      const preservesMethod = response.status === 307 || response.status === 308
      response = await fetch(next, preservesMethod
        ? { ...init, headers: hopHeaders }
        : { method: 'GET', headers: hopHeaders, redirect: 'manual' })
      target = next
    }
  } catch {
    return new Response('内核暂时不可用', { status: 502, statusText: 'Bad Gateway' })
  }

  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('text/html')) {
    return new Response(response.body, { status: response.status, headers: response.headers })
  }
  const html = injectStreamBaseUrl(await response.text(), origin)
  const documentHeaders = new Headers(response.headers)
  documentHeaders.delete('content-length')
  documentHeaders.delete('content-encoding')
  return new Response(html, { status: response.status, headers: documentHeaders })
}

/**
 * 协议处理器工厂。按 hostname 路由，闭包持有可变的 origin/token 与票据罐。
 * @param {object} options
 * @param {string} options.rendererRoot
 * @param {() => string|null} options.kernelOriginOf
 * @param {() => string|null} options.tokenOf
 * @param {{tickets?: Map<string,string>}} [options.state]
 */
export function makeHandler({ rendererRoot, kernelOriginOf, tokenOf, state }) {
  /** @type {Map<string,string>} */
  const jar = new Map()
  if (state) state.tickets = jar
  return async (request) => {
    const parsed = new URL(request.url)
    if (parsed.hostname === HOST_SHELL) {
      return serveShellDocument({ url: request.url, root: rendererRoot })
    }
    if (parsed.hostname === HOST_KERNEL) {
      const origin = kernelOriginOf()
      if (origin === null) return new Response(null, { status: 503 })
      return forwardToKernel({ url: request.url, origin, token: tokenOf(), request, jar })
    }
    return new Response(null, { status: 404 })
  }
}

/** 安装协议处理器。 */
export function installShellProtocol(protocol, options) {
  protocol.handle(SCHEME, makeHandler(options))
}

/** 当前票据（供 WS 头改写用）。 */
export function kernelTicket(state) {
  const jar = state?.tickets
  if (!jar || jar.size === 0) return null
  return cookieHeader(jar)
}

/**
 * 改写从 dsh-app://app/ 发出的 WebSocket 请求头，让内核接受。
 * URL 不动（scheme 层会把 ws://app/ 变成真实连接），只改 Origin/Cookie。
 * @param {Record<string,string>} headers 小写 header 名
 * @param {object} options
 * @param {string|null} options.kernelOrigin
 * @param {() => string|null} options.ticketOf
 */
export function rewriteWebSocketHeaders(headers, { kernelOrigin, ticketOf }) {
  if (headers.origin !== `${SCHEME}://${HOST_KERNEL}`) return headers
  if (!kernelOrigin) return headers
  const ticket = ticketOf()
  if (!ticket) return headers
  return { ...headers, origin: kernelOrigin, cookie: ticket, 'sec-fetch-site': 'same-origin' }
}
