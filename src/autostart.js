/**
 * 开机启动开关（Linux/XDG autostart + Windows HKCU Run）。
 *
 * - Linux/Deepin/UOS：写 ~/.config/autostart/dsh-deepin-shell.desktop，
 *   由桌面会话在登录时自动拉起。删除该文件即关闭，不需要 root。
 * - Windows：写 HKCU\Software\Microsoft\Windows\CurrentVersion\Run 的
 *   「DeepSeek Harness 桌面壳」值，指向静默启动器 launcher.vbs，无黑框。
 *
 * 文件系统与命令执行全部注入，本模块无 Electron 依赖，便于单测。
 * @module autostart
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { isWindows } from './platform.js'

export const APP_ID = 'dsh-deepin-shell'
export const APP_NAME = 'DeepSeek Harness 桌面壳'
export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

const DEFAULT_FS = { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync }

function defaultRunCmd(cmd, args, opts) {
  return spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts })
}

/** 给 XDG Exec 或注册表命令里的路径加引号（仅在含空格时）。 */
export function quotePath(value) {
  const s = String(value ?? '')
  return /\s/.test(s) ? `"${s}"` : s
}

/**
 * 解析开机启动要执行的命令。
 * 优先用系统/包内启动包装脚本（它会补齐运行时并启动 launch.js），
 * 开发工作区没有包装脚本时退到 bootstrap.sh run。
 */
export function resolveLaunchCommand({ platform = process.platform, shellRoot = '', fsImpl = DEFAULT_FS } = {}) {
  const root = String(shellRoot ?? '')
  if (isWindows(platform)) {
    const vbs = root ? join(root, 'launcher.vbs') : ''
    const bat = root ? join(root, 'launcher.bat') : ''
    if (vbs && fsImpl.existsSync(vbs)) return `wscript.exe ${quotePath(vbs)}`
    if (bat && fsImpl.existsSync(bat)) return `${quotePath(bat)} --silent`
    return null
  }
  if (platform !== 'linux') return null
  for (const candidate of ['/usr/bin/dsh-deepin-shell', root ? join(root, 'bin', 'dsh-deepin-shell') : '']) {
    if (candidate && fsImpl.existsSync(candidate)) return quotePath(candidate)
  }
  const bootstrap = root ? join(root, 'tools', 'bootstrap.sh') : ''
  if (bootstrap && fsImpl.existsSync(bootstrap)) return `bash ${quotePath(bootstrap)} run`
  return null
}

/** 开机自启项的位置（Linux 为 .desktop 绝对路径，Windows 为注册表键/值名）。 */
export function autostartTarget({ platform = process.platform, home = homedir() } = {}) {
  if (isWindows(platform)) return { supported: true, method: 'registry', key: RUN_KEY, name: APP_NAME }
  if (platform === 'linux') {
    return { supported: true, method: 'xdg', path: join(home, '.config', 'autostart', `${APP_ID}.desktop`) }
  }
  return { supported: false, method: null }
}

/** 生成 Linux XDG .desktop 内容。 */
export function buildDesktopEntry(command, { name = APP_NAME, icon = APP_ID } = {}) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    `Name=${name}`,
    'Comment=面向 Deepin / UOS 的 DeepSeek Harness 桌面壳（开机自启）',
    `Exec=${command}`,
    `Icon=${icon}`,
    'Terminal=false',
    'Categories=Development;',
    'X-GNOME-Autostart-enabled=true',
    'NoDisplay=false',
    'StartupNotify=true',
    '',
  ].join('\n')
}

function windowsRegQuery({ runCmd = defaultRunCmd }) {
  return runCmd('reg.exe', ['query', RUN_KEY, '/v', APP_NAME])
}

function windowsRegValue(output) {
  const line = String(output ?? '').split(/\r?\n/).find((l) => /\bREG_SZ\b/i.test(l))
  if (!line) return null
  const idx = line.indexOf('REG_SZ')
  return line.slice(idx + 'REG_SZ'.length).trim()
}

