/**
 * The shell's configuration overlay.
 *
 * The kernel composes its plugin tree from ordered layers — each bundle's patch, then the
 * profile's, then the home-level one, then any `--patch` overlays. This module produces
 * the last of those: the preferences that belong to *this shell* rather than to the user.
 *
 * Using the overlay, rather than editing upstream files or the user's profile directory,
 * is what keeps the two separable. The user's own settings sit in an earlier layer and
 * stay theirs; upgrading the kernel does not have to be reconciled with local edits.
 *
 * @module shell-patch
 */

/**
 * A single entry in the patch list.
 *
 * `id` selects the row to change. `name` is a *guard*, not an edit: when present the
 * kernel checks it against the row it found. Naming the implementation we expect means
 * that if upstream swaps it out, this entry stops applying instead of silently reshaping
 * a row that is no longer the one we reasoned about.
 *
 * @typedef {object} PatchEntry
 * @property {string} [id]
 * @property {string} [name]
 * @property {boolean} [disabled]
 * @property {Record<string, unknown>} [config]
 * @property {PatchEntry[]} [insert]
 */

/** The operating systems the account plugin accepts as a native desktop client. */
/** @type {ReadonlyArray<'darwin' | 'win32' | 'linux'>} */
export const DESKTOP_PLATFORMS = Object.freeze(['darwin', 'win32', 'linux'])

/**
 * Narrows `process.platform` to a platform the account plugin accepts.
 *
 * Anything else yields `undefined`, which leaves the account row untouched: the
 * shell still starts and keeps identifying as a web client, as it did before.
 *
 * @param {string} platform
 * @returns {'darwin' | 'win32' | 'linux' | undefined}
 */
export function desktopPlatformFor(platform) {
  return DESKTOP_PLATFORMS.find((known) => known === platform)
}

/**
 * Builds the shell's patch list.
 *
 * Kept to preferences that are genuinely the shell's business. Anything a user would
 * reasonably want to change belongs in their own configuration layer, where it will not
 * be overwritten on the next launch.
 *
 * @param {object} [options]
 * @param {boolean} [options.useBrowseDirectoryPicker] - replace the auto-selected
 *   directory picker with the non-native one. The native picker crashes on Windows in the
 *   current kernel preview; this is a temporary workaround, not a preference.
 * @param {boolean} [options.enableSidebarBrowser] - re-enable the sidebar browser tab.
 *   The web bundle disables it for browser tabs without a desktop shell; this shell has
 *   the native `<webview>` lease bridge, so the tab should be available.
 * @param {number} [options.documentPreviewPageLines] - override the workspace-files
 *   page size. The preview client never sends a limit, so this is the only way to keep
 *   a large Markdown/code file from being parsed and highlighted in one 5000-line chunk.
 * @param {boolean} [options.openLinksInSystemBrowser] - send ordinary Chat HTTP(S) links
 *   to the OS default browser instead of the in-app sidebar browser. The Chat client
 *   resolves this from its `ui-chat` config field `linkOpening`; the kernel default is
 *   `sidebar`, so a desktop shell declares `new-tab` here.
 * @param {'darwin' | 'win32' | 'linux'} [options.desktopPlatform] - this machine's
 *   operating system, reported to the DeepSeek Platform as a native desktop client.
 *   The kernel derives the same value itself, but only for its own `desktop` profile;
 *   this shell runs the `web` profile, so it has to state the value here.
 * @returns {PatchEntry[]}
 */
