/**
 * @module login-shell-environment
 */

import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  FAILURE,
  loginShellCandidates,
  loginShellTimeoutFallback,
  mergeLoginShellEnvironment,
  parseLoginShellOutput,
  readLoginShellEnvironment,
  resolveLoginShellConfig,
} from './login-shell-environment.js'

const DELIMITER = '_DSH_SHELL_ENV_DELIMITER_'

/**
 * @param {string[]} entries - `NAME=value` strings, NUL-joined as `env -0` prints them
 * @returns {string} the probe's stdout with both delimiters in place
 */
function dump(entries) {
  return `\0${DELIMITER}\0${entries.join('\0')}\0${DELIMITER}\0`
}

describe('parseLoginShellOutput', () => {
  it('reads the variables between the two delimiters', () => {
    const parsed = parseLoginShellOutput(dump(['PATH=/usr/bin:/bin', 'LANG=zh_CN.UTF-8']))
    assert.deepEqual(parsed, { PATH: '/usr/bin:/bin', LANG: 'zh_CN.UTF-8' })
  })

  it('keeps a value that contains spaces, quotes or newlines', () => {
    // `env -0` exists precisely because values may contain separators.
    const parsed = parseLoginShellOutput(dump(['OPTS=a b "c" \n d=not-a-pair']))
    assert.equal(parsed?.OPTS, 'a b "c" \n d=not-a-pair')
  })

  it('ignores noise the startup files printed around the dump', () => {
    const parsed = parseLoginShellOutput(`oh-my-zsh banner\n${dump(['A=1'])}\nbye\n`)
    assert.deepEqual(parsed, { A: '1' })
  })

  it('rejects output that does not carry both delimiters', () => {
    assert.equal(parseLoginShellOutput('nothing here'), undefined)
    assert.equal(parseLoginShellOutput(`\0${DELIMITER}\0PATH=/bin`), undefined)
    assert.equal(parseLoginShellOutput(''), undefined)
  })

  it('drops entries with no name', () => {
    // A line like `=value` is not a variable; keeping it would put an empty
    // name into the environment.
    const parsed = parseLoginShellOutput(dump(['GOOD=1', '=2', 'ALSO=3']))
    assert.deepEqual(Object.keys(parsed ?? {}), ['GOOD', 'ALSO'])
  })
})

describe('mergeLoginShellEnvironment', () => {
  it('lets the shell override what the session manager provided', () => {
    const merged = mergeLoginShellEnvironment({ PATH: '/usr/bin' }, { PATH: '/opt/bin:/usr/bin' })
    assert.equal(merged.PATH, '/opt/bin:/usr/bin')
  })

  it('keeps the probe session variables and the launcher-owned ones', () => {
    // The probe ran in the home directory and its own session; those describe
    // the probe, not the kernel. `DSH_*` and `ELECTRON_*` were already resolved
    // by this launcher, and a stale value from an rc file would undo that.
    const merged = mergeLoginShellEnvironment(
      { DSH_HOME: '/resolved/home', ELECTRON_USER_DATA: '/resolved/data' },
      {
        PWD: '/home/user',
        OLDPWD: '/',
        SHLVL: '3',
        _: '/usr/bin/env',
        DISABLE_AUTO_UPDATE: 'true',
        ZSH_TMUX_AUTOSTARTED: 'true',
        ZSH_TMUX_AUTOSTART: 'false',
        DSH_HOME: '/stale/from/rc',
        ELECTRON_RUN_AS_NODE: '1',
        PATH: '/opt/bin',
        LANG: 'zh_CN.UTF-8',
      },
    )
    assert.equal(merged.PWD, undefined)
    assert.equal(merged.OLDPWD, undefined)
    assert.equal(merged.SHLVL, undefined)
    assert.equal(merged._, undefined)
    assert.equal(merged.DISABLE_AUTO_UPDATE, undefined)
    assert.equal(merged.DSH_HOME, '/resolved/home')
    assert.equal(merged.ELECTRON_USER_DATA, '/resolved/data')
    assert.equal(merged.ELECTRON_RUN_AS_NODE, undefined)
    // Every other variable the startup files export is the point of the read.
    assert.equal(merged.LANG, 'zh_CN.UTF-8')
    assert.equal(merged.PATH, '/opt/bin')
  })

  it('modifies neither argument', () => {
    const base = { PATH: '/usr/bin' }
    const shell = { PATH: '/opt/bin' }
    mergeLoginShellEnvironment(base, shell)
    assert.deepEqual(base, { PATH: '/usr/bin' })
    assert.deepEqual(shell, { PATH: '/opt/bin' })
  })
})

