#!/usr/bin/env node
/**
 * Mirrors the debs attached to the AtomGit release into the matching Gitee release.
 *
 * Why this lives on the AtomGit side rather than on GitHub: the GitHub runner sits
 * outside China, so reaching gitee.com is the flaky part of the old sync job (SSL
 * handshake failures, long timeouts). AtomGit's runners are domestic, so the same
 * upload becomes an ordinary request. See .gitcode/workflows/package-atomgit.yml.
 *
 * The source of truth is the published AtomGit release, not a local release/
 * directory: the workflow downloads the attached debs with ATOMGIT_TOKEN and
 * uploads those exact bytes to Gitee. Set SOURCE=local for offline debugging.
 *
 * Kept dependency-free (Node built-ins + global fetch + FormData/Blob) so it can be
 * exercised locally with an explicit token instead of only on CI.
 *
 * Required env:
 *   GITEE_TOKEN       - Gitee personal access token (projects scope). When absent the
 *                       script exits 0 with a warning, matching the old best-effort
 *                       behaviour: a missing token must not fail the release job.
 *   ATOMGIT_REF_NAME  - the tag being released (v*), injected by the AtomGit runner.
 *   ATOMGIT_TOKEN     - AtomGit runner token, needed to download release attachments.
 *                       Absent only when SOURCE=local.
 * Optional env:
 *   GITEE_REPOSITORY  - owner/repo on Gitee, default westanke/dsh-desktop-deepin
 *   ATOMGIT_REPOSITORY- owner/repo on AtomGit, default westanke163/dsh-desktop-deepin
 *   SOURCE            - atomgit (default) or local
 *   RELEASE_DIR       - local debs for SOURCE=local, default ./release
 *
 * @module tools/sync-gitee-release
 */

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

const token = process.env.GITEE_TOKEN
const repository = process.env.GITEE_REPOSITORY || 'westanke/dsh-desktop-deepin'
const ref = process.env.ATOMGIT_REF_NAME || process.env.ATOMGIT_REF || ''
const releaseDir = resolve(process.env.RELEASE_DIR || 'release')
const apiBase = (process.env.GITEE_API_URL || 'https://gitee.com/api/v5').replace(/\/+$/, '')
const source = process.env.SOURCE || 'atomgit'
const atomgitToken = process.env.ATOMGIT_TOKEN
const atomgitRepo = process.env.ATOMGIT_REPOSITORY || 'westanke163/dsh-desktop-deepin'
const atomgitApi = (process.env.ATOMGIT_API_URL || 'https://api.atomgit.com').replace(/\/+$/, '')

const releaseBody =
  process.env.RELEASE_BODY ||
  'Linux deb（amd64 + arm64）。与 AtomGit Release 同源，由 AtomGit Actions 自动同步。'

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`✖ ${message}`)
  process.exit(1)
}

/** @param {string} message */
function warn(message) {
  console.warn(`⚠ ${message}`)
}

// 未配置令牌时优雅跳过：Gitee 同步是「尽力而为」，不该让发布任务变红。
// 与 GitHub 侧旧 sync-gitee-release 的语义保持一致。
if (!token) {
  warn('未配置 GITEE_TOKEN，跳过 Gitee 同步（AtomGit Release 不受影响）')
  process.exit(0)
}
if (!/^v/.test(ref)) fail(`仅 tag（v*）触发同步，当前 ref=${ref || '(空)'}`)

const tag = ref
const api = `${apiBase}/repos/${repository}`

/**
 * Calls the Gitee REST API. Gitee authenticates via the access_token query parameter.
 *
 * @param {string} path
 * @param {{ method?: string, json?: unknown, form?: FormData }} [options]
 * @returns {Promise<{ ok: boolean, status: number, parsed: any, text: string }>}
 */
async function request(path, { method = 'GET', json, form } = {}) {
  const separator = path.includes('?') ? '&' : '?'
  const url = `${api}${path}${separator}access_token=${encodeURIComponent(token)}`
  /** @type {RequestInit} */
  const init = { method }
  if (json !== undefined) {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify(json)
  } else if (form !== undefined) {
    // Let fetch set the multipart boundary itself; Gitee rejects a hand-built one.
    init.body = form
  }

  const res = await fetch(url, init)
  const text = await res.text()
  let parsed = null
  try {
    parsed = text === '' ? null : JSON.parse(text)
  } catch {
    parsed = null
  }
  return { ok: res.ok, status: res.status, parsed, text }
}

/**
 * Finds the release for the tag, creating it when Gitee does not have one yet.
 *
 * @returns {Promise<string>} the release id
 */
async function ensureRelease() {
  const existing = await request(`/releases/tags/${encodeURIComponent(tag)}`)
  if (existing.ok && existing.parsed && existing.parsed.id) {
    console.log(`Gitee release ${tag} 已存在（id=${existing.parsed.id}）`)
    return String(existing.parsed.id)
  }

  console.log(`在 Gitee 创建 release ${tag}`)
  const created = await request('/releases', {
    method: 'POST',
    json: {
      tag_name: tag,
      name: tag,
      body: releaseBody,
      target_commitish: process.env.GITEE_TARGET_COMMITISH || 'main',
    },
  })
  if (!created.ok || !created.parsed || !created.parsed.id) {
    fail(`创建 Gitee release 失败 HTTP ${created.status}: ${created.text.slice(0, 300)}`)
  }
  return String(created.parsed.id)
}

