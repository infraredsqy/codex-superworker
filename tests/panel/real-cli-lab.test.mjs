/**
 * Heavy tier, run standalone (`npm run test:panel:lab`) — deliberately NOT in `npm test`:
 * the real packed artifact (`scripts/pack.mjs`) is registered into an isolated throw-away
 * CODEX_HOME through the real Codex CLI, the real shared App Server discovers the panel face,
 * and the panel calls use ephemeral threads, including the global `:read-only` thread, through
 * the same service wire the desktop uses.
 *
 * Proven here, against the real service (the fast tiers prove the same shapes in-process):
 * the packed install and its discovery (`mcpServerStatus/list`), the packed HTML resource,
 * the `panel` entry accepting `{}`, the 无项目 empty selector, both projects listing with
 * their real chat-cwd preselections and isolation, the EXP3 copy read as the full nine-node
 * frame (edges, the finished cycle, the session side) with the ledger bytes untouched, the
 * isError vocabulary for a bad pick, a blank pick and junk entry arguments, and a dispatch in
 * project B that reaches the loopback mock once and leaves the EXP3 copy and source untouched.
 *
 * The EXP3 workspace (`../sw-cross-exp3-clean` by default, `SW_PANEL_EXP3_DIR`
 * to override) is only ever read and copied: the lab replays a temp copy inside its own
 * workspace, and the source's digest is checked around every step.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import pkg from '../../package.json' with { type: 'json' }
import { isInside } from '../../mcp/desktop/session.mjs'
import { PANEL_MIME, PLUGIN_ID, SERVER_NAME, startPanelLab } from './panel-lab.mjs'

const rig = await startPanelLab()
after(() => rig.close())

const textOf = (answer) => (answer.content ?? []).filter((part) => part?.type === 'text').map((part) => part.text).join('\n')

test('the packed artifact installs into the isolated CODEX_HOME and the real app server discovers the panel face', async () => {
  assert.equal(existsSync(rig.packed), true, 'the pack produced the artifact the lab registered')
  assert.equal(rig.plugin.version, pkg.version, 'the installed build matches the source package version')
  assert.equal(existsSync(rig.plugin.installedPath), true)

  const list = await rig.listStatus({})
  const entry = list.data.find((item) => item.name === SERVER_NAME && item.pluginId === PLUGIN_ID)
  assert.ok(entry, `the packed server is discovered: ${JSON.stringify(list.data.map((item) => [item.name, item.pluginId]))}`)
  const toolNames = Object.keys(entry.tools ?? {})
  const panelTools = ['panel', 'panel_projects', 'panel_snapshot', 'panel_query', 'panel_action', 'panel_prefs']
  for (const name of ['superworker', ...panelTools]) {
    assert.ok(toolNames.includes(name), `the discovered tool list carries ${name} (got ${toolNames.join(', ')})`)
  }
  const meta = entry.tools.panel._meta
  assert.deepEqual(meta.ui.resourceUri, 'ui://codex-superworker/panel')
  assert.deepEqual(meta['openai/ui'].entrypoints.map((item) => item.type), ['global', 'thread'])
  for (const name of panelTools) {
    assert.deepEqual(entry.tools[name]._meta.ui.visibility, ['app'], `${name} stays app-visible only`)
  }
})

test('the packed page resource reads over the real service as one stable self-contained document', async () => {
  const doc = await rig.readResource()
  assert.equal(doc.mimeType, PANEL_MIME)
  assert.ok(doc.text.startsWith('<!doctype html'), 'one complete html document')
  assert.ok(doc.text.includes('id="superworker-root"'))
  assert.ok(doc.text.includes('SuperworkerPanelView'))
  assert.equal(doc.text.includes(rig.packed), false, 'no lab path is embedded in the served artifact')
  assert.equal(doc.text.includes(rig.exp3Source), false, 'no machine path is embedded in the served artifact')
  const again = await rig.readResource()
  assert.equal(again.text, doc.text, 'the same bytes every read')
  const scoped = await rig.readResource({ threadId: rig.threads.a })
  assert.equal(scoped.text, doc.text, 'a thread-scoped read serves the same document')
})

test('the panel entry accepts {} from the global thread', async () => {
  const entry = await rig.callTool(rig.threads.global, 'panel', {})
  assert.notEqual(entry.isError, true, textOf(entry))
  assert.match(textOf(entry), /SuperWorker panel/)
})

test('panel_projects lists both real roots and preselects only the calling chat own workspace', async () => {
  const globalAnswer = await rig.callTool(rig.threads.global, 'panel_projects', {})
  assert.notEqual(globalAnswer.isError, true, textOf(globalAnswer))
  const globalList = globalAnswer.structuredContent
  assert.deepEqual(Object.keys(globalList).sort(), ['items', 'prefs', 'selectedRoot'])
  assert.deepEqual(globalList.prefs, { disabledPlugins: [] })
  assert.equal(globalList.selectedRoot, null, 'the global host thread never preselects a project')
  for (const item of globalList.items) {
    assert.deepEqual(Object.keys(item), ['workspaceId', 'title', 'path', 'sessionIds'], 'items carry exactly the upstream WorkspaceChoice fields')
    assert.equal(item.workspaceId, item.path)
    assert.deepEqual(item.sessionIds, [], 'the global seat invents no identity')
  }
  assert.deepEqual(globalList.items.map((item) => item.title).sort(), ['Panel Bare', 'Panel Exp3'])
  assert.deepEqual(globalList.items.map((item) => item.path).sort(), [rig.workspaces.a, rig.workspaces.b].sort())

  // The workspace chat: the service injects the real threadId; the cwd preselects its own root.
  const aAnswer = await rig.callTool(rig.threads.a, 'panel_projects', {})
  const aList = aAnswer.structuredContent
  assert.equal(aList.selectedRoot, rig.workspaces.a, 'the chat cwd in the EXP3 copy workspace preselects that root')
  const itemA = aList.items.find((item) => item.path === rig.workspaces.a)
  const itemB = aList.items.find((item) => item.path === rig.workspaces.b)
  assert.deepEqual(itemA.sessionIds, [rig.threads.a], 'the one real source thread rides its one item')
  assert.deepEqual(itemB.sessionIds, [], 'every other item stays empty')

  // Isolation: the sibling chat preselects its own root, and never leaks across.
  const bAnswer = await rig.callTool(rig.threads.b, 'panel_projects', {})
  const bList = bAnswer.structuredContent
  assert.equal(bList.selectedRoot, rig.workspaces.b, 'the sibling chat preselects its own workspace')
  assert.deepEqual(bList.items.find((item) => item.path === rig.workspaces.b).sessionIds, [rig.threads.b])
  assert.deepEqual(bList.items.find((item) => item.path === rig.workspaces.a).sessionIds, [], 'the other workspace carries no identity here')

  // The preselection came from the source thread's own cwd, read header-only.
  const readA = await rig.session.call('thread/read', { threadId: rig.threads.a, includeTurns: false })
  assert.equal(readA.thread.cwd, rig.workspaces.a)
  assert.equal(readA.thread.ephemeral, true, 'the lab only ever starts ephemeral threads')
})

test('panel_snapshot reads the EXP3 copy as the full nine-node frame and moves no ledger byte', async () => {
  const answer = await rig.callTool(rig.threads.a, 'panel_snapshot', { workspaceId: rig.workspaces.a })
  assert.notEqual(answer.isError, true, textOf(answer))
  const data = answer.structuredContent
  assert.deepEqual(Object.keys(data), ['workspaceId', 'frame'])
  assert.equal(data.workspaceId, rig.workspaces.a, 'the workspace identity answers as the pick')
  const frame = data.frame
  assert.deepEqual(Object.keys(frame), ['workspaceRoot', 'at', 'reading', 'sessions'], 'the frame is the upstream SuperworkerFrame shape')
  assert.equal(frame.workspaceRoot, rig.workspaces.a)
  assert.equal(typeof frame.at, 'number')

  const reading = frame.reading
  assert.equal(reading.state, 'records')
  assert.deepEqual(Object.keys(reading.nodes).sort(), rig.expectedNodeIds.slice().sort(), 'all nine EXP3 nodes ride the frame')
  let edges = 0
  for (const node of Object.values(reading.nodes)) edges += (node.dependencies ?? []).length
  assert.ok(edges >= 9, `the nine-node graph carries its dependency edges (got ${edges})`)
  const seed = Object.values(reading.nodes).find((node) => typeof node.title === 'string' && node.title.startsWith('s:'))
  assert.deepEqual(seed.dependencies, [], 'the seed stays the graph root')
  const cycle = reading.cycles.find((item) => item.id === 'exp3-mixed')
  assert.ok(cycle, 'the finished exp3-mixed cycle rides the frame')
  for (const step of cycle.path) assert.ok(rig.expectedNodeIds.includes(step.node), 'the cycle walked real nodes only')
  assert.equal(cycle.path.length, 9, 'the cycle walked all nine nodes')
  assert.deepEqual(reading.sources, { nodes: 'read', cycles: 'read', instructions: 'missing', issues: 'missing', sparks: 'missing' },
    'the EXP3 ledger carries the graph records; the pools it never wrote stay honestly missing')

  // 会话关联: the session side ties the real chat records to their nodes.
  const sessions = frame.sessions
  assert.equal(sessions.state, 'read')
  const noteIds = Object.keys(sessions.notes).map((name) => name.replace(/\.json$/, ''))
  assert.ok(noteIds.length >= 8, `the EXP3 ledger's session notes ride the frame (got ${noteIds.length})`)
  for (const id of noteIds) assert.ok(rig.expectedNodeIds.includes(id), 'session notes reference real nodes only')
  assert.deepEqual({ ...sessions.claims }, Object.fromEntries(rig.expectedNodeIds.map((id) => [id, 'exp3-mixed'])), 'each launch cell claims its node for the exp3-mixed line')
  for (const [id, word] of Object.entries(sessions.tickets)) {
    assert.ok(rig.expectedNodeIds.includes(id), 'tickets reference real nodes only')
    assert.equal(typeof word, 'string', `the ticket of ${id} names its word`)
  }
  assert.equal(sessions.alive, null, 'this host answers unknown liveness as null, never as all-gone')

  // The reads so far — listing, preselect reads, snapshots — changed no ledger byte.
  assert.equal(rig.ledgerDigest(), rig.ledgerBefore, 'reading the EXP3 copy changed no byte (读取前后台账一致)')

  // The bare sibling reads as its own empty workspace.
  const bare = await rig.callTool(rig.threads.b, 'panel_snapshot', { workspaceId: rig.workspaces.b })
  assert.notEqual(bare.isError, true, textOf(bare))
  assert.equal(bare.structuredContent.workspaceId, rig.workspaces.b)
  assert.equal(bare.structuredContent.frame.reading.state, 'uninitialized', 'the bare workspace reads uninitialized, not the neighbor ledger')
  assert.equal(rig.ledgerDigest(), rig.ledgerBefore, 'the second snapshot still moved no byte')
})

test('failures surface as MCP isError text and the same service keeps answering', async () => {
  const outside = await rig.callTool(rig.threads.a, 'panel_snapshot', { workspaceId: join(rig.workspaces.b, 'not-listed') })
  assert.equal(outside.isError, true, 'an unlisted absolute path is refused, never read')
  assert.match(textOf(outside), /selector|workspaceId/i)

  const blank = await rig.callTool(rig.threads.a, 'panel_snapshot', {})
  assert.equal(blank.isError, true, 'the blank pick is a bad request, not a guessed directory')
  assert.match(textOf(blank), /workspaceId/)

  const junkEntry = await rig.callTool(rig.threads.global, 'panel', { nope: true })
  assert.equal(junkEntry.isError, true)
  assert.match(textOf(junkEntry), /unknown panel argument/)

  const junkProjects = await rig.callTool(rig.threads.global, 'panel_projects', { nope: 1 })
  assert.equal(junkProjects.isError, true)
  assert.match(textOf(junkProjects), /unknown panel argument/)

  const unknown = await rig.callTool(rig.threads.global, 'not_a_panel_tool', {})
  assert.equal(unknown.isError, true)
  assert.match(textOf(unknown), /Unknown tool/)

  const still = await rig.callTool(rig.threads.global, 'panel_projects', {})
  assert.notEqual(still.isError, true, 'after the failures the same service still answers the selector')
})

test('panel reads made zero model requests and left both EXP3 ledgers untouched', () => {
  assert.equal(rig.lab.mock.requests.length, 0, 'no model request: every answer came from the service and the ledger')
  assert.equal(rig.sourceLedgerDigest(), rig.sourceLedgerBefore, 'the EXP3 reference workspace is byte-identical')
  assert.equal(rig.ledgerDigest(), rig.ledgerBefore, 'the replay copy is byte-identical too')
})

test('panel actions configure and advance project B twice with one local mock request', async () => {
  const workspaceId = rig.workspaces.b
  const { root, codexHome, mock } = rig.lab
  assert.ok(isInside(root, workspaceId) && isInside(root, codexHome))
  const config = readFileSync(join(codexHome, 'config.toml'), 'utf8')
  assert.ok(config.includes('model_provider = "mock"'))
  assert.ok(config.includes(`base_url = "http://127.0.0.1:${await mock.ready()}/v1"`))

  const seed = async (word, ...args) => {
    const answer = await rig.callTool(rig.threads.b, 'superworker', { word, args, cwd: workspaceId })
    assert.notEqual(answer.isError, true, textOf(answer))
  }
  await seed('init', '--no-own-repo', '--preset', 'code')
  await seed('dag', 'add', 'P11 mock desktop dispatch')
  const snapshot = async () => {
    const answer = await rig.callTool(rig.threads.b, 'panel_snapshot', { workspaceId })
    assert.notEqual(answer.isError, true, textOf(answer))
    return answer.structuredContent.frame
  }
  const nodes = Object.keys((await snapshot()).reading.nodes)
  assert.equal(nodes.length, 1)
  const [node] = nodes
  await seed('cycle', 'start', 'p11', '--title', 'Isolated dispatch', '--nodes', node)

  const perform = async (threadId, action, ...args) => {
    const answer = await rig.callTool(threadId, 'panel_action', { workspaceId, action, args })
    assert.notEqual(answer.isError, true, textOf(answer))
    const value = answer.structuredContent.value
    assert.equal(value.ok, true, `${action}: ${value.detail ?? textOf(answer)}`)
    assert.equal(typeof value.text, 'string')
  }
  await perform(rig.threads.b, 'setNodeConfig', node, 'host', 'codex')
  await perform(rig.threads.b, 'setNodeConfig', node, 'model', JSON.stringify({ codex: { model: 'gpt-6-luna', effort: 'high' } }))
  assert.equal(mock.requests.length, 0)

  mock.setScript({ mode: 'hold' })
  try {
    await perform(rig.threads.global, 'advanceCycle', 'p11')
    await mock.whenRequests(1)
    assert.equal(mock.requests[0].model, 'gpt-6-luna')
    assert.equal(mock.requests[0].reasoningEffort, 'high')

    const notePath = join(workspaceId, '.superworker', 'meta', 'sessions', `${node}.json`)
    const noteBefore = readFileSync(notePath, 'utf8')
    const { run } = JSON.parse(noteBefore)
    assert.equal(run.length, 1)
    assert.equal(run[0].host, 'codex')
    const { thread } = await rig.session.call('thread/read', { threadId: run[0].session, includeTurns: false })
    assert.equal(thread.cwd, workspaceId)

    await perform(rig.threads.b, 'advanceCycle', 'p11')
    const frame = await snapshot()
    const panelNote = JSON.parse(frame.sessions.notes[`${node}.json`])
    assert.deepEqual(panelNote.run, run)
    assert.equal(readFileSync(notePath, 'utf8'), noteBefore)
    assert.equal(mock.requests.length, 1)
    assert.equal(rig.ledgerDigest(), rig.ledgerBefore, 'project A is byte-identical')
    assert.equal(rig.sourceLedgerDigest(), rig.sourceLedgerBefore, 'the EXP3 reference is byte-identical')
  } finally {
    mock.releaseAll('P11 lab ack')
  }
})
