/**
 * 冒烟：验证真 Electron 下应用菜单是全中文（无默认英文 File/Edit/View）。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'

const ROOT = process.cwd()
const ELECTRON = join(homedir(), '.dsh-desktop', 'runtime', 'electron-v45.3.0', 'electron')
const testMain = `
import { app, Menu } from 'electron'
import { buildAppMenuTemplate } from ${JSON.stringify(join(ROOT, 'src', 'app-menu.js'))}
app.whenReady().then(() => {
  const tpl = buildAppMenuTemplate({platform: process.platform, appName: 'DeepSeek Harness'}, {
    showAbout(){}, quit(){}, reload(){}, toggleDevTools(){}
  })
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl))
  const labels = Menu.getApplicationMenu().items.map(i => i.label)
  console.log('MENU_LABELS=' + JSON.stringify(labels))
  app.exit(0)
})
`
const { writeFileSync } = await import('node:fs')
const p = join(ROOT, 'tests', '.smoke-menu-main.mjs')
writeFileSync(p, testMain)
const child = spawn(ELECTRON, ['--no-sandbox', '--disable-gpu', p], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
let out = ''
child.stdout.on('data', (d) => { out += d })
const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
child.on('exit', () => {
  clearTimeout(timer)
  const m = /MENU_LABELS=(\[.*\])/.exec(out)
  const labels = m ? JSON.parse(m[1]) : []
  const expected = ['DeepSeek Harness', '编辑', '视图', '窗口']
  const ok = JSON.stringify(labels) === JSON.stringify(expected)
  console.log('[smoke-menu] 应用菜单标签:', labels.join(' / '))
  console.log('[smoke-menu] ' + (ok ? '全中文应用菜单通过 ✅' : '未通过'))
  process.exit(ok ? 0 : 1)
})
