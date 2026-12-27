/**
 * Fast tier: the Codex panel project module against fake desktop sessions and a fake ledger
 * reader. Locks the production exports' invariants only: one `WorkspaceChoice` per distinct
 * root (case/separator-insensitive on Windows, one identity per root, exact four-field shape),
 * full pagination with a bounded page cap, source matching from the request `_meta` alone
 * (unique real chats only; global host threads, vanished sources and ambiguity keep the selector
 * empty), worktree ledger mapping for both selection and snapshot reads, MCP error vocabulary,
 * and the connection-release guard. Real git worktrees live in `projects-ledger.test.mjs`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import {
  GLOBAL_THREAD_SOURCE,
  buildWorkspaceItems,
  matchSourceRoot,
  panelLedgerRoot,
  panelProjects,
  panelSnapshot,
  projectRootsOf,
  rootEntriesOf,
  titleOfRoot,
  withPanelSession,
} from '../../mcp/panel/projects.mjs'

const BASE = join(tmpdir(), 'sw-panel-projects')
const rootA = join(BASE, 'app-a')
const rootB = join(BASE, 'app-b')
const rootC = join(BASE, 'app-c')
const worktree = join(BASE, 'repo-wt')
const mainRepo = join(BASE, 'repo-main')

/** A fake desktop session: paginated project/list pages plus a thread/read table. Page one is
 * `pages[0]`; every later page carries an `id` the previous page's `next` cursor names. */
function fakeSession({ pages = [], threads = {} } = {}) {
  const calls = []
  let closed = 0
  const session = {
    calls,
    get closeCount() { return closed },
    close() { closed += 1 },
    async call(method, params) {
      calls.push({ method, params })
      if (method === 'project/list') {
        const cursor = params?.cursor
        const page = cursor === undefined ? pages[0] : pages.find((one) => one.id === cursor)
        if (page === undefined) throw new Error(`fake session: unknown project/list cursor ${JSON.stringify(cursor ?? null)}`)
        return { data: page.data, ...(page.next ? { nextCursor: page.next } : {}) }
      }
      if (method === 'thread/read') {
        assert.equal(params?.includeTurns, false, 'thread/read must stay a header-only read')
        const thread = threads[params?.threadId]
        if (thread?.error !== undefined) throw new Error(thread.error)
        if (thread === undefined) throw new Error('thread not found')
        return { thread }
      }
      throw new Error(`fake session: unexpected method ${method}`)
    },
  }
  return session
}

/** A fake ledger reader that records which roots it was asked to read. */
function fakeReader({ failRoots = [] } = {}) {
  const readRoots = []
  const failing = new Set(failRoots)
  return {
    readRoots,
    async reading(root) {
      readRoots.push({ face: 'reading', root })
      if (failing.has(root)) throw new Error('disk gone')
      return { workspaceRoot: root, state: 'uninitialized' }
    },
    async sessions(root) {
      readRoots.push({ face: 'sessions', root })
      if (failing.has(root)) throw new Error('disk gone')
      return { workspaceRoot: root, state: 'missing' }
    },
  }
}

const listingOf = (data, next = null) => ({ data, ...(next ? { next } : {}) })
const project = (name, roots, id = null) => ({ ...(id === null ? {} : { id }), name, roots: roots.map((path) => ({ path })) })

test('one WorkspaceChoice per distinct root, exact four-field shape, sorted by title then path', async () => {
  const session = fakeSession({ pages: [listingOf([
    project('Alpha', [rootA, rootB], 'p1'),
    project('Alpha', [rootC], 'p2'),
    project(null, [join(BASE, 'named-root')], 'p3'),
    project('Junk', [join(BASE, 'junk'), 'relative/path'], 'p4'),
  ])] })
  const answer = await panelProjects({ session })
  assert.equal(answer.ok, true)
  assert.equal(answer.selectedRoot, null)
  assert.equal(answer.source, null)
  const paths = answer.items.map((item) => item.path)
  assert.deepEqual(paths, [resolve(rootA), resolve(rootB), resolve(rootC), resolve(join(BASE, 'junk')), resolve(join(BASE, 'named-root'))])
  for (const item of answer.items) {
    assert.deepEqual(Object.keys(item), ['workspaceId', 'title', 'path', 'sessionIds'], 'items carry exactly the upstream WorkspaceChoice fields')
    assert.equal(item.workspaceId, item.path)
    assert.deepEqual(item.sessionIds, [])
  }
  assert.deepEqual(answer.items.map((item) => item.title), ['Alpha', 'Alpha', 'Alpha', 'Junk', 'named-root'], 'same names keep distinct roots; a nameless project falls back to its basename')
  const second = await panelProjects({ session })
  assert.deepEqual(second.items, answer.items, 'the same listing yields the same stable identities')
})

