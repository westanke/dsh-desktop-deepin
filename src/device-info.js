/**
 * Device information for diagnostics and support tickets.
 *
 * Two halves: a pure formatter that turns the fields into the single-line
 * `key=value; ...` shape used in bug reports, and a reader that pulls the raw
 * values from `node:os`. Each source can fail independently on unusual hosts,
 * so the reader drops only the field it could not read instead of failing the
 * whole snapshot.
 *
 * @module device-info
 */

import os from 'node:os'

/** Fields in the order they appear in the formatted line. */
const FIELD_ORDER = Object.freeze(['platform', 'os', 'app_arch', 'cpu', 'memory_gib'])

/**
 * Returns true for values that should not be printed at all.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isEmpty(value) {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (typeof value === 'number') return !Number.isFinite(value)
  return false
}

/**
 * Formats device information as one diagnostic line.
 *
 * Fixed order: platform, os, app_arch, cpu, memory_gib. Missing/blank values
 * are omitted (the remaining fields keep their relative order), and memory is
 * rendered as GiB with one decimal.
 *
 * @param {{
 *   platform?: string,
 *   arch?: string,
 *   osVersion?: string,
 *   cpuModel?: string,
 *   memoryBytes?: number,
 * }} info
 * @returns {string} e.g. `platform=linux; os=Linux 6.8.0; app_arch=x64; cpu=...; memory_gib=15.5`
 */
export function formatDeviceInfo({ platform, arch, osVersion, cpuModel, memoryBytes } = {}) {
  /** @type {Record<string, string | undefined>} */
  const values = {
    platform,
    os: osVersion,
    app_arch: arch,
    cpu: cpuModel,
    memory_gib:
      typeof memoryBytes === 'number' && Number.isFinite(memoryBytes) && memoryBytes > 0
        ? (memoryBytes / 1024 ** 3).toFixed(1)
        : undefined,
  }

  return FIELD_ORDER.filter((key) => !isEmpty(values[key]))
    .map((key) => `${key}=${String(values[key]).trim()}`)
    .join('; ')
}

/**
 * Reads the current device's diagnostic fields.
 *
 * Every field is read defensively: a host where `os.cpus()` or `os.totalmem()`
 * misbehaves simply loses that field. Fields that cannot be read stay
 * `undefined` (formatDeviceInfo omits them).
 *
 * @returns {{
 *   platform?: string,
 *   arch?: string,
 *   osVersion?: string,
 *   cpuModel?: string,
 *   memoryBytes?: number,
 * }}
 */
export function readDeviceInfo() {
  const info = {}

  try {
    info.platform = process.platform
  } catch {
    // process is always available; kept for symmetry with the other fields.
  }

  try {
    info.arch = process.arch
  } catch {
    // Same as above.
  }

  try {
    const type = typeof os.type === 'function' ? os.type() : ''
    const release = typeof os.release === 'function' ? os.release() : ''
    const version = [type, release].filter((part) => typeof part === 'string' && part.trim() !== '')
    info.osVersion = version.join(' ')
  } catch {
    // Leave osVersion unset.
  }

  try {
    const cpus = typeof os.cpus === 'function' ? os.cpus() : []
    const model = Array.isArray(cpus) && cpus.length > 0 ? cpus[0]?.model : undefined
    if (typeof model === 'string' && model.trim() !== '') info.cpuModel = model.trim()
  } catch {
    // Leave cpuModel unset.
  }

  try {
    const total = typeof os.totalmem === 'function' ? os.totalmem() : undefined
    if (typeof total === 'number' && Number.isFinite(total) && total > 0) {
      info.memoryBytes = total
    }
  } catch {
    // Leave memoryBytes unset.
  }

  return info
}
