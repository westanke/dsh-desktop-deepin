/**
 * Whether the native directory dialog can actually be used.
 *
 * The official shell documents this exact fallback:
 *
 *   "Linux 缺少 zenity 或 kdialog 时，自动选择使用浏览模式，不使用 Electron 对话框。"
 *   — apps/desktop/README.zh.md
 *
 * Electron's native folder dialog on Linux is not self-contained: it shells out
 * to `zenity` (GTK) or `kdialog` (Qt). A desktop that ships neither — a minimal
 * install, or one that dropped both — gets a dialog that silently does nothing,
 * which is worse than a fallback, because the user cannot tell the difference
 * between "no dialog appeared" and "I cancelled it".
 *
 * The decision is a pure function so it can be tested without Electron and
 * without a filesystem: the caller passes the PATH entries and the existence
 * check.
 *
 * @module directory-picker
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * The external helpers Electron's native folder dialog depends on, in the
 * order they are looked up.
 *
 * @type {readonly string[]}
 */
export const LINUX_PICKER_HELPERS = Object.freeze(['zenity', 'kdialog'])

/**
 * The slot the kernel's adaptive directory picker occupies when its client half is the
 * one responsible for the "add workspace" entry.
 *
 * Kernel 0.2.3 moved this occupancy from `dsh-client-ui-directory-picker-browse` into
 * `dsh-host-directory-picker-auto`'s client half. The string is the architecture marker:
 * its presence means disabling the `auto` row would remove the only occupant, so the
 * shell must not disable it just to force browse mode.
 *
 * @type {string}
 */
export const DIRECTORY_FLOW_SLOT = 'sidebar.workspaces.directoryFlow'

/**
 * Whether the kernel's adaptive directory picker owns the `directoryFlow` slots itself.
 *
 * Detection is by reading the installed client, not by comparing version numbers: the
 * architecture is what changes the shell's correct behaviour, and a version check would
 * have to be updated on every upstream release (and would silently mis-handle backports).
 *
 * The package may be nested inside the `dsh` package (npm's default global layout) or
 * hoisted beside it (the bundled kernel payload), so both layouts are checked. `binPath`
 * is resolved through symlinks first: the system mode often points at a `dsh` shim whose
 * real location is the `lib/bin.js` inside the package.
 *
 * Unreadable or missing files answer `false` — the caller then keeps the pre-0.2.3
 * strategy. That can only happen on an install whose kernel was not found at all.
 *
 * @param {string} binPath - path to the kernel's `lib/bin.js` (or a symlink to it)
 * @param {object} [options]
 * @param {(path: string, encoding: 'utf8') => string} [options.read] - injectable reader
 * @param {(path: string) => string} [options.realpath] - injectable symlink resolver
 * @returns {boolean}
 */
export function kernelAutoOwnsDirectoryFlow(
  binPath,
  { read = readFileSync, realpath = realpathSync } = {},
) {
  let resolved = binPath
  try {
    resolved = realpath(binPath)
  } catch {
    // Keep the given path; the candidate walk below simply finds nothing.
  }

  const dshPackage = dirname(dirname(resolved))
  const nodeModules = dirname(dirname(dshPackage))
  const autoClient = ['@deepseek-ai', 'dsh-host-directory-picker-auto', 'lib', 'client.js']

  for (const file of [
    // npm's global layout: dependencies nested inside the package that needs them.
    join(dshPackage, 'node_modules', ...autoClient),
    // Bundled/hoisted layout (and pnpm's symlinked global tree): siblings under
    // the same `node_modules`.
    join(nodeModules, ...autoClient),
  ]) {
    try {
      if (read(file, 'utf8').includes(DIRECTORY_FLOW_SLOT)) return true
    } catch {
      // Try the next layout.
    }
  }
  return false
}

/**
 * Splits a `PATH` value into candidate directories, dropping empty entries.
 *
 * @param {string} [pathValue]
 * @returns {string[]}
 */
export function splitPathEntries(pathValue) {
  return (pathValue ?? '').split(':').filter((entry) => entry !== '')
}

/**
 * Whether the native folder dialog is usable.
 *
 * Windows and macOS need no external helper, so the answer there is always yes.
 * Linux needs one of {@link LINUX_PICKER_HELPERS} to be present on `PATH`.
 *
 * @param {object} [options]
 * @param {string} [options.platform] - `process.platform`
 * @param {string[]} [options.pathEntries] - directories to search
 * @param {(path: string) => boolean} [options.exists] - injectable existence check
 * @returns {boolean}
 */
export function detectNativeDirectoryPicker({
  platform = process.platform,
  pathEntries = [],
  exists = existsSync,
} = {}) {
  if (platform !== 'linux') return true
  return LINUX_PICKER_HELPERS.some((helper) =>
    pathEntries.some((entry) => exists(join(entry, helper))),
  )
}

/**
 * Whether the shell should force the browse-mode directory picker.
 *
 * `mode` lets the decision be pinned for debugging: `'browse'` always uses the
 * non-native picker, `'native'` always trusts the native dialog, and `'auto'`
 * (the default, and what the official shell describes) follows the platform.
 *
 * @param {object} [options]
 * @param {string} [options.platform] - `process.platform`
 * @param {string} [options.pathValue] - a `PATH` value, split internally
 * @param {'auto' | 'browse' | 'native'} [options.mode]
 * @param {(path: string) => boolean} [options.exists] - injectable existence check
 * @returns {boolean} true when the browse-mode picker should be used
 */
export function shouldUseBrowsePicker({
  platform = process.platform,
  pathValue = process.env.PATH ?? '',
  mode = 'auto',
  exists = existsSync,
} = {}) {
  if (mode === 'browse') return true
  if (mode === 'native') return false
  return !detectNativeDirectoryPicker({
    platform,
    pathEntries: splitPathEntries(pathValue),
    exists,
  })
}