test('case and separator spellings of one root collapse into a single stable item', () => {
  const root = join(BASE, 'CaseApp')
  const variants = [root, `${root}${sep}`, root.replaceAll(sep, '/'), `${root}${sep}sub${sep}..${sep}`]
  if (process.platform === 'win32') variants.push(root.toLowerCase(), root.toUpperCase())
  const items = buildWorkspaceItems(rootEntriesOf([project('Case', variants, 'p1')]))
  assert.equal(items.length, 1, `all spellings of one root collapse (got ${items.length})`)
  assert.equal(items[0].path, resolve(root))
})

test('pagination walks every cursor page and a runaway cursor refuses instead of truncating', async () => {
  const session = fakeSession({ pages: [
    { ...listingOf([project('Alpha', [rootA], 'p1')]), next: 'page-2' },
    { id: 'page-2', ...listingOf([project('Beta', [rootB], 'p2')]), next: 'page-3' },
    { id: 'page-3', ...listingOf([project('Gamma', [rootC], 'p3')]) },
  ] })
  const answer = await panelProjects({ session })
  assert.equal(answer.ok, true)
  assert.deepEqual(answer.items.map((item) => item.title), ['Alpha', 'Beta', 'Gamma'], 'items from later pages are not lost')
  const listCalls = session.calls.filter((entry) => entry.method === 'project/list')
  assert.deepEqual(listCalls.map((entry) => entry.params), [{}, { cursor: 'page-2' }, { cursor: 'page-3' }])

  const endless = fakeSession({})
  endless.call = async () => ({ data: [project('Loop', [rootA], 'p1')], nextCursor: 'again' })
  const refused = await panelProjects({ session: endless })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'paged-out')
})

test('offline and empty are distinguishable: a dead service refuses, an empty project list answers cleanly', async () => {
  const dead = fakeSession({})
  dead.call = async () => { throw new Error('the service is offline') }
  const refused = await panelProjects({ session: dead })
  assert.deepEqual({ ok: refused.ok, code: refused.code }, { ok: false, code: 'offline' })
  assert.match(refused.reason, /offline/)

  const empty = fakeSession({ pages: [listingOf([])] })
  const clean = await panelProjects({ session: empty })
  assert.deepEqual({ ok: clean.ok, items: clean.items, selectedRoot: clean.selectedRoot }, { ok: true, items: [], selectedRoot: null })
})

test('a unique source chat preselects exactly its item with one real thread id, others stay empty', async () => {
  const session = fakeSession({
    pages: [listingOf([project('A', [rootA], 'p1'), project('B', [rootB], 'p2')])],
    threads: { 'chat-1': { cwd: rootB.replaceAll(sep, '/'), threadSource: 'user' } },
  })
  const answer = await panelProjects({ session, meta: { threadId: 'chat-1' } })
  assert.equal(answer.ok, true)
  assert.equal(answer.selectedRoot, resolve(rootB))
  assert.equal(answer.source.matchedBy, 'exact')
  const byRoot = new Map(answer.items.map((item) => [item.path, item.sessionIds]))
  assert.deepEqual(byRoot.get(resolve(rootA)), [], 'non-matching items keep an empty session list')
  assert.deepEqual(byRoot.get(resolve(rootB)), ['chat-1'], 'the unique match carries the one real thread id')
  assert.ok(session.calls.some((entry) => entry.method === 'thread/read' && entry.params.threadId === 'chat-1'))
})

test('the global host thread never masquerades as a project even when its cwd would match', async () => {
  const session = fakeSession({
    pages: [listingOf([project('A', [rootA], 'p1')])],
    threads: { 'host-thread': { cwd: rootA, threadSource: GLOBAL_THREAD_SOURCE } },
  })
  const answer = await panelProjects({ session, meta: { threadId: 'host-thread' } })
  assert.deepEqual({ ok: answer.ok, selectedRoot: answer.selectedRoot, source: answer.source }, { ok: true, selectedRoot: null, source: null })
  assert.deepEqual(answer.items[0].sessionIds, [], 'no invented identity rides on the global thread')
})

