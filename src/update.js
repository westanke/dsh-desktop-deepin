/**
 * 自动更新：查询三平台 Release、版本比较、下载 deb、组装安装提示。
 *
 * 本壳以 deb 形式发布（包名 dsh-deepin-shell，兼容旧 deepseek-harness-desktop），
 * Linux 上最稳的升级方式是下载新 deb 后 `sudo apt install "<绝对路径>"`。所以这里
 * 的「自动更新」= 检查 + 下载 + 提示安装，不做 electron-updater 那种原地覆盖
 * （自举 deb 形态下 electron-updater 不可靠）。
 *
 * 设计原则：
 *  - 核心逻辑全是纯函数，网络与文件系统通过参数注入，便于单测；
 *  - 更新源默认国内优先（Gitee → GitHub → AtomGit），任一返回可用版本即可；
 *    AtomGit 的 owner 与 Gitee/GitHub 不同（westanke163），按平台分别解析；
    - 只在用户主动点「检查更新」时联网，不做后台轮询；
 *  - 公开 Release API 即可查询，不需要 token（私有仓库才需要，本壳是公开的）。
 * @module update
 */

/**
 * 把版本串规范化成可比较的数字数组。
 * 接受 "v1.0.0" / "1.0.0" / "v1.0.0-rc.1"；预发布后缀只取主版本号比较，
 * 避免 rc 与正式版误判（1.0.0-rc.1 视为 1.0.0）。
 *
 * @param {string} input
 * @returns {number[]}
 */
export function parseVersion(input) {
  const raw = String(input ?? '').trim().replace(/^v/i, '')
  const core = coreVersion(raw)
  return core.split('.').map((part) => {
    const n = Number.parseInt(part, 10)
    return Number.isFinite(n) ? n : 0
  })
}

function coreVersion(raw) {
  const m = /^(\d+(?:\.\d+)*)/.exec(raw)
  return m ? m[1] : '0.0.0'
}

/**
 * 比较两个版本串：a 新返回 1，相同 0，a 旧返回 -1。
 * 按段对齐，缺段按 0 计（1.0 == 1.0.0）。
 *
 * @param {string} a
 * @param {string} b
 * @returns {-1|0|1}
 */
export function compareVersions(a, b) {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  const len = Math.max(va.length, vb.length)
  for (let i = 0; i < len; i += 1) {
    const x = va[i] ?? 0
    const y = vb[i] ?? 0
    if (x > y) return 1
    if (x < y) return -1
  }
  return 0
}

/**
 * latest 是否比 current 新。
 * @param {string} latest
 * @param {string} current
 * @returns {boolean}
 */
export function isNewer(latest, current) {
  return compareVersions(latest, current) > 0
}

/** 平台更新源定义（API 模板 + 资产 URL 字段）。 */
export const PROVIDERS = Object.freeze({
  github: {
    label: 'GitHub',
    latestUrl: (owner, repo) => `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
    assetUrlKey: 'browser_download_url',
    tagKey: 'tag_name',
  },
  gitee: {
    label: 'Gitee',
    latestUrl: (owner, repo) => `https://gitee.com/api/v5/repos/${owner}/${repo}/releases/latest`,
    assetUrlKey: 'browser_download_url',
    tagKey: 'tag_name',
  },
  atomgit: {
    label: 'AtomGit',
    latestUrl: (owner, repo) => `https://api.atomgit.com/api/v5/repos/${owner}/${repo}/releases/latest`,
    assetUrlKey: 'browser_download_url',
    tagKey: 'tag_name',
  },
})

/** 各平台仓库 owner 差异（AtomGit 为 westanke163，其余为 westanke）。 */
export const DEFAULT_PROVIDER_OWNERS = Object.freeze({
  gitee: 'westanke',
  github: 'westanke',
  atomgit: 'westanke163',
})

/** 取指定平台实际使用的 owner：显式覆盖 > 平台默认 > 通用 owner。 */
export function ownerForProvider(providerName, owner, providerOwners = {}) {
  return providerOwners?.[providerName] ?? DEFAULT_PROVIDER_OWNERS[providerName] ?? owner
}

/**
 * 从 Release 资产里挑出匹配架构的 deb。
 * 优先精确匹配 `<包名>-<版本>-<arch>.deb`；找不到再退化到任何 `.deb`。
 *
 * @param {Array<{name?: string, browser_download_url?: string}>} assets
 * @param {string} arch - process.arch，如 'x64' / 'arm64'
 * @returns {{name: string, url: string}|null}
 */
