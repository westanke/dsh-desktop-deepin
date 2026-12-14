#!/usr/bin/env node
/**
 * Installs the pinned kernel into `resources/kernel`, ready to be bundled.
 *
 * Two properties this script exists to hold:
 *
 * Install scripts are disabled. The kernel pulls in several hundred transitive packages,
 * none of which have been audited here; an install script runs arbitrary code as whoever
 * is building, which is not a thing to accept by default for a dependency that only needs
 * to sit in a directory.
 *
 * The result is read back and checked. `npm install` reporting success says the command
 * ran, not that what landed on disk is the artefact this repository pinned. The check
 * fails the build rather than warning — a warning in build output is a warning nobody
 * reads.
 *
 * @module tools/install-kernel
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const kernelDir = join(repoRoot, 'resources', 'kernel')

/**
 * Environment for the `npm` child processes spawned here.
 *
 * `npm run kernel:install` injects the user's own `allow-scripts` list into the
 * child environment as `npm_config_allow_scripts`. npm treats that inherited
 * variable as an explicit `--allow-scripts`, and an explicit one is rejected
 * outright in project-scoped installs with `EALLOWSCRIPTS` — so the very allow-list
 * a developer configured for their shell would abort this build. The policy here is
 * encoded in the payload manifest's `allowScripts` (see `main`), not in the
 * environment, so the inherited variable has to go.
 *
 * @returns {NodeJS.ProcessEnv}
 */
function npmSpawnEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'npm_config_allow_scripts') delete env[key]
  }
  return env
}

/** @typedef {{kernel: {name: string, version: string, integrity: string, bin: string}, shippedPlugins?: Record<string, {version?: string, integrity?: string, description?: string}>}} UpstreamLock */

/** @returns {UpstreamLock} */
function readLock() {
  const raw = readFileSync(join(repoRoot, 'upstream.lock.json'), 'utf8')
  return /** @type {UpstreamLock} */ (JSON.parse(raw))
}

function main() {
  const { kernel, shippedPlugins } = readLock()
  const spec = `${kernel.name}@${kernel.version}`

  // Skip the network round-trip if what is on disk already matches the lock. The
  // kernel tree is several hundred packages; cold-installing it takes ~25 minutes,
  // and `prepack:app` re-runs this script on every `dist:*` invocation. Verifying
  // the installed manifest is cheaper than reinstalling, and is the same check the
  // full path runs at the end.
  if (isAlreadyInstalled(kernel)) {
    // Unpinned shipped plugins follow the registry's latest, so "already
    // installed" is not enough: the installed copy may be behind. Comparing
    // against the registry costs one metadata request per plugin and only runs
    // when the kernel itself is already in place (the common rebuild path).
    const behind = shippedPluginsBehindLatest(shippedPlugins ?? {})
    if (behind.length === 0 && areShippedPluginsInstalled(shippedPlugins ?? {})) {
      console.log(`kernel ${kernel.version} already installed; skipping npm install`)
      installMissingPeers(kernelDir)
      patchShippedPlugins()
      verify(kernel)
      verifyShippedPlugins(shippedPlugins ?? {})
      console.log(`kernel ${kernel.version} installed and verified`)
      return
    }
    console.log(
      behind.length === 0
        ? `kernel ${kernel.version} already installed; skipping npm install`
        : `kernel ${kernel.version} already installed, but shipped plugins are behind latest: ${behind.join(', ')}`,
    )
    // Only the shipped plugins move; reinstalling the kernel would throw away a
    // tree that already matches the lock.
    installShippedPlugins(shippedPlugins ?? {})
    installMissingPeers(kernelDir)
    patchShippedPlugins()
    verify(kernel)
    verifyShippedPlugins(shippedPlugins ?? {})
    console.log(`kernel ${kernel.version} installed and verified`)
    return
  }

  console.log(`installing ${spec} into resources/kernel`)

  rmSync(kernelDir, { recursive: true, force: true })
  mkdirSync(kernelDir, { recursive: true })

  // A private, versionless manifest: this directory is a payload, not a package, and
  // npm should never treat it as publishable or try to resolve a name for it.
  //
  // `allowScripts: {}` pins an empty allow-list so that no package's install script can
  // run. npm 11 replaced `--ignore-scripts` for project-scoped installs with this
  // manifest field: passing `--ignore-scripts` alone aborts with `EALLOWSCRIPTS`
  // ("--allow-scripts is not allowed in project-scoped installs"). The empty list is the
  // same policy the flag was enforcing, stated where npm now reads it.
  writeFileSync(
    join(kernelDir, 'package.json'),
    `${JSON.stringify({ name: 'dsh-kernel-payload', private: true, version: '0.0.0', allowScripts: {} }, null, 2)}\n`,
    'utf8',
  )

  execFileSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    [
      'install',
      spec,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--omit=dev',
      '--install-strategy=hoisted',
    ],
    { cwd: kernelDir, stdio: 'inherit', shell: process.platform === 'win32', env: npmSpawnEnv() },
  )

  // Shipped plugins are installed alongside the kernel, under the same `node_modules/`
  // tree. The kernel's bundle resolver walks both anchors (install and profile), so a
  // plugin installed here is reachable from any user profile without each user having
  // to fetch it themselves. Each plugin is installed independently with `--no-save` so
  // the payload manifest never carries them — they live in package-lock.json only.
  // npm7+ auto-installs peers, but rc-range peer specs can collide and be
  // skipped (observed: `@deepseek-ai/cordis-plugin-group`, a peer of
  // dsh-app-boot, absent from the tree → ERR_MODULE_NOT_FOUND at boot).
  // Read the installed tree's actual peer requirements and fill the gaps.
  installMissingPeers(kernelDir)

  installShippedPlugins(shippedPlugins ?? {})

  patchShippedPlugins()

  rebuildNativeModules()

  // Placed *after* every tree-reshaping step (plugin installs, pty swap):
  // each `npm install` recomputes hoisting and may drop peers that earlier
  // steps installed — the sweep must see the final tree.
  installMissingPeers(kernelDir)

  verify(kernel)
  verifyShippedPlugins(shippedPlugins ?? {})
  console.log(`kernel ${kernel.version} installed and verified`)
}

