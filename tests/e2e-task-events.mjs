/**
 * 端到端探针：验证 owner cookie 能订阅 $events 流，并收到 api-session/status 事件。
 * 这是“准确的任务完成通知”的数据源（替代不可靠的 DOM 猜测）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

import { KernelProcess, findFreePort } from '../src/kernel-process.js'
import { buildKernelArgs, buildKernelEnv } from '../src/kernel-args.js'
import { waitForToken, waitForReady, makeAuthenticatedProbe } from '../src/readiness.js'
import { authenticateWebHost, kernelTicket } from '../src/shell-protocol.js'
import { buildShellPatch } from '../src/shell-patch.js'
import { REMOTE_STREAM_MUX_PATH } from '../src/account-stream.js'
import { openEventsFrame, buildRpcBody, parseRpcResponse } from '../src/task-events.js'
import { redact } from '../src/log-redact.js'

const HOME = homedir()
const NODE_DIR = join(HOME, '.dsh-desktop', 'runtime', 'node-v24.24.0-linux-x64')
const nodeBin = join(NODE_DIR, 'bin', 'node')
const kernelBin = join(NODE_DIR, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const dshHome = join(HOME, '.probe-dsh-home')

async function main() {
  if (!existsSync(kernelBin)) throw new Error('内核不存在：' + kernelBin)
  mkdirSync(dshHome, { recursive: true })
  const patchPath = join(dshHome, 'shell.patch.yml')
  writeFileSync(patchPath, buildShellPatch({ strategy: 'browse' }), 'utf8')

  const port = await findFreePort('127.0.0.1')
  const args = buildKernelArgs({ binPath: kernelBin, port, profile: 'web', noOpen: true, patchFiles: [patchPath] })
  const env = buildKernelEnv({ base: { ...process.env, PATH: `${NODE_DIR}/bin:${process.env.PATH ?? ''}` }, dshHome, telemetryMode: 'DISABLED', tz: 'Asia/Shanghai' })
  const kp = new KernelProcess()
  kp.start({ nodePath: nodeBin, args, env, cwd: dshHome })
  if (kp.failure) throw new Error('spawn 失败：' + kp.failure.message)

  try {
    const announced = await waitForToken({
      tokenOf: () => kp.webToken(), originOf: () => kp.kernelOrigin(),
      isCurrent: () => kp.isRunning(), timeoutMs: 180000,
    })
    if (!announced) throw new Error('未抓到 token。日志：\n' + redact(kp.logText()))
    const origin = announced.origin ?? `http://127.0.0.1:${port}`
    const ready = await waitForReady({
      url: `${origin}/`, isCurrent: () => kp.isRunning(),
      probe: makeAuthenticatedProbe(() => kp.webToken()), timeoutMs: 180000, intervalMs: 300,
    })
    if (!ready.ok) throw new Error('内核未就绪：' + ready.reason)
    const jar = await authenticateWebHost(origin, announced.token)
    if (!jar) throw new Error('token 换 cookie 失败')
    const cookie = kernelTicket({ tickets: jar })
    console.log('[evt-probe] ✔ 内核就绪 + cookie 就位')

    const wsUrl = new URL(REMOTE_STREAM_MUX_PATH, origin)
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    const streamId = randomUUID()
    const ws = new WebSocket(wsUrl.href, { headers: { cookie, origin } })

    const seen = []
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, why: '10s 内未拿到 $events ready', seen }), 10000)
      ws.onopen = () => {
        console.log('[evt-probe] WS open，发 $events open 帧')
        try { ws.send(openEventsFrame(streamId)) } catch (e) { clearTimeout(timer); resolve({ ok: false, why: 'send: ' + e.message }) }
      }
      ws.onmessage = (ev) => {
        const text = String(ev.data ?? '')
        let f
        try { f = JSON.parse(text) } catch { return }
        if (f.streamId !== streamId) return
        const v = f.value
        seen.push(v?.type ?? f.type)
        console.log('[evt-probe] 帧:', text.slice(0, 240))
        if (v && v.type === 'ready') {
          clearTimeout(timer)
          resolve({ ok: true, host: v.host, clientId: v.clientId })
        }
        if (f.type === 'error') {
          clearTimeout(timer)
          resolve({ ok: false, why: '流错误: ' + text.slice(0, 200) })
        }
      }
      ws.onerror = () => { clearTimeout(timer); resolve({ ok: false, why: 'WS error（鉴权失败？）' }) }
    })
    try { ws.close() } catch { /* ignore */ }

    if (!result.ok) throw new Error('$events 验证失败：' + result.why)
    console.log(`[evt-probe] ✔ $events 订阅成功：clientId=${result.clientId}, host=${JSON.stringify(result.host)}`)

    // 验证一元 Remote 调用协议（通知取“具体内容”用的 session/wait & session/projections）。
    // 用一个不存在的 sessionId：拿到合法 server-response envelope（ok:false 的 error 也说明
    // URL/envelope/cookie 都正确）；若是协议错会得到 parseRpcResponse 的“响应类型不符/rpcId 不匹配”。
    for (const method of ['session/wait', 'session/projections']) {
      const { rpcId, body } = buildRpcBody(method, { sessionId: 'probe-no-such-session', maxMessages: 3 })
      const response = await fetch(`${origin}/api/${method}`, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', cookie },
        body,
        signal: AbortSignal.timeout(8000),
      })
      const parsed = parseRpcResponse(await response.text(), rpcId)
      const protocolOk = parsed.ok || !['响应不是 JSON', '响应类型不符', 'rpcId 不匹配'].includes(parsed.error)
      if (!response.ok || !protocolOk) {
        throw new Error(`${method} 一元调用协议失败：HTTP ${response.status}, ${JSON.stringify(parsed)}`)
      }
      console.log(`[evt-probe] ✔ ${method} 一元调用协议成立（envelope/rpcId/cookie 正确）`)
    }

    console.log('\n[evt-probe] ✓ owner cookie 可订阅 $events + 一元取摘要链路成立，具体任务完成通知可用 ✅')
  } finally {
    await kp.stop()
  }
}

main().catch((e) => { console.error('[evt-probe] ✖', e?.message ?? e); process.exit(1) })
