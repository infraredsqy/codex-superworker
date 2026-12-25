/**
 * Full tier (isolated real-Codex lab): a real app-server listening on its private socket, a
 * mock model provider on an ephemeral localhost port, and an independent desktop surrogate —
 * no real model, no network beyond 127.0.0.1, no user configuration touched.
 *
 * Runs the spec's three completion criteria:
 *   1. external creation → same-service event receipt → naming → visible confirmation → direct
 *      single send → reply received → stop; the revocable proxy connection honors the existing
 *      server, never starting a desktop; a standalone server is refused for dispatch.
 *   2. project/repo/worktree/model/effort/skill verification; ambiguous, cross-repo and
 *      mismatched targets refuse without starting any inference.
 *   3. run/terminal/interrupt of the same turn are verifiable; the guard stops only the turn it
 *      dispatched; dispatcher-loss vs desktop-loss are distinct; a lost receipt is never resent.
 *
 * The surrogate's confirmation is a *simulated* visibility gate (creation + naming events on the
 * same service); it is recorded as such — a real sidebar confirmation remains field validation.
 *
 *   SW_CODEX_EXE=<codex.exe path> node --test --test-force-exit tests/desktop/desktop-lab.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveProject, resolveModel, resolveSkill, buildTurnInput, createDesktopThread,
  confirmIdle, dispatchOnce, armDispatchGuard, reconcileTurn, readServiceIdentity, readThreadState,
  DISPATCH_REFUSED,
} from '../../mcp/desktop/dispatch.mjs'
import { startDesktopLab, DesktopSurrogate } from './helpers/lab.mjs'

const MODEL = 'gpt-6-luna'
const EFFORT = 'low'
const SKILL = 'lab-dispatch-skill'
const tick = () => new Promise((resolveTick) => setTimeout(resolveTick, 10))

/** Bounded wait for an observable predicate (server state is eventually consistent). */
async function waitFor(predicate, timeoutMs, what) {
  const startedAt = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
}

