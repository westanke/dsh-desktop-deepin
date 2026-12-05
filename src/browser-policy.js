/**
 * Fixed isolation policy for Sidebar browser guests.
 *
 * The Sidebar browser is an arbitrary-website surface living inside the
 * authenticated application window. Every decision that keeps it from
 * reaching the Host itself — which lease a `webview` carries, which URL a
 * guest may navigate to, which request Chromium may issue — is a pure
 * function here, so it can be tested without Electron or a live window.
 *
 * The rules mirror `official-desktop/apps/desktop/src/browser-guests.ts`:
 * the guest may browse the public web over http/https/ws/wss, but never the
 * application origin (including IPv4/IPv6 loopback aliases on the same port),
 * and never a URL carrying credentials.
 *
 * @module browser-policy
 */

/** Protocols a guest may use for navigation. */
const NAVIGABLE_PROTOCOLS = new Set(['http:', 'https:'])

/** Protocols a guest may issue network requests with. */
const NETWORK_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:'])

/** Non-network protocols that are safe for a guest document and its subresources. */
const LOCAL_PROTOCOLS = new Set(['about:', 'data:', 'blob:'])

/** Loopback hostnames that mean "this machine", written as the URL parser returns them. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Prefix of the inert bootstrap document that carries an approved lease. */
const LEASE_PREFIX = 'about:blank#'

/**
 * Parse a URL without throwing.
 *
 * @param {unknown} value - candidate URL
 * @returns {URL | undefined} parsed URL, or `undefined` for anything invalid
 */
function parseUrl(value) {
  if (typeof value !== 'string') return undefined
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/**
 * Read the lease a guest bootstrap URL carries.
 *
 * The renderer creates its element with `src="about:blank#<lease>"`; the main
 * process treats the fragment as the only thing that proves the lease. Any
 * other document — including a plain `about:blank` — carries no lease.
 *
 * @param {unknown} src - `webview` source from `will-attach-webview`
 * @returns {string} the lease, or `''` when the source is not a bootstrap document
 */
export function leaseFromSource(src) {
  if (typeof src !== 'string' || !src.startsWith(LEASE_PREFIX)) return ''
  return src.slice(LEASE_PREFIX.length)
}

/**
 * Whether `url` points at the application Host.
 *
 * Matching is intentionally conservative: the port must match, and the
 * hostname must either equal the Host's hostname or be one of the loopback
 * spellings. That blocks `http://localhost:3000` as well as
 * `http://127.0.0.1:3000` and `http://[::1]:3000` when the Host listens on
 * 3000, while a lookalike such as `localhost.example.com` does not match.
 *
 * @param {string | URL | unknown} url - URL to test
 * @param {string | URL | undefined | null} hostUrl - authenticated Host URL
 * @returns {boolean} `true` when the URL is the application origin
 */
export function isApplicationHost(url, hostUrl) {
  const candidate = url instanceof URL ? url : parseUrl(url)
  if (candidate === undefined) return false
  if (typeof hostUrl !== 'string' && !(hostUrl instanceof URL)) return false
  const host = hostUrl instanceof URL ? hostUrl : parseUrl(hostUrl)
  if (host === undefined || host.href === '') return false
  return (
    candidate.port === host.port &&
    (candidate.hostname === host.hostname || LOOPBACK_HOSTS.has(candidate.hostname))
  )
}

/**
 * Whether a guest may navigate its main frame to `value`.
 *
 * Only plain http/https without credentials, and never the application Host.
 * `about:`, `data:` and `blob:` documents are not navigations: the guest gets
 * those from Chromium internals or from the page itself, and none of them can
 * reach the Host.
 *
 * @param {unknown} value - target URL
 * @param {string | undefined | null} hostUrl - authenticated Host URL
 * @returns {boolean} `true` when navigation is allowed
 */
export function isAllowedGuestNavigation(value, hostUrl) {
  const url = parseUrl(value)
  if (url === undefined) return false
  return (
    NAVIGABLE_PROTOCOLS.has(url.protocol) &&
    url.username === '' &&
    url.password === '' &&
    !isApplicationHost(url, hostUrl)
  )
}

/**
 * Whether a network request from a guest must be cancelled.
 *
 * Network protocols are allowed except when they carry credentials or target
 * the application Host. Local document protocols (`about:`, `data:`, `blob:`)
 * are allowed; every other scheme — `file:`, `javascript:`, extension
 * protocols — is cancelled. An unparseable URL is cancelled rather than
 * allowed.
 *
 * @param {unknown} value - request URL
 * @param {string | undefined | null} hostUrl - authenticated Host URL
 * @returns {boolean} `true` when Chromium must cancel the request
 */
export function shouldCancelGuestRequest(value, hostUrl) {
  const url = parseUrl(value)
  if (url === undefined) return true
  if (NETWORK_PROTOCOLS.has(url.protocol)) {
    return url.username !== '' || url.password !== '' || isApplicationHost(url, hostUrl)
  }
  return !LOCAL_PROTOCOLS.has(url.protocol)
}
