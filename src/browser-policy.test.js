/**
 * Boundary tests for the Sidebar browser guest policy.
 *
 * Each case is phrased as an attack or an ordinary browsing situation, so the
 * suite documents why the rule exists rather than only what it returns.
 *
 * @module browser-policy
 */

import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import {
  isAllowedGuestNavigation,
  isApplicationHost,
  leaseFromSource,
  shouldCancelGuestRequest,
} from './browser-policy.js'

const HOST = 'http://127.0.0.1:3000'

describe('leaseFromSource', () => {
  it('reads the lease from the bootstrap document fragment', () => {
    assert.equal(leaseFromSource('about:blank#5f0c2a1e'), '5f0c2a1e')
    assert.equal(leaseFromSource('about:blank#lease with spaces'), 'lease with spaces')
  })

  it('returns no lease for anything that is not the bootstrap document', () => {
    assert.equal(leaseFromSource('about:blank'), '')
    assert.equal(leaseFromSource('about:blank#'), '')
    assert.equal(leaseFromSource('https://example.com/#abc'), '')
    assert.equal(leaseFromSource('about:srcdoc#abc'), '')
    assert.equal(leaseFromSource('  about:blank#abc'), '')
  })

  it('returns no lease for non-string input', () => {
    for (const value of [undefined, null, 0, 42, true, {}, ['about:blank#abc']]) {
      assert.equal(leaseFromSource(value), '', String(value))
    }
  })
})

describe('isApplicationHost', () => {
  it('matches the exact Host origin and its loopback aliases', () => {
    assert.equal(isApplicationHost('http://127.0.0.1:3000/', HOST), true)
    assert.equal(isApplicationHost('http://localhost:3000/', HOST), true)
    assert.equal(isApplicationHost('http://[::1]:3000/', HOST), true)
    assert.equal(isApplicationHost('ws://127.0.0.1:3000/socket', HOST), true)
  })

  it('requires the same port', () => {
    assert.equal(isApplicationHost('http://127.0.0.1:3001/', HOST), false)
    assert.equal(isApplicationHost('http://localhost:8080/', HOST), false)
  })

  it('rejects lookalike hosts', () => {
    assert.equal(isApplicationHost('http://localhost.evil.example:3000/', HOST), false)
    assert.equal(isApplicationHost('http://127.0.0.1.evil.example:3000/', HOST), false)
    assert.equal(isApplicationHost('http://[::ffff:127.0.0.1]:3000/', HOST), false)
    assert.equal(isApplicationHost('https://example.com/', HOST), false)
  })

  it('accepts URL objects and string Host URLs alike', () => {
    assert.equal(isApplicationHost(new URL('http://localhost:3000/x'), new URL(HOST)), true)
  })

  it('is false when the Host URL is unknown or invalid', () => {
    assert.equal(isApplicationHost('http://127.0.0.1:3000/', undefined), false)
    assert.equal(isApplicationHost('http://127.0.0.1:3000/', null), false)
    assert.equal(isApplicationHost('http://127.0.0.1:3000/', ''), false)
    assert.equal(isApplicationHost('http://127.0.0.1:3000/', 'not a url'), false)
  })

  it('is false for invalid candidates', () => {
    assert.equal(isApplicationHost('not a url', HOST), false)
    assert.equal(isApplicationHost('', HOST), false)
    assert.equal(isApplicationHost('http://', HOST), false)
    assert.equal(isApplicationHost(undefined, HOST), false)
  })
})

describe('isAllowedGuestNavigation', () => {
  it('allows ordinary web navigation', () => {
    assert.equal(isAllowedGuestNavigation('https://example.com/docs', HOST), true)
    assert.equal(isAllowedGuestNavigation('http://example.com/', HOST), true)
    assert.equal(isAllowedGuestNavigation('https://example.com:8443/path?q=1#x', HOST), true)
  })

  it('blocks the application Host, including loopback aliases', () => {
    assert.equal(isAllowedGuestNavigation('http://127.0.0.1:3000/', HOST), false)
    assert.equal(isAllowedGuestNavigation('http://localhost:3000/', HOST), false)
    assert.equal(isAllowedGuestNavigation('http://[::1]:3000/', HOST), false)
  })

  it('blocks URLs carrying credentials', () => {
    assert.equal(isAllowedGuestNavigation('https://user:pass@example.com/', HOST), false)
    assert.equal(isAllowedGuestNavigation('https://user@example.com/', HOST), false)
  })

  it('blocks non-http(s) and non-web schemes', () => {
    for (const value of [
      'ftp://example.com/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'blob:https://example.com/abc',
      'about:blank',
      'chrome://settings',
    ]) {
      assert.equal(isAllowedGuestNavigation(value, HOST), false, value)
    }
  })

  it('is false for invalid or missing input', () => {
    for (const value of ['', 'not a url', 'http://', undefined, null]) {
      assert.equal(isAllowedGuestNavigation(value, HOST), false, String(value))
    }
  })
})

describe('shouldCancelGuestRequest', () => {
  it('allows public network requests, including websockets', () => {
    assert.equal(shouldCancelGuestRequest('https://example.com/app.js', HOST), false)
    assert.equal(shouldCancelGuestRequest('http://example.com/', HOST), false)
    assert.equal(shouldCancelGuestRequest('ws://example.com/socket', HOST), false)
    assert.equal(shouldCancelGuestRequest('wss://example.com/socket', HOST), false)
  })

  it('cancels requests to the application Host', () => {
    assert.equal(shouldCancelGuestRequest('http://127.0.0.1:3000/api', HOST), true)
    assert.equal(shouldCancelGuestRequest('ws://localhost:3000/socket', HOST), true)
    assert.equal(shouldCancelGuestRequest('https://[::1]:3000/', HOST), true)
  })

  it('cancels network URLs carrying credentials', () => {
    assert.equal(shouldCancelGuestRequest('https://user:pass@example.com/', HOST), true)
    assert.equal(shouldCancelGuestRequest('wss://user@example.com/socket', HOST), true)
  })

  it('allows local document protocols', () => {
    assert.equal(shouldCancelGuestRequest('about:blank', HOST), false)
    assert.equal(shouldCancelGuestRequest('data:text/plain,hello', HOST), false)
    assert.equal(shouldCancelGuestRequest('blob:https://example.com/abc', HOST), false)
  })

  it('cancels every other scheme', () => {
    for (const value of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'chrome://settings',
      'devtools://devtools/bundled/inspector.html',
      'vbscript:msgbox(1)',
    ]) {
      assert.equal(shouldCancelGuestRequest(value, HOST), true, value)
    }
  })

  it('cancels unparseable or missing URLs instead of allowing them', () => {
    for (const value of ['', 'not a url', 'http://', undefined, null, 123]) {
      assert.equal(shouldCancelGuestRequest(value, HOST), true, String(value))
    }
  })
})
