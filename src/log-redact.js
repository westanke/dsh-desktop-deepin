/**
 * 日志脱敏：内核输出里可能带一次性 token、Cookie、Authorization、
 * 以及 `?token=` 查询串。推送到启动页/落盘前必须先脱敏。
 *
 * 纯函数，零依赖，便于单测。
 * @module log-redact
 */

/** 需要整体打掉的敏感 query 参数名（大小写不敏感）。 */
const SENSITIVE_QUERY = ['token', 'access_token', 'sig', 'signature']

/**
 * 把一段文本里出现的敏感信息替换成 `[redacted]`。
 *
 * 处理顺序：先 query 参数，再常见的 `Header: value` 形式，最后裸的
 * JWT/长十六进制串不做处理（避免误伤正常日志），因为内核只在
 * `dsh web: .../?token=xxx` 这一处打印凭据，抓住它即可。
 *
 * @param {string} text
 * @returns {string}
 */
export function redact(text) {
  if (typeof text !== 'string' || text.length === 0) return text
  let out = text
  // ?token=abc&x=1 / &token=abc（ URL 里 token 后面到 & 或空白或结尾）
  for (const key of SENSITIVE_QUERY) {
    const re = new RegExp(`([?&]${key}=)[^&\\s"']+`, 'gi')
    out = out.replace(re, `$1[redacted]`)
  }
  // Set-Cookie / Cookie / Authorization: ...
  out = out.replace(/(Set-Cookie|Cookie|Authorization|X-Api-Key)\s*:\s*[^\r\n]+/gi, '$1: [redacted]')
  return out
}

/**
 * 有界日志缓冲：保留最近 `limit` 行，读出时整体脱敏。
 *
 * 之所以在读取时脱敏而不是写入时，是为了让 `KernelProcess` 能从**原始**
 * chunk 里抓 token（见 kernel-process.js），同时保证任何消费者拿到的都是
 * 脱敏后的文本。
 */
export class LogBuffer {
  /** @param {number} limit 最多保留多少条 */
  constructor(limit = 2000) {
    this.limit = limit
    /** @type {string[]} */
    this.lines = []
  }

  /** @param {string} text */
  push(text) {
    for (const line of String(text).split(/\r?\n/)) {
      if (line.length === 0) continue
      this.lines.push(line)
    }
    if (this.lines.length > this.limit) {
      this.lines.splice(0, this.lines.length - this.limit)
    }
  }

  /** @returns {string} 全部脱敏后的文本 */
  text() {
    return redact(this.lines.join('\n'))
  }

  /** @returns {number} 当前行数 */
  get size() {
    return this.lines.length
  }
}
