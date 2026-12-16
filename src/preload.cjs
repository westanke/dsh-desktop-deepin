/**
 * 预加载桥：暴露最小、只读的 shell 能力给渲染页；拿不到 Node。
 *
 * 关键：必须注入 `globalThis.dshDesktop`（至少 protocolVersion:1）。内核账号插件
 * 用 `'dshDesktop' in globalThis` 判断桌面壳：没有它，OAuth 回调 origin 取
 * window.location.origin（本壳是 dsh-app://app，非回环），内核本地就拒绝登录。
 * 有了它，回调 origin 取 __DSH_TRANSPORT__.streamBaseUrl（http://127.0.0.1:<port>），
 * 鉴权链路才能走通（Gitee issue #4 / release v0.2.24）。
 *
 * contextIsolation + sandbox 下，contextBridge.exposeInMainWorld 会把属性挂到隔离世界的
 * window 上；内核插件在渲染主世界（__DSH_BOOT__ 加载的 bundle）读取 globalThis.dshDesktop，
 * 二者是同一个隔离世界 —— 因为注入脚本的 bundle 也跑在这个 contextBridge 可用的主 frame 世界。
 */
const { contextBridge, ipcRenderer } = require('electron')

// 注入桌面壳标记。deviceInfo 可选读取器，反馈问卷会用到；读不到时内核回退 UA。
contextBridge.exposeInMainWorld('dshDesktop', {
  protocolVersion: 1,
  deviceInfo() {
    return ipcRenderer.invoke('shell:device-info')
  },
})

// 桌面引导桥：缺 hasApiKey 时内核的桌面 onboarding 会抛 'desktop login bridge unavailable'。
// 只回答“有没有”密钥，绝不读取密钥值。
contextBridge.exposeInMainWorld('dshOnboarding', {
  async hasApiKey() {
    return Boolean(await ipcRenderer.invoke('shell:has-api-key'))
  },
  setActive(active) {
    ipcRenderer.send('shell:onboarding-active', Boolean(active))
  },
})

contextBridge.exposeInMainWorld('shell', {
  /** DOM 观察脚本上报“内核忙/闲”状态。 */
  setBusy(busy) {
    ipcRenderer.send('shell:set-busy', Boolean(busy))
  },
  /** 通知（任务完成）。 */
  notify(title, body) {
    ipcRenderer.send('shell:notify', String(title), String(body))
  },
  /** 请求原生右键菜单状态（由主进程注入 editFlags）。 */
  requestContextMenu(payload) {
    ipcRenderer.send('shell:context-menu', payload || {})
  },
  /** 错误页「重试」：让主进程重新拉起内核。 */
  retry() {
    ipcRenderer.send('shell:retry')
  },
  /** 打开平台授权链接（系统浏览器）。主进程会复核 URL，只允许 DeepSeek 平台授权地址。 */
  openPlatformLogin(url) {
    ipcRenderer.send('shell:open-login', String(url))
  },
})
