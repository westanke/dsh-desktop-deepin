/**
 * 文本换行归一化（纯函数，无依赖，构建脚本用）。
 *
 * 为什么要单独做：Windows 的 .bat 必须 CRLF（cmd.exe 解析依赖），
 * shell 脚本必须 LF（CRLF 会让 bash 报 `\r: command not found`）。
 * 仓库里存哪种、构建时产出哪种，必须有唯一口径，否则同一份源码
 * 在本机、CI、新克隆上会产出行为不同的安装包。
 */

/**
 * 统一为 CRLF（Windows 文本：.bat / .cmd）。
 *
 * @param {string|Buffer} input
 * @returns {string}
 */
export function toCrLf(input) {
  const text = typeof input === 'string' ? input : input.toString('utf8')
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n')
}

/**
 * 统一为 LF（POSIX 文本：.sh / .json / .js）。
 *
 * @param {string|Buffer} input
 * @returns {string}
 */
export function toLf(input) {
  const text = typeof input === 'string' ? input : input.toString('utf8')
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}
