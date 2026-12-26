#!/usr/bin/env node
/**
 * Windows 安装包构建器（在 Linux 上运行）。
 *
 * 思路：本机没有 wine/makensis 系统安装，但 apt 源能下到 nsis 与 nsis-common，
 * 解包到 .scratch/nsis-pkg 后用 NSISDIR 指过去即可编译。NSIS 打包器是 x86 stub，
 * 产出的 .exe 安装包能在 x64 与 ARM64 Windows 上运行；运行时（Node/Electron/dsh）
 * 不随包分发，由 bootstrap.ps1 首启动/安装末尾下载，因此包体只有几百 KB。
 *
 * 用法：
 *   node tools/build-windows.mjs            # 打 x64 + arm64 两个 exe
 *   node tools/build-windows.mjs x64        # 只打一个
 *   NSIS_ROOT=<路径> node tools/build-windows.mjs   # 指定 nsis 解包根
 */
import { cpSync, mkdirSync, existsSync, rmSync, readFileSync, statSync, readdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { toCrLf, toLf } from './text-eol.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SHELL_ROOT = resolve(__dirname, '..')
const SCRATCH = resolve(SHELL_ROOT, '.scratch', 'winbuild')
const NSIS_PKG = resolve(SHELL_ROOT, '.scratch', 'nsis-pkg')
const NSIS_ROOT = process.env.NSIS_ROOT || NSIS_PKG
const RELEASE = resolve(SHELL_ROOT, 'release')
// 版本号与 package.json 保持单一来源，避免发版时漏改。
const VERSION = JSON.parse(readFileSync(join(SHELL_ROOT, 'package.json'), 'utf8')).version
const ARCHS = process.argv[2] ? [process.argv[2]] : ['x64', 'arm64']

function fail(msg) { process.stderr.write(`[build-win] ERROR: ${msg}\n`); process.exit(1) }
function log(msg) { process.stdout.write(`[build-win] ${msg}\n`) }

// 定位 makensis：优先 NSIS_ROOT 解包路径，其次 PATH
let makensis = process.env.MAKENSIS || ''
if (!makensis) {
  const candidate = join(NSIS_ROOT, 'root', 'usr', 'bin', 'makensis')
  if (existsSync(candidate)) makensis = candidate
}
if (!makensis) {
  const which = spawnSync('which', ['makensis'], { encoding: 'utf8' })
  if (which.status === 0) makensis = which.stdout.trim()
}
if (!makensis || !existsSync(makensis)) {
  fail(`找不到 makensis。请先准备解包的 nsis：\n` +
    `  mkdir -p .scratch/nsis-pkg && cd .scratch/nsis-pkg\n` +
    `  apt-get download nsis nsis-common && dpkg-deb -x nsis_*.deb root && dpkg-deb -x nsis-common_*.deb rootc`)
}

// NSISDIR 必须指向含 Stubs/Plugins/Include 的 share/nsis
let nsisShare = process.env.NSISDIR || ''
if (!nsisShare) {
  const candidate = join(NSIS_ROOT, 'rootc', 'usr', 'share', 'nsis')
  if (existsSync(candidate)) nsisShare = candidate
}
if (!nsisShare || !existsSync(join(nsisShare, 'Stubs'))) {
  fail(`找不到 NSIS stubs（NSISDIR）。期望目录：${nsisShare}`)
}

mkdirSync(RELEASE, { recursive: true })

// 要随包安装的文件（壳代码，不含运行时）
const COPY_ITEMS = [
  'src', 'renderer', 'tools', 'config.json', 'launcher.bat', 'launcher.vbs',
  'resources/win/app.ico',
]

for (const arch of ARCHS) {
  if (!['x64', 'arm64'].includes(arch)) fail(`未知架构：${arch}`)
  const staging = join(SCRATCH, `stage-${arch}`)
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })

  for (const item of COPY_ITEMS) {
    const src = join(SHELL_ROOT, item)
    const dst = join(staging, item)
    if (!existsSync(src)) fail(`缺少要打包的文件：${item}`)
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst, { recursive: true })
  }
  // 归一化换行：Windows 文本（.bat）必须是 CRLF，否则 cmd.exe 解析异常；
  // shell 脚本必须 LF，否则 bash 报 `\r: command not found`。
  // 仓库里已有 .gitattributes 兜底，但构建产物不依赖检出方式——
  // 打包前统一改写，保证任何机器上打出的安装包内容一致。
  // normalizeLineEndings 会重写 tools/*.ps1 的字节，放进 staging 再归一化，避免污染源目录。
  normalizeLineEndings(staging)
  // 固定架构标记：bootstrap.ps1 优先读它，避免 WoW64 下自动检测选错架构。
  const { writeFileSync } = await import('node:fs')
  writeFileSync(join(staging, '.arch'), arch + '\n', 'utf8')
  // app.getVersion()/getName() 来源（issue IL3QIA 续二问题三 / 续三问题一）：
  // launch.js 把 SHELL_ROOT 目录作为 app path 传给 Electron，Electron 读根 package.json
  // 的 main/type/name/version。缺字段时 app.getVersion() 回退 Electron 自身版本（45.3.0）、
  // getName() 回退 Electron，导致「检查更新」拿 v45.3.0 比较恒判无新版。
  // 必须声明 main（入口）与 type:module（main.js/launch.js 是 ESM，消除 MODULE_TYPELESS
  // 警告，见续三问题二）；preload.cjs 用 .cjs 后缀不受 type:module 影响。
  writeFileSync(join(staging, 'package.json'), JSON.stringify({
    name: 'dsh-deepin-shell',
    productName: 'DeepSeek Harness',
    version: VERSION,
    type: 'module',
    main: 'src/main.js',
    private: true,
  }, null, 2) + '\n', 'utf8')

  const outName = `dsh-deepin-shell-${VERSION}-win-${arch}-setup.exe`
  const outPath = join(RELEASE, outName)
  const nsi = join(SHELL_ROOT, 'tools', 'installer.nsi')

  log(`编译 ${arch} → ${outName}`)
  const res = spawnSync(makensis, [
    `-DSTAGING=${staging.replaceAll('\\', '/')}`,
    `-DAPP_VER=${VERSION}`,
    `-DOUTFILE=${outPath.replaceAll('\\', '/')}`,
    nsi,
  ], {
    encoding: 'utf8',
    env: { ...process.env, NSISDIR: nsisShare },
    cwd: staging,
  })
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  if (res.status !== 0) fail(`makensis 编译 ${arch} 失败（退出码 ${res.status}）`)
  if (!existsSync(outPath)) fail(`makensis 未产出 ${outPath}`)
  log(`✔ ${outName} (${(statSync(outPath).size / 1024).toFixed(0)} KB)`)
}

/**
 * 把暂存目录里的文本文件换行统一：
 * .bat / .cmd / .ps1 → CRLF（Windows 文本），.sh → LF（POSIX 文本），其余原样。
 */
function normalizeLineEndings(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) { normalizeLineEndings(p); continue }
    const lower = name.toLowerCase()
    const isWindowsText = lower.endsWith('.bat') || lower.endsWith('.cmd') || lower.endsWith('.ps1')
    if (!isWindowsText && !lower.endsWith('.sh')) continue
    const raw = readFileSync(p)
    const out = lower.endsWith('.sh') ? toLf(raw) : toCrLf(raw)
    writeFileSync(p, out)
  }
}

log('全部完成。产物在 release/ 目录。')
