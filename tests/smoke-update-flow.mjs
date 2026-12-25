/**
 * 冒烟：真跑一遍「检查更新 → 下载 → 拉起系统包安装器」的完整链路。
 *
 * 用真实网络查三平台 Release、真实下载 deb、真实拉起 Deepin/UOS 的「软件包安装器」，
 * 验证的就是用户在壳里点「检查更新 → 立即安装」时走的那条路径（模块与主进程同一份）。
 *
 * 注意：真安装器窗口会被拉起到桌面上（需要人来点「安装」并输密码），
 * 这正是要验证的终点。跑完脚本不自动关它。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

const ROOT = process.cwd()
const ELECTRON = join(homedir(), '.dsh-desktop', 'runtime', 'electron-v45.3.0', 'electron')

const testMain = `
import { app } from 'electron'
import { writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  checkForUpdate, downloadDeb, resolveUpdateOptions,
} from ${JSON.stringify(join(ROOT, 'src', 'update.js'))}
import {
  resolveDebInstallPlan, commandExists, runDebInstall,
} from ${JSON.stringify(join(ROOT, 'src', 'deb-install.js'))}

const CURRENT = process.env.DSH_CURRENT_VERSION || '0.0.1'
const RESULT = process.env.DSH_RESULT

app.whenReady().then(async () => {
  const out = { current: CURRENT }
  try {
    const updates = resolveUpdateOptions({
      providers: ['gitee', 'github', 'atomgit'],
      owner: 'westanke',
      repo: 'dsh-desktop-deepin',
      providerOwners: { atomgit: 'westanke163' },
    })
    const found = await checkForUpdate({
      providers: updates.providers, owner: updates.owner, repo: updates.repo,
      current: CURRENT, arch: process.arch, platform: process.platform,
      providerOwners: updates.providerOwners,
    })
    out.found = found
    if (!found) {
      writeFileSync(RESULT, JSON.stringify(out))
      app.exit(2)
      return
    }
    const destDir = join(homedir(), '.dsh-desktop', 'updates')
    mkdirSync(destDir, { recursive: true })
    const dl = await downloadDeb({
      url: found.asset.url, destDir, fileName: found.asset.name,
      fsImpl: { writeFileSync },
    })
    out.downloaded = dl
    const plan = resolveDebInstallPlan({ lookup: (n) => (commandExists(n) ? n : null) })
    out.plan = plan
    await runDebInstall(plan, dl.path)
    out.launched = true
  } catch (error) {
    out.error = String(error?.message ?? error)
  }
  writeFileSync(RESULT, JSON.stringify(out))
  app.exit(out.error ? 3 : 0)
})
`

const dir = mkdtempSync(join(tmpdir(), 'dsh-update-flow-'))
const resultPath = join(dir, 'result.json')
const mainFile = join(dir, 'flow-main.mjs')
writeFileSync(mainFile, testMain)

const child = spawn(ELECTRON, ['--no-sandbox', '--disable-gpu', mainFile], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, DSH_RESULT: resultPath, DSH_CURRENT_VERSION: process.argv[2] || '0.0.1' },
})
let out = ''
child.stdout.on('data', (d) => { out += d })
child.stderr.on('data', (d) => { out += d })
const timer = setTimeout(() => child.kill('SIGKILL'), 180000)
child.on('exit', async () => {
  clearTimeout(timer)
  const { readFileSync, existsSync } = await import('node:fs')
  let result = {}
  if (existsSync(resultPath)) {
    try { result = JSON.parse(readFileSync(resultPath, 'utf8')) } catch { /* ignore */ }
  }
  console.log('[smoke-update-flow] 结果:', JSON.stringify(result, null, 2))
  const ok = result.launched === true && result.plan?.mode === 'gui'
  console.log('[smoke-update-flow] ' + (ok ? '完整链路通过 ✅（安装器窗口已在桌面拉起）' : '未通过'))
  process.exit(ok ? 0 : 1)
})
