import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { hasStoredApiKey } from './onboarding.js'

/**
 * Builds a readFile backed by an in-memory path→content map. Unknown paths
 * throw ENOENT just like the real filesystem.
 */
/**
 * @param {Record<string, string>} files
 * @returns {(path: string, encoding?: string) => string}
 */
function virtualFiles(files) {
  return (path) => {
    if (Object.hasOwn(files, path)) return files[path] ?? ''
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
  }
}

/** @type {Record<string, string | undefined>} */
const EMPTY_ENV = {}
const HOME = '/home/tester/.dsh'

describe('hasStoredApiKey', () => {
  it('accepts a non-empty environment key', () => {
    assert.equal(
      hasStoredApiKey({ dshHome: HOME, env: { DEEPSEEK_API_KEY: 'sk-abc' }, readFile: virtualFiles({}) }),
      true,
    )
  })

  it('rejects blank or missing environment values', () => {
    assert.equal(hasStoredApiKey({ dshHome: HOME, env: { DEEPSEEK_API_KEY: '' }, readFile: virtualFiles({}) }), false)
    assert.equal(hasStoredApiKey({ dshHome: HOME, env: { DEEPSEEK_API_KEY: '   ' }, readFile: virtualFiles({}) }), false)
    assert.equal(hasStoredApiKey({ dshHome: HOME, env: EMPTY_ENV, readFile: virtualFiles({}) }), false)
    assert.equal(hasStoredApiKey({ dshHome: HOME, env: { OTHER_KEY: 'x' }, readFile: virtualFiles({}) }), false)
  })

  it('treats the credentials-file key as present even with an empty value', () => {
    const readFile = virtualFiles({
      [join(HOME, '.credentials.yaml')]: [
        'records:',
        '  DEEPSEEK_API_KEY:',
        '  OLLAMA_API_KEY:',
      ].join('\n'),
    })
    assert.equal(hasStoredApiKey({ dshHome: HOME, env: EMPTY_ENV, readFile }), true)
  })

  it('ignores a credentials file that does not mention the key', () => {
    const readFile = virtualFiles({
      [join(HOME, '.credentials.yaml')]: 'records:\n  OTHER_KEY: secret\n',
    })
    assert.equal(hasStoredApiKey({ dshHome: HOME, env: EMPTY_ENV, readFile }), false)
  })

  it('accepts a .env file in dshHome with a plain assignment', () => {
    const readFile = virtualFiles({ [join(HOME, '.env')]: 'DEEPSEEK_API_KEY=sk-home\n' })
    assert.equal(hasStoredApiKey({ dshHome: HOME, env: EMPTY_ENV, readFile }), true)
  })

  it('accepts export syntax and quoted values', () => {
    const readFile = virtualFiles({
      [join(HOME, '.env')]: 'export DEEPSEEK_API_KEY="sk-quoted"\n',
    })
    assert.equal(hasStoredApiKey({ dshHome: HOME, env: EMPTY_ENV, readFile }), true)
  })

  it('rejects empty .env values and comments', () => {
    for (const content of [
      'DEEPSEEK_API_KEY=\n',
      'DEEPSEEK_API_KEY=   \n',
      'DEEPSEEK_API_KEY=""\n',
      '# DEEPSEEK_API_KEY=sk-commented\n',
      'OTHER_KEY=sk-other\n',
    ]) {
      const readFile = virtualFiles({ [join(HOME, '.env')]: content })
      assert.equal(hasStoredApiKey({ dshHome: HOME, env: EMPTY_ENV, readFile }), false, content)
    }
  })

  it('checks the current working directory .env as the last source', () => {
    const readFile = virtualFiles({ [join(process.cwd(), '.env')]: 'DEEPSEEK_API_KEY=sk-cwd\n' })
    assert.equal(hasStoredApiKey({ dshHome: HOME, env: EMPTY_ENV, readFile }), true)
  })

  it('ignores unreadable files and a missing dshHome', () => {
    assert.equal(
      hasStoredApiKey({
        dshHome: HOME,
        env: EMPTY_ENV,
        readFile: () => {
          throw new Error('EACCES')
        },
      }),
      false,
    )
    assert.equal(hasStoredApiKey({ env: EMPTY_ENV, readFile: virtualFiles({}) }), false)
  })

  it('does not require dshHome when the key is in the environment', () => {
    assert.equal(
      hasStoredApiKey({ env: { DEEPSEEK_API_KEY: 'sk-env' }, readFile: virtualFiles({}) }),
      true,
    )
  })
})
