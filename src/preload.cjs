/**
 * Sandboxed preload — the only piece of shell-side code the renderer ever sees.
 *
 * Everything else in the window runs in the kernel-served web UI, which is
 * untrusted by design (see `window-policy.js`). The preload is locked down
 * (`sandbox: true`, `contextIsolation: true`, no `nodeIntegration`) and exposes
 * a deliberately small surface via `contextBridge`:
 *
 *   `shell.notify(title, body)` — fire a desktop notification through the OS shell.
 *   `shell.onShown(handler)`     — invoke `handler()` whenever the window is
 *                                  unhidden from the tray, so the renderer can
 *                                  resume any work it was pausing.
 *   `dshDesktop`                 — desktop product API on the `dsh-app://app`
 *                                  document only: `protocolVersion`, the native
 *                                  Sidebar `browser` lease calls, and a
 *                                  `deviceInfo()` feedback string. Other main
 *                                  frames get the bare `{ protocolVersion: 1 }`
 *                                  marker.
 *   `dshOnboarding.hasApiKey()`  — whether a model credential already exists;
 *   `dshOnboarding.setActive()`  — whether onboarding is on screen, so main can
 *                                  widen the minimum window (never returns the
 *                                  credential itself).
 *   `__DSH_LOCALE__`             — read the shell's native languages so the
 *                                  kernel can start in the right locale.
 *   `__dshOpenPlatformLogin(url)` — ask main to open a validated DeepSeek
 *                                  authorize URL in the user's browser.
 *
 * That is the entire surface. A larger surface is the failure mode this preload
 * exists to prevent: every new export is another piece of the kernel's web UI
 * that can be addressed from a compromised renderer, which is precisely what
 * the upstream policy was written to forbid.
 *
 * Sandboxed preloads run in a V8 context with a CommonJS `require` and no
 * Node module loader beyond it, so `require('electron')` is how this file
 * reaches `contextBridge` / `ipcRenderer`. Bare references to those names do
 * not resolve on this runtime — see the note at the import below.
 *
 * The `.cjs` extension is what makes that work. `package.json` declares
 * `"type": "module"`, so a sibling `preload.js` would be handed to the ESM
 * loader, where `require` does not exist at all. `.cjs` forces the CommonJS
 * path regardless.
 *
 * @module preload
 */

// Electron's API is reached through `require('electron')`, not through bare
// globals. A sandboxed preload does get a CommonJS `require`, but
// `contextBridge` / `ipcRenderer` are NOT injected as globals on Electron 33 —
// a bare `contextBridge` reference throws `ReferenceError: contextBridge is
// not defined`, which Chromium reports as "Unable to load preload script".
// Verified against this runtime: `require('electron').contextBridge` succeeds
// where the bare global throws.
const { contextBridge: contextBridgeApi, ipcRenderer: ipcRendererApi, webUtils } = require('electron')

if (!contextBridgeApi || !ipcRendererApi) {
  throw new Error('preload: Electron contextBridge/ipcRenderer are not available')
}

// Self-check: reaching this line proves Electron parsed and executed the file,
// which is otherwise indistinguishable from "Unable to load preload script" in
// DevTools. The main process reads it back to tell a parse failure from a
// successful load.
contextBridgeApi.exposeInMainWorld('__dshPreloadProbe', {
  loaded: true,
  hasContextBridge: contextBridgeApi !== undefined,
  hasIpcRenderer: ipcRendererApi !== undefined,
  hasWebUtils: webUtils !== undefined,
})

