/**
 * Full tier (isolated real-Codex lab): the desktop delivery against a real shared app-server,
 * a mock model and an independent desktop surrogate — no real model, no network beyond
 * 127.0.0.1, no user configuration touched, everything inside the temp lab.
 *
 * Locks the spec's delivery criteria at the executor level:
 * - create + send with a bound project/worktree/model/effort/skill; the skill body and the node
 *   materials reach the model input (a pure slash text would not carry them);
 * - exactly one model request; after the send, disconnecting the dispatching end AND the desktop
 *   surrogate interrupts nothing — the host keeps running, nothing is resent, and a fresh client
 *   reconnects to the SAME service and identifies the original task by project/thread/turn;
 * - the manual-stop equivalent: the turn is interrupted, no relay, no resend, the delivery
 *   record never claims a user stop, the other project's control thread stays at zero turns
 *   (no relay), and mismatches burn no quota;
 * - restart continuity: a fresh executor instance (new process stand-in) completes the send from
 *   the on-disk record; a duplicate create refuses on the existing record.
 *
 *   SW_CODEX_EXE=<codex.exe> node --test --test-force-exit tests/desktop/desktop-delivery-lab.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createDesktopExecutor, deliveryRecordPathOf, readDeliveryRecord } from '../../mcp/desktop/executor.mjs'
import { createDesktopThread } from '../../mcp/desktop/dispatch.mjs'
import { startDesktopLab, DesktopSurrogate, closeLabQuietly } from './helpers/lab.mjs'

const MODEL = 'gpt-6-luna'
const EFFORT = 'low'
const SKILL = 'lab-dispatch-skill'
const NODE = 'node-1'
const CYCLE = 'demo'
const PROMPT = '/sw-conduct node-1 [pipeline]\n[node spec: lab-spec-marker]\n'

/** A real temp git repo (the association check is a filesystem judgement): plain `git init`. */
function gitInit(cwd) {
  const result = spawnSync('git', ['init'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  if (result.status !== 0) throw new Error(`git init failed: ${result.stderr || result.stdout}`)
}

function executorFor(lab, overrides = {}) {
  return createDesktopExecutor({
    workspaceRoot: lab.workspace,
    exe: lab.exe,
    sockPath: lab.sockPath,
    codexHome: lab.codexHome,
    env: lab.env,
    skillName: SKILL,
    skillPluginId: null,
    broadcastTimeoutMs: 8000,
    ...overrides,
  })
}

const deliveryRequest = () => ({
  host: 'codex',
  cycle: CYCLE,
  node: NODE,
  model: MODEL,
  effort: EFFORT,
  prompt: PROMPT,
})

test('spec 1+3: bound create, visible send, one model request carrying skill body and node materials; after dispatch-end and desktop loss the host runs on and a fresh client re-identifies the task', async () => {
  const lab = await startDesktopLab()
  gitInit(lab.workspace)
  let surrogate = null
  try {
    const bootstrap = await lab.connect('delivery-bootstrap', { grants: ['project/create'] })
    await lab.createProject(bootstrap, 'Delivery A', lab.workspace)
    await bootstrap.close()
    const executor = executorFor(lab)
    surrogate = await DesktopSurrogate.attach(lab, 'delivery-surrogate')

    // Create: the verified, named chat; the record lands with the broadcast observed.
    const receipt = await executor.dispatch(deliveryRequest())
    assert.equal(receipt.host, 'codex')
    const threadId = receipt.sessionId
    const record = readDeliveryRecord(lab.workspace, NODE)
    assert.equal(record.status, 'created-pending-visible')
    assert.equal(record.broadcastObserved, true, 'the shared service broadcast creation and naming')
    assert.equal(record.model, MODEL)
    assert.equal(record.effort, EFFORT)
    assert.equal(record.skill.name, SKILL)
    assert.equal(record.prompt, null, 'no turn text exists at create time; the fingerprint lands with the send')
    assert.equal(lab.mock.requests.length, 0, 'no model request at create time')

    // A duplicate create refuses on the existing record (one node carries one delivery).
    await assert.rejects(() => executor.dispatch(deliveryRequest()), (error) => /desktop-dispatch-refused delivery-record-exists/.test(error.message))
    assert.equal(lab.mock.requests.length, 0)

    // Send: after the simulated visible confirmation, exactly one turn starts.
    const confirmed = await surrogate.confirmVisible({ threadId, name: record.threadName })
    assert.equal(confirmed, true, 'the surrogate saw the creation and naming events (simulated visibility)')
    const sent = await executor.sendDelivery({ node: NODE, cycle: CYCLE, visible: true })
    assert.equal(sent.alreadySent, false)
    assert.equal(typeof sent.turnId, 'string')
    const sentRecord = readDeliveryRecord(lab.workspace, NODE)
    assert.equal(sentRecord.status, 'sent')
    assert.equal(sentRecord.turnId, sent.turnId)

    // The delivery is out: the dispatching end is already closed (the executor closes its own
    // session after the send) and the desktop surrogate leaves too. The host keeps running —
    // the mock answers, the turn completes, and nothing is ever resent.
    surrogate.dispose()
    surrogate = null
    await lab.mock.whenRequests(1)
    const request = lab.mock.requests[0]
    assert.equal(request.model, MODEL)
    assert.equal(request.reasoningEffort, EFFORT)
    const inputText = JSON.stringify(request.input)
    assert.ok(inputText.includes('/sw-conduct node-1 [pipeline]'), 'the engine launch prompt rides verbatim')
    assert.ok(inputText.includes('lab-spec-marker'), 'the node materials are in the execution context')
    assert.ok(inputText.includes('lab-skill-body'), 'the installed skill body reached the model input (not a bare slash text)')
    const tokenMatch = /delivery token: ([0-9a-f]{48})/.exec(inputText)
    assert.notEqual(tokenMatch, null, 'the delivery token rides the single turn')
    assert.equal(lab.mock.requests.length, 1, 'exactly one model request across the whole delivery')

    // A fresh client reconnects to the SAME service and identifies the original task by
    // project, thread and turn content.
    const fresh = await lab.connect('fresh-reconciler')
    const thread = await fresh.call('thread/read', { threadId, includeTurns: true })
    assert.equal(thread.thread.status?.type, 'idle')
    assert.equal(thread.thread.projectId, record.projectId)
    assert.equal(thread.thread.cwd?.toLowerCase(), lab.workspace.toLowerCase())
    assert.equal(thread.thread.model, MODEL)
    assert.equal((thread.thread.turns ?? []).length, 1)
    assert.equal(thread.thread.turns[0].status, 'completed')
    assert.ok(JSON.stringify(thread.thread.turns[0]).includes('delivery token'), 'the turn items carry this delivery\'s input')
    fresh.close()
    // A second send answers already-sent: no resend.
    const again = await executor.sendDelivery({ node: NODE, cycle: CYCLE, visible: true })
    assert.equal(again.alreadySent, true)
    assert.equal(lab.mock.requests.length, 1)
  } finally {
    try { surrogate?.dispose() } catch { /* already gone */ }
    await closeLabQuietly(lab)
  }
})

test('spec 3+4: manual stop interrupts the turn without relay or resend; the record never claims a user stop; restart completes the send; mismatches burn no quota', async () => {
  const lab = await startDesktopLab()
  gitInit(lab.workspace)
  let surrogate = null
  let stopper = null
  let controlClient = null
  try {
    const bootstrap = await lab.connect('delivery-bootstrap', { grants: ['project/create'] })
    await lab.createProject(bootstrap, 'Delivery B', lab.workspace)
    const controlProject = await lab.createProject(bootstrap, 'Delivery Control', lab.workspaceB)
    await bootstrap.close()
    // A control thread in the OTHER project: the delivery path installs no guard, so the honest
    // isolation reading is the thread itself — it must stay at zero turns throughout the stop.
    controlClient = await lab.connect('delivery-control')
    const control = await createDesktopThread({ session: controlClient, projectId: controlProject, workspaceRoot: lab.workspaceB, model: MODEL, effort: EFFORT, name: 'Delivery B control' })
    // Mismatches first: wrong model, unsupported effort and wrong skill refuse with zero requests.
    const executor = executorFor(lab)
    surrogate = await DesktopSurrogate.attach(lab, 'delivery-surrogate')
    await assert.rejects(() => executor.dispatch({ ...deliveryRequest(), model: 'no-such-model' }), (error) => /desktop-dispatch-refused model-not-listed/.test(error.message))
    await assert.rejects(() => executor.dispatch({ ...deliveryRequest(), effort: 'ultra' }), (error) => /desktop-dispatch-refused model-mismatch/.test(error.message))
    const wrongSkill = executorFor(lab, { skillName: 'not-a-skill' })
    await assert.rejects(() => wrongSkill.dispatch(deliveryRequest()), (error) => /desktop-dispatch-refused skill-mismatch/.test(error.message))
    assert.equal(lab.mock.requests.length, 0, 'the refusals burned no quota')

    // Create + send, then hold the model response so the turn keeps running.
    lab.mock.setScript({ mode: 'hold' })
    const receipt = await executor.dispatch(deliveryRequest())
    const threadId = receipt.sessionId
    const sent = await executor.sendDelivery({ node: NODE, cycle: CYCLE, visible: true })
    assert.equal(sent.alreadySent, false)
    await lab.mock.whenRequests(1)
    assert.equal(lab.mock.requests.length, 1)

    // The manual-stop equivalent: a second same-service client interrupts exactly this turn.
    stopper = await lab.connect('manual-stop')
    const idleSeen = stopper.waitEvent('thread/status/changed', {
      predicate: (params) => JSON.stringify(params).includes('idle'),
      timeoutMs: 15000,
    })
    await stopper.call('turn/interrupt', { threadId, turnId: sent.turnId })
    const stopped = await idleSeen
    assert.equal(JSON.stringify(stopped).includes('idle'), true)
    const stoppedRead = await stopper.call('thread/read', { threadId, includeTurns: true })
    assert.equal(stoppedRead.thread.turns[0].status, 'interrupted')
    await stopper.close()
    stopper = null
    assert.equal(lab.mock.requests.length, 1, 'no resend after the stop')
    // No relay: the other project's control thread is untouched — still idle, zero turns.
    const controlAfter = await controlClient.call('thread/read', { threadId: control.threadId, includeTurns: true })
    assert.equal(controlAfter.thread.status?.type, 'idle')
    assert.equal((controlAfter.thread.turns ?? []).length, 0, 'no relay into the other project')

    // The record says sent — and nothing in it claims a user stopped the task: an interrupted
    // state alone (stop, crash or service exit) is pending check, never a verdict.
    const recordAfterStop = JSON.parse(readFileSync(deliveryRecordPathOf(lab.workspace, NODE), 'utf8'))
    assert.equal(recordAfterStop.status, 'sent')
    assert.equal(recordAfterStop.settled, undefined)
    assert.equal('userStopped' in recordAfterStop, false)
    // A second send is refused as already-sent: no resend, no relay.
    const again = await executor.sendDelivery({ node: NODE, cycle: CYCLE, visible: true })
    assert.equal(again.alreadySent, true)
    assert.equal(lab.mock.requests.length, 1)
    // The released mock would answer nothing further: nothing new appears.
    lab.mock.releaseAll('stopped')
    await lab.mock.whenRequests(1)
    assert.equal(lab.mock.requests.length, 1, 'the stopped delivery never runs again')

    // Restart continuity: a fresh executor instance (a stand-in for a restarted entry process)
    // reads the same on-disk record; a duplicate create refuses on it; a fresh full delivery
    // then completes end to end through the new instance.
    const freshExecutor = executorFor(lab)
    await assert.rejects(() => freshExecutor.dispatch(deliveryRequest()), (error) => /desktop-dispatch-refused delivery-record-exists/.test(error.message))
    rmSync(deliveryRecordPathOf(lab.workspace, NODE))
    lab.mock.setScript({ mode: 'reply', text: 'restart-ok' })
    await freshExecutor.dispatch(deliveryRequest())
    const sent2 = await freshExecutor.sendDelivery({ node: NODE, cycle: CYCLE, visible: true })
    assert.equal(sent2.alreadySent, false)
    assert.equal(readDeliveryRecord(lab.workspace, NODE).status, 'sent')
    assert.notEqual(sent2.turnId, sent.turnId)
    await lab.mock.whenRequests(2)
    assert.equal(lab.mock.requests.length, 2)
    assert.ok(JSON.stringify(lab.mock.requests[1].input).includes('delivery token'), 'the fresh delivery carries its own token')
  } finally {
    try { surrogate?.dispose() } catch { /* already gone */ }
    try { stopper?.close() } catch { /* already gone */ }
    try { controlClient?.close() } catch { /* already gone */ }
    await closeLabQuietly(lab)
  }
})
