import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { detectKernel, kernelSearchDirs } from '../src/runtime-detect.js'

/** 造一个可执行的假 dsh 路径（--version 能回版本号）。 */
function fakeDsh(dir, version = '0.3.0-rc.2') {
  const bin = join(dir, 'dsh')
  writeFileSync(bin, `#!/bin/sh\n[ "$1" = "--version" ] && echo "${version}"\n`)
  chmodSync(bin, 0o755)
  return bin
}

test('detectKernel：未配置且 PATH 有可用 dsh 时找到它', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kd-path-'))
  const bin = fakeDsh(dir)
  const result = detectKernel({ find: (name) => (name === 'dsh' ? bin : null) })
  assert.equal(result.ok, true)
  assert.equal(result.path, bin)
  assert.equal(result.configuredMissing, false)
})

test('detectKernel：配置的 systemDsh 存在时直接用它', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kd-cfg-'))
  const bin = fakeDsh(dir, '9.9.9')
  const result = detectKernel({
    systemDsh: bin,
    find: () => { throw new Error('配置存在时不应再搜 PATH') },
  })
  assert.equal(result.ok, true)
  assert.equal(result.path, bin)
  assert.equal(result.version, '9.9.9')
  assert.equal(result.configuredMissing, false)
})

test('detectKernel：配置的 systemDsh 不存在时降级到自动探测（核心修复）', () => {
  const cfgDir = mkdtempSync(join(tmpdir(), 'kd-gone-'))
  const realDir = mkdtempSync(join(tmpdir(), 'kd-real-'))
  const bin = fakeDsh(realDir)
  const missing = join(cfgDir, 'npm-global', 'bin', 'dsh') // 不存在
  const result = detectKernel({
    systemDsh: missing,
    find: (name) => (name === 'dsh' ? bin : null),
  })
  assert.equal(result.ok, true, '配置路径失效不应卡死启动')
  assert.equal(result.path, bin)
  assert.equal(result.configuredMissing, true, '应告知调用方配置路径失效')
})

test('detectKernel：配置路径失效且自动探测也没有时仍报 not-found', () => {
  const cfgDir = mkdtempSync(join(tmpdir(), 'kd-both-'))
  const missing = join(cfgDir, 'nope', 'dsh')
  const result = detectKernel({
    systemDsh: missing,
    find: () => null,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-found')
  assert.equal(result.configuredMissing, true)
})

test('detectKernel：自动探测到的内核 --version 跑不通时报 not-runnable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kd-bad-'))
  const bin = join(dir, 'dsh')
  writeFileSync(bin, 'not an executable script') // read() 会返回 null
  const result = detectKernel({
    find: () => bin,
    read: () => null,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-runnable')
})

test('detectKernel：not-runnable 时透出 versionError 供启动日志诊断真实原因', () => {
  const result = detectKernel({
    find: () => '/some/dsh.cmd',
    read: (bin, args, path, onError) => { onError?.(new Error('spawn EINVAL')); return null },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-runnable')
  // 注入的 read 没有收集 diag（diag 只在默认 reader 里写），这里确认字段存在即可。
  assert.ok('versionError' in result)
})

test('kernelSearchDirs：包含常见位置且去重、忽略不存在的目录项', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kd-dirs-'))
  mkdirSync(join(dir, '.local', 'bin'), { recursive: true })
  const dirs = kernelSearchDirs(dir, join(dir, '.local', 'bin'))
  assert.ok(dirs.includes(join(dir, '.local', 'bin')))
  assert.ok(dirs.includes('/usr/bin'))
  assert.ok(dirs.includes(join(dir, '.dsh-desktop', 'runtime', 'npm-global', 'bin')))
  // nodeBinDir 与 .local/bin 是同一个，去重后只留一个
  assert.equal(dirs.filter((d) => d === join(dir, '.local', 'bin')).length, 1)
})

test('detectKernel：默认 find 在干净 PATH 下也能从常见目录找到内核', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kd-clean-'))
  const localBin = join(dir, '.local', 'bin')
  mkdirSync(localBin, { recursive: true })
  const bin = fakeDsh(localBin, '1.2.3')
  const saved = process.env.PATH
  try {
    process.env.PATH = '' // 模拟桌面启动器的干净 PATH
    const result = detectKernel({ home: dir, nodeBinDir: localBin })
    assert.equal(result.ok, true)
    assert.equal(result.path, bin, '应从 nodeBinDir 找到内核')
    assert.equal(result.version, '1.2.3')
  } finally {
    process.env.PATH = saved
  }
})
