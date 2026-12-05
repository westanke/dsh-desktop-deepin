import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadAppUpdate, launchDebInstaller } from './app-update-download.js'

const bytes = Buffer.from('deb payload')
const digest = createHash('sha256').update(bytes).digest('hex')

function update(overrides = {}) {
  return /** @type {any} */ ({
    provider: 'github',
    version: '0.2.24',
    title: '0.2.24',
    notes: '',
    pageUrl: 'https://github.com/westanke/dsh-desktop-deepin/releases/tag/v0.2.24',
    assetName: 'DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
    assetUrl: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.24/x.deb',
    size: bytes.length,
    sha256: digest,
    ...overrides,
  })
}

test('downloads, verifies, and renames a deb', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-update-'))
  try {
    const progress = /** @type {Array<{ percent: number, received: number, total: number }>} */ ([])
    const result = await downloadAppUpdate({
      update: update(),
      destinationDir: dir,
      fetchImpl: async () => new Response(bytes, { status: 200 }),
      onProgress: (percent, received, total) => progress.push({ percent, received, total }),
    })
    assert.equal(result.bytes, bytes.length)
    assert.equal(result.sha256, digest)
    assert.equal(await readFile(result.path, 'utf8'), 'deb payload')
    assert.ok(progress.length > 0)
    assert.equal(progress.at(-1)?.percent, 100)
    assert.deepEqual(await readdir(dir), ['DeepSeek-Harness-Desktop-0.2.24-amd64.deb'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rejects a bad digest and removes the partial file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-update-'))
  try {
    await assert.rejects(
      downloadAppUpdate({
        update: update({ sha256: 'b'.repeat(64) }),
        destinationDir: dir,
        fetchImpl: async () => new Response(bytes, { status: 200 }),
      }),
      /SHA-256/,
    )
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rejects a package name that escapes the destination', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-update-'))
  try {
    await assert.rejects(
      downloadAppUpdate({
        update: update({ assetName: '../evil.deb' }),
        destinationDir: dir,
        fetchImpl: async () => new Response(bytes, { status: 200 }),
      }),
      /refusing update package name/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('opens the system installer through the default handler', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-update-'))
  const path = join(dir, 'x.deb')
  try {
    // Create a file so the existence check has something real to see.
    await import('node:fs/promises').then(({ writeFile }) => writeFile(path, 'deb'))
    const result = await launchDebInstaller(path, {
      platform: 'linux',
      openPath: async () => '',
    })
    assert.equal(result.method, 'default')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('falls back to a known installer when the default handler fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-update-'))
  const path = join(dir, 'x.deb')
  try {
    await import('node:fs/promises').then(({ writeFile }) => writeFile(path, 'deb'))
    const commands = /** @type {string[]} */ ([])
    const result = await launchDebInstaller(path, {
      platform: 'linux',
      openPath: async () => 'no handler',
      spawn: (command) => {
        commands.push(command)
        const child = /** @type {any} */ (new EventEmitter())
        child.unref = () => undefined
        queueMicrotask(() => child.emit('spawn'))
        return child
      },
    })
    assert.equal(result.method, 'deepin-deb-installer')
    assert.deepEqual(commands, ['deepin-deb-installer'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reports a manual command when every installer fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-update-'))
  const path = join(dir, 'x.deb')
  try {
    await import('node:fs/promises').then(({ writeFile }) => writeFile(path, 'deb'))
    await assert.rejects(
      launchDebInstaller(path, {
        platform: 'linux',
        openPath: async () => 'no handler',
        spawn: () => { throw new Error('not found') },
      }),
      /sudo apt install/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
