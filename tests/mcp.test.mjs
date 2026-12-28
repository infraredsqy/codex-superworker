import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeModel, fakeProject, fakeSkill } from './desktop/helpers/fake-app-server.mjs'
import { createSampleWorkspace } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

async function makeWorkspace(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-mcp-parity-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'repo')
  const homeDir = join(base, 'home')
  const codexHome = join(homeDir, '.codex')
  mkdirSync(join(root, '.git'), { recursive: true })
  const skillPath = join(base, 'SKILL.md')
  writeFileSync(skillPath, '---\nname: sw-conduct\n---\n\nfixture\n')
  const app = createFakeAppServer({
    codexHome,
    projects: [fakeProject({ id: 'p1', name: 'Repo', roots: [root] })],
    models: [fakeModel({ id: 'gpt-6-luna', efforts: ['low', 'high'] })],
    skillsByCwd: {
      [root]: [fakeSkill({ name: 'codex-superworker:sw-conduct', pluginId: 'codex-superworker@superworker-local', path: skillPath })],
    },
  })
  const handler = createMcpHandler({
    homeDir,
    language: 'en',
    desktop: {
      connect: () => connectDesktopSession({
        transport: app.createTransport({ kind: 'proxy', shared: true }),
        clientName: 'mcp-parity-test',
        expectedCodexHome: codexHome,
      }),
    },
  })
  const call = async (args) => {
    const res = await handler({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'superworker', arguments: args },
    })
    return res.result
  }
  const callTool = async (name, args, meta) => {
    const res = await handler({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args, ...(meta === undefined ? {} : { _meta: meta }) },
    })
    return res.result
  }
  const request = async (method, params = {}) => {
    const res = await handler({ jsonrpc: '2.0', id: 1, method, params })
    return res
  }
  return { root, homeDir, app, handler, call, callTool, request }
}

test('EXP3: joined and split command names resolve node plugin settings and instructions identically', async (t) => {
  const { root: cwd, call } = await makeWorkspace(t)
  const run = async (word, args) => {
    const result = await call({ cwd, word, args })
    assert.ok(!result.isError, result.content[0].text)
    return result.content[0].text
  }
  await run('init', ['--no-own-repo'])
  const node = /[0-9a-f-]{36}/.exec(await run('dag', ['add', 'EXP3 node']))[0]
  const query = ['--node', node, 'code', 'test_tier', 'doc_sync']
  const description = await run('config', ['describe', ...query])
  for (const key of query.slice(2)) assert.ok(description.includes(key), description)
  assert.equal(await run('config describe', query), description)
  assert.equal(await run('instruction list', []), await run('instruction', ['list']))
})

