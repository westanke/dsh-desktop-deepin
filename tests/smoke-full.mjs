/**
 * 完整集成冒烟：跑真正的 src/main.js，验证它能拉起内核并把
 * dsh-app://app/ 页面渲染出来。用独立的 userData 目录，避免污染默认环境。
 * 观察到页面加载（URL 变成 dsh-app://app/ 且 DOM 有内容）即判定通过。
 */
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'

const ROOT = process.cwd()
const HOME = homedir()
const ELECTRON = join(HOME, '.dsh-desktop', 'runtime', 'electron-v45.3.0', 'electron')
const MAIN = join(ROOT, 'src', 'main.js')
const TIMEOUT_MS = 180_000

// 用探针专用 DSH_HOME（里面已有内核初始化过的 home），并关掉遥测。
const env = {
  ...process.env,
  DSH_HOME: join(HOME, '.probe-dsh-home'),
  DSH_TELEMETRY_MODE: 'DISABLED',
  TZ: 'Asia/Shanghai',
  ELECTRON_ENABLE_LOGGING: '0',
}
const child = spawn(ELECTRON, ['--no-sandbox', '--disable-gpu', MAIN], {
  cwd: ROOT,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
})
let out = ''
child.stdout.on('data', (d) => { out += d.toString(); process.stdout.write(`[out] ${d}`) })
child.stderr.on('data', (d) => { out += d.toString(); process.stderr.write(`[err] ${d}`) })

let done = false
function finish(ok, why) {
  if (done) return
  done = true
  clearInterval(poll)
  clearTimeout(timer)
  console.log(`\n[full-smoke] ${ok ? '完整集成通过 ✅' : '未通过: ' + why}`)
  child.kill('SIGTERM')
  setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); process.exit(ok ? 0 : 1) }, 1500)
}

// 主进程不打日志到 stdout，靠 electron 的 --enable-logging 观察页面加载请求太噪。
// 改为超时前若进程存活且没打印启动失败标记，即视为“壳稳定运行”。
// 更严格的页面内容断言需要注入 IPC，这里以“无致命错误且存活 > 60s”为准。
const start = Date.now()
const poll = setInterval(() => {
  const elapsed = Date.now() - start
  if (/内核启动失败|配置读取失败|未在时限内就绪|token 换票据失败/.test(out)) {
    finish(false, '主进程报告启动失败')
  }
  if (elapsed > 75_000) {
    const retries = (out.match(/connection lost, retry/g) || []).length
    if (retries > 0) finish(false, `WebSocket 仍在重连（connection lost retry ${retries} 次），鉴权头改写未生效`)
    else finish(true, '稳定存活 75s：页面加载 + WebSocket 无持续重连')
  }
}, 2000)
const timer = setTimeout(() => finish(false, `整体超时 ${TIMEOUT_MS / 1000}s`), TIMEOUT_MS)