// Resolves a dropped or pasted `File` to the path on this machine.
//
// A file that came from a file manager has one, and the application can then
// refer to it as `@/path/to/file` instead of uploading its bytes — which is the
// difference between attaching a 4 GB build artifact and failing to attach
// anything. A file that came from a paste or a drag out of another page has no
// path, so this returns an empty string and the caller uploads it as usual.
contextBridgeApi.exposeInMainWorld('__DSH_HOST_PATHS__', Object.freeze({
  /**
   * @param {File} file - a `File` from a drop or paste event
   * @returns {string} the absolute path, or '' when the file has none
   */
  pathFor(file) {
    try {
      // `getPathForFile` throws on a File that did not come from the OS, so a
      // wrong argument must not take the page down with it.
      return file instanceof File ? (webUtils.getPathForFile(file) ?? '') : ''
    } catch {
      return ''
    }
  },
}))
console.log('[dsh-shell] preload loaded; contextBridge =', typeof contextBridgeApi,
  'ipcRenderer =', typeof ipcRendererApi)
// Also hand the mark to the main process over IPC: the renderer console is not
// always visible (no terminal, DevTools closed), and the main process turns
// this into a crash report on disk.
ipcRendererApi.send('shell:preload-probe', {
  contextBridge: typeof contextBridgeApi,
  ipcRenderer: typeof ipcRendererApi,
})

// Receives the page's theme choice so the main process can keep Electron's own
// chrome in step. Called by the script `theme-bridge.js` injects; exposed
// separately from `shell` because the page reads it, not the application.
contextBridgeApi.exposeInMainWorld('__dshSetTheme', (/** @type {unknown} */ value) => {
  try {
    ipcRendererApi.send('shell:theme', { source: value === null || value === undefined ? null : String(value) })
  } catch {
    // intentionally empty
  }
})

// Sidebar browser guests.
//
// The kernel's sidebar-browser plugin only uses native `<webview>` guests when
// `dshDesktop.protocolVersion === 1`; otherwise it falls back to an iframe,
// which is subject to the destination site's X-Frame-Options/CSP and loses all
// tab state whenever the sidebar is unmounted. These calls are lease-scoped:
// main validates the workspace, hands back an opaque lease plus the partition
// the guest must use, and the plugin attaches a webview whose `src` carries
// that lease. No URL, partition or path comes from the page.
const browserListeners = new Map()
ipcRendererApi.on('dsh-desktop:browser-open-requested', (/** @type {unknown} */ _event, /** @type {any} */ request) => {
  if (request === null || typeof request !== 'object') return
  if (typeof request.lease !== 'string' || typeof request.url !== 'string') return
  const callbacks = browserListeners.get(request.lease)
  if (callbacks === undefined) return
  for (const callback of [...callbacks]) {
    try { callback(request.url) } catch { /* ignore renderer errors */ }
  }
})

const browserBridge = Object.freeze({
  /**
   * @param {string} workspace
   * @returns {Promise<{lease: string, partition: string}>}
   */
  acquire(workspace) {
    if (typeof workspace !== 'string' || workspace === '') {
      return Promise.reject(new TypeError('desktop browser: a workspace identity is required'))
    }
    return ipcRendererApi.invoke('dsh-desktop:browser-acquire', workspace)
  },
  /**
   * @param {string} lease
   * @returns {Promise<void>}
   */
  async release(lease) {
    if (typeof lease !== 'string') return
    try {
      await ipcRendererApi.invoke('dsh-desktop:browser-release', lease)
    } finally {
      // A released lease can never deliver another open request; dropping its
      // listener set here also covers a tab that unmounts without unsubscribing.
      browserListeners.delete(lease)
    }
  },
  /**
   * @param {string} lease
   * @param {(url: string) => void} listener
   * @returns {() => void} unsubscribe
   */
  onOpenRequested(lease, listener) {
    if (typeof lease !== 'string' || typeof listener !== 'function') return () => {}
    let callbacks = browserListeners.get(lease)
    if (callbacks === undefined) {
      callbacks = new Set()
      browserListeners.set(lease, callbacks)
    }
    callbacks.add(listener)
    return () => {
      callbacks.delete(listener)
      if (callbacks.size === 0 && browserListeners.get(lease) === callbacks) browserListeners.delete(lease)
    }
  },
})

