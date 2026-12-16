/**
 * 四个社区插件的补齐逻辑（纯函数 + 决策）。
 *
 * 需求：首次启动（以及每次 deb 升级）自动补齐四个插件；已装的不覆盖你的版本，
 * 升级后缺失的会被补回。安装动作由 shell 脚本调用内核的 plugin 管理器完成，
 * 本模块负责「该装哪些 / 已装哪些 / 标记位」的决策，便于单测。
 *
 * 四个插件（npm 包名，注意 dshmarket 无连字符、dsh-im 是 scoped 包）：
 *   @xmanrui/dsh-im / dsh-remote-bridge / dsh-armory / dshmarket
 * @module plugins
 */

export const DEFAULT_PLUGINS = Object.freeze([
  '@xmanrui/dsh-im',
  'dsh-remote-bridge',
  'dsh-armory',
  'dshmarket',
])

/** 标记文件名：内容为已补齐时的安装来源版本。 */
export const MARKER_FILE = '.plugins-ok'

/**
 * 决定这次需要补装哪些插件。
 *
 * @param {object} options
 * @param {string[]} options.desired - 期望存在的包
 * @param {Iterable<string>} options.installed - 当前已安装的包（名字，可带版本）
 * @param {boolean} options.firstRunOrUpgrade - 是否首次启动或刚升级
 * @param {string|null} [options.markerVersion] - 标记文件里记录的版本
 * @param {string|null} [options.currentVersion] - 当前壳版本
 * @returns {string[]} 需要安装的包
 */
export function pluginsToInstall({ desired, installed, firstRunOrUpgrade, markerVersion = null, currentVersion = null }) {
  const installedNames = new Set(
    [...installed].map((entry) => String(entry).split('@').slice(0, entry.startsWith('@') ? 2 : 1).join('@')),
  )
  // 正常启动且标记版本与当前一致：不重复检查，零开销。
  if (!firstRunOrUpgrade && markerVersion !== null && markerVersion === currentVersion) return []
  return desired.filter((pkg) => !installedNames.has(pkg))
}

/** 规范化“已安装”条目的包名（去掉版本、处理 scoped 包）。 */
export function packageName(spec) {
  const text = String(spec)
  if (text.startsWith('@')) {
    const at = text.indexOf('@', 1)
    return at === -1 ? text : text.slice(0, at)
  }
  const at = text.indexOf('@')
  return at === -1 ? text : text.slice(0, at)
}
