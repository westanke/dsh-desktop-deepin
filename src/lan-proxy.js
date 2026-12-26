/**
 * 局域网入口：在指定本机 IPv4/IPv6 上反向代理到仅监听 loopback 的内核 Web UI。
 *
 * 为什么用反代而不是给内核传 `--host <LAN_IP>`：
 *  - 官方 `--host` 只接受一个具体本机地址且拒绝通配，绑了 LAN IP 后 127.0.0.1
 *    就访问不到同一个内核，桌面壳自身的协议转发 / 票据链路也会断；
 *  - 反代让内核继续绑 127.0.0.1（桌面端零改动），手机/局域网设备走壳的入口，
 *    同一个内核进程、同一套会话，天然「本地 + 局域网同时可用」；
 *  - 保留客户端原始 Host / Origin，配合内核 `--trusted-host <LAN_IP>` 走官方的
 *    Host/Origin 信任栅栏；不把 Host 改写成 127.0.0.1，避免内核生成的 303
 *    Location、远程连接二维码与 DSH_WEB_URL 指回本机回环地址。
 *
 * 安全：只绑定单个具体地址，绝不绑 0.0.0.0/::；启用后是明文 HTTP，
 * 局域网内任何能连到该端口的设备都可访问 owner 全权限，因此默认关闭、需显式开启。
 * @module lan-proxy
 */

import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

/** 配置里 host 的自动模式。 */
export const LAN_HOST_AUTO = 'auto'
/** 配置里 port 的「与内核同端口」模式。 */
export const LAN_PORT_SAME = 'same'

/**
 * 是否为 RFC1918 私有 IPv4 地址。
 * @param {string} address
 */
export function isPrivateIPv4(address) {
  const parts = String(address).split('.')
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return false
  const [a, b] = parts.map(Number)
  if (parts.some((p) => Number(p) > 255)) return false
  return a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
}

/**
 * 是否是可作为局域网监听目标的「具体本机地址」：拒绝通配、回环、链路本地。
 * @param {string} value
 */
export function isConcreteLanAddress(value) {
  if (typeof value !== 'string' || value.trim() !== value || value === '') return false
  const family = isIP(value)
  if (family === 0) return false
  if (family === 4) {
    // 显式 IPv4 限定私有网段，避免误把公网地址暴露到局域网
    return isPrivateIPv4(value)
  }
  // IPv6：只接受唯一本地地址 fc00::/7，拒绝 ::、::1、fe80::（zone id 无法进 URL）
  const head = value.toLowerCase().split(':')[0]
  const first = parseInt(head, 16)
  return Number.isFinite(first) && (first & 0xfe00) === 0xfc00
}

/**
 * `--trusted-host` 需要的 bare authority（IPv6 需加方括号）。
 * @param {string} host
 */
export function lanTrustedAuthority(host) {
  return isIP(host) === 6 ? `[${host}]` : host
}

/**
 * 从本机网卡里挑一个用于局域网访问的地址。
 *
 * `auto` 优先选私有 IPv4（有线/无线网卡优先于虚拟网卡），找不到返回 null；
 * 显式配置则校验格式且必须出现在本机网卡上，避免把流量引到不存在的地址。
 *
 * @param {object} [opts]
 * @param {string} [opts.configured='auto']
 * @param {ReturnType<typeof networkInterfaces>} [opts.interfaces]
 * @returns {{host:string, family:4|6, source:'auto'|'configured'}|null}
 */
export function pickLanAddress({ configured = LAN_HOST_AUTO, interfaces = networkInterfaces() } = {}) {
  const entries = Object.entries(interfaces ?? {})
  const flat = []
  for (const [name, list] of entries) {
    for (const item of list ?? []) {
      if (item.internal) continue
      // Node 18+ 的 family 可能是 4/6 数字，旧版是 'IPv4'/'IPv6' 字符串
      const family = String(item.family) === '4' || String(item.family) === 'IPv4' ? 4 : 6
      flat.push({ name, ...item, family })
    }
  }

  const want = typeof configured === 'string' ? configured.trim() : ''
  if (!want || want === LAN_HOST_AUTO) {
    // 优先真实物理网卡的私有 IPv4，其次任意私有 IPv4，最后唯一本地 IPv6。
    // Windows 的 os.networkInterfaces() 键是本地化名称（如「以太网」「WLAN」「Wi-Fi」），
    // Linux 是 eno1/eth0/wlan0，两者一起认；虚拟网卡不排在物理网卡前面。
    const physical = /^(en|eth|wlan|wlp|wl|bond|Ethernet|Wi-?Fi|本地连接|以太网|无线网络连接)/i
    const candidates = flat.filter((x) => x.family === 4 && isPrivateIPv4(x.address))
    const chosen = candidates.find((x) => physical.test(x.name)) ?? candidates[0]
      ?? flat.find((x) => x.family === 6 && isConcreteLanAddress(x.address))
    return chosen ? { host: chosen.address, family: chosen.family, source: LAN_HOST_AUTO } : null
  }

  if (!isConcreteLanAddress(want)) {
    throw new Error(`lan.host 必须是本机私有 IPv4 或唯一本地 IPv6 字面量（不支持通配/回环/公网地址），收到：${want}`)
  }
  const match = flat.find((x) => x.address.toLowerCase() === want.toLowerCase())
  if (!match) throw new Error(`lan.host=${want} 不在本机网卡地址列表中`)
  return { host: want, family: isIP(want), source: 'configured' }
}