// Marks the page as running inside a desktop shell.
//
// The kernel's account plugin decides *how* to sign in from the presence of
// this global: without it, it treats the page as a web build, tries to open a
// browser popup with `window.open('about:blank')`, and computes the OAuth
// redirect as `window.location.origin` — which here is `dsh-app://app`, a
// scheme the platform refuses. With it, the plugin asks the kernel to use its
// loopback origin (`http://127.0.0.1:<port>`) instead, which is exactly what
// the platform accepts.
//
// `protocolVersion: 1` is the same marker the official shell publishes, but
// only the capabilities this shell actually implements are listed: sidebar
// browser guests, device info and the onboarding credential probe. Missing
// entries are optional by contract — the kernel's settings-general update UI
// and the keyboard/texture bridges simply stay unavailable.
//
// Main frame only: the account UI is mounted once, in the product document,
// and marking iframes would let an embedded page believe it is the shell.
if (typeof process === 'object' && process.isMainFrame === true) {
  // The product document is the one that gets the full capability surface. Any
  // other main frame (loading/error pages) only needs the presence marker so
  // kernel plugins never mistake it for the web build.
  const productDocument = location.protocol === 'dsh-app:' && location.hostname === 'app'

  if (productDocument) {
    contextBridgeApi.exposeInMainWorld('dshDesktop', Object.freeze({
      protocolVersion: 1,
      browser: browserBridge,
      /** @returns {Promise<string>} `platform=…; os=…; …` feature string for feedback. */
      deviceInfo() {
        return ipcRendererApi.invoke('dsh-desktop:device-info')
      },
    }))

    // Desktop onboarding asks the shell whether a model credential already
    // exists. Without this bridge the account plugin treats "unknown" as "no
    // key" and shows its full-screen setup guide to users who already have one.
    contextBridgeApi.exposeInMainWorld('dshOnboarding', Object.freeze({
      /** @returns {Promise<boolean>} */
      hasApiKey() {
        return ipcRendererApi.invoke('dsh-desktop:onboarding-has-api-key')
      },
      /** @param {boolean} active - whether the onboarding overlay is visible. */
      setActive(active) {
        if (typeof active === 'boolean') ipcRendererApi.send('dsh-desktop:onboarding-active', active)
      },
    }))

    // The kernel's locale runtime accepts native languages/preference at boot;
    // `preference: null` means "no shell override", so the user's in-app
    // language setting still wins.
    contextBridgeApi.exposeInMainWorld('__DSH_LOCALE__', Object.freeze({
      /** @returns {Promise<{languages: string[], preference: string|null}>} */
      read() {
        return ipcRendererApi.invoke('dsh-desktop:locale-bootstrap')
      },
      /** @param {string} _locale */
      onChange(_locale) {},
    }))
  } else {
    contextBridgeApi.exposeInMainWorld('dshDesktop', Object.freeze({ protocolVersion: 1 }))
  }
}

// Opens the DeepSeek platform sign-in page in the user's browser.
//
// The account plugin's desktop branch shows "continue in your browser" and
// expects a native shell to have opened the URL, the way the official shell's
// private account channel does. This shell cannot subscribe to that channel,
// so `dom-observer.js` reports the authorize link it sees and main re-validates
// it before calling `shell.openExternal`. Only a URL crosses the bridge; the
// page cannot choose any other action.
contextBridgeApi.exposeInMainWorld('__dshOpenPlatformLogin', (/** @type {unknown} */ value) => {
  try {
    ipcRendererApi.send('shell:open-platform-login', String(value))
  } catch {
    // intentionally empty
  }
})

