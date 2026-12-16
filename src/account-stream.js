/**
 * 内核账号流监听：登录时自动打开系统浏览器。
 *
 * 为什么需要：注入 dshDesktop 后，账号插件走 desktop 分支，内核**不**调用
 * window.open，而是把 authorizeUrl 放进 account/watch 流，由桌面壳主进程订阅后
 * shell.openExternal（官方壳做法）。第三方壳若不订阅，用户就卡在
 * “等待登录 / 没有自动打开新页面？复制登录链接……”对话框。
 *
 * 帧协议（内核 dsh-api-gateway/stream-protocol）：
 *   客户端 → {type:'open', streamId, endpoint:'account/watch', payload:{args:{}}}
 *   服务端 → {type:'item', streamId, value:{type:'snapshot', state:{attempt:{phase,authorizeUrl}}}}
 *
 * 本模块只做无状态的纯函数（帧解析 / 授权链接提取 / URL 复核），WS 连接与重连
 * 由 main.js 驱动，便于单测。
 * @module account-stream
 */

import { randomUUID } from 'node:crypto'

/** Remote mux 的 WebSocket 路径（内核常量）。 */
export const REMOTE_STREAM_MUX_PATH = '/api/remote.mux'

/** 账号流的 Remote endpoint 名。 */
export const ACCOUNT_WATCH_ENDPOINT = 'account/watch'

/** 平台授权链接允许的 origin（与 platform-login.js 一致）。 */
const PLATFORM_ORIGINS = new Set(['https://platform.deepseek.com', 'https://deepseek.com'])

/** 生成 open 帧。 */
export function openFrame(streamId = randomUUID(), endpoint = ACCOUNT_WATCH_ENDPOINT) {
  return JSON.stringify({ type: 'open', streamId, endpoint, payload: { args: {} } })
}

/**
 * 解析一条服务端文本帧，提取 waiting-browser 阶段的 authorizeUrl。
 * 非 item / 非 snapshot / 无授权链接 → 返回 null。
 * @param {string} text
 * @param {string} streamId - 只认本流的帧
 * @returns {{authorizeUrl: string|null, phase: string}|null}
 */
export function parseAccountFrame(text, streamId) {
  let frame
  try {
    frame = JSON.parse(text)
  } catch {
    return null
  }
  if (frame?.type !== 'item' || frame.streamId !== streamId) return null
  const value = frame.value
  if (value?.type !== 'snapshot' || typeof value.state !== 'object' || value.state === null) return null
  const attempt = value.state.attempt
  // attempt 为 null 是未登录时的正常 snapshot，仍算有效帧（证明流已订阅成功）。
  if (attempt === null || typeof attempt !== 'object') {
    return { authorizeUrl: null, phase: '', signedOut: true }
  }
  const phase = typeof attempt.phase === 'string' ? attempt.phase : ''
  const raw = typeof attempt.authorizeUrl === 'string' ? attempt.authorizeUrl : null
  return { authorizeUrl: raw, phase }
}

/**
 * 复核 authorizeUrl 是否是 DeepSeek 平台授权地址（防页面诱导打开任意 URL）。
 * @param {string|null} raw
 * @returns {boolean}
 */
export function isAuthorizeUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return false
  let url
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  return PLATFORM_ORIGINS.has(url.origin) && url.pathname.includes('/authorize')
}

/** 给授权链接补 theme。 */
export function withTheme(raw, dark = false) {
  if (!isAuthorizeUrl(raw)) return null
  const url = new URL(raw)
  url.searchParams.set('theme', dark ? 'dark' : 'light')
  return url.href
}