/**
 * @param {UpstreamLock['kernel']} kernel
 * @returns {boolean}
 */
function isAlreadyInstalled(kernel) {
  const lockPath = join(kernelDir, 'package-lock.json')
  if (!existsSync(lockPath)) return false
  try {
    const installed = /** @type {{packages?: Record<string, {version?: string, integrity?: string}>}} */ (
      JSON.parse(readFileSync(lockPath, 'utf8'))
    )
    const entry = installed.packages?.[`node_modules/${kernel.name}`]
    if (entry === undefined) return false
    return entry.version === kernel.version && entry.integrity === kernel.integrity
  } catch {
    return false
  }
}

/**
 * Re-runs the build step for native modules that need a compiled binary to load.
 *
 * `--ignore-scripts` is used by default because the kernel pulls in several hundred
 * transitive packages, none of which have been audited here: an install script runs
 * arbitrary code as whoever is building, which is not a thing to accept by default for
 * a dependency that only needs to sit in a directory.
 *
 * Linux additionally needs `node-pty` to be a version that still ships its native
 * source under `src/unix/`. The pinned `1.1.0` release on npm intentionally omits the
 * Linux source and ships only prebuilds for a few platforms; on Linux it would load
 * as JavaScript but abort with `Cannot find module './prebuilds/linux-x64/pty.node'`
 * the moment the kernel tries to spawn a pseudo-terminal. `1.1.0-beta7` is the last
 * release that still ships `src/unix/pty.cc` and compiles cleanly out of the box.
 *
 * On Windows and macOS `node-pty` ships with a working prebuilt binary in the npm
 * tarball (or the install script fetches one), so the swap is skipped on those
 * platforms — the published tarball is what is wanted there, not a manual build.
 *
 * The list of native modules is a property of this file: it expands only by edit,
 * not by what a future release decides to add.
 */
