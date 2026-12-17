/** 核心纯逻辑单测：零依赖，node --test 直接跑。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { redact, LogBuffer } from '../src/log-redact.js'
import { getPath, setPath, stripComments, expandPath, mergeConfig } from '../src/config.js'
import { resolveTimezone, normalizeTimezone, pickTerminal, resolveDirectoryPicker, which } from '../src/platform.js'
import { buildKernelArgs, buildKernelEnv, extractWebToken, extractKernelOrigin } from '../src/kernel-args.js'
import { isServing, waitForToken, makeAuthenticatedProbe } from '../src/readiness.js'
import { backoffDelay, RestartPolicy } from '../src/supervisor.js'
import { buildShellPatch, hasBrowsePair, BROWSE_PAIR } from '../src/shell-patch.js'
import { buildMenuTemplate, isEditable, selectionHasText } from '../src/context-menu.js'
import { createLogBatcher } from '../src/loading-page.js'
import { pluginsToInstall, packageName, DEFAULT_PLUGINS } from '../src/plugins.js'
import { parseVersion, versionGte } from '../src/runtime-detect.js'
import { buildAppMenuTemplate } from '../src/app-menu.js'
import { ICON_SIZES, pngIconPath, svgIconPath, resolveIconPath, trayIconPath, windowIconPath, DESKTOP_ICON_NAME } from '../src/app-icon.js'
import { isPlatformLoginUrl, withPlatformLoginTheme } from '../src/platform-login.js'
import { openFrame, parseAccountFrame, isAuthorizeUrl, withTheme } from '../src/account-stream.js'
import { injectStreamBaseUrl, cookieHeader, collectCookies, rewriteWebSocketHeaders } from '../src/shell-protocol.js'

// ---- 脱敏 ----
test('redact 抹掉 token 查询串', () => {
  assert.equal(redact('dsh web: http://127.0.0.1:1/?token=abc123_XYZ rest'), 'dsh web: http://127.0.0.1:1/?token=[redacted] rest')
  assert.ok(!redact('&access_token=secret&x=1').includes('secret'))
})
test('redact 抹掉 Cookie/Authorization', () => {
  assert.equal(redact('Cookie: dsh-auth=abc'), 'Cookie: [redacted]')
  assert.equal(redact('Authorization: Bearer xyz'), 'Authorization: [redacted]')
})
test('LogBuffer 有界且读出脱敏', () => {
  const b = new LogBuffer(2)
  b.push('a\nb\nc')
  assert.equal(b.size, 2)
  assert.equal(b.text(), 'b\nc')
  b.push('?token=secret')
  assert.ok(!b.text().includes('secret'))
})

// ---- 配置 ----
test('getPath/setPath/stripComments', () => {
  const obj = { a: { b: 1 }, _comment: 'x' }
  assert.equal(getPath(obj, 'a.b'), 1)
  setPath(obj, 'a.c', 2)
  assert.equal(getPath(obj, 'a.c'), 2)
  assert.deepEqual(stripComments(obj), { a: { b: 1, c: 2 } })
})
test('expandPath 展开 ~ 与相对路径', () => {
  assert.equal(expandPath('~/.dsh', '/home/u', '/opt/shell'), '/home/u/.dsh')
  assert.equal(expandPath('rel/path', '/home/u', '/opt/shell'), '/opt/shell/rel/path')
  assert.equal(expandPath('', '/home/u', '/opt/shell'), undefined)
})
test('mergeConfig 顶层覆盖', () => {
  assert.deepEqual(mergeConfig({ a: 1, b: 2 }, { b: 3 }), { a: 1, b: 3 })
})

// ---- 平台适配 ----
test('时区别名映射', () => {
  assert.equal(normalizeTimezone('Asia/Beijing'), 'Asia/Shanghai')
  assert.equal(normalizeTimezone('PRC'), 'Asia/Shanghai')
  assert.equal(normalizeTimezone('America/New_York'), 'America/New_York')
})
test('resolveTimezone 优先显式 TZ', () => {
  assert.equal(resolveTimezone({ env: { TZ: 'PRC' }, etcTimezone: 'Asia/Beijing' }), 'Asia/Shanghai')
  assert.equal(resolveTimezone({ env: {}, etcTimezone: 'PRC\n' }), 'Asia/Shanghai')
})
test('终端降级顺序', () => {
  assert.equal(pickTerminal(['deepin-terminal', 'gnome-terminal'], (n) => n === 'gnome-terminal' ? '/usr/bin/gnome-terminal' : null), 'gnome-terminal')
  assert.equal(pickTerminal(['a', 'b'], () => null), null)
})
test('目录选择器 auto 一律不干预官方 picker（所有平台保持 native=不禁用）', () => {
  assert.equal(resolveDirectoryPicker({ configured: 'browse', lookup: () => '/x' }), 'browse')
  assert.equal(resolveDirectoryPicker({ configured: 'native', lookup: () => null }), 'native')
  // 显式 browse 仅当用户强制；auto 一律 native（不输出禁用 patch）以保留官方 picker 占槽
  assert.equal(resolveDirectoryPicker({ configured: 'auto', lookup: () => null }), 'native')
  assert.equal(resolveDirectoryPicker({ configured: 'auto', lookup: (n) => n === 'zenity' ? '/usr/bin/zenity' : null }), 'native')
  // UOS 无 zenity/kdialog 也必须 native —— 否则禁用官方 auto 导致「添加工作区」消失
  assert.equal(resolveDirectoryPicker({ configured: 'auto', lookup: () => null, platform: 'linux' }), 'native')
  assert.equal(resolveDirectoryPicker({ configured: 'auto', lookup: () => null, platform: 'win32' }), 'native')
  assert.equal(resolveDirectoryPicker({ configured: 'browse', lookup: () => null, platform: 'win32' }), 'browse')
})

// ---- 内核参数与 token ----
test('buildKernelArgs 顺序与校验', () => {
  const args = buildKernelArgs({ binPath: '/b.js', port: 41234, profile: 'web', noOpen: true, patchFiles: ['/p.yml'] })
  // --patch 必须在 --port/--no-open 之前（launcher flag 先于 web-app flag）
  assert.deepEqual(args, ['/b.js', '--profile', 'web', '--patch', '/p.yml', '--port', '41234', '--no-open'])
  assert.throws(() => buildKernelArgs({ binPath: 'x', port: 0 }), RangeError)
})
test('buildKernelEnv 设置 DSH_HOME/TZ/PATH', () => {
  const env = buildKernelEnv({ base: { PATH: '/usr/bin' }, dshHome: '/h', telemetryMode: 'DISABLED', tz: 'Asia/Shanghai', nodeBinDir: '/n' })
  assert.equal(env.DSH_HOME, '/h')
  assert.equal(env.TZ, 'Asia/Shanghai')
  assert.equal(env.PATH, '/n:/usr/bin')
})
test('从输出抓 token 与 origin', () => {
  const line = 'dsh web: http://127.0.0.1:41234/?token=AbC-123_xyz'
  assert.equal(extractWebToken(line), 'AbC-123_xyz')
  assert.equal(extractKernelOrigin(line), 'http://127.0.0.1:41234')
  assert.equal(extractWebToken('no token here'), null)
})

// ---- 就绪 ----
test('isServing 判定（含新版内核 401）', () => {
  assert.equal(isServing(200), true)
  assert.equal(isServing(302), true)
  assert.equal(isServing(401), true)   // 裸 GET 根路径要求认证 = webserver 已挂载
  assert.equal(isServing(500), false)
})
test('waitForToken 等 token/origin', async () => {
  let calls = 0
  const r = await waitForToken({
    tokenOf: () => { calls++; return calls >= 2 ? 'tok123' : null },
    originOf: () => 'http://127.0.0.1:9',
    isCurrent: () => true,
    intervalMs: 1,
    timeoutMs: 1000,
  })
  assert.deepEqual(r, { token: 'tok123', origin: 'http://127.0.0.1:9' })
})
test('waitForToken 进程消失返回 null', async () => {
  const r = await waitForToken({
    tokenOf: () => null,
    originOf: () => null,
    isCurrent: () => false,
    intervalMs: 1,
  })
  assert.equal(r, null)
})
test('makeAuthenticatedProbe 带 token', async () => {
  let captured = null
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => { captured = url; return { status: 303, body: { cancel() {} } } }
  try {
    const probe = makeAuthenticatedProbe(() => 'tokABC')
    const status = await probe('http://127.0.0.1:9/', new AbortController().signal)
    assert.equal(status, 303)
    assert.equal(captured.searchParams.get('token'), 'tokABC')
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ---- 重启守护 ----
test('指数退避封顶', () => {
  assert.equal(backoffDelay(0, { baseDelayMs: 2000, maxDelayMs: 30000 }), 2000)
  assert.equal(backoffDelay(2, { baseDelayMs: 2000, maxDelayMs: 30000 }), 8000)
  assert.equal(backoffDelay(10, { baseDelayMs: 2000, maxDelayMs: 30000 }), 30000)
})
test('RestartPolicy 窗口内超次数后拒绝', () => {
  const p = new RestartPolicy({ maxRestartsInWindow: 2, restartWindowMs: 10000, baseDelayMs: 1000, maxDelayMs: 5000 })
  assert.equal(p.onUnexpectedExit(0).restart, true)
  assert.equal(p.onUnexpectedExit(1).restart, true)
  assert.equal(p.onUnexpectedExit(2).restart, false)
})

// ---- shell.patch 成对挂载（关键坑） ----
test('浏览模式成对插入后端与 surface', () => {
  const yaml = buildShellPatch({ strategy: 'browse' })
  assert.equal(hasBrowsePair(yaml), true)
  for (const entry of BROWSE_PAIR) assert.ok(yaml.includes(entry.name))
})
test('原生模式不写 patch', () => {
  const yaml = buildShellPatch({ strategy: 'native', documentsDirectory: 'C:\\data\\workspaces' })
  assert.equal(yaml.includes('directory-picker'), false, 'native 不禁用官方 auto picker')
  assert.ok(yaml.includes('workspace-controller'), 'native 仍保留 documentsDirectory（默认工作区）')
})
test('Windows 插件脚本用内核 plugin add 注册进 profile 且含 workbuddy（issue IL3QIA）', () => {
  const p = readFileSync(new URL('../tools/install-plugins.ps1', import.meta.url), 'utf8')
  assert.ok(p.includes("'dsh-connect-workbuddy'"), '默认清单含 workbuddy')
  assert.ok(p.includes('plugin --profile web add'), '用内核 plugin add 而非 npm -g')
  assert.ok(p.includes('plugin --profile web list'), '已装检测用 plugin list')
  assert.ok(!p.includes('install -g $pkg'), '不得再用 npm install -g 装插件')
})
test('documentsDirectory 注入到 workspace-controller 且 Windows 路径加引号', () => {
  const yaml = buildShellPatch({ strategy: 'browse', documentsDirectory: 'C:\\Users\\Admin\\workspaces' })
  assert.ok(yaml.includes("'@deepseek-ai/dsh-api-workspace-controller'"), '应含 workspace-controller entry')
  assert.ok(yaml.includes("'documentsDirectory': 'C:\\Users\\Admin\\workspaces'"), 'Windows 路径必须加引号')
  // 纯数字 config 仍裸值（maxLines 是 number）
  assert.ok(yaml.includes("'maxLines': 1500"), 'maxLines 保持裸数字')
})

// ---- 右键菜单 ----
test('可编辑判定', () => {
  assert.equal(isEditable({ tagName: 'TEXTAREA' }), true)
  assert.equal(isEditable({ tagName: 'INPUT', type: 'text' }), true)
  assert.equal(isEditable({ tagName: 'INPUT', type: 'checkbox' }), false)
  assert.equal(isEditable({ tagName: 'DIV', isContentEditable: true }), true)
})
test('菜单模板按状态', () => {
  assert.equal(buildMenuTemplate({ editable: false, hasText: false }), null)
  const copyOnly = buildMenuTemplate({ editable: false, hasText: true })
  assert.equal(copyOnly.length, 1)
  assert.equal(copyOnly[0].role, 'copy')
  const full = buildMenuTemplate({ editable: true, hasText: false, flags: { paste: false } })
  assert.ok(full.length >= 6)
  assert.equal(full.find((i) => i.role === 'paste').enabled, false)
})
test('selectionHasText', () => {
  assert.equal(selectionHasText('  hi '), true)
  assert.equal(selectionHasText('   '), false)
  assert.equal(selectionHasText(null), false)
})

// ---- 日志批处理器 ----
test('日志按批 push，不每条都发', () => {
  let emitted = []
  const timers = []
  const batcher = createLogBatcher({
    intervalMs: 120,
    emit: (lines) => emitted.push(...lines),
    setTimer: (cb) => { timers.push(cb); return timers.length },
  })
  batcher.push('a'); batcher.push('b')
  assert.equal(emitted.length, 0)
  timers[0]() // 触发 flush
  assert.deepEqual(emitted, ['a', 'b'])
})

// ---- 插件决策 ----
test('包名规范化（scoped）', () => {
  assert.equal(packageName('@xmanrui/dsh-im@1.2.3'), '@xmanrui/dsh-im')
  assert.equal(packageName('dshmarket@5.5'), 'dshmarket')
  assert.equal(packageName('dsh-remote-bridge'), 'dsh-remote-bridge')
})
test('首次启动补齐缺失插件，已装不覆盖', () => {
  const need = pluginsToInstall({
    desired: DEFAULT_PLUGINS,
    installed: ['dshmarket@5.5', 'dsh-remote-bridge@1.0'],
    firstRunOrUpgrade: true,
  })
  assert.deepEqual(need.sort(), ['@xmanrui/dsh-im', 'dsh-armory'])
})
test('未升级且标记一致时零检查', () => {
  assert.deepEqual(pluginsToInstall({ desired: DEFAULT_PLUGINS, installed: [], firstRunOrUpgrade: false, markerVersion: '1.0.0', currentVersion: '1.0.0' }), [])
})

// ---- 版本 ----
test('版本解析与比较', () => {
  assert.deepEqual(parseVersion('v24.24.0'), { major: 24, minor: 24, patch: 0 })
  assert.deepEqual(parseVersion('0.3.0-rc.2'), { major: 0, minor: 3, patch: 0 })
  assert.equal(versionGte('24.24.0', { major: 22, minor: 24, patch: 0 }), true)
  assert.equal(versionGte('22.23.9', { major: 22, minor: 24, patch: 0 }), false)
})

// ---- 应用菜单（全中文） ----
test('应用菜单全中文且含编辑/视图/窗口', () => {
  const actions = { showAbout() {}, checkUpdate() {}, quit() {}, reload() {}, toggleDevTools() {} }
  const tpl = buildAppMenuTemplate({ platform: 'linux', appName: 'DeepSeek Harness' }, actions)
  const labels = tpl.map((m) => m.label)
  assert.deepEqual(labels, ['DeepSeek Harness', '编辑', '视图', '窗口'])
  // 所有 label 都不含英文单词（除产品名 DeepSeek Harness）
  for (const menu of tpl) {
    for (const item of menu.submenu) {
      if (item.label) {
        const cleaned = item.label.replace('DeepSeek Harness', '').replace('CmdOrCtrl', '').replace('Ctrl', '').replace('Cmd', '')
        assert.ok(!/[A-Za-z]{3,}/.test(cleaned), `菜单项应中文：${item.label}`)
      }
    }
  }
  const appMenu = tpl.find((m) => m.label === 'DeepSeek Harness')
  assert.ok(appMenu.submenu.some((i) => i.label === '检查更新'), '应用菜单应含「检查更新」')
  const edit = tpl.find((m) => m.label === '编辑')
  assert.equal(edit.submenu.find((i) => i.role === 'copy').label, '复制')
})

// ---- DOM 观察脚本（通知误弹修复） ----
import { OBSERVER_SOURCE as OBS_SRC } from '../src/dom-observer.js'
test('DOM 观察脚本默认不弹完成通知，且有防抖节流', () => {
  assert.ok(OBS_SRC.includes('__DSH_NOTIFY_ON_COMPLETE__ === true'), '通知须由主进程按配置开启')
  assert.ok(OBS_SRC.includes('COMPLETE_DEBOUNCE_MS'), '须有完成防抖')
  assert.ok(OBS_SRC.includes('NOTIFY_MIN_GAP_MS'), '须有通知节流')
  // 裸 generating 已从正则移除（曾导致历史消息误判为忙）
  assert.ok(!/BUSY_TEXT = \/generating\|/.test(OBS_SRC))
})

// ---- 账号流解析（登录自动开浏览器） ----
test('账号流 open 帧格式', () => {
  const frame = JSON.parse(openFrame('sid-1'))
  assert.equal(frame.type, 'open')
  assert.equal(frame.streamId, 'sid-1')
  assert.equal(frame.endpoint, 'account/watch')
  assert.deepEqual(frame.payload, { args: {} })
})
test('账号流帧提取 waiting-browser 的授权链接', () => {
  const sid = 'sid-1'
  const frame = JSON.stringify({ type: 'item', streamId: sid, value: {
    type: 'snapshot',
    state: { status: 'signed-out', attempt: { id: 'a1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?state=x' } },
  } })
  const parsed = parseAccountFrame(frame, sid)
  assert.equal(parsed.phase, 'waiting-browser')
  assert.ok(parsed.authorizeUrl.includes('/authorize'))
  // 别的流 / 非 snapshot / 非等待阶段 → null
  assert.equal(parseAccountFrame(frame, 'other-sid'), null)
  assert.equal(parseAccountFrame(JSON.stringify({ type: 'item', streamId: sid, value: { type: 'snapshot', state: { attempt: { phase: 'initializing' } } } }), sid).phase, 'initializing')
  // 未登录的正常 snapshot（attempt:null）也算有效帧
  const signedOut = parseAccountFrame(JSON.stringify({ type: 'item', streamId: sid, value: { type: 'snapshot', state: { status: 'signed-out', attempt: null } } }), sid)
  assert.equal(signedOut.signedOut, true)
  assert.equal(parseAccountFrame('not json', sid), null)
})
test('授权链接白名单与加主题', () => {
  assert.equal(isAuthorizeUrl('https://platform.deepseek.com/dsh/authorize?state=x'), true)
  assert.equal(isAuthorizeUrl('https://evil.com/dsh/authorize'), false)
  assert.equal(isAuthorizeUrl('dsh-app://app/authorize'), false)
  const themed = withTheme('https://platform.deepseek.com/dsh/authorize?state=x', true)
  assert.equal(new URL(themed).searchParams.get('theme'), 'dark')
  assert.equal(withTheme('https://evil.com/dsh/authorize', false), null)
})

// ---- 平台登录链接复核（issue #4） ----
test('平台登录 URL 白名单复核', () => {
  assert.ok(isPlatformLoginUrl('https://platform.deepseek.com/dsh/authorize?state=x'))
  assert.equal(isPlatformLoginUrl('https://evil.com/dsh/authorize?state=x'), null)
  assert.equal(isPlatformLoginUrl('https://platform.deepseek.com/other'), null) // 路径不含 /authorize
  assert.equal(isPlatformLoginUrl('javascript:alert(1)'), null)
  assert.equal(isPlatformLoginUrl('dsh-app://app/authorize'), null)
})
test('平台登录链接补 theme 且不丢原参数', () => {
  const out = withPlatformLoginTheme('https://platform.deepseek.com/dsh/authorize?state=abc', 'dark')
  assert.ok(out)
  const u = new URL(out)
  assert.equal(u.searchParams.get('theme'), 'dark')
  assert.equal(u.searchParams.get('state'), 'abc')
  assert.equal(withPlatformLoginTheme('https://evil.com/dsh/authorize', 'dark'), null)
})

// ---- 协议转发连接失败兜底 ----
test('forwardToKernel 内核不可用时返回 502 而非抛异常', async () => {
  const { forwardToKernel } = await import('../src/shell-protocol.js')
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('read ECONNRESET') }
  try {
    const res = await forwardToKernel({
      url: 'dsh-app://app/',
      origin: 'http://127.0.0.1:9',
      token: 'tok',
      jar: new Map(),
    })
    assert.equal(res.status, 502)
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ---- 统一图标源 ----
test('图标：单一 SVG 源 + 多尺寸 PNG 路径', () => {
  assert.ok(svgIconPath().endsWith('resources/icon.svg'))
  assert.ok(pngIconPath(256).endsWith('resources/icons/icon-256.png'))
  assert.throws(() => pngIconPath(17), RangeError)
  assert.deepEqual([...ICON_SIZES], [16, 24, 32, 48, 64, 128, 256])
  // 所有解析出的路径都真实存在（统一图标已导出）
  for (const size of ICON_SIZES) {
    assert.ok(resolveIconPath(size), `尺寸 ${size} 的图标应存在`)
  }
  assert.ok(trayIconPath()?.endsWith('icon-32.png'))
  assert.ok(windowIconPath()?.endsWith('icon-256.png'))
  assert.equal(DESKTOP_ICON_NAME, 'dsh-deepin-shell')
})
test('Windows 托盘/窗口图标回退到 app.ico（pkg 只带 ico，不带 png/svg）', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'icon-win-'))
  mkdirSync(join(tmp, 'win'), { recursive: true })
  const ico = join(tmp, 'win', 'app.ico')
  writeFileSync(ico, 'fake-ico')
  // win32 且无 png/svg → 回退 app.ico
  assert.equal(resolveIconPath(32, 'win32', tmp), ico)
  assert.equal(resolveIconPath(256, 'win32', tmp), ico)
  // 非 win32 无 png/svg → null（Linux 靠系统图标主题，不硬塞 ico）
  assert.equal(resolveIconPath(32, 'linux', tmp), null)
})

// ---- 协议 ----
test('注入 transport global', () => {
  const html = injectStreamBaseUrl('<html></html>', 'http://127.0.0.1:1')
  assert.ok(html.includes('__DSH_TRANSPORT__'))
  assert.ok(html.includes('http://127.0.0.1:1'))
})
test('cookie jar 序列化与收集', () => {
  const jar = new Map([['a', '1'], ['b', '2']])
  assert.equal(cookieHeader(jar), 'a=1; b=2')
  const headers = new Headers()
  headers.set('set-cookie', 'dsh-auth=xyz; Path=/; HttpOnly')
  collectCookies({ headers }, jar)
  assert.equal(jar.get('dsh-auth'), 'xyz')
})
test('WS 头改写', () => {
  const headers = { origin: 'dsh-app://app', cookie: '' }
  const out = rewriteWebSocketHeaders(headers, {
    kernelOrigin: 'http://127.0.0.1:1',
    ticketOf: () => 'dsh-auth=xyz',
  })
  assert.equal(out.origin, 'http://127.0.0.1:1')
  assert.equal(out.cookie, 'dsh-auth=xyz')
  assert.equal(out['sec-fetch-site'], 'same-origin')
  // 非壳域不动
  assert.equal(rewriteWebSocketHeaders({ origin: 'https://x' }, { kernelOrigin: 'http://y', ticketOf: () => 'z' }).origin, 'https://x')
})
