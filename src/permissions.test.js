import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { denyUnexpectedPermissions, isPermissionAllowed } from './permissions.js'

const ORIGIN = 'http://127.0.0.1:41235'
const MAIN = { isMainFrame: true }

describe('isPermissionAllowed', () => {
  it('allows an allowlisted permission from an allowed origin in the main frame', () => {
    assert.equal(isPermissionAllowed('notifications', ORIGIN, MAIN, [ORIGIN]), true)
    assert.equal(isPermissionAllowed('clipboard-read', ORIGIN, MAIN, [ORIGIN]), true)
    assert.equal(
      isPermissionAllowed('clipboard-sanitized-write', ORIGIN, MAIN, [ORIGIN]),
      true,
    )
  })

  it('denies every other origin', () => {
    assert.equal(
      isPermissionAllowed('notifications', 'http://evil.example', MAIN, [ORIGIN]),
      false,
    )
    assert.equal(
      isPermissionAllowed('notifications', 'https://127.0.0.1:41235', MAIN, [ORIGIN]),
      false,
    )
  })

  it('denies everything when no origins are configured', () => {
    assert.equal(isPermissionAllowed('notifications', ORIGIN, MAIN, []), false)
    assert.equal(isPermissionAllowed('notifications', ORIGIN, MAIN, undefined), false)
  })

  it('denies sub-frame requests even from an allowed origin', () => {
    assert.equal(
      isPermissionAllowed('notifications', ORIGIN, { isMainFrame: false }, [ORIGIN]),
      false,
    )
  })

  it('denies a camera request but allows audio', () => {
    assert.equal(
      isPermissionAllowed('media', ORIGIN, { isMainFrame: true, mediaTypes: ['video'] }, [ORIGIN]),
      false,
    )
    assert.equal(
      isPermissionAllowed(
        'media',
        ORIGIN,
        { isMainFrame: true, mediaTypes: ['audio', 'video'] },
        [ORIGIN],
      ),
      false,
    )
    assert.equal(
      isPermissionAllowed('media', ORIGIN, { isMainFrame: true, mediaTypes: ['audio'] }, [ORIGIN]),
      true,
    )
  })

  it('treats missing or empty mediaTypes as audio-only', () => {
    assert.equal(isPermissionAllowed('media', ORIGIN, MAIN, [ORIGIN]), true)
    assert.equal(
      isPermissionAllowed('media', ORIGIN, { isMainFrame: true, mediaTypes: [] }, [ORIGIN]),
      true,
    )
  })

  it('denies permissions outside the kernel allowlist', () => {
    for (const permission of ['geolocation', 'midi', 'openExternal', 'unknown']) {
      assert.equal(isPermissionAllowed(permission, ORIGIN, MAIN, [ORIGIN]), false, permission)
    }
  })

  it('parses the custom dsh-app scheme as an origin', () => {
    assert.equal(
      isPermissionAllowed('notifications', 'dsh-app://app', MAIN, ['dsh-app://app']),
      true,
    )
    assert.equal(
      isPermissionAllowed('notifications', 'dsh-app://app', MAIN, ['dsh-app://other']),
      false,
    )
  })

  it('rejects unparseable or missing requesting URLs', () => {
    for (const url of ['', 'not a url', undefined, null]) {
      assert.equal(isPermissionAllowed('notifications', url, MAIN, ['not a url']), false)
    }
  })

  it('accepts allowedOrigins as a function', () => {
    let calls = 0
    const allowedOrigins = () => {
      calls += 1
      return [ORIGIN]
    }
    assert.equal(isPermissionAllowed('notifications', ORIGIN, MAIN, allowedOrigins), true)
    assert.equal(calls, 1)
  })
})

describe('denyUnexpectedPermissions', () => {
  function fakeSession() {
    /** @type {Record<string, any>} */
    const handlers = {}
    return {
      handlers,
      /** @param {(...args: any[]) => any} fn */
      setPermissionCheckHandler(fn) {
        handlers.check = fn
      },
      /** @param {(...args: any[]) => any} fn */
      setPermissionRequestHandler(fn) {
        handlers.request = fn
      },
    }
  }

  it('wires both handlers and uses the check handler origin', () => {
    const session = fakeSession()
    denyUnexpectedPermissions(/** @type {any} */ (session), { allowedOrigins: [ORIGIN] })

    assert.equal(typeof session.handlers.check, 'function')
    assert.equal(typeof session.handlers.request, 'function')

    assert.equal(
      session.handlers.check(null, 'notifications', ORIGIN, { isMainFrame: true }),
      true,
    )
    assert.equal(
      session.handlers.check(null, 'notifications', 'http://evil.example', { isMainFrame: true }),
      false,
    )
  })

  it('uses the request handler webContents URL', () => {
    const session = fakeSession()
    denyUnexpectedPermissions(/** @type {any} */ (session), { allowedOrigins: [ORIGIN] })

    /** @type {boolean[]} */
    const results = []
    /** @param {boolean} allowed */
    const callback = (allowed) => results.push(allowed)

    session.handlers.request(
      { getURL: () => `${ORIGIN}/index.html` },
      'notifications',
      callback,
      { isMainFrame: true },
    )
    session.handlers.request(
      { getURL: () => 'http://evil.example/index.html' },
      'notifications',
      callback,
      { isMainFrame: true },
    )

    assert.deepEqual(results, [true, false])
  })

  it('evaluates a function origin list per call', () => {
    const session = fakeSession()
    /** @type {string[]} */
    let current = []
    denyUnexpectedPermissions(/** @type {any} */ (session), { allowedOrigins: () => current })

    assert.equal(
      session.handlers.check(null, 'notifications', ORIGIN, { isMainFrame: true }),
      false,
    )
    current = [ORIGIN]
    assert.equal(
      session.handlers.check(null, 'notifications', ORIGIN, { isMainFrame: true }),
      true,
    )
  })

  it('denies by default without options', () => {
    const session = fakeSession()
    denyUnexpectedPermissions(/** @type {any} */ (session))
    assert.equal(
      session.handlers.check(null, 'notifications', ORIGIN, { isMainFrame: true }),
      false,
    )
  })
})
