/**
 * Fast tier for mcp/panel/reading.mjs: the published shapes and the error vocabulary against a
 * fake desktop session, and the real reading face — the synced shared reader over this repo's
 * vendored engine — against temporary ledger fixtures in the system temp directory. Locked
 * invariants only: the two published structures carry exactly the upstream fields (`panel_projects`
 * → `{ items, selectedRoot }`, `panel_snapshot` → `{ workspaceId, frame }` in the upstream
 * `SuperworkerFrame` shape), the reading states (records / legacy / uninitialized), per-source
 * outcomes on a partially corrupted ledger, retired-scope instruction filtering, the no-read
 * refusal of an invalid pick, read-only behavior (bytes unchanged, re-read identical) and the
 * next-read visibility of a record mutation. Real git worktrees live in `reading-ledger.test.mjs`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createPanelReader, panelProjects, panelSnapshot } from '../../mcp/panel/reading.mjs'
import { readPanelActivity } from '../../mcp/panel/activity.mjs'

const BASE = join(tmpdir(), 'sw-reading')
const rootA = join(BASE, 'alpha')
const rootB = join(BASE, 'beta')

test('parallel holds show current local runs only, even when a peer takes over a retry', async () => {
  const run = (session, host = 'codex') => ({ session, host, at: '2026-12-20T10:00:00Z' })
  const note = (...entries) => JSON.stringify({ discussion: [run('planner')], run: entries })
  const frame = {
    workspaceRoot: rootA,
    reading: { cycles: [{ holding: [{ id: 'one' }, 'two', 'peer', 'foreign', 'missing', 'gone'] }] },
    sessions: { notes: {
      'one.json': note(run('first')),
      'two.json': note(run('second'), { ...run('old'), at: '2026-12-20T11:00:00+02:00' }),
      'peer.json': note(run('first-attempt'), run('now-on-ag', 'antigravity')),
      'foreign.json': note(run('different-project')),
      'missing.json': note(),
      'gone.json': note(run('unavailable')),
      'done.json': note(run('history')),
    } },
  }
  const calls = []
  const session = { async call(method, { threadId }) {
    calls.push([method, threadId])
    if (threadId === 'unavailable') throw Error('not found')
    if (method === 'thread/read') {
      const cwd = threadId === 'different-project' ? rootB : rootA
      return { thread: { id: threadId, cwd, status: { type: 'active' } } }
    }
    if (threadId === 'second') throw Error('item page unavailable')
    return { data: [
      { item: { type: 'agentMessage', text: 'done' } },
      { item: { type: 'commandExecution', command: 'npm test', aggregatedOutput: 'raw output' } },
    ] }
  } }
  const activity = await readPanelActivity(session, frame)
  assert.deepEqual(activity.map(entry => entry.row.id), ['first', 'second'])
  assert.deepEqual(activity[0].events.map(event => event.type), ['tool/call', 'assistant/message'])
  assert.ok(!JSON.stringify(activity).includes('raw output'))
  assert.deepEqual(calls.filter(([method]) => method === 'thread/read').map(([, id]) => id),
    ['first', 'second', 'different-project', 'unavailable'])
  assert.deepEqual(calls.filter(([method]) => method !== 'thread/read'),
    [['thread/items/list', 'first'], ['thread/items/list', 'second']])
})

/** A temp workspace with a real `.superworker` ledger laid out by relative paths under it. */
function ledgerFixture(t, { ledger = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sw-reading-ws-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const recordDir = join(root, '.superworker')
  mkdirSync(recordDir, { recursive: true })
  for (const [name, value] of Object.entries(ledger)) {
    const full = join(recordDir, ...name.split('/'))
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  }
  return root
}

/** One temp directory with nothing on it yet, removed with the test. */
function bareFixture(t, label) {
  const root = mkdtempSync(join(tmpdir(), `sw-reading-${label}-`))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}

/** Every ledger byte as one digest, plus the file-name set: what a read must never change. */
async function ledgerDigest(root) {
  const recordDir = join(root, '.superworker')
  const names = []
  const walk = async (dir) => {
    for (const entry of (await readdirSync(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else names.push(`${full}:${createHash('sha256').update(await readFile(full)).digest('hex')}`)
    }
  }
  if (existsSync(recordDir)) await walk(recordDir)
  return names.join('|')
}

/** A minimal fake desktop session: one project/list page plus a thread/read table. */
function fakeSession({ projects = [], threads = {} } = {}) {
  return {
    async call(method, params) {
      if (method === 'project/list') return { data: projects, nextCursor: null }
      if (method === 'thread/read') {
        const thread = threads[params?.threadId]
        if (thread === undefined) throw new Error('thread not found')
        return { thread }
      }
      throw new Error(`fake session: unexpected method ${method}`)
    },
  }
}

const project = (name, paths) => ({ name, roots: paths.map((path) => ({ path })) })

test('panel_projects publishes exactly { items, selectedRoot } with the upstream WorkspaceChoice fields', async () => {
  const session = fakeSession({
    projects: [project('Alpha', [rootA]), project('Beta', [rootB])],
    threads: { 'chat-1': { cwd: rootB, threadSource: 'user' } },
  })
  const answer = await panelProjects({ session, meta: { threadId: 'chat-1' } })
  assert.deepEqual(Object.keys(answer), ['ok', 'items', 'selectedRoot'], 'the published shape is exactly the two structuredContent fields')
  assert.equal(answer.ok, true)
  assert.equal(answer.selectedRoot, resolve(rootB))
  const beta = answer.items.find((item) => item.path === resolve(rootB))
  const alpha = answer.items.find((item) => item.path === resolve(rootA))
  assert.ok(beta && alpha, 'one item per listed root')
  for (const item of answer.items) {
    assert.deepEqual(Object.keys(item), ['workspaceId', 'title', 'path', 'sessionIds'], 'items carry exactly the upstream WorkspaceChoice fields')
  }
  assert.deepEqual(beta.sessionIds, ['chat-1'], 'the unique real source chat rides its one item')
  assert.deepEqual(alpha.sessionIds, [], 'every other item stays empty — no invented identity, no enumerated threads')
})

test('an empty project list answers cleanly and an offline service refuses: the three wire states stay apart', async () => {
  const empty = await panelProjects({ session: fakeSession({ projects: [] }) })
  assert.deepEqual(Object.keys(empty), ['ok', 'items', 'selectedRoot'])
  assert.deepEqual(empty, { ok: true, items: [], selectedRoot: null }, '空项目 is a clean selector, not a failure')

  const dead = fakeSession({})
  dead.call = async () => { throw new Error('the shared service is offline') }
  const refused = await panelProjects({ session: dead })
  assert.deepEqual(Object.keys(refused), ['ok', 'code', 'reason'])
  assert.deepEqual({ ok: refused.ok, code: refused.code }, { ok: false, code: 'offline' })
  assert.equal(typeof refused.reason, 'string', 'the consumer maps reason to the isError text')
})

test('one snapshot frame carries exactly the upstream SuperworkerFrame faces over a real ledger', async (t) => {
  const ws = ledgerFixture(t, {
    ledger: {
      'ideas.json': { nodes: { n1: { id: 'n1', title: 'first', status: 'todo', dependencies: [] } } },
      'state.json': { cycles: [{ id: 'c1', title: 'cycle one', path: [{ node: 'n1', result: 'completed' }] }] },
      'instructions.json': { instructions: [
        { id: 'i1', text: 'live word', scope: 'global' },
        { id: 'i2', text: 'retired word', scope: 'node' },
      ] },
      'issues/issues.json': { issues: { iss1: { id: 'iss1', title: 'a bug', severity: 'P1', status: 'open' } } },
      'sparks.json': { sparks: { s1: { id: 's1', title: 'an idea', status: 'open' } } },
      'meta/sessions/n1.json': '{"kind":"note","text":"first chat"}',
      'meta/launch/main/n1/started': '',
      'signals/main/n1.json': '{"status":"completed"}',
      'meta/relay-faults/n1.json': '{"kind":"relay-fault","attempt":1}',
      'nodes/n1/config.json': '{"model":"probe"}',
    },
  })
  const items = [{ workspaceId: resolve(ws), title: 'Alpha', path: resolve(ws), sessionIds: [] }]
  const answer = await panelSnapshot({ workspaceId: resolve(ws), items })
  assert.deepEqual(Object.keys(answer), ['ok', 'workspaceId', 'frame'], 'the published shape is exactly the pick and its frame')
  assert.equal(answer.ok, true)
  assert.equal(answer.workspaceId, resolve(ws), 'the workspace identity answers as the pick')
  const { frame } = answer
  assert.deepEqual(Object.keys(frame), ['workspaceRoot', 'at', 'reading', 'sessions'], 'the frame is the upstream SuperworkerFrame shape')
  assert.equal(frame.workspaceRoot, resolve(ws))
  assert.equal(typeof frame.at, 'number')

  const reading = frame.reading
  assert.deepEqual(
    Object.keys(reading).sort(),
    ['cycles', 'instructions', 'issues', 'nodes', 'poolWeights', 'recordPath', 'sources', 'sparks', 'state', 'workspaceRoot'].sort(),
    'the reading carries the five records plus the reading judgments',
  )
  assert.equal(reading.state, 'records')
  assert.deepEqual(reading.sources, { nodes: 'read', cycles: 'read', instructions: 'read', issues: 'read', sparks: 'read' })
  assert.equal(reading.nodes.n1.title, 'first')
  assert.equal(reading.cycles.length, 1)
  assert.equal(reading.cycles[0].path[0].node, 'n1')
  assert.deepEqual(reading.instructions.map((row) => row.id), ['i1'], 'the retired-scope row stays on disk but out of the reading')
  assert.ok(reading.issues.iss1, 'the issue pool is keyed by issue id')
  assert.ok(reading.sparks.s1, 'the spark pool is keyed by spark id')
  assert.ok(reading.poolWeights !== null, 'the weight table rides the reading')
  for (const weight of Object.values(reading.poolWeights)) {
    assert.equal(Number.isFinite(weight), true, 'every weight is a finite number')
  }
  assert.ok(Object.keys(reading.poolWeights).includes('P1'), 'the fixture issue severity is covered by the table')

  const sessions = frame.sessions
  assert.deepEqual(
    Object.keys(sessions).sort(),
    ['alive', 'claims', 'nodeConfigs', 'notes', 'recordPath', 'relayFaults', 'state', 'tickets', 'workspaceRoot'].sort(),
    'the session side carries notes, claims, tickets, relay faults, node configs and the alive answer',
  )
  assert.equal(sessions.state, 'read')
  assert.match(sessions.notes['n1.json'], /first chat/, 'notes travel verbatim')
  assert.deepEqual({ ...sessions.claims }, { n1: 'main' }, 'a started launch cell claims its node for its line')
  assert.deepEqual({ ...sessions.tickets }, { n1: 'completed' }, 'a handed-in verdict names its word')
  assert.match(sessions.relayFaults['n1.json'], /relay-fault/, 'relay faults travel verbatim')
  assert.deepEqual(sessions.nodeConfigs, ['n1'], 'a real node override layer is named')
  assert.equal(sessions.alive, null, 'this host has no liveness source: unknown, never "every session is gone"')
})

test('a workspace without a ledger, an uninitialized one and a legacy one each answer their own state', async (t) => {
  const bare = bareFixture(t, 'bare')
  const bareItems = [{ workspaceId: resolve(bare), title: 'Bare', path: resolve(bare), sessionIds: [] }]
  const bareAnswer = await panelSnapshot({ workspaceId: resolve(bare), items: bareItems })
  assert.equal(bareAnswer.frame.reading.state, 'uninitialized', 'no `.superworker` at all: nothing happened here')
  for (const state of Object.values(bareAnswer.frame.reading.sources)) assert.equal(state, 'missing')
  assert.equal(bareAnswer.frame.sessions.state, 'missing')

  const emptyLedger = ledgerFixture(t)
  const emptyItems = [{ workspaceId: resolve(emptyLedger), title: 'Empty', path: resolve(emptyLedger), sessionIds: [] }]
  const emptyAnswer = await panelSnapshot({ workspaceId: resolve(emptyLedger), items: emptyItems })
  assert.equal(emptyAnswer.frame.reading.state, 'records', 'an initialized directory stays the records reading before the first source is written')
  for (const state of Object.values(emptyAnswer.frame.reading.sources)) assert.equal(state, 'missing')

  const legacy = ledgerFixture(t)
  rmSync(join(legacy, '.superworker'), { recursive: true, force: true })
  mkdirSync(join(legacy, '.pf'), { recursive: true })
  writeFileSync(join(legacy, '.pf', '.gitignore'), 'old layer\n', 'utf8')
  writeFileSync(join(legacy, '.pf', '.gitattributes'), 'old layer\n', 'utf8')
  const legacyItems = [{ workspaceId: resolve(legacy), title: 'Legacy', path: resolve(legacy), sessionIds: [] }]
  const legacyAnswer = await panelSnapshot({ workspaceId: resolve(legacy), items: legacyItems })
  assert.equal(legacyAnswer.frame.reading.state, 'legacy', 'the old record layer is its own state, not an empty reading')
  for (const state of Object.values(legacyAnswer.frame.reading.sources)) assert.equal(state, 'legacy')
  assert.equal(legacyAnswer.frame.reading.cycles.length, 0, 'no old file is read to produce the empty collections')
})

test('a partially corrupted ledger sinks only its own sources', async (t) => {
  const ws = ledgerFixture(t, {
    ledger: {
      'ideas.json': { nodes: { good: { id: 'good', title: 'kept', status: 'todo' }, bad: 'not an object' } },
      'state.json': 'this is not json {{{',
      'instructions.json': { instructions: [] },
      'issues/issues.json': { issues: { broken: 'not an object' } },
    },
  })
  const items = [{ workspaceId: resolve(ws), title: 'Mixed', path: resolve(ws), sessionIds: [] }]
  const { frame } = await panelSnapshot({ workspaceId: resolve(ws), items })
  const reading = frame.reading
  assert.deepEqual(reading.sources, { nodes: 'read', cycles: 'unusable', instructions: 'read', issues: 'unusable', sparks: 'missing' }, 'each source answers its own outcome')
  assert.equal(reading.state, 'records', 'one broken source never demotes the whole reading')
  assert.deepEqual(Object.keys(reading.nodes), ['good'], 'one ill-shaped node cell drops alone, the table keeps the rest')
  assert.deepEqual(reading.cycles, [])
  assert.deepEqual({ ...reading.issues }, {})
})

test('an invalid pick is refused before any disk read, and a throwing reader is a read failure', async (t) => {
  const ws = ledgerFixture(t, { ledger: { 'ideas.json': { nodes: {} } } })
  const items = [{ workspaceId: resolve(ws), title: 'Alpha', path: resolve(ws), sessionIds: [] }]
  const unlisted = bareFixture(t, 'outside')
  const spy = createPanelReader()
  let reads = 0
  const counting = {
    reading: async (root) => { reads += 1; return spy.reading(root) },
    sessions: async (root) => { reads += 1; return spy.sessions(root) },
  }

  const outside = await panelSnapshot({ workspaceId: resolve(unlisted), items, reader: counting })
  assert.deepEqual({ ok: outside.ok, code: outside.code }, { ok: false, code: 'unknown-workspace' }, 'an absolute existing directory outside the list is refused')
  assert.equal(reads, 0, 'the refusal happens before the ledger is touched')

  const blank = await panelSnapshot({ workspaceId: '', items, reader: counting })
  assert.equal(blank.code, 'bad-request', 'an empty pick reads no directory at all')
  const relative = await panelSnapshot({ workspaceId: 'relative/path', items, reader: counting })
  assert.equal(relative.code, 'bad-request')
  assert.equal(reads, 0, 'neither bad argument ever reached the reader')

  const failing = { reading: async () => { throw new Error('disk gone') }, sessions: async () => { throw new Error('disk gone') } }
  const failed = await panelSnapshot({ workspaceId: resolve(ws), items, reader: failing })
  assert.deepEqual({ ok: failed.ok, code: failed.code }, { ok: false, code: 'read-failed' })
  assert.match(failed.reason, /disk gone/, 'the failure text rides for the isError answer')
})

test('reading changes nothing and reading again answers the same collections', async (t) => {
  const ws = ledgerFixture(t, {
    ledger: {
      'ideas.json': { nodes: { n1: { id: 'n1', title: 'steady', status: 'todo' } } },
      'state.json': { cycles: [] },
      'meta/sessions/n1.json': '{"kind":"note"}',
    },
  })
  const items = [{ workspaceId: resolve(ws), title: 'Steady', path: resolve(ws), sessionIds: [] }]
  const before = await ledgerDigest(ws)
  const first = await panelSnapshot({ workspaceId: resolve(ws), items })
  const second = await panelSnapshot({ workspaceId: resolve(ws), items })
  assert.equal(await ledgerDigest(ws), before, 'the ledger bytes and layout are exactly what they were')
  assert.deepEqual(second.frame.reading, first.frame.reading, 'the same bytes read the same collections')
  assert.deepEqual(second.frame.sessions, first.frame.sessions)
})

test('a record mutation is visible on the next read', async (t) => {
  const ws = ledgerFixture(t, {
    ledger: {
      'ideas.json': { nodes: { n1: { id: 'n1', title: 'before', status: 'todo' } } },
      'state.json': { cycles: [] },
    },
  })
  const items = [{ workspaceId: resolve(ws), title: 'Live', path: resolve(ws), sessionIds: [] }]
  const before = await panelSnapshot({ workspaceId: resolve(ws), items })
  assert.deepEqual(Object.keys(before.frame.reading.nodes), ['n1'])

  const ideas = JSON.parse(await readFile(join(ws, '.superworker', 'ideas.json'), 'utf8'))
  ideas.nodes.n2 = { id: 'n2', title: 'after', status: 'todo', dependencies: ['n1'] }
  writeFileSync(join(ws, '.superworker', 'ideas.json'), JSON.stringify(ideas), 'utf8')
  mkdirSync(join(ws, '.superworker', 'meta', 'sessions'), { recursive: true })
  writeFileSync(join(ws, '.superworker', 'meta', 'sessions', 'n2.json'), '{"kind":"note","text":"new chat"}', 'utf8')
  mkdirSync(join(ws, '.superworker', 'signals', 'main'), { recursive: true })
  writeFileSync(join(ws, '.superworker', 'signals', 'main', 'n2.json'), '{"status":"completed"}', 'utf8')

  const after = await panelSnapshot({ workspaceId: resolve(ws), items })
  assert.equal(after.frame.reading.nodes.n2.title, 'after', 'the appended node is on the next frame')
  assert.deepEqual(after.frame.reading.nodes.n2.dependencies, ['n1'])
  assert.match(after.frame.sessions.notes['n2.json'], /new chat/, 'the new session note is on the next frame')
  assert.deepEqual({ ...after.frame.sessions.tickets }, { n2: 'completed' }, 'the new handoff ticket is on the next frame')
})