test('missing metadata, a vanished thread, and a cwd-less thread all keep the selector untouched', async () => {
  const noMeta = fakeSession({ pages: [listingOf([project('A', [rootA], 'p1')])] })
  const a = await panelProjects({ session: noMeta })
  assert.deepEqual({ ok: a.ok, selectedRoot: a.selectedRoot }, { ok: true, selectedRoot: null })

  const vanished = fakeSession({
    pages: [listingOf([project('A', [rootA], 'p1')])],
    threads: { gone: { error: 'thread not found' } },
  })
  const b = await panelProjects({ session: vanished, meta: { threadId: 'gone' } })
  assert.equal(b.ok, true, 'a vanished source is not a listing failure')
  assert.deepEqual({ selectedRoot: b.selectedRoot, matchedBy: b.source?.matchedBy }, { selectedRoot: null, matchedBy: 'none' })

  const cwdless = fakeSession({
    pages: [listingOf([project('A', [rootA], 'p1')])],
    threads: { 'no-cwd': { threadSource: 'user' } },
  })
  const c = await panelProjects({ session: cwdless, meta: { threadId: 'no-cwd' } })
  assert.deepEqual({ ok: c.ok, selectedRoot: c.selectedRoot }, { ok: true, selectedRoot: null })
})

test('an unlisted worktree falls back to its main repo item; exact cwd outranks the ledger mapping', () => {
  const stubLedger = (path) => (path === worktree
    ? { root: mainRepo, association: 'worktree' }
    : { root: path, association: 'root' })
  const items = buildWorkspaceItems([{ path: mainRepo, title: 'Main' }, { path: worktree, title: 'Worktree' }])

  const fromWorktree = matchSourceRoot({ items, cwd: worktree, ledgerRootOf: stubLedger })
  assert.equal(fromWorktree.matchedBy, 'exact')
  assert.equal(fromWorktree.item.path, resolve(worktree), 'the chat is in the worktree, and the worktree is listed')

  const unlisted = items.filter((item) => item.path !== resolve(worktree))
  const fallback = matchSourceRoot({ items: unlisted, cwd: worktree, ledgerRootOf: stubLedger })
  assert.equal(fallback.matchedBy, 'ledger')
  assert.equal(fallback.item.path, resolve(mainRepo), 'a dispatched chat in an unlisted worktree selects the project its ledger lives in')

  const none = matchSourceRoot({ items, cwd: join(BASE, 'elsewhere'), ledgerRootOf: stubLedger })
  assert.deepEqual({ item: none.item, matchedBy: none.matchedBy }, { item: null, matchedBy: 'none' })
})

test('a cwd that claims two items is ambiguous and preselects nothing', () => {
  const duplicated = [
    { workspaceId: rootA, title: 'A', path: rootA, sessionIds: [] },
    { workspaceId: rootA.replaceAll(sep, '/'), title: 'A', path: rootA.replaceAll(sep, '/'), sessionIds: [] },
    { workspaceId: rootB, title: 'B', path: rootB, sessionIds: [] },
  ]
  const ambiguous = matchSourceRoot({ items: duplicated, cwd: rootA })
  assert.deepEqual({ item: ambiguous.item, matchedBy: ambiguous.matchedBy }, { item: null, matchedBy: 'ambiguous' })
  const healthy = matchSourceRoot({ items: [duplicated[2]], cwd: rootB })
  assert.equal(healthy.matchedBy, 'exact')
})

test('panelLedgerRoot keeps a plain or non-git root in place', () => {
  const plain = panelLedgerRoot(join(BASE, 'plain-dir'))
  assert.equal(plain.association, 'plain')
  assert.equal(plain.root, resolve(join(BASE, 'plain-dir')))
})

