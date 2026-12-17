/**
 * shell.patch.yml 生成：目录选择器的成对挂载。
 *
 * 需求文档记录的坑：Linux 上无 zenity/kdialog 时，把内核的
 * dsh-host-directory-picker-auto 换成浏览模式。但一个目录选择器交互由**两个**
 * Loader entry 组成——Host 后端（提供 ctx.directoryPicker）和客户端 surface
 * （占用 sidebar.workspaces.directoryFlow / conversation.hero.workspace.directoryFlow
 * 槽位）。只挂后端则槽位无占位者，directoryFlowAvailable 为 false，侧栏「+」
 * 与新会话页目录流都不渲染。
 *
 * 因此降级时必须：禁用 auto 行 + 成对插入后端与 surface。
 *
 * YAML 方言要点（对齐内核 Loader）：顶层是补丁列表；`name` 是守卫而非编辑，
 * 换实现要 disabled 旧行再 insert 新行。手写序列化以保证不把任意数据送进
 * 内核的 `!!js` 求值器。
 * @module shell-patch
 */

/** 浏览模式的一对 loader entry（后端 + 客户端 surface）。 */
export const BROWSE_PAIR = Object.freeze([
  Object.freeze({ id: 'shell-directory-picker', name: '@deepseek-ai/dsh-host-directory-picker-browse' }),
  Object.freeze({ id: 'shell-directory-picker-surface', name: '@deepseek-ai/dsh-client-ui-directory-picker-browse' }),
])

/** 内核默认的自动目录选择器行（降级时禁用它）。 */
export const AUTO_PICKER = Object.freeze({ id: 'directory-picker', name: '@deepseek-ai/dsh-host-directory-picker-auto' })

/**
 * 首次启动时创建默认工作区所依赖的 entry（loader id 稳定，来自包名）。
 *
 * 内核 `defaultWorkspaceDirectory()` 在 Windows 上靠 powershell 查「我的文档」、
 * Linux/UOS 上靠 `xdg-user-dir DOCUMENTS`；这些探测在精简系统/受限账户下会失败，
 * 于是内核报「无法创建默认工作区，请通过选择工作区选择文件夹」，而 browse 对话框
 * 在某些版本下点击无响应，用户就卡死在首次启动。给它一个明确的、已存在的目录，
 * 内核直接在其下建 `<dir>/deepseek-harness/default-workspace`，跳过系统探测。
 */
export const WORKSPACE_CONTROLLER = Object.freeze({ id: 'workspace-controller', name: '@deepseek-ai/dsh-api-workspace-controller' })

/**
 * 文档预览分页上限：内核 `dsh-api-workspace-files` 的 maxLines 默认 5000，
 * 一次读 5000 行会让 Markdown 解析 + shiki 着色在主线程卡几百毫秒
 * （Gitee release v0.2.24 实测：5000 行代码 124–157ms、Markdown 368–418ms；
 * 降到 1500 行后分别 41ms / 104–140ms）。壳通过 patch 固定为 1500，
 * 超过的部分滚到底再加载下一页；agent 的 read 工具走独立 fs 插件，不受影响。
 */
export const WORKSPACE_FILES_MAX_LINES = 1500

/** 给标量加单引号，转义内部单引号。 */
function quote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

/**
 * 生成补丁条目列表。
 * @param {object} options
 * @param {'native'|'browse'} options.strategy
 * @param {string} [options.documentsDirectory] - 已存在的绝对路径，作为默认工作区的父目录（见 WORKSPACE_CONTROLLER）。
 * @returns {Array<object>}
 */
export function buildPatchEntries({ strategy, documentsDirectory }) {
  // 无论原生还是浏览模式，都固定文档预览分页（性能补丁）。
  const entries = [
    { id: 'workspace-files', config: { maxLines: String(WORKSPACE_FILES_MAX_LINES) } },
  ]
  // 固定默认工作区父目录，绕开 Windows powershell / Linux xdg-user-dir 探测失败。
  if (documentsDirectory) {
    entries.push({
      id: WORKSPACE_CONTROLLER.id,
      name: WORKSPACE_CONTROLLER.name,
      config: { documentsDirectory },
    })
  }
  if (strategy === 'native') return entries
  entries.push(
    { id: AUTO_PICKER.id, name: AUTO_PICKER.name, disabled: true },
    { insert: BROWSE_PAIR.map((entry) => ({ ...entry })) },
  )
  return entries
}

/** 序列化单条补丁。 */
function emitEntry(entry, bullet, indent) {
  const lines = []
  const push = (text) => lines.push(`${lines.length === 0 ? bullet : indent}${text}`)
  if (entry.id !== undefined) push(`id: ${quote(entry.id)}`)
  if (entry.name !== undefined) push(`name: ${quote(entry.name)}`)
  if (entry.disabled !== undefined) push(`disabled: ${entry.disabled ? 'true' : 'false'}`)
  if (entry.config !== undefined) {
    push('config:')
    for (const [key, value] of Object.entries(entry.config)) {
      // 纯数字/布尔保持裸值（内核 schema 里 maxLines 等是 number）；其余（含 Windows
      // 路径的反斜杠、冒号、空格）一律加引号，否则 YAML 解析会截断或报错。
      const needsQuote = !/^-?\d+$/.test(String(value)) && value !== 'true' && value !== 'false'
      lines.push(`${indent}  ${quote(key)}: ${needsQuote ? quote(value) : value}`)
    }
  }
  if (entry.insert !== undefined) {
    push('insert:')
    for (const child of entry.insert) {
      lines.push(`${indent}  - id: ${quote(child.id)}`)
      lines.push(`${indent}    name: ${quote(child.name)}`)
    }
  }
  return lines.join('\n') + '\n'
}

/** 把补丁列表序列化成 YAML。空列表输出 `[]`。 */
export function serialisePatch(entries) {
  if (entries.length === 0) return '[]\n'
  return entries.map((entry) => emitEntry(entry, '- ', '  ')).join('')
}

/**
 * 生成完整 shell.patch.yml。始终含文档预览分页补丁；browse 时再含目录选择器成对挂载。
 * @param {object} options
 * @param {'native'|'browse'} options.strategy
 * @param {string} [options.documentsDirectory] - 已存在的绝对路径，固定默认工作区父目录。
 */
export function buildShellPatch({ strategy, documentsDirectory }) {
  return serialisePatch(buildPatchEntries({ strategy, documentsDirectory }))
}

/** 校验 patch 文本是否成对包含后端与 surface（启动自检 + 单测用）。 */
export function hasBrowsePair(yaml) {
  return BROWSE_PAIR.every((entry) => yaml.includes(entry.name))
}
