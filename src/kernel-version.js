/**
 * Kernel version discovery and update notices.
 *
 * The desktop shell launches `@deepseek-ai/dsh` from a bundled `node_modules`
 * tree. Two versions matter: the one actually installed next to the launcher
 * (`readKernelVersion`) and the one published upstream (`fetchLatestKernelVersion`).
 * Both are optional information: every failure path returns `null` so a missing
 * or offline registry can never break the launch.
 *
 * The helpers here are deliberately dependency-free and take their IO through
 * injection points, which keeps the semver and lookup rules testable without a
 * real filesystem or network.
 *
 * @module kernel-version
 */

import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join, parse as parsePath } from 'node:path'

/** Package whose installed version we report as the kernel version. */
const KERNEL_PACKAGE = '@deepseek-ai/dsh'

/** How many directories to walk up while looking for a package.json. */
const MAX_PARENT_LOOKUPS = 8

/** Registry `latest` endpoints, tried in order. */
export const DEFAULT_LATEST_URLS = Object.freeze([
  'https://registry.npmjs.org/@deepseek-ai%2Fdsh/latest',
  'https://registry.npmmirror.com/@deepseek-ai/dsh/latest',
])

/**
 * Semver-shaped input: optional `v`, three numeric segments, optional
 * pre-release and build metadata.
 */
const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

/**
 * Parses a semver string.
 *
 * Build metadata is captured for completeness but is not part of comparison
 * (per semver). Pre-release identifiers are kept as strings; the comparator
 * decides whether a given identifier is numeric.
 *
 * @param {unknown} value - e.g. `v1.2.3-beta.1+build.7`
 * @returns {{ major: number, minor: number, patch: number, prerelease: string[], build: string[] } | null}
 */
export function parseSemver(value) {
  if (typeof value !== 'string') return null
  const match = SEMVER_RE.exec(value.trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
    build: match[5] === undefined ? [] : match[5].split('.'),
  }
}

/**
 * Compares one pair of pre-release identifiers.
 *
 * Numeric identifiers compare numerically and sort below alphanumeric ones;
 * alphanumeric identifiers compare lexically.
 *
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
function comparePrereleaseIdentifiers(a, b) {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) {
    const diff = Number(a) - Number(b)
    return diff < 0 ? -1 : diff > 0 ? 1 : 0
  }
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Compares two semver strings.
 *
 * `1.0.0-alpha < 1.0.0`, and build metadata is ignored. Invalid input yields
 * `null` rather than a guessed ordering.
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {-1 | 0 | 1 | null} `-1` when a < b, `0` when equal, `1` when a > b
 */
export function compareSemver(a, b) {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left === null || right === null) return null

  for (const key of /** @type {const} */ (['major', 'minor', 'patch'])) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }

  const lpre = left.prerelease
  const rpre = right.prerelease
  if (lpre.length === 0 && rpre.length === 0) return 0
  // A version with a pre-release has lower precedence than the release itself.
  if (lpre.length === 0) return 1
  if (rpre.length === 0) return -1

  const shared = Math.min(lpre.length, rpre.length)
  for (let i = 0; i < shared; i++) {
    const order = comparePrereleaseIdentifiers(lpre[i] ?? '', rpre[i] ?? '')
    if (order !== 0) return order
  }
  if (lpre.length === rpre.length) return 0
  // e.g. alpha < alpha.1: more identifiers win when the prefix is equal.
  return lpre.length < rpre.length ? -1 : 1
}

/**
 * Reads the version of the installed kernel package.
 *
 * Walks up from `binPath` looking for a package.json whose `name` is
 * `@deepseek-ai/dsh`, at most [`MAX_PARENT_LOOKUPS`] levels. A broken
 * package.json ends the search with `null`; a package.json belonging to some
 * other package is skipped. `binPath` may be the launcher file (the usual
 * case) or the package directory itself; a `package.json` probe against a file
 * simply fails and the walk continues with its parent.
 *
 * @param {string} binPath - launcher file (or package directory) path
 * @param {{
 *   readFile?: (path: string, encoding: string) => string,
 *   realpath?: (path: string) => string,
 * }} [options]
 * @returns {string | null}
 */