test('MCP forwards full Core command surface with no allowlist, no authorize, and no implicit relay on settle', async (t) => {
  const fx = await makeWorkspace(t)
  // init
  let res = await fx.call({ cwd: fx.root, word: 'init', args: ['--no-own-repo'] })
  assert.ok(!res.isError, res.content[0].text)

  // dag add (two chained nodes, first with checkpoint)
  res = await fx.call({ cwd: fx.root, word: 'dag', args: ['add', 'First task', '--mode', 'checkpoint'] })
  assert.ok(!res.isError, res.content[0].text)
  const n1 = /([0-9a-f-]{36})/.exec(res.content[0].text)[1]

  res = await fx.call({ cwd: fx.root, word: 'dag', args: ['add', 'Second task', '--mode', 'auto'] })
  assert.ok(!res.isError, res.content[0].text)
  const n2 = /([0-9a-f-]{36})/.exec(res.content[0].text)[1]

  res = await fx.call({ cwd: fx.root, word: 'dag', args: ['depend', n2, '--on', n1] })
  assert.ok(!res.isError, res.content[0].text)

  // dag update & approve (previously blocked by allowlist!)
  res = await fx.call({ cwd: fx.root, word: 'dag', args: ['update', n1, '--title', 'First task updated'] })
  assert.ok(!res.isError, res.content[0].text)

  // cycle start, config set/unset, instruction add, issue list
  res = await fx.call({ cwd: fx.root, word: 'cycle', args: ['start', 'c1', '--nodes', `${n1},${n2}`] })
  assert.ok(!res.isError, res.content[0].text)

  res = await fx.call({ cwd: fx.root, word: 'config', args: ['set', 'parallel', '2', '--cycle', 'c1'] })
  assert.ok(!res.isError, res.content[0].text)
  res = await fx.call({ cwd: fx.root, word: 'config', args: ['unset', 'parallel', '--cycle', 'c1'] })
  assert.ok(!res.isError, res.content[0].text)

  res = await fx.call({ cwd: fx.root, word: 'instruction', args: ['add', '--text', 'Keep things simple'] })
  assert.ok(!res.isError, res.content[0].text)

  res = await fx.call({ cwd: fx.root, word: 'issue', args: ['list'] })
  assert.ok(!res.isError, res.content[0].text)

  // Dispatch first node with default model/effort (no authorize needed!)
  res = await fx.call({ cwd: fx.root, word: 'advance', args: ['--cycle', 'c1', '--json'] })
  assert.ok(!res.isError, res.content[0].text)
  assert.equal(fx.app.server.threads.size, 1)

  // Session note recorded in Core meta/sessions/<node>.json
  assert.equal(existsSync(join(fx.root, '.superworker', 'meta', 'sessions', `${n1}.json`)), true)
  assert.equal(existsSync(join(fx.root, '.superworker', 'meta', 'desktop-delivery')), false)

  // Worker handoff & settle (no delivery token needed!); settle does NOT implicitly dispatch n2!
  res = await fx.call({ cwd: fx.root, word: 'handoff', args: ['c1', n1, 'completed', '-s', 'done'] })
  assert.ok(!res.isError, res.content[0].text)
  res = await fx.call({ cwd: fx.root, word: 'settle', args: [n1, '--json'] })
  assert.ok(!res.isError, res.content[0].text)
  assert.equal(fx.app.server.threads.size, 1, 'settle must not implicitly relay n2')

  // cycle retry --drop works cleanly via MCP
  res = await fx.call({ cwd: fx.root, word: 'cycle', args: ['retry', 'c1', n1, '--drop'] })
  assert.ok(!res.isError, res.content[0].text)
})

test('MCP rejects removed authorize, delivery, and docs fields cleanly', async (t) => {
  const fx = await makeWorkspace(t)
  const r1 = await fx.call({ cwd: fx.root, word: 'plan', authorize: { cycle: 'c1' } })
  assert.equal(r1.isError, true)
  assert.match(r1.content[0].text, /unknown superworker argument/)
  const r2 = await fx.call({ cwd: fx.root, word: 'settle', delivery: { token: 'abc' } })
  assert.equal(r2.isError, true)
  assert.match(r2.content[0].text, /unknown superworker argument/)
  const r3 = await fx.call({ cwd: fx.root, word: 'node', args: ['docs'], docs: { a: { spec: 'x' } } })
  assert.equal(r3.isError, true)
  assert.match(r3.content[0].text, /unknown superworker argument/)
})