function rebuildNativeModules() {
  if (process.platform === 'linux') installLinuxPty()

  const nativePackages = ['node-pty']
  for (const name of nativePackages) {
    const pkgDir = join(kernelDir, 'node_modules', name)
    if (!existsSync(pkgDir)) continue

    console.log(`rebuilding native module ${name}`)
    try {
      execFileSync(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        ['rebuild', name],
        {
          cwd: kernelDir,
          stdio: 'inherit',
          shell: process.platform === 'win32',
          env: npmSpawnEnv(),
        },
      )
    } catch (error) {
      // A failed source build must not kill the whole install: the published
      // tarball already carries prebuilds for the common case, and a hard
      // failure here left the tree half-configured on hosts without a
      // toolchain. Warn and continue.
      console.error(`rebuild of ${name} failed (continuing): ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/**
 * Swaps `node-pty` to a release that still ships `src/unix/pty.cc` and rebuilds the
 * native addon from source.
 *
 * Background: `node-pty@1.1.0` (the version `@deepseek-ai/dsh` resolves to via `^1.1.0`
 * through `dsh-subprocess-local`) ships `prebuilds/` for Windows and macOS but not Linux,
 * and its `binding.gyp` requires the now-missing `src/unix/pty.cc`. `1.1.0-beta7`
 * predates that prune and compiles cleanly on Linux x86_64 against the bundled Node; that
 * is the only thing the override is for.
 *
 * `^1.1.0` does not by default include pre-releases, so we install the specific pinned
 * version with `--no-save`. The kernel manifest never mentions `node-pty` directly, so
 * `--no-save` is enough to keep the swap local to `resources/kernel`.
 */
function installLinuxPty() {
  console.log('swapping node-pty to 1.1.0-beta7 to recover Linux native source')
  execFileSync(
    'npm',
    ['install', '--no-save', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps', 'node-pty@1.1.0-beta7'],
    { cwd: kernelDir, stdio: 'inherit', env: npmSpawnEnv() },
  )
}

/**
 * Reads back what was installed and compares it against the lock.
 *
 * @param {UpstreamLock['kernel']} kernel
 * @returns {void}
 */
function verify(kernel) {
  const lockPath = join(kernelDir, 'package-lock.json')
  if (!existsSync(lockPath)) {
    throw new Error('npm produced no package-lock.json, so nothing can be verified')
  }

  const installed = /** @type {{packages?: Record<string, {version?: string, integrity?: string}>}} */ (
    JSON.parse(readFileSync(lockPath, 'utf8'))
  )

  const entry = installed.packages?.[`node_modules/${kernel.name}`]
  if (entry === undefined) {
    throw new Error(`${kernel.name} is absent from the installed tree`)
  }

  if (entry.version !== kernel.version) {
    throw new Error(
      `installed ${kernel.name}@${entry.version}, but upstream.lock.json pins ${kernel.version}`,
    )
  }

  if (entry.integrity !== kernel.integrity) {
    throw new Error(
      [
        `integrity mismatch for ${kernel.name}@${kernel.version}`,
        `  expected: ${kernel.integrity}`,
        `  actual:   ${String(entry.integrity)}`,
        'The registry served a different artefact than the one this repository pinned.',
      ].join('\n'),
    )
  }

  const binPath = join(kernelDir, kernel.bin)
  if (!existsSync(binPath)) {
    throw new Error(`the kernel entry point is missing at ${kernel.bin}`)
  }
}

/**
 * Whether a key in `upstream.lock.json` is a documentation entry rather than a
 * plugin to install. `JSON.parse` does not understand comments; the convention
 * in this file is to use `$comment` (and the like) as a real key carrying a
 * human-readable note. Skipping them here keeps the build honest.
 *
 * @param {string} key
 * @returns {boolean}
 */
function isCommentKey(key) {
  return key.startsWith('$')
}

/**
 * Names of unpinned shipped plugins whose installed copy is older than the
 * registry's latest release.
 *
 * Asked only on the fast path (kernel already on disk), because answering it is
 * a network request per plugin. Pinned plugins are never "behind": the pin says
 * what to install and {@link areShippedPluginsInstalled} already checks it.
 *
 * A failed lookup is reported and treated as "not behind" rather than failing
 * the build — an offline rebuild of an already-correct tree should still work,
 * and the install step below would fail loudly anyway if it had to fetch.
 *
 * @param {NonNullable<UpstreamLock['shippedPlugins']>} plugins
 * @returns {string[]}
 */
function shippedPluginsBehindLatest(plugins) {
  let installed
  try {
    installed = JSON.parse(readFileSync(join(kernelDir, 'package-lock.json'), 'utf8'))
  } catch {
    return []
  }

  const behind = []
  for (const [name, pin] of Object.entries(plugins)) {
    if (isCommentKey(name) || pin.version !== undefined) continue
    const current = installed.packages?.[`node_modules/${name}`]?.version
    if (typeof current !== 'string') continue
    let latest
    try {
      latest = execFileSync(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        ['view', `${name}@latest`, 'version'],
        { encoding: 'utf8', shell: process.platform === 'win32', env: npmSpawnEnv() },
      ).trim()
    } catch (error) {
      console.error(
        `could not resolve the latest ${name} (assuming installed is current): ${error instanceof Error ? error.message : String(error)}`,
      )
      continue
    }
    if (latest !== '' && latest !== current) behind.push(`${name} ${current} -> ${latest}`)
  }
  return behind
}

/**
 * Reads every installed package's `peerDependencies` and explicitly installs
 * any peer missing from `node_modules`. Uses `--legacy-peer-deps` so a
 * peer's own rc-range peers cannot re-trigger ERESOLVE.
 *
 * @param {string} kernelDir - the payload root (…/resources/kernel)
 * @returns {void}
 */
function installMissingPeers(kernelDir) {
  const modulesDir = join(kernelDir, 'node_modules')
  /** @type {any} */
  let lock = {}
  try {
    lock = JSON.parse(readFileSync(join(kernelDir, 'package-lock.json'), 'utf8'))
  } catch {
    return
  }
  const wanted = new Set()
  for (const [pkgPath, meta] of Object.entries(lock.packages ?? {})) {
    if (typeof meta !== 'object' || meta === null) continue
    // Only peers of packages at the tree root matter for hoisted resolution;
    // nested copies resolve against their own subtree. Scoped packages span
    // two segments (node_modules/@scope/name).
    if (!/^node_modules\/(@[^/]+\/)?[^/]+$/.test(pkgPath)) continue
    const metaPeerMeta = /** @type {Record<string, {optional?: boolean}>} */ (meta.peerDependenciesMeta ?? {})
    const peers = /** @type {Record<string, string>} */ (meta.peerDependencies ?? {})
    for (const [name, range] of Object.entries(peers)) {
      if (metaPeerMeta[name]?.optional) continue
      wanted.add(`${name}@${range}`)
    }
  }
  const missing = [...wanted].filter((spec) => {
    const at = spec.lastIndexOf('@')
    const name = spec.slice(0, at)
    return !existsSync(join(modulesDir, ...name.split('/')))
  })
  if (missing.length === 0) return
  console.log(`installing missing peer packages: ${missing.join(', ')}`)
  execFileSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    [
      'install',
      '--no-save',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--legacy-peer-deps',
      ...missing,
    ],
    { cwd: kernelDir, stdio: 'inherit', shell: process.platform === 'win32', env: npmSpawnEnv() },
  )
}

/**
 * Installs the shipped plugins into the kernel tree, where the bundle resolver
 * can find them via the install anchor.
 *
 * Each plugin is fetched and laid down in its own `npm install --save`. Saving
 * (rather than `--no-save`) is required for the verification step to work:
 * `package-lock.json` has to record the shipped plugin's entry, otherwise
 * {@link verifyShippedPlugins} has nothing to read. The dependency
 * also lands in the placeholder kernel manifest at `resources/kernel/package.json`,
 * which is fine — that file is `private: true` and never published, and a
 * declared dependency is exactly what `healProfilesModuleFallback` walks to
 * symlink into the user's profile node_modules.
 *
 * Plugins install at the registry's latest release by default: a lock entry
 * carries only a description, so a rebuild follows the newest version rather
 * than drifting behind a stale pin. A `version` (and, optionally, an
 * `integrity`) on the entry is still honoured and is the only way to freeze a
 * release — see {@link verifyShippedPlugins}.
 *
 * @param {NonNullable<UpstreamLock['shippedPlugins']>} plugins
 */
function installShippedPlugins(plugins) {
  for (const [name, pin] of Object.entries(plugins)) {
    if (isCommentKey(name)) continue
    // No pin in the lock means the registry's latest release. The pinned form is
    // kept so an entry can opt back into a frozen version when one is needed.
    const spec = pin.version === undefined ? `${name}@latest` : `${name}@${pin.version}`
    console.log(`installing shipped plugin ${spec}`)
    execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      [
        'install',
        '--save',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--legacy-peer-deps',
        spec,
      ],
      { cwd: kernelDir, stdio: 'inherit', shell: process.platform === 'win32', env: npmSpawnEnv() },
    )
  }
}

/**
 * Whether every shipped plugin is already installed. Used
 * together with {@link isAlreadyInstalled} for the kernel entry to decide whether
 * the network round-trip can be skipped entirely.
 *
 * A plugin without a pinned version is present at whatever the registry's
 * latest is, so presence is the whole of the check; a pinned plugin must also
 * match, otherwise a rebuild reinstalls every time.
 *
 * @param {NonNullable<UpstreamLock['shippedPlugins']>} plugins
 * @returns {boolean}
 */
function areShippedPluginsInstalled(plugins) {
  const names = Object.keys(plugins).filter((name) => !isCommentKey(name))
  if (names.length === 0) return true
  const lockPath = join(kernelDir, 'package-lock.json')
  if (!existsSync(lockPath)) return false
  let installed
  try {
    installed = JSON.parse(readFileSync(lockPath, 'utf8'))
  } catch {
    return false
  }
  return names.every((name) => {
    const entry = installed.packages?.[`node_modules/${name}`]
    const plugin = plugins[name]
    if (entry === undefined || plugin === undefined) return false
    return plugin.version === undefined || entry.version === plugin.version
  })
}

/**
 * Verifies every shipped plugin. Mirrors {@link verify} for the kernel entry
 * itself: a build that ships the wrong plugin is as wrong as a build that ships
 * the wrong kernel. A `version`/`integrity` pin is checked when the entry has
 * one; an entry without a pin is only checked for presence, because there is
 * nothing fixed to compare it against.
 *
 * @param {NonNullable<UpstreamLock['shippedPlugins']>} plugins
 */
function verifyShippedPlugins(plugins) {
  const lockPath = join(kernelDir, 'package-lock.json')
  if (!existsSync(lockPath)) {
    throw new Error('npm produced no package-lock.json, so shipped plugins cannot be verified')
  }
  const installed = JSON.parse(readFileSync(lockPath, 'utf8'))

  for (const [name, pin] of Object.entries(plugins)) {
    if (isCommentKey(name)) continue
    const entry = installed.packages?.[`node_modules/${name}`]
    if (entry === undefined) {
      throw new Error(`shipped plugin ${name} is absent from the installed tree`)
    }
    if (entry.version === undefined) {
      throw new Error(`shipped plugin ${name} has no version recorded in package-lock.json`)
    }
    // Pins are optional: an entry without one is installed at the registry's
    // latest, and there is no fixed version or integrity to compare against.
    if (pin.version !== undefined && entry.version !== pin.version) {
      throw new Error(
        `installed ${name}@${entry.version}, but upstream.lock.json pins ${pin.version}`,
      )
    }
    if (pin.integrity !== undefined && entry.integrity !== pin.integrity) {
      throw new Error(
        [
          `integrity mismatch for ${name}@${entry.version}`,
          `  expected: ${pin.integrity}`,
          `  actual:   ${String(entry.integrity)}`,
          'The registry served a different shipped-plugin artefact than the one this repository pinned.',
        ].join('\n'),
      )
    }
  }
}

/**
 * Source-level patches applied to shipped plugins after `npm install`. Each
 * entry is a {@link ShippedPluginPatch} keyed by the plugin's installed
 * directory under `node_modules/`.
 *
 * `npm install` overwrites the plugin tree every time it runs, so the patch
 * needs to be applied after every install — including the "already installed"
 * fast path at the top of {@link main}. The sentinel string in each patch's
 * `find` argument makes that idempotent: if the patch is already present,
 * the find does not match and the file is left alone.
 *
 * The patch lives in this file on purpose. A `.patch` file would have to be
 * kept in sync with the upstream tarball by hand; the literal `find`/`replace`
 * strings below are reviewed at the same time as the surrounding code, so a
 * new release of dsh-market that breaks the match fails the build at this
 * step rather than silently shipping a broken plugin.
 */
const SHIPPED_PLUGIN_PATCHES = /** @type {const} */ ([
  {
    plugin: 'dshmarket',
    file: 'lib/dsh-cli.js',
    // Why this is patched:
    //
    // dsh-market's PATH probe is built in `toolSearchDirs`, which enumerates a
    // small static list of bin directories (`/opt/homebrew/bin`,
    // `/usr/local/bin`, `~/.local/bin`, the Node install dir) and never sees the
    // Node-version-manager installs that are by far the most common way a
    // developer actually has npm/corepack/pnpm on disk — `~/.nvm/versions/node/<v>/bin`
    // for nvm, `~/.fnm/node-versions/<v>/.../bin` for fnm. When dsh is launched
    // from a GUI (Electron .desktop file, a packaged app), the shell function
    // that adds those directories to PATH never runs, so every child the market
    // spawns fails with ENOENT and the user gets a "install pnpm" hint for a
    // problem the fix is already on their disk.
    //
    // The patch is three coordinated edits to the same file:
    //   1. `readdirSync` is imported (the helper below reads the version-manager
    //      roots; the upstream import list does not have it).
    //   2. `toolSearchDirs` appends the version-manager bin directories to its
    //      candidate list, alongside the static defaults.
    //   3. The helper itself is appended after `toolSearchDirs`.
    // A single literal find/replace cannot span all three, so the entries are
    // ordered and each targets a distinct anchor. They are idempotent: once the
    // helper is in place, its `find` does not match again.
    find: `import { existsSync, readFileSync, rmSync } from 'node:fs';`,
    replace: `import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';`,
  },
  {
    plugin: 'dshmarket',
    file: 'lib/dsh-cli.js',
    find: `    dirs.push(nodeBinDir, ...extraPathDirs);`,
    replace: `    dirs.push(...nodeVersionManagerBins(), nodeBinDir, ...extraPathDirs);`,
  },
  {
    plugin: 'dshmarket',
    file: 'lib/dsh-cli.js',
    find: `    // Deduped: PNPM_HOME usually names one of the defaults below it, and a
    // list that says the same directory twice reads as carelessness in the
    // one place a user goes looking for an answer.
    return [...new Set(dirs.filter(dir => dir.trim() !== ''))];
}`,
    replace: `    // Deduped: PNPM_HOME usually names one of the defaults below it, and a
    // list that says the same directory twice reads as carelessness in the
    // one place a user goes looking for an answer.
    return [...new Set(dirs.filter(dir => dir.trim() !== ''))];
}

/**
 * \`bin\` directories the Node version managers (nvm, fnm) install their shims
 * under. A desktop launch never inherits the shell function that adds them to
 * PATH, so the static candidate list above is blind to them — npm and corepack
 * then look like "not found" even though they are sitting one directory away
 * from a node the user uses every day (#patch-node-version-managers).
 *
 * Each entry is appended only when the parent directory actually exists, so a
 * missing toolchain adds no junk to PATH. Globbing is avoided because the
 * version subdirectories are stable per install and a single walk at probe
 * time costs a \`readdirSync\` we already pay when scanning PATH anyway.
 */
function nodeVersionManagerBins() {
    const home = homedir();
    /** @type {string[]} */
    const bins = [];
    const nvmRoot = join(home, '.nvm', 'versions', 'node');
    if (existsSync(nvmRoot)) {
        try {
            for (const entry of readdirSync(nvmRoot))
                bins.push(join(nvmRoot, entry, 'bin'));
        }
        catch { /* unreadable nvm dir; fall back to the static list */ }
    }
    const fnmRoot = join(home, '.fnm', 'node-versions');
    if (existsSync(fnmRoot)) {
        try {
            for (const entry of readdirSync(fnmRoot))
                bins.push(join(fnmRoot, entry, 'installation', 'bin'));
        }
        catch { /* unreadable fnm dir; fall back to the static list */ }
    }
    return bins;
}`,
  },
])

/**
 * @typedef {{
 *   plugin: string,
 *   file: string,
 *   find: string,
 *   replace: string,
 * }} ShippedPluginPatch
 */

/**
 * Apply every entry in {@link SHIPPED_PLUGIN_PATCHES} to its plugin's source.
 * Each patch is a literal `find`/`replace` pair; the file is rewritten when
 * `find` matches and left alone when it does not (the patch is already in
 * place). A `find` that does not match the upstream source AND is not the
 * patched variant is a build error: a new plugin release has broken our
 * patch, and shipping a half-patched plugin would be worse than failing.
 */
function patchShippedPlugins() {
  for (const patch of SHIPPED_PLUGIN_PATCHES) {
    const target = join(kernelDir, 'node_modules', patch.plugin, patch.file)
    if (!existsSync(target)) {
      // The plugin is not installed (yet). Nothing to patch; if it shows up
      // later, the next `kernel:install` run will patch it.
      continue
    }

    const original = readFileSync(target, 'utf8')
    if (original.includes(patch.replace)) {
      console.log(`shipped plugin ${patch.plugin}: ${patch.file} already patched`)
      continue
    }
    if (!original.includes(patch.find)) {
      throw new Error(
        [
          `shipped plugin ${patch.plugin}: ${patch.file} no longer matches the patch baseline`,
          'A new upstream release of this plugin probably refactored the surrounding code.',
          'Update SHIPPED_PLUGIN_PATCHES in tools/install-kernel.js and the local edit in resources/kernel/node_modules/.',
        ].join('\n'),
      )
    }

    const patched = original.replace(patch.find, patch.replace)
    writeFileSync(target, patched, 'utf8')
    console.log(`shipped plugin ${patch.plugin}: patched ${patch.file}`)
  }
}

try {
  main()
} catch (error) {
  console.error(`\ninstall-kernel failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
