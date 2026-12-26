import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatPairingCode, normalizePairingRequests, pairingTrayLabel,
  buildPairingDecisionDialog, pairingResultText,
} from '../src/pairing-approval.js'

test('formatPairingCode 按 4+4 显示，容忍空白与小写', () => {
  assert.equal(formatPairingCode('8hl38v56'), '8HL3 8V56')
  assert.equal(formatPairingCode('8HL3 8V56'), '8HL3 8V56')
  assert.equal(formatPairingCode(''), '')
})

test('normalizePairingRequests 剔除坏行且保留公开字段', () => {
  const list = normalizePairingRequests({
    requests: [
      { id: 'p1', code: '8hl38v56', sourceIp: '192.168.100.10', expiresInMs: 290000, secret: 'SHOULD_NOT_APPEAR' },
      { id: 'p2', code: '1234' },
      { code: 'abcdefgh' },
    ],
  })
  assert.equal(list.length, 1)
  assert.deepEqual(list[0], {
    id: 'p1', code: '8hl38v56', display: '8HL3 8V56', sourceIp: '192.168.100.10', expiresInMs: 290000,
  })
  assert.equal('secret' in list[0], false)
})

test('托盘文案与决策对话框显示配对码', () => {
  assert.equal(pairingTrayLabel([]), '批准局域网配对')
  assert.equal(pairingTrayLabel([{ display: '8HL3 8V56' }]), '批准配对请求（8HL3 8V56）')
  assert.equal(pairingTrayLabel([{ display: 'AAAA BBBB' }, { display: 'CCCC DDDD' }]), '批准配对请求（2 个）')
  const dlg = buildPairingDecisionDialog({ display: '8HL3 8V56' })
  assert.equal(dlg.message, '配对码：8HL3 8V56')
  assert.deepEqual(dlg.buttons, ['允许', '拒绝', '取消'])
  assert.equal(dlg.cancelId, 2)
  assert.equal(pairingResultText('approved'), '已允许该设备连接本机 DSH。')
  assert.equal(pairingResultText('denied'), '已拒绝该配对请求。')
  assert.equal(pairingResultText('unavailable'), '该配对请求已过期或已被处理。')
})
