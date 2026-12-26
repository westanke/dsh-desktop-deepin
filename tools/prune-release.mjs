#!/usr/bin/env node
/**
 * 清理 release/ 下的老版本产物：只保留版本号最新的 N 个版本（默认 3）。
 *
 * 规则（发版流程的一部分）：
 *  - 从文件名 `dsh-deepin-shell[-_]<major.minor.patch>[~prerelease]...` 解析版本；
 *  - 按核心版本号分组（1.4.3~lan1 与 1.4.3 视为同一版本组，一起保留/清理）；
 *  - 只删除解析得出版本的普通文件，且限定在 release/ 目录内，绝不删目录或其它文件；
 *  - 按版本号降序保留前 N 组，其余文件删除。
 *
 * 用法：
 *   node tools/prune-release.mjs [--keep 3] [--dry-run] [releaseDir]
 */
import { readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DIR = resolve(__dirname, '..', 'release')

/** 从产物文件名解析核心版本；不匹配返回 null。 */
export function parseReleaseVersion(filename) {
  const m = /^dsh-deepin-shell[-_](\d+)\.(\d+)\.(\d+)(?:[~+-][A-Za-z0-9.]+)?(?:[-_.]|$)/.exec(basename(filename))
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null
}

/** 核心版本号降序比较（1.10.0 > 1.9.0，不按字符串字典序）。 */
export function compareVersionsDesc(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pb[i] - pa[i]
  }
  return 0
}

/** 选出应被删除的文件名（保留最新版本组 keep 个）。 */
export function selectPrunableFiles(files, keep = 3) {
  if (!Number.isInteger(keep) || keep < 1) throw new RangeError(`keep 必须是正整数，收到 ${String(keep)}`)
  const versions = new Set()
  for (const name of files) {
    const ver = parseReleaseVersion(name)
    if (ver) versions.add(ver)
  }
  const keepSet = new Set([...versions].sort(compareVersionsDesc).slice(0, keep))
  return files.filter((name) => {
    const ver = parseReleaseVersion(name)
    return ver !== null && !keepSet.has(ver)
  })
}

/** 实际清理；返回 {keepVersions, removed}。 */
export function pruneReleaseDir(dir, { keep = 3, dryRun = false, remove = unlinkSync } = {}) {
  const root = resolve(dir)
  const files = readdirSync(root).filter((name) => {
    const full = join(root, name)
    if (!parseReleaseVersion(name)) return false
    const st = statSync(full)
    return st.isFile() && basename(full) === name
  })
  const versions = [...new Set(files.map(parseReleaseVersion))].sort(compareVersionsDesc)
  const removed = selectPrunableFiles(files, keep)
  for (const name of removed) {
    if (!dryRun) remove(join(root, name))
  }
  return { keepVersions: versions.slice(0, keep), removed }
}

// CLI 入口（仅在直接执行时运行；被测试 import 时不得产生删除副作用）
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
const args = process.argv.slice(2)
let keep = 3
let dryRun = false
let dir = DEFAULT_DIR
for (const arg of args) {
  if (arg === '--dry-run') dryRun = true
  else if (arg === '--keep') {
    const n = Number(args[args.indexOf(arg) + 1])
    if (!Number.isInteger(n) || n < 1) {
      console.error('✖ --keep 需要正整数')
      process.exit(2)
    }
    keep = n
  } else if (/^\d+$/.test(arg)) {
    // 由 --keep 消费的数字跳过
  } else if (!arg.startsWith('--')) {
    dir = resolve(arg)
  }
}

const res = pruneReleaseDir(dir, { keep, dryRun })
console.log(`保留版本：${res.keepVersions.join('、') || '(无)'}`)
console.log(`${dryRun ? '将删除' : '已删除'} ${res.removed.length} 个老版本文件`)
if (dryRun && res.removed.length) console.log(res.removed.join('\n'))
}
