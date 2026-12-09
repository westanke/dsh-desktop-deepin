#!/usr/bin/env node
/**
 * 把一份**已经装好的** dsh 内核铺进 `resources/kernel`，供 offline deb 内嵌。
 *
 * ── 为什么不在这里 npm install ────────────────────────────────────────
 * 内核的依赖树有八百多个包。本仓的 `tools/install-kernel.js` 走的是
 * `npm install` 那条路（`npm run kernel:install`），它在国内网络上要跑很久，
 * 而且每次打包都得重来一遍。真正需要「可重复」的是**同一个产物**，不是
 * 同一段下载过程：所以这里只接受一份现成的内核树（本机已装的 dsh），把它
 * 原样复制、校验版本、剪裁无关文件，并写一份 BUNDLE.json 记下来源与版本。
 *
 * 这样打出来的包与「装过 dsh 的机器上跑起来的那一份」逐字节同源 —— 而那一份
 * 已经在本机真机跑通过，比重新解一遍 registry 更可信。
 *
 * ── 源怎么找 ────────────────────────────────────────────────────────
 *   1. `DSH_KERNEL_SRC=/path/to/@deepseek-ai/dsh`（显式指定，最先）
 *   2. `npm root -g` 下的 @deepseek-ai/dsh
 *   3. nvm / fnm / volta / pnpm / yarn 的全局安装位置
 * 源支持两种布局：**包目录**（依赖嵌在它自己的 node_modules 里，npm 全局
 * 安装的形态）与 **payload 根**（`node_modules/@deepseek-ai/dsh` 已按 hoisted
 * 铺好，依赖是兄弟目录——`npm install --install-strategy=hoisted` 或本仓
 * `install-kernel.js` 的产物）。后者必须整棵 node_modules 一起搬。
 * 两种都只接受 `package.json` 版本与 `upstream.lock.json` 的 `kernel.version` 完全
 * 相同的源；不一致就报错退出，绝不「差不多就用」。
 *
 * ── 产物布局 ────────────────────────────────────────────────────────
 *   resources/kernel/
 *   ├── BUNDLE.json                     ← 版本/完整性/架构，构建期写入
 *   ├── package.json                    ← 私有占位，防止被当成可发布包
 *   └── node_modules/@deepseek-ai/dsh/  ← 内核本体（自带嵌套 node_modules）
 *
 * 内核 bin 的相对路径由 `upstream.lock.json` 的 `kernel.bin` 唯一决定，
 * 与 `src/main.js`（bundled 模式）和 `start-shell.sh` / `bootstrap.sh`
 * （system-kernel 模式的兜底）保持一致。
 *
 * 用法：
 *   node tools/bundle-kernel.js            # 缺则铺，已就绪则跳过
 *   node tools/bundle-kernel.js --force    # 强制重铺
 *
 * @module tools/bundle-kernel
 */
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const kernelDir = join(repoRoot, 'resources', 'kernel')
const manifestPath = join(kernelDir, 'BUNDLE.json')

/** @typedef {{kernel: {name: string, version: string, integrity: string, bin: string}}} UpstreamLock */
const lock = /** @type {UpstreamLock} */ (
  JSON.parse(readFileSync(join(repoRoot, 'upstream.lock.json'), 'utf8'))
)
const { name, version, integrity, bin } = lock.kernel
const binPath = join(kernelDir, bin)
const pkgDir = join(kernelDir, 'node_modules', ...name.split('/'))
const force = process.argv.includes('--force')

/** @param {string} dir */
function packageVersion(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version ?? null
  } catch {
    return null
  }
}

/**
 * 目录树大小，仅用于输出。
 * @param {string} dir
 */
function treeBytes(dir) {
  let total = 0
  /** @type {import('node:fs').Dirent[]} */
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const child = join(dir, entry.name)
    if (entry.isDirectory()) total += treeBytes(child)
    else if (entry.isFile()) {
      try {
        total += statSync(child).size
      } catch {
        // 读不到就不计，只影响打印的数字
      }
    }
  }
  return total
}

/** @param {number} bytes */
const mb = (bytes) => (bytes / 1024 / 1024).toFixed(0)

/**
 * 按优先级列出可能的源目录。
 * @returns {string[]}
 */
