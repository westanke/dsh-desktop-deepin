import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import {
  classifyWindowOpen,
  isAllowedExternal,
  isAllowedNavigation,
  kernelOrigin,
  kernelWebSocketUrl,
  routeNavigation,
  SECURE_WEB_PREFERENCES,
} from './window-policy.js'

const ORIGIN = kernelOrigin('127.0.0.1', 41235)

describe('kernelOrigin', () => {
  it('builds a plain origin with no trailing slash', () => {
    assert.equal(ORIGIN, 'http://127.0.0.1:41235')
  })

  it('brackets an IPv6 host so the result is a parseable URL', () => {
    const origin = kernelOrigin('::1', 3080)
    assert.equal(origin, 'http://[::1]:3080')
    assert.equal(new URL(origin).origin, origin)
  })
})

describe('kernelWebSocketUrl', () => {
  it('builds the ws:// sibling of the http origin', () => {
    assert.equal(kernelWebSocketUrl('127.0.0.1', 41235), 'ws://127.0.0.1:41235')
  })

  it('brackets an IPv6 host', () => {
    assert.equal(kernelWebSocketUrl('::1', 3080), 'ws://[::1]:3080')
  })
})

describe('isAllowedNavigation', () => {
  it('allows the kernel origin and its paths', () => {
    assert.equal(isAllowedNavigation('http://127.0.0.1:41235/', ORIGIN), true)
    assert.equal(isAllowedNavigation('http://127.0.0.1:41235/session/1?x=2', ORIGIN), true)
  })

  it('allows the shell scheme on any path (routed by the protocol handler)', () => {
    assert.equal(isAllowedNavigation('dsh-app://app/', ORIGIN), true)
    assert.equal(isAllowedNavigation('dsh-app://shell/loading.html', ORIGIN), true)
  })

  it('rejects another port on this machine', () => {
    // The `startsWith('http://127.0.0.1:')` mistake would accept this.
    assert.equal(isAllowedNavigation('http://127.0.0.1:8080/', ORIGIN), false)
  })

  it('rejects a remote URL that merely mentions the loopback address', () => {
    // The `includes('127.0.0.1')` mistake would accept both of these.
    assert.equal(isAllowedNavigation('http://evil.example/?x=127.0.0.1', ORIGIN), false)
    assert.equal(isAllowedNavigation('http://127.0.0.1.evil.example/', ORIGIN), false)
  })

  it('rejects a different scheme on the same authority', () => {
    assert.equal(isAllowedNavigation('https://127.0.0.1:41235/', ORIGIN), false)
  })

  it('rejects credentials smuggled into the authority', () => {
    assert.equal(isAllowedNavigation('http://127.0.0.1:41235@evil.example/', ORIGIN), false)
  })

  it('rejects unparseable input rather than throwing', () => {
    assert.equal(isAllowedNavigation('not a url', ORIGIN), false)
    assert.equal(isAllowedNavigation('', ORIGIN), false)
  })
})

describe('isAllowedExternal', () => {
  it('allows http and https', () => {
    assert.equal(isAllowedExternal('https://example.com/docs'), true)
    assert.equal(isAllowedExternal('http://example.com/docs'), true)
  })

  it('refuses schemes that hand local execution to the OS', () => {
    assert.equal(isAllowedExternal('file:///C:/Windows/System32/cmd.exe'), false)
    assert.equal(isAllowedExternal('javascript:alert(1)'), false)
    assert.equal(isAllowedExternal('ms-msdt:/id'), false)
    assert.equal(isAllowedExternal('data:text/html,<script>alert(1)</script>'), false)
  })
})

describe('classifyWindowOpen', () => {
  it('keeps kernel URLs in the window, sends web URLs out, denies the rest', () => {
    assert.equal(classifyWindowOpen('http://127.0.0.1:41235/a', ORIGIN), 'same-window')
    assert.equal(classifyWindowOpen('https://example.com', ORIGIN), 'external')
    assert.equal(classifyWindowOpen('file:///etc/passwd', ORIGIN), 'deny')
  })
})

describe('SECURE_WEB_PREFERENCES', () => {
  it('keeps the renderer sandboxed and without Node', () => {
    assert.equal(SECURE_WEB_PREFERENCES.sandbox, true)
    assert.equal(SECURE_WEB_PREFERENCES.contextIsolation, true)
    assert.equal(SECURE_WEB_PREFERENCES.nodeIntegration, false)
    assert.equal(SECURE_WEB_PREFERENCES.webviewTag, false)
  })

  it('is frozen, so a later edit cannot quietly weaken it', () => {
    assert.throws(() => {
      'use strict'
      // @ts-expect-error - deliberately violating the type to prove the freeze holds
      SECURE_WEB_PREFERENCES.nodeIntegration = true
    })
    assert.equal(SECURE_WEB_PREFERENCES.nodeIntegration, false)
  })
})

describe('routeNavigation', () => {
  it('lets only the app itself replace the window', () => {
    assert.equal(routeNavigation('data:text/html,loading', ORIGIN), 'shell')
    assert.equal(routeNavigation('dsh-app://app/', ORIGIN), 'shell')
    assert.equal(routeNavigation('dsh-app://shell/loading.html', ORIGIN), 'shell')
  })

  it('treats a proxied facade path as another page, not as the app', () => {
    // The scheme layer follows redirects itself, so this URL can end up relaying a
    // foreign document under the app origin — Gitee's login page did exactly that.
    assert.equal(
      routeNavigation('dsh-app://app/dsh-workspace-api/manage/rendezvous/oauth/start', ORIGIN),
      'popup',
    )
    assert.equal(routeNavigation('dsh-app://app/session/1', ORIGIN), 'popup')
  })

  it('opens same-origin pages in a window of their own, never in place', () => {
    // The case that stranded users on the Gitee login page: a plugin's relative
    // `window.open` resolves onto the kernel origin.
    assert.equal(routeNavigation(`${ORIGIN}/dsh-workspace-api/manage/rendezvous/oauth/start`, ORIGIN), 'popup')
    assert.equal(routeNavigation(`${ORIGIN}/`, ORIGIN), 'popup')
  })

  it('hands foreign http(s) pages to the system browser', () => {
    assert.equal(routeNavigation('https://gitee.com/oauth/authorize', ORIGIN), 'external')
    assert.equal(routeNavigation('http://example.com/', ORIGIN), 'external')
  })

  it('refuses schemes that could expose local content', () => {
    assert.equal(routeNavigation('file:///etc/passwd', ORIGIN), 'ignore')
    assert.equal(routeNavigation('javascript:alert(1)', ORIGIN), 'ignore')
    // @ts-expect-error - the runtime hands us whatever the event carried
    assert.equal(routeNavigation(undefined, ORIGIN), 'ignore')
  })

  it('treats a same-origin URL as external before the kernel origin is known', () => {
    // Until the kernel reports its port there is no cookie yet, so a popup would
    // 401; the browser is the honest fallback for something that has a URL.
    assert.equal(routeNavigation(`${ORIGIN}/x`, ''), 'external')
  })
})