/**
 * Lists the file names already attached to the release, so reruns stay idempotent.
 *
 * @param {string} releaseId
 * @returns {Promise<Set<string>>}
 */
async function existingAssets(releaseId) {
  const res = await request(`/releases/${releaseId}`)
  const names = new Set()
  for (const asset of (res.ok && res.parsed && res.parsed.assets) || []) {
    const name = asset && (asset.name || asset.file_name)
    if (name) names.add(name)
  }
  return names
}

/**
 * Uploads one deb as a multipart attachment.
 *
 * @param {string} releaseId
 * @param {string} file
 * @returns {Promise<boolean>} whether the upload succeeded
 */
async function upload(releaseId, file) {
  const name = basename(file)
  const form = new FormData()
  form.append('file', new Blob([readFileSync(file)]), name)

  const res = await request(`/releases/${releaseId}/attach_files`, { method: 'POST', form })
  if (!res.ok) {
    warn(`上传 ${name} 失败 HTTP ${res.status}: ${res.text.slice(0, 200)}`)
    return false
  }
  console.log(`✔ 已上传 ${name}`)
  return true
}

/**
 * Downloads the deb attachments of the published AtomGit release.
 *
 * AtomGit's public download URL returns 401 without the runner token, so this
 * intentionally passes the token; the URL is still checked to be an AtomGit
 * release path before any bytes are written.
 *
 * @returns {Promise<{ file: string, name: string }[]>}
 */
async function downloadFromAtomGit() {
  if (!atomgitToken) {
    fail('SOURCE=atomgit 需要 ATOMGIT_TOKEN；本地调试可设 SOURCE=local')
  }
  const releaseUrl = `${atomgitApi}/api/v5/repos/${atomgitRepo}/releases/tags/${encodeURIComponent(tag)}`
  const res = await fetch(releaseUrl, {
    headers: { Authorization: `Bearer ${atomgitToken}` },
  })
  const text = await res.text()
  if (!res.ok) {
    fail(`读取 AtomGit release ${tag} 失败 HTTP ${res.status}: ${text.slice(0, 300)}`)
  }
  /** @type {any} */
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    fail('AtomGit release 返回的不是 JSON')
  }
  const assets = Array.isArray(parsed.assets) ? parsed.assets : []
  const wanted = assets.filter(
    (asset) =>
      asset &&
      typeof asset.name === 'string' &&
      asset.name.endsWith('.deb') &&
      typeof asset.browser_download_url === 'string',
  )
  if (wanted.length === 0) fail(`AtomGit release ${tag} 没有 .deb 附件`)

  const dir = join(releaseDir, '.atomgit-source')
  mkdirSync(dir, { recursive: true })
  /** @type {{ file: string, name: string }[]} */
  const downloaded = []
  for (const asset of wanted) {
    const url = asset.browser_download_url
    const expected = `${atomgitRepo}/releases/download/${tag}/`
    if (!/^https:\/\//.test(url) || !url.includes(expected)) {
      fail(`拒绝非 AtomGit release 下载地址: ${url}`)
    }
    console.log(`从 AtomGit 下载 ${asset.name}`)
    const fileRes = await fetch(url, {
      headers: { Authorization: `Bearer ${atomgitToken}` },
    })
    if (!fileRes.ok) fail(`下载 ${asset.name} 失败 HTTP ${fileRes.status}`)
    const bytes = Buffer.from(await fileRes.arrayBuffer())
    const file = join(dir, asset.name)
    writeFileSync(file, bytes)
    console.log(`✔ 已下载 ${asset.name}（${(bytes.length / 1024).toFixed(0)} KB）`)
    downloaded.push({ file, name: asset.name })
  }
  return downloaded
}

const releaseId = await ensureRelease()
const already = await existingAssets(releaseId)

/** @type {{ file: string, name: string }[]} */
let debs
if (source === 'local') {
  try {
    debs = readdirSync(releaseDir)
      .filter((entry) => entry.endsWith('.deb'))
      .sort()
      .map((entry) => ({ file: join(releaseDir, entry), name: entry }))
  } catch {
    fail(`找不到产物目录 ${releaseDir}`)
  }
  if (debs.length === 0) fail(`产物目录 ${releaseDir} 下没有 .deb 文件`)
} else if (source === 'atomgit') {
  debs = await downloadFromAtomGit()
} else {
  fail(`SOURCE 只能是 atomgit 或 local，当前为 ${source}`)
}

let uploaded = 0
let failed = 0
let skipped = 0
for (const { file, name } of debs) {
  if (already.has(name)) {
    console.log(`↷ 跳过 ${name}（Gitee 上已存在同名附件）`)
    skipped += 1
    continue
  }
  const size = (statSync(file).size / 1024 / 1024).toFixed(2)
  console.log(`上传 ${name}（${size} MB）`)
  if (await upload(releaseId, file)) uploaded += 1
  else failed += 1
}

console.log(`Gitee 同步结果：新上传 ${uploaded}，跳过 ${skipped}，失败 ${failed}`)

if (failed > 0) {
  // AtomGit Release 已经发布成功，不该让整个 job 变红误导人；但「Gitee 没收到包」
  // 这件事必须有信号，否则只能靠人想起来去看。与旧实现的 ::warning:: 同义。
  warn(`${failed} 个 deb 未上传到 Gitee，AtomGit Release 不受影响，可稍后手动补传`)
}

console.log(`✅ Gitee Release：https://gitee.com/${repository}/releases/tag/${tag}`)
