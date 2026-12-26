import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { buildKernelArgs } from '../src/kernel-args.js'
import {
  LAN_HOST_AUTO, LAN_PORT_SAME, isPrivateIPv4, isConcreteLanAddress,
  lanTrustedAuthority, pickLanAddress, startLanProxy,
} from '../src/lan-proxy.js'

const mockInterfaces = {
  lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
  docker0: [{ address: '172.17.0.1', family: 4, internal: false }],
  eno1: [
    { address: '192.168.100.10', family: 4, internal: false },
    { address: 'fe80::1', family: 6, internal: false },
  ],
}

test('isPrivateIPv4 / isConcreteLanAddress 拒绝通配、回环、公网、链路本地', () => {
  assert.equal(isPrivateIPv4('192.168.100.10'), true)
  assert.equal(isPrivateIPv4('10.0.0.7'), true)
  assert.equal(isPrivateIPv4('172.16.0.1'), true)
  assert.equal(isPrivateIPv4('172.32.0.1'), false)
  assert.equal(isPrivateIPv4('8.8.8.8'), false)
  assert.equal(isConcreteLanAddress('0.0.0.0'), false)
  assert.equal(isConcreteLanAddress('::'), false)
  assert.equal(isConcreteLanAddress('127.0.0.1'), false)
  assert.equal(isConcreteLanAddress('::1'), false)
  assert.equal(isConcreteLanAddress('8.8.8.8'), false)
  assert.equal(isConcreteLanAddress('fe80::1'), false)
  assert.equal(isConcreteLanAddress('192.168.100.10'), true)
  assert.equal(isConcreteLanAddress('fd00::1'), true)
  assert.equal(lanTrustedAuthority('192.168.100.10'), '192.168.100.10')
  assert.equal(lanTrustedAuthority('fd00::1'), '[fd00::1]')
})

test('pickLanAddress auto 优先物理网卡私有 IPv4 并兼容 family 数字/字符串', () => {
  assert.deepEqual(pickLanAddress({ configured: LAN_HOST_AUTO, interfaces: mockInterfaces }), {
    host: '192.168.100.10', family: 4, source: 'auto',
  })
  assert.deepEqual(pickLanAddress({ configured: '', interfaces: { eth0: [{ address: '10.1.2.3', family: 4, internal: false }] } }), {
    host: '10.1.2.3', family: 4, source: 'auto',
  })
  assert.deepEqual(pickLanAddress({ configured: LAN_HOST_AUTO, interfaces: { lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] } }), null)
})

test('pickLanAddress 在 Windows 本地化网卡名中优先物理网卡而非 vEthernet', () => {
  const winInterfaces = {
    'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    'vEthernet (Default Switch)': [{ address: '172.17.0.1', family: 4, internal: false }],
    '以太网': [{ address: '192.168.100.10', family: 4, internal: false }],
    'WLAN': [{ address: '192.168.100.11', family: 4, internal: false }],
  }
  const picked = pickLanAddress({ configured: LAN_HOST_AUTO, interfaces: winInterfaces })
  assert.equal(picked.host, '192.168.100.10')
})

test('pickLanAddress 显式地址校验格式与本机存在性', () => {
  assert.deepEqual(pickLanAddress({ configured: '172.17.0.1', interfaces: mockInterfaces }), {
    host: '172.17.0.1', family: 4, source: 'configured',
  })
  assert.throws(() => pickLanAddress({ configured: '0.0.0.0', interfaces: mockInterfaces }), /必须是本机私有/)
  assert.throws(() => pickLanAddress({ configured: '192.168.9.9', interfaces: mockInterfaces }), /不在本机网卡/)
})

test('buildKernelArgs 附加 --trusted-host 并拒绝不安全 authority', () => {
  const args = buildKernelArgs({
    binPath: '/b.js', port: 41234, profile: 'web', noOpen: true,
    patchFiles: ['/p.yml'], trustedHosts: ['192.168.100.10'],
  })
  assert.deepEqual(args, [
    '/b.js', '--profile', 'web', '--patch', '/p.yml',
    '--port', '41234', '--no-open', '--trusted-host', '192.168.100.10',
  ])
  assert.throws(() => buildKernelArgs({ binPath: '/b.js', port: 1, trustedHosts: ['0.0.0.0'] }), TypeError)
  assert.throws(() => buildKernelArgs({ binPath: '/b.js', port: 1, trustedHosts: ['http://192.168.100.10/'] }), TypeError)
  assert.equal(LAN_PORT_SAME, 'same')
})

test('startLanProxy 转发 HTTP 请求并保留 Host/Origin/Cookie/Body', async (t) => {
  const picked = pickLanAddress()
  if (!picked) return t.skip('本机无私有局域网地址，跳过实际监听测试')
  const upstream = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    res.writeHead(207, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      method: req.method, url: req.url, host: req.headers.host,
      origin: req.headers.origin, cookie: req.headers.cookie, body,
    }))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamPort = upstream.address().port

  const proxy = await startLanProxy({ host: picked.host, port: 0, upstreamPort })
  assert.equal(proxy.host, picked.host)
  t.after(async () => {
    await proxy.close()
    await new Promise((r) => upstream.close(r))
  })

  const hostHeader = `${picked.host}:${proxy.port}`
  const result = await new Promise((resolve, reject) => {
    const req = request({
      hostname: picked.host, port: proxy.port, path: '/api/ping?x=1', method: 'POST',
      headers: {
        host: hostHeader,
        origin: `http://${hostHeader}`,
        cookie: 'dsh-auth=test',
        'content-type': 'text/plain',
      },
    }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }))
    })
    req.on('error', reject)
    req.end('hello')
  })
  assert.equal(result.status, 207)
  assert.deepEqual(result.body, {
    method: 'POST', url: '/api/ping?x=1', host: hostHeader,
    origin: `http://${hostHeader}`, cookie: 'dsh-auth=test', body: 'hello',
  })
})

test('startLanProxy 透传 WebSocket Upgrade', async (t) => {
  const picked = pickLanAddress()
  if (!picked) return t.skip('本机无私有局域网地址，跳过实际监听测试')
  const upstream = createServer()
  upstream.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Upstream: ok\r\n\r\n')
    socket.on('data', (chunk) => socket.write(`echo:${chunk}`))
    socket.on('end', () => socket.end())
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const proxy = await startLanProxy({ host: picked.host, port: 0, upstreamPort: upstream.address().port })
  t.after(async () => {
    await proxy.close()
    await new Promise((r) => upstream.close(r))
  })

  const key = Buffer.from('test-key').toString('base64')
  const { socket, response } = await new Promise((resolve, reject) => {
    const req = request({
      hostname: picked.host, port: proxy.port, path: '/ws',
      headers: {
        host: `${picked.host}:${proxy.port}`,
        connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-key': key, 'sec-websocket-version': '13',
      },
    })
    req.on('upgrade', (res, sock) => resolve({ socket: sock, response: res }))
    req.on('error', reject)
    req.end()
  })
  assert.equal(response.statusCode, 101)
  assert.equal(response.headers['x-upstream'], 'ok')
  const data = await new Promise((resolve) => {
    socket.once('data', (chunk) => resolve(chunk.toString()))
    socket.write('ping')
  })
  assert.equal(data, 'echo:ping')
  socket.destroy()
})

test('startLanProxy 拒绝通配地址与非法端口', async () => {
  await assert.rejects(() => startLanProxy({ host: '0.0.0.0', port: 45678, upstreamPort: 43657 }), /拒绝监听/)
  await assert.rejects(() => startLanProxy({ host: '192.168.100.10', port: -1, upstreamPort: 43657 }), RangeError)
})
