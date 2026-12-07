/**
 * Window and navigation security policy.
 *
 * The renderer loads a full web UI served by the kernel, and that UI decides for itself
 * what it renders — so this module treats the loaded page as untrusted and states, in one
 * place, exactly where it may navigate and what it may hand to the OS.
 *
 * Everything here is a pure function over strings, which is what lets the decisions be
 * tested directly rather than inferred from a running window.
 *
 * @module window-policy
 */

/**
 * Web preferences applied to every window.
 *
 * Frozen deliberately: these are the difference between "a page in a sandbox" and "a page
 * with Node". Written inline at each `BrowserWindow` call site, one of them eventually
 * gets flipped during a debugging session and silently stays flipped.
 *
 * `preload` is deliberately *not* in this object: Electron requires it to be an
 * absolute path, and that path is computed in `main.js` from the location of the
 * running script. The rest of this object is path-independent so it can be tested
 * without spinning up a window.
 *
 * @type {Readonly<{sandbox: boolean, contextIsolation: boolean, nodeIntegration: boolean, webviewTag: boolean, webSecurity: boolean, allowRunningInsecureContent: boolean}>}
 */
export const SECURE_WEB_PREFERENCES = Object.freeze({
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  webviewTag: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
})

/**
 * Parses a URL, returning null instead of throwing.
 *
 * @param {string} url
 * @returns {URL | null}
 */
function parse(url) {
  try {
    return new URL(url)
  } catch {
    return null
  }
}

/**
 * The origin the kernel serves on, e.g. `http://127.0.0.1:41235`.
 *
 * @param {string} host
 * @param {number} port
 * @returns {string}
 */
export function kernelOrigin(host, port) {
  // A bare IPv6 address has to be bracketed before it is a valid URL authority.
  const authority = host.includes(':') ? `[${host}]` : host
  return `http://${authority}:${port}`
}

/**
 * The WebSocket endpoint the kernel serves on, alongside its HTTP origin.
 *
 * @param {string} host
 * @param {number} port
 * @returns {string}
 */
export function kernelWebSocketUrl(host, port) {
  const authority = host.includes(':') ? `[${host}]` : host
  return `ws://${authority}:${port}`
}

/**
 * Decides whether the window may navigate to `url`.
 *
 * Compared as an exact origin. The tempting shortcuts are all wrong in a way that only
 * shows up under attack: `startsWith('http://127.0.0.1:')` also matches port 8080 run by
 * some other program on this machine, and `includes('127.0.0.1')` matches
 * `http://evil.example/?redirect=127.0.0.1`.
 *
 * Scheme URLs (the shell's own `dsh-app://` pages and the `dsh-app://app/`
 * kernel facade) are always allowed: they resolve to the shell's protocol
 * handler, which routes them to the kernel's plain origin with the per-launch
 * token attached.
 *
 * @param {string} url - the target URL, as reported by the navigation event
 * @param {string} allowedOrigin - the origin returned by {@link kernelOrigin}
 * @returns {boolean}
 */
export function isAllowedNavigation(url, allowedOrigin) {
  const target = parse(url)
  if (target === null) return false
  if (target.protocol === 'dsh-app:') return true
  return target.origin === allowedOrigin
}

/**
 * Decides whether `url` may be handed to the OS to open in the user's browser.
 *
 * Restricted to http/https because `shell.openExternal` is a general-purpose "ask the OS
 * to handle this" call: `file:` opens local content, and on Windows a registered scheme
 * can launch an arbitrary program. The page choosing the URL is not ours.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function isAllowedExternal(url) {
  const target = parse(url)
  if (target === null) return false
  return target.protocol === 'http:' || target.protocol === 'https:'
}

/**
 * Classifies a window-open request into the action the shell should take.
 *
 * @param {string} url
 * @param {string} allowedOrigin
 * @returns {'same-window' | 'external' | 'deny'}
 */
export function classifyWindowOpen(url, allowedOrigin) {
  if (isAllowedNavigation(url, allowedOrigin)) return 'same-window'
  if (isAllowedExternal(url)) return 'external'
  return 'deny'
}

/**
 * The `dsh-app://` hostname the kernel's UI is served under (see `shell-protocol.js`
 * `ROUTES.kernel`). Requests there are proxied to the kernel with the launch token
 * attached, and redirects are resolved by the scheme layer — so a path under this
 * host can be *any* document, not necessarily the app's own.
 */
export const KERNEL_FACADE_HOST = 'app'

/** The `dsh-app://` hostname that serves the shell's own static documents. */
export const SHELL_DOCS_HOST = 'shell'

/**
 * Whether a `dsh-app://` URL is the app document itself rather than a proxied path.
 *
 * Only the root is the app. `dsh-app://app/<anything>` is forwarded to the kernel
 * (and any redirect on it is followed inside the scheme layer), which is exactly how a
 * plugin's `window.open('/dsh-workspace-api/…/oauth/start')` ends up relaying a foreign
 * login page under this origin. Treating that as "the app" is what once replaced the
 * only window.
 *
 * @param {URL} target
 * @returns {boolean}
 */
function isShellSchemePage(target) {
  if (target.protocol !== 'dsh-app:') return false
  if (target.hostname === SHELL_DOCS_HOST) return true
  if (target.hostname !== KERNEL_FACADE_HOST) return false
  return target.pathname === '' || target.pathname === '/'
}

/**
 * Decides what the shell should do when a page asks for another page.
 *
 * One shell, one window, no tab strip: letting the window navigate away from the
 * app hands the user a page with no way back, because there is no address bar to
 * retype the app URL. So a navigation is never acted on as "show it here" except
 * for the shell's own pages and the `dsh-app://` facade — the two URL kinds that
 * *are* this app.
 *
 * The interesting case is a same-origin page: it must not go to the OS browser,
 * because the kernel authenticates requests with a cookie minted for this
 * process and the browser would get a 401. Those open in a window of their own
 * instead (see `popup-window.js`), which is the web's "new tab" for a shell that
 * has no tabs.
 *
 * @param {string} url - the URL the page is asking for
 * @param {string} allowedOrigin - the origin returned by {@link kernelOrigin}
 * @returns {'shell' | 'popup' | 'external' | 'ignore'} `shell`: navigate in place;
 * `popup`: open a window; `external`: hand to the OS; `ignore`: refuse silently
 */
export function routeNavigation(url, allowedOrigin) {
  if (typeof url !== 'string') return 'ignore'
  // The shell's built-in loading/error pages are `data:` URLs served by nobody.
  if (url.startsWith('data:')) return 'shell'
  const target = parse(url)
  if (target !== null && isShellSchemePage(target)) return 'shell'
  // A proxied `dsh-app://app/<path>` is also a "same origin" URL to `classifyWindowOpen`
  // (the whole scheme is allowed there) — the popup branch below covers it.
  const action = classifyWindowOpen(url, allowedOrigin)
  if (action === 'same-window') return 'popup'
  if (action === 'external') return 'external'
  return 'ignore'
}
