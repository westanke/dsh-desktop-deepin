/**
 * 换行符口径回归：Windows 文本必须 CRLF，shell 脚本必须 LF。
 *
 * 背景：仓库一度没有 .gitattributes，launcher.bat 在 git 里存的是 LF。
 * 本机 core.autocrlf=input 让工作区是 CRLF，本地 `npm test` 全绿，
 * 但 CI 全新 checkout 拿到的是 LF，tests/platform-windows.test.js 的
 * 「应为 CRLF」断言直接失败——自 v1.4.0 起每次 CI 都红。
 *
 * 这里把口径钉死：属性规则不能被删，构建脚本必须自行归一化。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { toCrLf, toLf } from '../tools/text-eol.mjs'

// 路径相对工程根（tests/ 的上一级），不是相对本测试文件。
const read = (p) => readFileSync(new URL(p, new URL('../', import.meta.url)))

test('.gitattributes 钉死换行口径：.bat CRLF、.sh LF、.vbs 二进制', () => {
  const attr = read('.gitattributes').toString('utf8')
  assert.match(attr, /^\*\.bat\s+text\s+eol=crlf$/m, '.bat 必须 eol=crlf')
  assert.match(attr, /^\*\.cmd\s+text\s+eol=crlf$/m, '.cmd 必须 eol=crlf')
  assert.match(attr, /^\*\.ps1\s+text\s+eol=crlf$/m, '.ps1 必须 eol=crlf')
  assert.match(attr, /^\*\.sh\s+text\s+eol=lf$/m, '.sh 必须 eol=lf')
  assert.match(attr, /^\*\.vbs\s+-text$/m, '.vbs 是 UTF-16，必须按二进制处理')
})

test('launcher.bat 工作区是 CRLF（cmd.exe 解析依赖）', () => {
  const raw = read('launcher.bat')
  assert.equal([...raw].some((b) => b > 127), false, '必须纯 ASCII')
  const text = raw.toString('ascii')
  assert.ok(text.includes('\r\n'), '应含 CRLF')
  assert.equal(text.replace(/\r\n/g, '').includes('\n'), false, '不应残留裸 LF')
})

test('bootstrap.sh 是 LF（CRLF 会让 bash 报 \\r: command not found）', () => {
  const text = read('tools/bootstrap.sh').toString('utf8')
  assert.equal(text.includes('\r\n'), false, '不应含 CRLF')
})

test('toCrLf / toLf 互为逆运算且幂等', () => {
  const lf = 'a\nb\nc\n'
  const crlf = 'a\r\nb\r\nc\r\n'
  assert.equal(toCrLf(lf), crlf)
  assert.equal(toCrLf(crlf), crlf, '已是 CRLF 不应重复加 CR')
  assert.equal(toLf(crlf), lf)
  assert.equal(toLf(lf), lf, '已是 LF 不应改动')
  assert.equal(toCrLf(toLf(crlf)), crlf)
  assert.equal(toLf(toCrLf(lf)), lf)
})

test('toCrLf / toLf 接受 Buffer', () => {
  assert.equal(toCrLf(Buffer.from('x\n', 'utf8')), 'x\r\n')
  assert.equal(toLf(Buffer.from('x\r\n', 'utf8')), 'x\n')
})

test('Windows 构建脚本打包前自行归一化换行（不依赖检出方式）', () => {
  const src = read('tools/build-windows.mjs').toString('utf8')
  assert.ok(src.includes('normalizeLineEndings'), '构建前必须调换行归一化')
  assert.ok(src.includes('toCrLf') && src.includes('toLf'), '必须用统一口径的归一化函数')
})