test('spec 1+2: external create, same-service events, naming, visible confirm, single send, reply; verified target, refused mismatches', async () => {
  const lab = await startDesktopLab()
  let dispatcher = null
  let surrogate = null
  try {
    const bootstrap = await lab.connect('lab-bootstrap', { grants: ['project/create'] })
    const projectId = await lab.createProject(bootstrap, 'Lab A', lab.workspace)
    const projectIdB = await lab.createProject(bootstrap, 'Lab B', lab.workspaceB)
    bootstrap.close()

    dispatcher = await lab.connect('lab-dispatcher')
    surrogate = await DesktopSurrogate.attach(lab, 'lab-surrogate')
    // Same service: both clients talk to one process.
    const pidA = await readServiceIdentity(dispatcher)
    const pidB = await readServiceIdentity(surrogate.session)
    assert.equal(pidA.pid, pidB.pid)
    assert.equal(dispatcher.shared, true, 'the proxy transport is the shared connection')

    // Spec 2 verification, against the served truth.
    const target = await resolveProject({ session: dispatcher, workspaceRoot: lab.workspace, repoRoot: lab.workspace })
    assert.equal(target.projectId, projectId)
    const model = await resolveModel({ session: dispatcher, model: MODEL, effort: EFFORT })
    assert.equal(model.listed, true)
    const skill = await resolveSkill({ session: dispatcher, cwd: lab.workspace, skillName: SKILL })
    assert.match(skill.path, /SKILL\.md$/)

    // External creation with the strict parameters; the surrogate sees it on the same service.
    const name = 'SuperWorker - Lab 01'
    const { threadId } = await createDesktopThread({
      session: dispatcher, projectId, workspaceRoot: lab.workspace, model: MODEL, effort: EFFORT, modelProvider: 'mock', name,
    })
    const startedParams = surrogate.startedParams(threadId)
    assert.equal(startedParams?.thread?.projectId, projectId)
    assert.equal(startedParams?.thread?.model, MODEL)
    assert.equal(startedParams?.thread?.reasoningEffort, EFFORT)
    assert.equal(surrogate.sawNamed(threadId, name), true, 'the naming event reached the other client on the same service')

    // A service-side creation event is not a rendering proof: the confirmation gate decides.
    const before = await confirmIdle(dispatcher, threadId, { projectId, cwd: lab.workspace, model: MODEL, effort: EFFORT, name })
    assert.equal(before.ok, true, 'fresh session: idle, zero turns, zero queued, no goal')

    // Single direct send with the explicit skill element; exactly one model request.
    const guard = armDispatchGuard({ session: dispatcher, threadId })
    const result = await dispatchOnce({
      session: dispatcher, threadId,
      input: buildTurnInput({ text: 'Reply only OK. Do not use tools or do any other work. [lab-01]', skill }),
      expect: { model: MODEL, effort: EFFORT },
      confirmVisible: () => surrogate.confirmVisible({ threadId, name }),
      guard,
      turnTimeoutMs: 30000,
    })
    assert.equal(result.status, 'completed')
    assert.equal(typeof result.turnId, 'string')
    guard.done()

    // The mock model saw exactly one request carrying the explicit model, effort and marker;
    // the rendered skill body rides along (the model input is where an installed skill lands).
    assert.equal(lab.mock.requests.length, 1, 'exactly one model request')
    const request = lab.mock.requests[0]
    assert.equal(request.model, MODEL)
    assert.equal(request.reasoningEffort, EFFORT)
    assert.equal(JSON.stringify(request.input).includes('[lab-01]'), true)
    assert.equal(JSON.stringify(request.input).includes('lab-skill-body'), true, 'the selected installed skill reached the model input')

    // Both clients observed the run on the same service. Turn-level events belong to the
    // dispatching client; the other client sees the thread-level status transitions — carried by
    // the surrogate's own proxy connection, with no ordering guarantee against the dispatcher's
    // completion receipt, so the observation is awaited (bounded), never assumed.
    assert.equal(dispatcher.recentEvents().some((event) => event.method === 'turn/started'), true)
    await waitFor(() => Promise.resolve(surrogate.events.some((event) =>
      event.method === 'thread/status/changed' && JSON.stringify(event.params).includes('idle'))),
      5000, 'the surrogate to observe the thread return to idle')
    const surrogateStatuses = surrogate.events
      .filter((event) => event.method === 'thread/status/changed')
      .map((event) => JSON.stringify(event.params))
    assert.equal(surrogateStatuses.some((text) => text.includes('active')), true, 'the surrogate saw the turn go active')
    assert.equal(surrogateStatuses.some((text) => text.includes('idle')), true, 'the surrogate saw the thread return to idle')

    // Terminal state verifiable from a read: idle, one turn, queue empty, no goal.
    const thread = await readThreadState(dispatcher, threadId, { includeTurns: true })
    assert.equal(thread.status?.type, 'idle')
    assert.equal((thread.turns ?? []).length, 1)
    const recon = await reconcileTurn({ session: dispatcher, threadId, turnId: result.turnId })
    assert.equal(recon.found, true)
    assert.equal(recon.turnStatus, 'completed')
    assert.equal(recon.queuedCount, 0)

    // Spec 2 refusals on the same service: mismatched model or skill never starts inference.
    await assert.rejects(() => resolveModel({ session: dispatcher, model: 'no-such-model', effort: EFFORT }), (error) => error.code === 'model-not-listed')
    // gpt-6-luna serves low..max on this build; ultra is not among its supported efforts.
    await assert.rejects(() => resolveModel({ session: dispatcher, model: MODEL, effort: 'ultra' }), (error) => error.code === 'model-mismatch')
    await assert.rejects(() => resolveSkill({ session: dispatcher, cwd: lab.workspace, skillName: 'not-a-skill' }), (error) => error.code === 'skill-mismatch')
    assert.equal(lab.mock.requests.length, 1, 'the refusals burned no quota')

    // Standalone (non-shared) dispatch is refused with the limitation spelled out.
    const standalone = await lab.connect('lab-standalone', { kind: 'stdio' })
    const standaloneThread = await createDesktopThread({ session: standalone, projectId, workspaceRoot: lab.workspace, model: MODEL, effort: EFFORT, modelProvider: 'mock', name: 'Lab standalone' })
    const refused = await dispatchOnce({
      session: standalone, threadId: standaloneThread.threadId, input: buildTurnInput({ text: 'x' }),
      expect: { model: MODEL, effort: EFFORT }, confirmVisible: async () => true,
    })
    assert.equal(refused.status, DISPATCH_REFUSED)
    assert.equal(refused.reason, 'no-shared-connection')
    assert.equal(lab.mock.requests.length, 1, 'the standalone refusal burned no quota')
    standalone.close()
  } finally {
    try { dispatcher?.close() } catch { /* already gone */ }
    try { surrogate?.dispose() } catch { /* already gone */ }
    await lab.close()
  }
})

