/**
 * 端到端账号流探针：真实启动内核 → token 换 cookie → 连 /api/remote.mux →
 * 打开 account/watch 流 → 确认收到 snapshot 帧。这验证“登录自动开浏览器”的
 * 通道（cookie 鉴权 + WS 帧格式 + 流订阅）在真实内核上成立。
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
import { openFrame, parseAccountFrame, REMOTE_STREAM_MUX_PATH } from '../src/account-stream.js'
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
    console.log('[acct-probe] ✔ 内核就绪 + cookie 就位')

    // 连 mux，开 account/watch，等第一帧 snapshot。
    const wsUrl = new URL(REMOTE_STREAM_MUX_PATH, origin)
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    const streamId = randomUUID()
    const ws = new WebSocket(wsUrl.href, { headers: { cookie, origin } })

    const rawFrames = []
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, why: '8s 内未收到 account/watch 帧', rawFrames }), 8000)
      ws.onopen = () => { console.log('[acct-probe] WS open，发送 open 帧'); try { ws.send(openFrame(streamId)) } catch (e) { clearTimeout(timer); resolve({ ok: false, why: 'send 失败: ' + e.message }) } }
      ws.onmessage = (ev) => {
        const text = String(ev.data ?? '')
        rawFrames.push(text.slice(0, 300))
        console.log('[acct-probe] 收到帧:', text.slice(0, 300))
        const parsed = parseAccountFrame(text, streamId)
        if (!parsed) return
        clearTimeout(timer)
        resolve({ ok: true, phase: parsed.phase, hasAuthorizeUrl: !!parsed.authorizeUrl })
      }
      ws.onerror = (e) => { console.log('[acct-probe] WS error:', e?.message ?? e); clearTimeout(timer); resolve({ ok: false, why: 'WS 错误/鉴权失败' }) }
      ws.onclose = (e) => { console.log('[acct-probe] WS close:', e?.code, e?.reason) }
    })
    try { ws.close() } catch { /* ignore */ }

    if (!result.ok) throw new Error('账号流验证失败：' + result.why)
    console.log(`[acct-probe] ✔ account/watch 流收到 snapshot：phase=${result.phase}, authorizeUrl=${result.hasAuthorizeUrl}`)
    console.log('\n[acct-probe] 账号流通道验证通过 ✅（登录时自动开浏览器的链路成立）')
  } finally {
    await kp.stop()
  }
}

main().catch((e) => { console.error('[acct-probe] ✖', e?.message ?? e); process.exit(1) })
