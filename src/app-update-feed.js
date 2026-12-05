/**
 * Reads the published shell release feed from GitHub or Gitee and turns the
 * newest installable release into an `UpdateCandidate`.
 *
 * The feed is deliberately optional: a machine with no network, a rate-limited
 * API, or a temporarily broken mirror must not stop the shell from starting.
 * Every failure is collected into one error only after all requested providers
 * have been tried, and callers treat that error as "no update available".
 *
 * @module app-update-feed
 */

import {
  APP_UPDATE_PROVIDERS,
  newerRelease,
  parseGiteeRelease,
  parseGithubRelease,
  updateCandidateFromRelease,
} from './app-update.js'
import { compareSemver } from './kernel-version.js'

/** @typedef {import('./app-update.js').ReleaseInfo} ReleaseInfo */
/** @typedef {import('./app-update.js').UpdateCandidate} UpdateCandidate */
/** @typedef {import('./app-update.js').UpdateProvider} UpdateProvider */

/**
 * @typedef {object} FeedOptions
 * @property {string} [provider] - 'auto' (default), 'github', or 'gitee'
 * @property {string} githubOwner
 * @property {string} githubRepo
 * @property {string} giteeOwner
 * @property {string} giteeRepo
 * @property {number} [timeoutMs] - per-request timeout
 * @property {typeof globalThis.fetch} [fetchImpl]
 * @property {string} [userAgent]
 */

/**
 * @typedef {object} UpdateDiscovery
 * @property {ReleaseInfo | null} release - newest release seen, installable or not
 * @property {UpdateCandidate | null} candidate - newest release this machine can install
 */

/**
 * @param {FeedOptions} options
 * @returns {UpdateProvider[]}
 */
function requestedProviders(options) {
  const requested = options.provider ?? 'auto'
  if (requested === 'auto') return [...APP_UPDATE_PROVIDERS]
  if (requested === 'github' || requested === 'gitee') return [requested]
  throw new Error(`unsupported update provider: ${requested}`)
}

/**
 * @param {string} provider
 * @param {FeedOptions} options
 * @returns {{ url: string; owner: string; repo: string; accept: string }}
 */
function providerRequest(provider, options) {
  if (provider === 'github') {
    return {
      url: `https://api.github.com/repos/${encodeURIComponent(options.githubOwner)}/${encodeURIComponent(options.githubRepo)}/releases/latest`,
      owner: options.githubOwner,
      repo: options.githubRepo,
      accept: 'application/vnd.github+json',
    }
  }
  return {
    url: `https://gitee.com/api/v5/repos/${encodeURIComponent(options.giteeOwner)}/${encodeURIComponent(options.giteeRepo)}/releases/latest`,
    owner: options.giteeOwner,
    repo: options.giteeRepo,
    accept: 'application/json',
  }
}

/**
 * Fetches and parses one provider's latest release.
 *
 * @param {UpdateProvider} provider
 * @param {FeedOptions} options
 * @returns {Promise<ReleaseInfo>}
 */
async function fetchProvider(provider, options) {
  const request = providerRequest(provider, options)
  if (request.owner === '' || request.repo === '') {
    throw new Error(`${provider} repository is not configured`)
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available')
  const timeoutMs = Number.isFinite(options.timeoutMs) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : 4_000
  const headers = {
    Accept: request.accept,
    'User-Agent': options.userAgent ?? 'dsh-desktop-updater',
  }
  let response
  try {
    response = await fetchImpl(request.url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${provider} request failed: ${message}`)
  }
  if (!response.ok) {
    throw new Error(`${provider} returned HTTP ${response.status}`)
  }
  let payload
  try {
    payload = await response.json()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${provider} returned invalid JSON: ${message}`)
  }
  const release = provider === 'github'
    ? parseGithubRelease(payload, { owner: request.owner, repo: request.repo })
    : parseGiteeRelease(payload, { owner: request.owner, repo: request.repo })
  if (release === null) throw new Error(`${provider} returned an unusable release`)
  return release
}

/**
 * Fetches the newest release across the configured providers.
 *
 * @param {FeedOptions} options
 * @returns {Promise<{ releases: ReleaseInfo[]; errors: string[] }>}
 */
async function fetchReleases(options) {
  const providers = requestedProviders(options)
  const results = await Promise.allSettled(providers.map((provider) => fetchProvider(provider, options)))
  /** @type {ReleaseInfo[]} */
  const releases = []
  /** @type {string[]} */
  const errors = []
  for (const result of results) {
    if (result.status === 'fulfilled') releases.push(result.value)
    else errors.push(result.reason instanceof Error ? result.reason.message : String(result.reason))
  }
  if (releases.length === 0) {
    throw new Error(errors.join('; ') || 'no update release available')
  }
  return { releases, errors }
}

/**
 * @param {UpdateCandidate} left
 * @param {UpdateCandidate} right
 * @returns {UpdateCandidate}
 */
function newerCandidate(left, right) {
  const order = compareSemver(left.version, right.version)
  if (order === null) return left
  if (order === 0) return left.provider === 'github' ? left : right
  return order > 0 ? left : right
}

/**
 * Discovers the newest release and, when it is newer than `currentVersion` and
 * has a usable package for `arch`, the candidate to download.
 *
 * The "newest release" and "newest installable candidate" can differ: a
 * just-published release whose CI asset is still missing must not hide an older
 * release that this machine can actually install. The menu can still report the
 * newer release, while startup only offers the installable one.
 *
 * @param {FeedOptions & { currentVersion: string; arch: string }} options
 * @returns {Promise<UpdateDiscovery>}
 */
export async function discoverAppUpdate(options) {
  const { releases, errors } = await fetchReleases(options)
  /** @type {ReleaseInfo | null} */
  let latest = null
  for (const release of releases) latest = newerRelease(latest, release)

  /** @type {UpdateCandidate[]} */
  const candidates = []
  for (const release of releases) {
    const owner = release.provider === 'github' ? options.githubOwner : options.giteeOwner
    const repo = release.provider === 'github' ? options.githubRepo : options.giteeRepo
    const candidate = updateCandidateFromRelease(release, {
      currentVersion: options.currentVersion,
      arch: options.arch,
      owner,
      repo,
    })
    if (candidate !== null) candidates.push(candidate)
  }
  /** @type {UpdateCandidate | null} */
  let candidate = null
  for (const next of candidates) candidate = candidate === null ? next : newerCandidate(candidate, next)
  // `errors` is intentionally not fatal when at least one feed answered: a
  // rate-limited mirror must not hide a release that the other mirror served.
  return { release: latest, candidate }
}
