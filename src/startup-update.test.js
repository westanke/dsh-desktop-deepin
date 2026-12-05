import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStartupUpdateGate } from './startup-update.js'

function candidate() {
  return /** @type {any} */ ({
    provider: 'github',
    version: '0.2.24',
    title: '0.2.24',
    notes: 'notes',
    pageUrl: 'https://example.test',
    assetName: 'x.deb',
    assetUrl: 'https://example.test/x.deb',
    size: 1,
    sha256: null,
  })
}

test('does nothing when the check finds no update', async () => {
  const present = /** @type {string[]} */ ([])
  const gate = createStartupUpdateGate({
    check: async () => ({ candidate: null }),
    download: async () => '',
    install: async () => undefined,
    present: {
      offer: async () => { present.push('offer') },
      progress: () => undefined,
      installing: () => undefined,
      failed: async () => undefined,
      close: () => undefined,
    },
  })
  assert.deepEqual(await gate.run(), { status: 'none' })
  assert.deepEqual(present, [])
})

test('a slow check does not block startup', async () => {
  const gate = createStartupUpdateGate({
    check: () => new Promise(() => undefined),
    download: async () => '',
    install: async () => undefined,
    present: {
      offer: async () => undefined,
      progress: () => undefined,
      installing: () => undefined,
      failed: async () => undefined,
      close: () => undefined,
    },
    checkTimeoutMs: 10,
  })
  assert.deepEqual(await gate.run(), { status: 'none' })
})

test('offers the update and continues when the user skips', async () => {
  /** @type {(value?: any) => void} */
  let offeredResolve = () => {}
  const offered = new Promise((resolve) => { offeredResolve = resolve })
  const events = /** @type {string[]} */ ([])
  const gate = createStartupUpdateGate({
    check: async () => ({ candidate: candidate() }),
    download: async () => { events.push('download'); return '/tmp/x.deb' },
    install: async () => { events.push('install') },
    present: {
      offer: async () => { events.push('offer'); offeredResolve() },
      progress: () => undefined,
      installing: () => undefined,
      failed: async () => undefined,
      close: () => { events.push('close') },
    },
  })
  const running = gate.run()
  await offered
  await new Promise((resolve) => setImmediate(resolve))
  gate.decide('skip')
  assert.deepEqual(await running, { status: 'skipped' })
  assert.deepEqual(events, ['offer', 'close'])
})

test('downloads and launches the installer when the user accepts', async () => {
  /** @type {(value?: any) => void} */
  let offeredResolve = () => {}
  const offered = new Promise((resolve) => { offeredResolve = resolve })
  let installed = ''
  const gate = createStartupUpdateGate({
    check: async () => ({ candidate: candidate() }),
    download: async (_update, onProgress) => { onProgress(50, 5, 10); return '/tmp/x.deb' },
    install: async (path) => { installed = path },
    present: {
      offer: async () => { offeredResolve() },
      progress: () => undefined,
      installing: () => undefined,
      failed: async () => undefined,
      close: () => undefined,
    },
  })
  const running = gate.run()
  await offered
  await new Promise((resolve) => setImmediate(resolve))
  gate.decide('accept')
  assert.deepEqual(await running, { status: 'installing' })
  assert.equal(installed, '/tmp/x.deb')
})

test('a failed download re-offers only the safe exit', async () => {
  /** @type {(value?: any) => void} */
  let offeredResolve = () => {}
  const offered = new Promise((resolve) => { offeredResolve = resolve })
  /** @type {(value?: any) => void} */
  let failedResolve = () => {}
  const failed = new Promise((resolve) => { failedResolve = resolve })
  const events = /** @type {string[]} */ ([])
  const gate = createStartupUpdateGate({
    check: async () => ({ candidate: candidate() }),
    download: async () => { throw new Error('disk full') },
    install: async () => undefined,
    present: {
      offer: async () => { offeredResolve() },
      progress: () => undefined,
      installing: () => undefined,
      failed: async (message) => { events.push(message); failedResolve() },
      close: () => { events.push('close') },
    },
  })
  const running = gate.run()
  await offered
  await new Promise((resolve) => setImmediate(resolve))
  gate.decide('accept')
  await failed
  await new Promise((resolve) => setImmediate(resolve))
  gate.decide('skip')
  assert.deepEqual(await running, { status: 'failed', error: 'disk full' })
  assert.deepEqual(events, ['disk full', 'close'])
})
