import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CONFIG_PROBLEM,
  CONFIG_VERSION,
  buildConfig,
  readConfigFile,
  resetConfigCache,
  getConfig,
  isInstalledLaunch,
} from './config.js'

test('buildConfig: defaults win when nothing is provided', () => {
  const cfg = buildConfig()
  assert.equal(cfg.launcher.userDataDir, '~/.local/share/dsh-desktop/data-shell')
  assert.equal(cfg.kernel.homeSubdir, '~/.dsh')
  assert.equal(cfg.updates.owner, 'westanke')
  assert.equal(cfg.updates.provider, 'auto')
  assert.equal(cfg.updates.startupCheck, true)
  assert.equal(cfg.updates.giteeRepo, 'dsh-desktop-deepin')
  // A desktop shell sends websites to the user's browser unless told otherwise.
  assert.equal(cfg.browser.openLinksInSystemBrowser, true)
})

test('buildConfig: browser link routing can be opted out of', () => {
  const cfg = buildConfig({}, { browser: { openLinksInSystemBrowser: false } })
  assert.equal(cfg.browser.openLinksInSystemBrowser, false)
})

test('buildConfig: shipped overrides defaults', () => {
  const cfg = buildConfig({ kernel: { homeSubdir: '/data/shared/.dsh' } })
  assert.equal(cfg.kernel.homeSubdir, '/data/shared/.dsh')
  // untouched sections keep their defaults
  assert.equal(cfg.kernel.profile, 'web')
})

test('buildConfig: user overrides shipped (multi-user layering)', () => {
  const cfg = buildConfig(
    { kernel: { homeSubdir: '/data/shared/.dsh' }, launcher: { electron: '/opt/electron' } },
    { kernel: { homeSubdir: '/home/alice/.dsh' } },
  )
  // user file wins over the shipped global file
  assert.equal(cfg.kernel.homeSubdir, '/home/alice/.dsh')
  // keys only in shipped remain
  assert.equal(cfg.launcher.electron, '/opt/electron')
})

test('buildConfig: migrates the old electron-updater updates block', () => {
  const cfg = buildConfig({}, {
    updates: { enabled: false, provider: 'github', owner: 'westanke', repo: 'dsh-desktop-deepin' },
  })
  assert.equal(cfg.updates.enabled, true)
  assert.equal(cfg.updates.provider, 'auto')
  assert.equal(cfg.updates.giteeRepo, 'dsh-desktop-deepin')
  assert.equal(cfg.updates.startupCheck, true)
})

test('buildConfig: an explicit new-shape disable is preserved', () => {
  const cfg = buildConfig({}, {
    updates: { enabled: false, giteeRepo: 'dsh-desktop-deepin', startupCheck: false },
  })
  assert.equal(cfg.updates.enabled, false)
  assert.equal(cfg.updates.startupCheck, false)
})

test('buildConfig: user only, partial keys keep defaults', () => {
  const cfg = buildConfig({}, { tray: { showBalance: true } })
  assert.equal(cfg.tray.showBalance, true)
  assert.equal(cfg.tray.summonAccelerator, 'CommandOrControl+Shift+Space')
})

test('getConfig reads shipped + user files and caches', async () => {
  // buildConfig is the pure core; getConfig layers the real DEFAULTS under it.
  // We exercise buildConfig through getConfig indirectly by resetting cache and
  // ensuring the returned shape is stable across calls.
  resetConfigCache()
  const a = getConfig()
  const b = getConfig()
  assert.equal(a, b, 'getConfig must return the cached object')
  assert.equal(typeof a.launcher.userDataDir, 'string')
})

test('isInstalledLaunch: true when the launcher exported its marker', () => {
  const saved = process.env.ELECTRON_USER_DATA
  try {
    process.env.ELECTRON_USER_DATA = '/home/alice/.local/share/dsh-desktop/data-shell'
    assert.equal(isInstalledLaunch(), true)
  } finally {
    restoreEnv('ELECTRON_USER_DATA', saved)
  }
})

test('isInstalledLaunch: false for a source run (npm start -> electron .)', () => {
  const saved = process.env.ELECTRON_USER_DATA
  try {
    delete process.env.ELECTRON_USER_DATA
    assert.equal(isInstalledLaunch(), false)
  } finally {
    restoreEnv('ELECTRON_USER_DATA', saved)
  }
})

test('isInstalledLaunch: empty marker counts as not installed', () => {
  const saved = process.env.ELECTRON_USER_DATA
  try {
    process.env.ELECTRON_USER_DATA = ''
    assert.equal(isInstalledLaunch(), false)
  } finally {
    restoreEnv('ELECTRON_USER_DATA', saved)
  }
})

