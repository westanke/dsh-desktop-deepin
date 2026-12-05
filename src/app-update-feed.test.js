import { test } from 'node:test'
import assert from 'node:assert/strict'
import { discoverAppUpdate } from './app-update-feed.js'

const options = {
  provider: 'auto',
  githubOwner: 'westanke',
  githubRepo: 'dsh-desktop-deepin',
  giteeOwner: 'westanke',
  giteeRepo: 'dsh-desktop-deepin',
  currentVersion: '0.2.23',
  arch: 'x64',
}

function githubPayload(version = '0.2.24') {
  return {
    tag_name: `v${version}`,
    name: version,
    body: 'notes',
    html_url: `https://github.com/westanke/dsh-desktop-deepin/releases/tag/v${version}`,
    assets: [{
      name: `DeepSeek-Harness-Desktop-${version}-amd64.deb`,
      browser_download_url: `https://github.com/westanke/dsh-desktop-deepin/releases/download/v${version}/DeepSeek-Harness-Desktop-${version}-amd64.deb`,
      size: 3,
      digest: `sha256:${'a'.repeat(64)}`,
    }],
  }
}

function giteePayload(version = '0.2.25') {
  return {
    tag_name: `v${version}`,
    name: version,
    body: 'gitee notes',
    assets: [{
      name: `DeepSeek-Harness-Desktop-${version}-amd64.deb`,
      browser_download_url: `https://gitee.com/westanke/dsh-desktop-deepin/releases/download/v${version}/DeepSeek-Harness-Desktop-${version}-amd64.deb`,
      size: 3,
    }],
  }
}

test('auto checks both feeds and chooses the highest installable version', async () => {
  const urls = []
  const discovery = await discoverAppUpdate({
    ...options,
    fetchImpl: async (url) => {
      urls.push(String(url))
      if (String(url).includes('api.github.com')) {
        return new Response(JSON.stringify(githubPayload()), { status: 200 })
      }
      return new Response(JSON.stringify(giteePayload()), { status: 200 })
    },
  })
  assert.equal(urls.length, 2)
  assert.equal(discovery.release?.provider, 'gitee')
  assert.equal(discovery.candidate?.provider, 'gitee')
  assert.equal(discovery.candidate?.version, '0.2.25')
})

test('a failed provider does not hide a successful one', async () => {
  const discovery = await discoverAppUpdate({
    ...options,
    fetchImpl: async (url) => {
      if (String(url).includes('api.github.com')) {
        return new Response(JSON.stringify(githubPayload()), { status: 200 })
      }
      return new Response('rate limited', { status: 429 })
    },
  })
  assert.equal(discovery.candidate?.version, '0.2.24')
})

test('an older release produces no candidate', async () => {
  const discovery = await discoverAppUpdate({
    ...options,
    provider: 'github',
    fetchImpl: async () => new Response(JSON.stringify(githubPayload('0.2.23')), { status: 200 }),
  })
  assert.equal(discovery.release?.version, '0.2.23')
  assert.equal(discovery.candidate, null)
})

test('both feeds failing throws one readable error', async () => {
  await assert.rejects(
    discoverAppUpdate({
      ...options,
      fetchImpl: async () => new Response('nope', { status: 503 }),
    }),
    /github returned HTTP 503.*gitee returned HTTP 503/s,
  )
})
