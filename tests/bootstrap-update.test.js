import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname
const BOOT = join(ROOT, 'tools', 'bootstrap.sh')
const SRC = readFileSync(BOOT, 'utf8')
const SCRATCH = join(ROOT, '.scratch')

function makeScratchHome(name) {
  mkdirSync(SCRATCH, { recursive: true })
  return mkdtempSync(join(SCRATCH, name))
}

function resolveDshPrefixFn() {
  const re = /^resolve_dsh_prefix\(\) \{[\s\S]*?^\}/m
  const m = SRC.match(re)
  assert.ok(m, '找不到函数 resolve_dsh_prefix')
  return m[0]
}

test('resolve_dsh_prefix：从真实 dsh 入口反推所属 npm prefix', () => {
  const home = makeScratchHome('dsh-prefix-')
  const prefix = join(home, 'runtime', 'node-v24.24.0-linux-x64')
  const pkg = join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  mkdirSync(join(pkg, '..'), { recursive: true })
  writeFileSync(pkg, '#!/bin/sh\n')
  const bin = join(prefix, 'bin', 'dsh')
  mkdirSync(join(bin, '..'), { recursive: true })
  symlinkSync('../lib/node_modules/@deepseek-ai/dsh/lib/bin.js', bin)

  const script = `set -uo pipefail\n${resolveDshPrefixFn()}\nprintf '%s' "$(resolve_dsh_prefix '${bin}')"\n`
  const out = execFileSync('bash', ['-c', script], { encoding: 'utf8' })
  assert.equal(out.trim(), prefix)
})

test('update-dsh：就地更新配置指向的那份内核，而非盲目装到 npm-global', () => {
  const home = makeScratchHome('dsh-update-')
  const runtime = join(home, '.dsh-desktop', 'runtime')
  const nodePrefix = join(runtime, 'node-v24.24.0-linux-x64')
  const nodeBin = join(nodePrefix, 'bin')
  mkdirSync(nodeBin, { recursive: true })
  const nodeReal = join(nodeBin, 'node')
  writeFileSync(nodeReal, '#!/bin/sh\n[ "$1" = "--version" ] && echo v24.24.0\nexit 0\n')
  const fakeNpm = join(nodeBin, 'npm')
  writeFileSync(fakeNpm, `#!/bin/sh
if [ "$1" = "--version" ]; then echo 11.21.3; exit 0; fi
prefix=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--prefix" ]; then prefix="$2"; shift 2; else shift; fi
done
printf '%s\n' "$prefix" >>"${join(home, 'npm-prefixes.log')}"
mkdir -p "$prefix/bin" "$prefix/lib/node_modules/@deepseek-ai/dsh/lib"
printf '#!/bin/sh\\n[ "$1" = "--version" ] && echo 0.3.0-rc.9\\nexit 0\\n' > "$prefix/lib/node_modules/@deepseek-ai/dsh/lib/bin.js"
ln -sf '../lib/node_modules/@deepseek-ai/dsh/lib/bin.js' "$prefix/bin/dsh"
exit 0
`)
  const fakeElectron = join(runtime, 'electron-v45.3.0', 'electron')
  mkdirSync(join(fakeElectron, '..'), { recursive: true })
  writeFileSync(fakeElectron, '#!/bin/sh\necho v45.3.0\n')

  const activeDsh = join(nodeBin, 'dsh')
  const activePkgBin = join(nodePrefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  mkdirSync(join(activePkgBin, '..'), { recursive: true })
  writeFileSync(activePkgBin, '#!/bin/sh\n[ "$1" = "--version" ] && echo 0.3.0-rc.2\nexit 0\n')
  symlinkSync('../lib/node_modules/@deepseek-ai/dsh/lib/bin.js', activeDsh)
  chmodSync(activePkgBin, 0o755)
  const cfgDir = join(home, '.config', 'dsh-deepin-shell')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
    launcher: {
      electron: fakeElectron,
      nodeBinDir: nodeBin,
      systemDsh: activeDsh,
    },
  }, null, 2) + '\n')
  writeFileSync(join(home, '.dsh-desktop', '.bootstrap-ok'), [
    `electron=${fakeElectron}`,
    `node=${nodeReal}`,
    `dsh=${activeDsh}`,
    '',
  ].join('\n'))
  for (const f of [nodeReal, fakeNpm, fakeElectron]) chmodSync(f, 0o755)

  const out = execFileSync('bash', [BOOT, 'update-dsh'], {
    encoding: 'utf8', env: { ...process.env, HOME: home }, timeout: 30000,
  })
  assert.match(out, /dsh 内核已更新到最新版/)
  const prefixes = readFileSync(join(home, 'npm-prefixes.log'), 'utf8').trim().split('\n')
  assert.deepEqual(prefixes, [nodePrefix], '安装目标必须是配置指向的 node-v24 前缀')
  assert.equal(existsSync(join(nodePrefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')), true)
  // 不误装到 npm-global，避免两份副本继续分叉
  assert.equal(existsSync(join(runtime, 'npm-global', 'bin', 'dsh')), false)
})