describe('resolveLoginShellConfig', () => {
  it('defaults to ten seconds', () => {
    assert.equal(resolveLoginShellConfig({}), 10_000)
  })

  it('accepts a bound inside the safe range', () => {
    assert.equal(resolveLoginShellConfig({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: '2500' }), 2500)
    assert.equal(resolveLoginShellConfig({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: '60000' }), 60_000)
  })

  it('reports a substitution instead of making it silently', () => {
    // The official shell exits on an unusable value. This one keeps the launch
    // and says what it used instead, so a typo is visible without being fatal.
    for (const raw of ['0', '999', '2147483648', 'abc', '1.5']) {
      const message = loginShellTimeoutFallback({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: raw })
      assert.ok(message, `${raw} must be reported`)
      assert.match(message, /using 10000 instead/)
      assert.ok(message.includes(JSON.stringify(raw)), `${raw} must be quoted back`)
    }
  })

  it('stays quiet when the value is used as written', () => {
    assert.equal(loginShellTimeoutFallback({}), null)
    assert.equal(loginShellTimeoutFallback({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: '' }), null)
    assert.equal(loginShellTimeoutFallback({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: '2500' }), null)
    assert.equal(loginShellTimeoutFallback({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: '60000' }), null)
    // An explicit 10000 is the same value, but it was not substituted.
    assert.equal(loginShellTimeoutFallback({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: '10000' }), null)
  })

  it('falls back rather than trusting a value outside the range', () => {
    // A rc file that hangs must not be able to stall startup, and a value that
    // cannot be honoured as written is a typo whose intent is unknowable.
    for (const raw of ['0', '-1', '999', '2147483648', 'abc', '1.5', '']) {
      assert.equal(
        resolveLoginShellConfig({ DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: raw }),
        10_000,
        `${raw} must not be honoured`,
      )
    }
  })
})

describe('loginShellCandidates', () => {
  it('always offers the fixed shells and never repeats one', () => {
    const candidates = loginShellCandidates()
    assert.deepEqual(candidates, [...new Set(candidates)])
    for (const fallback of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
      assert.ok(candidates.includes(fallback), `${fallback} must be offered`)
    }
  })
})

describe('readLoginShellEnvironment', () => {
  it('returns the inherited environment untouched on Windows', async () => {
    // A Windows GUI launch already inherits the registry environment, so there
    // is nothing to read — and probing would only cost startup time.
    const base = { PATH: 'C:\\Windows' }
    const result = await readLoginShellEnvironment(base, 10_000, {
      platform: 'win32',
      shells: ['/bin/sh'],
    })
    assert.equal(result.environment, base)
    assert.deepEqual(result.failures, [])
  })

  it('records each failing candidate and keeps the inherited environment', async () => {
    const base = { PATH: '/usr/bin' }
    const result = await readLoginShellEnvironment(base, 10_000, {
      platform: 'linux',
      // Neither path exists in any sane installation; the read must fall
      // through rather than reject, because startup may not depend on it.
      shells: ['/nonexistent/shell-a', '/nonexistent/shell-b'],
    })
    assert.equal(result.environment, base)
    // One entry per candidate per probe mode: a shell that cannot be spawned
    // fails in both, and the record must show that rather than silently halving.
    assert.equal(result.failures.length, 4)
    assert.deepEqual(
      result.failures.map((failure) => failure.shell),
      [
        '/nonexistent/shell-a',
        '/nonexistent/shell-a',
        '/nonexistent/shell-b',
        '/nonexistent/shell-b',
      ],
    )
    for (const failure of result.failures) {
      assert.equal(typeof failure.reason, 'string')
      assert.ok(failure.reason.length > 0, 'a failure must say why')
    }
  })

  it('stops trying candidates once aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await readLoginShellEnvironment({ PATH: '/usr/bin' }, 10_000, {
      platform: 'linux',
      shells: ['/bin/sh', '/bin/bash', '/bin/zsh'],
      signal: controller.signal,
    })
    // The abort is checked before the first probe of the first shell, so
    // exactly one failure is recorded and no candidate after it is touched.
    assert.equal(result.failures.length, 1)
    assert.equal(result.failures[0]?.reason, FAILURE.aborted)
  })
})

/**
 * Regression cover for the reported failure: on Deepin 25 with Node installed
 * through nvm, the shell reported the environment was not ready and no Node was
 * found anywhere on the search path.
 *
 * nvm writes its `export PATH=...` line into `~/.bashrc`, and a login shell
 * (`-ilc`) does not read that file — it reads `~/.profile` instead. Probing
 * only the login mode therefore lost the one Node the user actually had. These
 * tests drive a real `bash` against a synthetic home so the startup-file
 * semantics are the ones the machine actually implements, not ones assumed
 * from documentation.
 */
