/**
 * Main-process ownership and fixed isolation policy for Sidebar webview guests.
 *
 * The Sidebar browser renders arbitrary websites in a `<webview>` inside the
 * authenticated application window. This module owns the main-process half of
 * that boundary: it reserves one workspace-scoped storage partition per
 * workspace, verifies every guest attachment against a lease issued to the
 * primary window, and keeps the guest from reaching the application Host.
 *
 * Ported from `official-desktop/apps/desktop/src/browser-guests.ts`, with the
 * TypeScript types and `@deepseek-ai/*` imports removed. Pure URL decisions
 * live in `browser-policy.js`; only Electron wiring lives here.
 *
 * @module browser-guests
 */

import { randomUUID } from 'node:crypto'
import { app, session } from 'electron'
import {
  isAllowedGuestNavigation,
  leaseFromSource,
  shouldCancelGuestRequest,
} from './browser-policy.js'
import { PendingGuestAttachments } from './browser-lease-tracker.js'

/** IPC channel the main process uses to hand a link to the Sidebar browser. */
export const BROWSER_OPEN_REQUESTED_CHANNEL = 'dsh-desktop:browser-open-requested'

/** IPC channel a renderer invokes to reserve a guest. */
export const BROWSER_ACQUIRE_CHANNEL = 'dsh-desktop:browser-acquire'

/** IPC channel a renderer invokes to release a guest. */
export const BROWSER_RELEASE_CHANNEL = 'dsh-desktop:browser-release'

/**
 * @typedef {object} GuestLease
 * @property {import('electron').WebContents} owner - primary application WebContents.
 * @property {string} partition - workspace storage partition approved for this lease.
 * @property {boolean} attached - whether a guest has already claimed this lease.
 * @property {import('electron').WebContents} [guest] - attached guest, once verified.
 * @property {(() => void) | undefined} [releaseInput] - detaches native input.
 */

/** Owns workspace storage partitions independently from individual tab guests. */
export class DesktopBrowserGuests {
  /** @type {Map<string, string>} */
  #partitions = new Map()

  /** @type {Map<string, GuestLease>} */
  #leases = new Map()

  /**
   * Lease ids accepted by `will-attach-webview`, waiting for their guest in
   * `did-attach-webview`. Electron does not carry the lease on the guest, so
   * the two events are paired by owner and attach order.
   *
   * @type {PendingGuestAttachments}
   */
  #pendingAttachments = new PendingGuestAttachments()

  /** @type {() => (string | undefined)} */
  #hostUrl

  /**
   * @param {() => (string | undefined)} hostUrl - current authenticated DSH Host,
   *   which guests cannot request.
   */
  constructor(hostUrl) {
    this.#hostUrl = hostUrl
  }

  /**
   * Reserve one guest in a workspace's process-lifetime partition.
   *
   * A workspace gets one partition for the lifetime of the process, so tabs in
   * the same workspace share cookies and storage while different workspaces
   * stay isolated. The partition is in-memory (no `persist:` prefix), matching
   * the official implementation.
   *
   * @param {import('electron').WebContents} owner - authenticated primary application WebContents.
   * @param {unknown} workspace - workspace identity received over IPC.
   * @returns {{lease: string, partition: string}} opaque lease and the partition approved for it.
   */
  acquire(owner, workspace) {
    if (typeof workspace !== 'string' || workspace.length === 0 || workspace.length > 4096) {
      throw new Error('desktop browser: a workspace storage identity is required')
    }
    let partition = this.#partitions.get(workspace)
    if (partition === undefined) {
      partition = `dsh-sidebar-browser-${randomUUID()}`
      this.configureSession(session.fromPartition(partition))
      this.#partitions.set(workspace, partition)
    }
    const lease = randomUUID()
    this.#leases.set(lease, { owner, partition, attached: false })
    return { lease, partition }
  }

  /**
   * Release only a lease issued to this application window; workspace storage survives.
   *
   * @param {import('electron').WebContents} owner - authenticated IPC sender.
   * @param {unknown} id - lease received over IPC.
   * @returns {Promise<void>} resolves after the guest has been destroyed.
   */
  async release(owner, id) {
    if (typeof id !== 'string') throw new Error('desktop browser: invalid guest lease')
    const lease = this.#leases.get(id)
    if (lease === undefined) return
    if (lease.owner !== owner) throw new Error('desktop browser: guest belongs to another window')
    // Drop a reservation that has not reached `did-attach-webview` yet; its
    // future guest will find no lease and be closed.
    this.#pendingAttachments.forget(owner, id)
    lease.releaseInput?.()
    this.#leases.delete(id)
    const guest = lease.guest
    if (guest !== undefined && !guest.isDestroyed()) {
      /** @type {Promise<void>} */
      const destroyed = new Promise((resolve) => { guest.once('destroyed', resolve) })
      guest.close({ waitForBeforeUnload: false })
      await destroyed
    }
  }

