import test from 'node:test'
import assert from 'node:assert/strict'
import { parseReleaseVersion, compareVersionsDesc, selectPrunableFiles, pruneReleaseDir } from '../tools/prune-release.mjs'
import { mkdtempSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SHELL_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

test('parseReleaseVersion 认 deb/exe 命名并忽略无关文件', () => {
  assert.equal(parseReleaseVersion('dsh-deepin-shell_1.4.4_amd64.deb'), '1.4.4')
  assert.equal(parseReleaseVersion('dsh-deepin-shell-1.4.3~lan2-win-x64-setup.exe'), '1.4.3')
  assert.equal(parseReleaseVersion('dsh-deepin-shell_1.4.2_arm64.deb'), '1.4.2')
  assert.equal(parseReleaseVersion('other_1.4.4.deb'), null)
  assert.equal(parseReleaseVersion('README.md'), null)
})

test('compareVersionsDesc 按数值而非字典序', () => {
  const arr = ['1.9.0', '1.10.0', '1.4.4'].sort(compareVersionsDesc)
  assert.deepEqual(arr, ['1.10.0', '1.9.0', '1.4.4'])
})

test('selectPrunableFiles 只留最新 3 个版本组并保留同组预发布测试包', () => {
  const files = [
    'dsh-deepin-shell_1.4.4_amd64.deb', 'dsh-deepin-shell-1.4.4-win-x64-setup.exe',
    'dsh-deepin-shell_1.4.3~lan2_amd64.deb', 'dsh-deepin-shell_1.4.3_amd64.deb',
    'dsh-deepin-shell_1.4.2_amd64.deb', 'dsh-deepin-shell_1.4.1_amd64.deb',
    'dsh-deepin-shell_1.0.0_amd64.deb', 'notes.txt',
  ]
  assert.deepEqual(selectPrunableFiles(files, 3), [
    'dsh-deepin-shell_1.4.1_amd64.deb', 'dsh-deepin-shell_1.0.0_amd64.deb',
  ])
  assert.throws(() => selectPrunableFiles(files, 0), RangeError)
})

test('pruneReleaseDir 只删老版本文件，不碰目录和无关文件', () => {
  // 按 AGENTS.md 红线：临时目录放工程 .scratch/，不写 /tmp，也不污染 release/。
  const dir = mkdtempSync(join(SHELL_ROOT, '.scratch', 'prune-test-'))
  try {
    for (const name of [
      'dsh-deepin-shell_1.4.4_amd64.deb', 'dsh-deepin-shell_1.4.3_amd64.deb',
      'dsh-deepin-shell_1.4.2_amd64.deb', 'dsh-deepin-shell_1.4.1_amd64.deb',
    ]) writeFileSync(join(dir, name), 'x')
    writeFileSync(join(dir, 'keep.txt'), 'x')
    mkdirSync(join(dir, 'dsh-deepin-shell_1.0.0_amd64.deb.dir'))

    const res = pruneReleaseDir(dir, { keep: 3 })
    assert.deepEqual(res.keepVersions, ['1.4.4', '1.4.3', '1.4.2'])
    assert.equal(res.removed.length, 1)
    assert.equal(existsSync(join(dir, 'dsh-deepin-shell_1.4.1_amd64.deb')), false)
    assert.equal(existsSync(join(dir, 'keep.txt')), true)
    assert.equal(existsSync(join(dir, 'dsh-deepin-shell_1.0.0_amd64.deb.dir')), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
