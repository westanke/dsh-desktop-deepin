import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import {
  DEFAULT_LATEST_URLS,
  compareSemver,
  fetchLatestKernelVersion,
  kernelUpdateNotice,
  parseSemver,
  readKernelVersion,
} from './kernel-version.js'

describe('parseSemver', () => {
  it('parses plain versions with an optional v prefix', () => {
    assert.deepEqual(parseSemver('1.2.3'), {
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
      build: [],
    })
    assert.deepEqual(parseSemver('v0.2.23'), {
      major: 0,
      minor: 2,
      patch: 23,
      prerelease: [],
      build: [],
    })
  })

  it('parses pre-release and build metadata', () => {
    const parsed = parseSemver('v1.0.0-beta.2+sha.abc123')
    assert.deepEqual(parsed, {
      major: 1,
      minor: 0,
      patch: 0,
      prerelease: ['beta', '2'],
      build: ['sha', 'abc123'],
    })
  })

  it('rejects input that is not semver', () => {
    for (const value of ['', 'latest', '1.2', '1.2.3.4', '1.2.x', 'v', '1.2.3-']) {
      assert.equal(parseSemver(value), null, `expected null for ${JSON.stringify(value)}`)
    }
    assert.equal(parseSemver(/** @type {any} */ (undefined)), null)
  })
})

describe('compareSemver', () => {
  it('orders numeric segments', () => {
    assert.equal(compareSemver('1.2.3', '1.2.4'), -1)
    assert.equal(compareSemver('1.3.0', '1.2.9'), 1)
    assert.equal(compareSemver('2.0.0', '1.99.99'), 1)
    assert.equal(compareSemver('v1.2.3', '1.2.3'), 0)
  })

  it('puts a pre-release below the release', () => {
    assert.equal(compareSemver('1.0.0-alpha', '1.0.0'), -1)
    assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1)
  })

  it('follows semver pre-release ordering', () => {
    assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.1'), -1)
    assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1)
    assert.equal(compareSemver('1.0.0-beta', '1.0.0-alpha'), 1)
    assert.equal(compareSemver('1.0.0-rc.2', '1.0.0-rc.10'), -1)
  })

  it('ignores build metadata', () => {
    assert.equal(compareSemver('1.2.3+one', '1.2.3+two'), 0)
  })

  it('returns null when either side is invalid', () => {
    assert.equal(compareSemver('1.0.0', 'nope'), null)
    assert.equal(compareSemver(/** @type {any} */ (undefined), '1.0.0'), null)
  })
})

describe('readKernelVersion', () => {
  /**
   * @param {Record<string, string>} files
   * @returns {(path: string) => string}
   */
  const virtualFs = (files) => (path) => {
    if (Object.hasOwn(files, path)) return files[path] ?? ''
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
  }

  it('walks up from the launcher to the kernel package.json', () => {
    const root = '/opt/dsh'
    const files = {
      [`${root}/package.json`]: JSON.stringify({ name: 'some-other-app', version: '9.9.9' }),
      [`${root}/node_modules/@deepseek-ai/dsh/package.json`]: JSON.stringify({
        name: '@deepseek-ai/dsh',
        version: '0.5.1',
      }),
    }
    const version = readKernelVersion(
      `${root}/node_modules/@deepseek-ai/dsh/lib/bin.js`,
      { readFile: virtualFs(files), realpath: (p) => p },
    )
    assert.equal(version, '0.5.1')
  })

  it('accepts the package directory itself', () => {
    const files = {
      '/srv/dsh/package.json': JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.2.3' }),
    }
    assert.equal(
      readKernelVersion('/srv/dsh', { readFile: virtualFs(files), realpath: (p) => p }),
      '1.2.3',
    )
  })

  it('returns null when no kernel package is reachable', () => {
    const files = {
      '/opt/dsh/package.json': JSON.stringify({ name: 'unrelated', version: '1.0.0' }),
    }
    assert.equal(
      readKernelVersion('/opt/dsh/bin.js', { readFile: virtualFs(files), realpath: (p) => p }),
      null,
    )
  })

  it('returns null for a broken package.json instead of walking past it', () => {
    const files = { '/opt/dsh/package.json': '{ not json' }
    assert.equal(
      readKernelVersion('/opt/dsh/bin.js', { readFile: virtualFs(files), realpath: (p) => p }),
      null,
    )
  })

  it('stops after eight levels', () => {
    const deep = '/a/b/c/d/e/f/g/h/i/j/k'
    /** @type {string[]} */
    const readPaths = []
    const readFile = (/** @type {string} */ path) => {
      readPaths.push(path)
      throw new Error('ENOENT')
    }
    assert.equal(readKernelVersion(`${deep}/bin.js`, { readFile, realpath: (p) => p }), null)
    // One probe for `binPath` itself (not a directory), then exactly eight parents.
    assert.equal(readPaths.filter((path) => !path.includes('bin.js/')).length, 8)
  })
})

