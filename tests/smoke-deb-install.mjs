/**
 * 冒烟：真 Electron 下验证「检查更新 → 下载完成」这一步会真的拉起系统图形包安装器
 * （Deepin/UOS 的「软件包安装器」，即用户双击 deb 时的默认处理器）。
 *
 * 这里不真下载、不真安装：用一个占位 deb 路径喂给 runDebInstall，
 * 断言 GUI 安装器进程真的被 spawn 出来（用探测命令替代真实安装器，
 * 以免在无人值守时弹窗卡住）。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DEB_INSTALL_MODES } from '../src/deb-install.js'

const ROOT = process.cwd()
const ELECTRON = join(homedir(), '.dsh-desktop', 'runtime', 'electron-v45.3.0', 'electron')

const testMain = `
import { app } from 'electron'
import { writeFileSync } from 'node:fs'
import {
  resolveDebInstallPlan, commandExists, runDebInstall, DEB_INSTALL_MODES,
} from ${JSON.stringify(join(ROOT, 'src', 'deb-install.js'))}

app.whenReady().then(async () => {
  const plan = resolveDebInstallPlan({ lookup: (n) => (commandExists(n) ? n : null) })
  const out = { mode: plan.mode, command: plan.command, label: plan.label }
  if (plan.mode === DEB_INSTALL_MODES.GUI) {
    // 不真弹安装器：改成 spawn 一个探针脚本，证明 detached 拉起链路可用。
    const probe = process.env.DSH_DEB_PROBE
    try {
      await runDebInstall({ mode: DEB_INSTALL_MODES.GUI, command: '/bin/sh' }, probe)
      out.spawned = true
    } catch (error) {
      out.spawned = false
      out.error = String(error?.message ?? error)
    }
  }
  writeFileSync(process.env.DSH_DEB_RESULT, JSON.stringify(out))
  app.exit(0)
})
`

const dir = mkdtempSync(join(tmpdir(), 'dsh-deb-smoke-'))
const resultPath = join(dir, 'result.json')
const probe = join(dir, 'probe.txt')
const probeScript = join(dir, 'probe.sh')
// GUI 模式的参数是 [debPath]；这里用 /bin/sh 代替安装器，$0 即被传入的路径。
writeFileSync(probeScript, `#!/bin/sh\nprintf "%s" "$0" > ${JSON.stringify(probe)}\n`)
writeFileSync(probe, '')

const mainFile = join(dir, 'smoke-main.mjs')
writeFileSync(mainFile, testMain)

const child = spawn(ELECTRON, ['--no-sandbox', '--disable-gpu', mainFile], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, DSH_DEB_RESULT: resultPath, DSH_DEB_PROBE: probeScript },
})
let out = ''
child.stdout.on('data', (d) => { out += d })
child.stderr.on('data', (d) => { out += d })
const timer = setTimeout(() => child.kill('SIGKILL'), 25000)
child.on('exit', async () => {
  clearTimeout(timer)
  const { readFileSync, existsSync } = await import('node:fs')
  let result = {}
  if (existsSync(resultPath)) {
    try { result = JSON.parse(readFileSync(resultPath, 'utf8')) } catch { /* ignore */ }
  }
  const probeContent = existsSync(probe) ? readFileSync(probe, 'utf8') : ''
  console.log('[smoke-deb-install] 计划:', JSON.stringify(result))
  console.log('[smoke-deb-install] 探针收到参数:', probeContent)
  const ok = result.mode === DEB_INSTALL_MODES.GUI
    && result.spawned === true
    && probeContent.includes('probe.sh')
  console.log('[smoke-deb-install] ' + (ok ? '图形安装器拉起链路通过 ✅' : '未通过'))
  process.exit(ok ? 0 : 1)
})