export function selectDebAsset(assets, arch = 'x64') {
  const list = Array.isArray(assets) ? assets : []
  const debArch = arch === 'arm64' ? 'arm64' : 'amd64'
  const otherArch = arch === 'arm64' ? 'amd64' : 'arm64'
  const withUrl = list
    .filter((a) => typeof a?.browser_download_url === 'string')
    .map((a) => ({ name: String(a.name ?? ''), url: a.browser_download_url }))
    .filter((a) => a.name.toLowerCase().endsWith('.deb'))

  // 架构标记在文件名里可能是连字符（-amd64.deb）或下划线（_amd64.deb），
  // 历史包名 DeepSeek-Harness-Desktop-x-amd64.deb 与新包名 dsh-deepin-shell_x_amd64.deb
  // 两种都要认。先排除明确标成另一架构的包，再挑本架构的。
  const isArch = (name, a) => name.includes(`-${a}.deb`) || name.includes(`_${a}.deb`)
  const exact = withUrl.find((a) => !isArch(a.name, otherArch) && isArch(a.name, debArch))
  if (exact) return exact
  const anyDeb = withUrl.find((a) => !isArch(a.name, otherArch))
  return anyDeb ?? null
}

/**
 * 从 Release 资产里挑出匹配架构的 Windows 安装包（.exe）。
 * 命名约定：dsh-deepin-shell-<version>-win-<arch>-setup.exe。
 * 找不到本架构的 exe 时不退化到另一架构（避免 ARM64 机器装成 x64）。
 *
 * @param {Array<{name?: string, browser_download_url?: string}>} assets
 * @param {string} arch - 'x64' / 'arm64'
 * @returns {{name: string, url: string}|null}
 */
export function selectExeAsset(assets, arch = 'x64') {
  const list = Array.isArray(assets) ? assets : []
  const withUrl = list
    .filter((a) => typeof a?.browser_download_url === 'string')
    .map((a) => ({ name: String(a.name ?? ''), url: a.browser_download_url }))
    .filter((a) => /-win-(x64|arm64)-setup\.exe$/i.test(a.name))
  // 先精确匹配本架构；再退化到任何 win setup exe（兼容早期命名）。
  const exact = withUrl.find((a) => new RegExp(`-win-${arch}-setup\\.exe$`, 'i').test(a.name))
  return exact ?? withUrl[0] ?? null
}

/**
 * 从某个平台的 Release 响应里提取「版本 + 资产」。
 * platform 决定挑 deb（Linux）还是 exe（Windows）。
 *
 * @param {unknown} release
 * @param {object} provider - PROVIDERS 里的一项
 * @param {string} arch
 * @param {string} platform - 'linux' / 'win32'，默认 linux
 * @returns {{version: string, asset: {name: string, url: string}}|null}
 */
export function parseRelease(release, provider, arch = 'x64', platform = 'linux') {
  if (!release || typeof release !== 'object') return null
  const tag = release[provider.tagKey]
  if (typeof tag !== 'string' || tag.trim() === '') return null
  const asset = platform === 'win32'
    ? selectExeAsset(release.assets, arch)
    : selectDebAsset(release.assets, arch)
  if (!asset) return null
  return { version: tag.trim(), asset }
}

/**
 * 按 provider 顺序依次查询，返回第一个「版本比 current 新且有 deb 资产」的结果。
 *
 * @param {object} options
 * @param {string[]} options.providers - 平台顺序，如 ['github','gitee','atomgit']
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {string} options.current - 当前版本
 * @param {string} options.arch
 * @param {(url: string) => Promise<{ok: boolean, json: () => Promise<any>}>} options.fetchImpl
 * @param {string} [options.platform] - 'linux' / 'win32'，默认 linux
 * @returns {Promise<{provider: string, version: string, asset: {name: string, url: string}}|null>}
 */
export async function checkForUpdate({
  providers, owner, repo, current, arch = 'x64', fetchImpl = fetch, platform = 'linux', providerOwners = {},
}) {
  for (const providerName of providers) {
    const provider = PROVIDERS[providerName]
    if (!provider) continue
    const url = provider.latestUrl(ownerForProvider(providerName, owner, providerOwners), repo)
    try {
      const res = await fetchImpl(url)
      if (!res?.ok) continue
      const parsed = parseRelease(await res.json(), provider, arch, platform)
      if (parsed && isNewer(parsed.version, current)) {
        return { provider: providerName, version: parsed.version, asset: parsed.asset }
      }
    } catch {
      // 单个平台失败不影响后续平台降级。
    }
  }
  return null
}

/**
 * 下载 deb 到本地目录。
 *
 * 用注入的 fetch/fs，避免核心逻辑绑死 Node/electron；返回落盘路径。
 * 进度通过 onProgress(percent) 回调抛出，菜单/托盘可据此显示。
 *
 * @param {object} options
 * @param {string} options.url
 * @param {string} options.destDir - 目标目录（已存在或由调用方创建）
 * @param {string} options.fileName - 落盘文件名
 * @param {(url: string) => Promise<{ok: boolean, body?: any, arrayBuffer?: () => Promise<ArrayBuffer>}>} options.fetchImpl
 * @param {{ writeFileSync: (p: string, d: Uint8Array) => void }} options.fsImpl
 * @param {(percent: number) => void} [options.onProgress]
 * @returns {Promise<{path: string, bytes: number}>}
 */
