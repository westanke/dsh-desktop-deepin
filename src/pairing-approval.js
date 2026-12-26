/**
 * 桌面壳内的配对批准辅助（纯函数，不依赖 Electron）。
 *
 * 背景：内核的 `dsh-client-remote-connection` 在 `'dshDesktop' in globalThis` 时
 * 直接 return，桌面壳的网页里没有「设置 → 远程连接」也没有配对批准弹窗；
 * 而本壳的局域网入口需要 owner 批准手机/局域网设备的配对码。
 * 因此由壳主进程以已登录 owner cookie 调内核的
 *   `remoteConnection/pairingRequests` / `remoteConnection/decidePairing`
 * 两个一元 Remote 方法，在托盘里提供原生批准入口。
 *
 * 配对码只用于人眼核对，绝不当作凭据；不打印、不写入日志或文件。
 * @module pairing-approval
 */

export const PAIRING_REQUESTS_METHOD = 'remoteConnection/pairingRequests'
export const DECIDE_PAIRING_METHOD = 'remoteConnection/decidePairing'

/** 内核返回 8 位码，界面按 4+4 显示（如 8HL3 8V56）。 */
export function formatPairingCode(code) {
  const raw = String(code ?? '').replace(/\s+/g, '').toUpperCase()
  return raw.length === 8 ? `${raw.slice(0, 4)} ${raw.slice(4)}` : raw
}

/** 归一化内核返回的待批准列表，剔除缺 id/code 的坏行。 */
export function normalizePairingRequests(value) {
  const list = Array.isArray(value?.requests) ? value.requests : []
  return list
    .filter((item) => typeof item?.id === 'string'
      && typeof item?.code === 'string'
      && item.code.replace(/\s+/g, '').length === 8)
    .map((item) => ({
      id: item.id,
      code: item.code,
      display: formatPairingCode(item.code),
      sourceIp: typeof item.sourceIp === 'string' ? item.sourceIp : null,
      expiresInMs: typeof item.expiresInMs === 'number' ? item.expiresInMs : null,
    }))
}

/** 托盘菜单文案：有待批准时把配对码带出来，方便人眼核对。 */
export function pairingTrayLabel(requests) {
  if (!requests.length) return '批准局域网配对'
  if (requests.length === 1) return `批准配对请求（${requests[0].display}）`
  return `批准配对请求（${requests.length} 个）`
}

/** 构造「允许 / 拒绝 / 取消」对话框参数，把配对码摆在最显眼处。 */
export function buildPairingDecisionDialog(request) {
  return {
    type: 'question',
    title: '局域网配对请求',
    message: `配对码：${request.display}`,
    detail: '请与请求设备屏幕上显示的配对码核对一致后再允许。\n允许后该设备将以 owner 全权限访问本机 DSH；仅限可信局域网设备。',
    buttons: ['允许', '拒绝', '取消'],
    defaultId: 0,
    cancelId: 2,
  }
}

/** 决策结果提示文案。 */
export function pairingResultText(result) {
  if (result === 'approved') return '已允许该设备连接本机 DSH。'
  if (result === 'denied') return '已拒绝该配对请求。'
  return '该配对请求已过期或已被处理。'
}
