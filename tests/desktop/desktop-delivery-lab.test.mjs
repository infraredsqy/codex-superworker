/**
 * Full tier (isolated real-Codex lab): the desktop delivery against a real shared app-server,
 * a mock model and an independent desktop surrogate — no real model, no network beyond
 * 127.0.0.1, no user configuration touched, everything inside the temp lab.
 *
 * Locks the executor's contract:
 * - create + send with a bound project/worktree/model/effort/skill; the skill body and the node
 *   materials reach the model input;
 * - exactly one model request; after the send, disconnecting the dispatching end AND the desktop
 *   surrogate interrupts nothing — the host keeps running, nothing is resent, and a fresh client
 *   reconnects to the SAME service and identifies the original task by project/thread/turn;
 * - manual stop interrupts only that turn, no relay into other projects, model mismatches burn
 *   no quota, and no shadow delivery ledger is written under `.superworker/`.
 *
 *   SW_CODEX_EXE=<codex.exe> node --test --test-force-exit tests/desktop/desktop-delivery-lab.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createDesktopExecutor, deliveryThreadName } from '../../mcp/desktop/executor.mjs'
import { createDesktopThread } from '../../mcp/desktop/dispatch.mjs'
import { startDesktopLab, DesktopSurrogate, closeLabQuietly } from './helpers/lab.mjs'

const MODEL = 'gpt-6-luna'
const EFFORT = 'low'
const SKILL = 'lab-dispatch-skill'
const NODE = 'node-1'
const CYCLE = 'demo'
const PROMPT = '/sw-conduct node-1 [pipeline]\n[node spec: lab-spec-marker]\n'

function gitInit(cwd) {
  const result = spawnSync('git', ['init'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  if (result.status !== 0) throw new Error(`git init failed: ${result.stderr || result.stdout}`)
}

function executorFor(lab, overrides = {}) {
  return createDesktopExecutor({
    workspaceRoot: lab.workspace,
    connect: () => lab.connect('codex-superworker-desktop-delivery'),
    skillName: SKILL,
    skillPluginId: null,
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

test('concurrent deliveries bind to the project created by a separate desktop client', async () => {
  const lab = await startDesktopLab()
  let observer
  try {
    gitInit(lab.workspace)
    observer = await lab.connect('desktop-project-owner', { grants: ['project/create'] })
    assert.deepEqual((await observer.call('project/list', {})).data, [])
    // Simulate Electron's reuse of a local folder in its single-instance project manager.
    let registration
    const openProject = root => registration ??= lab.createProject(observer, 'ws-a', root)
    const opened = await Promise.all(['a', 'b'].map(node => executorFor(lab, { openProject }).dispatch({
      ...deliveryRequest(), node, prompt: PROMPT.replace(NODE, node),
    })))
    await lab.mock.whenRequests(2)
    const projects = (await observer.call('project/list', {})).data
    assert.equal(projects.length, 1)
    assert.equal(projects[0].name, 'ws-a')
    const { data } = await observer.call('thread/list', { projectId: projects[0].id, useStateDbOnly: true })
    assert.deepEqual(data.map(thread => thread.id).sort(), opened.map(receipt => receipt.sessionId).sort())
    assert.equal(lab.mock.requests.length, 2)
  } finally {
    observer?.close()
    await closeLabQuietly(lab)
  }
})

test('dispatch sends one turn with the bound skill and node materials, and the host finishes after both clients disconnect', async () => {
  const lab = await startDesktopLab()
  gitInit(lab.workspace)
  let surrogate = null
  let fresh = null
  try {
    const bootstrap = await lab.connect('delivery-bootstrap', { grants: ['project/create'] })
    const projectId = await lab.createProject(bootstrap, 'Delivery A', lab.workspace)
    await bootstrap.close()
    const executor = executorFor(lab)
    surrogate = await DesktopSurrogate.attach(lab, 'delivery-surrogate')

    lab.mock.setScript({ mode: 'hold' })
    const receipt = await executor.dispatch(deliveryRequest())
    assert.equal(receipt.host, 'codex')
    const threadId = receipt.sessionId
    const turnId = receipt.turnId
    assert.equal(typeof threadId, 'string')
    assert.equal(typeof turnId, 'string')
    assert.equal(existsSync(join(lab.workspace, '.superworker', 'meta', 'desktop-delivery')), false, 'no shadow delivery ledger')

    const expectedName = deliveryThreadName(NODE, '')
    if (!surrogate.sawStarted(threadId)) {
      await surrogate.session.waitEvent('thread/started', { predicate: (params) => params.thread?.id === threadId })
    }
    if (!surrogate.sawNamed(threadId, expectedName)) {
      await surrogate.session.waitEvent('thread/name/updated', { predicate: (params) => params.threadId === threadId })
    }
    assert.equal(surrogate.sawNamed(threadId, expectedName), true)

    // Both the dispatching client and desktop surrogate disconnect; the host keeps running.
    surrogate.dispose()
    surrogate = null
    await lab.mock.whenRequests(1)
    const request = lab.mock.requests[0]
    assert.equal(request.model, MODEL)
    assert.equal(request.reasoningEffort, EFFORT)
    const inputText = JSON.stringify(request.input)
    assert.ok(inputText.includes('/sw-conduct node-1 [pipeline]'), 'the engine launch prompt rides verbatim')
    assert.ok(inputText.includes('lab-spec-marker'), 'the node materials are in the execution context')
    assert.ok(inputText.includes('lab-skill-body'), 'the installed skill body reached the model input')
    assert.equal(inputText.includes('delivery token'), false, 'no Codex-only delivery token rides the prompt')
    assert.equal(lab.mock.requests.length, 1, 'exactly one model request across the delivery')

    fresh = await lab.connect('fresh-reconciler')
    const idle = fresh.waitEvent('thread/status/changed', {
      predicate: (params) => params.threadId === threadId && params.status?.type === 'idle',
    })
    lab.mock.releaseAll('OK')
    await idle
    const thread = await fresh.call('thread/read', { threadId, includeTurns: true })
    assert.equal(thread.thread.status?.type, 'idle')
    assert.equal(thread.thread.projectId, projectId)
    assert.equal(thread.thread.cwd?.toLowerCase(), lab.workspace.toLowerCase())
    assert.equal(thread.thread.model, MODEL)
    assert.equal((thread.thread.turns ?? []).length, 1)
    assert.equal(thread.thread.turns[0].id, turnId)
    assert.equal(thread.thread.turns[0].status, 'completed')
  } finally {
    try { surrogate?.dispose() } catch { /* already gone */ }
    try { fresh?.close() } catch { /* already gone */ }
    await closeLabQuietly(lab)
  }
})

