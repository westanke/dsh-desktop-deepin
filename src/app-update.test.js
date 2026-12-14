import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isNewerAppVersion,
  isTrustedReleaseAsset,
  newerRelease,
  normalizeReleaseVersion,
  parseGiteeRelease,
  parseGithubRelease,
  releaseNotesText,
  selectDebAsset,
  updateCandidateFromRelease,
} from './app-update.js'

const github = {
  tag_name: 'v0.2.24',
  name: 'v0.2.24',
  body: '修复启动问题\n\n- 更新检查',
  published_at: '2026-12-05T00:00:00Z',
  html_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/tag/v0.2.24',
  prerelease: false,
  assets: [
    {
      name: 'DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
      browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.24/DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
      size: 1234,
      digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    {
      name: 'DeepSeek-Harness-Desktop-0.2.24-arm64.deb',
      browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.24/DeepSeek-Harness-Desktop-0.2.24-arm64.deb',
      size: 1200,
    },
  ],
}

test('normalizes tags and compares versions', () => {
  assert.equal(normalizeReleaseVersion('v0.2.24'), '0.2.24')
  assert.equal(normalizeReleaseVersion('  V1.0.0 '), '1.0.0')
  assert.equal(isNewerAppVersion('0.2.23', '0.2.24'), true)
  assert.equal(isNewerAppVersion('0.2.24', '0.2.24'), false)
  assert.equal(isNewerAppVersion('0.2.24', '0.2.23'), false)
  assert.equal(isNewerAppVersion('not-a-version', '0.2.24'), false)
})

test('caps release notes', () => {
  assert.equal(releaseNotesText(null), '')
  const notes = releaseNotesText('x'.repeat(25_000))
  assert.match(notes, /已截断/)
  assert.ok(notes.length < 25_000)
})

test('parses a GitHub release and selects the current architecture', () => {
  const release = parseGithubRelease(github, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(release)
  assert.equal(release.provider, 'github')
  assert.equal(release.version, '0.2.24')
  assert.equal(release.assets.length, 2)
  const asset = selectDebAsset(release, { arch: 'x64' })
  assert.equal(asset?.name, 'DeepSeek-Harness-Desktop-0.2.24-amd64.deb')
  const candidate = updateCandidateFromRelease(release, {
    currentVersion: '0.2.23',
    arch: 'x64',
    owner: 'westanke',
    repo: 'dsh-desktop-deepin',
  })
  assert.ok(candidate)
  assert.equal(candidate.version, '0.2.24')
  assert.equal(candidate.sha256, 'a'.repeat(64))
})

test('rejects an asset URL outside the configured repository', () => {
  const payload = {
    ...github,
    assets: [{
      name: 'DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
      browser_download_url: 'https://evil.example/x.deb',
      size: 1,
    }],
  }
  const release = parseGithubRelease(payload, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(release)
  assert.equal(updateCandidateFromRelease(release, {
    currentVersion: '0.2.23',
    arch: 'x64',
    owner: 'westanke',
    repo: 'dsh-desktop-deepin',
  }), null)
  assert.equal(
    isTrustedReleaseAsset('https://github.com/westanke/dsh-desktop-deepin/releases/download/v1/x.deb', 'github', 'westanke', 'dsh-desktop-deepin'),
    true,
  )
  assert.equal(
    isTrustedReleaseAsset('http://github.com/westanke/dsh-desktop-deepin/releases/download/v1/x.deb', 'github', 'westanke', 'dsh-desktop-deepin'),
    false,
  )
})

test('parses Gitee releases and keeps the constructed page URL', () => {
  const release = parseGiteeRelease({
    tag_name: 'v0.2.24',
    name: '0.2.24',
    body: 'Gitee notes',
    created_at: '2026-12-05T01:00:00Z',
    assets: [{
      name: 'DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
      browser_download_url: 'https://gitee.com/westanke/dsh-desktop-deepin/releases/download/v0.2.24/DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
      size: 10,
    }],
  }, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(release)
  assert.equal(release.provider, 'gitee')
  assert.equal(release.pageUrl, 'https://gitee.com/westanke/dsh-desktop-deepin/releases/tag/v0.2.24')
  assert.equal(release.assets[0]?.sha256, null)
})

test('does not guess when two packages match no architecture', () => {
  const release = parseGithubRelease({
    ...github,
    assets: [
      { name: 'app-one.deb', browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.24/a.deb', size: 1 },
      { name: 'app-two.deb', browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.24/b.deb', size: 1 },
    ],
  }, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(release)
  assert.equal(selectDebAsset(release, { arch: 'x64' }), null)
})

test('newerRelease prefers the higher version and GitHub on a tie', () => {
  const gh = parseGithubRelease(github, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  const gt = parseGiteeRelease({ ...github, tag_name: 'v0.2.23' }, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(gh && gt)
  assert.equal(newerRelease(gh, gt), gh)
  const tied = parseGiteeRelease(github, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(tied)
  assert.equal(newerRelease(gh, tied), gh)
})

test('ignores packages from another release on the same page', () => {
  // Seen in the wild: an upload that swept a stale release/ directory put
  // 0.2.24 and 0.2.25 packages on the v0.2.26 page. Matching the architecture
  // is exactly what makes them look right, so the version has to be checked.
  const release = parseGithubRelease({
    ...github,
    tag_name: 'v0.2.26',
    html_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/tag/v0.2.26',
    assets: [
      {
        name: 'DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
        browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.26/DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
        size: 1,
      },
      {
        name: 'DeepSeek-Harness-Desktop-0.2.25-amd64.deb',
        browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.26/DeepSeek-Harness-Desktop-0.2.25-amd64.deb',
        size: 1,
      },
      {
        name: 'DeepSeek-Harness-Desktop-0.2.26-amd64.deb',
        browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.26/DeepSeek-Harness-Desktop-0.2.26-amd64.deb',
        size: 1,
      },
      {
        name: 'DeepSeek-Harness-Desktop-0.2.26-arm64.deb',
        browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.26/DeepSeek-Harness-Desktop-0.2.26-arm64.deb',
        size: 1,
      },
    ],
  }, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(release)
  assert.equal(selectDebAsset(release, { arch: 'x64' })?.name, 'DeepSeek-Harness-Desktop-0.2.26-amd64.deb')
  assert.equal(selectDebAsset(release, { arch: 'arm64' })?.name, 'DeepSeek-Harness-Desktop-0.2.26-arm64.deb')
})

test('refuses a page that only carries another version', () => {
  const release = parseGithubRelease({
    ...github,
    tag_name: 'v0.2.26',
    html_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/tag/v0.2.26',
    assets: [
      {
        name: 'DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
        browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.26/DeepSeek-Harness-Desktop-0.2.24-amd64.deb',
        size: 1,
      },
    ],
  }, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(release)
  assert.equal(selectDebAsset(release, { arch: 'x64' }), null)
})

test('an unversioned filename is still accepted', () => {
  // Nothing in the name contradicts the release, so it is not a downgrade
  // risk — and refusing it would break anyone publishing without a version.
  const release = parseGithubRelease({
    ...github,
    tag_name: 'v0.2.26',
    html_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/tag/v0.2.26',
    assets: [
      {
        name: 'deepseek-harness-desktop-amd64.deb',
        browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.2.26/deepseek-harness-desktop-amd64.deb',
        size: 1,
      },
    ],
  }, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(release)
  assert.equal(selectDebAsset(release, { arch: 'x64' })?.name, 'deepseek-harness-desktop-amd64.deb')
})

test('a prerelease version in the filename matches its release', () => {
  const release = parseGithubRelease({
    ...github,
    tag_name: 'v0.3.0-rc.1',
    html_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/tag/v0.3.0-rc.1',
    assets: [
      {
        name: 'DeepSeek-Harness-Desktop-0.3.0-rc.1-amd64.deb',
        browser_download_url: 'https://github.com/westanke/dsh-desktop-deepin/releases/download/v0.3.0-rc.1/DeepSeek-Harness-Desktop-0.3.0-rc.1-amd64.deb',
        size: 1,
      },
    ],
  }, { owner: 'westanke', repo: 'dsh-desktop-deepin' })
  assert.ok(release)
  assert.equal(selectDebAsset(release, { arch: 'x64' })?.name, 'DeepSeek-Harness-Desktop-0.3.0-rc.1-amd64.deb')
})
