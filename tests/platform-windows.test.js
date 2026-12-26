import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
import {
  isWindows, pathDelimiter, exeSuffix, userConfigPath, userDataDir, runtimeDir,
  resolveTimezone,
} from '../src/platform.js'
import { buildKernelEnv } from '../src/kernel-args.js'
import { kernelBinFromDsh, versionExecSpec, kernelSearchDirs } from '../src/runtime-detect.js'
import { selectExeAsset, parseRelease } from '../src/update.js'

// 平台适配回归：注入 win32 核对 Windows 分支，同时确认 Linux 默认行为不变。
// 这些是纯函数，不需要 Windows 机器即可验证路径/分隔符/配置落点契约。

test('isWindows / pathDelimiter / exeSuffix 按平台分流', () => {
  assert.equal(isWindows('win32'), true)
  assert.equal(isWindows('linux'), false)
  assert.equal(pathDelimiter('win32'), ';')
  assert.equal(pathDelimiter('linux'), ':')
  assert.equal(exeSuffix('win32'), '.exe')
  assert.equal(exeSuffix('linux'), '')
})

test('userConfigPath：Windows 用 APPDATA，Linux 用 ~/.config', () => {
  assert.equal(
    userConfigPath('C:\\Users\\u', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32'),
    'C:\\Users\\u\\AppData\\Roaming\\dsh-deepin-shell\\config.json',
  )
  assert.equal(userConfigPath('C:\\Users\\u', {}, 'win32'), 'C:\\Users\\u\\AppData\\Roaming\\dsh-deepin-shell\\config.json')
  assert.equal(userConfigPath('/home/u', {}, 'linux'), '/home/u/.config/dsh-deepin-shell/config.json')
})

test('userDataDir / runtimeDir：Windows 用 LOCALAPPDATA，与 bootstrap.ps1 落点一致', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }
  assert.equal(userDataDir('C:\\Users\\u', env, 'win32'), 'C:\\Users\\u\\AppData\\Local\\dsh-deepin-shell\\data-shell')
  assert.equal(runtimeDir('C:\\Users\\u', env, 'win32'), 'C:\\Users\\u\\AppData\\Local\\dsh-deepin-shell\\runtime')
  assert.equal(runtimeDir('/home/u', {}, 'linux'), '/home/u/.dsh-desktop/runtime')
})

test('resolveTimezone：Windows 不读 /etc/timezone，但显式 TZ 仍规范化', () => {
  assert.equal(resolveTimezone({ env: {}, platform: 'win32', etcTimezone: 'PRC' }), undefined)
  assert.equal(resolveTimezone({ env: { TZ: 'PRC' }, platform: 'win32' }), 'Asia/Shanghai')
})

test('buildKernelEnv：pathDelimiter 注入后 PATH 用分号', () => {
  const env = buildKernelEnv({
    base: { PATH: 'C:\\bin' }, dshHome: 'C:\\dsh', telemetryMode: 'DISABLED',
    nodeBinDir: 'C:\\node', pathDelimiter: ';',
  })
  assert.equal(env.PATH, 'C:\\node;C:\\bin')
  assert.equal(env.DSH_HOME, 'C:\\dsh')
})

test('kernelBinFromDsh：含 Windows npm-global node_modules 布局候选', () => {
  const bins = kernelBinFromDsh('C:\\rt\\npm-global\\dsh.cmd')
  assert.ok(bins.some((b) => b.includes('node_modules') && b.includes('@deepseek-ai') && b.endsWith('bin.js')))
})

test('kernelBinFromDsh：Linux bin/dsh 软链场景候选回到 prefix 的 lib/node_modules（issue IL3I6W）', () => {
  // UOS 上 config 指向 <prefix>/bin/dsh（软链 → ../lib/node_modules/.../bin.js）。
  // 旧实现 join(dshPath,'..',...) 把 dsh 文件名抵消后落在 bin/ 层，少一层 .. → 找不到入口。
  const bins = kernelBinFromDsh('/home/u/.dsh-desktop/runtime/npm-global/bin/dsh')
  // 必须有一条回到 npm-global 层（含 lib/node_modules），而不是停在 bin/lib/node_modules。
  assert.ok(
    bins.some((b) => b.includes('/npm-global/lib/node_modules/@deepseek-ai/dsh/lib/bin.js')),
    `候选应解析到 npm-global/lib/node_modules，实际: ${bins.join(', ')}`,
  )
})