export function readKernelVersion(binPath, options = {}) {
  if (typeof binPath !== 'string' || binPath === '') return null
  const readFile = options.readFile ?? readFileSync
  const realpath = options.realpath ?? realpathSync

  let resolved = binPath
  try {
    const real = realpath(binPath)
    if (typeof real === 'string' && real !== '') resolved = real
  } catch {
    // A virtual path in tests, or a path that disappeared — use it as-is.
  }

  /**
   * Inspects one candidate package.json.
   *
   * @param {string} manifestPath
   * @returns {{ version: string | null } | null | undefined} the parsed match,
   *   `null` for a corrupt manifest, `undefined` when there is nothing there.
   */
  const inspect = (manifestPath) => {
    let text
    try {
      text = readFile(manifestPath, 'utf8')
    } catch {
      return undefined
    }
    if (typeof text !== 'string') return undefined

    let pkg
    try {
      pkg = JSON.parse(text)
    } catch {
      // The nearest manifest is corrupt; there is nothing trustworthy to walk past.
      return null
    }
    if (pkg !== null && typeof pkg === 'object' && pkg.name === KERNEL_PACKAGE) {
      return {
        version:
          typeof pkg.version === 'string' && pkg.version.trim() !== '' ? pkg.version : null,
      }
    }
    return undefined
  }

  // `binPath` is normally the launcher file, but callers may hand us the
  // package directory itself; this does not consume one of the parent levels.
  const direct = inspect(join(resolved, 'package.json'))
  if (direct === null) return null
  if (direct !== undefined) return direct.version

  let directory = dirname(resolved)
  for (let depth = 0; depth < MAX_PARENT_LOOKUPS; depth++) {
    const found = inspect(join(directory, 'package.json'))
    if (found === null) return null
    if (found !== undefined) return found.version

    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return null
}

/**
 * Fetches the latest published kernel version.
 *
 * Probes every candidate URL concurrently and resolves with the version from
 * the first source to succeed. The URLs in [`DEFAULT_LATEST_URLS`] are ordered
 * official-first, but that ordering no longer implies precedence: whichever
 * mirror answers first wins, and one slow/dead source only costs up to
 * `timeoutMs` instead of delaying every other source behind it.
 *
 * Every failure (network, timeout, non-2xx, malformed JSON, missing version) is
 * treated as that source's failure and swallowed; the function never throws and
 * returns `null` when no source succeeds.
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   urls?: string[],
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<string | null>}
 */
export async function fetchLatestKernelVersion({
  fetchImpl = globalThis.fetch,
  urls = /** @type {string[]} */ ([...DEFAULT_LATEST_URLS]),
  timeoutMs = 8000,
} = {}) {
  if (typeof fetchImpl !== 'function') return null
  const candidates = Array.isArray(urls) && urls.length > 0 ? urls : DEFAULT_LATEST_URLS

  /**
   * Probes one URL and rejects with a descriptive error on any failure. Being
   * `async` also converts a synchronous `fetchImpl` throw into a rejection.
   *
   * @param {unknown} url
   * @returns {Promise<string>}
   */
  const probe = async (url) => {
    if (typeof url !== 'string' || url === '') throw new Error('invalid url')
    const response = await fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (response === null || response === undefined) throw new Error('no response')
    if (response.ok === false) throw new Error('non-2xx response')
    const payload = await response.json()
    const version =
      payload !== null && typeof payload === 'object' && typeof payload.version === 'string'
        ? payload.version.trim()
        : ''
    if (version === '') throw new Error('missing version')
    return version
  }

  try {
    // `Promise.any` observes every rejection, so losing probes can never surface
    // as an unhandled rejection. An AggregateError means every source failed.
    return await Promise.any(candidates.map((url) => probe(url)))
  } catch {
    return null
  }
}

/**
 * Builds the "kernel update available" notice.
 *
 * Returns `null` when either version is unreadable or the installed version is
 * already at (or ahead of) the published one.
 *
 * @param {unknown} installed
 * @param {unknown} latest
 * @returns {{ title: string, body: string } | null}
 */
export function kernelUpdateNotice(installed, latest) {
  if (compareSemver(installed, latest) !== -1) return null
  return {
    title: '内核有新版本',
    body:
      `当前内核 ${installed}，最新发布版 ${latest}。` +
      '升级方式：重新安装最新 deb，或 npm i -g @deepseek-ai/dsh@latest 后重启。',
  }
}
