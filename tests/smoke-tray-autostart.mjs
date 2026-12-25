/**
 * 真 Electron 冒烟：构建托盘菜单并实际点击「开机启动」勾选开关，
 * 核对隔离 HOME 下 .desktop 文件的创建与删除，最后清理临时目录。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const ROOT = process.cwd()
const ELECTRON = join(homedir(), '.dsh-desktop', 'runtime', 'electron-v45.3.0', 'electron')
const SCRATCH = join(ROOT, '.scratch')
mkdirSync(SCRATCH, { recursive: true })
const HOME = join(SCRATCH, `smoke-tray-home-${Date.now()}`)
mkdirSync(HOME, { recursive: true })
const MAIN = join(SCRATCH, `smoke-tray-main-${Date.now()}.mjs`)

const mainSrc = `
import { app, Tray, Menu } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { buildTrayMenuTemplate } from ${JSON.stringify(join(ROOT, 'src', 'tray-menu.js'))}
import { trayIconPath } from ${JSON.stringify(join(ROOT, 'src', 'app-icon.js'))}

app.whenReady().then(() => {
  const tray = new Tray(trayIconPath())
  const errors = []
  const tpl = buildTrayMenuTemplate({
    shellRoot: ${JSON.stringify(ROOT)},
    actions: { toggleWindow(){}, checkUpdate(){}, checkKernelUpdate(){}, reload(){}, quit(){} },
    onError: (m) => errors.push(m),
  })
  const menu = Menu.buildFromTemplate(tpl)
  tray.setContextMenu(menu)
  const item = tpl.find(i => i.label === '开机启动')
  const desktop = join(homedir(), '.config', 'autostart', 'dsh-deepin-shell.desktop')
  item.click({ checked: true })
  const onOk = existsSync(desktop) && readFileSync(desktop, 'utf8').includes('Exec=/usr/bin/dsh-deepin-shell')
  item.click({ checked: false })
  const offOk = !existsSync(desktop)
  console.log('SMOKE_TRAY=' + JSON.stringify({ onOk, offOk, errors, checked: item.checked }))
  tray.destroy()
  app.exit(onOk && offOk && errors.length === 0 ? 0 : 1)
}).catch((e) => { console.error(e); app.exit(2) })
`
writeFileSync(MAIN, mainSrc, 'utf8')

const child = spawn(ELECTRON, ['--no-sandbox', '--disable-gpu', MAIN], {
  cwd: ROOT,
  env: { ...process.env, HOME },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let out = ''
let err = ''
child.stdout.on('data', (d) => { out += d })
child.stderr.on('data', (d) => { err += d })
const timer = setTimeout(() => child.kill('SIGKILL'), 25000)
child.on('exit', (code) => {
  clearTimeout(timer)
  const m = /SMOKE_TRAY=(\{.*\})/.exec(out)
  const result = m ? JSON.parse(m[1]) : null
  console.log('[smoke-tray-autostart]', result ?? `未拿到结果，退出码=${code}`, err ? `\nstderr: ${err.slice(-500)}` : '')
  try { rmSync(HOME, { recursive: true, force: true }) } catch {}
  try { rmSync(MAIN, { force: true }) } catch {}
  process.exit(code === 0 && result?.onOk && result?.offOk ? 0 : 1)
})
