import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadConfig } from '../src/config.js'

/**
 * Windows 上 bootstrap.ps1（PS5.1）用 Set-Content -Encoding UTF8 写回用户配置，
 * 那个编码带 BOM。Node 的 JSON.parse 不认 BOM，首字符 U+FEFF 会抛 Unexpected token。
 * loadConfig 必须在读取时去掉 BOM，否则配置被写回一次后下次启动全线崩溃。
 */
test('loadConfig：全局与用户配置带 UTF-8 BOM 时仍能解析（issue 截图 ConvertFrom-Json 后续）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-config-bom-'))
  try {
    const globalPath = join(dir, 'config.json')
    const userPath = join(dir, 'user-config.json')
    writeFileSync(globalPath, '\ufeff' + JSON.stringify({ launcher: { electron: 'E' }, kernel: { homeSubdir: 'hk' } }), 'utf8')
    // 用户份用 kernel 段（避开 launcher 的整体浅合并），单独验证 BOM 也能解析。
    writeFileSync(userPath, '\ufeff' + JSON.stringify({ kernel: { homeSubdir: 'uk' } }), 'utf8')
    const cfg = loadConfig({ shellRoot: dir, globalConfig: globalPath, userConfig: userPath, home: dir, platform: 'linux', env: {} })
    // electron 是路径字段，会被 expandPaths 锚定到 shellRoot，所以断言结尾即可。
    assert.ok(cfg.launcher.electron.endsWith('/E'), '带 BOM 的全局配置应被解析')
    assert.ok(cfg.kernel.homeSubdir.endsWith('/uk'), '带 BOM 的用户配置应被解析并覆盖')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