describe('fetchLatestKernelVersion', () => {
  it('uses the official registry first by default', () => {
    assert.equal(DEFAULT_LATEST_URLS[0], 'https://registry.npmjs.org/@deepseek-ai%2Fdsh/latest')
    assert.equal(DEFAULT_LATEST_URLS[1], 'https://registry.npmmirror.com/@deepseek-ai/dsh/latest')
  })

  it('requests every mirror concurrently and returns a successful version', async () => {
    /** @type {string[]} */
    const calls = []
    /** @type {any} */
    const fetchImpl = async (/** @type {string} */ url) => {
      calls.push(url)
      return { ok: true, json: async () => ({ version: '0.9.0' }) }
    }
    const pending = fetchLatestKernelVersion({
      fetchImpl: /** @type {any} */ (fetchImpl),
      urls: ['https://one/latest', 'https://two/latest'],
    })
    // Both probes start before either request settles: this is the concurrency
    // contract, and the assertion would be `['https://one/latest']` if serial.
    assert.deepEqual(calls, ['https://one/latest', 'https://two/latest'])
    assert.equal(await pending, '0.9.0')
  })

  it('resolves with the fastest source instead of waiting for slow ones', async () => {
    /** @type {(value?: any) => void} */
    let releaseSlow = () => {}
    const slowResponse = new Promise((resolve) => {
      releaseSlow = resolve
    })
    /** @type {any} */
    const fetchImpl = (/** @type {string} */ url) => {
      if (url === 'https://slow/latest') return slowResponse
      return Promise.resolve({ ok: true, json: async () => ({ version: '2.1.0' }) })
    }
    const version = await fetchLatestKernelVersion({
      fetchImpl,
      urls: ['https://slow/latest', 'https://fast/latest'],
    })
    assert.equal(version, '2.1.0')
    // Let the losing probe finish so nothing is left dangling after the test.
    releaseSlow({ ok: true, json: async () => ({ version: '9.9.9' }) })
    await slowResponse
  })

  it('treats a malformed JSON body as a failed source', async () => {
    /** @type {any} */
    const fetchImpl = async (/** @type {string} */ url) => ({
      ok: true,
      json: async () => {
        if (url === 'https://broken/latest') throw new SyntaxError('Unexpected token <')
        return { version: '1.4.2' }
      },
    })
    assert.equal(
      await fetchLatestKernelVersion({
        fetchImpl,
        urls: ['https://broken/latest', 'https://good/latest'],
      }),
      '1.4.2',
    )
  })

  it('treats a synchronous fetch throw as a failed source and never rejects', async () => {
    /** @type {any} */
    const fetchImpl = (/** @type {string} */ url) => {
      if (url === 'https://sync-throw/latest') throw new Error('boom before await')
      return Promise.resolve({ ok: true, json: async () => ({ version: '3.0.0' }) })
    }
    assert.equal(
      await fetchLatestKernelVersion({
        fetchImpl,
        urls: ['https://sync-throw/latest', 'https://good/latest'],
      }),
      '3.0.0',
    )
    assert.equal(
      await fetchLatestKernelVersion({
        fetchImpl: /** @type {any} */ (() => {
          throw new Error('always')
        }),
        urls: ['https://one', 'https://two'],
      }),
      null,
    )
  })

  it('falls back to the default URL list when urls is empty', async () => {
    /** @type {string[]} */
    const calls = []
    /** @type {any} */
    const fetchImpl = async (/** @type {string} */ url) => {
      calls.push(url)
      return { ok: true, json: async () => ({ version: '0.8.0' }) }
    }
    assert.equal(await fetchLatestKernelVersion({ fetchImpl, urls: [] }), '0.8.0')
    assert.deepEqual(calls, [...DEFAULT_LATEST_URLS])
  })

  it('falls back to the next mirror after a failure', async () => {
    /** @type {string[]} */
    const calls = []
    /** @type {any} */
    const fetchImpl = async (/** @type {string} */ url) => {
      calls.push(url)
      if (url === 'https://one/latest') throw new Error('offline')
      return { ok: true, json: async () => ({ version: '1.0.1' }) }
    }
    assert.equal(
      await fetchLatestKernelVersion({ fetchImpl: /** @type {any} */ (fetchImpl), urls: ['https://one/latest', 'https://two/latest'] }),
      '1.0.1',
    )
    assert.deepEqual(calls, ['https://one/latest', 'https://two/latest'])
  })

  it('returns null instead of throwing when every attempt fails', async () => {
    const fetchImpl = async () => {
      throw new Error('network down')
    }
    assert.equal(
      await fetchLatestKernelVersion({ fetchImpl: /** @type {any} */ (fetchImpl), urls: ['https://one', 'https://two'] }),
      null,
    )
    assert.equal(await fetchLatestKernelVersion({ fetchImpl: /** @type {any} */ (null) }), null)
  })

  it('skips non-2xx and payloads without a version', async () => {
    /** @type {any[]} */
    const responses = [
      { ok: false, json: async () => ({ version: '0.0.1' }) },
      { ok: true, json: async () => ({ name: '@deepseek-ai/dsh' }) },
      { ok: true, json: async () => ({ version: '2.0.0' }) },
    ]
    const fetchImpl = async () => responses.shift()
    assert.equal(
      await fetchLatestKernelVersion({ fetchImpl: /** @type {any} */ (fetchImpl), urls: ['a', 'b', 'c'] }),
      '2.0.0',
    )
  })
})

describe('kernelUpdateNotice', () => {
  it('returns the notice when the installed kernel is older', () => {
    assert.deepEqual(kernelUpdateNotice('0.2.23', '0.3.0'), {
      title: '内核有新版本',
      body:
        '当前内核 0.2.23，最新发布版 0.3.0。' +
        '升级方式：重新安装最新 deb，或 npm i -g @deepseek-ai/dsh@latest 后重启。',
    })
  })

  it('returns null when up to date or ahead', () => {
    assert.equal(kernelUpdateNotice('0.3.0', '0.3.0'), null)
    assert.equal(kernelUpdateNotice('0.4.0', '0.3.9'), null)
  })

  it('treats a pre-release as older than the matching release', () => {
    assert.notEqual(kernelUpdateNotice('0.3.0-beta.1', '0.3.0'), null)
    assert.equal(kernelUpdateNotice('0.3.0', '0.3.0-beta.1'), null)
  })

  it('returns null for unreadable versions', () => {
    assert.equal(kernelUpdateNotice(null, '1.0.0'), null)
    assert.equal(kernelUpdateNotice('1.0.0', undefined), null)
    assert.equal(kernelUpdateNotice('nightly', '1.0.0'), null)
  })
})