function candidateSources() {
  /** @type {string[]} */
  const out = []
  if (process.env.DSH_KERNEL_SRC) out.push(resolve(process.env.DSH_KERNEL_SRC))

  // npm root -g：覆盖 npm 装的全局包（含 nvm 下当前 Node 的那一份）。
  try {
    const root = execFileSync('npm', ['root', '-g'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (root) out.push(join(root, ...name.split('/')))
  } catch {
    // 没有 npm 也不影响后面的 glob 探测
  }

  // 版本管理器与第三方包管理器的常见全局位置。globSync 在 Node 22.0 起可用。
  const home = process.env.HOME ?? ''
  const patterns = [
    `${home}/.nvm/versions/node/*/lib/node_modules/${name}`,
    `${home}/.fnm/node-versions/*/installation/lib/node_modules/${name}`,
    `${home}/.volta/tools/image/packages/${name}`,
    `${home}/.local/share/pnpm/global/*/node_modules/${name}`,
    `${home}/.config/yarn/global/node_modules/${name}`,
    `/usr/local/lib/node_modules/${name}`,
    `/usr/lib/node_modules/${name}`,
  ]
  for (const pattern of patterns) {
    try {
      for (const hit of globSync(pattern)) out.push(hit)
    } catch {
      // 某个模式写错不影响其它候选
    }
  }
  return [...new Set(out)]
}

/**
 * 判定候选目录是「包目录」还是「payload 根」。
 * @param {string} dir
 * @returns {{kind: 'package' | 'payload', root: string} | null}
 */
function resolveSource(dir) {
  if (packageVersion(dir) === version) return { kind: 'package', root: dir }
  const hoisted = join(dir, 'node_modules', ...name.split('/'))
  if (packageVersion(hoisted) === version) return { kind: 'payload', root: dir }
  return null
}

/**
 * 判断现有 resources/kernel 是否就是锁里的那一份、且已剪裁过。
 * @returns {boolean}
 */
function alreadyBundled() {
  if (force) return false
  if (!existsSync(binPath)) return false
  if (packageVersion(pkgDir) !== version) return false
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    return manifest?.kernel?.version === version
  } catch {
    return false
  }
}

function main() {
  if (alreadyBundled()) {
    console.log(`resources/kernel 已是 ${name}@${version}（${mb(treeBytes(kernelDir))} MB），跳过`)
    return
  }

  const resolved = candidateSources().map(resolveSource).find((r) => r !== null)
  if (resolved === null || resolved === undefined) {
    const seen = candidateSources()
      .map((dir) => `${dir} → ${packageVersion(dir) ?? '不存在/无 package.json'}`)
      .join('\n  ')
    throw new Error(
      `找不到 ${name}@${version} 的已装内核。安装它，或指定 DSH_KERNEL_SRC：\n` +
        `  npm install --prefix /tmp/kernel-src --install-strategy=hoisted --ignore-scripts \\\n` +
        `    --registry https://registry.npmjs.org ${name}@${version}\n` +
        `  DSH_KERNEL_SRC=/tmp/kernel-src node tools/bundle-kernel.js\n` +
        `已检查：\n  ${seen || '（无候选）'}`,
    )
  }

  console.log(`源（${resolved.kind}）：${resolved.root}`)
  console.log(`复制到 resources/kernel（版本 ${version}）…`)

  rmSync(kernelDir, { recursive: true, force: true })
  if (resolved.kind === 'payload') {
    // hoisted 布局：依赖是包的兄弟，整棵 node_modules 都得搬。
    cpSync(join(resolved.root, 'node_modules'), join(kernelDir, 'node_modules'), {
      recursive: true,
      dereference: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    })
  } else {
    mkdirSync(dirname(pkgDir), { recursive: true })
    // 源自带嵌套 node_modules（npm 全局装的形态），整包复制即可自洽，
    // 不依赖复制目标之外的任何路径。符号链接原样保留。
    cpSync(resolved.root, pkgDir, {
      recursive: true,
      dereference: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    })
  }

  // 私有占位：这个目录是打包载荷，不是可发布/可安装的 npm 包。
  writeFileSync(
    join(kernelDir, 'package.json'),
    `${JSON.stringify({ name: 'dsh-kernel-payload', private: true, version: '0.0.0' }, null, 2)}\n`,
    'utf8',
  )

  // 剪裁：源树是发布给开发者/所有平台的，运行时只读其中一部分。
  // 用本仓既有的 prune-kernel.js（它的删减口径由真实启动 e2e 验证过）。
  console.log('剪裁无关文件（源码/映射/文档/异平台 prebuild）…')
  execFileSync(process.execPath, [join(repoRoot, 'tools', 'prune-kernel.js')], {
    stdio: 'inherit',
    env: {
      ...process.env,
      // 与 build-deb.sh 的 amd64 目标一致；Linux x64 的 prebuild 必须留下。
      DSH_TARGET_PLATFORM: 'linux',
      DSH_TARGET_ARCH: 'x64',
    },
  })

  if (!existsSync(binPath)) throw new Error(`复制后仍找不到内核入口：${binPath}`)
  if (packageVersion(pkgDir) !== version) throw new Error('复制后的版本与 upstream.lock.json 不一致')

  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        $comment:
          '构建期生成：离线 deb 内嵌的内核来源与版本。kernel.version/integrity 以 upstream.lock.json 为唯一真相源。',
        kernel: { name, version, integrity, bin },
        target: { platform: 'linux', arch: 'x64' },
        source: resolved.root.replace(process.env.HOME ?? '\u0000', '~'),
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  console.log(`完成：resources/kernel（${mb(treeBytes(kernelDir))} MB）`)
}

try {
  main()
} catch (error) {
  console.error(`\nbundle-kernel 失败：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
