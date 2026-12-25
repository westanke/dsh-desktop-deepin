import test from 'node:test'
import assert from 'node:assert/strict'
import { repairWindowsPath, windowsSystemDirs, systemBin } from '../src/win-system.js'

const ENV = { SystemRoot: 'C:\\Windows' }

test('repairWindowsPath：IL5VIJ 裁剪 PATH 补齐 System32 与 PowerShell 子目录', () => {
  const trimmed = 'C:\\Users\\Administrator\\AppData\\Local\\dsh-deepin-shell\\runtime\\node-v24.24.0-win-x64\\node-v24.24.0-win-x64;'
  const out = repairWindowsPath(trimmed, {
    nodeBinDir: 'C:\\Users\\Administrator\\AppData\\Local\\dsh-deepin-shell\\runtime\\node-v24.24.0-win-x64',
    env: ENV,
    platform: 'win32',
  })
  const parts = out.split(';')
  assert.equal(parts[0], 'C:\\Users\\Administrator\\AppData\\Local\\dsh-deepin-shell\\runtime\\node-v24.24.0-win-x64')
  assert.ok(parts.includes('C:\\Windows\\System32'))
  assert.ok(parts.includes('C:\\Windows\\System32\\WindowsPowerShell\\v1.0'))
  assert.ok(parts.includes('C:\\Windows'))
  assert.ok(parts.includes(trimmed.replace(/;$/, '')))
  assert.equal(new Set(parts).size, parts.length, '不重复追加系统目录')
})

test('repairWindowsPath：空 PATH 也能补齐，非 Windows 原样返回', () => {
  const out = repairWindowsPath(undefined, { env: ENV, platform: 'win32' })
  assert.deepEqual(out.split(';'), windowsSystemDirs(ENV))
  assert.equal(repairWindowsPath('/usr/bin:/bin', { platform: 'linux' }), '/usr/bin:/bin')
})

test('systemBin：从 PowerShell 子目录定位 powershell.exe，从 System32 定位 taskkill.exe', () => {
  // 本机 System32 下没有 powershell.exe，实际在 WindowsPowerShell\v1.0（IL5VIJ 实测）
  const present = new Set([
    'C:\\Windows\\System32\\taskkill.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ])
  const exists = (p) => present.has(p)
  assert.equal(systemBin('powershell.exe', { env: ENV, exists, platform: 'win32' }),
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(systemBin('taskkill.exe', { env: ENV, exists, platform: 'win32' }),
    'C:\\Windows\\System32\\taskkill.exe')
  assert.equal(systemBin('missing.exe', { env: ENV, exists, platform: 'win32' }), null)
  assert.equal(systemBin('powershell.exe', { env: ENV, exists, platform: 'linux' }), null)
})
