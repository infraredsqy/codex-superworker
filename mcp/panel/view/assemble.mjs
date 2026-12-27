import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { THEME_STYLESHEET } from '../../../vendor/superworker-ui/ui-theme.mjs'

/**
 * Resource assembly for the read-only panel entry (`mcp/panel/view/`): one self-contained,
 * fully offline HTML document — the AG theme bridge, the synced DSH standalone bundle and this
 * node's page controller inlined verbatim into `panel.html`. The downstream integration node
 * imports `renderPanelDocument()` and serves the string as the `panel` entry's resource; nothing
 * here fetches, listens or writes, and no local absolute path is embedded in the artifact.
 *
 * The vendor JS/CSS and the theme stylesheet are synced managed artifacts (see
 * sync-manifest.json); they are read, not modified. The page script `page.js` is this node's own
 * controller. Assembly is deterministic: the same tree renders byte-identical output.
 */

const VIEW_DIR = dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = resolve(VIEW_DIR, '..', '..', '..')
export const PANEL_TEMPLATE_PATH = join(VIEW_DIR, 'panel.html')
export const PAGE_SCRIPT_PATH = join(VIEW_DIR, 'page.js')
export const UI_JS_PATH = join(PLUGIN_ROOT, 'vendor', 'superworker-ui', 'superworker-ui.js')
export const UI_CSS_PATH = join(PLUGIN_ROOT, 'vendor', 'superworker-ui', 'superworker-ui.css')

/** A `</script…` inside a script block would end the block early; the escape is the browser's own. */
function escapeScript(raw) {
  return raw.replace(/<\/script/gi, '<\\/script')
}

function assertNoStyleClose(raw, name) {
  if (/<\/style/i.test(raw)) throw new Error(`${name} must not contain a closing style tag`)
  return raw
}

function pluginVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf8'))
    if (typeof manifest?.version === 'string' && manifest.version.length > 0) return manifest.version
  } catch { /* fall through to the packaged default */ }
  return '0.0.0'
}

function put(template, placeholder, value) {
  const parts = template.split(placeholder)
  if (parts.length !== 2) throw new Error(`panel template must carry exactly one ${placeholder} placeholder`)
  return parts[0] + value + parts[1]
}

/**
 * Pure assembly over provided pieces — the seam the tests exercise with synthetic assets.
 * `theme` and `css` go into the one style block, `appInfo`, `js` and `page` each into their own
 * script block, in that order, so the document stays one offline resource.
 */
export function assembleDocument({ template, theme, css, js, page, appInfo }) {
  if (/<\/style/i.test(theme)) throw new Error('theme stylesheet must not contain a closing style tag')
  assertNoStyleClose(css, 'panel css')
  let doc = template
  doc = put(doc, '/* THEME */', theme)
  doc = put(doc, '/* UI_CSS */', css)
  doc = put(doc, '/* APP_INFO */', `globalThis.SuperworkerPanelViewAppInfo = ${JSON.stringify(appInfo)};`)
  doc = put(doc, '/* UI_JS */', escapeScript(js))
  doc = put(doc, '/* PAGE_JS */', escapeScript(page))
  return doc
}

/** Read the real tree and render the entry resource the downstream node serves. */
export function renderPanelDocument() {
  return assembleDocument({
    template: readFileSync(PANEL_TEMPLATE_PATH, 'utf8'),
    theme: THEME_STYLESHEET,
    css: readFileSync(UI_CSS_PATH, 'utf8'),
    js: readFileSync(UI_JS_PATH, 'utf8'),
    page: readFileSync(PAGE_SCRIPT_PATH, 'utf8'),
    appInfo: { name: 'SuperWorker Panel', version: pluginVersion() },
  })
}
