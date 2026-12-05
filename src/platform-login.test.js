/**
 * Tests for the platform sign-in URL decisions.
 *
 * These run without Electron: the module is a pair of pure functions over
 * strings, which is the point — the URL that reaches `shell.openExternal` is
 * decided by a function a test can call, not by whichever branch happens to
 * execute inside the IPC handler.
 *
 * @module platform-login.test
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isPlatformLoginUrl, platformLoginUrl } from './platform-login.js'

const AUTHORIZE = 'https://platform.deepseek.com/dsh/authorize?authorize_id=abc123'

describe('isPlatformLoginUrl', () => {
  it('accepts the platform authorize URL', () => {
    assert.equal(isPlatformLoginUrl(AUTHORIZE), true)
  })

  it('accepts a regional subdomain under the same domain', () => {
    assert.equal(isPlatformLoginUrl('https://login.deepseek.com/oauth/authorize?x=1'), true)
  })

  it('rejects plain HTTP', () => {
    // The page the user types their password into must be authenticated.
    assert.equal(isPlatformLoginUrl('http://platform.deepseek.com/dsh/authorize'), false)
  })

  it('rejects a lookalike domain', () => {
    assert.equal(isPlatformLoginUrl('https://deepseek.com.evil.example/dsh/authorize'), false)
    assert.equal(isPlatformLoginUrl('https://evil-deepseek.com/dsh/authorize'), false)
  })

  it('rejects embedded credentials', () => {
    // `https://platform.deepseek.com@evil.example/…` parses with hostname
    // evil.example; this one keeps the real host but still hides a userinfo
    // section that no authorize URL needs.
    assert.equal(isPlatformLoginUrl('https://user:pass@platform.deepseek.com/dsh/authorize'), false)
  })

  it('rejects a DeepSeek page that is not an authorize page', () => {
    assert.equal(isPlatformLoginUrl('https://platform.deepseek.com/pricing'), false)
    assert.equal(isPlatformLoginUrl('https://www.deepseek.com/'), false)
  })

  it('rejects non-strings and unparseable input', () => {
    assert.equal(isPlatformLoginUrl(undefined), false)
    assert.equal(isPlatformLoginUrl(null), false)
    assert.equal(isPlatformLoginUrl(42), false)
    assert.equal(isPlatformLoginUrl('not a url'), false)
    assert.equal(isPlatformLoginUrl(''), false)
  })
})

describe('platformLoginUrl', () => {
  it('adds the light theme for a light desktop', () => {
    const url = new URL(platformLoginUrl(AUTHORIZE, false))
    assert.equal(url.searchParams.get('theme'), 'light')
    assert.equal(url.searchParams.get('authorize_id'), 'abc123')
  })

  it('adds the dark theme for a dark desktop', () => {
    const url = new URL(platformLoginUrl(AUTHORIZE, true))
    assert.equal(url.searchParams.get('theme'), 'dark')
  })

  it('overrides a theme the kernel already put in the URL', () => {
    const url = new URL(platformLoginUrl(`${AUTHORIZE}&theme=dark`, false))
    assert.equal(url.searchParams.get('theme'), 'light')
  })
})
