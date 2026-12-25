import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEB_GUI_INSTALLERS, DEB_INSTALL_MODES,
  pickDebGuiInstaller, resolveDebInstallPlan, buildDebInstallArgs,
  buildManualInstallCommand, compareVersions, makeDebLookup, runDebInstall,
} from '../src/deb-install.js'
import { EventEmitter } from 'node:events'

test('图形安装器优先级：Deepin/UOS 的软件包安装器优先于 GDebi', () => {
  assert.deepEqual([...DEB_GUI_INSTALLERS], ['deepin-deb-installer', 'gdebi'])
  const all = () => '/usr/bin/x'
  assert.equal(pickDebGuiInstaller(all), 'deepin-deb-installer')
  const onlyGdebi = (n) => (n === 'gdebi' ? '/usr/bin/gdebi' : null)
  assert.equal(pickDebGuiInstaller(onlyGdebi), 'gdebi')
  assert.equal(pickDebGuiInstaller(() => null), null)
})

test('resolveDebInstallPlan：首选 GUI，其次 pkexec，最后手动', () => {
  const gui = resolveDebInstallPlan({ lookup: () => '/usr/bin/x' })
  assert.equal(gui.mode, DEB_INSTALL_MODES.GUI)
  assert.equal(gui.command, 'deepin-deb-installer')
  assert.equal(gui.label, '软件包安装器')

  const noGui = resolveDebInstallPlan({ lookup: (n) => (n === 'pkexec' ? '/usr/bin/pkexec' : null) })
  assert.equal(noGui.mode, DEB_INSTALL_MODES.PKEXEC)
  assert.equal(noGui.command, 'pkexec')

  const none = resolveDebInstallPlan({ lookup: () => null })
  assert.equal(none.mode, DEB_INSTALL_MODES.MANUAL)
  assert.equal(none.command, '')
})

test('GUI 模式参数只有 deb 路径；pkexec 模式走 apt-get install -y', () => {
  const gui = { mode: DEB_INSTALL_MODES.GUI, command: 'deepin-deb-installer' }
  assert.deepEqual(buildDebInstallArgs(gui, '/home/u/a.deb'), ['/home/u/a.deb'])
  const pk = { mode: DEB_INSTALL_MODES.PKEXEC, command: 'pkexec' }
  assert.deepEqual(buildDebInstallArgs(pk, '/home/u/a.deb'), ['apt-get', 'install', '-y', '/home/u/a.deb'])
  assert.deepEqual(buildDebInstallArgs({ mode: DEB_INSTALL_MODES.MANUAL }, '/home/u/a.deb'), [])
})

test('手动兜底命令用绝对路径，不出现 .//home 之类拼接', () => {
  assert.equal(buildManualInstallCommand('/home/u/.dsh-desktop/updates/a.deb'),
    'sudo apt install "/home/u/.dsh-desktop/updates/a.deb"')
})

test('compareVersions 忽略 v 前缀与后缀，按三段数字比较', () => {
  assert.equal(compareVersions('1.4.3', '1.4.2'), 1)
  assert.equal(compareVersions('v1.4.2', '1.4.2'), 0)
  assert.equal(compareVersions('1.4', '1.4.0'), 0)
  assert.equal(compareVersions('1.3.9', '1.4.0'), -1)
  assert.equal(compareVersions('2.0.0', '1.9.9'), 1)
})

test('makeDebLookup 在 PATH 之外仍能命中系统常规目录', () => {
  const lookup = makeDebLookup({ pathValue: '/nonexistent-dir' })
  // /usr/bin 或 /bin 里必然有 sh；用 PATH 为空的环境验证兜底目录生效。
  assert.ok(lookup('sh'), '应能在系统常规目录找到 sh')
  assert.equal(lookup('definitely-not-a-real-command-xyz'), null)
})

test('runDebInstall：GUI 模式用 detached 拉起安装器，不等它退出', async () => {
  const calls = []
  const child = new EventEmitter()
  child.unref = () => { calls.push('unref') }
  const spawnImpl = (cmd, args, opts) => { calls.push([cmd, args, opts]); return child }
  await runDebInstall({ mode: DEB_INSTALL_MODES.GUI, command: 'deepin-deb-installer' }, '/tmp/a.deb', { spawnImpl })
  assert.equal(calls[0][0], 'deepin-deb-installer')
  assert.deepEqual(calls[0][1], ['/tmp/a.deb'])
  assert.equal(calls[0][2].detached, true)
  assert.ok(calls.includes('unref'), '应 unref，避免拖着主进程不放')
})

test('runDebInstall：pkexec 模式等退出码，非 0 时带出 stderr', async () => {
  const child = new EventEmitter()
  child.stderr = new EventEmitter()
  const spawnImpl = () => child
  const p = runDebInstall({ mode: DEB_INSTALL_MODES.PKEXEC, command: 'pkexec' }, '/tmp/a.deb', { spawnImpl })
  await new Promise((r) => setTimeout(r, 10))
  child.stderr.emit('data', 'Error executing command as another user\n')
  child.emit('exit', 126)
  await assert.rejects(p, /Error executing command as another user/)
})

test('runDebInstall：pkexec 退出码 0 视为安装成功', async () => {
  const child = new EventEmitter()
  child.stderr = new EventEmitter()
  const p = runDebInstall({ mode: DEB_INSTALL_MODES.PKEXEC, command: 'pkexec' }, '/tmp/a.deb', { spawnImpl: () => child })
  await new Promise((r) => setTimeout(r, 10))
  child.emit('exit', 0)
  await p
})
