/**
 * Fast tier: the desktop dispatch protocol against the in-process fake app-server. Locks the
 * gate decisions without spawning anything: workspace/repo/worktree association, project
 * resolution (unique / ambiguous / stale / cross-repo), explicit model+effort (no substitution),
 * explicit installed skill, the single-send dispatch gate (shared connection, visible
 * confirmation, unchanged target, exactly one turn/start, never resend on a lost receipt), the
 * exit guard (exactly one interrupt for exactly the dispatched turn, other projects untouched,
 * reconnect path, disarm on terminal), and read-only reconciliation.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import {
  verifyWorktreeAssociation, resolveProject, resolveModel, resolveSkill, buildTurnInput,
  createDesktopThread, confirmIdle, dispatchOnce, armDispatchGuard, reconcileTurn, readServiceIdentity,
  DISPATCH_REFUSED, RECEIPT_UNKNOWN,
} from '../../mcp/desktop/dispatch.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeProject, fakeModel, fakeSkill } from './helpers/fake-app-server.mjs'

const CODEX_HOME = join(tmpdir(), 'swd-dispatch-home')
const tick = () => new Promise((resolveTick) => setImmediate(resolveTick))

// Fast-tier fixtures live in the system temp; the tests own them, so they leave with the tests.
const cleanupPaths = []
function trackWs(path) {
  cleanupPaths.push(resolve(path))
  return path
}
process.on('exit', () => {
  for (const path of cleanupPaths) {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 2 }) } catch { /* best effort */ }
  }
})

