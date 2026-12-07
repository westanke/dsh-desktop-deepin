import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import {
  POPUP_HEIGHT,
  POPUP_WIDTH,
  popupTitle,
  popupWindowOptions,
  toPopupTarget,
} from './popup-window.js'

const ORIGIN = 'http://127.0.0.1:3080'

describe('popupTitle', () => {
  it('uses the host of the page being opened as the provisional title', () => {
    assert.equal(popupTitle(`${ORIGIN}/dsh-workspace-api/manage/rendezvous/oauth/start`), '127.0.0.1')
    assert.equal(popupTitle('https://gitee.com/oauth/authorize?x=1'), 'gitee.com')
  })

  it('falls back to the product name for empty or unparseable input', () => {
    assert.equal(popupTitle(''), 'DeepSeek Harness')
    assert.equal(popupTitle(undefined), 'DeepSeek Harness')
    assert.equal(popupTitle('not a url'), 'DeepSeek Harness')
  })
})

describe('popupWindowOptions', () => {
  it('uses the same sandboxed preferences as the main window, minus the bridge', () => {
    const prefs = popupWindowOptions(`${ORIGIN}/x`).webPreferences
    assert.ok(prefs)
    assert.equal(prefs.sandbox, true)
    assert.equal(prefs.contextIsolation, true)
    assert.equal(prefs.nodeIntegration, false)
    assert.equal(prefs.webSecurity, true)
    // The sidebar browser's guests belong to the main window only.
    assert.equal(prefs.webviewTag, false)
    // No preload: nothing in a popup may call the shell's bridge.
    assert.equal(Object.hasOwn(prefs, 'preload'), false)
  })

  it('stays a normal framed window so the native close button is present', () => {
    const options = popupWindowOptions(`${ORIGIN}/x`)
    // `frame` is left at Electron's default (true); only an explicit false hides it.
    assert.equal(options.frame, undefined)
    assert.equal(options.show, false)
    assert.equal(options.width, POPUP_WIDTH)
    assert.equal(options.height, POPUP_HEIGHT)
  })

  it('only carries an icon when one is given', () => {
    assert.equal(Object.hasOwn(popupWindowOptions(`${ORIGIN}/x`), 'icon'), false)
    assert.equal(popupWindowOptions(`${ORIGIN}/x`, '/opt/icon.png').icon, '/opt/icon.png')
  })
})

describe('toPopupTarget', () => {
  it('passes http and https through unchanged', () => {
    assert.equal(toPopupTarget('https://gitee.com/oauth/authorize?x=1', ORIGIN), 'https://gitee.com/oauth/authorize?x=1')
  })

  it('translates the kernel facade to the kernel origin', () => {
    // A relative window.open from the app document resolves onto the facade; the
    // popup must load the plain origin so redirects and assets keep their own base.
    assert.equal(
      toPopupTarget('dsh-app://app/dsh-workspace-api/manage/rendezvous/oauth/start?x=1', ORIGIN),
      `${ORIGIN}/dsh-workspace-api/manage/rendezvous/oauth/start?x=1`,
    )
  })

  it('refuses a facade URL before the kernel origin is known', () => {
    assert.equal(toPopupTarget('dsh-app://app/some/page', null), null)
    assert.equal(toPopupTarget('dsh-app://app/some/page', ''), null)
  })

  it('refuses schemes that could expose local content', () => {
    assert.equal(toPopupTarget('file:///etc/passwd', ORIGIN), null)
    assert.equal(toPopupTarget('javascript:alert(1)', ORIGIN), null)
    assert.equal(toPopupTarget('dsh-app://shell/loading.html', ORIGIN), null)
    assert.equal(toPopupTarget(undefined, ORIGIN), null)
    assert.equal(toPopupTarget('not a url', ORIGIN), null)
  })
})
