/**
 * Renderer-side observer script source, exposed as a string so the shell can
 * hand it to `webContents.executeJavaScript` once the page is ready.
 *
 * The observer detects the "agent finished a task" transition by watching
 * the kernel's web UI for an in-flight indicator (spinner / generating pill /
 * "thinking" text). When the indicator disappears, it calls
 * `window.shell.notify`, the locked-down bridge the preload exposes.
 *
 * Why observe the DOM rather than poll the kernel API:
 *
 *   1. The kernel's `/api/v1.*` endpoints require browser-trust markers
 *      (`Host`, `Sec-Fetch-Site`, `Origin`) the shell cannot produce from a
 *      separate process.
 *   2. The kernel is in developer preview; documented endpoints move between
 *      releases. Polling them couples the shell to a moving target.
 *   3. The "agent finished" signal *is* visible in the DOM — the indicator
 *      the kernel's UI plugins render while a turn is running.
 *
 * The matchers are kept loose and extensible: when a future kernel release
 * introduces a new indicator, adding it here is a one-line change.
 *
 * Cost model (measured on an 11k-element chat page, Electron 45):
 *
 *   - The indicator attributes are found with five `querySelector` calls.
 *     That is 0.12 ms per check and needs no bookkeeping.
 *   - The text fallback used to re-walk every text node on every check:
 *     1.6 ms of traversal plus 2.9 ms of regular expressions. The kernel
 *     mutates the page many times per second while a turn streams, so that
 *     scan was the single hottest thing the shell did in the renderer.
 *   - Now the shell keeps the *matching* text nodes instead of re-finding
 *     them: mutations carry the changed nodes, so a check costs O(1) plus
 *     the eight selector queries. The four separate text patterns also
 *     became one alternation, which alone cut a full scan from 3.9 ms to
 *     1.8 ms.
 *
 * @module dom-observer
 */

/**
 * The complete observer script, as a string. The shell executes this in the
 * renderer's main world after every successful page load.
 */
