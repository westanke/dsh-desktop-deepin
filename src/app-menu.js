/**
 * 应用菜单栏模板（全中文）。
 *
 * 官方桌面壳在 Linux 保留应用菜单与「编辑」菜单。本壳如果不设置，Electron
 * 会用系统默认的英文菜单（File / Edit / View / Window），与本壳的中文界面不符。
 * 这里返回纯中文的菜单模板；动作由 main.js 注入，便于在无 Electron 环境下单测结构。
 * @module app-menu
 */

/**
 * @param {object} env
 * @param {string} env.platform - process.platform
 * @param {string} env.appName - 产品名
 * @param {object} actions - 菜单动作
 * @returns {Array<object>} Electron Menu 模板
 */
export function buildAppMenuTemplate({ platform, appName }, actions) {
  const isMac = platform === 'darwin'
  return [
    {
      label: appName,
      submenu: [
        { label: `关于 ${appName}`, click: actions.showAbout },
        { type: 'separator' },
        { label: '检查更新', click: actions.checkUpdate },
        { label: '检查内核更新', click: actions.checkKernelUpdate },
        { type: 'separator' },
        { label: '重新加载', accelerator: 'CmdOrCtrl+R', click: actions.reload },
        {
          label: '开发者工具',
          accelerator: isMac ? 'Cmd+Alt+I' : 'Ctrl+Shift+I',
          click: actions.toggleDevTools,
        },
        { type: 'separator' },
        { label: `退出 ${appName}`, accelerator: isMac ? 'Cmd+Q' : 'Ctrl+Q', click: actions.quit },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '切换全屏', role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '关闭', role: 'close' },
      ],
    },
  ]
}
