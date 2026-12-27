/**
 * Ledger-mapping tier: a temporary REAL git worktree (system temp, removed with the test) proves
 * the panel module's main-repository ledger mapping end to end — a worktree project root stays
 * the display path, its snapshot reads the main repository's records, a chat whose cwd sits in
 * an unlisted worktree preselects the main repository's project, and Windows spellings of the
 * same worktree still match. When the read-only Antigravity checkout is reachable (its
 * mcp/shared/ledger-reading.mjs is the shared reader this module expects), the snapshot also
 * runs through that real reader against this repo's vendored core.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { VENDOR_ROOT, findMcpUpstream } from '../helpers/upstream.mjs'
import { buildWorkspaceItems, panelProjects, panelSnapshot } from '../../mcp/panel/projects.mjs'

/** One git command, windowless and quick; the fixture owns its lifetime. */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** A real main repository with a ledger and one linked worktree beside it. */
function ledgerFixture() {
  const base = mkdtempSync(join(tmpdir(), 'sw-panel-ledger-'))
  const main = join(base, 'main')
  const worktree = join(base, 'wt')
  mkdirSync(main, { recursive: true })
  git(main, ['init', '-b', 'main'])
  git(main, ['config', 'user.email', 'panel@example.test'])
  git(main, ['config', 'user.name', 'panel-test'])
  writeFileSync(join(main, 'README.md'), 'main tree\n', 'utf8')
  git(main, ['add', 'README.md'])
  git(main, ['commit', '-m', 'init', '--allow-empty'])
  git(main, ['worktree', 'add', '-b', 'panel-wt', worktree])
  mkdirSync(join(main, '.superworker', 'issues'), { recursive: true })
  writeFileSync(join(main, '.superworker', 'ideas.json'), JSON.stringify({ nodes: { n1: { id: 'n1', title: 'ledger node', status: 'todo' } } }), 'utf8')
  writeFileSync(join(main, '.superworker', 'state.json'), JSON.stringify({ cycles: [] }), 'utf8')
  writeFileSync(join(main, '.superworker', 'instructions.json'), JSON.stringify({ instructions: [] }), 'utf8')
  writeFileSync(join(main, '.superworker', 'issues', 'issues.json'), JSON.stringify({ issues: {} }), 'utf8')
  writeFileSync(join(main, '.superworker', 'sparks.json'), JSON.stringify({ sparks: {} }), 'utf8')
  assert.equal(existsSync(join(worktree, '.git')), true, 'git laid a worktree pointer file, not a directory')
  assert.equal(existsSync(join(worktree, '.superworker')), false, 'the linked worktree itself carries no ledger')
  return { base, main, worktree, cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 3 }) }
}

/** A fake desktop session over the fixture: paginated project/list plus a thread/read table. */
function fixtureSession({ projects, threads = {} }) {
  const calls = []
  return {
    calls,
    close() { /* the fake keeps nothing open */ },
    async call(method, params) {
      calls.push({ method, params })
      if (method === 'project/list') {
        assert.equal(params?.cursor, undefined, 'the fixture listing stays on one page')
        return { data: projects, nextCursor: null }
      }
      if (method === 'thread/read') {
        const thread = threads[params?.threadId]
        if (thread === undefined) throw new Error('thread not found')
        return { thread }
      }
      throw new Error(`fixture session: unexpected method ${method}`)
    },
  }
}

const fixtureProject = (id, name, roots) => ({ id, name, roots: roots.map((path) => ({ path })), defaultCwd: roots[0] })

