/**
 * 冒烟：验证 preload 注入的 dshDesktop/dshOnboarding 全局在主世界可见，
 * 且平台登录链接复核/加主题正确。这是 issue #4 登录修复的关键前提。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { writeFileSync } from 'node:fs'

const ROOT = process.cwd()
const ELECTRON = join(homedir(), '.dsh-desktop', 'runtime', 'electron-v45.3.0', 'electron')
const PRELOAD = join(ROOT, 'src', 'preload.cjs')

const testMain = `
import { app, BrowserWindow, ipcMain } from 'electron'
ipcMain.handle('shell:device-info', () => 'test-device')
ipcMain.handle('shell:has-api-key', () => false)
app.whenReady().then(() => {
  const win = new BrowserWindow({show:false, webPreferences:{preload:${JSON.stringify(PRELOAD)}, contextIsolation:true, sandbox:true}})
  win.loadURL('data:text/html,<html><body>hi</body></html>').then(async () => {
    const r = await win.webContents.executeJavaScript(\`({
      dshDesktop: 'dshDesktop' in globalThis,
      protocolVersion: globalThis.dshDesktop && globalThis.dshDesktop.protocolVersion,
      deviceInfoFn: !!(globalThis.dshDesktop && globalThis.dshDesktop.deviceInfo),
      dshOnboarding: 'dshOnboarding' in globalThis,
      shell: 'shell' in globalThis && typeof window.shell.openPlatformLogin === 'function'
    })\`)
    console.log('BRIDGE=' + JSON.stringify(r))
    app.exit(0)
  })
})
`
const p = join(ROOT, 'tests', '.smoke-login-main.mjs')
writeFileSync(p, testMain)
const child = spawn(ELECTRON, ['--no-sandbox', '--disable-gpu', p], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
let out = ''
child.stdout.on('data', (d) => { out += d })
const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
child.on('exit', () => {
  clearTimeout(timer)
  const m = /BRIDGE=(\{.*\})/.exec(out)
  const r = m ? JSON.parse(m[1]) : {}
  const ok = r.dshDesktop && r.protocolVersion === 1 && r.deviceInfoFn && r.dshOnboarding && r.shell
  console.log('[smoke-login] 主世界全局:', JSON.stringify(r))
  console.log('[smoke-login] ' + (ok ? 'dshDesktop 桥注入通过 ✅' : '未通过'))
  process.exit(ok ? 0 : 1)
})