describe('nvm installed only in ~/.bashrc', () => {
  /** @type {string} */
  let home
  /** @type {string} */
  let nvmBin

  try {
    // A version-manager layout: `~/.nvm/versions/node/<version>/bin`, which is
    // where the real nvm puts the binaries it activates.
    home = mkdtempSync(join(tmpdir(), 'dsh-nvm-home-'))
    nvmBin = join(home, '.nvm', 'versions', 'node', 'v24.19.0', 'bin')
    mkdirSync(nvmBin, { recursive: true })
    writeFileSync(join(nvmBin, 'node'), '#!/bin/sh\necho v24.19.0\n', { mode: 0o755 })

    // Only the interactive rc file sets PATH, exactly as nvm's installer does.
    // The `case $-` guard is the Debian/Deepin default, so this also proves the
    // probe's `-i` is what makes the file run.
    writeFileSync(
      join(home, '.bashrc'),
      [
        'case $- in',
        '  *i*) ;;',
        '  *) return;;',
        'esac',
        'export NVM_DIR="$HOME/.nvm"',
        'export PATH="$NVM_DIR/versions/node/v24.19.0/bin:$PATH"',
        '',
      ].join('\n'),
    )
  } catch {
    // A synthetic home cannot be built; the tests below will fail loudly rather
    // than be silently skipped.
    home = ''
    nvmBin = ''
  }

  /** @returns {NodeJS.ProcessEnv} */
  const baseEnv = () => ({ PATH: '/usr/bin:/bin', HOME: home })

  after(() => {
    if (home !== '') rmSync(home, { recursive: true, force: true })
  })

  it('finds the nvm Node on PATH', async () => {
    const { environment } = await readLoginShellEnvironment(baseEnv(), 15_000, {
      platform: 'linux',
      shells: ['/bin/bash'],
    })
    assert.ok(
      (environment.PATH ?? '').includes(nvmBin),
      `PATH must contain the nvm bin directory, got: ${environment.PATH}`,
    )
  })

  it('lets the interactive rc file win over the login-only environment', async () => {
    // Both probe modes are read. The interactive one is applied last, so a
    // PATH that only `~/.bashrc` sets is the one that survives.
    const { environment } = await readLoginShellEnvironment(baseEnv(), 15_000, {
      platform: 'linux',
      shells: ['/bin/bash'],
    })
    assert.ok(
      (environment.PATH ?? '').startsWith(nvmBin),
      `the nvm directory must lead PATH, got: ${environment.PATH}`,
    )
  })
})

/**
 * A shell whose rc file hangs must cost one deadline, not the whole read. The
 * official shell records the timeout, kills the process group, and moves on to
 * the next candidate; these tests pin that behaviour down without depending on
 * any real rc file.
 */
describe('a candidate that times out', () => {
  /** @type {string} */
  let dir
  /** @type {string} */
  let hanging
  /** @type {string} */
  let healthy

  try {
    dir = mkdtempSync(join(tmpdir(), 'dsh-shell-timeout-'))
    hanging = join(dir, 'hanging.sh')
    healthy = join(dir, 'healthy.sh')
    // Ignores its flags and never finishes: the probe's deadline is what ends it.
    writeFileSync(hanging, '#!/bin/sh\nsleep 30\n', { mode: 0o755 })
    // Prints a dump the way a real login shell would, so the next candidate can
    // be told apart from the one that timed out.
    writeFileSync(
      healthy,
      `#!/bin/sh\nprintf '\\0${DELIMITER}\\0PATH=/healthy/bin\\0${DELIMITER}\\0'\n`,
      { mode: 0o755 },
    )
  } catch {
    dir = ''
    hanging = ''
    healthy = ''
  }

  after(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
  })

  it('moves on to the next candidate instead of giving up', async () => {
    const { environment, failures } = await readLoginShellEnvironment(
      { PATH: '/usr/bin:/bin' },
      1000,
      { platform: 'linux', shells: [hanging, healthy] },
    )
    assert.equal(environment.PATH, '/healthy/bin', 'the healthy shell must still be read')
    assert.deepEqual(failures, [{ shell: hanging, reason: FAILURE.timeout }])
  })

  it('does not spend a second deadline on the same shell', async () => {
    // A timed-out login probe would only hang again in interactive mode, so the
    // candidate is abandoned after one timeout rather than two.
    const { failures } = await readLoginShellEnvironment({ PATH: '/usr/bin' }, 1000, {
      platform: 'linux',
      shells: [hanging],
    })
    assert.equal(failures.length, 1, 'one timeout per candidate, not one per probe mode')
  })
})