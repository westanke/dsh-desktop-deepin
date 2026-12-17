import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isWindows, pathDelimiter, exeSuffix, userConfigPath, userDataDir, runtimeDir,
  resolveTimezone,
} from '../src/platform.js'
import { buildKernelEnv } from '../src/kernel-args.js'
import { kernelBinFromDsh } from '../src/runtime-detect.js'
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
