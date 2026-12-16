import test from 'node:test'
import assert from 'node:assert/strict'
import { terminalLaunchArgs } from '../src/platform.js'

test('deepin-terminal 用 -C/--run-script，不用 GNOME 的 -- cmd（否则弹空窗口）', () => {
  const args = terminalLaunchArgs('deepin-terminal', "bash install.sh; echo $? > done")
  assert.equal(args[0], '-C')
  assert.equal(args[1], "bash install.sh; echo $? > done")
  assert.ok(args.includes('--keep-open'), '应带 --keep-open 让窗口执行后保留')
  assert.ok(!args.includes('--'), '不应出现 GNOME 风格 -- 分隔符')
})

test('konsole 仍用 -e bash -lc', () => {
  const args = terminalLaunchArgs('konsole', 'echo hi')
  assert.deepEqual(args.slice(0, 2), ['-e', 'bash'])
})

test('gnome-terminal 用 -- bash -lc', () => {
  const args = terminalLaunchArgs('gnome-terminal', 'echo hi')
  assert.deepEqual(args, ['--', 'bash', '-lc', 'echo hi'])
})