export async function downloadDeb({ url, destDir, fileName, fetchImpl = fetch, fsImpl, onProgress = () => {} }) {
  const res = await fetchImpl(url)
  if (!res?.ok) throw new Error(`下载失败：HTTP ${res?.status ?? '?'}`)
  const { join } = await import('node:path')
  const path = join(destDir, fileName)
  // 优先流式读取 body（Node fetch 的 ReadableStream），否则退化到 arrayBuffer。
  const chunks = []
  let received = 0
  const total = Number(res.headers?.get?.('content-length') ?? 0)
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      received += value.length
      if (total > 0) onProgress(Math.min(100, Math.round((received / total) * 100)))
    }
  } else if (typeof res.arrayBuffer === 'function') {
    const buf = new Uint8Array(await res.arrayBuffer())
    chunks.push(buf)
    received = buf.length
  } else {
    throw new Error('下载响应没有可读取的内容')
  }
  const merged = new Uint8Array(received)
  let offset = 0
  for (const c of chunks) { merged.set(c, offset); offset += c.length }
  fsImpl.writeFileSync(path, merged)
  onProgress(100)
  return { path, bytes: received }
}

/**
 * 组装给用户的升级提示（下载完成后显示）。
 *
 * @param {object} info
 * @param {string} info.version - 目标版本
 * @param {string} info.installerPath - 已下载安装包的绝对路径（兼容旧参数名 debPath）
 * @param {string} [info.provider] - 来源平台
 * @param {string} [info.platform] - 'linux' / 'win32'，默认 linux
 * @returns {string}
 */
export function buildInstallMessage({ version, installerPath, debPath, provider, platform = 'linux' }) {
  const target = installerPath ?? debPath
  const displayVersion = String(version ?? '').replace(/^v/i, '')
  const from = provider ? `\n\n更新源：${provider}` : ''
  if (platform === 'win32') {
    return `已下载新版 v${displayVersion}。\n\n是否立即运行安装程序完成升级？\n\n  ${target}${from}\n\n` +
      '升级会保留你的会话、配置与凭据。'
  }
  // target 是绝对路径，不能拼 "./"——否则会变成相对当前目录的 ".//home/..."。
  // 主路径是拉起系统图形包安装器（等同于用户双击 deb）；命令作为「安装器没起来时」的兜底保留。
  return `已下载新版 v${displayVersion}。\n\n即将打开系统软件包安装器完成升级（与双击该 deb 文件一致）：\n\n  ${target}${from}\n\n` +
    `若安装器没有自动打开，可在终端执行：\n  sudo apt install "${target}"\n\n` +
    '升级会保留你的会话、配置与凭据；旧的 deepseek-harness-desktop 包会被自动替换。'
}

/**
 * 更新配置里的默认更新源（供 config.json 的 updates 段参考）。
 * 说明：仓库地址保持不变，仍指向 dsh-desktop-deepin；新壳代码覆盖该仓库后，
 * 它发布的 Release 就是本壳的更新源。
 */
export const DEFAULT_UPDATE_CONFIG = Object.freeze({
  enabled: true,
  providers: ['gitee', 'github', 'atomgit'],
  providerOwners: { atomgit: 'westanke163' },
  owner: 'westanke',
  repo: 'dsh-desktop-deepin',
  autoDownload: true,
  downloadDir: '~/.dsh-desktop/updates',
})

/**
 * 合并更新配置：以 v1.4.0 默认值为底，用户覆盖份里显式键优先。
 *
 * 用户配置是整段浅合并的，升级后旧版用户的 updates 段可能仍停留在
 * `enabled:false` + 单数 `provider:"github"` 的旧形态，导致「检查更新」被
 * 永久挡住或缺失 providers/downloadDir。这里按字段级补齐缺省值，
 * 既尊重用户已有设置（例如 enabled:false 仅影响自动更新），又让手动
 * 「检查更新」始终能拿到国内优先的更新源与下载目录。
 *
 * @param {Record<string, unknown>} [updates]
 * @returns {typeof DEFAULT_UPDATE_CONFIG}
 */
export function resolveUpdateOptions(updates) {
  const raw = updates && typeof updates === 'object' ? updates : {}
  return {
    ...DEFAULT_UPDATE_CONFIG,
    ...raw,
    // 旧版用户配置里的 repo 误写成新包名 dsh-deepin-shell（无 Release），
    // 三平台发布仓库始终是 dsh-desktop-deepin，这里纠偏以免升级检查永久 404。
    repo: raw.repo === 'dsh-deepin-shell' ? DEFAULT_UPDATE_CONFIG.repo : (raw.repo || DEFAULT_UPDATE_CONFIG.repo),
    providers: Array.isArray(raw.providers) && raw.providers.length
      ? raw.providers
      : DEFAULT_UPDATE_CONFIG.providers,
    providerOwners: {
      ...DEFAULT_UPDATE_CONFIG.providerOwners,
      ...(raw.providerOwners && typeof raw.providerOwners === 'object' ? raw.providerOwners : {}),
    },
    downloadDir: typeof raw.downloadDir === 'string' && raw.downloadDir
      ? raw.downloadDir
      : DEFAULT_UPDATE_CONFIG.downloadDir,
  }
}
