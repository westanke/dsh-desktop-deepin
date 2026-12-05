/**
 * CSS injected into the kernel page to keep large document previews cheap.
 *
 * The document preview renders every block of the loaded page into one
 * scroll container; a 5000-line Markdown file becomes ~20k nodes and a full
 * style/layout pass. `content-visibility: auto` lets Chromium skip style,
 * layout and paint for off-screen blocks while keeping them in the
 * accessibility tree and in in-page find.
 *
 * The selector is scoped to the preview root so chat keeps its real heights:
 * the chat tail-follow logic depends on measuring every rendered message.
 *
 * @module document-preview-css
 */

/** Marks the scrolling document-preview surface (see TextPreview.tsx). */
export const DOCUMENT_PREVIEW_SELECTOR = '[data-document-preview]'

/**
 * `contain-intrinsic-size: auto <length>` makes Chromium remember the last
 * rendered size after a block has been on screen once; before that it uses
 * 1.6em, which keeps the scrollbar stable without reserving a huge blank.
 */
export const DOCUMENT_PREVIEW_CSS = `
${DOCUMENT_PREVIEW_SELECTOR} :is(p, pre, ul, ol, table, blockquote, h1, h2, h3, h4, h5, h6, .katex-display) {
  content-visibility: auto;
  contain-intrinsic-size: auto 1.6em;
}
`