test('selectExeAsset：按架构挑 win-setup.exe，不串架构', () => {
  const assets = [
    { name: 'dsh-deepin-shell-1.0.0-win-x64-setup.exe', browser_download_url: 'u/x64' },
    { name: 'dsh-deepin-shell-1.0.0-win-arm64-setup.exe', browser_download_url: 'u/arm64' },
  ]
  assert.equal(selectExeAsset(assets, 'x64').name, 'dsh-deepin-shell-1.0.0-win-x64-setup.exe')
  assert.equal(selectExeAsset(assets, 'arm64').name, 'dsh-deepin-shell-1.0.0-win-arm64-setup.exe')
})

test('parseRelease：platform=win32 挑 exe，platform=linux 挑 deb', () => {
  const release = {
    tag_name: 'v1.1.0',
    assets: [
      { name: 'dsh-deepin-shell_1.1.0_amd64.deb', browser_download_url: 'u/deb' },
      { name: 'dsh-deepin-shell-1.1.0-win-arm64-setup.exe', browser_download_url: 'u/exe' },
    ],
  }
  const provider = { tagKey: 'tag_name' }
  assert.equal(parseRelease(release, provider, 'arm64', 'win32').asset.name, 'dsh-deepin-shell-1.1.0-win-arm64-setup.exe')
  assert.equal(parseRelease(release, provider, 'x64', 'linux').asset.name, 'dsh-deepin-shell_1.1.0_amd64.deb')
})

// Windows 自举回归：官方 Node win-zip 自带顶层目录 node-vX-win-<arch>/，
// 直接解到 runtime 会多一层，按 <dest>\node.exe 找不到（2026-12-17 Windows 实机首装
// 报「解压后未找到 node.exe」）。Expand-Zip 必须在解压后把单顶层目录展平。
test('bootstrap.ps1：UTF-8 BOM + Find-Exe 递归兜底（不再 Move-Item 展平）', () => {
  const raw = readFileSync(new URL('../tools/bootstrap.ps1', import.meta.url))
  // Windows PowerShell 5.1 读无 BOM 的 UTF-8 会按 ANSI 解码，中文注释/字符串变乱码；必须保留 BOM。
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'bootstrap.ps1 需保留 UTF-8 BOM')
  const ps1 = raw.toString('utf8')
  const fn = ps1.match(/function Expand-Zip\([\s\S]*?^\}/m)
  assert.ok(fn, '找不到 Expand-Zip 函数')
  assert.match(fn[0], /ExtractToDirectory/, '仍应解压 zip')
  // 顶层目录展平用 Move-Item 搬 node_modules 时会撞「访问被拒绝」，改成 Find-Exe 递归定位，
  // 所以 Expand-Zip 里不得再有 Move-Item，且必须有递归查找函数兜底。
  assert.doesNotMatch(fn[0], /Move-Item\s+-Force/, '不得再用 Move-Item 展平（撞权限拒绝）')
  assert.match(ps1, /function Find-Exe/, '需有 Find-Exe 递归定位 exe')
  assert.match(ps1, /Get-ChildItem -Path \$Root -Filter \$Name -File -Recurse/, 'Find-Exe 应递归搜索')
  // Node 官方 zip 的顶层目录名与 runtime 落点目录同名，Find-Exe 递归后才是 <dest>\node.exe
  assert.match(ps1, /node-\$NODE_WANT-win-\$TargetArch/)
})

test('bootstrap.ps1：读 config.json 显式 UTF8 + 解析失败降级（IL67MT 后仅写 launcher 段）', () => {
  const ps1 = readFileSync(new URL('../tools/bootstrap.ps1', import.meta.url)).toString('utf8')
  // PS5.1 默认 ANSI(GBK) 解码会把 UTF-8 中文注释读乱，ConvertFrom-Json 报「传入的对象无效」。
  assert.match(ps1, /Get-Content \$UserConfig -Raw -Encoding UTF8/, '用户配置必须按 UTF8 读')
  // 全局配置不再被复制进用户覆盖份（IL67MT），否则会锁死 updates/lan 新默认值。
  assert.doesNotMatch(ps1, /Get-Content \$GlobalConfig -Raw -Encoding UTF8/)
  // 解析失败要备份并降级成空 launcher 路径表，不能中断自举。
  assert.match(ps1, /Copy-Item -Force \$UserConfig "\$UserConfig\.bak-bootstrap"/)
})

