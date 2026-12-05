/**
 * First-run detection for an already-configured DeepSeek API key.
 *
 * The shell wants to skip its onboarding hint when a key is already available.
 * It must never read the key's value back into the UI, and it must never log
 * it: this module only answers "is there a non-empty key somewhere?" by
 * inspecting sources in the same order the kernel resolves them.
 *
 * @module onboarding
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Matches the credentials-file key line. The value may be empty (the file is
 * `records`/`refs` shaped); the key's mere presence still means a key was
 * configured, because the actual secret lives elsewhere.
 */
const CREDENTIALS_KEY_RE = /^[ \t]*(?:['"]?)DEEPSEEK_API_KEY(?:['"]?)[ \t]*:/m

/**
 * Matches a `DEEPSEEK_API_KEY=value` or `export DEEPSEEK_API_KEY=value` line.
 */
const ENV_LINE_RE = /^[ \t]*(?:export[ \t]+)?DEEPSEEK_API_KEY[ \t]*=[ \t]*(.*)$/

/**
 * Whether a string is a usable (non-blank) value.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function hasValue(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * Strips one pair of matching surrounding quotes from a `.env` value.
 *
 * @param {string} value
 * @returns {string}
 */
function unquote(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' || first === "'") && first === last) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

/**
 * Reads a file defensively; any failure (missing, unreadable, not a file) is
 * treated as "no content".
 *
 * @param {(path: string, encoding: string) => string} readFile
 * @param {string} path
 * @returns {string | null}
 */
function readIfPossible(readFile, path) {
  try {
    const text = readFile(path, 'utf8')
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

/**
 * Whether `$dshHome/.credentials.yaml` mentions the key.
 *
 * Only the key name is matched; the value is never captured or returned.
 *
 * @param {(path: string, encoding: string) => string} readFile
 * @param {string} dshHome
 * @returns {boolean}
 */
function credentialsMentionsKey(readFile, dshHome) {
  const text = readIfPossible(readFile, join(dshHome, '.credentials.yaml'))
  return text !== null && CREDENTIALS_KEY_RE.test(text)
}

/**
 * Whether a `.env` file defines the key with a non-empty value.
 *
 * @param {(path: string, encoding: string) => string} readFile
 * @param {string} path
 * @returns {boolean}
 */
function envFileHasKey(readFile, path) {
  const text = readIfPossible(readFile, path)
  if (text === null) return false
  for (const line of text.split(/\r?\n/)) {
    const match = ENV_LINE_RE.exec(line)
    if (match === null) continue
    if (hasValue(unquote(match[1] ?? ''))) return true
  }
  return false
}

/**
 * Whether a DeepSeek API key is already configured.
 *
 * Sources, in order:
 * 1. `DEEPSEEK_API_KEY` in the environment (non-empty);
 * 2. `$dshHome/.credentials.yaml` containing the `DEEPSEEK_API_KEY` key;
 * 3. `$dshHome/.env` with a non-empty `DEEPSEEK_API_KEY=...` value;
 * 4. `<cwd>/.env` with a non-empty value.
 *
 * Unreadable files and missing directories are ignored. The key value is never
 * returned, logged, or included in an error.
 *
 * @param {{
 *   dshHome?: string,
 *   env?: Record<string, string | undefined>,
 *   readFile?: (path: string, encoding: string) => string,
 * }} [options]
 * @returns {boolean}
 */
export function hasStoredApiKey({
  dshHome,
  env = process.env,
  readFile = /** @type {any} */ (readFileSync),
} = {}) {
  if (hasValue(env?.DEEPSEEK_API_KEY)) return true

  if (typeof dshHome === 'string' && dshHome !== '') {
    if (credentialsMentionsKey(readFile, dshHome)) return true
    if (envFileHasKey(readFile, join(dshHome, '.env'))) return true
  }

  try {
    const cwd = process.cwd()
    if (typeof cwd === 'string' && cwd !== '' && envFileHasKey(readFile, join(cwd, '.env'))) {
      return true
    }
  } catch {
    // cwd was removed underneath us — nothing more to check.
  }

  return false
}