test('dispatch allows omitted model and effort, and refuses invalid explicit selections without burning quota', async () => {
  const lab = await startDesktopLab()
  gitInit(lab.workspace)
  let stopper = null
  let controlClient = null
  try {
    const bootstrap = await lab.connect('delivery-bootstrap', { grants: ['project/create'] })
    await lab.createProject(bootstrap, 'Delivery B', lab.workspace)
    const controlProject = await lab.createProject(bootstrap, 'Delivery Control', lab.workspaceB)
    await bootstrap.close()
    controlClient = await lab.connect('delivery-control')
    const control = await createDesktopThread({
      session: controlClient, projectId: controlProject, workspaceRoot: lab.workspaceB, model: MODEL, effort: EFFORT, name: 'Delivery B control',
    })

    const executor = executorFor(lab)
    await assert.rejects(() => executor.dispatch({ ...deliveryRequest(), model: 'no-such-model' }), /desktop-dispatch-refused model-not-listed/)
    await assert.rejects(() => executor.dispatch({ ...deliveryRequest(), effort: 'ultra' }), /desktop-dispatch-refused model-mismatch/)
    assert.equal(lab.mock.requests.length, 0, 'the refusals burned no quota')

    // Hold the model response so the turn keeps running after dispatch.
    lab.mock.setScript({ mode: 'hold' })
    const receipt = await executor.dispatch(deliveryRequest())
    const threadId = receipt.sessionId
    await lab.mock.whenRequests(1)
    assert.equal(lab.mock.requests.length, 1)

    stopper = await lab.connect('manual-stop')
    const idleSeen = stopper.waitEvent('thread/status/changed', {
      predicate: (params) => params.threadId === threadId && params.status?.type === 'idle',
      timeoutMs: 15000,
    })
    await stopper.call('turn/interrupt', { threadId, turnId: receipt.turnId })
    const stopped = await idleSeen
    assert.equal(stopped.status?.type, 'idle')
    const stoppedRead = await stopper.call('thread/read', { threadId, includeTurns: true })
    assert.equal(stoppedRead.thread.turns[0].status, 'interrupted')
    await stopper.close()
    stopper = null
    assert.equal(lab.mock.requests.length, 1, 'no resend after the stop')

    const controlAfter = await controlClient.call('thread/read', { threadId: control.threadId, includeTurns: true })
    assert.equal(controlAfter.thread.status?.type, 'idle')
    assert.equal((controlAfter.thread.turns ?? []).length, 0, 'no relay into the other project')
    lab.mock.releaseAll('stopped')

    // Omitting model and effort inherits Codex defaults cleanly without refusing.
    lab.mock.setScript({ mode: 'reply', text: 'default-ok' })
    const second = await executorFor(lab).dispatch({
      host: 'codex', cycle: CYCLE, node: 'node-2', prompt: PROMPT.replace(NODE, 'node-2'),
    })
    assert.equal(typeof second.sessionId, 'string')
    assert.equal(typeof second.turnId, 'string')
    assert.notEqual(second.turnId, receipt.turnId)
    await lab.mock.whenRequests(2)
    assert.equal(lab.mock.requests.length, 2)
    assert.equal(existsSync(join(lab.workspace, '.superworker', 'meta', 'desktop-delivery')), false, 'no shadow delivery ledger')
  } finally {
    try { stopper?.close() } catch { /* already gone */ }
    try { controlClient?.close() } catch { /* already gone */ }
    await closeLabQuietly(lab)
  }
})