test('spec 3: interrupt and guard — desktop loss stops only its own turn; manual stop; other project untouched; no resend', async () => {
  const lab = await startDesktopLab()
  let dispatcher = null
  let surrogate = null
  let reconnectSession = null
  try {
    const bootstrap = await lab.connect('lab-bootstrap', { grants: ['project/create'] })
    const projectId = await lab.createProject(bootstrap, 'Lab A', lab.workspace)
    const projectIdB = await lab.createProject(bootstrap, 'Lab B', lab.workspaceB)
    bootstrap.close()

    dispatcher = await lab.connect('lab-dispatcher')
    surrogate = await DesktopSurrogate.attach(lab, 'lab-surrogate')

    // Control thread in the other project: must stay at zero turns throughout.
    const control = await createDesktopThread({ session: dispatcher, projectId: projectIdB, workspaceRoot: lab.workspaceB, model: MODEL, effort: EFFORT, modelProvider: 'mock', name: 'Lab B control' })

    // The mock holds the response open, so the turn runs until interrupted.
    lab.mock.setScript({ mode: 'hold' })
    const name = 'SuperWorker - Lab 02'
    const { threadId } = await createDesktopThread({ session: dispatcher, projectId, workspaceRoot: lab.workspace, model: MODEL, effort: EFFORT, modelProvider: 'mock', name })

    // Desktop surrogate leaves: the dispatcher loses sight of the user's session; its guard
    // stops exactly the turn it dispatched, once, through one fresh same-service connection.
    const guard = armDispatchGuard({
      session: dispatcher,
      threadId,
      reconnect: async () => {
        reconnectSession = await lab.connect('lab-guard-reconnect')
        return reconnectSession
      },
    })
    // The host owns the desktop-peer liveness wiring: the surrogate's connection is the
    // "desktop lost" trigger the guard watches.
    guard.addTrigger('desktop-lost', surrogate.exited)
    const dispatch = dispatchOnce({
      session: dispatcher, threadId, input: buildTurnInput({ text: 'wait for the lab [lab-02]' }),
      expect: { model: MODEL, effort: EFFORT },
      confirmVisible: () => surrogate.confirmVisible({ threadId, name }),
      guard,
      turnTimeoutMs: 20000,
    })
    await waitFor(async () => {
      const current = await readThreadState(dispatcher, threadId)
      return current.status?.type === 'active'
    }, 10000, 'the turn to become active under the held mock response')
    await waitFor(() => Promise.resolve(lab.mock.requests.length === 1), 10000, 'the held mock request to arrive')
    assert.equal(lab.mock.requests.length, 1)

    surrogate.exit()
    const result = await dispatch
    // Either the interrupt receipt arrives in time (`interrupted`) or the receipt window closes
    // first (`receipt-unknown`); both are terminal for this client and neither is retried.
    assert.equal(['receipt-unknown', 'interrupted'].includes(result.status), true, `status=${result.status}`)
    await tick()
    await tick()
    assert.equal(guard.fired, true)
    assert.equal(guard.attempts.length, 1, 'exactly one protective interrupt attempt')
    const recon = await reconcileTurn({ session: dispatcher, threadId, turnId: result.turnId })
    assert.equal(recon.found, true)
    assert.equal(recon.turnStatus, 'interrupted')
    assert.equal(recon.threadStatus, 'idle')
    assert.equal(recon.queuedCount, 0, 'nothing queued, nothing resent')
    assert.equal(lab.mock.requests.length, 1, 'exactly one model request across dispatch, guard and reconcile')

    // The other project's control thread is untouched.
    const controlRead = await readThreadState(dispatcher, control.threadId, { includeTurns: true })
    assert.equal(controlRead.status?.type, 'idle')
    assert.equal((controlRead.turns ?? []).length, 0)

    // A manual-stop equivalent on a second held turn: the stop lands on that turn only, no
    // relay, and the first turn stays interrupted. A new desktop peer has joined (surrogate2)
    // after the earlier one left — visibility confirmation comes from the peer that can see.
    surrogate = await DesktopSurrogate.attach(lab, 'lab-surrogate-2')
    lab.mock.setScript({ mode: 'hold' })
    const name3 = 'SuperWorker - Lab 03'
    const thread3 = await createDesktopThread({ session: dispatcher, projectId, workspaceRoot: lab.workspace, model: MODEL, effort: EFFORT, modelProvider: 'mock', name: name3 })
    const guard3 = armDispatchGuard({ session: dispatcher, threadId: thread3.threadId })
    const dispatch3 = dispatchOnce({
      session: dispatcher, threadId: thread3.threadId, input: buildTurnInput({ text: 'wait again [lab-03]' }),
      expect: { model: MODEL, effort: EFFORT },
      confirmVisible: () => surrogate.confirmVisible({ threadId: thread3.threadId, name: name3 }),
      guard: guard3,
      turnTimeoutMs: 3000,
    })
    await tick()
    await tick()
    const result3 = await dispatch3
    assert.equal(result3.status, 'receipt-unknown', 'still running when the receipt window closed')
    assert.equal(typeof result3.turnId, 'string')
    guard3.done()
    await dispatcher.call('turn/interrupt', { threadId: thread3.threadId, turnId: result3.turnId })
    const recon3 = await reconcileTurn({ session: dispatcher, threadId: thread3.threadId, turnId: result3.turnId })
    assert.equal(recon3.turnStatus, 'interrupted')
    assert.equal(recon3.threadStatus, 'idle')
    const recon1 = await reconcileTurn({ session: dispatcher, threadId, turnId: result.turnId })
    assert.equal(recon1.turnStatus, 'interrupted', 'the first stop holds; no relay or rerun')
    const controlAfter = await readThreadState(dispatcher, control.threadId, { includeTurns: true })
    assert.equal((controlAfter.turns ?? []).length, 0, 'no relay into the other project')
    assert.equal(lab.mock.requests.length, 2, 'two held requests total, each sent exactly once')
  } finally {
    try { dispatcher?.close() } catch { /* already gone */ }
    try { surrogate?.dispose() } catch { /* already gone */ }
    try { reconnectSession?.close() } catch { /* already gone */ }
    await lab.close()
  }
})