/**
 * Restores an environment variable to its previous value, deleting it again if
 * it was not set. Keeps these tests from leaking into whatever runs after them.
 *
 * @param {string} key
 * @param {string | undefined} value
 * @returns {void}
 */
function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

/**
 * Runs `body` with a scratch directory that is removed afterwards, so the
 * config reader is exercised against real files without touching the user's.
 *
 * @param {(dir: string) => void} body
 * @returns {void}
 */
function withScratchDir(body) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-config-'))
  try {
    body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('readConfigFile: a missing file is not a problem', () => {
  withScratchDir((dir) => {
    const read = readConfigFile(join(dir, 'config.json'))
    assert.deepEqual(read.document, {})
    // A first run has no file yet; that is normal, not a defect to report.
    assert.deepEqual(read.problems, [])
  })
})

test('readConfigFile: a valid file is returned whole, with no problems', () => {
  withScratchDir((dir) => {
    const path = join(dir, 'config.json')
    writeFileSync(path, JSON.stringify({ version: CONFIG_VERSION, kernel: { profile: 'desktop' } }))
    const read = readConfigFile(path)
    assert.deepEqual(read.problems, [])
    assert.equal(read.document.kernel.profile, 'desktop')
  })
})

test('readConfigFile: malformed JSON is reported as json and yields nothing', () => {
  withScratchDir((dir) => {
    const path = join(dir, 'config.json')
    writeFileSync(path, '{ "kernel": ')
    const read = readConfigFile(path)
    assert.deepEqual(read.document, {})
    assert.equal(read.problems.length, 1)
    const [problem] = read.problems
    assert.ok(problem)
    assert.equal(problem.kind, CONFIG_PROBLEM.json)
    assert.equal(problem.path, path)
  })
})

test('readConfigFile: valid JSON of the wrong shape is reported as structure', () => {
  withScratchDir((dir) => {
    const path = join(dir, 'config.json')
    // Valid JSON, but a settings document must be an object.
    for (const body of ['[]', '"kernel"', 'null', '42']) {
      writeFileSync(path, body)
      const read = readConfigFile(path)
      assert.deepEqual(read.document, {}, `document for ${body}`)
      assert.equal(read.problems.length, 1, `problems for ${body}`)
      const [problem] = read.problems
      assert.ok(problem)
      assert.equal(problem.kind, CONFIG_PROBLEM.structure, `kind for ${body}`)
    }
  })
})

test('readConfigFile: an unknown version is refused rather than guessed at', () => {
  withScratchDir((dir) => {
    const path = join(dir, 'config.json')
    writeFileSync(path, JSON.stringify({ version: '2', kernel: { profile: 'desktop' } }))
    const read = readConfigFile(path)
    assert.deepEqual(read.document, {})
    assert.equal(read.problems.length, 1)
    const [problem] = read.problems
    assert.ok(problem)
    assert.equal(problem.kind, CONFIG_PROBLEM.version)
  })
})

test('readConfigFile: one bad field is dropped, the rest of the file stands', () => {
  withScratchDir((dir) => {
    const path = join(dir, 'config.json')
    writeFileSync(
      path,
      JSON.stringify({
        kernel: { directoryPicker: 'native', exitPolicy: 'whenever', profile: 'desktop' },
        browser: { openLinksInSystemBrowser: false },
      }),
    )
    const read = readConfigFile(path)
    // A typo in one setting must not silently revert every other setting.
    assert.equal(read.document.kernel.directoryPicker, 'native')
    assert.equal(read.document.kernel.profile, 'desktop')
    assert.equal(read.document.browser.openLinksInSystemBrowser, false)
    assert.equal('exitPolicy' in read.document.kernel, false)
    assert.equal(read.problems.length, 1)
    const [problem] = read.problems
    assert.ok(problem)
    assert.equal(problem.kind, CONFIG_PROBLEM.field)
    assert.equal(problem.field, 'kernel.exitPolicy')
  })
})

test('readConfigFile: an unreadable file is reported as read', { skip: process.getuid?.() === 0 }, () => {
  withScratchDir((dir) => {
    const path = join(dir, 'config.json')
    writeFileSync(path, '{}')
    chmodSync(path, 0o000)
    const read = readConfigFile(path)
    assert.deepEqual(read.document, {})
    assert.equal(read.problems.length, 1)
    const [problem] = read.problems
    assert.ok(problem)
    assert.equal(problem.kind, CONFIG_PROBLEM.read)
  })
})

test('readConfigFile: reading never creates the file', () => {
  withScratchDir((dir) => {
    const path = join(dir, 'config.json')
    readConfigFile(path)
    // Reading is not initialisation: the official shell only writes on save.
    assert.equal(existsSync(path), false)
  })
})