/**
 * 启动一个只绑定单具体地址的 HTTP/WS 反向代理。
 *
 * 保留原始 Host / Origin / Cookie / Sec-Fetch-* / Upgrade 头，仅把连接转到
 * upstreamHost:upstreamPort；长连接（SSE、WebSocket）通过 requestTimeout=0 与
 * upgrade 事件透传支持。
 *
 * @param {object} opts
 * @param {string} opts.host - 具体本机地址
 * @param {number} opts.port - 监听端口
 * @param {number} opts.upstreamPort - 内核 loopback 端口
 * @param {string} [opts.upstreamHost='127.0.0.1']
 * @param {{createServer:typeof createHttpServer, request:typeof httpRequest}} [opts.httpImpl]
 * @returns {Promise<{host:string, port:number, url:string, close:()=>Promise<void>}>}
 */
export async function startLanProxy({
  host,
  port,
  upstreamPort,
  upstreamHost = '127.0.0.1',
  httpImpl = { createServer: createHttpServer, request: httpRequest },
}) {
  const http = httpImpl
  if (!isConcreteLanAddress(host)) throw new Error(`拒绝监听非具体局域网地址：${String(host)}`)
  // port=0 允许由 OS 分配空闲端口（单测与 fallback 用），生产路径传具体端口。
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError(`无效端口：${String(port)}`)
  if (!Number.isInteger(upstreamPort) || upstreamPort <= 0 || upstreamPort > 65535) {
    throw new RangeError(`无效上游端口：${String(upstreamPort)}`)
  }

  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set()
  const track = (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => sockets.delete(socket))
  }

  const forwardHeaders = (req) => {
    const headers = { ...req.headers }
    // 逐跳头由本段连接自己管理，不把客户端的 keep-alive/close 语义带给上游以外的地方。
    delete headers.connection
    delete headers['proxy-connection']
    return headers
  }

  const server = http.createServer({ requestTimeout: 0 })
  server.on('connection', track)

  server.on('request', (req, res) => {
    const proxyReq = http.request({
      hostname: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: req.url,
      headers: forwardHeaders(req),
    })
    proxyReq.on('response', (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.statusMessage, proxyRes.headers)
      proxyRes.pipe(res)
      proxyRes.on('error', () => res.destroy())
    })
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('局域网代理无法连接本地内核')
      } else {
        res.destroy()
      }
    })
    req.on('error', () => proxyReq.destroy())
    req.pipe(proxyReq)
  })

  server.on('upgrade', (req, clientSocket, head) => {
    const proxyReq = http.request({
      hostname: upstreamHost,
      port: upstreamPort,
      method: 'GET',
      path: req.url,
      headers: {
        ...forwardHeaders(req),
        connection: 'Upgrade',
        upgrade: req.headers.upgrade ?? 'websocket',
      },
    })
    proxyReq.on('upgrade', (proxyRes, serverSocket, proxyHead) => {
      track(clientSocket)
      track(serverSocket)
      // 任一端断开就给另一端发 FIN，避免长连接关闭后上游残留半开 socket 拖住关停。
      clientSocket.on('close', () => serverSocket.end())
      serverSocket.on('close', () => clientSocket.end())
      const raw = proxyRes.rawHeaders ?? []
      let headerBlock = `HTTP/1.1 ${proxyRes.statusCode ?? 101} ${proxyRes.statusMessage ?? 'Switching Protocols'}\r\n`
      for (let i = 0; i + 1 < raw.length; i += 2) headerBlock += `${raw[i]}: ${raw[i + 1]}\r\n`
      clientSocket.write(`${headerBlock}\r\n`)
      if (head && head.length) serverSocket.write(head)
      if (proxyHead && proxyHead.length) clientSocket.write(proxyHead)
      serverSocket.pipe(clientSocket)
      clientSocket.pipe(serverSocket)
    })
    // 上游鉴权失败/路径不对时会回普通 HTTP 响应（如 401）而非 101，
    // 必须原样转发，否则浏览器 WS 握手永远挂起。
    proxyReq.on('response', (proxyRes) => {
      const raw = proxyRes.rawHeaders ?? []
      let headerBlock = `HTTP/1.1 ${proxyRes.statusCode ?? 502} ${proxyRes.statusMessage ?? ''}\r\n`
      for (let i = 0; i + 1 < raw.length; i += 2) headerBlock += `${raw[i]}: ${raw[i + 1]}\r\n`
      clientSocket.write(`${headerBlock}\r\n`)
      proxyRes.pipe(clientSocket)
      proxyRes.on('end', () => clientSocket.end())
      proxyRes.on('error', () => clientSocket.destroy())
    })
    proxyReq.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => proxyReq.destroy())
    proxyReq.end()
  })

  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      const address = server.address()
      const actualPort = address && typeof address !== 'string' ? address.port : port
      const authority = isIP(host) === 6 ? `[${host}]` : host
      resolve({
        host,
        port: actualPort,
        url: `http://${authority}:${actualPort}`,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy()
          sockets.clear()
          server.close(() => done())
        }),
      })
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}
