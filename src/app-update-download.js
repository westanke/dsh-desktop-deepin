/**
 * Downloads an update `.deb` and hands it to the system package installer.
 *
 * The download goes to a temporary sibling file first. A dropped connection or
 * a digest mismatch therefore cannot leave a half-written `.deb` behind that a
 * later launch might mistake for a complete download.
 *
 * @module app-update-download
 */

import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/** @typedef {import('./app-update.js').UpdateCandidate} UpdateCandidate */

/**
 * @typedef {object} DownloadResult
 * @property {string} path
 * @property {number} bytes
 * @property {string} sha256
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
function safeDebName(value) {
  if (typeof value !== 'string') throw new Error('update has no package name')
  const name = basename(value)
  if (name !== value || !name.toLowerCase().endsWith('.deb')) {
    throw new Error(`refusing update package name: ${value}`)
  }
  return name
}

/**
 * Downloads `update` into `destinationDir`, verifies its size/digest when the
 * release provides them, and returns the final path.
 *
 * @param {object} options
 * @param {UpdateCandidate} options.update
 * @param {string} options.destinationDir
 * @param {typeof globalThis.fetch} [options.fetchImpl]
 * @param {(percent: number, received: number, total: number) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<DownloadResult>}
 */
export async function downloadAppUpdate({
  update,
  destinationDir,
  fetchImpl,
  onProgress,
  signal,
}) {
  const name = safeDebName(update.assetName)
  await mkdir(destinationDir, { recursive: true })
  const finalPath = join(destinationDir, name)
  const partPath = `${finalPath}.part-${String(process.pid)}-${String(Date.now())}`
  const fetchFn = fetchImpl ?? globalThis.fetch
  if (typeof fetchFn !== 'function') throw new Error('fetch is not available')

  const timeoutSignal = AbortSignal.timeout(10 * 60 * 1000)
  const requestSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
  /** @type {Response} */
  let response
  try {
    response = await fetchFn(update.assetUrl, {
      headers: { 'User-Agent': 'dsh-desktop-updater' },
      redirect: 'follow',
      signal: requestSignal,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`下载更新失败：${message}`)
  }
  if (!response.ok) throw new Error(`下载更新失败：HTTP ${String(response.status)}`)
  if (response.body === null) throw new Error('下载更新失败：响应没有内容')

  const declaredLength = Number(response.headers.get('content-length') ?? '')
  const total = update.size > 0
    ? update.size
    : (Number.isFinite(declaredLength) && declaredLength > 0 ? declaredLength : 0)
  const hash = createHash('sha256')
  let received = 0
  let lastPercent = -1
  let lastReportedAt = 0
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      const buffer = /** @type {Buffer} */ (chunk)
      received += buffer.length
      hash.update(buffer)
      const percent = total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0
      const now = Date.now()
      if (onProgress !== undefined && (percent !== lastPercent || now - lastReportedAt >= 250)) {
        lastPercent = percent
        lastReportedAt = now
        onProgress(percent, received, total)
      }
      callback(null, chunk)
    },
  })

  try {
    await pipeline(
      // Node's undici body is a web stream; the DOM type and the Node type are
      // structurally close enough for the runtime but not for tsc, hence the
      // boundary cast.
      Readable.fromWeb(/** @type {any} */ (response.body)),
      meter,
      createWriteStream(partPath),
    )
    if (update.size > 0 && received !== update.size) {
      throw new Error(`更新包大小不符：应为 ${String(update.size)} 字节，实际 ${String(received)} 字节`)
    }
    const digest = hash.digest('hex')
    if (update.sha256 !== null && digest !== update.sha256) {
      throw new Error('更新包校验失败：SHA-256 不匹配')
    }
    await rename(partPath, finalPath)
    return { path: finalPath, bytes: received, sha256: digest }
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => undefined)
    if (error instanceof Error) throw error
    throw new Error(String(error))
  }
}

/**
 * @typedef {object} InstallerOptions
 * @property {string} [platform]
 * @property {(path: string) => Promise<string>} [openPath] - Electron's `shell.openPath`
 * @property {(command: string, args: string[], options: object) => import('node:child_process').ChildProcess} [spawn]
 * @property {(path: string) => boolean} [fileExists]
 */

/**
 * Tries the desktop's default handler first, then the common Debian package
 * installers. `shell.openPath` already consults the xdg MIME association; the
 * explicit commands cover desktops where the association is missing.
 *
 * Resolves once one installer process has actually spawned. A successfully
 * spawned installer can still fail later; this function only guarantees the
 * launch, not that the user completes the install.
 *
 * @param {string} debPath
 * @param {InstallerOptions} [options]
 * @returns {Promise<{ method: string }>}
 */
export async function launchDebInstaller(debPath, options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'linux') throw new Error('仅支持在 Linux 上安装 deb 更新包')
  const exists = options.fileExists ?? existsSync
  if (!exists(debPath)) throw new Error(`更新包不存在：${debPath}`)

  if (options.openPath !== undefined) {
    const error = await options.openPath(debPath)
    if (typeof error === 'string' && error === '') return { method: 'default' }
  }

  const spawn = options.spawn ?? (await import('node:child_process')).spawn
  /** @type {Array<{ command: string; args: string[] }>} */
  const candidates = [
    { command: 'deepin-deb-installer', args: [debPath] },
    { command: 'gdebi-gtk', args: [debPath] },
    { command: 'gnome-software', args: ['--local-filename', debPath] },
    { command: 'plasma-discover', args: ['--local-filename', debPath] },
    { command: 'xdg-open', args: [debPath] },
  ]
  /** @type {string[]} */
  const failures = []
  for (const candidate of candidates) {
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(candidate.command, candidate.args, { detached: true, stdio: 'ignore' })
        child.once('error', reject)
        child.once('spawn', () => {
          child.unref()
          resolve(undefined)
        })
      })
      return { method: candidate.command }
    } catch (error) {
      failures.push(`${candidate.command}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(
    `未能打开安装界面。请手动运行：sudo apt install "${debPath}"\n${failures.join('\n')}`,
  )
}
