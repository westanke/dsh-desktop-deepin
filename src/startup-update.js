/**
 * The startup update conversation: check, offer, wait for a choice, download,
 * and launch the installer.
 *
 * It is a state machine rather than a pile of callbacks because the startup
 * path has three ways to leave it (no update, skipped, installer started) and a
 * failure path that must keep the loading page responsive. The window can call
 * `decide()` at any time after `offer()` has been shown; before that a choice is
 * ignored, so a stray click on the not-yet-visible panel cannot start a
 * download.
 *
 * @module startup-update
 */

/** @typedef {import('./app-update.js').UpdateCandidate} UpdateCandidate */

/**
 * @typedef {object} StartupUpdatePresenter
 * @property {(update: UpdateCandidate) => Promise<void> | void} offer
 * @property {(percent: number, received: number, total: number) => Promise<void> | void} progress
 * @property {(update: UpdateCandidate, path: string) => Promise<void> | void} installing
 * @property {(message: string) => Promise<void> | void} failed
 * @property {() => Promise<void> | void} close
 */

/**
 * @typedef {object} StartupUpdateOptions
 * @property {() => Promise<{ candidate: UpdateCandidate | null } | null>} check
 * @property {(update: UpdateCandidate, onProgress: (percent: number, received: number, total: number) => void) => Promise<string>} download
 * @property {(path: string) => Promise<void>} install
 * @property {StartupUpdatePresenter} present
 * @property {number} [checkTimeoutMs]
 */

/**
 * @param {Promise<unknown>} promise
 * @param {number} timeoutMs
 * @returns {Promise<unknown>}
 */
function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('update check timed out')), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * @param {StartupUpdateOptions} options
 * @returns {{ run: () => Promise<{ status: 'none' | 'skipped' | 'installing' | 'failed'; error?: string }>; decide: (choice: 'accept' | 'skip') => void }}
 */
export function createStartupUpdateGate(options) {
  const timeoutMs = Number.isFinite(options.checkTimeoutMs) && Number(options.checkTimeoutMs) > 0
    ? Number(options.checkTimeoutMs)
    : 2_500
  /** @type {'accept' | 'skip' | null} */
  let choice = null
  /** @type {((value: 'accept' | 'skip') => void) | null} */
  let resolveChoice = null
  let offered = false
  let closed = false
  let running = false

  /** @returns {Promise<'accept' | 'skip'>} */
  const waitForChoice = () => new Promise((resolve) => {
    if (choice !== null) {
      const current = choice
      choice = null
      resolve(current)
      return
    }
    resolveChoice = (value) => {
      resolveChoice = null
      resolve(value)
    }
  })

  /**
   * @param {'accept' | 'skip'} next
   * @returns {void}
   */
  const decide = (next) => {
    if (closed || !offered || resolveChoice === null) return
    if (next !== 'accept' && next !== 'skip') return
    const resolve = resolveChoice
    resolveChoice = null
    resolve(next)
  }

  /** @returns {Promise<{ status: 'none' | 'skipped' | 'installing' | 'failed'; error?: string }>} */
  const run = async () => {
    if (running) throw new Error('startup update gate can only run once')
    running = true
    /** @type {{ candidate: UpdateCandidate | null } | null} */
    let discovery
    try {
      discovery = /** @type {{ candidate: UpdateCandidate | null } | null} */ (
        await withTimeout(Promise.resolve(options.check()), timeoutMs)
      )
    } catch {
      // Startup must not wait on a slow/offline feed. The menu still has a
      // manual check with a visible error.
      return { status: 'none' }
    }
    const candidate = discovery?.candidate ?? null
    if (candidate === null) return { status: 'none' }

    offered = true
    await options.present.offer(candidate)
    const first = await waitForChoice()
    if (first === 'skip') {
      closed = true
      await options.present.close()
      return { status: 'skipped' }
    }

    try {
      const path = await options.download(candidate, (percent, received, total) => {
        void Promise.resolve(options.present.progress(percent, received, total)).catch(() => undefined)
      })
      await options.present.installing(candidate, path)
      await options.install(path)
      closed = true
      return { status: 'installing' }
    } catch (error) {
      const message = errorMessage(error)
      // Re-offer only the safe exit: the package failed, so the user should not
      // be able to retry forever from a page that cannot tell them why.
      offered = true
      await options.present.failed(message)
      await waitForChoice()
      closed = true
      await options.present.close()
      return { status: 'failed', error: message }
    }
  }

  return { run, decide }
}
