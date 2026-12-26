/**
 * 内核启动参数与环境的构造。纯函数，便于单测。
 *
 * 内核入口契约（实测 v0.3.0-rc.2）：
 *   node <包根>/lib/bin.js --profile web --port <port> --no-open [--patch <path> ...]
 * 其中 --port 是 web-app flag，--no-open 阻止内核自开浏览器。端口由壳用
 * findFreePort 向系统申请（不固定 19387，避免撞别人的内核）。
 *
 * token 从 stdout 的 `dsh web: http://127.0.0.1:<port>/?token=xxx` 行抓取。
 * @module kernel-args
 */

/**
 * 构造传给 node 的 argv。
 * @param {object} options
 * @param {string} options.binPath - 内核 lib/bin.js 绝对路径
 * @param {number} options.port - 系统分配的 TCP 端口
 * @param {string} options.profile - profile 名（web）
 * @param {boolean} options.noOpen
 * @param {string[]} [options.patchFiles]
 * @param {string[]} [options.trustedHosts] - 额外可信 authority（Host/Origin 栅栏，如局域网 IP）
 * @returns {string[]}
 */
export function buildKernelArgs({ binPath, port, profile = 'web', noOpen = true, patchFiles = [], trustedHosts = [] }) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new RangeError(`端口必须是有效的 TCP 端口号，收到 ${String(port)}`)
  }
  // 顺序至关重要：内核 launcher 只解析自己认识的 flag，遇到第一个未知 token
  // 之后全交给 web-app。--patch 是 launcher flag，必须在 web-app 的 --port/
  // --no-open 之前，否则 --patch 被当成 inner arg 报 "unknown option '--patch'"。
  const args = [binPath, '--profile', profile]
  for (const patch of patchFiles) {
    if (typeof patch !== 'string' || patch.length === 0) throw new TypeError('补丁路径必须是非空字符串')
    args.push('--patch', patch)
  }
  args.push('--port', String(port))
  if (noOpen) args.push('--no-open')
  for (const authority of trustedHosts) {
    assertTrustedAuthority(authority)
    args.push('--trusted-host', authority)
  }
  return args
}

/** 与内核 client-connection 一致：trustedHosts 必须是裸 host[:port]，不得带 scheme/路径/通配。 */
function assertTrustedAuthority(entry) {
  if (typeof entry !== 'string' || entry === '' || /\s|\/|\*/.test(entry)) {
    throw new TypeError(`无效的 --trusted-host authority：${String(entry)}`)
  }
  let parsed
  try {
    parsed = new URL(`http://${entry}`)
  } catch {
    throw new TypeError(`无效的 --trusted-host authority：${String(entry)}`)
  }
  const canonical = parsed.port === '' ? parsed.hostname : parsed.host
  if (canonical !== entry.toLowerCase() || parsed.hostname === '0.0.0.0' || parsed.hostname === '::') {
    throw new TypeError(`无效的 --trusted-host authority：${String(entry)}`)
  }
}

/**
 * 构造内核环境变量。
 *
 * - DSH_HOME：内核 home（绝对路径）
 * - DSH_TELEMETRY_MODE：遥测开关
 * - TZ：由平台层规范化后的时区（避免 Deepin 的 Asia/Beijing 让页面时间错）
 * - PATH：前置 nodeBinDir（系统内核模式下用系统 node 跑 dsh）
 *
 * @param {object} options
 * @param {Record<string, string>} options.base - process.env 的副本
 * @param {string} options.dshHome
 * @param {string} options.telemetryMode
 * @param {string} [options.tz]
 * @param {string} [options.nodeBinDir]
 * @param {string} [options.pathDelimiter] - PATH 分隔符，默认 ':'（Linux）；Windows 传 ';'
 * @returns {Record<string, string>}
 */
export function buildKernelEnv({ base, dshHome, telemetryMode = 'DISABLED', tz, nodeBinDir, pathDelimiter = ':' }) {
  /** @type {Record<string, string>} */
  const env = { ...base }
  env.DSH_HOME = dshHome
  env.DSH_TELEMETRY_MODE = telemetryMode
  if (tz) env.TZ = tz
  if (nodeBinDir) {
    const current = env.PATH ?? ''
    env.PATH = env.PATH?.startsWith(nodeBinDir) ? current : `${nodeBinDir}${pathDelimiter}${current}`
  }
  return env
}

/**
 * 从原始内核输出里抓取本次启动的 web token。
 *
 * 只取**第一个**匹配（内核每进程打印一次）；抓不到返回 null（旧版内核
 * 不需要 token，这是正确信号）。
 *
 * @param {string} chunk
 * @returns {string | null}
 */
export function extractWebToken(chunk) {
  const match = /dsh web:\s*https?:\/\/[^\s]+?\/\?token=([A-Za-z0-9_-]+)/.exec(chunk)
  return match?.[1] ?? null
}

/**
 * 从内核输出里抓取实际监听的 origin（端口为 0 时系统分配，必须回读）。
 * @param {string} chunk
 * @returns {string | null} 例如 http://127.0.0.1:41235
 */
export function extractKernelOrigin(chunk) {
  const match = /dsh web:\s*(https?:\/\/[^\s/]+)/.exec(chunk)
  return match?.[1] ?? null
}
