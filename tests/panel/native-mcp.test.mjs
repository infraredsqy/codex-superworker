/**
 * Real stdio protocol round trip for the plugin server with the panel face mounted
 * (tests/panel/native*.test.mjs, P10-B fast tier): the actual `mcp/superworker-mcp.mjs`
 * subprocess speaks the line-delimited JSON-RPC the desktop speaks — initialize capabilities,
 * tool discovery with the app-only `_meta`, the resource list/read with the verified MIME,
 * empty-argument calls, junk-argument and unknown-tool refusals, malformed-line survival, and
 * the ordinary `superworker` command answering promptly in the same connection (the refresh-gap
 * requirement).
 *
 * The server runs from a staged runtime copy in the system temp directory where the installer's
 * desktop binding file is absent by construction, so the panel tools' field open path fails
 * deterministically as a clean offline refusal — no real desktop, no real pipeline, no model
 * request is touched, and the staged copy inherits no binding by accident (it is deleted after
 * staging even if the checkout ever carried one).
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpClient } from '../helpers/mcp-client.mjs'
import { REPO_ROOT } from '../helpers/upstream.mjs'

/** One staged runtime copy per test file: the pack's own runtime trees, nothing else. */
function stageRuntime() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-native-mcp-')))
  for (const dir of ['mcp', 'launcher', 'vendor/superworker-core', 'vendor/superworker-ui']) {
    cpSync(join(REPO_ROOT, dir), join(base, dir), { recursive: true })
  }
  for (const file of ['plugin.json', 'sync-manifest.json']) {
    cpSync(join(REPO_ROOT, file), join(base, file))
  }
  rmSync(join(base, 'mcp', 'desktop-binding.json'), { force: true })
  return base
}

const STAGE = stageRuntime()
after(() => rmSync(STAGE, { recursive: true, force: true, maxRetries: 3 }))

let sharedClient = null

/** One server process for the whole file: the server is stateless between requests. */
async function clientOf() {
  if (sharedClient === null) {
    sharedClient = new McpClient({ serverPath: join(STAGE, 'mcp', 'superworker-mcp.mjs') })
    const init = await sharedClient.request('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'sw-native-panel-test', version: '0.0.0' },
    })
    assert.equal(init.result.serverInfo.name, 'codex-superworker')
    sharedClient.notify('initialized', {})
  }
  return sharedClient
}

after(() => sharedClient?.close())

const MIME = 'text/html;profile=mcp-app'

test('tools/list over real stdio carries the base tool and the app-only panel face, byte shapes intact', async () => {
  const client = await clientOf()
  const tools = (await client.request('tools/list', {})).result.tools
  assert.deepEqual(tools.map((tool) => tool.name), ['superworker', 'panel', 'panel_projects', 'panel_snapshot'])
  const base = tools[0]
  assert.equal(base._meta, undefined, 'the model-facing tool carries no app _meta')
  assert.equal(typeof base.description, 'string')
  assert.ok(base.description.length > 0)
  assert.ok(base.inputSchema.properties.word, 'the base schema keeps word/args/help/cwd')
  const entry = tools.find((tool) => tool.name === 'panel')
  assert.equal(entry._meta.ui.resourceUri, 'ui://codex-superworker/panel')
  assert.deepEqual(entry._meta.ui.visibility, ['app'])
  assert.deepEqual(entry._meta['openai/ui'].entrypoints, [{ type: 'global' }, { type: 'thread' }])
  for (const name of ['panel_projects', 'panel_snapshot']) {
    const tool = tools.find((item) => item.name === name)
    assert.deepEqual(tool._meta.ui.visibility, ['app'])
    assert.equal(tool._meta.ui.resourceUri, undefined)
  }
})

test('the panel resource lists once and reads over stdio as the full offline page with the verified MIME', async () => {
  const client = await clientOf()
  const list = (await client.request('resources/list', {})).result.resources
  assert.deepEqual(list.map((resource) => resource.uri), ['ui://codex-superworker/panel'])
  assert.equal(list[0].mimeType, MIME)
  const templates = (await client.request('resources/templates/list', {})).result.resourceTemplates
  assert.deepEqual(templates, [])
  const read = (await client.request('resources/read', { uri: list[0].uri })).result
  const doc = read.contents[0]
  assert.equal(doc.mimeType, MIME)
  assert.equal(doc.uri, list[0].uri)
  assert.ok(doc.text.startsWith('<!doctype html'), 'one complete html document, not a fragment')
  assert.ok(doc.text.includes('id="superworker-root"'))
  assert.ok(doc.text.includes('SuperworkerPanelView'))
  assert.ok(Buffer.byteLength(doc.text) > 1000000, 'the standalone bundle rides inside the page')
  assert.ok(!doc.text.includes(STAGE), 'no local path is embedded in the served artifact')
  const again = (await client.request('resources/read', { uri: list[0].uri })).result
  assert.equal(again.contents[0].text, doc.text, 'the same bytes every read')
  const missing = await client.request('resources/read', { uri: 'ui://codex-superworker/nope' })
  assert.equal(missing.error.code, -32602)
})

test('the panel entry accepts {} and the app-only tools refuse cleanly without any desktop', async () => {
  const client = await clientOf()
  const ready = (await client.request('tools/call', { name: 'panel', arguments: {} })).result
  assert.ok(!ready.isError, ready.content[0]?.text)
  assert.match(ready.content[0].text, /SuperWorker panel/)

  const offline = (await client.request('tools/call', { name: 'panel_projects', arguments: {} })).result
  assert.equal(offline.isError, true, 'no binding file in the staged copy: the field open refuses')
  assert.match(offline.content[0].text, /binding|install/, 'the refusal names the missing installation, not a crash')
  const withMeta = (await client.request('tools/call', {
    name: 'panel_projects', arguments: {}, _meta: { threadId: 'chat-9' },
  })).result
  assert.equal(withMeta.isError, true)
  assert.match(withMeta.content[0].text, /binding|install/, 'request metadata cannot conjure a desktop into existence')

  const blankPick = (await client.request('tools/call', { name: 'panel_snapshot', arguments: {} })).result
  assert.equal(blankPick.isError, true)
  assert.match(blankPick.content[0].text, /workspaceId/, 'argument validation answers before any connection attempt')
  const junk = (await client.request('tools/call', { name: 'panel', arguments: { nope: true } })).result
  assert.equal(junk.isError, true)
  assert.match(junk.content[0].text, /unknown panel argument/)
  const unknown = (await client.request('tools/call', { name: 'not_a_tool', arguments: {} })).result
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /Unknown tool/)
})

test('a malformed line and an offline panel failure leave the same connection serving the ordinary command promptly', async () => {
  const client = await clientOf()
  sharedClient.child.stdin.write('this is not json\n')
  const ping = await client.request('ping', {})
  assert.deepEqual(ping.result, {}, 'the server survives a malformed line on the same connection')

  await client.request('tools/call', { name: 'panel_projects', arguments: {} })
  const started = Date.now()
  const version = (await client.request('tools/call', { name: 'superworker', arguments: { word: 'version' } })).result
  const elapsedMs = Date.now() - started
  assert.ok(!version.isError, version.content[0]?.text)
  assert.match(version.content[0].text, /\d+\.\d+\.\d+/, 'the engine answers its version through the base tool')
  assert.ok(elapsedMs < 5000, `the ordinary command answered within the refresh gap (${elapsedMs}ms)`)

  const onceMore = (await client.request('tools/call', { name: 'panel', arguments: {} })).result
  assert.ok(!onceMore.isError, 'the entry still answers after the failures on the same connection')
})