export function buildShellPatch({
  useBrowseDirectoryPicker = false,
  enableSidebarBrowser = false,
  documentPreviewPageLines,
  openLinksInSystemBrowser = false,
  desktopPlatform,
} = {}) {
  /** @type {PatchEntry[]} */
  const entries = []

  if (desktopPlatform !== undefined && !DESKTOP_PLATFORMS.includes(desktopPlatform)) {
    // The account plugin's schema accepts only these three. A value outside them
    // does not fail the launch — measured against the bundled 0.3.0-rc.1 kernel,
    // the row is simply not activated and the run prints
    //   warning: 1 entry did not activate
    //   deepseek-account (...): ValidationError: invalid config: ...
    // while the shell comes up normally. That is the worse failure: the account
    // surface disappears with no visible error, so refuse here where the caller
    // can see the reason.
    throw new RangeError(
      `desktopPlatform must be one of ${DESKTOP_PLATFORMS.join(', ')}, got ${String(desktopPlatform)}`,
    )
  }

  if (enableSidebarBrowser) {
    // The web bundle ships the tab but gates it on `profileContext.name === 'desktop'`.
    // The shell intentionally runs the `web` profile, so it re-enables the tab here and
    // supplies the native guest bridge through preload.
    entries.push({
      id: 'ui-sidebar-browser',
      name: '@deepseek-ai/dsh-client-ui-sidebar-browser',
      disabled: false,
    })
  }

  if (openLinksInSystemBrowser) {
    // The Chat client defaults `linkOpening` to `sidebar`: with the native sidebar
    // browser enabled above, a clicked link would open a tab *inside* the app. On a
    // desktop the OS default browser is the expected destination, so the shell pins
    // `new-tab` (the client's name for "leave the app": it calls `window.open`, which
    // the main process turns into `shell.openExternal`).
    //
    // This is an overlay, so it outranks a value saved through Settings. That is
    // deliberate — the shell owns the policy — and `config.json:browser` is the
    // supported way to opt back into the sidebar browser.
    entries.push({
      id: 'ui-chat',
      name: '@deepseek-ai/dsh-client-ui-chat',
      config: { linkOpening: 'new-tab' },
    })
  }

  if (documentPreviewPageLines !== undefined) {
    if (!Number.isInteger(documentPreviewPageLines) || documentPreviewPageLines < 1) {
      throw new RangeError('documentPreviewPageLines must be a positive integer')
    }
    // The document preview client reads pages without a `limit`, so the Host
    // default (5000 lines) is what a preview gets. 1500 lines still leaves a
    // full screen of content while cutting parse/highlight input ~3.3x. The
    // preview already loads the next page when the user scrolls to the end.
    entries.push({
      id: 'workspace-files',
      name: '@deepseek-ai/dsh-api-workspace-files',
      config: { maxLines: documentPreviewPageLines },
    })
  }

  if (useBrowseDirectoryPicker) {
    // A row's `name` cannot be rewritten — supplying a different one makes the entry a
    // mismatch rather than an edit. Swapping an implementation therefore means disabling
    // the existing row and inserting a replacement.
    entries.push({
      id: 'directory-picker',
      name: '@deepseek-ai/dsh-host-directory-picker-auto',
      disabled: true,
    })
    // A directory-picker interaction is a *pair* of Loader entries, not one: the Host
    // backend that serves `ctx.directoryPicker`, plus the client surface that occupies
    // ui-workspace's `directoryFlow` slots (sidebar "add workspace" button and the
    // new-session hero). The adaptive `directory-picker-auto` row mounts both halves
    // itself; when the shell pins the choice instead, it has to compose the same pair.
    // Inserting only the backend left the surface unmounted, so the slots stayed
    // unoccupied, `directoryFlowAvailable` was false, and the "添加工作区" entry never
    // rendered — the reported "cannot create a workspace".
    entries.push({
      insert: [
        {
          id: 'shell-directory-picker',
          name: '@deepseek-ai/dsh-host-directory-picker-browse',
        },
        {
          id: 'shell-directory-picker-surface',
          name: '@deepseek-ai/dsh-client-ui-directory-picker-browse',
        },
      ],
    })
  }

  if (desktopPlatform !== undefined) {
    // The account plugin reports `x-client-platform: web` unless it is told the
    // operating system, and the kernel only tells it for the `desktop` profile.
    // Its own bundle patch (0.3.0-rc.1) reads
    //   desktopPlatform: !!js "ctx.get('profileContext')?.name === 'desktop' &&
    //     ['darwin', 'win32', 'linux'].includes(process.platform) ? process.platform : null"
    // This shell runs the `web` profile — that is what mounts the browser surface
    // it loads — so the expression yields null and every account and Platform
    // request identifies the app as a web client. The Platform's own desktop-only
    // behaviour (device registration, client compatibility, forced-update checks)
    // then never applies, which is what this entry fixes.
    //
    // `config` replaces the row's whole config object, and the kernel's default
    // config for this row is exactly this one field, so nothing else is lost.
    // Re-check `@deepseek-ai/dsh-base/cordis.patch.yml` on a kernel upgrade: a new
    // default field there would be dropped by this entry.
    entries.push({
      id: 'deepseek-account',
      name: '@deepseek-ai/dsh-deepseek-account',
      config: { desktopPlatform },
    })
  }

  return entries
}

/**
 * Serialises a patch list to YAML.
 *
 * Hand-written rather than pulled from a YAML library: the output is a small, closed set
 * of shapes, and the kernel's configuration dialect includes a `!!js` tag whose values
 * are evaluated. Emitting only what this module constructs keeps arbitrary data from
 * reaching that evaluator through this path.
 *
 * @param {PatchEntry[]} entries
 * @returns {string}
 */
export function serialisePatch(entries) {
  if (entries.length === 0) return '[]\n'
  return entries.map((entry) => emitEntry(entry, '- ', '  ')).join('')
}

/**
 * @param {PatchEntry} entry
 * @param {string} bullet - the prefix for the first line
 * @param {string} indent - the prefix for continuation lines
 * @returns {string}
 */
function emitEntry(entry, bullet, indent) {
  /** @type {string[]} */
  const lines = []

  const push = (/** @type {string} */ text) => {
    lines.push(`${lines.length === 0 ? bullet : indent}${text}`)
  }

  if (entry.id !== undefined) push(`id: ${quote(entry.id)}`)
  if (entry.name !== undefined) push(`name: ${quote(entry.name)}`)
  if (entry.disabled !== undefined) push(`disabled: ${entry.disabled ? 'true' : 'false'}`)

  if (entry.config !== undefined) {
    push('config:')
    for (const [key, value] of Object.entries(entry.config)) {
      lines.push(`${indent}  ${quote(key)}: ${scalar(value)}`)
    }
  }

  if (entry.insert !== undefined) {
    push('insert:')
    for (const nested of entry.insert) {
      const nestedText = emitEntry(nested, `${indent}  - `, `${indent}    `)
      lines.push(...nestedText.split('\n').filter((line) => line !== ''))
    }
  }

  return `${lines.join('\n')}\n`
}

/**
 * Quotes a scalar so it cannot be read as YAML syntax.
 *
 * Single quotes are used because they have no escape processing in YAML beyond a doubled
 * quote — nothing inside can start an escape sequence or a tag.
 *
 * @param {string} value
 * @returns {string}
 */
function quote(value) {
  return `'${value.replaceAll("'", "''")}'`
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function scalar(value) {
  if (typeof value === 'string') return quote(value)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  throw new TypeError(`unsupported patch config value: ${JSON.stringify(value)}`)
}