contextBridgeApi.exposeInMainWorld('shell', Object.freeze({
  /**
   * Posts a desktop notification through the shell's `Notification` instance.
   *
   * Failures are swallowed: a renderer that is mid-unload, or a notification
   * daemon that is not running, should not propagate exceptions back into the
   * page that asked for them.
   *
   * @param {string} title
   * @param {string} body
   * @returns {void}
   */
  notify(title, body) {
    try {
      ipcRendererApi.send('shell:notify', { title: String(title), body: String(body) })
    } catch {
      // intentionally empty
    }
  },

  /**
   * Subscribes to the "window was just unhidden" event so the renderer can
   * resume polling or visual updates it had paused. Multiple subscribers are
   * allowed; the underlying listener is fanned out.
   *
   * @param {() => void} handler
   * @returns {() => void} unsubscribe
   */
  onShown(handler) {
    if (typeof handler !== 'function') return () => {}
    const listener = () => {
      try { handler() } catch { /* ignore renderer errors */ }
    }
    ipcRendererApi.on('shell:shown', listener)
    return () => ipcRendererApi.removeListener('shell:shown', listener)
  },

  /**
   * Reports whether the kernel's web UI currently looks busy.
   *
   * This is the only input the shell has for "would quitting interrupt
   * anything?". The official shell answers that by querying the Host over a
   * private channel this shell does not have; the DOM observation is an
   * approximation, and is treated as one.
   *
   * @param {boolean} busy
   * @returns {void}
   */
  setBusy(busy) {
    try {
      ipcRendererApi.send('shell:busy', busy === true)
    } catch {
      // intentionally empty
    }
  },

  /**
   * Asks the shell to run one of a fixed set of desktop actions.
   *
   * Only an action *name* crosses the bridge — never a channel, a path, or a
   * payload. The main process looks the name up in `DESKTOP_ACTIONS` and
   * refuses anything else, so a page cannot reach an IPC handler this preload
   * did not mean to expose.
   *
   * @param {string} action - e.g. 'restart-kernel'
   * @returns {void}
   */
  invoke(action) {
    try {
      ipcRendererApi.send('shell:invoke', String(action))
    } catch {
      // intentionally empty
    }
  },

  /**
   * Subscribes to the shell's state, so the in-page controls can show whether
   * the kernel is starting, ready or crashed — the same information the tray
   * status line shows.
   *
   * @param {(state: object) => void} handler
   * @returns {() => void} unsubscribe
   */
  /**
   * Subscribes to the update state, so the page can show the same thing the
   * tray line shows rather than a second guess at it.
   *
   * @param {(state: object) => void} handler
   * @returns {() => void} unsubscribe
   */
  onUpdate(/** @type {(state: object) => void} */ handler) {
    if (typeof handler !== 'function') return () => {}
    const listener = (/** @type {unknown} */ _event, /** @type {any} */ state) => {
      try { handler(state) } catch { /* ignore renderer errors */ }
    }
    ipcRendererApi.on('shell:update', listener)
    return () => ipcRendererApi.removeListener('shell:update', listener)
  },

  onState(/** @type {(state: object) => void} */ handler) {
    if (typeof handler !== 'function') return () => {}
    const listener = (/** @type {unknown} */ _event, /** @type {any} */ state) => {
      try { handler(state) } catch { /* ignore renderer errors */ }
    }
    ipcRendererApi.on('shell:state', listener)
    return () => ipcRendererApi.removeListener('shell:state', listener)
  },
}))
// The loading page is the only document that needs the update decision bridge.
// It is shell-owned (`dsh-app://shell/loading.html`), so a kernel page — even
// one served from the app origin — cannot answer an update prompt on its own.
const isShellLoadingDocument = process.isMainFrame === true
  && location.protocol === 'dsh-app:'
  && location.hostname === 'shell'
  && location.pathname === '/loading.html'
if (isShellLoadingDocument) {
  contextBridgeApi.exposeInMainWorld('dshUpdate', Object.freeze({
    /** @returns {void} */
    accept() {
      try { ipcRendererApi.send('shell:update-decide', 'accept') } catch { /* ignore */ }
    },
    /** @returns {void} */
    skip() {
      try { ipcRendererApi.send('shell:update-decide', 'skip') } catch { /* ignore */ }
    },
    /** @returns {void} */
    restart() {
      try { ipcRendererApi.send('shell:invoke', 'restart-kernel') } catch { /* ignore */ }
    },
    /** @returns {void} */
    quit() {
      try { ipcRendererApi.send('shell:invoke', 'quit') } catch { /* ignore */ }
    },
  }))
}