test('panel_snapshot reads the ledger root of the picked workspace and refuses everything else', async () => {
  const session = fakeSession({ pages: [listingOf([project('A', [rootA], 'p1')])] })
  const reader = fakeReader()
  const snap = await panelSnapshot({ session, workspaceId: rootA, reader })
  assert.equal(snap.ok, true)
  assert.equal(snap.workspaceId, resolve(rootA))
  assert.equal(snap.frame.workspaceRoot, resolve(rootA))
  assert.equal(typeof snap.frame.at, 'number')
  assert.deepEqual(snap.frame.reading, { workspaceRoot: resolve(rootA), state: 'uninitialized' })
  assert.deepEqual(snap.frame.sessions, { workspaceRoot: resolve(rootA), state: 'missing' })
  assert.deepEqual(reader.readRoots, [
    { face: 'reading', root: resolve(rootA) },
    { face: 'sessions', root: resolve(rootA) },
  ])

  const unknown = await panelSnapshot({ session, workspaceId: join(BASE, 'not-listed'), reader })
  assert.deepEqual({ ok: unknown.ok, code: unknown.code }, { ok: false, code: 'unknown-workspace' })

  const bad = await panelSnapshot({ session, workspaceId: 'relative/path', reader })
  assert.deepEqual({ ok: bad.ok, code: bad.code }, { ok: false, code: 'bad-request' })
  const blank = await panelSnapshot({ session, workspaceId: '', reader })
  assert.equal(blank.code, 'bad-request')

  const failing = fakeReader({ failRoots: [resolve(rootA)] })
  const failed = await panelSnapshot({ session, workspaceId: rootA, reader: failing })
  assert.deepEqual({ ok: failed.ok, code: failed.code }, { ok: false, code: 'read-failed' })
  assert.match(failed.reason, /disk gone/)

  const dead = fakeSession({})
  dead.call = async () => { throw new Error('the service is offline') }
  const offline = await panelSnapshot({ session: dead, workspaceId: rootA, reader })
  assert.deepEqual({ ok: offline.ok, code: offline.code }, { ok: false, code: 'offline' })
})

test('panel_snapshot validates against prebuilt items without a session and demands one of the two', async () => {
  const items = buildWorkspaceItems([{ path: rootA, title: 'A' }])
  const reader = fakeReader()
  const snap = await panelSnapshot({ items, workspaceId: rootA, reader })
  assert.equal(snap.ok, true)
  const unknown = await panelSnapshot({ items, workspaceId: rootB, reader })
  assert.equal(unknown.code, 'unknown-workspace')
  await assert.rejects(
    () => panelSnapshot({ workspaceId: rootA, reader }),
    (error) => /items or a desktop session/.test(error.message),
    'a snapshot with no selection context is a wiring fault, not a runtime refusal',
  )
})

test('the panel flow stays read-only on the session surface: list and header-only thread reads only', async () => {
  const session = fakeSession({
    pages: [listingOf([project('A', [rootA], 'p1')])],
    threads: { 'chat-1': { cwd: rootA, threadSource: 'user' } },
  })
  const reader = fakeReader()
  await panelProjects({ session, meta: { threadId: 'chat-1' } })
  await panelSnapshot({ session, workspaceId: rootA, reader })
  const methods = new Set(session.calls.map((entry) => entry.method))
  assert.deepEqual([...methods].sort(), ['project/list', 'thread/read'], 'no thread creation, claim, resume or other session surface is ever touched')
})

test('withPanelSession releases the connection exactly once on the value and the throw path', async () => {
  const session = fakeSession({})
  const value = await withPanelSession({ open: async () => ({ session }) }, async (held) => {
    assert.equal(held, session)
    return 'result'
  })
  assert.equal(value, 'result')
  assert.equal(session.closeCount, 1)

  const second = fakeSession({})
  await assert.rejects(
    () => withPanelSession({ open: async () => ({ session: second }) }, async () => { throw new Error('boom') }),
    /boom/,
  )
  assert.equal(second.closeCount, 1, 'a failing request still releases its connection')

  await assert.rejects(() => withPanelSession({ open: async () => { throw new Error('refused') } }, assert.fail), /refused/)
  await assert.rejects(
    () => withPanelSession({ open: async () => ({ ok: false }) }, assert.fail),
    /refused open stays refused/,
  )
})

test('root and title helpers read the desktop project shapes', () => {
  assert.deepEqual(projectRootsOf({ roots: ['a', { path: 'b' }, { nope: 1 }, null] }), ['a', 'b'])
  assert.deepEqual(projectRootsOf(null), [])
  assert.equal(titleOfRoot(rootA, '  Named  '), 'Named')
  assert.equal(titleOfRoot(rootA, null), 'app-a')
  assert.equal(titleOfRoot(rootA, ''), 'app-a')
})
