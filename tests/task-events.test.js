/** task-events.js 纯函数单测。零依赖 node:test。 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  openEventsFrame,
  parseEventFrame,
  trackCompletion,
  buildRpcBody,
  parseRpcResponse,
  extractSummary,
  SESSION_STATUS_EVENT,
} from '../src/task-events.js'

const SID = 'stream-1'

test('openEventsFrame 生成正确的 $events open 帧', () => {
  const f = JSON.parse(openEventsFrame(SID))
  assert.equal(f.type, 'open')
  assert.equal(f.streamId, SID)
  assert.equal(f.endpoint, '$events')
  assert.deepEqual(f.payload, { args: {} })
})

test('parseEventFrame 解析 ready 帧', () => {
  const text = JSON.stringify({ type: 'item', streamId: 's1', value: { type: 'ready', clientId: 'c1', host: { home: '/home/x' } } })
  const p = parseEventFrame(text, 's1')
  assert.equal(p.kind, 'ready')
  assert.equal(p.clientId, 'c1')
  assert.deepEqual(p.host, { home: '/home/x' })
})

test('parseEventFrame 解析 api-session/status emit 帧', () => {
  const text = JSON.stringify({ type: 'item', streamId: 's1', value: { type: 'emit', event: SESSION_STATUS_EVENT, args: ['sess-1', false] } })
  const p = parseEventFrame(text, 's1')
  assert.equal(p.kind, 'emit')
  assert.equal(p.event, SESSION_STATUS_EVENT)
  assert.deepEqual(p.args, ['sess-1', false])
})

test('parseEventFrame 忽略 waterfall / cancel / 其它流 / 坏 JSON', () => {
  assert.equal(parseEventFrame('not json', 's1'), null)
  assert.equal(parseEventFrame(JSON.stringify({ type: 'item', streamId: 'other', value: { type: 'emit', event: 'x' } }), 's1'), null)
  assert.equal(parseEventFrame(JSON.stringify({ type: 'item', streamId: 's1', value: { type: 'waterfall' } }), 's1'), null)
  assert.equal(parseEventFrame(JSON.stringify({ type: 'item', streamId: 's1', value: { type: 'cancel' } }), 's1'), null)
})

test('trackCompletion：true→false 才判完成，且只报一次', () => {
  const states = new Map()
  // 第一条 false：没有前置 true，不算完成。
  assert.deepEqual(trackCompletion(states, SESSION_STATUS_EVENT, ['s1', false]), { sessionId: 's1', completed: false })
  // true→开始
  assert.deepEqual(trackCompletion(states, SESSION_STATUS_EVENT, ['s1', true]), { sessionId: 's1', completed: false })
  // false→完成。
  const done = trackCompletion(states, SESSION_STATUS_EVENT, ['session-abc', true])
  assert.deepEqual(done, { sessionId: 'session-abc', completed: false })
  const complete = trackCompletion(states, SESSION_STATUS_EVENT, ['session-abc', false])
  assert.deepEqual(complete, { sessionId: 'session-abc', completed: true })
  // 再收到一次 false 不重复报完成
  const dup = trackCompletion(states, SESSION_STATUS_EVENT, ['session-abc', false])
  assert.deepEqual(dup, { sessionId: 'session-abc', completed: false })
})

test('trackCompletion：非本会话事件 / 非状态事件被忽略', () => {
  const states = new Map()
  assert.equal(trackCompletion(states, 'api-session/added', ['x', true]), null)
  assert.equal(trackCompletion(states, SESSION_STATUS_EVENT, [null, true]), null)
  assert.equal(trackCompletion(states, SESSION_STATUS_EVENT, ['', true]), null)
})

test('buildRpcBody / parseRpcResponse 往返', () => {
  const { rpcId, body } = buildRpcBody('session/wait', { sessionId: 's1', maxMessages: 5 }, 'rpc-1')
  assert.equal(rpcId, 'rpc-1')
  const msg = JSON.parse(body)
  assert.equal(msg.type, 'client-request')
  assert.equal(msg.method, 'session/wait')
  assert.deepEqual(msg.payload.args, { sessionId: 's1', maxMessages: 5 })
  const ok = parseRpcResponse(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { reason: 'idle' } } }), rpcId)
  assert.deepEqual(ok, { ok: true, value: { reason: 'idle' } })
  const bad = parseRpcResponse(JSON.stringify({ type: 'server-response', rpcId: 'other', result: { ok: true, value: 1 } }), rpcId)
  assert.equal(bad.ok, false)
})

test('extractSummary：从 assistant/message 取文本与工具名', () => {
  const value = {
    output: {
      records: [
        { type: 'event', event: { type: 'assistant/message', seq: 9, time: 1, data: { message: { content: [
          { type: 'tool-call', id: 'c1', name: 'read_file', arguments: '{}' },
          { type: 'text', text: ' 已读取文件，完成分析。 ' },
        ] } } } },
        { type: 'event', event: { type: 'assistant/message', seq: 8, time: 0, data: { message: { content: [
          { type: 'tool-call', id: 'c2', name: 'run_command', arguments: '{}' },
          { type: 'text', text: '正在处理…' },
        ] } } } },
        { type: 'event', event: { type: 'tool/result', seq: 7, time: 0, data: {} } },
      ],
      truncated: false,
    },
  }
  const s = extractSummary(value, 180)
  assert.equal(s.text, '已读取文件，完成分析。\n正在处理…')
  assert.deepEqual(s.tools, ['read_file', 'run_command'])
})

test('extractSummary：空 / 畸形输入不抛', () => {
  assert.deepEqual(extractSummary(null), { text: '', tools: [] })
  assert.deepEqual(extractSummary({ output: {} }), { text: '', tools: [] })
  assert.deepEqual(extractSummary({ output: { records: [null, {}, { event: {} }] } }), { text: '', tools: [] })
})
