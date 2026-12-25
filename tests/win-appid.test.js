import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const ROOT = new URL('..', import.meta.url).pathname
const read = (rel) => readFileSync(ROOT + rel, 'utf8')

test('IL5VP5：Electron 在创建任何 UI 前设置与安装包一致的 AppUserModelID', () => {
  const main = read('src/main.js')
  const nsi = read('tools/installer.nsi')
  assert.match(nsi, /!define\s+APP_ID\s+"dsh-deepin-shell"/)
  assert.match(main, /const\s+APP_USER_MODEL_ID\s*=\s*'dsh-deepin-shell'/)
  assert.match(main, /app\.setAppUserModelId\(APP_USER_MODEL_ID\)/)
  const setPos = main.indexOf('app.setAppUserModelId(APP_USER_MODEL_ID)')
  const readyPos = main.indexOf('app.whenReady()')
  assert.ok(setPos > 0 && setPos < readyPos, 'setAppUserModelId 必须在 app.whenReady 之前')
})

test('IL5VP5：安装器给主快捷方式写 System.AppUserModel.ID，且辅助脚本保留 BOM', () => {
  const nsi = read('tools/installer.nsi')
  const callPos = nsi.indexOf('set-shortcut-appid.ps1')
  assert.ok(callPos > 0)
  assert.ok(nsi.indexOf('CreateShortCut "$DESKTOP\\${APP_NAME}.lnk"') < callPos)
  assert.match(nsi, /-AppId\s+"\$\{APP_ID\}"/)
  const raw = readFileSync(ROOT + 'tools/set-shortcut-appid.ps1')
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'PowerShell 脚本需保留 UTF-8 BOM')
  const ps1 = raw.toString('utf8')
  assert.match(ps1, /SHGetPropertyStoreFromParsingName/)
  assert.match(ps1, /9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3/)
})

test('IL5VIJ：启动器与内核停止链路均做了 Windows PATH / 绝对路径修复', () => {
  const launch = read('tools/launch.js')
  const main = read('src/main.js')
  const kp = read('src/kernel-process.js')
  assert.match(launch, /repairWindowsPath/)
  assert.match(main, /systemBin\('powershell\.exe'/)
  assert.match(main, /repairWindowsPath\(process\.env\.PATH/)
  assert.match(kp, /systemBin\('taskkill\.exe'/)
})

test('IL5WOG：Windows 下载完成后拉起安装程序并退出旧壳', () => {
  const main = read('src/main.js')
  assert.match(main, /buttons:\s*\['立即安装',\s*'稍后'\]/)
  assert.match(main, /await shell\.openPath\(path\)/)
  assert.match(main, /shuttingDown\s*=\s*true\s*\n\s*app\.quit\(\)/)
  assert.match(main, /providerOwners:\s*updates\.providerOwners/)
})

test('UOS/Linux：apt 命令用绝对路径不带 ./，内核更新用 systemBash 与 PATH 兜底', () => {
  const main = read('src/main.js')
  const launch = read('tools/launch.js')
  const debInstall = read('src/deb-install.js')
  // 兜底命令改由 deb-install.js 统一生成（绝对路径、不带 ./）。
  assert.match(main, /clipboard\.writeText\(buildManualInstallCommand\(path\)\)/)
  assert.match(debInstall, /sudo apt install "\$\{debPath\}"/)
  assert.doesNotMatch(debInstall, /sudo apt install "\.\/\$\{/)
  assert.match(main, /systemBash\(\)/)
  assert.match(main, /ensureUnixSystemPath\(process\.env\.PATH/)
  assert.match(launch, /ensureUnixSystemPath\(process\.env\.PATH\)/)
})

test('UOS/Linux：更新走系统图形包安装器，等同用户双击 deb', () => {
  const main = read('src/main.js')
  const debInstall = read('src/deb-install.js')
  assert.match(debInstall, /deepin-deb-installer/)
  assert.match(debInstall, /'gdebi'/)
  assert.match(main, /resolveDebInstallPlan\(/)
  assert.match(debInstall, /spawnImpl\(plan\.command, args, \{ detached: true/)
  // 装完后盯着系统里的包版本，装好就问要不要重启。
  assert.match(main, /dpkg-query/)
  assert.match(main, /app\.relaunch\(\)/)
})
