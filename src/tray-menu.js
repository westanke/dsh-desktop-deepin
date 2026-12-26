/**
 * 托盘右键菜单模板（全中文，含「开机启动」开关）。
 *
 * 动作与 autostart 读写全部注入：主进程只负责把模板交给 Electron Menu，
 * 本模块可脱离 Electron 单测菜单结构与开关行为。
 * @module tray-menu
 */

import { autostartStatus, setAutostart } from './autostart.js'
import { pairingTrayLabel } from './pairing-approval.js'

/**
 * @param {object} opts
 * @param {string} [opts.shellRoot] - 壳根目录
 * @param {string} [opts.accelerator] - 唤回窗口快捷键
 * @param {string|null} [opts.lanUrl] - 局域网入口 URL，非空时显示「复制局域网地址」
 * @param {Array<{id:string, code:string, display:string}>} [opts.pendingPairings] - 待批准配对请求
 * @param {object} opts.actions - { toggleWindow, checkUpdate, checkKernelUpdate, reload, copyLanUrl, approvePairing, quit }
 * @param {object} [opts.autostartImpl] - { status, set }，可注入测试
 * @param {(message:string)=>void} [opts.onError] - 开关失败提示
 * @returns {Array<object>} Electron Menu 模板
 */
export function buildTrayMenuTemplate({
  shellRoot = '',
  accelerator,
  lanUrl = null,
  pendingPairings = [],
  actions,
  autostartImpl = { status: autostartStatus, set: setAutostart },
  onError = () => {},
} = {}) {
  const state = autostartImpl.status({ shellRoot })
  return [
    {
      label: '显示 / 隐藏窗口',
      accelerator,
      click: actions.toggleWindow,
    },
    { type: 'separator' },
    {
      label: '开机启动',
      type: 'checkbox',
      checked: Boolean(state.enabled),
      enabled: Boolean(state.supported),
      click: (menuItem) => {
        const want = Boolean(menuItem.checked)
        const res = autostartImpl.set(want, { shellRoot })
        menuItem.checked = Boolean(res.enabled)
        if (!res.ok) {
          onError(`无法${want ? '开启' : '关闭'}开机启动：${res.error ?? '未知错误'}`)
        }
      },
    },
    { type: 'separator' },
    ...(lanUrl ? [{
      label: '复制局域网地址',
      click: actions.copyLanUrl,
    }] : []),
    ...(lanUrl ? [{
      label: pairingTrayLabel(pendingPairings),
      click: actions.approvePairing,
    }] : []),
    { label: '检查更新', click: actions.checkUpdate },
    { label: '检查内核更新', click: actions.checkKernelUpdate },
    { label: '重新加载', click: actions.reload },
    { label: '退出', click: actions.quit },
  ]
}
