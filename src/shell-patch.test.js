import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { buildShellPatch, serialisePatch, DESKTOP_PLATFORMS } from './shell-patch.js'

describe('buildShellPatch', () => {
  it('is empty by default, so the kernel keeps its own defaults', () => {
    assert.deepEqual(buildShellPatch(), [])
  })

  it('re-enables the native sidebar browser tab', () => {
    const [entry] = buildShellPatch({ enableSidebarBrowser: true })
    assert.equal(entry?.id, 'ui-sidebar-browser')
    assert.equal(entry?.name, '@deepseek-ai/dsh-client-ui-sidebar-browser')
    assert.equal(entry?.disabled, false)
  })

  it('sends Chat links to the system browser when the shell is asked to', () => {
    const row = buildShellPatch({ openLinksInSystemBrowser: true })
      .find((entry) => entry.id === 'ui-chat')
    assert.ok(row, 'a ui-chat row must be present')
    assert.equal(row.name, '@deepseek-ai/dsh-client-ui-chat')
    // The Chat client reads this exact field; `new-tab` is its name for "leave the
    // app", because the client calls window.open and the main process turns that
    // into shell.openExternal.
    assert.deepEqual(row.config, { linkOpening: 'new-tab' })
  })

  it('leaves Chat link routing to the kernel default when not asked to change it', () => {
    assert.equal(buildShellPatch().some((entry) => entry.id === 'ui-chat'), false)
    assert.equal(
      buildShellPatch({ openLinksInSystemBrowser: false }).some((entry) => entry.id === 'ui-chat'),
      false,
    )
  })

  it('caps the document-preview page size without touching the Host default file', () => {
    const entries = buildShellPatch({ documentPreviewPageLines: 1500 })
    const row = entries.find((entry) => entry.id === 'workspace-files')
    assert.ok(row, 'a workspace-files row must be present')
    assert.equal(row.name, '@deepseek-ai/dsh-api-workspace-files')
    assert.equal(row.config?.maxLines, 1500)
  })

  it('rejects invalid document-preview page sizes', () => {
    assert.throws(() => buildShellPatch({ documentPreviewPageLines: 0 }), RangeError)
    assert.throws(() => buildShellPatch({ documentPreviewPageLines: 1.5 }), RangeError)
  })

  it('swaps the directory picker by disabling and inserting, never by renaming', () => {
    const entries = buildShellPatch({ useBrowseDirectoryPicker: true })

    const disable = entries.find((entry) => entry.id === 'directory-picker')
    assert.ok(disable, 'the existing row must be disabled')
    assert.equal(disable.disabled, true)
    // Rewriting `name` in place does not work: the kernel treats it as a guard, and a
    // mismatched entry is skipped rather than applied.
    assert.equal(disable.name, '@deepseek-ai/dsh-host-directory-picker-auto')

    const insert = entries.find((entry) => entry.insert !== undefined)
    assert.ok(insert?.insert, 'a replacement row must be inserted')
    assert.equal(insert.insert[0]?.name, '@deepseek-ai/dsh-host-directory-picker-browse')
  })

  it('pins both faces of the picker, because one entry is not an interaction', () => {
    const entries = buildShellPatch({ useBrowseDirectoryPicker: true })
    const insert = entries.find((entry) => entry.insert !== undefined)
    assert.ok(insert?.insert, 'a replacement row must be inserted')

    // The backend serves `ctx.directoryPicker`; the client surface occupies
    // ui-workspace's `directoryFlow` slots. With only the backend inserted, the slots had
    // no occupant, so the sidebar "添加工作区" button and the new-session directory flow
    // never rendered. Both names must be present, as distinct rows.
    const names = insert.insert.map((entry) => entry.name)
    assert.deepEqual(names, [
      '@deepseek-ai/dsh-host-directory-picker-browse',
      '@deepseek-ai/dsh-client-ui-directory-picker-browse',
    ])
    const ids = insert.insert.map((entry) => entry.id)
    assert.equal(new Set(ids).size, ids.length, 'each inserted row needs its own id')
  })

  it('guards the disable with the implementation it was written against', () => {
    const [disable] = buildShellPatch({ useBrowseDirectoryPicker: true })
    // If upstream replaces the implementation, this entry should stop matching rather
    // than reshape a row nobody reasoned about.
    assert.ok(disable?.name?.startsWith('@deepseek-ai/'))
  })

  describe('desktop platform', () => {
    it('reports the operating system to the account plugin', () => {
      // The kernel derives this only for its own `desktop` profile. This shell runs
      // `web`, so without this entry every account and Platform request carries
      // `x-client-platform: web` and no desktop-only behaviour applies.
      const row = buildShellPatch({ desktopPlatform: 'linux' })
        .find((entry) => entry.id === 'deepseek-account')
      assert.ok(row, 'a deepseek-account row must be present')
      assert.equal(row.name, '@deepseek-ai/dsh-deepseek-account')
      assert.deepEqual(row.config, { desktopPlatform: 'linux' })
    })

    it('accepts every platform the plugin knows', () => {
      for (const platform of DESKTOP_PLATFORMS) {
        const row = buildShellPatch({ desktopPlatform: platform })
          .find((entry) => entry.id === 'deepseek-account')
        assert.deepEqual(row?.config, { desktopPlatform: platform })
      }
    })

    it('leaves the row alone when no platform is given', () => {
      // An unsupported operating system must still start: it falls back to the web
      // identity it had before, rather than failing the whole patch row.
      assert.equal(
        buildShellPatch({}).some((entry) => entry.id === 'deepseek-account'),
        false,
      )
    })

    it('refuses a platform the plugin would reject', () => {
      // A bad value here would make the kernel reject the row and take the account
      // surface down, so it is refused where the reason is visible.
      // @ts-expect-error - deliberately violating the type to prove the runtime guard holds
      assert.throws(() => buildShellPatch({ desktopPlatform: 'freebsd' }), RangeError)
      // @ts-expect-error - an empty string is the other shape a bad caller produces
      assert.throws(() => buildShellPatch({ desktopPlatform: '' }), RangeError)
    })

    it('serialises to a patch the kernel can read back', () => {
      const yaml = serialisePatch(buildShellPatch({ desktopPlatform: 'linux' }))
      assert.ok(yaml.includes("id: 'deepseek-account'"))
      assert.ok(yaml.includes("'desktopPlatform': 'linux'"))
    })
  })
})

