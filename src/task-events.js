/**
 * 任务完成通知的数据源：内核 Gateway 的 `$events` 流 + 一元 `session/wait`。
 *
 * 为什么不用 DOM 猜测：DOM 里“生成中/思考”标记在流式 token 之间会短暂消失，
 * 误判成完成 → 疯狂误弹。内核自己发出的 `api-session/status(sessionId, running)`
 * 才是准确信号：`running:true` 表示一轮开始，`true→false` 跳变表示一轮结束。
 *
 * `$events` 是 Gateway 的内部逻辑流，owner cookie 可直接订阅（无需 profile patch）。
 * 帧协议（dsh-api-gateway/stream-protocol.ts）：
 *   客户端 → {type:'open', streamId, endpoint:'$events', payload:{args:{}}}
 *   服务端 → {type:'item', streamId, value:{type:'ready',clientId,host}}
 *           / {type:'item', streamId, value:{type:'emit',event,args}}
 *
 * 本模块只做无状态的纯函数（帧解析 / 状态机 / RPC body / 摘要提取），便于单测。
 * @module task-events
 */

import { randomUUID } from 'node:crypto'

/** Remote mux 路径（与 account-stream.js 同常量，重复声明以避免跨模块耦合）。 */
export const REMOTE_STREAM_MUX_PATH = '/api/remote.mux'

/** `$events` 流的 endpoint 名。 */
export const EVENTS_ENDPOINT = '$events'

/** 代表任务完成的内核事件名。 */
export const SESSION_STATUS_EVENT = 'api-session/status'

/** 生成 `$events` open 帧。 */
export function openEventsFrame(streamId = randomUUID()) {
  return JSON.stringify({ type: 'open', streamId, endpoint: EVENTS_ENDPOINT, payload: { args: {} } })
}

/**
 * 解析一条 `$events` 服务端帧。
 * @returns {{kind:'ready', clientId, host}|{kind:'emit', event, args}|{kind:'error', text}|null}
 *          null 表示与本流无关或格式不符。
 */
export function parseEventFrame(text, streamId) {
  let frame
  try { frame = JSON.parse(text) } catch { return null }
  if (frame?.streamId !== streamId) return null
  if (frame.type === 'error') return { kind: 'error', text: JSON.stringify(frame.error ?? frame) }
  if (frame.type !== 'item') return null
  const value = frame.value
  if (!value || typeof value !== 'object') return null
  if (value.type === 'ready') {
    return { kind: 'ready', clientId: value.clientId, host: value.host ?? null }
  }
  if (value.type === 'emit' && typeof value.event === 'string') {
    return { kind: 'emit', event: value.event, args: Array.isArray(value.args) ? value.args : [] }
  }
  // waterfall / cancel 均忽略——它们不含任务完成信号。
  return null
}

/**
 * 跟踪每个会话的 running 状态，判定“本轮完成”。
 * running:true 表示开始；true→false 跳变表示一轮完成（同一 sessionId 去重）。
 * @param {Map<string, boolean>} states - 会话 running 状态表（原地更新）
 * @param {string} event - 事件名
 * @param {unknown[]} args - 事件参数
 * @returns {{sessionId: string, completed: boolean}|null}
 */
export function trackCompletion(states, event, args) {
  if (event !== SESSION_STATUS_EVENT) return null
  const sessionId = args?.[0]
  const running = args?.[1] === true
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null
  const previous = states.get(sessionId) === true
  states.set(sessionId, running)
  return { sessionId, completed: previous && !running }
}

/**
 * 构造一元 Remote 调用的 HTTP body。
 * @param {string} method - 形如 'session/wait'
 * @param {object} args - 命名参数
 * @param {string} rpcId
 */
export function buildRpcBody(method, args, rpcId = randomUUID()) {
  return { rpcId, body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }) }
}

/**
 * 解析一元 Remote 响应：{type:'server-response',rpcId,result:{ok,value|error}}。
 */
export function parseRpcResponse(text, rpcId) {
  let msg
  try { msg = JSON.parse(text) } catch { return { ok: false, error: '响应不是 JSON' } }
  if (msg?.type !== 'server-response') return { ok: false, error: '响应类型不符' }
  if (msg.rpcId !== rpcId) return { ok: false, error: 'rpcId 不匹配' }
  if (msg.result?.ok === true) return { ok: true, value: msg.result.value }
  return { ok: false, error: msg.result?.error?.message ?? '调用失败' }
}

/**
 * 从 session/wait 结果里提取通知用的摘要：最后助手文本 + 本轮调用的工具名。
 * @param {object} waitValue - SessionWaitValue
 * @param {number} maxChars - 文本摘要上限
 * @returns {{text: string, tools: string[]}}
 */
export function extractSummary(waitValue, maxChars = 180) {
  const records = Array.isArray(waitValue?.output?.records) ? waitValue.output.records : []
  const texts = []
  const tools = []
  for (const record of records) {
    const ev = record?.event
    if (ev?.type !== 'assistant/message') continue
    const content = ev?.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text.trim())
      } else if (block.type === 'tool-call' && typeof block.name === 'string' && !tools.includes(block.name)) {
        tools.push(block.name)
      }
    }
  }
  // records 是 newest-first，正文按出现顺序拼接即可（都是同一轮助手输出）。
  const joined = texts.join('\n')
  const text = joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined
  return { text, tools: tools.slice(0, 6) }
}

/**
 * 从 session/projections 结果里取会话标题。
 */
export function extractTitle(projectionsValue) {
  const title = projectionsValue?.values?.title
  return typeof title === 'string' && title.trim() ? title.trim() : null
}

/**
 * 组织通知正文：标题用「会话标题 ・ 任务完成」，正文含回复摘要与工具列表。
 */
export function composeNotification({ title, summary, sessionId }) {
  const heading = title ? `${title} ・ 任务完成` : '任务已完成'
  const parts = []
  if (summary?.text) parts.push(summary.text)
  if (Array.isArray(summary?.tools) && summary.tools.length > 0) {
    parts.push(`调用工具：${summary.tools.join('、')}`)
  }
  if (parts.length === 0) parts.push('点击查看会话详情')
  return { title: heading, body: parts.join('\n\n') }
}
