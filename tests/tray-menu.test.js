import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTrayMenuTemplate } from '../src/tray-menu.js'

function mockAutostart(initial = false, { fail = false } = {}) {
  let enabled = initial
  let called = []
  return {
    get calls() { return called },
    status: () => ({ supported: true, enabled }),
    set: (want) => {
      called.push(want)
      if (fail) return { ok: false, enabled, error: '模拟写入失败' }
      enabled = want
      return { ok: true, enabled }
    },
  }
}

test('托盘菜单含「开机启动」勾选开关，点击可开启/关闭并在失败时回滚', () => {
  const impl = mockAutostart(false)
  const errors = []
  const actions = { toggleWindow() {}, checkUpdate() {}, checkKernelUpdate() {}, reload() {}, quit() {} }
  const tpl = buildTrayMenuTemplate({
    accelerator: 'CommandOrControl+Shift+Space',
    actions,
    autostartImpl: impl,
    onError: (m) => errors.push(m),
  })
  const item = tpl.find((i) => i.label === '开机启动')
  assert.equal(item.type, 'checkbox')
  assert.equal(item.checked, false)
  assert.equal(item.enabled, true)
  assert.equal(tpl.find((i) => i.label === '检查内核更新').click, actions.checkKernelUpdate)

  const fakeMenuItem = { checked: true }
  item.click(fakeMenuItem)
  assert.equal(fakeMenuItem.checked, true)
  assert.deepEqual(impl.calls, [true])
  assert.equal(errors.length, 0)

  const tpl2 = buildTrayMenuTemplate({ actions, autostartImpl: impl })
  const item2 = tpl2.find((i) => i.label === '开机启动')
  assert.equal(item2.checked, true)
  const fakeItem2 = { checked: false }
  item2.click(fakeItem2)
  assert.equal(fakeItem2.checked, false)
  assert.deepEqual(impl.calls, [true, false])
})

test('开机启动写入失败时回滚勾选状态并调用提示', () => {
  const impl = mockAutostart(false, { fail: true })
  const errors = []
  const tpl = buildTrayMenuTemplate({
    actions: {}, autostartImpl: impl, onError: (m) => errors.push(m),
  })
  const item = tpl.find((i) => i.label === '开机启动')
  const fakeMenuItem = { checked: true }
  item.click(fakeMenuItem)
  assert.equal(fakeMenuItem.checked, false)
  assert.match(errors[0], /无法开启开机启动：模拟写入失败/)
})

test('平台不支持时「开机启动」项禁用', () => {
  const tpl = buildTrayMenuTemplate({
    actions: {},
    autostartImpl: { status: () => ({ supported: false, enabled: false }), set: () => ({ ok: false }) },
  })
  const item = tpl.find((i) => i.label === '开机启动')
  assert.equal(item.enabled, false)
})

test('局域网入口启用时托盘出现「复制局域网地址」且点击调用注入动作', () => {
  let copied = 0
  let approved = 0
  const actions = { copyLanUrl: () => { copied++ }, approvePairing: () => { approved++ } }
  const off = buildTrayMenuTemplate({ actions })
  assert.equal(off.find((i) => i.label === '复制局域网地址'), undefined)
  const on = buildTrayMenuTemplate({ actions, lanUrl: 'http://192.168.100.10:43657' })
  const item = on.find((i) => i.label === '复制局域网地址')
  assert.ok(item)
  item.click()
  assert.equal(copied, 1)
  const approval = on.find((i) => i.label === '批准局域网配对')
  assert.ok(approval)
  approval.click()
  assert.equal(approved, 1)
  const pending = buildTrayMenuTemplate({ actions, lanUrl: 'http://192.168.100.10:43657', pendingPairings: [{ id: 'p1', code: '8hl38v56', display: '8HL3 8V56' }] })
  assert.ok(pending.find((i) => i.label === '批准配对请求（8HL3 8V56）'))
})
