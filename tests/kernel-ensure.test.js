import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ensureKernel } from '../src/kernel-ensure.js'

const okCheck = { ok: true, reason: 'ok', path: '/some/dsh', version: '0.3.0' }
const missingCheck = { ok: false, reason: 'not-found', path: null }

test('ensureKernel：内核已就绪时不跑 bootstrap', () => {
  let ran = 0
  const r = ensureKernel({
    config: { launcher: {} },
    detect: () => okCheck,
    runBash: () => { ran++; return { status: 0 } },
    reloadConfig: () => { throw new Error('不应重载配置') },
  })
  assert.equal(r.bootstrapped, false)
  assert.equal(r.bootstrapStatus, null)
  assert.equal(r.check.ok, true)
  assert.equal(ran, 0)
})

test('ensureKernel：内核缺失时跑 bootstrap，重载配置后重新探测成功', () => {
  const calls = []
  const newConfig = { launcher: { systemDsh: '/runtime/npm-global/bin/dsh' } }
  let detectCount = 0
  const r = ensureKernel({
    config: { launcher: { systemDsh: '/gone/dsh' } },
    detect: () => (detectCount++ === 0 ? missingCheck : okCheck),
    runBash: (script, args) => { calls.push([script, args]); return { status: 0 } },
    reloadConfig: () => newConfig,
  })
  assert.deepEqual(calls, [['bootstrap.sh', ['install']]])
  assert.equal(r.bootstrapped, true)
  assert.equal(r.bootstrapStatus, 0)
  assert.equal(r.check.ok, true)
  assert.equal(r.config, newConfig, '应返回重载后的配置，供 spawn 使用')
})

test('ensureKernel：bootstrap 失败时记录失败并仍重探（交给上层决定是否退出）', () => {
  const failures = []
  const r = ensureKernel({
    config: { launcher: {} },
    detect: () => missingCheck,
    runBash: () => ({ status: 1 }),
    reloadConfig: () => ({ launcher: {} }),
    fail: (m) => failures.push(m),
  })
  assert.equal(r.bootstrapStatus, 1)
  assert.equal(r.check.ok, false)
  assert.equal(failures.length, 1)
  assert.match(failures[0], /bootstrap\.sh install/)
})

test('ensureKernel：重载配置抛错时不崩，继续用旧配置探测', () => {
  const failures = []
  const r = ensureKernel({
    config: { launcher: {} },
    detect: () => missingCheck,
    runBash: () => ({ status: 0 }),
    reloadConfig: () => { throw new Error('权限问题') },
    fail: (m) => failures.push(m),
  })
  assert.equal(r.bootstrapped, true)
  assert.equal(r.check.ok, false)
  assert.equal(failures.length, 1)
  assert.match(failures[0], /重新读配置失败/)
})