// ── 启动链路审查回归（高-1 / 中-3）──────────────────────────────────────
test('Windows dsh.cmd 的 --version 必须经 cmd.exe 执行（Node≥22 禁止无 shell 跑 .cmd）', () => {
  const spec = versionExecSpec('C:\\runtime\\npm-global\\dsh.cmd', ['--version'], 'win32')
  assert.equal(spec.command, 'cmd.exe')
  assert.deepEqual(spec.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.match(spec.args[3], /dsh\.cmd" --version/)
  // 非 Windows / 非 .cmd 不受影响
  assert.deepEqual(versionExecSpec('/usr/bin/dsh', ['--version'], 'linux'), { command: '/usr/bin/dsh', args: ['--version'] })
  assert.equal(versionExecSpec('C:\\x\\dsh.exe', ['--version'], 'win32').command, 'C:\\x\\dsh.exe')
})

test('Windows 内核探测包含 %LOCALAPPDATA%\\dsh-deepin-shell\\runtime\\npm-global（prefix 根，非 bin/）', () => {
  const env = { LOCALAPPDATA: 'C:\\Users\\X\\AppData\\Local', APPDATA: 'C:\\Users\\X\\AppData\\Roaming' }
  const dirs = kernelSearchDirs('C:\\Users\\X', '', 'win32', env)
  // 测试在 Linux 上跑，join 用 /；真实 Windows 上用 \。断言按两段路径片段（平台无关）。
  assert.ok(dirs.some(d => d.includes('dsh-deepin-shell') && /npm-global$/.test(d) && !/npm-global[/\\]bin$/.test(d)),
    `必须搜 prefix 根下 dsh.cmd（非 bin/），实际：${dirs.filter(d => d.includes('npm-global')).join(', ')}`)
})

// ── launcher node 查找回归（v1.1.6 实测暴露：中间通配符 dir 匹配不到已装的 node）──
test('launcher.bat 从 runtime 根递归找 node.exe + findstr 过滤，不用中间通配符', () => {
  const raw = readFileSync(new URL('../launcher.bat', import.meta.url))
  // 纯 ASCII + CRLF（cmd.exe 解析需要）
  assert.equal(raw.some?.(b => b > 127) ?? [...raw].some(b => b > 127), false, 'launcher.bat 必须纯 ASCII')
  const text = raw.toString('ascii')
  assert.ok(!text.includes('\n') || text.split('\r\n').length - 1 > 0, '应为 CRLF')
  // 递归根查找 + findstr 过滤（两处：初次 + bootstrap 后）
  assert.equal((text.split('findstr /i "node-v"').length - 1), 2, '应有两处递归查找 + findstr 过滤')
  assert.equal((text.split('dir /s /b "%LOCALAPPDATA%\\dsh-deepin-shell\\runtime\\node.exe"').length - 1), 2, '应有两处从 runtime 根递归找 node.exe')
  // 不得再用中间通配符 node-v*\node.exe 作为 dir 查找命令——只查 for /f dir 行，
  // 注释和 echo 提示里提及该路径样式不算（那是给用户看的人工检查提示）。
  const dirCmdLines = text.split('\r\n').filter(l => l.includes('dir /s /b'))
  assert.ok(!dirCmdLines.some(l => l.includes('node-v*\\node.exe')), 'dir 命令中不得有中间通配符 node-v*\\node.exe')
})

// ── issue IL3QIA 续二报告四问题回归（源码文本断言，防回归）──
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('续二问题一：pnpm --version 只取 stdout，不把 corepack stderr 包成 NativeCommandError', () => {
  const bs = read('../tools/bootstrap.ps1')
  assert.ok(bs.includes('$PnpmCmd --version 2>$null'), '必须丢弃 stderr（2>$null）')
  assert.ok(!bs.includes('$PnpmCmd --version 2>&1'), '不得再用 2>&1 捕获 stderr')
  assert.ok(bs.includes('$LASTEXITCODE -eq 0'), '用真实退出码判成功')
})

test('续二问题二：launch.js Windows 用 detached 启动 Electron 并让父进程退出，无 cmd 黑框', () => {
  const lj = read('../tools/launch.js')
  assert.ok(lj.includes('detached: true'), 'Electron 必须 detached 独立进程')
  assert.ok(lj.includes('child.unref()'), '父进程 unref 子进程')
  assert.ok(lj.includes("join(RUNTIME_DIR, 'electron.log')"), 'Electron stdio 重定向到日志文件保留诊断')
  assert.ok(!lj.includes('function hideConsoleWindow'), '不得再用无效的 PowerShell hide 函数')
  assert.ok(!lj.includes('GetConsoleWindow'), '不得再用无效的 P/Invoke hide 方案')
})

test('续二问题三：build-windows 随包写 package.json 提供壳版本，app.getVersion 不回退 Electron', () => {
  const b = read('../tools/build-windows.mjs')
  assert.ok(b.includes("join(staging, 'package.json')"), 'staging 根写 package.json')
  assert.ok(b.includes('version: VERSION'), '版本取自单一来源 VERSION')
})

// ── issue IL3QIA 续三报告三问题回归 ──
test('续三问题一：根 package.json 声明 type/module/main，launcher 传 app 目录', () => {
  const b = read('../tools/build-windows.mjs')
  assert.ok(b.includes("type: 'module'"), '消除 MODULE_TYPELESS 警告')
  assert.ok(b.includes("main: 'src/main.js'"), '声明 Electron 入口')
  const lj = read('../tools/launch.js')
  assert.ok(lj.includes('const appPath = SHELL_ROOT'), '所有平台传 app 目录（含 UOS，修 v45.3.0）')
})

test('续三问题二：主进程单实例锁 + 独立 userData，消除缓存争用', () => {
  const m = read('../src/main.js')
  assert.ok(m.includes('app.requestSingleInstanceLock()'), '单实例锁')
  assert.ok(m.includes("app.on('second-instance'"), '第二实例唤起窗口')
  assert.ok(m.includes("app.setPath('userData'"), '独立 userData')
  assert.ok(m.includes('electron-user-data'), 'userData 子目录与业务数据分离')
})

// ── 续四报告三项体验改进回归 ──
test('续四问题一：launcher.vbs 静默入口 + launcher.bat --silent 不 pause', () => {
  const vbsRaw = readFileSync(new URL('../launcher.vbs', import.meta.url))
  assert.equal(vbsRaw.slice(0, 2).toString('hex'), 'fffe', 'VBS 需 UTF-16LE BOM')
  const vbs = vbsRaw.toString('utf16le')
  assert.ok(vbs.includes('WScript.Shell'), '用 WSH 承载')
  assert.ok(vbs.includes('--silent'), '静默调 launcher.bat')
  assert.ok(vbs.includes('MsgBox'), '失败弹框')
  assert.ok(vbs.includes('"console"') || vbs.includes("'console'") || vbs.includes('console'), '保留诊断模式')
  const bat = read('../launcher.bat')
  assert.ok(bat.includes('%~1') && bat.includes('--silent'), 'bat 识别 --silent 不 pause')
  const nsi = read('../tools/installer.nsi')
  assert.ok(nsi.includes('launcher.vbs'), '快捷方式指向 vbs')
})

test('续四问题二：统一日志——三脚本都写 DSH_LOG_FILE/dsh.log，无分散追加', () => {
  const lj = read('../tools/launch.js')
  assert.ok(lj.includes("from '../src/win-log.js'"), 'launch.js 用统一日志模块')
  assert.ok(lj.includes('process.env.DSH_LOG_FILE'), '传统一日志路径给子脚本')
  assert.ok(lj.includes('initLog(') && lj.includes('appendLog('), '初始化并追加')
  assert.ok(!lj.includes("'electron.log'") || lj.includes('logPath(dshLogRoot)'), 'electron 输出并入 dsh.log')
  for (const f of ['../tools/bootstrap.ps1', '../tools/install-plugins.ps1']) {
    const s = read(f)
    assert.ok(s.includes('$env:DSH_LOG_FILE'), `${f} 读统一日志路径`)
    assert.ok(s.includes('-Encoding utf8'), `${f} 写 UTF-8`)
  }
})

test('续四问题三：窗口菜单栏隐藏（autoHideMenuBar + removeMenu）', () => {
  const m = read('../src/main.js')
  assert.ok(m.includes('autoHideMenuBar: true'), '菜单默认收起')
  assert.ok(m.includes('win.removeMenu()'), '彻底移除菜单栏')
})

test('续三问题三：Windows 启动不带 windowsHide，且 ready-to-show 显式 show 双保险', () => {
  const lj = read('../tools/launch.js')
  // detached 分支里不得有 windowsHide:true（续三实验证明它隐藏主窗）
  const detachedBlock = lj.slice(lj.indexOf('detached: true'), lj.indexOf('detached: true') + 400)
  assert.ok(!detachedBlock.includes('windowsHide: true'), 'detached 启动不得再带 windowsHide:true')
  const m = read('../src/main.js')
  assert.ok(m.includes("win.once('ready-to-show'"), 'ready-to-show 显式 show 双保险')
  assert.ok(m.includes('!win.isVisible()) win.show()'), '不可见时强制 show')
})

test('续二问题四：main.js 关窗隐藏到托盘 + showMainWindow + 托盘左键恢复', () => {
  const m = read('../src/main.js')
  assert.ok(m.includes('function showMainWindow()'), '需统一恢复函数')
  assert.ok(m.includes('mainWindow = createWindow()'), '恢复时重建已被销毁的窗口')
  assert.ok(m.includes("tray.on('click', showMainWindow)"), '托盘左键唤回')
  assert.ok(m.includes("tray.on('double-click', showMainWindow)"), '托盘双击唤回')
  assert.ok(m.includes("win.on('close', (event) =>"), '关窗拦截')
  assert.ok(m.includes('event.preventDefault()') && m.includes('win.hide()'), '关窗改隐藏')
  assert.ok(m.includes('if (!shuttingDown)'), '真正退出时放行关闭')
})

// Gitee issue #IL67MT：Windows v1.4.4 新功能缺失修复的回归守卫
test('IL67MT：PS1 脚本保持 UTF-8 BOM（PS5.1 中文注释解析）', () => {
  for (const name of ['bootstrap.ps1', 'install-plugins.ps1', 'set-shortcut-appid.ps1']) {
    const buf = readFileSync(join(ROOT, 'tools', name))
    assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${name} 必须带 UTF-8 BOM`)
  }
})

test('IL67MT：installer.nsi 逗号数组传 -Shortcut，set-shortcut-appid.ps1 有二进制兜底', () => {
  const nsi = read('../tools/installer.nsi')
  const line = nsi.split('\n').find((l) => l.includes('set-shortcut-appid.ps1'))
  assert.ok(line && (line.match(/-Shortcut/g) || []).length === 1, '不能重复传 -Shortcut 命名参数')
  assert.ok(line.includes('.lnk","'), '多个快捷方式用逗号数组一次传入')
  const ps1 = read('../tools/set-shortcut-appid.ps1')
  assert.ok(ps1.includes('function New-PropertyStoreBlock'))
  assert.ok(ps1.includes('Set-AppIdViaBinary'))
  assert.ok(ps1.includes('0xA0000009') || ps1.includes('[byte]160'))
})

test('IL67MT：bootstrap Write-Config 只写 launcher 段，不覆盖全局 updates/lan', () => {
  const bs = read('../tools/bootstrap.ps1')
  const fn = bs.slice(bs.indexOf('function Write-Config'), bs.indexOf('Write-Config', bs.indexOf('function Write-Config') + 20))
  assert.ok(fn.includes('$desired = [ordered]@{}'))
  assert.ok(fn.includes('跳过回写'), '路径未变化时不回写')
  assert.ok(!fn.includes('ConvertFrom-Json } catch { $cfg = $null }'), '不再读入整份旧用户配置')
})

test('IL67MT：install-plugins.ps1 标记带默认插件清单哈希', () => {
  const ip = read('../tools/install-plugins.ps1')
  assert.ok(ip.includes('$PackagesMarker'))
  assert.ok(ip.includes('$MarkerExpected = "$KernelVersion|$PackagesMarker"'))
  assert.ok(ip.includes('Set-Content -Path $MarkerFile -Value $MarkerExpected'))
})

test('IL67MT：默认开启局域网入口且 onboarding 认 .credentials.yaml', () => {
  const cfg = JSON.parse(readFileSync(join(ROOT, 'config.json'), 'utf8'))
  assert.equal(cfg.lan.enabled, true)
  assert.ok(read('../src/main.js').includes("'.credentials.yaml'"))
})
