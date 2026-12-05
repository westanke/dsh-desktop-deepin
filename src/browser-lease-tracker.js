/**
 * Bookkeeping for Sidebar browser leases between the two Electron attach events.
 *
 * A `<webview>` announces itself in `will-attach-webview` (where the main
 * process sees its lease in `params.src`) but the `WebContents` only appears in
 * `did-attach-webview`, one event later and without the lease attached. The
 * pair therefore has to be remembered by owner and attach order. This module
 * owns that pending queue so the ordering, capacity and cleanup rules can be
 * tested without Electron or a live window.
 *
 * The queue is per owner (`BrowserWindow.webContents`) and FIFO: Electron emits
 * `did-attach-webview` in the same order as the preceding
 * `will-attach-webview` events for that owner. An entry that never produces a
 * `did-attach-webview` — for example because the renderer removed the element
 * before attach, or a Chromium bug — is evicted once the per-owner queue grows
 * past its limit, so a misbehaving renderer cannot make the process retain
 * leases forever.
 *
 * @module browser-lease-tracker
 */

/** Pending entries retained per owner before the oldest is evicted. */
const DEFAULT_PENDING_LIMIT = 16

/**
 * FIFO of lease ids that passed `will-attach-webview` but whose guest has not
 * reached `did-attach-webview` yet.
 *
 * Ownership is keyed by an opaque object (the owner `WebContents` in
 * production, a plain object in tests). A `WeakMap` keeps the queue from
 * outliving an owner that was destroyed without an explicit `clear`.
 */
export class PendingGuestAttachments {
  /** @type {WeakMap<object, string[]>} */
  #queues = new WeakMap()

  /** @type {number} */
  #limit

  /**
   * @param {number} [limit] - maximum pending entries per owner before the
   *   oldest is evicted. Must be a positive integer.
   */
  constructor(limit = DEFAULT_PENDING_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError('desktop browser: pending attachment limit must be a positive integer')
    }
    this.#limit = limit
  }

  /**
   * Remember a lease id that Electron accepted in `will-attach-webview`.
   *
   * Re-reserving an id that is already pending is a no-op, so a repeated event
   * cannot duplicate the pairing.
   *
   * @param {object} owner - owner `WebContents` (opaque object).
   * @param {string} id - lease id read from the bootstrap `src`.
   * @returns {string | undefined} the oldest pending id evicted to keep the
   *   queue bounded, or `undefined` when nothing was evicted.
   */
  reserve(owner, id) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new TypeError('desktop browser: a non-empty lease id is required')
    }
    let queue = this.#queues.get(owner)
    if (queue === undefined) {
      queue = []
      this.#queues.set(owner, queue)
    }
    if (queue.includes(id)) return undefined
    queue.push(id)
    if (queue.length <= this.#limit) return undefined
    return queue.shift()
  }

  /**
   * Take the oldest pending lease id, pairing it with a `did-attach-webview`.
   *
   * @param {object} owner - owner `WebContents` (opaque object).
   * @returns {string | undefined} the paired lease id, or `undefined` when the
   *   event has no pending reservation.
   */
  take(owner) {
    const queue = this.#queues.get(owner)
    if (queue === undefined) return undefined
    const id = queue.shift()
    if (queue.length === 0) this.#queues.delete(owner)
    return id
  }

  /**
   * Forget one pending lease, for example because it was released over IPC
   * before its guest attached.
   *
   * @param {object} owner - owner `WebContents` (opaque object).
   * @param {string} id - lease id to remove.
   * @returns {boolean} `true` when the id was pending.
   */
  forget(owner, id) {
    const queue = this.#queues.get(owner)
    if (queue === undefined) return false
    const index = queue.indexOf(id)
    if (index === -1) return false
    queue.splice(index, 1)
    if (queue.length === 0) this.#queues.delete(owner)
    return true
  }

  /**
   * Drop every pending lease for one owner, returning the ids so the caller can
   * discard their reservations. Used by `releaseAll`.
   *
   * @param {object} owner - owner `WebContents` (opaque object).
   * @returns {string[]} the ids that were still pending.
   */
  clear(owner) {
    const queue = this.#queues.get(owner)
    if (queue === undefined) return []
    this.#queues.delete(owner)
    return queue
  }

  /**
   * Current number of pending entries for one owner (diagnostics and tests).
   *
   * @param {object} owner - owner `WebContents` (opaque object).
   * @returns {number} pending entry count.
   */
  size(owner) {
    return this.#queues.get(owner)?.length ?? 0
  }
}