  /**
   * Install attachment checks before the application document can create a webview.
   *
   * @param {import('electron').BrowserWindow} window - primary application window.
   * @param {(guest: import('electron').WebContents, name: string) => (() => void)} [attachInput]
   *   - attaches native input after guest ownership is verified and returns its disposer.
   * @returns {void}
   */
  bind(window, attachInput = () => () => {}) {
    const owner = window.webContents
    owner.on('will-attach-webview', (event, preferences, params) => {
      const id = leaseFromSource(params.src)
      const lease = this.#leases.get(id)
      if (lease === undefined || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
        event.preventDefault()
        return
      }
      lease.attached = true
      // `did-attach-webview` has no lease of its own, so remember this one and
      // pair it with the next guest Electron attaches for this owner. The
      // queue is bounded: an entry Electron never attaches is evicted (and its
      // reservation dropped) instead of growing the queue without limit.
      const evicted = this.#pendingAttachments.reserve(owner, id)
      if (evicted !== undefined) this.#discardPendingLease(owner, evicted)
      // Keep Electron's allowpopups dispatch flag; the guest handler still denies native windows.
      for (const key of Object.keys(preferences)) {
        if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      }
      Object.assign(preferences, {
        partition: lease.partition,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true,
        devTools: !app.isPackaged,
      })
      params.httpreferrer = ''
    })
    owner.on('did-attach-webview', (_event, guest) => {
      // Pair the guest with the oldest lease this owner reserved. Electron
      // emits attach events in creation order, so FIFO matches them; a guest
      // with no reservation did not come from an approved webview.
      const id = this.#pendingAttachments.take(owner)
      if (id === undefined) {
        guest.close({ waitForBeforeUnload: false })
        return
      }
      const lease = this.#leases.get(id)
      if (lease === undefined || lease.owner !== owner || lease.guest !== undefined) {
        guest.close({ waitForBeforeUnload: false })
        return
      }
      /** @type {string | undefined} */
      let attachedLease
      /** @type {boolean} */
      let verified = false
      // Registered before `dom-ready` so a guest destroyed while its first
      // document is still loading cannot strand the lease. Once verified, the
      // same listener performs the normal lease cleanup.
      guest.once('destroyed', () => {
        if (verified && lease.guest === guest) lease.releaseInput?.()
        this.#leases.delete(id)
      })
      // The first document is an inert about:blank carrying the approved lease.
      // Bind on the main-process event before the renderer can navigate the ready guest.
      guest.once('dom-ready', () => {
        // Keep verifying the lease from the document URL: the pairing id alone
        // is not proof that the renderer did not rewrite the source.
        const urlId = leaseFromSource(guest.getURL())
        const current = this.#leases.get(urlId)
        if (urlId !== id || current === undefined || current !== lease
          || current.owner !== owner || current.guest !== undefined) {
          guest.close({ waitForBeforeUnload: false })
          return
        }
        verified = true
        lease.guest = guest
        attachedLease = id
        // The input hook is installed once; both release paths may call the disposer.
        const detach = attachInput(guest, id)
        lease.releaseInput = () => {
          lease.releaseInput = undefined
          detach()
        }
      })
      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = attachedLease === undefined ? undefined : this.#leases.get(attachedLease)
        if (attachedLease !== undefined && lease?.guest === guest && lease.owner === owner && !owner.isDestroyed()
          && postBody === undefined && isAllowedGuestNavigation(url, this.#hostUrl())) {
          owner.send(BROWSER_OPEN_REQUESTED_CHANNEL, { lease: attachedLease, url: new URL(url).href })
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', (event) => {
        if (event.isMainFrame && !isAllowedGuestNavigation(event.url, this.#hostUrl())) event.preventDefault()
      })
      guest.on('will-redirect', (event, url, _inPlace, mainFrame) => {
        if (mainFrame && !isAllowedGuestNavigation(url, this.#hostUrl())) event.preventDefault()
      })
      // A guest may itself host webviews only if this check is absent; deny nesting.
      guest.on('will-attach-webview', (event) => { event.preventDefault() })
      guest.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback() })
    })
    const releaseAll = () => {
      // `release` forgets queued reservations one by one; clearing first also
      // covers entries whose lease is already gone.
      this.#pendingAttachments.clear(owner)
      for (const [id, lease] of this.#leases) {
        if (lease.owner === owner) void this.release(owner, id).catch((error) => { console.error(error) })
      }
    }
    owner.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) releaseAll()
    })
    owner.on('render-process-gone', releaseAll)
    owner.once('destroyed', releaseAll)
  }

  /**
   * Drop a reservation that never became a guest, keeping the pending queue
   * bounded. The lease was issued but Electron never attached it, so nothing
   * else will ever release it.
   *
   * @param {import('electron').WebContents} owner - owner the reservation belongs to.
   * @param {string} id - evicted lease id.
   * @returns {void}
   */
  #discardPendingLease(owner, id) {
    const lease = this.#leases.get(id)
    if (lease === undefined || lease.owner !== owner || lease.guest !== undefined) return
    this.#leases.delete(id)
  }

  /**
   * Apply the fixed isolation policy to a guest partition.
   *
   * Called once per workspace partition, before its first guest exists.
   *
   * @param {import('electron').Session} browserSession - partition session.
   * @returns {void}
   */
  configureSession(browserSession) {
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
    browserSession.setPermissionCheckHandler(() => false)
    browserSession.setDevicePermissionHandler(() => false)
    browserSession.setDisplayMediaRequestHandler((_request, callback) => { callback({}) })
    browserSession.on('will-download', (event) => { event.preventDefault() })
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: shouldCancelGuestRequest(details.url, this.#hostUrl()) })
    })
  }
}
