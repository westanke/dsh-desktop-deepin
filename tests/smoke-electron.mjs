/**
 * Electron 冒烟测试：只验证协议层注册 + 启动页渲染，不启动内核。
 * 用子进程跑 Electron，注入一段测试主脚本：
 *  - 注册 dsh-app 特权 scheme
 *  - 安装协议 handler（rendererRoot 指向真实 renderer/）
 *  - 建隐藏窗口加载 dsh-app://shell/loading.html
 *  - 等待 __dshStage/__dshLog 可用后打印 OK 并退出
 * 避免整壳 main.js 会去拉起内核（耗时且本测试不关心）。
 */
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const ELECTRON = join(homedir(), '.dsh-desktop', 'runtime', 'electron-v45.3.0', 'electron')

const testMain = `
import { app, BrowserWindow, protocol } from 'electron'
import { registerShellScheme, installShellProtocol } from ${JSON.stringify(join(ROOT, 'src', 'shell-protocol.js'))}

registerShellScheme(protocol)
app.whenReady().then(async () => {
  installShellProtocol(protocol, {
    rendererRoot: ${JSON.stringify(join(ROOT, 'renderer'))},
    kernelOriginOf: () => null,
    tokenOf: () => null,
  })
  const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true } })
  try {
    await win.loadURL('dsh-app://shell/loading.html')
    const ok = await win.webContents.executeJavaScript(
      'typeof window.__dshStage === "function" && typeof window.__dshLog === "function"'
    )
    console.log('SMOKE_RESULT=' + (ok ? 'OK' : 'FAIL_BRIDGE'))
    // 验证原地改文本
    await win.webContents.executeJavaScript('window.__dshStage("测试阶段"); window.__dshLog(["line1","line2"])')
    const txt = await win.webContents.executeJavaScript('document.getElementById("stage").textContent')
    console.log('SMOKE_STAGE=' + txt)
  } catch (e) {
    console.log('SMOKE_RESULT=FAIL_ERR ' + e.message)
  }
  app.exit(0)
})
`
const testMainPath = join(ROOT, 'tests', '.smoke-main.mjs')
writeFileSync(testMainPath, testMain, 'utf8')

const child = spawn(ELECTRON, ['--no-sandbox', '--disable-gpu', testMainPath], {
  cwd: ROOT,
  env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let out = ''
child.stdout.on('data', (d) => { out += d; process.stdout.write(d) })
child.stderr.on('data', (d) => { out += d })
const timer = setTimeout(() => {
  console.error('SMOKE_TIMEOUT')
  child.kill('SIGKILL')
}, 30000)
child.on('exit', (code) => {
  clearTimeout(timer)
  const ok = out.includes('SMOKE_RESULT=OK') && out.includes('SMOKE_STAGE=测试阶段')
  console.log('\n[smoke] ' + (ok ? '协议层 + 启动页渲染通过 ✅' : `未通过 (exit=${code})`))
  process.exit(ok ? 0 : 1)
})
