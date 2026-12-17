/** win-log 纯逻辑单测（续四问题二：统一 dsh.log）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LOG_NAME, SESSION_NAME, DEDUPE_WINDOW_MS, logPath, sessionPath,
  shouldTruncate, formatLine, initLog, appendLog,
} from '../src/win-log.js'

test('logPath/sessionPath 落在安装根', () => {
  assert.equal(logPath('D:\\dsh'), join('D:\\dsh', LOG_NAME))
  assert.equal(sessionPath('D:\\dsh'), join('D:\\dsh', SESSION_NAME))
})

test('shouldTruncate：无标记→重建，损坏→重建，窗口内重复→不重建，超窗→重建', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wl-'))
  assert.equal(shouldTruncate(dir, 10000), true, '无标记')
  const marker = sessionPath(dir)
  writeFileSync(marker, 'garbage', 'utf8')
  assert.equal(shouldTruncate(dir, 10000), true, '损坏标记')
  writeFileSync(marker, '9000', 'utf8')
  assert.equal(shouldTruncate(dir, 10000), false, '窗口内重复启动不截断')
  assert.equal(shouldTruncate(dir, 9000 + DEDUPE_WINDOW_MS + 1), true, '超窗重建')
})

test('formatLine 统一 <时间> [tag] 内容 且 UTF-8 换行', () => {
  const d = new Date(2026, 11, 17, 9, 5, 3)
  const line = formatLine('launch', 'hello', d)
  assert.match(line, /^2026-12-17 09:05:03 \[launch\] hello\n$/)
})

test('initLog/appendLog：重建写会话头、追加不覆盖、刷新标记', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wl2-'))
  const now = 10000
  const r1 = initLog(dir, { tag: 'launch', version: '1.3.0', pid: 111, now })
  assert.equal(r1.fresh, true)
  assert.ok(existsSync(logPath(dir)))
  assert.match(readFileSync(logPath(dir), 'utf8'), /本次启动 .* v1\.3\.0 \/ PID 111/)
  assert.equal(readFileSync(sessionPath(dir), 'utf8'), String(now))
  // 窗口内重复：不截断，追加一行
  const r2 = initLog(dir, { tag: 'launch', version: '1.3.0', pid: 222, now: now + 100 })
  assert.equal(r2.fresh, false)
  const text = readFileSync(logPath(dir), 'utf8')
  assert.match(text, /重复启动 PID 222/)
  assert.match(text, /PID 111/, '第一实例的会话头仍在，没被清空')
  appendLog(dir, 'plugins', '插件已齐')
  assert.match(readFileSync(logPath(dir), 'utf8'), /\[plugins\] 插件已齐/)
})
