/**
 * Browser windows the kernel UI opens on purpose.
 *
 * The kernel UI is a single-page app served from one origin, and it opens
 * pages the way a web app does: `window.open('/some/page')` for an OAuth
 * hand-off, a full-page `<a href>` for something outside the router. In a
 * browser those open a new tab and the app's own tab keeps running. This shell
 * has exactly one window and no tab strip, so navigating it in place hands the
 * user a page with no way back — the kernel UI is gone and there is no address
 * bar to retype it.
 *
 * The shell therefore treats "the app asks for another page" as "open another
 * window":
 *
 *   - same-origin (kernel) URLs get a real Electron window, because the
 *     kernel authenticates with a signed cookie and only this session has it;
 *   - foreign http/https URLs keep going to the user's browser through
 *     `shell.openExternal` (see `window-policy.js`).
 *
 * The popup is a plain sandboxed browsing window: no preload, no Node, no
 * `<webview>`, and it may navigate wherever its page leads (that is what the
 * OAuth redirect chain needs). It is also disposable — the user closes it with
 * the window manager's close button, which every native frame has.
 *
 * This module only computes the window's constructor options; opening and
 * wiring it lives in `main.js`, where Electron is available.
 *
 * @module popup-window
 */

import { KERNEL_FACADE_HOST, SECURE_WEB_PREFERENCES, isAllowedExternal } from './window-policy.js'

/** Size a signing-in page is comfortable in without feeling like a dialog. */
export const POPUP_WIDTH = 960

/** @see POPUP_WIDTH */
export const POPUP_HEIGHT = 760

/**
 * The window title to show until the page sets its own.
 *
 * Only a hint: Chromium replaces it with the document title as soon as the
 * first document commits. Deriving it from the URL keeps the tiniest amount of
 * context on screen while the page is still blank.
 *
 * @param {unknown} url - the URL the window was opened for
 * @returns {string}
 */
export function popupTitle(url) {
  if (typeof url !== 'string' || url === '') return 'DeepSeek Harness'
  try {
    const host = new URL(url).hostname
    return host === '' ? 'DeepSeek Harness' : host
  } catch {
    return 'DeepSeek Harness'
  }
}

/**
 * Constructor options for a popup window showing `url`.
 *
 * Deliberately **no** `preload`: the shell's bridge is for the kernel UI, and a
 * page reached from a redirect chain has no business calling it. The rest of
 * the hardening is `SECURE_WEB_PREFERENCES`, shared with the main window so the
 * two cannot drift; `webviewTag` stays at its secure `false` there, which is
 * what keeps a popup from attaching sidebar-browser guests.
 *
 * `frame` is left at its default (`true`) on purpose: the close button the user
 * needs lives in the native title bar.
 *
 * @param {unknown} url - the URL the window is being opened for
 * @param {string} [icon] - absolute path to the window icon
 * @returns {import('electron').BrowserWindowConstructorOptions}
 */
export function popupWindowOptions(url, icon) {
  return {
    width: POPUP_WIDTH,
    height: POPUP_HEIGHT,
    minWidth: 480,
    minHeight: 360,
    show: false,
    center: true,
    title: popupTitle(url),
    ...(icon === undefined ? {} : { icon }),
    autoHideMenuBar: true,
    backgroundColor: '#1b1b1f',
    webPreferences: { ...SECURE_WEB_PREFERENCES },
  }
}

/**
 * The URL to actually load in the popup.
 *
 * A facade URL is translated to the kernel's plain origin: the scheme layer would
 * otherwise relay every redirect inside this origin, and a foreign document has no
 * business being served under the app's own origin — nor do its relative asset URLs.
 * The popup shares the main window's session, so the kernel's signed cookie
 * authenticates the request just like any other in-app request.
 *
 * @param {unknown} url - what the page asked for
 * @param {string | null | undefined} kernelOrigin - origin from `kernelOrigin()`
 * @returns {string | null} URL to load, or null when this cannot be a popup target
 */
export function toPopupTarget(url, kernelOrigin) {
  if (typeof url !== 'string') return null
  if (isAllowedExternal(url)) return url
  let target
  try {
    target = new URL(url)
  } catch {
    return null
  }
  if (target.protocol !== 'dsh-app:' || target.hostname !== KERNEL_FACADE_HOST) return null
  if (typeof kernelOrigin !== 'string' || kernelOrigin === '') return null
  return `${kernelOrigin}${target.pathname}${target.search}${target.hash}`
}