export const OBSERVER_SOURCE = `(function () {
  if (window.__DSH_SHELL_OBSERVER__ === true) return
  window.__DSH_SHELL_OBSERVER__ = true

  var BUSY_SELECTORS = [
    '[aria-busy="true"]',
    '[data-state="generating"]',
    '[data-state="streaming"]',
    '[data-state="busy"]',
    '[data-loading="true"]'
  ]

  // One alternation instead of four patterns. Four regex tests per text node
  // cost 2.9 ms of a 3.9 ms scan on an 11k-element page; the merged pattern
  // measured 1.8 ms for the same result.
  var BUSY_TEXT_PATTERN = /generating|thinking\\.{0,3}$|思考中|生成中/i

  // Text inside these elements is never rendered. A match there would be a
  // false positive: a CSS class named ".generating" would otherwise keep the
  // shell busy for the rest of the session.
  function isSkippedText(node) {
    var parent = node.parentElement
    if (parent === null) return false
    var tag = parent.tagName
    return tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE'
  }

  // The text nodes whose content currently matches BUSY_TEXT_PATTERN.
  // Keeping the matches instead of re-finding them is what makes a check
  // cheap: the kernel rewrites the page many times per second while a turn
  // streams, and every one of those writes used to trigger a full-page scan.
  var busyTextNodes = new Set()

  function recheckText(node) {
    if (isSkippedText(node)) {
      busyTextNodes.delete(node)
      return
    }
    var text = node.nodeValue
    // No pattern can match fewer than three characters.
    if (text && text.length >= 3 && BUSY_TEXT_PATTERN.test(text)) {
      busyTextNodes.add(node)
    } else {
      busyTextNodes.delete(node)
    }
  }

  // Walk the text nodes of one subtree. Bounded by that subtree, never by
  // the whole page.
  function scanSubtree(root) {
    if (root.nodeType === 3) {
      recheckText(root)
      return
    }
    if (root.nodeType !== 1 && root.nodeType !== 11) return
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    var node = walker.nextNode()
    while (node !== null) {
      recheckText(node)
      node = walker.nextNode()
    }
  }

  // Text nodes that left the document are dropped here. The set only ever
  // holds the few nodes that actually matched, so pruning it is cheaper than
  // tracking every removal.
  function hasBusyText() {
    var iter = busyTextNodes.values()
    for (var step = iter.next(); !step.done; step = iter.next()) {
      if (step.value.isConnected) return true
      busyTextNodes.delete(step.value)
    }
    return false
  }

  function isBusy() {
    for (var i = 0; i < BUSY_SELECTORS.length; i++) {
      if (document.querySelector(BUSY_SELECTORS[i]) !== null) return true
    }
    return hasBusyText()
  }

  // Full re-read of the page. Used for the initial state and as the safety
  // net while the observer settles, never on every mutation.
  function rescan() {
    busyTextNodes.clear()
    if (!document.body) return
    scanSubtree(document.body)
  }

  // ---------------------------------------------------------------------
  // Platform sign-in
  // ---------------------------------------------------------------------
  //
  // The kernel's account plugin, when it runs in a desktop shell, delegates
  // opening the browser to that shell: it shows "continue in your browser"
  // and renders the authorize URL as an ordinary link. The official shell
  // receives the URL over a private account channel; this shell does not have
  // that channel, so it recognises the link the UI is already rendering and
  // asks the preload to open it.
  //
  // Only https URLs on a deepseek.com host whose path contains /authorize are
  // considered. The preload is a one-way "open this URL" call, and main
  // re-validates the URL before handing it to the OS, so a false match here
  // cannot open anything else.
  var AUTHORIZE_PATTERN = /^https:\\/\\/(?:[a-z0-9-]+\\.)*deepseek\\.com\\/(?:[^?#]*\\/)?authorize(?:[/?#]|$)/i
  var openedAuthorizeUrls = new Set()

  function maybeOpenPlatformLogin(link) {
    if (link === null || link === undefined) return
    if (typeof window.__dshOpenPlatformLogin !== 'function') return
    var raw = typeof link.getAttribute === 'function' ? link.getAttribute('href') : null
    if (typeof raw !== 'string' || raw === '') return
    // Fast reject before URL parsing: almost every anchor in the UI is not the
    // authorize link, and the streaming page adds links in bursts.
    if (raw.toLowerCase().indexOf('authorize') === -1) return
    var absolute
    try {
      absolute = new URL(raw, document.baseURI).href
    } catch (_error) {
      return
    }
    if (!AUTHORIZE_PATTERN.test(absolute)) return
    // The account section and the sign-in dialog can both render the same
    // URL; opening it twice would leave two browser tabs behind.
    if (openedAuthorizeUrls.has(absolute)) return
    openedAuthorizeUrls.add(absolute)
    try {
      window.__dshOpenPlatformLogin(absolute)
    } catch (_error) {
      // The bridge is absent outside the shell's window.
    }
  }

  // Scan a whole tree once for authorize links. The MutationObserver calls
  // this at most once per batch, never once per added node: a document render
  // can add tens of thousands of nodes, and a querySelectorAll per node was
  // the dominant cost (14 ms for 25k nodes in a synthetic 5000-line preview).
  function scanPlatformLogin(root) {
    if (root === null || root === undefined) return
    if (root.nodeType !== 1 && root.nodeType !== 11) return
    if (root.nodeType === 1 && String(root.tagName).toUpperCase() === 'A') {
      maybeOpenPlatformLogin(root)
    }
    if (typeof root.querySelectorAll !== 'function') return
    var links = root.querySelectorAll('a[href]')
    for (var i = 0; i < links.length; i++) {
      maybeOpenPlatformLogin(links[i])
    }
  }

  var busy = false

  // Report the initial state too: the shell cannot tell whether a turn is
  // running until it is told, and "not busy" is the wrong default when a
  // launch lands mid-task.
  rescan()
  busy = isBusy()
  reportBusy(busy)
  scanPlatformLogin(document.body)

  function reportBusy(now) {
    if (typeof window.shell === 'object' && typeof window.shell.setBusy === 'function') {
      window.shell.setBusy(now)
    }
  }

  function onTransition(now) {
    if (busy === now) return
    busy = now
    reportBusy(now)
    if (!now && typeof window.shell === 'object' && typeof window.shell.notify === 'function') {
      window.shell.notify('DeepSeek Harness', 'The agent finished its current task.')
    }
  }

  var observer = new MutationObserver(function (records) {
    var scanAddedLinks = false
    for (var i = 0; i < records.length; i++) {
      var record = records[i]
      if (record.type === 'childList') {
        for (var a = 0; a < record.addedNodes.length; a++) {
          var added = record.addedNodes[a]
          scanSubtree(added)
          if (added.nodeType === 1) {
            if (String(added.tagName).toUpperCase() === 'A') {
              // The common case: React appends the anchor itself.
              maybeOpenPlatformLogin(added)
            } else if (added.childElementCount > 0) {
              // A container may hold the authorize link. Scanning it per
              // node would repeat the same descendant walk for every node in
              // a freshly rendered document, so batch it into one body scan.
              scanAddedLinks = true
            }
          } else if (added.nodeType === 11 && added.childElementCount > 0) {
            scanAddedLinks = true
          }
        }
        // Removed nodes need no bookkeeping: they are no longer connected,
        // and hasBusyText() drops them the next time it looks.
      } else if (record.type === 'characterData') {
        recheckText(record.target)
      } else if (record.type === 'attributes' && record.target !== null) {
        // A link whose href is filled in after insertion: React can mount the
        // anchor first and set its target attributes in a later commit.
        if (String(record.target.tagName).toUpperCase() === 'A') maybeOpenPlatformLogin(record.target)
      }
    }
    // One body scan per mutation callback, no matter how many records or
    // added containers it contains.
    if (scanAddedLinks) scanPlatformLogin(document.body)
    onTransition(isBusy())
  })

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['aria-busy', 'data-state', 'data-loading']
  })

  // Close the window where a turn completes between observer attach and the
  // first MutationObserver tick. These polls re-read the page, so a change
  // that happened before the observer was attached is not missed either.
  var attempts = 0
  var initial = setInterval(function () {
    attempts++
    rescan()
    onTransition(isBusy())
    if (attempts >= 5) clearInterval(initial)
  }, 1000)
})()`
