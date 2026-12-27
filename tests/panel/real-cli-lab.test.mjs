/**
 * Heavy tier, run standalone (`npm run test:panel:lab`) — deliberately NOT in `npm test`:
 * the real packed artifact (`scripts/pack.mjs`) is registered into an isolated throw-away
 * CODEX_HOME through the real Codex CLI, the real shared App Server discovers the panel face,
 * and every panel call is an ephemeral `:read-only` thread's round trip through the service —
 * the same wire the desktop speaks, with zero model requests.
 *
 * Proven here, against the real service (the fast tiers prove the same shapes in-process):
 * the packed install and its discovery (`mcpServerStatus/list`), the packed HTML resource,
 * the `panel` entry accepting `{}`, the 无项目 empty selector, both projects listing with
 * their real chat-cwd preselections and isolation, the EXP3 copy read as the full nine-node
 * frame (edges, the finished cycle, the session side) with the ledger bytes untouched, the
 * isError vocabulary for a bad pick, a blank pick and junk entry arguments, and — after all
 * of it — zero model requests and a byte-identical read-only EXP3 reference.
 *
 * The EXP3 workspace (`../sw-cross-exp3-clean` by default, `SW_PANEL_EXP3_DIR`
 * to override) is only ever read and copied: the lab replays a temp copy inside its own
 * workspace, and the source's digest is checked around every step.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { PANEL_MIME, PLUGIN_ID, SERVER_NAME, startPanelLab } from './panel-lab.mjs'

const rig = await startPanelLab()
after(() => rig.close())

const textOf = (answer) => (answer.content ?? []).filter((part) => part?.type === 'text').map((part) => part.text).join('\n')

test('the packed artifact installs into the isolated CODEX_HOME and the real app server discovers the panel face', async () => {
  assert.equal(existsSync(rig.packed), true, 'the pack produced the artifact the lab registered')
  assert.equal(rig.plugin.version, '0.1.5')
  assert.equal(existsSync(rig.plugin.installedPath), true)

  const list = await rig.listStatus({})
  const entry = list.data.find((item) => item.name === SERVER_NAME && item.pluginId === PLUGIN_ID)
  assert.ok(entry, `the packed server is discovered: ${JSON.stringify(list.data.map((item) => [item.name, item.pluginId]))}`)
  const toolNames = Object.keys(entry.tools ?? {})
  for (const name of ['superworker', 'panel', 'panel_projects', 'panel_snapshot']) {
    assert.ok(toolNames.includes(name), `the discovered tool list carries ${name} (got ${toolNames.join(', ')})`)
  }
  const meta = entry.tools.panel._meta
  assert.deepEqual(meta.ui.resourceUri, 'ui://codex-superworker/panel')
  assert.deepEqual(meta['openai/ui'].entrypoints.map((item) => item.type), ['global', 'thread'])
  for (const name of ['panel', 'panel_projects', 'panel_snapshot']) {
    assert.deepEqual(entry.tools[name]._meta.ui.visibility, ['app'], `${name} stays app-visible only`)
  }
})

test('the packed page resource reads over the real service as one stable self-contained document', async () => {
  const doc = await rig.readResource()
  assert.equal(doc.mimeType, PANEL_MIME)
  assert.ok(doc.text.startsWith('<!doctype html'), 'one complete html document')
  assert.ok(doc.text.includes('id="superworker-root"'))
  assert.ok(doc.text.includes('SuperworkerPanelView'))
  assert.ok(Buffer.byteLength(doc.text) > 1000000, 'the standalone bundle rides inside the packed page')
  assert.equal(doc.text.includes(rig.packed), false, 'no lab path is embedded in the served artifact')
  assert.equal(doc.text.includes(rig.exp3Source), false, 'no machine path is embedded in the served artifact')
  const again = await rig.readResource()
  assert.equal(again.text, doc.text, 'the same bytes every read')
  const scoped = await rig.readResource({ threadId: rig.threads.a })
  assert.equal(scoped.text, doc.text, 'a thread-scoped read serves the same document')
})

test('the panel entry accepts {} and the empty desktop listed cleanly before any project existed', async () => {
  const entry = await rig.callTool(rig.threads.global, 'panel', {})
  assert.notEqual(entry.isError, true, textOf(entry))
  assert.match(textOf(entry), /SuperWorker panel/)
  assert.deepEqual(rig.emptyProjects, { items: [], selectedRoot: null },
    '无项目 is a clean selector answer, not an error — captured before any project/create')
})

test('panel_projects lists both real roots and preselects only the calling chat own workspace', async () => {
  const globalAnswer = await rig.callTool(rig.threads.global, 'panel_projects', {})
  assert.notEqual(globalAnswer.isError, true, textOf(globalAnswer))
  const globalList = globalAnswer.structuredContent
  assert.deepEqual(Object.keys(globalList), ['items', 'selectedRoot'])
  assert.equal(globalList.items.length, 2, 'one item per project root, one page per the lab listing')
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

test('the whole round made zero model requests and left the read-only EXP3 reference untouched', () => {
  assert.equal(rig.lab.mock.requests.length, 0, 'no model request: every answer came from the service and the ledger')
  assert.equal(rig.sourceLedgerAfter, rig.sourceLedgerBefore, 'the EXP3 reference workspace is byte-identical around the whole run')
  assert.equal(rig.ledgerDigest(), rig.ledgerBefore, 'the replay copy is byte-identical too')
})
