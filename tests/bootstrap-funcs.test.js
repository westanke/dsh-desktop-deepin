import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BOOT = new URL('../tools/bootstrap.sh', import.meta.url).pathname
const src = readFileSync(BOOT, 'utf8')

function extractFn(name) {
  const re = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm')
  const m = src.match(re)
  assert.ok(m, `找不到函数 ${name}`)
  return m[0]
}

// 造一个隔离的 runtime：node-vX/bin/node（真实脚本）+ npm（软链到 .js）
function makeRuntime() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-boot-'))
  const nodeDir = join(root, 'runtime', 'node-v24.0.0', 'bin')
  mkdirSync(nodeDir, { recursive: true })
  const nodeReal = join(nodeDir, 'node')
  writeFileSync(nodeReal, '#!/bin/sh\n')
  const npmJs = join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  mkdirSync(join(npmJs, '..'), { recursive: true })
  writeFileSync(npmJs, '#!/usr/bin/env node\n')
  chmodSync(npmJs, 0o755)
  symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', join(nodeDir, 'npm'))
  // ~/.local/bin 下的 node 是指向真实 node 的软链（复现用户的场景）
  const localBin = join(root, 'localbin')
  mkdirSync(localBin)
  symlinkSync(nodeReal, join(localBin, 'node'))
  return { runtime: join(root, 'runtime'), nodeDir, localNode: join(localBin, 'node') }
}

test('select_npm_bin 在 set -u 下不炸，且解析软链 node 到真实 npm', () => {
  const { runtime, nodeDir, localNode } = makeRuntime()
  const script = `set -uo pipefail
${extractFn('select_npm_bin')}
printf '%s' "$(select_npm_bin '${localNode}' '${runtime}')"
`
  const out = execFileSync('bash', ['-c', script], { encoding: 'utf8' })
  assert.equal(out.trim(), join(nodeDir, 'npm'))
})

test('use_node_bin_on_path 把真实 runtime bin 放到 PATH 首位', () => {
  const { nodeDir, localNode } = makeRuntime()
  const script = `set -uo pipefail
NODE_BIN='${localNode}'
${extractFn('use_node_bin_on_path')}
use_node_bin_on_path
printf '%s' "\${PATH%%:*}"
`
  const out = execFileSync('bash', ['-c', script], { encoding: 'utf8' })
  assert.equal(out.trim(), nodeDir)
})