/** A real temp layout for the filesystem-level association checks (no git subprocess). */
function associationFixture() {
  const root = mkdtempSync(join(tmpdir(), 'swd-assoc-'))
  const repo = join(root, 'repo')
  const worktree = join(root, 'wt')
  const otherRepo = join(root, 'other')
  const otherWorktree = join(root, 'other-wt')
  const plain = join(root, 'plain')
  mkdirSync(join(repo, '.git', 'worktrees', 'wt1'), { recursive: true })
  mkdirSync(worktree, { recursive: true })
  mkdirSync(join(otherRepo, '.git'), { recursive: true })
  mkdirSync(otherWorktree, { recursive: true })
  mkdirSync(plain, { recursive: true })
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt1')}\n`, 'utf8')
  writeFileSync(join(otherWorktree, '.git'), `gitdir: ${join(otherRepo, '.git', 'worktrees', 'x')}\n`, 'utf8')
  return { root, repo, worktree, otherRepo, otherWorktree, plain, cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
}

test('worktree association: root and linked worktree allowed, unlinked/cross-repo/stale refused', () => {
  const fx = associationFixture()
  try {
    assert.deepEqual(verifyWorktreeAssociation({ workspaceRoot: fx.repo, repoRoot: fx.repo }), { ok: true, association: 'root', reason: 'workspace is the repository root' })
    const linked = verifyWorktreeAssociation({ workspaceRoot: fx.worktree, repoRoot: fx.repo })
    assert.equal(linked.ok, true)
    assert.equal(linked.association, 'worktree')
    assert.equal(verifyWorktreeAssociation({ workspaceRoot: fx.plain, repoRoot: fx.repo }).ok, false, 'a plain directory is not a workspace of this repo')
    const cross = verifyWorktreeAssociation({ workspaceRoot: fx.otherWorktree, repoRoot: fx.repo })
    assert.equal(cross.ok, false, "another repository's worktree is refused")
    assert.match(cross.reason, /outside/)
    const staleGitdir = join(fx.root, 'stale-wt')
    mkdirSync(staleGitdir, { recursive: true })
    writeFileSync(join(staleGitdir, '.git'), `gitdir: ${join(fx.repo, '.git', 'worktrees', 'gone')}\n`, 'utf8')
    const stale = verifyWorktreeAssociation({ workspaceRoot: staleGitdir, repoRoot: fx.repo })
    assert.equal(stale.ok, false, 'a worktree pointer to a vanished gitdir is stale')
    assert.match(stale.reason, /stale worktree/)
    assert.equal(verifyWorktreeAssociation({ workspaceRoot: join(fx.root, 'nope'), repoRoot: fx.repo }).ok, false)
  } finally {
    fx.cleanup()
  }
})

function makeServer({ workspace, workspaceB } = {}) {
  const ws = workspace ?? join(tmpdir(), `swd-ws-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const wsB = workspaceB ?? `${ws}${sep}..${sep}${'b'}`
  return createFakeAppServer({
    codexHome: CODEX_HOME,
    projects: [
      fakeProject({ id: 'proj-main', name: 'Main', roots: [ws] }),
      fakeProject({ id: 'proj-b', name: 'B', roots: [wsB] }),
    ],
    models: [
      fakeModel({ id: 'gpt-6-luna', efforts: ['low', 'medium'] }),
      fakeModel({ id: 'hidden-6', hidden: true }),
      fakeModel({ id: 'low-only', efforts: ['low'] }),
    ],
    skillsByCwd: {
      [ws]: [
        fakeSkill({ name: 'ns:skill', path: join(ws, 'skill.md') }),
        fakeSkill({ name: 'ns:disabled', path: join(ws, 'off.md'), enabled: false }),
      ],
    },
  })
}

async function connected(server, connectOptions = {}) {
  return connectDesktopSession({
    transport: server.createTransport({ kind: 'proxy', shared: true }),
    clientName: 'dispatch-test',
    expectedCodexHome: CODEX_HOME,
    ...connectOptions,
  })
}

test('service identity reads a process id for same-service checks', async () => {
  const server = makeServer()
  const session = await connected(server)
  const identity = await readServiceIdentity(session)
  assert.equal(identity.pid, 4242)
  await session.close()
})

test('project resolution: unique match, ambiguous refusal, no-match refusal, stale-root refusal', async () => {
  const ws = join(tmpdir(), `swd-proj-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const repo = ws
  const server = makeServer({ workspace: ws, workspaceB: join(ws, 'b') })
  const session = await connected(server)
  const match = await resolveProject({ session, workspaceRoot: ws, repoRoot: repo })
  assert.equal(match.projectId, 'proj-main')
  assert.equal(match.association.association, 'root')

  const ambiguous = createFakeAppServer({
    codexHome: CODEX_HOME,
    projects: [fakeProject({ id: 'p1', name: 'One', roots: [ws] }), fakeProject({ id: 'p2', name: 'Two', roots: [ws] })],
    models: [fakeModel({ id: 'gpt-6-luna' })],
  })
  const session2 = await connected(ambiguous)
  await assert.rejects(
    () => resolveProject({ session: session2, workspaceRoot: ws, repoRoot: repo }),
    (error) => error.code === 'ambiguous-project',
  )
  await session2.close()

  const empty = createFakeAppServer({ codexHome: CODEX_HOME, projects: [], models: [fakeModel({ id: 'gpt-6-luna' })] })
  const session3 = await connected(empty)
  await assert.rejects(
    () => resolveProject({ session: session3, workspaceRoot: ws, repoRoot: repo }),
    (error) => error.code === 'no-project' && /never auto-create/.test(error.message),
  )
  await session3.close()

  rmSync(ws, { recursive: true, force: true, maxRetries: 3 })
  // A vanished workspace is caught first by the association gate (the workspace itself is gone);
  // `stale-project-root` covers a matched project root that dies while the workspace lives.
  await assert.rejects(
    () => resolveProject({ session, workspaceRoot: ws, repoRoot: repo }),
    (error) => error.code === 'workspace-association' && /does not exist/.test(error.message),
  )
  await session.close()
})

test('model resolution: listed+effort ok; not-listed, hidden, unsupported effort all refuse without substitution', async () => {
  const server = makeServer()
  const session = await connected(server)
  const ok = await resolveModel({ session, model: 'gpt-6-luna', effort: 'low' })
  assert.deepEqual({ model: ok.model, effort: ok.effort, listed: ok.listed }, { model: 'gpt-6-luna', effort: 'low', listed: true })
  await assert.rejects(() => resolveModel({ session, model: 'nope-9', effort: 'low' }), (error) => error.code === 'model-not-listed')
  const unlisted = await resolveModel({ session, model: 'nope-9', effort: 'low', allowUnlisted: true })
  assert.equal(unlisted.listed, false)
  await assert.rejects(() => resolveModel({ session, model: 'hidden-6', effort: 'low' }), (error) => error.code === 'model-mismatch' && /hidden/.test(error.message))
  await assert.rejects(() => resolveModel({ session, model: 'low-only', effort: 'xhigh' }), (error) => error.code === 'model-mismatch' && /does not list effort/.test(error.message))
  await session.close()
})

test('skill resolution: exact enabled installed match; disabled/unknown/missing-file refuse', async () => {
  const ws = join(tmpdir(), `swd-skill-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const skillPath = join(ws, 'skill.md')
  writeFileSync(skillPath, 'body', 'utf8')
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const skill = await resolveSkill({ session, cwd: ws, skillName: 'ns:skill' })
  assert.equal(skill.path, skillPath)
  await assert.rejects(() => resolveSkill({ session, cwd: ws, skillName: 'ns:absent' }), (error) => error.code === 'skill-mismatch')
  await assert.rejects(() => resolveSkill({ session, cwd: ws, skillName: 'ns:disabled' }), (error) => error.code === 'skill-mismatch' && /not enabled/.test(error.message))
  await assert.rejects(() => resolveSkill({ session, cwd: ws, skillName: 'ns:skill', pluginId: 'other@x' }), (error) => error.code === 'skill-mismatch')
  rmSync(skillPath, { force: true, maxRetries: 3 })
  await assert.rejects(() => resolveSkill({ session, cwd: ws, skillName: 'ns:skill' }), (error) => error.code === 'skill-mismatch' && /missing file/.test(error.message))
  await session.close()
})

test('turn input: one text item, one explicit skill element; empty text refused', () => {
  const input = buildTurnInput({ text: 'go', skill: { name: 'ns:skill', path: 'C:/x' } })
  assert.deepEqual(input, [{ type: 'text', text: 'go', text_elements: [] }, { type: 'skill', name: 'ns:skill', path: 'C:/x' }])
  assert.deepEqual(buildTurnInput({ text: 'go' }), [{ type: 'text', text: 'go', text_elements: [] }])
  assert.throws(() => buildTurnInput({ text: '  ' }), (error) => error.code === 'bad-input')
  assert.throws(() => buildTurnInput({ text: 'go', skill: { name: 'x' } }), (error) => error.code === 'bad-input')
})

test('thread creation uses the strict parameters and pins model+effort via settings/update', async () => {
  const ws = join(tmpdir(), `swd-create-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({
    session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'SuperWorker - Lab 01',
  })
  assert.equal(typeof threadId, 'string')
  assert.equal(server.server.requestCounts.get('thread/name/set'), 1)
  assert.equal(server.server.requestCounts.get('thread/settings/update'), 1)
  const startRequest = server.server.received.find((message) => message.method === 'thread/start')
  assert.deepEqual(startRequest.params, {
    projectId: 'proj-main',
    cwd: ws,
    model: 'gpt-6-luna',
    modelProvider: 'mock',
    approvalPolicy: 'never',
    sandbox: 'read-only',
    ephemeral: false,
    allowProviderModelFallback: false,
    config: { model_reasoning_effort: 'low' },
  })
  const state = server.threadState(threadId)
  assert.equal(state.model, 'gpt-6-luna')
  assert.equal(state.reasoningEffort, 'low')
  assert.equal(state.name, 'SuperWorker - Lab 01')
  await session.close()
})

test('workspace delivery fails closed when the host returns a different permission or reviewer', async () => {
  const policy = { type: 'workspaceWrite', networkAccess: false, writableRoots: [] }
  for (const mismatch of [
    { sandbox: { type: 'dangerFullAccess' } }, { sandbox: { type: 'readOnly' } },
    { sandbox: { ...policy, networkAccess: true } }, { sandbox: { ...policy, writableRoots: [tmpdir()] } },
    { activePermissionProfile: null }, { approvalPolicy: 'never' }, { approvalsReviewer: 'auto_review' },
  ]) {
    const session = { async call(method) {
      assert.equal(method, 'thread/start')
      return { thread: { id: 'sample', projectId: 'p' }, model: 'm', activePermissionProfile: { id: ':workspace' },
        approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: policy, ...mismatch }
    } }
    await assert.rejects(createDesktopThread({
      session, projectId: 'p', workspaceRoot: join(tmpdir(), 'checkout'), model: 'm', effort: 'low',
      name: 'Check the returned permission', workspaceDelivery: true,
    }), { code: 'permission-mismatch' })
  }
})

test('confirmIdle: zero turns passes; a turn, queued item, goal, model drift or name drift fails the gate', async () => {
  const ws = join(tmpdir(), `swd-idle-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({ session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T' })
  const expect = { projectId: 'proj-main', cwd: ws, model: 'gpt-6-luna', effort: 'low', name: 'T' }
  assert.equal((await confirmIdle(session, threadId, expect)).ok, true)
  await session.call('turn/start', { threadId, input: [{ type: 'text', text: 'x', text_elements: [] }] })
  server.finishRunningTurn(threadId, { status: 'completed' })
  const afterTurn = await confirmIdle(session, threadId, expect)
  assert.equal(afterTurn.ok, false)
  assert.match(afterTurn.reason, /already carries 1 turn/)
  const state = server.threadState(threadId)
  state.turns.length = 0
  state.status = { type: 'idle' }
  state.queue.push({ id: 'q1' })
  const queued = await confirmIdle(session, threadId, expect)
  assert.equal(queued.ok, false)
  assert.match(queued.reason, /queued item/)
  state.queue.length = 0
  state.model = 'other-6'
  const drifted = await confirmIdle(session, threadId, expect)
  assert.equal(drifted.ok, false)
  assert.match(drifted.reason, /model/)
  state.model = 'gpt-6-luna'
  state.name = 'renamed'
  const renamed = await confirmIdle(session, threadId, expect)
  assert.equal(renamed.ok, false)
  assert.match(renamed.reason, /name/)
  await session.close()
})

test('dispatchOnce refuses a standalone server before sending anything, and demands a visible-confirmation gate', async () => {
  const ws = join(tmpdir(), `swd-gate-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const server = makeServer({ workspace: ws })
  const standalone = await connectDesktopSession({
    transport: server.createTransport({ kind: 'stdio', shared: false }),
    clientName: 'standalone-test',
    expectedCodexHome: CODEX_HOME,
  })
  const { threadId } = await createDesktopThread({ session: standalone, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T' })
  const refused1 = await dispatchOnce({ session: standalone, threadId, input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' } })
  assert.equal(refused1.status, DISPATCH_REFUSED)
  assert.equal(refused1.reason, 'no-shared-connection')
  assert.match(refused1.detail.notice, /standalone/)
  assert.equal(server.server.requestCounts.get('turn/start'), undefined, 'nothing was sent on a standalone server')
  await standalone.close()

  const shared = await connected(server)
  await createDesktopThread({ session: shared, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T2' })
  const refused2 = await dispatchOnce({ session: shared, threadId: 'thread-2', input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' } })
  assert.equal(refused2.status, DISPATCH_REFUSED)
  assert.equal(refused2.reason, 'visible-confirmation-required')
  const refused3 = await dispatchOnce({ session: shared, threadId: 'thread-2', input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' }, confirmVisible: async () => false })
  assert.equal(refused3.status, DISPATCH_REFUSED)
  assert.equal(refused3.reason, 'visible-confirmation-missing')
  assert.equal(server.server.requestCounts.get('turn/start'), undefined, 'the gates hold: still nothing sent')
  await shared.close()
})

test('dispatchOnce: the gate rechecks the target and refuses on drift; a happy dispatch sends exactly one turn/start', async () => {
  const ws = join(tmpdir(), `swd-once-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({ session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T' })
  const expect = { model: 'gpt-6-luna', effort: 'low' }
  // Target drift after "visibility": the gate rechecks and refuses.
  server.threadState(threadId).model = 'other-6'
  const refused = await dispatchOnce({ session, threadId, input: buildTurnInput({ text: 'x' }), expect, confirmVisible: async () => true })
  assert.equal(refused.status, DISPATCH_REFUSED)
  assert.equal(refused.reason, 'target-changed')
  assert.equal(server.server.requestCounts.get('turn/start'), undefined)
  // Restore, then dispatch: exactly one send, one completion.
  server.threadState(threadId).model = 'gpt-6-luna'
  const pending = dispatchOnce({ session, threadId, input: buildTurnInput({ text: 'hello [marker]' }), expect, confirmVisible: async () => true, turnTimeoutMs: 2000 })
  await tick()
  await tick()
  server.finishRunningTurn(threadId, { status: 'completed', text: 'OK' })
  const result = await pending
  assert.equal(result.status, 'completed')
  assert.equal(result.turnId, 'turn-1')
  assert.equal(server.server.requestCounts.get('turn/start'), 1)
  const sent = server.server.received.find((message) => message.method === 'turn/start')
  assert.equal(JSON.stringify(sent.params.input).includes('[marker]'), true)
  await session.close()
})

test('a lost completion receipt is never retried: receipt-unknown, no second send, guard stays armed', async () => {
  const ws = join(tmpdir(), `swd-receipt-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({ session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T' })
  // One guard for the whole story: armed before dispatch, bound to the turn id, still armed
  // across the lost receipt, then firing exactly once when the connection is lost.
  const reconnects = []
  const guard = armDispatchGuard({
    session,
    threadId,
    reconnect: async () => {
      const reconnected = await connected(server)
      reconnects.push(reconnected)
      return reconnected
    },
  })
  const result = await dispatchOnce({
    session, threadId, input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' },
    confirmVisible: async () => true, guard, turnTimeoutMs: 150,
  })
  assert.equal(result.status, RECEIPT_UNKNOWN)
  assert.equal(result.turnId, 'turn-1')
  assert.equal(server.server.requestCounts.get('turn/start'), 1, 'exactly one send')
  await tick()
  await tick()
  assert.equal(server.server.requestCounts.get('turn/start'), 1, 'still exactly one send after the lost receipt')
  assert.equal(guard.fired, false, 'the guard stays armed across a lost receipt')
  assert.equal(result.detail.guardArmed, true)
  const recon = await reconcileTurn({ session, threadId, turnId: 'turn-1' })
  assert.equal(recon.found, true)
  assert.equal(recon.turnStatus, 'inProgress')
  assert.equal(recon.queuedCount, 0)
  // The guard fires once on the connection loss, opening exactly one fresh same-service
  // connection for its single interrupt attempt.
  session.close()
  await tick()
  await tick()
  assert.equal(server.threadState(threadId).turns[0].status, 'interrupted', 'the close trigger interrupted the turn')
  assert.equal(server.server.requestCounts.get('turn/interrupt'), 1)
  assert.equal(guard.fired, true)
  assert.equal(guard.attempts.length, 1)
  assert.equal(guard.attempts[0].via, 'reconnect')
  assert.equal(reconnects.length, 1)
  for (const reconnected of reconnects) reconnected.close()
})

test('the exit guard interrupts exactly the dispatched turn through one reconnect, leaving the other project untouched', async () => {
  const ws = join(tmpdir(), `swd-guard-${Math.random().toString(16).slice(2, 8)}`)
  const wsB = join(ws, '..', 'proj-b-ws')
  mkdirSync(trackWs(ws), { recursive: true })
  mkdirSync(trackWs(wsB), { recursive: true })
  const server = makeServer({ workspace: ws, workspaceB: wsB })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({ session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T' })
  const controlThread = await createDesktopThread({ session, projectId: 'proj-b', workspaceRoot: wsB, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'Control' })
  const reconnects = []
  const guard = armDispatchGuard({
    session,
    threadId,
    reconnect: async () => {
      const reconnected = await connected(server)
      reconnects.push(reconnected)
      return reconnected
    },
  })
  const pending = dispatchOnce({
    session, threadId, input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' },
    confirmVisible: async () => true, guard, turnTimeoutMs: 2000,
  })
  await tick()
  session.close()
  const result = await pending
  assert.equal(result.status, RECEIPT_UNKNOWN)
  await tick()
  await tick()
  assert.equal(guard.fired, true)
  assert.equal(guard.attempts.length, 1)
  assert.equal(guard.attempts[0].via, 'reconnect')
  assert.equal(reconnects.length, 1, 'exactly one reconnect was opened')
  for (const reconnected of reconnects) reconnected.close()
  assert.equal(server.threadState(threadId).turns[0].status, 'interrupted', 'the dispatched turn was interrupted')
  const interrupts = server.server.received.filter((message) => message.method === 'turn/interrupt')
  assert.equal(interrupts.length, 1)
  assert.equal(interrupts[0].params.threadId, threadId)
  assert.equal(interrupts[0].params.turnId, 'turn-1')
  const control = server.threadState(controlThread.threadId)
  assert.equal(control.turns.length, 0, 'the other project\'s thread stayed untouched')
  assert.equal(server.server.requestCounts.get('turn/start'), 1, 'no resend')
})

test('the guard\'s watched-peer trigger interrupts via the live session; after a terminal receipt nothing fires', async () => {
  const ws = join(tmpdir(), `swd-peer-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({ session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T' })
  const exitHolder = {}
  const guard = armDispatchGuard({ session, threadId })
  guard.addTrigger('desktop-lost', new Promise((resolveExit) => { exitHolder.resolve = resolveExit }))
  const pending = dispatchOnce({
    session, threadId, input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' },
    confirmVisible: async () => true, guard, turnTimeoutMs: 15000,
  })
  await tick()
  await tick()
  exitHolder.resolve()
  const result = await pending
  // The watched peer (the desktop stand-in) vanished: the guard interrupts via the still-live
  // session, and because the receipt then arrives, the dispatch resolves as `interrupted` —
  // one send, one stop, and the dispatcher knows the terminal state.
  assert.equal(result.status, 'interrupted')
  assert.equal(result.turnId, 'turn-1')
  await tick()
  assert.equal(server.threadState(threadId).turns[0].status, 'interrupted')
  assert.equal(guard.attempts[0].via, 'primary-session')
  assert.equal(guard.attempts[0].reason, 'desktop-lost')
  // After the interrupt the guard is spent: another trigger fires nothing.
  const interruptsBefore = server.server.requestCounts.get('turn/interrupt')
  exitHolder.resolve()
  await tick()
  assert.equal(server.server.requestCounts.get('turn/interrupt'), interruptsBefore)

  // Disarmed guard: a terminal receipt means triggers are inert.
  const session2 = await connected(server)
  const second = await createDesktopThread({ session: session2, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T2' })
  const guard2 = armDispatchGuard({ session: session2, threadId: second.threadId })
  const pending2 = dispatchOnce({
    session: session2, threadId: second.threadId, input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' },
    confirmVisible: async () => true, guard: guard2,
  })
  await tick()
  server.finishRunningTurn(second.threadId, { status: 'completed', text: 'OK' })
  const done = await pending2
  assert.equal(done.status, 'completed')
  assert.equal(guard2.fired, false)
  const closesBefore = server.server.requestCounts.get('turn/interrupt')
  session2.close()
  await tick()
  await tick()
  assert.equal(server.server.requestCounts.get('turn/interrupt'), closesBefore, 'a disarmed guard never fires')
})

test('reconcileTurn reports found and missing turns read-only', async () => {
  const ws = join(tmpdir(), `swd-recon-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({ session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T' })
  const missing = await reconcileTurn({ session, threadId, turnId: 'turn-1' })
  assert.equal(missing.found, false)
  assert.equal(missing.turnStatus, 'unknown')
  assert.equal(missing.turnCount, 0)
  const pending = dispatchOnce({ session, threadId, input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' }, confirmVisible: async () => true })
  await tick()
  server.finishRunningTurn(threadId, { status: 'completed', text: 'OK' })
  await pending
  const found = await reconcileTurn({ session, threadId, turnId: 'turn-1' })
  assert.equal(found.found, true)
  assert.equal(found.turnStatus, 'completed')
  assert.equal(found.threadStatus, 'idle')
  const sends = server.server.requestCounts.get('turn/start')
  await reconcileTurn({ session, threadId, turnId: 'turn-1' })
  assert.equal(server.server.requestCounts.get('turn/start'), sends, 'reconciliation never sends')
  await session.close()
})

test('the guard audit tells the truth inside the turn/start receipt window: sent, id unconfirmed', async () => {
  const ws = join(tmpdir(), `swd-pending-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({ session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T' })
  // The dispatch path marks the guard the instant turn/start is on the wire; a trigger landing
  // before the id is confirmed is recorded as exactly that — never as "nothing dispatched".
  const holder = {}
  const guard = armDispatchGuard({ session, threadId })
  guard.markPending()
  guard.addTrigger('test-trigger', new Promise((resolveTrigger) => { holder.resolve = resolveTrigger }))
  holder.resolve()
  await tick()
  assert.equal(guard.fired, true)
  assert.equal(guard.attempts.length, 1)
  assert.equal(guard.attempts[0].via, 'none')
  assert.match(guard.attempts[0].error, /turn\/start sent, id unconfirmed/)
  assert.match(guard.attempts[0].error, /reconcile by threadId/)
  assert.equal(server.server.requestCounts.get('turn/interrupt'), undefined, 'no confirmed id, no blind interrupt')
  session.close()
})

test('a failed turn/start submission returns receipt-unknown instead of throwing: nothing resent, guard audit honest', async () => {
  const ws = join(tmpdir(), `swd-sendfail-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })

  // The connection drops exactly at turn/start: confirmIdle's four reads still answer, the
  // submission itself never does — the request may or may not have been processed, so the
  // lost-receipt contract (not an exception) is the only honest terminal state.
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({ session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T' })
  const guard = armDispatchGuard({ session, threadId })
  // Request slots already spent: initialize is free, creation spent 3 (start/name/settings);
  // confirmIdle spends 4 more (read/turns/queue/goal) — so slot 7 is turn/start itself, and
  // exactly there the fake drops the connection instead of answering.
  server.server.dropConnectionAfter = 7
  const dropped = await dispatchOnce({
    session, threadId, input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' },
    confirmVisible: async () => true, guard, turnTimeoutMs: 2000,
  })
  assert.equal(dropped.status, RECEIPT_UNKNOWN, 'the send failure comes back as a terminal state, not a thrown exception')
  assert.equal(dropped.turnId, undefined)
  assert.match(dropped.detail.notice, /nothing resent/)
  assert.match(dropped.detail.notice, /reconcile by threadId/)
  assert.equal(server.server.requestCounts.get('turn/start'), 1, 'exactly one turn/start line went out')
  await tick()
  await tick()
  assert.equal(server.server.requestCounts.get('turn/start'), 1, 'no resend after the failed submission')
  // The transport death fired the guard inside the receipt window; the audit says exactly that.
  assert.equal(guard.fired, true)
  assert.equal(guard.attempts.length, 1)
  assert.equal(guard.attempts[0].via, 'none')
  assert.match(guard.attempts[0].error, /turn\/start sent, id unconfirmed/)

  // Same failure without a dead transport (submission ignored, never answered): the guard the
  // caller armed stays armed and unfired — dispatchOnce itself disarms nothing here.
  const server2 = makeServer({ workspace: ws })
  const session2 = await connected(server2)
  const second = await createDesktopThread({ session: session2, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'T2' })
  const guard2 = armDispatchGuard({ session: session2, threadId: second.threadId })
  server2.server.ignoreMethods.add('turn/start')
  const timedOut = await dispatchOnce({
    session: session2, threadId: second.threadId, input: buildTurnInput({ text: 'x' }), expect: { model: 'gpt-6-luna', effort: 'low' },
    confirmVisible: async () => true, guard: guard2, turnTimeoutMs: 150,
  })
  assert.equal(timedOut.status, RECEIPT_UNKNOWN)
  assert.match(timedOut.detail.notice, /nothing resent/)
  assert.equal(timedOut.detail.guardArmed, true)
  assert.equal(guard2.fired, false, 'the guard stays armed across a failed submission')
  assert.equal(guard2.armed, true)
  assert.equal(server2.server.requestCounts.get('turn/start'), 1, 'exactly one send, no resend')
  await tick()
  await tick()
  assert.equal(server2.server.requestCounts.get('turn/start'), 1)
  session.close()
  session2.close()
})
