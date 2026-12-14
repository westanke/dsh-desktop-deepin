/**
 * Pure decisions for shell updates: version ordering, release-feed parsing, and
 * choosing the one `.deb` that belongs to this machine.
 *
 * Nothing here touches the network or the filesystem. The feed module fetches
 * JSON and hands it to `parseGithubRelease` / `parseGiteeRelease`; main hands
 * the chosen asset to the download module. Keeping the policy pure is what
 * makes it testable without Electron, a release, or a network.
 *
 * @module app-update
 */

import { compareSemver, parseSemver } from './kernel-version.js'

/** @typedef {'github' | 'gitee'} UpdateProvider */

/**
 * @typedef {object} ReleaseAsset
 * @property {string} name
 * @property {string} url
 * @property {number} size
 * @property {string | null} sha256
 */

/**
 * @typedef {object} ReleaseInfo
 * @property {UpdateProvider} provider
 * @property {string} version
 * @property {string} title
 * @property {string} notes
 * @property {string | null} publishedAt
 * @property {string} pageUrl
 * @property {boolean} prerelease
 * @property {ReleaseAsset[]} assets
 */

/**
 * @typedef {object} UpdateCandidate
 * @property {UpdateProvider} provider
 * @property {string} version
 * @property {string} title
 * @property {string} notes
 * @property {string} pageUrl
 * @property {string} assetName
 * @property {string} assetUrl
 * @property {number} size
 * @property {string | null} sha256
 */

/** @type {ReadonlyArray<UpdateProvider>} */
export const APP_UPDATE_PROVIDERS = Object.freeze(['github', 'gitee'])

/**
 * Normalizes a release tag or version. Release tags are conventionally
 * `v0.2.23`; `parseSemver` expects the bare version.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeReleaseVersion(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^v/i, '')
}

/**
 * Whether `candidate` is a strictly newer release than `current`.
 *
 * An unparseable current version is treated as "cannot compare", so a malformed
 * install never gets offered a downgrade or an arbitrary build.
 *
 * @param {string} current
 * @param {string} candidate
 * @returns {boolean}
 */
export function isNewerAppVersion(current, candidate) {
  const currentVersion = normalizeReleaseVersion(current)
  const candidateVersion = normalizeReleaseVersion(candidate)
  if (parseSemver(currentVersion) === null || parseSemver(candidateVersion) === null) return false
  return compareSemver(candidateVersion, currentVersion) === 1
}

/**
 * Keeps release notes useful in a startup panel: trim, normalize newlines, and
 * cap the size so a pathological release body cannot make the loading page
 * unreadable or its IPC payload huge.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function releaseNotesText(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\r\n?/g, '\n').trim()
  const MAX = 20_000
  return text.length > MAX ? `${text.slice(0, MAX)}\n\n…（更新内容过长，已截断）` : text
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function stringOrNull(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function parseSha256(value) {
  if (typeof value !== 'string') return null
  const match = /^sha256:([a-f0-9]{64})$/i.exec(value.trim())
  return match === null ? null : (match[1] ?? '').toLowerCase()
}

/**
 * Maps this Node/Electron architecture to the spellings used in release asset
 * names.
 *
 * @param {string} arch
 * @returns {string[]}
 */
function archTokens(arch) {
  switch (arch) {
    case 'x64':
      return ['amd64', 'x86_64', 'x64']
    case 'arm64':
      return ['arm64', 'aarch64']
    case 'arm':
      return ['armhf', 'armv7l']
    case 'ia32':
      return ['i386', 'i686']
    default:
      return [arch.toLowerCase()]
  }
}

/**
 * Whether a URL is an asset download URL for the configured repository — not
 * merely a URL that happens to end in `.deb`. Without this check a compromised
 * or mistyped feed could point the installer at an arbitrary host.
 *
 * @param {unknown} value
 * @param {UpdateProvider} provider
 * @param {string} owner
 * @param {string} repo
 * @returns {boolean}
 */
