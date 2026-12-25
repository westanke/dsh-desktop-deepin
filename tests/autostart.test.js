import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  APP_ID, APP_NAME, RUN_KEY, quotePath, resolveLaunchCommand, autostartTarget,
  buildDesktopEntry, autostartStatus, setAutostart,
} from '../src/autostart.js'

function memFs(initial = {}) {
  const files = new Map(Object.entries(initial))
  return {
    files,
    existsSync: (p) => files.has(p),
    readFileSync: (p) => {
      if (!files.has(p)) throw new Error(`ENOENT: ${p}`)
      return files.get(p)
    },
    writeFileSync: (p, data) => { files.set(p, String(data)) },
    mkdirSync: () => {},
    unlinkSync: (p) => {
      if (!files.has(p)) throw new Error(`ENOENT: ${p}`)
      files.delete(p)
    },
  }
}

test('quotePath：含空格加引号，普通路径不动', () => {
  assert.equal(quotePath('/opt/app/bin/start'), '/opt/app/bin/start')
  assert.equal(quotePath('/opt/my app/start'), '"/opt/my app/start"')
})

test('resolveLaunchCommand：Linux 优先系统/包内启动包装脚本，缺时退 bootstrap.sh run', () => {
  const home = '/home/tester'
  const shellRoot = '/opt/dsh-deepin-shell'
  const desktop = join(home, '.config', 'autostart', `${APP_ID}.desktop`)
  const fsImpl = memFs({ [join(shellRoot, 'bin', 'dsh-deepin-shell')]: '#!/bin/sh\n' })
  assert.equal(resolveLaunchCommand({ platform: 'linux', shellRoot, fsImpl }), join(shellRoot, 'bin', 'dsh-deepin-shell'))
  assert.equal(autostartTarget({ platform: 'linux', home }).path, desktop)

  const devFs = memFs({ [join(shellRoot, 'tools', 'bootstrap.sh')]: '#!/bin/bash\n' })
  assert.equal(resolveLaunchCommand({ platform: 'linux', shellRoot, fsImpl: devFs }), `bash ${join(shellRoot, 'tools', 'bootstrap.sh')} run`)
})

test('Linux 开启/关闭开机启动：写删 .desktop 并如实回报状态', () => {
  const home = '/home/tester'
  const shellRoot = '/opt/dsh-deepin-shell'
  const fsImpl = memFs({ [join(shellRoot, 'bin', 'dsh-deepin-shell')]: '#!/bin/sh\n' })
  const ctx = { platform: 'linux', home, shellRoot, fsImpl }
  const target = autostartTarget(ctx).path

  assert.equal(autostartStatus(ctx).enabled, false)
  const on = setAutostart(true, ctx)
  assert.equal(on.ok, true)
  assert.equal(on.enabled, true)
  assert.equal(autostartStatus(ctx).enabled, true)
  const content = fsImpl.readFileSync(target)
  assert.match(content, /^\[Desktop Entry\]/m)
  assert.match(content, new RegExp(`^Exec=${join(shellRoot, 'bin', 'dsh-deepin-shell')}$`, 'm'))
  assert.match(content, /^X-GNOME-Autostart-enabled=true$/m)

  const off = setAutostart(false, ctx)
  assert.equal(off.ok, true)
  assert.equal(off.enabled, false)
  assert.equal(fsImpl.existsSync(target), false)
})

test('Linux .desktop 带 X-GNOME-Autostart-enabled=false 视为未开启', () => {
  const home = '/home/tester'
  const shellRoot = '/opt/dsh-deepin-shell'
  const target = join(home, '.config', 'autostart', `${APP_ID}.desktop`)
  const fsImpl = memFs({
    [target]: buildDesktopEntry('/usr/bin/dsh-deepin-shell').replace('=true', '=false'),
  })
  assert.equal(autostartStatus({ platform: 'linux', home, shellRoot, fsImpl }).enabled, false)
})

test('Windows 开机启动：写删 HKCU Run 并回报状态', () => {
  const shellRoot = 'C:\\Users\\tester\\AppData\\Local\\Programs\\dsh-deepin-shell'
  const reg = new Map()
  const runCmd = (cmd, args) => {
    assert.equal(cmd, 'reg.exe')
    if (args[0] === 'query') {
      const value = reg.get(`${args[1]}|${args[3]}`)
      return value === undefined
        ? { status: 1, stdout: '', stderr: 'ERROR: The system was unable to find the specified registry key or value.' }
        : { status: 0, stdout: `    ${args[3]}    REG_SZ    ${value}\r\n` }
    }
    if (args[0] === 'add') {
      reg.set(`${args[1]}|${args[3]}`, args[7])
      return { status: 0, stdout: 'The operation completed successfully.' }
    }
    if (args[0] === 'delete') {
      reg.delete(`${args[1]}|${args[3]}`)
      return { status: 0, stdout: 'The operation completed successfully.' }
    }
    return { status: 1 }
  }
  const fsImpl = memFs({ [join(shellRoot, 'launcher.vbs')]: '' })
  const ctx = { platform: 'win32', shellRoot, fsImpl, runCmd }
  assert.equal(autostartTarget(ctx).key, RUN_KEY)
  assert.equal(autostartTarget(ctx).name, APP_NAME)

  assert.equal(autostartStatus(ctx).enabled, false)
  const on = setAutostart(true, ctx)
  assert.equal(on.ok, true)
  assert.equal(on.enabled, true)
  assert.equal(reg.get(`${RUN_KEY}|${APP_NAME}`), `wscript.exe ${quotePath(join(shellRoot, 'launcher.vbs'))}`)

  const off = setAutostart(false, ctx)
  assert.equal(off.ok, true)
  assert.equal(autostartStatus(ctx).enabled, false)
})

test('不支持的平台与缺失启动器都给出明确失败', () => {
  const ctx = { platform: 'darwin', home: '/home/tester', shellRoot: '/opt' }
  assert.equal(autostartStatus(ctx).supported, false)
  assert.equal(setAutostart(true, ctx).ok, false)

  const linuxNoLauncher = { platform: 'linux', home: '/home/tester', shellRoot: '/opt/empty', fsImpl: memFs() }
  const res = setAutostart(true, linuxNoLauncher)
  assert.equal(res.ok, false)
  assert.match(res.error, /启动器/)
})
