import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import os from 'node:os'
import { formatDeviceInfo, readDeviceInfo } from './device-info.js'

describe('formatDeviceInfo', () => {
  it('renders the fixed field order with one-decimal GiB', () => {
    const line = formatDeviceInfo({
      platform: 'linux',
      arch: 'x64',
      osVersion: 'Linux 6.8.0',
      cpuModel: 'AMD Ryzen 7 7840U',
      memoryBytes: 16 * 1024 ** 3 - 0.5 * 1024 ** 3,
    })
    assert.equal(
      line,
      'platform=linux; os=Linux 6.8.0; app_arch=x64; cpu=AMD Ryzen 7 7840U; memory_gib=15.5',
    )
  })

  it('omits empty fields and keeps the rest in order', () => {
    assert.equal(
      formatDeviceInfo({ platform: 'linux', arch: 'arm64', cpuModel: '  ' }),
      'platform=linux; app_arch=arm64',
    )
    assert.equal(formatDeviceInfo({}), '')
    assert.equal(formatDeviceInfo(), '')
  })

  it('omits an unusable memory value', () => {
    assert.equal(
      formatDeviceInfo({ platform: 'linux', memoryBytes: 0 }),
      'platform=linux',
    )
    assert.equal(
      formatDeviceInfo({ platform: 'linux', memoryBytes: Number.NaN }),
      'platform=linux',
    )
  })
})

describe('readDeviceInfo', () => {
  it('reads real platform fields and formats without holes', () => {
    const info = readDeviceInfo()
    assert.equal(info.platform, process.platform)
    assert.equal(info.arch, process.arch)
    assert.equal(typeof info.osVersion, 'string')
    assert.equal(typeof info.cpuModel, 'string')
    assert.equal(typeof info.memoryBytes, 'number')

    const line = formatDeviceInfo(info)
    assert.match(line, /^platform=/)
    assert.match(line, /app_arch=/)
    assert.match(line, /memory_gib=\d+\.\d$/)
    assert.doesNotMatch(line, /undefined|null|NaN/)
  })

  it('drops only the field whose source throws', (t) => {
    t.mock.method(os, 'cpus', () => {
      throw new Error('no /proc/cpuinfo')
    })
    t.mock.method(os, 'totalmem', () => {
      throw new Error('no /proc/meminfo')
    })

    const info = readDeviceInfo()
    assert.equal(info.platform, process.platform)
    assert.equal(info.cpuModel, undefined)
    assert.equal(info.memoryBytes, undefined)
    const line = formatDeviceInfo(info)
    assert.doesNotMatch(line, /cpu=|memory_gib=/)
    assert.match(line, /platform=/)
  })
})
