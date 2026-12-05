import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import { DOCUMENT_PREVIEW_CSS, DOCUMENT_PREVIEW_SELECTOR } from './document-preview-css.js'

describe('DOCUMENT_PREVIEW_CSS', () => {
  it('scopes the optimization to the document preview', () => {
    assert.ok(DOCUMENT_PREVIEW_CSS.includes(DOCUMENT_PREVIEW_SELECTOR))
    assert.ok(!DOCUMENT_PREVIEW_CSS.includes('.markdown'), 'class names are hashed')
  })

  it('covers the block tags the Markdown renderer emits', () => {
    for (const tag of ['p', 'pre', 'ul', 'ol', 'table', 'blockquote', 'h1', 'h6']) {
      assert.ok(DOCUMENT_PREVIEW_CSS.includes(tag), `missing ${tag}`)
    }
    assert.ok(DOCUMENT_PREVIEW_CSS.includes('.katex-display'))
  })

  it('skips off-screen work without pinning a guessed height', () => {
    assert.ok(DOCUMENT_PREVIEW_CSS.includes('content-visibility: auto'))
    assert.ok(DOCUMENT_PREVIEW_CSS.includes('contain-intrinsic-size: auto 1.6em'))
  })
})
