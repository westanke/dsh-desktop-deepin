import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
import {
  parseVersion,
  compareVersions,
  isNewer,
  PROVIDERS,
  selectDebAsset,
  parseRelease,
  checkForUpdate,
  downloadDeb,
  buildInstallMessage,
  DEFAULT_UPDATE_CONFIG,
  DEFAULT_PROVIDER_OWNERS,
  ownerForProvider,
  resolveUpdateOptions,
} from '../src/update.js'

// ── 版本解析与比较 ────────────────────────────────────────────────────
test('parseVersion 处理 v 前缀、预发布后缀、缺段', () => {
  assert.deepEqual(parseVersion('v1.0.0'), [1, 0, 0])
  assert.deepEqual(parseVersion('1.2'), [1, 2])
  assert.deepEqual(parseVersion('v2.5.19'), [2, 5, 19])
  assert.deepEqual(parseVersion('v1.0.0-rc.1'), [1, 0, 0])
})

test('compareVersions 按段比较、缺段按 0', () => {
  assert.equal(compareVersions('v1.0.1', 'v1.0.0'), 1)
  assert.equal(compareVersions('v1.0.0', 'v1.0.0'), 0)
  assert.equal(compareVersions('v0.2.28', 'v1.0.0'), -1)
  assert.equal(compareVersions('1.0', '1.0.0'), 0)
  assert.equal(compareVersions('v10.0.0', 'v2.0.0'), 1)
})

test('isNewer 判定新旧', () => {
  assert.equal(isNewer('v1.0.0', 'v0.2.28'), true)
  assert.equal(isNewer('v0.2.27', 'v1.0.0'), false)
  assert.equal(isNewer('v1.0.0', 'v1.0.0'), false)
})

// ── 资产选择 ─────────────────────────────────────────────────────────
test('selectDebAsset 按架构选，忽略非 deb 资产', () => {
  const assets = [
    { name: 'foo-1.0.0-arm64.deb', browser_download_url: 'http://x/arm64.deb' },
    { name: 'foo-1.0.0-amd64.deb', browser_download_url: 'http://x/amd64.deb' },
    { name: 'source.tar.gz', browser_download_url: 'http://x/src' },
  ]
  assert.equal(selectDebAsset(assets, 'x64').name, 'foo-1.0.0-amd64.deb')
  assert.equal(selectDebAsset(assets, 'arm64').name, 'foo-1.0.0-arm64.deb')
  assert.equal(selectDebAsset([assets[2]], 'x64'), null)
  // 只有另一架构的包时宁可不选，也不把 arm64 误给 amd64 用户
  assert.equal(selectDebAsset([assets[0]], 'x64'), null)
})

test('selectDebAsset 认下划线命名，且不给 amd64 误选 arm64', () => {
  const assets = [
    { name: 'dsh-deepin-shell_1.0.0_arm64.deb', browser_download_url: 'http://x/arm64' },
    { name: 'dsh-deepin-shell_1.0.0_amd64.deb', browser_download_url: 'http://x/amd64' },
  ]
  assert.equal(selectDebAsset(assets, 'x64').name, 'dsh-deepin-shell_1.0.0_amd64.deb')
  assert.equal(selectDebAsset(assets, 'arm64').name, 'dsh-deepin-shell_1.0.0_arm64.deb')
  // 只有 arm64 包时，amd64 也不该误选它（宁可不选也不给错架构）
  assert.equal(selectDebAsset([assets[0]], 'x64'), null)
})

test('parseRelease 从 Release 响应提取版本 + 资产', () => {
  const release = {
    tag_name: 'v1.0.0',
    assets: [{ name: 'dsh-deepin-shell-1.0.0-amd64.deb', browser_download_url: 'http://x/deb' }],
  }
  const parsed = parseRelease(release, PROVIDERS.github, 'x64')
  assert.equal(parsed.version, 'v1.0.0')
  assert.equal(parsed.asset.url, 'http://x/deb')
  assert.equal(parseRelease({}, PROVIDERS.github), null)
  assert.equal(parseRelease({ tag_name: 'v1.0.0', assets: [] }, PROVIDERS.github), null)
})

// ── 降级查询 ─────────────────────────────────────────────────────────
function jsonRes(obj, ok = true) {
  return { ok, json: async () => obj }
}

test('checkForUpdate 按序降级：GitHub 无新版时落到 Gitee', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.includes('api.github.com')) {
      return jsonRes({ tag_name: 'v0.2.27', assets: [{ name: 'x-amd64.deb', browser_download_url: 'http://old' }] })
    }
    return jsonRes({ tag_name: 'v1.1.0', assets: [{ name: 'x-amd64.deb', browser_download_url: 'http://gitee/deb' }] })
  }
  const result = await checkForUpdate({
    providers: ['github', 'gitee', 'atomgit'],
    owner: 'westanke', repo: 'dsh-desktop-deepin', current: '1.0.0', arch: 'x64', fetchImpl,
  })
  assert.equal(result.provider, 'gitee')
  assert.equal(result.version, 'v1.1.0')
  assert.equal(result.asset.url, 'http://gitee/deb')
  assert.equal(calls.length, 2)
})

test('checkForUpdate 跳过失败平台，全部无新版返回 null', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('github')) throw new Error('网络错')
    return jsonRes({ tag_name: 'v0.2.27', assets: [{ name: 'x-amd64.deb', browser_download_url: 'http://old' }] })
  }
  const result = await checkForUpdate({
    providers: ['github', 'gitee'], owner: 'w', repo: 'r', current: '1.0.0', fetchImpl,
  })
  assert.equal(result, null)
})

