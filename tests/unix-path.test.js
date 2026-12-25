import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureUnixSystemPath, systemBash } from '../src/platform.js'

test('ensureUnixSystemPath：裁剪 PATH 补齐 /usr/bin:/bin 并前插 nodeBinDir', () => {
  const out = ensureUnixSystemPath('/opt/private/node/bin', {
    nodeBinDir: '/opt/private/node/bin', platform: 'linux',
  })
  const parts = out.split(':')
  assert.equal(parts[0], '/opt/private/node/bin')
  for (const dir of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) assert.ok(parts.includes(dir))
  assert.equal(new Set(parts).size, parts.length)
  assert.equal(ensureUnixSystemPath('/usr/bin:/bin', { platform: 'win32' }), '/usr/bin:/bin')
})

test('systemBash：优先绝对路径 /bin/bash，缺失时降级', () => {
  assert.equal(systemBash({ exists: (p) => p === '/bin/bash' }), '/bin/bash')
  assert.equal(systemBash({ exists: (p) => p === '/usr/bin/bash' }), '/usr/bin/bash')
  assert.equal(systemBash({ exists: () => false }), 'bash')
})
