/**
 * Ledger-mapping tier for mcp/panel/reading.mjs: a temporary REAL git repository with a ledger and
 * one linked worktree beside it (system temp, removed with the test) proves the published snapshot
 * reads a linked worktree at its main repository's records while the display path stays the
 * worktree, and that the facade's answers read byte-for-byte the same facts as the Antigravity
 * upstream's own reader over the same vendored engine — the sync stays behavioral, not just
 * byte-identical. The fast tier (`reading.test.mjs`) locks the shapes and the reading states.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_VENDOR_ROOT, panelSnapshot } from '../../mcp/panel/reading.mjs'
import { findMcpUpstream } from '../helpers/upstream.mjs'

/** One git command, windowless and quick; the fixture owns its lifetime. */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** A real main repository whose ledger names its nodes, with one linked worktree carrying none. */
function ledgerFixture() {
  const base = mkdtempSync(join(tmpdir(), 'sw-reading-ledger-'))
  const main = join(base, 'main')
  const worktree = join(base, 'wt')
  mkdirSync(main, { recursive: true })
  git(main, ['init', '-b', 'main'])
  git(main, ['config', 'user.email', 'reading@example.test'])
  git(main, ['config', 'user.name', 'reading-test'])
  writeFileSync(join(main, 'README.md'), 'main tree\n', 'utf8')
  git(main, ['add', 'README.md'])
  git(main, ['commit', '-m', 'init', '--allow-empty'])
  git(main, ['worktree', 'add', '-b', 'reading-wt', worktree])
  mkdirSync(join(main, '.superworker', 'signals', 'p10'), { recursive: true })
  mkdirSync(join(main, '.superworker', 'issues'), { recursive: true })
  writeFileSync(join(main, '.superworker', 'ideas.json'), JSON.stringify({ nodes: {
    m1: { id: 'm1', title: 'main ledger node', status: 'completed', dependencies: [] },
  } }), 'utf8')
  writeFileSync(join(main, '.superworker', 'state.json'), JSON.stringify({ cycles: [
    { id: 'c1', title: 'mapped cycle', holding: [{ id: 'm1', since: '2026-01-01T00:00:00Z' }] },
  ] }), 'utf8')
  writeFileSync(join(main, '.superworker', 'instructions.json'), JSON.stringify({ instructions: [] }), 'utf8')
  writeFileSync(join(main, '.superworker', 'issues', 'issues.json'), JSON.stringify({ issues: {} }), 'utf8')
  writeFileSync(join(main, '.superworker', 'sparks.json'), JSON.stringify({ sparks: {} }), 'utf8')
  writeFileSync(join(main, '.superworker', 'signals', 'p10', 'm1.json'), '{"status":"completed"}', 'utf8')
  return { base, main, worktree, cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 3 }) }
}

const itemsOf = (...roots) => roots.map((root) => ({ workspaceId: resolve(root), title: root.split(/[\\/]/).pop(), path: resolve(root), sessionIds: [] }))

test('a linked worktree keeps its display path and the frame reads the main repository ledger', async (t) => {
  const fx = ledgerFixture()
  t.after(fx.cleanup)
  const items = itemsOf(fx.main, fx.worktree)
  const fromWorktree = await panelSnapshot({ workspaceId: resolve(fx.worktree), items })
  assert.equal(fromWorktree.ok, true)
  assert.equal(fromWorktree.workspaceId, resolve(fx.worktree), 'the pick stays the worktree')
  assert.equal(fromWorktree.frame.workspaceRoot, resolve(fx.main), 'the read goes to the main repository ledger')
  assert.equal(fromWorktree.frame.reading.state, 'records')
  assert.equal(fromWorktree.frame.reading.nodes.m1.title, 'main ledger node')
  assert.deepEqual({ ...fromWorktree.frame.sessions.tickets }, { m1: 'completed' }, 'the session side rides the same canonical root')

  const fromMain = await panelSnapshot({ workspaceId: resolve(fx.main), items })
  assert.equal(fromMain.frame.workspaceRoot, resolve(fx.main), 'the main root reads the same ledger in place')
  assert.deepEqual(fromMain.frame.reading.nodes, fromWorktree.frame.reading.nodes, 'both picks see one business reality')
})

test('switching picks reads each workspace on its own, with no content leaking across', async (t) => {
  const fx = ledgerFixture()
  t.after(fx.cleanup)
  const other = mkdtempSync(join(tmpdir(), 'sw-reading-other-'))
  t.after(() => rmSync(other, { recursive: true, force: true, maxRetries: 3 }))
  mkdirSync(join(other, '.superworker'), { recursive: true })
  writeFileSync(join(other, '.superworker', 'ideas.json'), JSON.stringify({ nodes: {
    o1: { id: 'o1', title: 'other workspace node', status: 'todo' },
  } }), 'utf8')
  writeFileSync(join(other, '.superworker', 'state.json'), JSON.stringify({ cycles: [] }), 'utf8')
  const items = itemsOf(fx.main, other)

  const mainFirst = await panelSnapshot({ workspaceId: resolve(fx.main), items })
  const otherRead = await panelSnapshot({ workspaceId: resolve(other), items })
  const mainAgain = await panelSnapshot({ workspaceId: resolve(fx.main), items })
  assert.equal(mainFirst.frame.workspaceRoot, resolve(fx.main))
  assert.equal(otherRead.frame.workspaceRoot, resolve(other), 'each pick reads its own root')
  assert.equal(otherRead.frame.reading.nodes.o1.title, 'other workspace node')
  assert.equal(mainAgain.frame.reading.nodes.o1, undefined, 'the other workspace stays out of the main frame')
  assert.equal(mainAgain.frame.reading.nodes.m1.title, 'main ledger node')
  assert.deepEqual(mainAgain.frame.reading.nodes, mainFirst.frame.reading.nodes, 'the same workspace reads stable across switches')
})

test('the Antigravity upstream reader answers the same facts over the same vendored engine', async (t) => {
  let mcpUpstream = null
  try {
    mcpUpstream = findMcpUpstream()
  } catch {
    mcpUpstream = null
  }
  if (mcpUpstream === null) {
    t.skip('the read-only Antigravity checkout is not present (set SW_MCP_UPSTREAM_DIR)')
    return
  }
  const { createRecordReader } = await import(pathToFileURL(join(mcpUpstream, 'mcp', 'shared', 'ledger-reading.mjs')).href)
  const upstream = createRecordReader({ vendorRoot: DEFAULT_VENDOR_ROOT })
  const fx = ledgerFixture()
  t.after(fx.cleanup)
  const upstreamReading = await upstream.reading(fx.main)
  const upstreamSessions = await upstream.sessions(fx.main)
  const { frame } = await panelSnapshot({ workspaceId: resolve(fx.main), items: itemsOf(fx.main) })
  assert.deepEqual(frame.reading.sources, upstreamReading.sources, 'the per-source outcomes agree')
  assert.deepEqual(frame.reading.nodes, upstreamReading.nodes, 'the node tables agree field for field')
  assert.deepEqual(frame.reading.cycles, upstreamReading.cycles)
  assert.deepEqual(frame.reading.instructions, upstreamReading.instructions)
  assert.deepEqual(frame.reading.issues, upstreamReading.issues)
  assert.deepEqual(frame.reading.sparks, upstreamReading.sparks)
  assert.equal(frame.reading.poolWeights !== null, true)
  assert.deepEqual(frame.sessions.tickets, upstreamSessions.tickets, 'the session side agrees')
  assert.equal(frame.sessions.alive, null)
  assert.equal(upstreamSessions.alive, null, 'both readers answer unknown liveness the same way')
})