export function isTrustedReleaseAsset(value, provider, owner, repo) {
  if (typeof value !== 'string' || owner === '' || repo === '') return false
  let url
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  const prefix = `/${owner}/${repo}/releases/download/`
  if (provider === 'github') {
    return url.hostname === 'github.com' && url.pathname.startsWith(prefix)
  }
  return url.hostname === 'gitee.com' && url.pathname.startsWith(prefix)
}

/**
 * Extracts a version from an asset filename, e.g.
 * `DeepSeek-Harness-Desktop-0.2.26-amd64.deb` → `0.2.26`.
 *
 * Release pages have been seen carrying more than one version's package (an
 * upload that swept a stale `release/` directory), so the filename is the only
 * thing that tells them apart. The shell's own name contains no digit-dot
 * sequences, so the first `N.N.N` in the name is the package version.
 *
 * A prerelease suffix (`-rc.1`) belongs to the version; an architecture suffix
 * (`-amd64`) does not. Both look like `-word` to a naive pattern, so the suffix
 * is only kept when it is not one of the architecture words — otherwise
 * `0.2.26-amd64` would compare unequal to the release's own `0.2.26` and every
 * correctly built package would be rejected.
 *
 * @param {string} name
 * @returns {string | null}
 */
function versionInAssetName(name) {
  // Strip the extension first: `.deb` is itself a dot-segment, and left in
  // place it would be captured as part of a prerelease suffix.
  const stem = name.replace(/\.deb$/i, '')
  const match = /(\d+\.\d+\.\d+)(?:-([A-Za-z]+\d*(?:\.[A-Za-z0-9]+)*))?/.exec(stem)
  if (match === null) return null
  const core = match[1]
  const suffix = match[2]
  if (core === undefined) return null
  if (suffix !== undefined && ARCH_WORDS.has(suffix.toLowerCase())) return core
  return suffix === undefined ? core : `${core}-${suffix}`
}

/** Architecture words that may follow a version in an asset filename. */
const ARCH_WORDS = new Set(['amd64', 'x64', 'arm64', 'aarch64', 'armhf', 'armv7l', 'i386', 'i686'])

/**
 * Picks the `.deb` for `arch` from a release.
 *
 * A package whose filename carries a version other than the release's own is
 * rejected: installing it would silently downgrade the user. An unversioned
 * filename is still accepted, since nothing about it contradicts the release.
 *
 * @param {ReleaseInfo} release
 * @param {{ arch: string }} options
 * @returns {ReleaseAsset | null}
 */
export function selectDebAsset(release, { arch }) {
  const tokens = archTokens(arch)
  const releaseVersion = normalizeReleaseVersion(release.version)
  /** @type {Array<{ asset: ReleaseAsset; score: number }>} */
  const candidates = []
  for (const asset of release.assets) {
    const name = asset.name.toLowerCase()
    if (!name.endsWith('.deb')) continue
    // Checksums, signatures, and blockmaps are published next to the package
    // and must never be handed to the installer.
    if (/\.(sha256|sha512|sig|asc|blockmap)$/.test(name)) continue
    // A package from a different release is never the right one, even when the
    // architecture matches — and matching the architecture is exactly what
    // would otherwise make it look right.
    const assetVersion = versionInAssetName(asset.name)
    if (assetVersion !== null && assetVersion !== releaseVersion) continue
    let score = 0
    if (tokens.some((token) => name.includes(token))) score += 20
    if (name.includes('offline')) score -= 10
    if (name.includes('universal') || name.includes('noarch')) score += 5
    candidates.push({ asset, score })
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.score - a.score)
  const best = candidates[0]
  const second = candidates[1]
  if (best === undefined) return null
  // Multiple packages and none named this architecture is ambiguous. Refusing
  // to guess is safer than installing the arm64 build on amd64.
  if (best.score <= 0 && second !== undefined) return null
  return best.asset
}

/**
 * @param {unknown} value
 * @returns {ReleaseAsset | null}
 */
