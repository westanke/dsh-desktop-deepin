#!/usr/bin/env node
/**
 * 在 GitHub / Gitee / AtomGit 创建 Release 并上传本版本资产（deb + exe）。
 *
 * 两种用法：
 *  1) CI（AtomGit / Gitee runner）：读平台注入的 *_TOKEN 与 *_REF_NAME；
 *  2) 本地：显式传环境变量（见下方 env），用于手动发版/补发。
 *
 * 资产：只上传属于本 tag 版本的文件（deb amd64/arm64 + win x64/arm64 exe），
 * 按版本过滤避免带进历史包；已存在同名资产幂等跳过。
 *
 * 依赖只有 Node 内置模块 + 全局 fetch/FormData/Blob，无第三方包。
 *
 * env:
 *   PLATFORM       - github | gitee | atomgit（默认 gitee）
 *   TOKEN          - 该平台 access token（必填）
 *   TAG            - v1.1.0 这样的 tag（必填，必须 v 开头）
 *   OWNER / REPO   - 仓库 owner/name
 *   RELEASE_DIR    - 产物目录，默认 ./release
 *   BODY           - Release 说明
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pruneReleaseDir } from './prune-release.mjs'

const platform = (process.env.PLATFORM || 'gitee').toLowerCase()
const token = process.env.TOKEN || ''
const tag = process.env.TAG || process.env.ATOMGIT_REF_NAME || process.env.ATOMGIT_REF || ''
const owner = process.env.OWNER || (platform === 'atomgit' ? 'westanke163' : 'westanke')
const repo = process.env.REPO || 'dsh-desktop-deepin'
const releaseDir = resolve(process.env.RELEASE_DIR || 'release')
const body = process.env.BODY || 'Linux deb（amd64 + arm64）与 Windows exe（x64 + ARM64）。由 CI / 本地脚本发布，供自动更新使用。'

function fail(msg) { console.error(`✖ ${msg}`); process.exit(1) }
if (!token) fail('TOKEN 未设置')
if (!/^v/.test(tag)) fail(`TAG 必须是 v* 形式，当前=${tag || '(空)'}`)

const version = tag.replace(/^v/i, '')
const isGitee = platform === 'gitee'
const isGithub = platform === 'github'
const apiBase = isGitee
  ? (process.env.GITEE_API_URL || 'https://gitee.com/api/v5').replace(/\/+$/, '')
  : isGithub
    ? (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '')
    : (process.env.ATOMGIT_API_URL || 'https://api.atomgit.com/api/v5').replace(/\/+$/, '')
const api = `${apiBase}/repos/${owner}/${repo}`

async function request(path, { method = 'GET', json, form, rawBody, headers: extraHeaders = {} } = {}) {
  const sep = path.includes('?') ? '&' : '?'
  const url = isGitee ? `${api}${path}${sep}access_token=${encodeURIComponent(token)}` : `${api}${path}`
  const headers = isGitee ? { ...extraHeaders } : { Authorization: `Bearer ${token}`, ...extraHeaders }
  const init = { method, headers }
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(json)
  } else if (form !== undefined) {
    init.body = form
  } else if (rawBody !== undefined) {
    headers['Content-Type'] = 'application/octet-stream'
    init.body = rawBody
  }
  const res = await fetch(url, init)
  const text = await res.text()
  let parsed = null
  try { parsed = text === '' ? null : JSON.parse(text) } catch { parsed = null }
  return { ok: res.ok, status: res.status, parsed, text }
}

async function ensureRelease() {
  const existing = await request(`/releases/tags/${encodeURIComponent(tag)}`)
  if (existing.ok && existing.parsed && (existing.parsed.id || existing.parsed.tag_name)) {
    console.log(`Release ${tag} 已存在（id=${existing.parsed.id ?? '?'}）`)
    return existing.parsed.id ? String(existing.parsed.id) : null
  }
  const created = await request('/releases', {
    method: 'POST',
    json: isGitee
      ? { tag_name: tag, name: tag, body, target_commitish: 'main' }
      : { tag_name: tag, name: tag, body },
  })
  if (!created.ok || !created.parsed) fail(`创建 Release 失败 HTTP ${created.status}: ${created.text.slice(0, 300)}`)
  console.log(`已创建 Release ${tag}`)
  return created.parsed.id ? String(created.parsed.id) : null
}

async function existingAssets(releaseId) {
  if (!releaseId) return new Set()
  const res = await request(`/releases/${releaseId}`)
  const names = new Set()
  for (const a of (res.ok && res.parsed && res.parsed.assets) || []) {
    const n = a && (a.name || a.file_name)
    if (n) names.add(n)
  }
  // GitHub 列表接口分页时这里够用（单版本资产 < 100，默认页 30 需翻页）。
  if (isGithub && res.parsed && Array.isArray(res.parsed.assets) && res.parsed.assets.length >= 30) {
    let page = 2
    for (;;) {
      const p = await request(`/releases/${releaseId}?per_page=100&page=${page}`)
      const arr = (p.ok && p.parsed && p.parsed.assets) || []
      for (const a of arr) { const n = a && (a.name || a.file_name); if (n) names.add(n) }
      if (arr.length < 100) break
      page += 1
    }
  }
  return names
}

async function uploadGitee(releaseId, file) {
  const name = basename(file)
  const form = new FormData()
  form.append('file', new Blob([readFileSync(file)]), name)
  const res = await request(`/releases/${releaseId}/attach_files`, { method: 'POST', form })
  if (!res.ok) { console.warn(`⚠ 上传 ${name} 失败 HTTP ${res.status}: ${res.text.slice(0, 200)}`); return false }
  console.log(`✔ 已上传 ${name}`)
  return true
}

async function uploadAtomgit(file) {
  const name = basename(file)
  const up = await request(`/releases/${encodeURIComponent(tag)}/upload_url?file_name=${encodeURIComponent(name)}`)
  if (!up.ok || !up.parsed || !up.parsed.url) fail(`获取 ${name} 上传地址失败 HTTP ${up.status}: ${up.text.slice(0, 200)}`)
  const headers = { ...(up.parsed.headers || {}) }
  if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream'
  const res = await fetch(up.parsed.url, { method: 'PUT', headers, body: readFileSync(file) })
  if (!res.ok) fail(`上传 ${name} 失败 HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
  console.log(`✔ 已上传 ${name}`)
  return true
}

async function uploadGithub(releaseId, file) {
  const name = basename(file)
  // GitHub 资产必须上传到 uploads.github.com（不是 api.github.com，曾 404）。
  const upUrl = `https://uploads.github.com/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`
  const res = await fetch(upUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'Content-Length': String(statSync(file).size) },
    body: readFileSync(file),
  })
  if (!res.ok) fail(`上传 ${name} 失败 HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
  console.log(`✔ 已上传 ${name}`)
  return true
}

// 只上传属于本 tag 版本的资产（deb 与 exe 都支持），避免把历史包带到新 Release。
function belongsToRelease(name) {
  const stem = name.replace(/\.(deb|exe)$/i, '')
  const found = /(\d+\.\d+\.\d+)/.exec(stem)
  return found === null || found[1] === version
}

const releaseId = await ensureRelease()
const have = await existingAssets(releaseId)
let assets
try {
  assets = readdirSync(releaseDir)
    .filter((f) => /\.(deb|exe)$/i.test(f) && belongsToRelease(f))
    .sort()
    .map((f) => join(releaseDir, f))
} catch { fail(`找不到产物目录 ${releaseDir}`) }
if (assets.length === 0) fail(`${releaseDir} 下没有属于 ${version} 的 deb/exe`)
for (const f of assets) {
  console.log(`准备上传 ${basename(f)}（${(statSync(f).size / 1024).toFixed(0)} KB）`)
}
for (const f of assets) {
  if (have.has(basename(f))) { console.log(`跳过已存在 ${basename(f)}`); continue }
  if (isGitee) await uploadGitee(releaseId, f)
  else if (platform === 'github') await uploadGithub(releaseId, f)
  else await uploadAtomgit(f)
}
const server = isGitee ? 'https://gitee.com' : platform === 'github' ? 'https://github.com' : 'https://atomgit.com'
console.log(`✅ ${platform} Release 完成：${server}/${owner}/${repo}/releases/tag/${tag}`)

// 发版流程最后一步：本地 release/ 只保留最新 3 个版本组（幂等，可重复执行）。
const pruned = pruneReleaseDir(releaseDir, { keep: 3 })
console.log(`本地 release/ 清理完成：保留 ${pruned.keepVersions.join('、') || '(无)'}，删除 ${pruned.removed.length} 个老版本文件`)
