/**
 * 冒烟：验证统一图标源在真 Electron 下可被窗口/托盘/通知加载。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { writeFileSync } from 'node:fs'

const ROOT = process.cwd()
const ELECTRON = join(homedir(), '.dsh-desktop', 'runtime', 'electron-v45.3.0', 'electron')
const testMain = `
import { app, BrowserWindow, Tray, nativeImage } from 'electron'
import { windowIconPath, trayIconPath } from ${JSON.stringify(join(ROOT, 'src', 'app-icon.js'))}
app.whenReady().then(() => {
  const winIcon = nativeImage.createFromPath(windowIconPath())
  const trayIcon = nativeImage.createFromPath(trayIconPath())
  const winOK = !winIcon.isEmpty()
  const trayOK = !trayIcon.isEmpty()
  const winSize = winIcon.getSize()
  const traySize = trayIcon.getSize()
  let trayOK2 = false
  try { const t = new Tray(trayIcon); trayOK2 = true; t.destroy() } catch (e) {}
  console.log('ICON_RESULT=' + JSON.stringify({winOK, trayOK, trayOK2, winSize, traySize}))
  app.exit(0)
})
`
const p = join(ROOT, 'tests', '.smoke-icon-main.mjs')
writeFileSync(p, testMain)
const child = spawn(ELECTRON, ['--no-sandbox', '--disable-gpu', p], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
let out = ''
child.stdout.on('data', (d) => { out += d })
const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
child.on('exit', () => {
  clearTimeout(timer)
  const m = /ICON_RESULT=(\{.*\})/.exec(out)
  const r = m ? JSON.parse(m[1]) : {}
  const ok = r.winOK && r.trayOK && r.winSize?.width === 256 && r.traySize?.width === 32
  console.log('[smoke-icon] 窗口图标:', r.winOK, r.winSize, '| 托盘图标:', r.trayOK, r.traySize, '| 托盘可创建:', r.trayOK2)
  console.log('[smoke-icon] ' + (ok ? '统一图标加载通过 ✅' : '未通过'))
  process.exit(ok ? 0 : 1)
})