test('a worktree project root keeps its display path and reads the main repository ledger', async (t) => {
  const fx = ledgerFixture()
  t.after(fx.cleanup)
  const session = fixtureSession({
    projects: [fixtureProject('p-main', 'Main', [fx.main]), fixtureProject('p-wt', 'Worktree', [fx.worktree])],
    threads: { 'node-chat': { cwd: fx.worktree, threadSource: 'user' } },
  })
  const reader = {
    async reading(root) { return { workspaceRoot: root, state: 'records', nodes: { n1: { title: 'ledger node' } } } },
    async sessions(root) { return { workspaceRoot: root, state: 'read' } },
  }

  const answer = await panelProjects({ session, meta: { threadId: 'node-chat' } })
  assert.equal(answer.ok, true)
  const wtItem = answer.items.find((item) => item.path === resolve(fx.worktree))
  const mainItem = answer.items.find((item) => item.path === resolve(fx.main))
  assert.ok(wtItem && mainItem, 'both roots list as their own items')
  assert.equal(wtItem.title, 'Worktree')
  assert.equal(answer.selectedRoot, resolve(fx.worktree), 'the chat sits in the worktree, and the worktree is listed')
  assert.deepEqual(wtItem.sessionIds, ['node-chat'], 'the worktree item carries the one real source thread')
  assert.deepEqual(mainItem.sessionIds, [], 'every other item stays empty')

  const snapshot = await panelSnapshot({ session, workspaceId: wtItem.workspaceId, reader })
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.frame.workspaceRoot, resolve(fx.main), 'the frame reads the main repository ledger, not the worktree')
  assert.equal(snapshot.frame.reading.state, 'records')
  assert.equal(snapshot.frame.reading.nodes.n1.title, 'ledger node')
  assert.equal(snapshot.frame.sessions.state, 'read')
  const fromMain = await panelSnapshot({ session, workspaceId: mainItem.workspaceId, reader })
  assert.equal(fromMain.frame.workspaceRoot, resolve(fx.main), 'the main root reads the same ledger in place')
})

test('a chat in an unlisted worktree preselects the main repository project', async (t) => {
  const fx = ledgerFixture()
  t.after(fx.cleanup)
  const session = fixtureSession({
    projects: [fixtureProject('p-main', 'Main', [fx.main])],
    threads: { 'dispatched-node': { cwd: fx.worktree, threadSource: 'user' } },
  })
  const answer = await panelProjects({ session, meta: { threadId: 'dispatched-node' } })
  assert.equal(answer.ok, true)
  assert.equal(answer.selectedRoot, resolve(fx.main), 'the worktree maps to the main repository project its ledger lives in')
  assert.equal(answer.source.matchedBy, 'ledger')
  assert.deepEqual(answer.items[0].sessionIds, ['dispatched-node'])
})

test('Windows spellings of the same worktree cwd still match its listed item', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('case-insensitive matching is a Windows invariant')
    return
  }
  const fx = ledgerFixture()
  t.after(fx.cleanup)
  const spelled = fx.worktree.replaceAll(sep, '/').toLowerCase()
  const session = fixtureSession({
    projects: [fixtureProject('p-wt', 'Worktree', [fx.worktree])],
    threads: { 'case-chat': { cwd: spelled, threadSource: 'user' } },
  })
  const answer = await panelProjects({ session, meta: { threadId: 'case-chat' } })
  assert.equal(answer.ok, true)
  assert.equal(answer.selectedRoot, resolve(fx.worktree))
  assert.equal(answer.source.matchedBy, 'exact', 'separator and case differences resolve to the same root')
})

test('the shared Antigravity ledger reader plugs in unchanged against this repo vendored core', async (t) => {
  let mcpUpstream = null
  try {
    mcpUpstream = findMcpUpstream()
  } catch {
    mcpUpstream = null
  }
  if (mcpUpstream === null || !existsSync(VENDOR_ROOT)) {
    t.skip('the read-only Antigravity checkout or the vendored core is not present (set SW_MCP_UPSTREAM_DIR)')
    return
  }
  const { createRecordReader } = await import(pathToFileURL(join(mcpUpstream, 'mcp', 'shared', 'ledger-reading.mjs')).href)
  const fx = ledgerFixture()
  t.after(fx.cleanup)
  const reader = createRecordReader({ vendorRoot: VENDOR_ROOT, aliveOf: async () => null })
  const items = buildWorkspaceItems([{ path: fx.worktree, title: 'Worktree' }])
  const snapshot = await panelSnapshot({ items, workspaceId: items[0].workspaceId, reader })
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.frame.workspaceRoot, resolve(fx.main))
  assert.equal(snapshot.frame.reading.state, 'records')
  assert.equal(snapshot.frame.reading.nodes.n1.title, 'ledger node')
  assert.equal(snapshot.frame.sessions.alive, null, 'a host that cannot say which sessions are alive reads as null, never as empty')
})
