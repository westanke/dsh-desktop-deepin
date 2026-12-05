/**
 * Decisions around the DeepSeek platform sign-in URL.
 *
 * The kernel's account plugin performs the PKCE flow itself: it asks the
 * kernel to create a sign-in attempt, receives an `authorizeUrl`, and — in the
 * desktop branch — relies on the desktop shell to put that URL in front of the
 * user's browser. The official shell learns the URL from its private Host
 * channel; this shell has no such channel, so the renderer reports the URL it
 * is already rendering (see `dom-observer.js`) and the main process opens it.
 *
 * This module holds the two decisions that must not be duplicated between
 * those two sides: which URLs may be opened, and what the opened URL looks
 * like. Both are pure functions over strings so they can be tested without
 * Electron.
 *
 * @module platform-login
 */

/**
 * The hosts the platform sign-in page is served from.
 *
 * Matched as a suffix so a future `login.deepseek.com` (or a regional
 * subdomain) keeps working without a code change, while `deepseek.com.evil`
 * does not: the comparison is on the parsed hostname and requires either the
 * bare domain or a dot followed by the domain.
 */
const PLATFORM_HOST = 'deepseek.com'

/**
 * Parses a URL, returning null instead of throwing.
 *
 * @param {unknown} value
 * @returns {URL | null}
 */
function parse(value) {
  if (typeof value !== 'string') return null
  try {
    return new URL(value)
  } catch {
    return null
  }
}

/**
 * Whether `url` is a DeepSeek platform sign-in URL this shell may open.
 *
 * Deliberately narrow, because this URL is handed to `shell.openExternal`,
 * which asks the OS to launch whatever handles the scheme:
 *
 *   - HTTPS only. The platform is HTTPS-only, and allowing plain HTTP here
 *     would let a network attacker substitute the page the user signs in to.
 *   - No embedded credentials. `https://user:pass@platform.deepseek.com/…`
 *     is the classic way to make a link's visible host disagree with the host
 *     actually contacted.
 *   - DeepSeek-owned host only, so a compromised renderer cannot turn this
 *     bridge into "open any URL in the user's browser".
 *   - An authorize path, so ordinary marketing pages and account pages do not
 *     get opened by accident when they happen to be linked in the UI.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlatformLoginUrl(value) {
  const url = parse(value)
  if (url === null) return false
  if (url.protocol !== 'https:') return false
  if (url.username !== '' || url.password !== '') return false
  const host = url.hostname.toLowerCase()
  if (host !== PLATFORM_HOST && !host.endsWith(`.${PLATFORM_HOST}`)) return false
  return /(?:^|\/)authorize(?:\/|$)/.test(url.pathname)
}

/**
 * The URL to open, with the platform page's colour scheme selected.
 *
 * Mirrors the official shell's `platformLoginUrl`: the sign-in page follows
 * the desktop theme, so opening a dark page from a dark application does not
 * flash a white browser tab.
 *
 * @param {string} authorizeUrl - URL returned by the kernel's sign-in attempt
 * @param {boolean} dark - whether the desktop is in dark mode
 * @returns {string}
 */
export function platformLoginUrl(authorizeUrl, dark) {
  const url = new URL(authorizeUrl)
  url.searchParams.set('theme', dark ? 'dark' : 'light')
  return url.href
}
