/**
 * 端到端探针：真实启动内核一次，验证壳依赖的三条契约：
 *   1. 从 stdout 抓到 token 与 origin
 *   2. 内核就绪（真实 HTTP 响应，而非仅端口开放）
 *   3. 用 token 换到浏览器 cookie ticket（303 + Set-Cookie）
 * 只用 Node 内置模块，不依赖 Electron。失败时打印脱敏日志尾部。
 *
 * 用法：node tests/e2e-kernel.mjs [超时秒数，默认 180]
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'

import { KernelProcess, findFreePort } from '../src/kernel-process.js'
import { buildKernelArgs, buildKernelEnv } from '../src/kernel-args.js'
import { waitForReady, makeAuthenticatedProbe } from '../src/readiness.js'
import { buildShellPatch, hasBrowsePair } from '../src/shell-patch.js'
import { authenticateWebHost } from '../src/shell-protocol.js'
import { redact } from '../src/log-redact.js'

const TIMEOUT_S = Number(process.argv[2] ?? 180)
const HOME = homedir()
const RUNTIME = join(HOME, '.dsh-desktop', 'runtime')
const NODE_DIR = join(RUNTIME, 'node-v24.24.0-linux-x64')
const nodeBin = join(NODE_DIR, 'bin', 'node')
const kernelBin = join(NODE_DIR, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const dshHome = join(HOME, '.probe-dsh-home')

async function main() {
  if (!existsSync(kernelBin)) throw new Error(`内核入口不存在：${kernelBin}`)
  mkdirSync(dshHome, { recursive: true })

  // 准备 shell.patch（浏览模式，成对挂载）
  const patchPath = join(dshHome, 'shell.patch.yml')
  const yaml = buildShellPatch({ strategy: 'browse' })
  if (!hasBrowsePair(yaml)) throw new Error('shell.patch 未成对挂载')
  writeFileSync(patchPath, yaml, 'utf8')

  const port = await findFreePort('127.0.0.1')
  const args = buildKernelArgs({
    binPath: kernelBin,
    port,
    profile: 'web',
    noOpen: true,
    patchFiles: [patchPath],
  })
  const env = buildKernelEnv({
    base: { ...process.env, PATH: `${NODE_DIR}/bin:${process.env.PATH ?? ''}` },
    dshHome,
    telemetryMode: 'DISABLED',
    tz: 'Asia/Shanghai',
  })

  console.log(`[probe] node=${nodeBin}`)
  console.log(`[probe] port=${port}  dshHome=${dshHome}`)
  const kp = new KernelProcess()
  kp.onOutput((line) => console.log('  |', redact(line)))
  kp.start({ nodePath: nodeBin, args, env, cwd: dshHome })
  if (kp.failure) throw new Error(`spawn 失败: ${kp.failure.message}`)

  try {
    // 等 token/origin（内核打印 dsh web: 行）
    const deadline = Date.now() + TIMEOUT_S * 1000
    let origin = null
    let token = null
    while (Date.now() < deadline && kp.isRunning()) {
      await new Promise((r) => setTimeout(r, 200))
      origin = kp.kernelOrigin() ?? origin
      token = kp.webToken() ?? token
      if (origin && token) break
    }
    if (!token) throw new Error(`未抓到 token。日志尾部：\n${kp.logText()}`)
    console.log(`[probe] ✔ token 抓取成功: ${token.slice(0, 4)}…`)
    console.log(`[probe] ✔ origin: ${origin ?? `http://127.0.0.1:${port}(兜底)`}`)

    const useOrigin = origin ?? `http://127.0.0.1:${port}`
    const ready = await waitForReady({
      url: `${useOrigin}/`,
      isCurrent: () => kp.isRunning(),
      probe: makeAuthenticatedProbe(() => kp.webToken()),
      timeoutMs: Math.max(30_000, TIMEOUT_S * 1000),
      intervalMs: 500,
    })
    if (!ready.ok) throw new Error(`就绪失败: ${ready.reason}（探测 ${ready.attempts} 次，status=${ready.status}）。日志尾部：\n${kp.logText()}`)
    console.log(`[probe] ✔ 就绪探测: ready status=${ready.status}, ${ready.attempts} 次`)

    const jar = await authenticateWebHost(useOrigin, token)
    if (!jar) throw new Error(`token 换 cookie 失败（未拿到 303 + Set-Cookie）。日志尾部：\n${kp.logText()}`)
    console.log(`[probe] ✔ token 换 cookie 成功: ${[...jar.keys()].join(',')}`)

    console.log('\n[probe] 全部契约验证通过 ✅')
  } finally {
    await kp.stop()
  }
}

main().catch((error) => {
  console.error('[probe] ✖ 失败:', error?.message ?? error)
  process.exit(1)
})
