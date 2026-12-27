// P10-B view resource assembly invariants: the `panel` entry's document is one deterministic,
// fully offline resource — theme bridge, synced DSH bundle and this node's controller inlined
// verbatim into the template — with no fetched subresource and no machine path baked in. The
// pure assembler's escaping and template guards are proven with synthetic assets.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  assembleDocument,
  renderPanelDocument,
  PANEL_TEMPLATE_PATH,
  PAGE_SCRIPT_PATH,
  UI_JS_PATH,
  UI_CSS_PATH,
} from '../../mcp/panel/view/assemble.mjs'

const TEMPLATE = await readFile(PANEL_TEMPLATE_PATH, 'utf8')
const PAGE = await readFile(PAGE_SCRIPT_PATH, 'utf8')

test('the rendered panel document is deterministic and carries every asset verbatim', async () => {
  const first = renderPanelDocument()
  const second = renderPanelDocument()
  assert.equal(first, second, 'the same tree renders byte-identical output')

  const css = await readFile(UI_CSS_PATH, 'utf8')
  const js = await readFile(UI_JS_PATH, 'utf8')
  // The AG theme bridge and the DSH bundle each appear exactly once, unmodified.
  assert.ok(first.includes('--dsw-alias-bg-base'), 'the theme bridge is inlined')
  assert.equal(first.indexOf(css), first.lastIndexOf(css), 'the DSH stylesheet appears once')
  assert.ok(first.includes(js), 'the DSH bundle is inlined verbatim')
  assert.ok(first.includes(PAGE), 'the page controller is inlined verbatim')
  assert.ok(first.includes('"name":"SuperWorker Panel"'), 'the handshake app info is embedded')
  assert.equal(first.split('<style').length - 1, 1, 'one style block')
  assert.ok(first.trimEnd().endsWith('</html>'), 'the document closes as one page')
  assert.ok(first.indexOf('SuperworkerPanelViewAppInfo') < first.indexOf(js), 'app info precedes the bundle')
  assert.ok(first.indexOf(PAGE) > first.indexOf(js), 'the page controller is the last block')
  assert.ok(first.includes('name="viewport"'), 'the viewport meta rides the template')
  assert.ok(first.includes('id="superworker-root"'), 'the mount container is present')
})

test('the document is one offline resource: no fetched subresource and no machine path', () => {
  const doc = renderPanelDocument()
  for (const marker of ['<script src=', '<link ', '<img ', 'url(http', '@import ']) {
    assert.equal(doc.includes(marker), false, `no fetched subresource: ${marker}`)
  }
  // The controller itself adds no network road of its own.
  for (const marker of ['fetch(', 'XMLHttpRequest', 'new WebSocket', 'EventSource', "import("]) {
    assert.equal(PAGE.includes(marker), false, `the page controller must not open a network road: ${marker}`)
  }
  // Packaged from a checkout without leaking it: no drive-letter path survives assembly.
  assert.equal(/[A-Za-z]:\\/.test(doc), false, 'no absolute Windows path is embedded')
})

test('script content is escaped and the style block refuses a closing tag', () => {
  const doc = assembleDocument({
    template: TEMPLATE,
    theme: ':root { --probe-theme: 1 }',
    css: ':root { --probe-css: 2 }',
    js: 'global.PROBE = "</SCRIPT><p>injected";',
    page: 'global.PAGE_PROBE = "</script>";',
    appInfo: { name: 'probe', version: '9.9.9' },
  })
  assert.ok(doc.includes('<\\/script><p>injected'), 'a closing script tag in the bundle is escaped, in either case')
  assert.ok(doc.includes('<\\/script>'), 'a closing script tag in the page controller is escaped')
  assert.equal(doc.includes('</SCRIPT><p>injected'), false, 'the raw closing tag does not survive')
  assert.ok(doc.includes('globalThis.SuperworkerPanelViewAppInfo = {"name":"probe","version":"9.9.9"}'), 'app info is embedded as JSON')

  assert.throws(
    () => assembleDocument({ template: TEMPLATE, theme: 'x</style>y', css: '', js: '', page: '', appInfo: { name: 'p', version: '1' } }),
    /closing style tag/,
    'a theme carrying a closing style tag would break the style block and is refused',
  )
  assert.throws(
    () => assembleDocument({ template: TEMPLATE, theme: '', css: 'a</STYLE>b', js: '', page: '', appInfo: { name: 'p', version: '1' } }),
    /closing style tag/,
    'a stylesheet carrying a closing style tag is refused too',
  )
})

test('the template guards catch a broken template', () => {
  const broken = TEMPLATE.replace('/* UI_JS */', 'already used')
  assert.throws(
    () => assembleDocument({ template: broken, theme: '', css: '', js: 'x', page: '', appInfo: { name: 'p', version: '1' } }),
    /exactly one/,
    'a template without its placeholder is refused',
  )
})
