/**
 * The renderer's permission boundary.
 *
 * The window loads a full web UI served by the kernel. That UI is not shell
 * code — it is whatever the kernel and its plugins render — so arbitrary web
 * permissions must still be denied by default. The kernel itself, however,
 * ships voice input (microphone), notifications and clipboard integration, so
 * those are explicitly allowed: denying them would break real kernel features,
 * while the page is still our trusted kernel UI, not an arbitrary website.
 *
 * Electron answers permission requests optimistically unless told otherwise:
 * without a handler, `setPermissionRequestHandler` is unset and Chromium shows
 * its own prompt. We gate on an allowlist instead so the surface stays small.
 *
 * In addition to the permission allowlist, requests must come from an allowed
 * origin. The origin comes from the shell's configured kernel URL rather than
 * from whatever page happens to be loaded, so a navigation to third-party
 * content cannot inherit the kernel UI's microphone permission.
 *
 * @module permissions
 */

/** Permissions the kernel UI is allowed to use. */
const ALLOWED = new Set([
  'media', // 麦克风（getUserMedia audio；请求里带 video 的会被下面的校验拒绝）
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
])

/**
 * Computes a origin from a URL string.
 *
 * Uses `protocol + '//' + host` rather than `URL.origin` because custom
 * schemes such as `dsh-app://app` have no special-scheme origin handling but
 * still need a stable identity. Invalid input yields `''`.
 *
 * @param {unknown} url
 * @returns {string} e.g. `http://127.0.0.1:41235`, `dsh-app://app`, or `''`
 */
function originOf(url) {
  if (typeof url !== 'string' || url === '') return ''
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return ''
  }
}

/**
 * Normalizes the `allowedOrigins` option, which may be a static list or a
 * function returning the current list (the kernel URL can change on restart).
 *
 * @param {string[] | (() => string[])} [allowedOrigins]
 * @returns {string[]}
 */
function resolveAllowedOrigins(allowedOrigins) {
  const value = typeof allowedOrigins === 'function' ? allowedOrigins() : allowedOrigins
  return Array.isArray(value) ? value : []
}

/**
 * Decides one permission request.
 *
 * Rules, in order:
 * 1. the request's origin must be one of `allowedOrigins`;
 * 2. sub-frames are denied (`details.isMainFrame === false`);
 * 3. `media` is audio-only (a missing `mediaTypes` list means audio);
 * 4. everything else must be on the kernel allowlist.
 *
 * @param {string} permission
 * @param {unknown} requestingUrl - full URL or bare origin
 * @param {{ isMainFrame?: boolean, mediaTypes?: string[] } | undefined} details
 * @param {string[] | (() => string[])} [allowedOrigins]
 * @returns {boolean}
 */
export function isPermissionAllowed(permission, requestingUrl, details, allowedOrigins) {
  const origin = originOf(requestingUrl)
  if (origin === '' || !resolveAllowedOrigins(allowedOrigins).includes(origin)) return false

  // 子 frame 一律拒绝：允许的是受信主页面，不是它嵌入的任意内容。
  if (details?.isMainFrame === false) return false

  if (permission === 'media') {
    /** @type {string[]} */
    const mediaTypes = Array.isArray(details?.mediaTypes) ? details.mediaTypes : []
    // 没带 mediaTypes 的 media 请求按音频对待（内核语音输入走的是 audio）。
    return mediaTypes.length === 0 || mediaTypes.every((type) => type === 'audio')
  }

  return ALLOWED.has(permission)
}

/**
 * Installs the permission handlers on a session.
 *
 * Both handlers are set, because they cover different moments: the check
 * handler answers synchronous `navigator.permissions.query` style lookups, and
 * the request handler answers an actual request from the page. They share one
 * decision function so the two can never disagree.
 *
 * @param {import('electron').Session} session
 * @param {{ allowedOrigins?: string[] | (() => string[]) }} [options]
 * @returns {void}
 */
export function denyUnexpectedPermissions(session, options = {}) {
  const allowedOrigins = options.allowedOrigins ?? []

  session.setPermissionCheckHandler(
    (_webContents, permission, requestingOrigin, details) =>
      isPermissionAllowed(permission, requestingOrigin, details, allowedOrigins),
  )

  session.setPermissionRequestHandler(
    (webContents, permission, callback, details) =>
      callback(
        isPermissionAllowed(
          permission,
          webContents?.getURL?.() ?? '',
          details,
          allowedOrigins,
        ),
      ),
  )
}