function parseAsset(value) {
  if (typeof value !== 'object' || value === null) return null
  const record = /** @type {Record<string, unknown>} */ (value)
  const name = stringOrNull(record.name)
  const url = stringOrNull(record.browser_download_url)
  if (name === null || url === null) return null
  return {
    name,
    url,
    size: numberOrZero(record.size),
    sha256: parseSha256(record.digest),
  }
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function assetArray(value) {
  return Array.isArray(value) ? value : []
}

/**
 * Parses GitHub's `/releases/latest` payload.
 *
 * @param {unknown} payload
 * @param {{ owner: string; repo: string }} repository
 * @returns {ReleaseInfo | null}
 */
export function parseGithubRelease(payload, { owner, repo }) {
  if (typeof payload !== 'object' || payload === null) return null
  const record = /** @type {Record<string, unknown>} */ (payload)
  const version = normalizeReleaseVersion(record.tag_name)
  if (parseSemver(version) === null) return null
  const pageUrl = stringOrNull(record.html_url) ?? `https://github.com/${owner}/${repo}/releases/tag/v${version}`
  return {
    provider: 'github',
    version,
    title: stringOrNull(record.name) ?? version,
    notes: releaseNotesText(record.body),
    publishedAt: stringOrNull(record.published_at),
    pageUrl,
    prerelease: record.prerelease === true,
    assets: assetArray(record.assets)
      .map(parseAsset)
      .filter((asset) => asset !== null),
  }
}

/**
 * Parses Gitee's `/releases/latest` payload. Gitee has no `html_url` and no
 * asset digest, so the page URL is constructed and `sha256` stays null.
 *
 * @param {unknown} payload
 * @param {{ owner: string; repo: string }} repository
 * @returns {ReleaseInfo | null}
 */
export function parseGiteeRelease(payload, { owner, repo }) {
  if (typeof payload !== 'object' || payload === null) return null
  const record = /** @type {Record<string, unknown>} */ (payload)
  const version = normalizeReleaseVersion(record.tag_name)
  if (parseSemver(version) === null) return null
  return {
    provider: 'gitee',
    version,
    title: stringOrNull(record.name) ?? version,
    notes: releaseNotesText(record.body),
    publishedAt: stringOrNull(record.published_at) ?? stringOrNull(record.created_at),
    pageUrl: `https://gitee.com/${owner}/${repo}/releases/tag/v${version}`,
    prerelease: record.prerelease === true,
    assets: assetArray(record.assets)
      .map(parseAsset)
      .filter((asset) => asset !== null),
  }
}

/**
 * Builds the installable candidate from a release, or null when this release is
 * not newer, has no architecture-compatible `.deb`, or points somewhere we do
 * not trust.
 *
 * @param {ReleaseInfo} release
 * @param {{ currentVersion: string; arch: string; owner: string; repo: string }} options
 * @returns {UpdateCandidate | null}
 */
export function updateCandidateFromRelease(release, { currentVersion, arch, owner, repo }) {
  if (!isNewerAppVersion(currentVersion, release.version)) return null
  const asset = selectDebAsset(release, { arch })
  if (asset === null) return null
  if (!isTrustedReleaseAsset(asset.url, release.provider, owner, repo)) return null
  return {
    provider: release.provider,
    version: release.version,
    title: release.title,
    notes: release.notes,
    pageUrl: release.pageUrl,
    assetName: asset.name,
    assetUrl: asset.url,
    size: asset.size,
    sha256: asset.sha256,
  }
}

/**
 * Picks the higher of two parsed releases. Ties prefer GitHub because its
 * assets can carry a digest for verification.
 *
 * @param {ReleaseInfo | null} left
 * @param {ReleaseInfo | null} right
 * @returns {ReleaseInfo | null}
 */
export function newerRelease(left, right) {
  if (left === null) return right
  if (right === null) return left
  const order = compareSemver(left.version, right.version)
  if (order === null) return left
  if (order === 0) return left.provider === 'github' ? left : right
  return order > 0 ? left : right
}
