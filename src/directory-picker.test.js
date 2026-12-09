/**
 * Tests for the directory-picker fallback decision.
 *
 * No Electron, no real filesystem: the existence check is injected.
 *
 * @module directory-picker.test
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { describe, it } from 'node:test'
import { dirname, join } from 'node:path'
import {
  DIRECTORY_FLOW_SLOT,
  LINUX_PICKER_HELPERS,
  detectNativeDirectoryPicker,
  kernelAutoOwnsDirectoryFlow,
  shouldUseBrowsePicker,
  splitPathEntries,
} from './directory-picker.js'

/** @param {string[]} present @returns {(path: string) => boolean} */
const existsOnly = (present) => (path) => present.includes(path)

describe('splitPathEntries', () => {
  it('drops empty entries produced by a leading or trailing colon', () => {
    assert.deepEqual(splitPathEntries('/usr/bin:/bin'), ['/usr/bin', '/bin'])
    assert.deepEqual(splitPathEntries(':/usr/bin:'), ['/usr/bin'])
  })

  it('returns nothing for an empty PATH', () => {
    assert.deepEqual(splitPathEntries(''), [])
    assert.deepEqual(splitPathEntries(undefined), [])
  })
})

describe('detectNativeDirectoryPicker', () => {
  it('finds zenity on PATH', () => {
    const ok = detectNativeDirectoryPicker({
      platform: 'linux',
      pathEntries: ['/usr/bin'],
      exists: existsOnly([join('/usr/bin', 'zenity')]),
    })
    assert.equal(ok, true)
  })

  it('accepts kdialog when zenity is absent', () => {
    const ok = detectNativeDirectoryPicker({
      platform: 'linux',
      pathEntries: ['/usr/bin'],
      exists: existsOnly([join('/usr/bin', 'kdialog')]),
    })
    assert.equal(ok, true)
  })

  it('reports unusable when Linux has neither helper', () => {
    const ok = detectNativeDirectoryPicker({
      platform: 'linux',
      pathEntries: ['/usr/bin', '/bin'],
      exists: existsOnly([]),
    })
    assert.equal(ok, false)
  })

  it('never consults the helpers on Windows or macOS', () => {
    for (const platform of ['win32', 'darwin']) {
      const ok = detectNativeDirectoryPicker({
        platform,
        pathEntries: [],
        exists: existsOnly([]),
      })
      assert.equal(ok, true, `${platform} should not need an external helper`)
    }
  })

  it('looks for both helpers the shell documents', () => {
    assert.deepEqual([...LINUX_PICKER_HELPERS], ['zenity', 'kdialog'])
  })
})

describe('shouldUseBrowsePicker', () => {
  it('keeps the native dialog when Linux has zenity', () => {
    const browse = shouldUseBrowsePicker({
      platform: 'linux',
      pathValue: '/usr/bin:/bin',
      exists: existsOnly([join('/usr/bin', 'zenity')]),
    })
    assert.equal(browse, false)
  })

  it('falls back to browse mode when Linux has neither helper', () => {
    const browse = shouldUseBrowsePicker({
      platform: 'linux',
      pathValue: '/usr/bin:/bin',
      exists: existsOnly([]),
    })
    assert.equal(browse, true)
  })

  it('keeps the native dialog off Linux regardless of the helpers', () => {
    for (const platform of ['win32', 'darwin']) {
      const browse = shouldUseBrowsePicker({
        platform,
        pathValue: '',
        exists: existsOnly([]),
      })
      assert.equal(browse, false, `${platform} should keep the native dialog`)
    }
  })

  it('honours an explicit browse override', () => {
    const browse = shouldUseBrowsePicker({
      platform: 'linux',
      pathValue: '/usr/bin',
      mode: 'browse',
      exists: existsOnly([join('/usr/bin', 'zenity')]),
    })
    assert.equal(browse, true)
  })

  it('honours an explicit native override even without a helper', () => {
    const browse = shouldUseBrowsePicker({
      platform: 'linux',
      pathValue: '/usr/bin',
      mode: 'native',
      exists: existsOnly([]),
    })
    assert.equal(browse, false)
  })
})

/**
 * Builds a fake kernel tree with the given client-half layout.
 *
 * @param {object} [options]
 * @param {'nested' | 'hoisted'} [options.layout]
 * @param {string | null} [options.clientSource] - `null` omits the auto package
 * @param {boolean} [options.symlinkBin]
 * @returns {{root: string, bin: string}}
 */
function makeKernelTree({ layout = 'nested', clientSource = DIRECTORY_FLOW_SLOT, symlinkBin = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-picker-'))
  const dshPackage = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  const bin = join(dshPackage, 'lib', 'bin.js')
  mkdirSync(dirname(bin), { recursive: true })
  writeFileSync(bin, '// kernel entry\n')

  if (clientSource !== null) {
    const clientDir =
      layout === 'nested'
        ? join(dshPackage, 'node_modules', '@deepseek-ai', 'dsh-host-directory-picker-auto', 'lib')
        : join(root, 'node_modules', '@deepseek-ai', 'dsh-host-directory-picker-auto', 'lib')
    mkdirSync(clientDir, { recursive: true })
    writeFileSync(join(clientDir, 'client.js'), clientSource)
  }

  if (!symlinkBin) return { root, bin }
  const link = join(root, 'dsh')
  symlinkSync(bin, link)
  return { root, bin: link }
}

describe('kernelAutoOwnsDirectoryFlow', () => {
  it('detects the 0.2.3+ client half in the nested global layout', (t) => {
    const { root, bin } = makeKernelTree({ layout: 'nested' })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    assert.equal(kernelAutoOwnsDirectoryFlow(bin), true)
  })

  it('detects the 0.2.3+ client half in the bundled hoisted layout', (t) => {
    const { root, bin } = makeKernelTree({ layout: 'hoisted' })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    assert.equal(kernelAutoOwnsDirectoryFlow(bin), true)
  })

  it('resolves a symlinked `dsh` entry before looking for the package', (t) => {
    const { root, bin } = makeKernelTree({ layout: 'nested', symlinkBin: true })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    assert.equal(kernelAutoOwnsDirectoryFlow(bin), true)
  })

  it('answers false for the pre-0.2.3 client half (slots occupied elsewhere)', (t) => {
    const { root, bin } = makeKernelTree({ clientSource: '// registers a component factory only\n' })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    assert.equal(kernelAutoOwnsDirectoryFlow(bin), false)
  })

  it('answers false when the auto package is absent, rather than throwing', (t) => {
    const { root, bin } = makeKernelTree({ clientSource: null })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    assert.equal(kernelAutoOwnsDirectoryFlow(bin), false)
  })

  it('answers false for a kernel path that does not exist', () => {
    assert.equal(kernelAutoOwnsDirectoryFlow('/nonexistent/kernel/lib/bin.js'), false)
  })
})