test('tools/list exposes the symmetric superworker schema to the model and panel tools only to the app', async (t) => {
  const fx = await makeWorkspace(t)
  const listed = await fx.handler({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const tools = listed.result.tools
  assert.deepEqual(tools.map((tool) => tool.name), ['superworker', 'panel', 'panel_projects', 'panel_snapshot', 'panel_query', 'panel_action', 'panel_prefs'])
  const base = tools[0]
  assert.equal(base._meta, undefined, 'the base tool carries no app-facing _meta')
  assert.equal(base.inputSchema.properties.authorize, undefined)
  assert.equal(base.inputSchema.properties.delivery, undefined)
  assert.ok(base.inputSchema.properties.word)
  assert.ok(base.inputSchema.properties.cwd)
  assert.equal(base.inputSchema.properties.docs, undefined)

  const entry = tools.find((tool) => tool.name === 'panel')
  assert.equal(entry._meta.ui.resourceUri, 'ui://codex-superworker/panel')
  assert.deepEqual(entry._meta.ui.visibility, ['app'])
  assert.deepEqual(entry._meta['openai/ui'].entrypoints, [{ type: 'global' }, { type: 'thread' }])
  for (const name of ['panel_projects', 'panel_snapshot', 'panel_query', 'panel_action', 'panel_prefs']) {
    const tool = tools.find((item) => item.name === name)
    assert.deepEqual(tool._meta.ui.visibility, ['app'], `${name} is app-visible only`)
    assert.equal(tool._meta.ui.resourceUri, undefined, `${name} carries no resource link`)
    assert.equal(tool.annotations.readOnlyHint, !['panel_action', 'panel_prefs'].includes(name))
  }
  const snapshot = tools.find((tool) => tool.name === 'panel_snapshot')
  assert.deepEqual(snapshot.inputSchema.required, ['workspaceId'])
  assert.equal(snapshot.inputSchema.additionalProperties, false)
})

test('the panel resource lists once, reads as the full offline page with the verified MIME, and refuses other uris', async (t) => {
  const fx = await makeWorkspace(t)
  const init = await fx.request('initialize', { protocolVersion: '2025-03-26' })
  assert.ok(init.result.capabilities.resources, 'the server advertises the resources capability')
  const list = await fx.request('resources/list')
  assert.equal(list.result.resources.length, 1)
  const resource = list.result.resources[0]
  assert.equal(resource.uri, 'ui://codex-superworker/panel')
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app')
  const templates = await fx.request('resources/templates/list')
  assert.deepEqual(templates.result.resourceTemplates, [])

  const read = await fx.request('resources/read', { uri: resource.uri })
  const doc = read.result.contents[0]
  assert.equal(doc.uri, resource.uri)
  assert.equal(doc.mimeType, 'text/html;profile=mcp-app')
  assert.ok(doc.text.startsWith('<!doctype html'), 'the page is one complete html document')
  assert.ok(doc.text.includes('id="superworker-root"'), 'the mount container is in the page')
  assert.ok(doc.text.includes('SuperworkerPanelView'), 'the page controller is inlined')
  assert.ok(!doc.text.includes(fx.root), 'no local checkout path is embedded in the artifact')
  const again = await fx.request('resources/read', { uri: resource.uri })
  assert.equal(again.result.contents[0].text, doc.text, 'assembly is deterministic across reads')
  const missing = await fx.request('resources/read', { uri: 'ui://codex-superworker/other' })
  assert.equal(missing.error.code, -32602)
})

test('the panel entry accepts {} anywhere, and junk panel arguments refuse cleanly', async (t) => {
  const fx = await makeWorkspace(t)
  const ready = await fx.callTool('panel', {})
  assert.ok(!ready.isError, ready.content[0]?.text)
  assert.match(ready.content[0].text, /SuperWorker panel/)
  const junk = await fx.callTool('panel', { extra: 1 })
  assert.equal(junk.isError, true)
  assert.match(junk.content[0].text, /unknown panel argument/)
  const junkProjects = await fx.callTool('panel_projects', { a: 1 })
  assert.equal(junkProjects.isError, true)
  assert.match(junkProjects.content[0].text, /unknown panel argument/)
  const blankPick = await fx.callTool('panel_snapshot', {})
  assert.equal(blankPick.isError, true)
  assert.match(blankPick.content[0].text, /workspaceId/)
  const nonObject = await fx.callTool('panel_snapshot', 'nope')
  assert.equal(nonObject.isError, true)
  assert.match(nonObject.content[0].text, /JSON object/)
  const unknown = await fx.callTool('definitely_not_a_tool', {})
  assert.equal(unknown.isError, true)
  assert.match(unknown.content[0].text, /Unknown tool/)
})

test('panel_projects preselects only a unique real source chat; a global host thread and absent metadata stay unselected', async (t) => {
  const fx = await makeWorkspace(t)
  const seeded = { id: 'chat-1', projectId: 'p1', cwd: fx.root, name: null, status: { type: 'idle' }, originator: 'external-lab' }
  fx.app.server.threads.set('chat-1', seeded)
  const picked = await fx.callTool('panel_projects', {}, { threadId: 'chat-1' })
  assert.ok(!picked.isError, picked.content[0]?.text)
  const structured = picked.structuredContent
  assert.deepEqual(Object.keys(structured), ['items', 'selectedRoot', 'prefs'])
  assert.equal(structured.selectedRoot, fx.root)
  assert.equal(structured.items.length, 1)
  assert.deepEqual(Object.keys(structured.items[0]), ['workspaceId', 'title', 'path', 'sessionIds'], 'items are upstream WorkspaceChoice rows')
  assert.deepEqual(structured.items[0].sessionIds, ['chat-1'], 'the one real thread id rides its one matching item')

  const global = { ...seeded, id: 'ephemeral-1', threadSource: 'mcp_extension_host' }
  fx.app.server.threads.set('ephemeral-1', global)
  const unselected = await fx.callTool('panel_projects', {}, { threadId: 'ephemeral-1' })
  assert.ok(!unselected.isError)
  assert.equal(unselected.structuredContent.selectedRoot, null, 'a global host thread never preselects')
  assert.deepEqual(unselected.structuredContent.items[0].sessionIds, [])

  const bare = await fx.callTool('panel_projects', {})
  assert.ok(!bare.isError)
  assert.equal(bare.structuredContent.selectedRoot, null, 'no metadata means no preselection')
})

test('panel_snapshot reads the real ledger frame of a picked workspace and refuses picks outside the list', async (t) => {
  const fx = await makeWorkspace(t)
  const seeded = { id: 'chat-1', projectId: 'p1', cwd: fx.root, name: null, status: { type: 'idle' }, originator: 'external-lab' }
  fx.app.server.threads.set('chat-1', seeded)
  const init = await fx.call({ cwd: fx.root, word: 'init', args: ['--no-own-repo'] })
  assert.ok(!init.isError, init.content[0].text)
  const added = await fx.call({ cwd: fx.root, word: 'dag', args: ['add', 'Panel frame node'] })
  assert.ok(!added.isError, added.content[0].text)
  const nodeId = /([0-9a-f-]{36})/.exec(added.content[0].text)[1]

  const frame = await fx.callTool('panel_snapshot', { workspaceId: fx.root }, { threadId: 'chat-1' })
  assert.ok(!frame.isError, frame.content[0]?.text)
  const structured = frame.structuredContent
  assert.deepEqual(structured.activity, [], 'an unstarted node has no worker activity')
  assert.deepEqual(structured.items.map(item => item.path), [fx.root])
  assert.deepEqual(structured.items[0].sessionIds, [], 'refresh leaves source selection to the mounted panel')
  assert.equal(structured.workspaceId, fx.root)
  assert.deepEqual(Object.keys(structured.frame), ['workspaceRoot', 'at', 'reading', 'sessions'], 'the frame is the upstream SuperworkerFrame shape')
  assert.equal(structured.frame.workspaceRoot, fx.root)
  assert.equal(structured.frame.reading.state, 'records', 'the initialized ledger reads as records')
  assert.equal(structured.frame.reading.sources.nodes, 'read')
  assert.equal(structured.frame.reading.nodes[nodeId].title, 'Panel frame node', 'the real node the base tool wrote is on the frame')
  assert.equal(structured.frame.sessions.alive, null, 'this host answers unknown liveness, never "all gone"')

  const outside = await fx.callTool('panel_snapshot', { workspaceId: fx.homeDir })
  assert.equal(outside.isError, true)
  assert.match(outside.content[0].text, /not in the selector's list/)
  assert.deepEqual(outside.structuredContent, { items: structured.items }, 'a removed pick returns current choices without a frame')
})

test('panel actions resolve only listed projects, preserve Core refusals and never run through a read tool', async t => {
  const { root, homeDir, call, callTool, app } = await makeWorkspace(t)
  const init = await call({ cwd: root, word: 'init', args: ['--no-own-repo'] })
  assert.ok(!init.isError, init.content[0].text)
  const add = { workspaceId: root, action: 'addSpark', args: ['--a dash-led idea', 'test note'] }
  for (const [name, params] of [
    ['panel_query', add], ['panel_action', { ...add, workspaceId: homeDir }],
    ['panel_action', { ...add, action: 'run' }], ['panel_action', { ...add, args: [123, ''] }],
  ]) {
    assert.equal((await callTool(name, params)).isError, true)
  }
  const answer = await callTool('panel_action', add)
  assert.equal(answer.structuredContent.value.ok, true)
  const frame = (await callTool('panel_snapshot', { workspaceId: root })).structuredContent.frame
  assert.equal(JSON.stringify(frame.reading.sparks).split(add.args[0]).length, 2)
  const bad = await callTool('panel_action', { workspaceId: root, action: 'setConfig', args: ['parallel', 'bogus'] })
  assert.equal(bad.structuredContent.value.ok, false)
  assert.ok(bad.structuredContent.value.detail)
  assert.equal(app.server.threads.size, 0)
})

test('machine defaults, project overrides and Codex preferences have distinct scopes', async t => {
  const { root, call, callTool } = await makeWorkspace(t)
  const port = async (workspaceId, action, ...args) => {
    const answer = await callTool(action.startsWith('read') ? 'panel_query' : 'panel_action', { workspaceId, action, args })
    assert.ok(!answer.isError, answer.content[0]?.text)
    const value = answer.structuredContent.value
    assert.notEqual(value.ok, false, value.detail ?? value.refusal?.detail)
    return value
  }
  await port('', 'setGlobalConfig', 'parallel', '2')
  await call({ cwd: root, word: 'init', args: ['--no-own-repo'] })
  await port(root, 'setConfig', 'parallel', '3')
  const project = await port(root, 'readConfig')
  assert.equal(project.entries.parallel.value, '3')
  assert.equal(project.routes[0].model, 'gpt-6-luna')
  assert.deepEqual(project.routes[0].efforts, ['low', 'high'])
  assert.equal((await port('', 'readGlobalConfig')).entries.parallel.value, '2')
  await port(root, 'unsetConfig', 'parallel', '')
  assert.equal((await port(root, 'readConfig')).entries.parallel.layer, 'global')
  await port('', 'setRosterEntry', 'codex', 'gpt-6-luna', 'panel')
  assert.equal((await port('', 'readRoster')).entries[0].model, 'gpt-6-luna')
  await callTool('panel_prefs', { patch: { disabledPlugins: ['spark'], guideVersions: { core: 1 } } })
  const stored = (await callTool('panel_projects', {})).structuredContent.prefs
  assert.deepEqual(stored, { disabledPlugins: ['spark'], guideVersions: { core: 1 } })
  assert.equal((await call({ word: 'spark', cwd: root, args: ['add', '--', 'x'] })).isError, true)
  await callTool('panel_prefs', { patch: { disabledPlugins: [] } })
  assert.equal((await port(root, 'addSpark', 'x', '')).ok, true)
})

test('a broken or dropped shared service refuses panel reads offline while the base tool keeps answering, then recovers', async (t) => {
  const fx = await makeWorkspace(t)
  const init = await fx.call({ cwd: fx.root, word: 'init', args: ['--no-own-repo'] })
  assert.ok(!init.isError, init.content[0].text)

  fx.app.server.dropMethods.add('project/list')
  const dropped = await fx.callTool('panel_projects', {})
  assert.equal(dropped.isError, true)
  assert.match(dropped.content[0].text, /did not answer project\/list/, 'a dropped connection is the offline refusal, not a hang')
  const frameDown = await fx.callTool('panel_snapshot', { workspaceId: fx.root })
  assert.equal(frameDown.isError, true)
  assert.match(frameDown.content[0].text, /did not answer project\/list/)
  const stillServing = await fx.call({ word: 'version' })
  assert.ok(!stillServing.isError, stillServing.content[0].text)

  fx.app.server.dropMethods.delete('project/list')
  const recovered = await fx.callTool('panel_projects', {})
  assert.ok(!recovered.isError, recovered.content[0]?.text, 'the next request opens a fresh session and answers')
  assert.equal(recovered.structuredContent.selectedRoot, null)
})
