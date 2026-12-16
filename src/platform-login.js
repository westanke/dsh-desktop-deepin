/**
 * DeepSeek 平台登录链接处理（纯函数，可单测）。
 *
 * 背景（Gitee issue #4 / release v0.2.24）：账号插件用 `'dshDesktop' in globalThis`
 * 判断是否桌面壳。第三方壳若不注入该标记，插件按 Web 版处理，回调 origin 取
 * `window.location.origin`（本壳是 `dsh-app://app`，非回环地址），内核 loginOrigin
 * 在本地就拒绝，登录必定失败。注入标记后回调 origin 取 `__DSH_TRANSPORT__.streamBaseUrl`
 * （本壳已是 http://127.0.0.1:<port>），鉴权链路才能走通。
 *
 * 授权阶段：内核把 authorizeUrl 渲染成设置页里的 <a href>，需由壳打开系统浏览器。
 * 本模块负责：① 复核链接确实是 DeepSeek 平台授权地址（防钓鱼）；② 补 theme 参数。
 *
 * @module platform-login
 */

/** 平台授权链接允许的 origin。与内核 host 端 platformOrigin 默认值一致。 */
export const PLATFORM_ORIGINS = Object.freeze([
  'https://platform.deepseek.com',
  'https://deepseek.com',
])

/** 授权路径必须包含的片段（内核固定用 /dsh/authorize）。 */
export const AUTHORIZE_PATH = '/authorize'

/**
 * 复核一条链接是否是 DeepSeek 平台授权地址。
 * 只放行白名单 origin + 路径含 /authorize，拒绝其它一切（含 dsh-app、javascript:、
 * 仿冒域名），避免壳被页面诱导打开任意 URL。
 * @param {string} raw
 * @returns {URL | null} 合法时返回 URL 对象，否则 null
 */
export function isPlatformLoginUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (!PLATFORM_ORIGINS.includes(url.origin)) return null
  if (!url.pathname.includes(AUTHORIZE_PATH)) return null
  return url
}

/**
 * 给授权链接补 theme 参数（light / dark）。不丢已有参数。
 * @param {string} raw - 已复核的授权链接
 * @param {'light'|'dark'|'system'} scheme - system 时按 dark 处理（由调用方按系统主题决定）
 */
export function withPlatformLoginTheme(raw, scheme = 'light') {
  const url = isPlatformLoginUrl(raw)
  if (url === null) return null
  const theme = scheme === 'dark' ? 'dark' : 'light'
  url.searchParams.set('theme', theme)
  return url.href
}
