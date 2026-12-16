/**
 * Electron 默认不给的原生右键菜单：按当前编辑状态动态给项，中文文案。
 *  - 可编辑处：撤销/重做/剪切/复制/粘贴/全选（按可用性置灰）
 *  - 选中文字：只给复制
 *  - 无选中且不可编辑：不弹菜单
 * 逻辑抽成纯函数 isEditable / selectionHasText 便于单测；buildMenuTemplate 产出
 * Electron Menu 模板。
 * @module context-menu
 */

/**
 * 判断一个点击目标是否可编辑。
 * @param {object} params
 * @param {string} params.tagName
 * @param {boolean} [params.isContentEditable]
 * @param {string} [params.type]
 * @returns {boolean}
 */
export function isEditable({ tagName, isContentEditable = false, type = '' }) {
  const tag = String(tagName).toUpperCase()
  if (isContentEditable) return true
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') {
    const textLike = new Set(['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number'])
    return textLike.has(String(type).toLowerCase())
  }
  return false
}

/** 选中文本是否非空（仅裁剪掉空白）。 */
export function selectionHasText(text) {
  return typeof text === 'string' && text.trim().length > 0
}

/**
 * 构造 Electron 右键菜单模板。
 *
 * @param {object} state
 * @param {boolean} state.editable - 点击处是否可编辑
 * @param {boolean} state.hasText - 是否有选中文字
 * @param {object} state.flags - 各项可用性 { undo, redo, cut, copy, paste, selectAll }
 * @returns {Array<{label?:string, role?:string, enabled?:boolean, type?:string}>|null}
 *   返回 null 表示不该弹菜单。
 */
export function buildMenuTemplate({ editable, hasText, flags = {} }) {
  if (!editable && !hasText) return null
  const enabled = (key, fallback = true) => flags[key] ?? fallback
  if (!editable && hasText) {
    return [{ label: '复制', role: 'copy', enabled: enabled('copy') }]
  }
  return [
    { label: '撤销', role: 'undo', enabled: enabled('undo') },
    { label: '重做', role: 'redo', enabled: enabled('redo') },
    { type: 'separator' },
    { label: '剪切', role: 'cut', enabled: enabled('cut') },
    { label: '复制', role: 'copy', enabled: enabled('copy') },
    { label: '粘贴', role: 'paste', enabled: enabled('paste') },
    { label: '全选', role: 'selectAll', enabled: enabled('selectAll') },
  ]
}