describe('serialisePatch', () => {
  it('emits an empty list the kernel can parse', () => {
    assert.equal(serialisePatch([]), '[]\n')
  })

  it('emits one block per entry', () => {
    const yaml = serialisePatch([{ id: 'timer', disabled: true }])
    assert.equal(yaml, "- id: 'timer'\n  disabled: true\n")
  })

  it('emits nested inserts under their parent', () => {
    const yaml = serialisePatch([{ insert: [{ id: 'a', name: 'pkg-a' }] }])
    assert.equal(yaml, "- insert:\n    - id: 'a'\n      name: 'pkg-a'\n")
  })

  it('emits config scalars by type', () => {
    const yaml = serialisePatch([
      { id: 'x', config: { host: '127.0.0.1', port: 3080, quiet: true } },
    ])
    assert.ok(yaml.includes("'host': '127.0.0.1'"))
    assert.ok(yaml.includes("'port': 3080"))
    assert.ok(yaml.includes("'quiet': true"))
  })

  it('quotes values so they cannot be read as YAML syntax', () => {
    const yaml = serialisePatch([{ id: "it's", name: 'a: b' }])
    assert.ok(yaml.includes("id: 'it''s'"), 'a quote is doubled, not escaped')
    assert.ok(yaml.includes("name: 'a: b'"), 'a colon stays inside the scalar')
  })

  it('refuses values it has no defined encoding for', () => {
    // The kernel's config dialect evaluates `!!js` tags, so this serialiser stays a
    // closed set of shapes rather than passing arbitrary structures through.
    assert.throws(
      () => serialisePatch([{ id: 'x', config: { nested: { a: 1 } } }]),
      TypeError,
    )
    assert.throws(() => serialisePatch([{ id: 'x', config: { list: [1, 2] } }]), TypeError)
  })
})