test('checkForUpdate：AtomGit 用 westanke163，且默认国内源优先', async () => {
  assert.deepEqual(DEFAULT_UPDATE_CONFIG.providers, ['gitee', 'github', 'atomgit'])
  assert.equal(DEFAULT_PROVIDER_OWNERS.atomgit, 'westanke163')
  assert.equal(ownerForProvider('atomgit', 'westanke'), 'westanke163')
  assert.equal(ownerForProvider('gitee', 'westanke'), 'westanke')
  assert.equal(ownerForProvider('atomgit', 'westanke', { atomgit: 'custom' }), 'custom')

  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    return jsonRes({ tag_name: 'v1.4.0', assets: [{ name: 'dsh-deepin-shell-1.4.0-win-x64-setup.exe', browser_download_url: 'http://atomgit/exe' }] })
  }
  const result = await checkForUpdate({
    providers: ['atomgit'], owner: 'westanke', repo: 'dsh-desktop-deepin',
    current: '1.3.1', arch: 'x64', platform: 'win32', fetchImpl,
  })
  assert.equal(result.provider, 'atomgit')
  assert.equal(result.asset.url, 'http://atomgit/exe')
  assert.match(calls[0], /api\.atomgit\.com\/api\/v5\/repos\/westanke163\/dsh-desktop-deepin/)
})

// ── 下载 ─────────────────────────────────────────────────────────────
test('downloadDeb 落盘字节、回报进度（流式）', async () => {
  const body = 'abcde'
  const written = {}
  const fsImpl = { writeFileSync: (p, d) => { written.path = p; written.data = d } }
  const fetchImpl = async () => ({
    ok: true,
    headers: { get: (k) => (k === 'content-length' ? String(body.length) : null) },
    body: {
      getReader() {
        let sent = false
        return {
          read: async () => {
            if (sent) return { done: true }
            sent = true
            return { done: false, value: new TextEncoder().encode(body) }
          },
        }
      },
    },
  })
  const progress = []
  const result = await downloadDeb({
    url: 'http://x/deb', destDir: '/tmp/updates', fileName: 'a.deb', fetchImpl, fsImpl,
    onProgress: (p) => progress.push(p),
  })
  assert.equal(result.bytes, body.length)
  assert.equal(result.path, '/tmp/updates/a.deb')
  assert.equal(new TextDecoder().decode(written.data), body)
  assert.ok(progress.includes(100))
})

// ── 提示文案与配置 ───────────────────────────────────────────────────
test('buildInstallMessage 含版本、路径、apt 命令、兼容说明', () => {
  const msg = buildInstallMessage({ version: 'v1.0.0', debPath: '/home/u/.dsh-desktop/updates/a.deb', provider: 'github' })
  assert.ok(msg.includes('v1.0.0'))
  assert.ok(msg.includes('sudo apt install "/home/u/.dsh-desktop/updates/a.deb"'))
  assert.ok(!msg.includes('vv1.0.0'))
  assert.ok(!msg.includes('./home/'))
  assert.ok(msg.includes('deepseek-harness-desktop'))
})

test('buildInstallMessage：Windows 提示立即运行安装程序，兼容 installerPath 与旧 debPath', () => {
  const msg = buildInstallMessage({
    version: 'v1.4.0', installerPath: 'C:\\Users\\u\\.dsh-desktop\\updates\\setup.exe',
    provider: 'gitee', platform: 'win32',
  })
  assert.match(msg, /是否立即运行安装程序/)
  assert.match(msg, /setup\.exe/)
  assert.match(msg, /更新源：gitee/)
  const legacy = buildInstallMessage({
    version: 'v1.4.0', debPath: 'C:\\setup.exe', platform: 'win32',
  })
  assert.match(legacy, /C:\\setup\.exe/)
})

test('DEFAULT_UPDATE_CONFIG 覆盖三平台且指向旧仓库名', () => {
  assert.deepEqual(DEFAULT_UPDATE_CONFIG.providers, ['gitee', 'github', 'atomgit'])
  assert.equal(DEFAULT_UPDATE_CONFIG.repo, 'dsh-desktop-deepin')
  assert.equal(DEFAULT_UPDATE_CONFIG.enabled, true)
})

test('resolveUpdateOptions：旧用户配置 enabled:false + 单数 provider 自动补齐新默认值', () => {
  const legacy = resolveUpdateOptions({
    enabled: false, provider: 'github', owner: 'westanke', repo: 'dsh-deepin-shell', autoDownload: false,
  })
  assert.equal(legacy.enabled, false)
  assert.deepEqual(legacy.providers, ['gitee', 'github', 'atomgit'])
  assert.deepEqual(legacy.providerOwners, { atomgit: 'westanke163' })
  assert.equal(legacy.downloadDir, '~/.dsh-desktop/updates')
  assert.equal(resolveUpdateOptions({ repo: 'dsh-deepin-shell' }).repo, 'dsh-desktop-deepin')
  assert.deepEqual(resolveUpdateOptions(undefined).providers, DEFAULT_UPDATE_CONFIG.providers)
  assert.deepEqual(resolveUpdateOptions({ providers: ['atomgit'] }).providers, ['atomgit'])
})

test('UOS 手动检查更新不被 updates.enabled=false 阻断，并每次重读用户配置', () => {
  const main = read('src/main.js')
  assert.match(main, /liveConfig = reloadConfig\(\)/)
  assert.match(main, /resolveUpdateOptions\(liveConfig\.updates\)/)
  assert.ok(!main.includes('自动更新已在配置中关闭'))
})
