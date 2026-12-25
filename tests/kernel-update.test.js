import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseKernelVersion, compareKernelVersion, isKernelUpdateAvailable,
  latestUrl, latestVersionFrom, fetchLatestKernelVersion,
  kernelUpdateMessage, kernelUpToDateMessage, kernelCheckFailedMessage, kernelUpdatedMessage,
  kernelVerifyFailedMessage, kernelUpdateFailedMessage,
  runKernelUpdateScript,
  KERNEL_REGISTRY, KERNEL_PACKAGE,
} from '../src/kernel-update.js'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('版本常量指向国内源与 dsh 内核包', () => {
  assert.equal(KERNEL_PACKAGE, '@deepseek-ai/dsh')
  assert.match(KERNEL_REGISTRY, /npmmirror/)
  assert.equal(latestUrl(), `https://registry.npmmirror.com/${KERNEL_PACKAGE}/latest`)
  assert.equal(latestUrl('https://reg.example/'), 'https://reg.example/@deepseek-ai/dsh/latest')
})

test('parseKernelVersion：主版本 + 预发布后缀', () => {
  assert.deepEqual(parseKernelVersion('0.3.0-rc.3'), { nums: [0, 3, 0], pre: { kind: 'rc', num: 3 } })
  assert.deepEqual(parseKernelVersion('v1.2'), { nums: [1, 2, 0], pre: null })
  assert.deepEqual(parseKernelVersion('0.3.0-beta.1+build.5'), { nums: [0, 3, 0], pre: { kind: 'beta', num: 1 } })
})

test('compareKernelVersion：rc 数字递增算更新', () => {
  assert.equal(compareKernelVersion('0.3.0-rc.3', '0.3.0-rc.2'), 1, 'rc.3 > rc.2')
  assert.equal(compareKernelVersion('0.3.0-rc.2', '0.3.0-rc.3'), -1)
  assert.equal(compareKernelVersion('0.3.0-rc.2', '0.3.0-rc.2'), 0)
})

test('compareKernelVersion：预发布 < 正式版，类型有序', () => {
  assert.equal(compareKernelVersion('0.3.0', '0.3.0-rc.3'), 1, '正式版 > rc')
  assert.equal(compareKernelVersion('0.3.0-rc.1', '0.3.0'), -1)
  assert.equal(compareKernelVersion('0.3.0-rc.1', '0.3.0-beta.9'), 1, 'rc > beta')
  assert.equal(compareKernelVersion('0.3.0-alpha.2', '0.3.0-beta.1'), -1)
})

test('compareKernelVersion：主版本优先级高于后缀', () => {
  assert.equal(compareKernelVersion('0.4.0-rc.1', '0.3.9'), 1)
  assert.equal(compareKernelVersion('1.0.0-beta.1', '0.9.9'), 1)
  assert.equal(compareKernelVersion('0.2.9', '0.3.0-rc.1'), -1)
})

test('isKernelUpdateAvailable：仅严格更新时为真', () => {
  assert.equal(isKernelUpdateAvailable('0.3.0-rc.3', '0.3.0-rc.2'), true)
  assert.equal(isKernelUpdateAvailable('0.3.0-rc.2', '0.3.0-rc.2'), false)
  assert.equal(isKernelUpdateAvailable('0.3.0-rc.1', '0.3.0-rc.2'), false)
  assert.equal(isKernelUpdateAvailable(null, '0.3.0'), false)
  assert.equal(isKernelUpdateAvailable('0.3.0', ''), false)
})

test('latestVersionFrom：提取并校验 version 字段', () => {
  assert.equal(latestVersionFrom({ version: '0.3.0-rc.3' }), '0.3.0-rc.3')
  assert.equal(latestVersionFrom({ version: '  0.3.0 ' }), '0.3.0')
  assert.equal(latestVersionFrom({ dist: {} }), null)
  assert.equal(latestVersionFrom(null), null)
})

test('fetchLatestKernelVersion：成功/HTTP 失败/网络异常都返回结构', async () => {
  const ok = await fetchLatestKernelVersion({ fetchImpl: async () => ({ ok: true, json: async () => ({ version: '0.3.0-rc.3' }) }) })
  assert.deepEqual(ok, { version: '0.3.0-rc.3' })
  const httpErr = await fetchLatestKernelVersion({ fetchImpl: async () => ({ ok: false, status: 503 }) })
  assert.equal(httpErr.version, null)
  assert.match(httpErr.error, /503/)
  const netErr = await fetchLatestKernelVersion({ fetchImpl: async () => { throw new Error('boom') } })
  assert.equal(netErr.version, null)
  assert.match(netErr.error, /boom/)
})

test('文案：提示含版本、风险说明；最新/失败/成功文案可读', () => {
  const msg = kernelUpdateMessage({ current: '0.3.0-rc.2', latest: '0.3.0-rc.3' })
  assert.match(msg, /0\.3\.0-rc\.2/)
  assert.match(msg, /0\.3\.0-rc\.3/)
  assert.match(msg, /重启/)
  assert.match(kernelUpToDateMessage('0.3.0'), /0\.3\.0/)
  assert.match(kernelCheckFailedMessage('超时'), /超时/)
  assert.match(kernelUpdatedMessage('0.3.0'), /0\.3\.0/)
})

test('失败文案：版本校验不通过与脚本失败都带日志路径', () => {
  const verify = kernelVerifyFailedMessage({ current: '0.3.0-rc.2', latest: '0.3.0-rc.4', logPath: '/home/u/.dsh-desktop/kernel-update.log' })
  assert.match(verify, /0\.3\.0-rc\.2/)
  assert.match(verify, /0\.3\.0-rc\.4/)
  assert.match(verify, /kernel-update\.log/)
  const failed = kernelUpdateFailedMessage({ error: '退出码 1', logPath: '/home/u/.dsh-desktop/kernel-update.log' })
  assert.match(failed, /退出码 1/)
  assert.match(failed, /kernel-update\.log/)
})

test('runKernelUpdateScript：成功/失败/超时，输出追加到专用日志', async () => {
  const scratch = join(fileURLToPath(new URL('..', import.meta.url)), '.scratch')
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, 'kupdate-'))
  const logPath = join(dir, 'kernel-update.log')
  const cwd = dir
  try {
    const okSh = join(dir, 'ok.sh')
    writeFileSync(okSh, '#!/bin/sh\necho "install output"\nexit 0\n')
    const ok = await runKernelUpdateScript({ cmd: 'bash', args: [okSh], cwd, logPath })
    assert.deepEqual(ok, { ok: true })
    assert.match(readFileSync(logPath, 'utf8'), /install output/)

    const failSh = join(dir, 'fail.sh')
    writeFileSync(failSh, '#!/bin/sh\necho "npm error" >&2\nexit 7\n')
    const fail = await runKernelUpdateScript({ cmd: 'bash', args: [failSh], cwd, logPath })
    assert.equal(fail.ok, false)
    assert.match(fail.error, /退出码 7/)
    assert.match(readFileSync(logPath, 'utf8'), /npm error/)

    const slowSh = join(dir, 'slow.sh')
    writeFileSync(slowSh, '#!/bin/sh\nsleep 30\n')
    const timeout = await runKernelUpdateScript({ cmd: 'bash', args: [slowSh], cwd, logPath, timeoutMs: 400 })
    assert.equal(timeout.ok, false)
    assert.match(timeout.error, /超时/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