/**
 * 查询开机启动状态。
 * @returns {{supported:boolean, enabled:boolean, method:string|null, target:object, command:string|null, error?:string}}
 */
export function autostartStatus({
  platform = process.platform,
  home = homedir(),
  shellRoot = '',
  fsImpl = DEFAULT_FS,
  runCmd = defaultRunCmd,
} = {}) {
  const target = autostartTarget({ platform, home })
  const command = resolveLaunchCommand({ platform, shellRoot, fsImpl })
  if (!target.supported) {
    return { supported: false, enabled: false, method: null, target, command: null }
  }
  if (target.method === 'xdg') {
    let enabled = false
    try {
      if (fsImpl.existsSync(target.path)) {
        const text = fsImpl.readFileSync(target.path, 'utf8')
        const disabled = /^X-GNOME-Autostart-enabled\s*=\s*false\s*$/im.test(text)
        enabled = !disabled && /^Exec\s*=/im.test(text)
      }
    } catch (error) {
      return { supported: true, enabled: false, method: 'xdg', target, command, error: String(error?.message ?? error) }
    }
    return { supported: true, enabled, method: 'xdg', target, command }
  }
  const res = windowsRegQuery({ runCmd })
  const value = res?.status === 0 ? windowsRegValue(res.stdout) : null
  return {
    supported: true,
    enabled: Boolean(value),
    method: 'registry',
    target,
    command: value ?? command,
  }
}

/**
 * 开启或关闭开机启动。
 * @param {boolean} enabled
 * @returns {{ok:boolean, enabled:boolean, error?:string, target:object}}
 */
export function setAutostart(enabled, {
  platform = process.platform,
  home = homedir(),
  shellRoot = '',
  fsImpl = DEFAULT_FS,
  runCmd = defaultRunCmd,
} = {}) {
  const ctx = { platform, home, shellRoot, fsImpl, runCmd }
  const target = autostartTarget(ctx)
  if (!target.supported) {
    return { ok: false, enabled: false, target, error: `当前平台不支持开机启动设置（${platform}）` }
  }
  if (target.method === 'xdg') {
    try {
      if (enabled) {
        const command = resolveLaunchCommand(ctx)
        if (!command) return { ok: false, enabled: false, target, error: '未找到可用于开机启动的启动器' }
        fsImpl.mkdirSync(dirname(target.path), { recursive: true })
        fsImpl.writeFileSync(target.path, buildDesktopEntry(command), 'utf8')
      } else if (fsImpl.existsSync(target.path)) {
        fsImpl.unlinkSync(target.path)
      }
      const status = autostartStatus(ctx)
      return { ok: status.enabled === Boolean(enabled), enabled: status.enabled, target, error: status.error }
    } catch (error) {
      return { ok: false, enabled: false, target, error: String(error?.message ?? error) }
    }
  }
  const current = autostartStatus(ctx)
  if (enabled) {
    const command = resolveLaunchCommand(ctx)
    if (!command) return { ok: false, enabled: false, target, error: '未找到可用于开机启动的启动器' }
    const res = runCmd('reg.exe', ['add', RUN_KEY, '/v', APP_NAME, '/t', 'REG_SZ', '/d', command, '/f'])
    if (res?.status !== 0) {
      return { ok: false, enabled: false, target, error: String(res?.stderr || res?.error?.message || `reg add 退出码 ${res?.status}`) }
    }
  } else if (current.enabled) {
    const res = runCmd('reg.exe', ['delete', RUN_KEY, '/v', APP_NAME, '/f'])
    if (res?.status !== 0) {
      return { ok: false, enabled: true, target, error: String(res?.stderr || res?.error?.message || `reg delete 退出码 ${res?.status}`) }
    }
  }
  const status = autostartStatus(ctx)
  return { ok: status.enabled === Boolean(enabled), enabled: status.enabled, target }
}
