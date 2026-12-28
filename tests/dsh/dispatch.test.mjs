// The dispatch adapter's acceptance paths, driven end to end against the isolated door double:
// probe confirmation, the single open, every refusal before the wire and every honest outcome on
// it — offline, stale record, identity change, ambiguity, missing/unknown selection, refusal
// envelopes, abnormal answers, timeouts and lost receipts — with the no-resend line and the audit
// trail held everywhere. Isolated: temp homes and workspaces only, no real door, no real model.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDshDispatch, defaultDshDeps } from '../../mcp/dsh/dsh-dispatch.mjs'
import { doorRequest } from '../../mcp/dsh/loopback-door.mjs'
import { createHostsProbe } from '../../mcp/hosts-probe.mjs'
import { createDshDoorDouble, deadPid, doorRecord, mintToken, writeDoorFile } from './helpers/door-double.mjs'

/** The rig: one temp root, one workspace with a record tree, one door double, both door files, one adapter. */
async function rig(t, { double: doubleOpts = {}, files = 'both', audit = true, timeouts = { health: 1000, models: 1000, open: 600 }, openMaxBytes } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sw-dsh-dispatch-'))
  const workspace = join(root, 'ws')
  mkdirSync(join(workspace, '.superworker'), { recursive: true })
  const legacy = join(root, 'legacy')
  const unified = join(root, 'unified')
  const door = createDshDoorDouble(doubleOpts)
  const port = await door.listen()
  const record = { pid: process.pid, port, token: door.token, profile: doubleOpts.profile ?? 'test' }
  if (files === 'both' || files === 'legacy') await writeDoorFile(legacy, doorRecord({ spelling: 'legacy', ...record }))
  if (files === 'both' || files === 'unified') await writeDoorFile(unified, doorRecord({ spelling: 'unified', ...record }))
  const auditFile = join(root, 'audit.jsonl')
  const adapter = createDshDispatch({
    ...defaultDshDeps(),
    // An open-only byte ceiling: the other roads keep their generous cap, so only the receipt is squeezed.
    ...(openMaxBytes === undefined ? {} : { request: (call) => doorRequest({ ...call, ...(call.path === '/open' ? { maxBytes: openMaxBytes } : {}) }) }),
  }, {
    env: { SW_DSH_DOORS_DIR: legacy, SW_DOORS_DIR: unified },
    homeDir: root,
    ...(audit ? { auditFile } : {}),
    healthTimeoutMs: timeouts.health,
    modelsTimeoutMs: timeouts.models,
    openTimeoutMs: timeouts.open,
  })
  t.after(() => {
    awaitDoorClose(door)
    rmSync(root, { recursive: true, force: true })
  })
  return { root, workspace, legacy, unified, door, adapter, auditFile, port, token: door.token }
}

function awaitDoorClose(door) {
  return door.close()
}

/** A closed port: bound, read, released — the address nothing listens on any more. */
async function closedPort() {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  server.closeAllConnections()
  return port
}

const goodSelection = { model: 'deepseek/deepseek-chat', effort: 'medium' }

test('probe: the confirmed door reads back with its own facts and no open ever rides a probe', async (t) => {
  const { adapter, door, workspace } = await rig(t)
  const probe = await adapter.probe()
  assert.equal(probe.ok, true)
  assert.equal(probe.door.pid, process.pid)
  assert.equal(probe.door.port, door.state.port)
  assert.equal(probe.health.host, 'dsh')
  assert.equal(probe.health.requireExplicitModel, true)
  assert.equal(probe.health.defaultModel, 'deepseek/deepseek-chat')
  assert.equal(door.state.openCount, 0, 'a probe opens nothing')
  const pre = await adapter.preflight({ cwd: workspace, ...goodSelection })
  assert.equal(pre.ok, true)
  assert.equal(pre.wouldOpen, true)
  assert.deepEqual(pre.unconfirmed, [])
  assert.equal(door.state.openCount, 0, 'a rehearsal opens nothing')
})

test('success: exactly one open, the full task with model and bound effort, one unique session receipt that claims nothing settled', async (t) => {
  const { adapter, door, workspace, auditFile } = await rig(t)
  const prompt = '修复 tests/foo.test.mjs 的失败用例并复跑\n第二步：写交接单。'
  const verdict = await adapter.dispatch({ cwd: workspace, prompt, cycle: 'demo', node: 'alpha', role: 'execute', ...goodSelection })
  assert.equal(verdict.outcome, 'opened')
  assert.equal(verdict.ok, true)
  assert.match(verdict.receipt.sessionId, /^session-/)
  assert.equal(verdict.receipt.settled, false, 'the receipt is an acceptance receipt, not a settlement')
  assert.ok(!JSON.stringify(verdict.receipt).includes('completed'), 'the receipt claims nothing completed')
  assert.equal(door.state.openCount, 1, 'one dispatch, one open request — no internal retry')
  assert.equal(door.state.mintedCount, 1)
  const received = door.state.opens[0]
  assert.equal(received.cwd, workspace)
  assert.equal(received.prompt, prompt)
  assert.equal(received.model, 'deepseek/deepseek-chat')
  assert.equal(received.effort, 'medium')
  assert.equal(door.state.healthCount, 1, 'one health probe per dispatch')
  assert.equal(door.state.modelsCount, 1, 'one catalog read for a named model')
  // The second dispatch mints its own, different session: ids are unique per open.
  const second = await adapter.dispatch({ cwd: workspace, prompt: 'second task', ...goodSelection })
  assert.equal(second.outcome, 'opened')
  assert.notEqual(second.receipt.sessionId, verdict.receipt.sessionId)
  assert.equal(door.state.mintedCount, 2)
  // The audit trail holds both, spells the outcome, and never spells the token.
  const auditText = readFileSync(auditFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(auditText.length, 2)
  assert.equal(auditText[0].outcome, 'opened')
  assert.equal(auditText[0].sessionId, verdict.receipt.sessionId)
  assert.equal(auditText[0].request.model, 'deepseek/deepseek-chat')
  assert.equal(auditText[0].request.promptSha256.length, 64)
  assert.ok(!auditText.some((line) => JSON.stringify(line).includes(door.token)), 'no credential in the audit trail')
})
test('local gates refuse before anything leaves the process: bad call shape and a workspace without a record tree', async (t) => {
  const { adapter, door, root, auditFile } = await rig(t)
  const bareDir = join(root, 'bare')
  mkdirSync(bareDir, { recursive: true })
  const attempts = [
    [{ prompt: 'x', ...goodSelection }, 'verb-refused', 'no workspace root'],
    [{ cwd: bareDir, prompt: 'x', ...goodSelection }, 'no-record-directory', 'no .superworker/ directory'],
    [{ cwd: root, prompt: 'x', ...goodSelection }, 'no-record-directory', 'the workspace root itself is not a record workspace'],
    [{ cwd: root, ...goodSelection }, 'verb-refused', 'no pipeline task'],
    [{ cwd: root, prompt: 'x', effort: 'high' }, 'verb-refused', 'an effort names nothing without the model'],
  ]
  for (const [input, code, why] of attempts) {
    const verdict = await adapter.dispatch(input)
    assert.equal(verdict.outcome, 'not-dispatched', why)
    assert.equal(verdict.ok, false)
    assert.equal(verdict.code, code, why)
    assert.ok(verdict.detail.includes('nothing was dispatched'), `${why}: the verdict says so plainly`)
  }
  assert.equal(door.state.healthCount, 0, 'no probe ran for locally refused calls')
  assert.equal(door.state.openCount, 0, 'nothing reached any door')
  const lines = readFileSync(auditFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.length, attempts.length, 'every refusal lands in the audit trail')
  assert.ok(lines.every((line) => line.outcome === 'not-dispatched'))
})

test('selection gates: missing model under requireExplicitModel, unknown model on a complete catalog, unknown effort — all refused with nothing dispatched', async (t) => {
  const { adapter, door, workspace } = await rig(t)
  const missing = await adapter.dispatch({ cwd: workspace, prompt: 'x' })
  assert.equal(missing.code, 'model-required')
  assert.equal(door.state.openCount, 0)
  const unknownModel = await adapter.dispatch({ cwd: workspace, prompt: 'x', model: 'other/ghost-model' })
  assert.equal(unknownModel.code, 'model-unknown')
  assert.equal(unknownModel.outcome, 'not-dispatched')
  assert.ok(unknownModel.detail.includes('other/ghost-model'))
  assert.equal(door.state.openCount, 0, 'an unknown route never reaches the open')
  assert.equal(door.state.modelsCount, 1)
  const unknownEffort = await adapter.dispatch({ cwd: workspace, prompt: 'x', model: 'deepseek/deepseek-chat', effort: 'ultra' })
  assert.equal(unknownEffort.code, 'effort-unknown')
  assert.equal(door.state.openCount, 0)
  // The catalog's own entries still pass: legal word, legal effort.
  const legal = await adapter.dispatch({ cwd: workspace, prompt: 'x', model: 'deepseek/deepseek-reasoner', effort: 'high' })
  assert.equal(legal.outcome, 'opened')
  assert.equal(door.state.mintedCount, 1)
})

test('unconfirmed selections ride honestly: an incomplete or silent catalog never blocks, the answer carries the doubt', async (t) => {
  const incomplete = await rig(t, { double: { complete: false } })
  const verdict = await incomplete.adapter.dispatch({ cwd: incomplete.workspace, prompt: 'x', model: 'other/ghost-model' })
  assert.equal(verdict.outcome, 'opened', 'an incomplete catalog cannot prove the route unknown')
  assert.ok(verdict.unconfirmed.some((line) => line.includes('incomplete')), 'the doubt rides the answer')
  assert.equal(incomplete.door.state.mintedCount, 1)
  const silent = await rig(t, { double: { models: [], complete: false } })
  const silentVerdict = await silent.adapter.dispatch({ cwd: silent.workspace, prompt: 'x', model: 'ghost/none' })
  assert.equal(silentVerdict.outcome, 'opened')
  assert.ok(silentVerdict.unconfirmed.some((line) => line.includes('unconfirmed')))
})

test('the host default speaks when no model is named and the door does not require one', async (t) => {
  const open = await rig(t, { double: { requireExplicitModel: false, defaultModel: null } })
  const verdict = await open.adapter.dispatch({ cwd: open.workspace, prompt: 'x' })
  assert.equal(verdict.outcome, 'opened')
  assert.equal(open.door.state.opens[0].model, undefined)
  assert.equal(open.door.state.opens[0].effort, undefined)
  assert.ok(verdict.unconfirmed.some((line) => line.includes('host default')), 'the default speaks, and the answer says so')
})

test('the default route is judged with its own efforts: listed efforts prove the effort, an off-list effort is refused', async (t) => {
  // The catalog names the default route outside `models` — with the efforts the door binds to it.
  const { adapter, door, workspace } = await rig(t, { double: { defaultModel: { id: 'host/default-route', efforts: ['low', 'high'] } } })
  const judged = await adapter.dispatch({ cwd: workspace, prompt: 'x', model: 'host/default-route', effort: 'high' })
  assert.equal(judged.outcome, 'opened', 'the word matches the default route and its own efforts prove the effort')
  assert.deepEqual(judged.unconfirmed, [], 'nothing rides unconfirmed: the default route\u2019s entry carries the effort set')
  const offList = await adapter.dispatch({ cwd: workspace, prompt: 'x', model: 'host/default-route', effort: 'ultra' })
  assert.equal(offList.outcome, 'not-dispatched', 'the default route\u2019s own effort set refuses an off-list effort — never a silent pass')
  assert.equal(offList.code, 'effort-unknown')
  assert.equal(door.state.mintedCount, 1, 'only the judged open minted a session')
})

test('offline: no door record, a dead-pid record, and a record whose port nobody holds — each provably not dispatched', async (t) => {
  const empty = await rig(t, { files: 'none' })
  const noDoor = await empty.adapter.dispatch({ cwd: empty.workspace, prompt: 'x', ...goodSelection })
  assert.equal(noDoor.code, 'door-offline')
  assert.ok(noDoor.detail.includes(empty.legacy), 'the offline refusal names the scanned road')
  const stale = await rig(t, { files: 'none' })
  await writeDoorFile(stale.legacy, doorRecord({ spelling: 'legacy', pid: deadPid(), port: 43333, token: mintToken() }))
  const staleVerdict = await stale.adapter.dispatch({ cwd: stale.workspace, prompt: 'x', ...goodSelection })
  assert.equal(staleVerdict.code, 'door-offline')
  const port = await closedPort()
  const closed = await rig(t, { files: 'none' })
  await writeDoorFile(closed.legacy, doorRecord({ spelling: 'legacy', pid: process.pid, port, token: mintToken() }))
  const closedVerdict = await closed.adapter.dispatch({ cwd: closed.workspace, prompt: 'x', ...goodSelection })
  assert.equal(closedVerdict.code, 'door-offline')
  assert.ok(closedVerdict.detail.includes('nothing was dispatched'))
})

test('stale credentials and a changed instance: a rotated token refuses at the door, a foreign pid is an identity change', async (t) => {
  const rotated = await rig(t, { files: 'none' })
  const wrongToken = mintToken()
  await writeDoorFile(rotated.legacy, doorRecord({ spelling: 'legacy', pid: process.pid, port: rotated.port, token: wrongToken, startedAt: '2026-02-09T00:00:00.000Z' }))
  const verdict = await rotated.adapter.dispatch({ cwd: rotated.workspace, prompt: 'x', ...goodSelection })
  assert.equal(verdict.code, 'door-unauthorized')
  assert.equal(verdict.outcome, 'not-dispatched')
  assert.equal(rotated.door.state.mintedCount, 0)
  assert.ok(!JSON.stringify(verdict).includes(wrongToken) && !JSON.stringify(verdict).includes(rotated.token), 'neither token leaks into the verdict')
  const changed = await rig(t, { double: { healthPid: 987654 } })
  const changedVerdict = await changed.adapter.dispatch({ cwd: changed.workspace, prompt: 'x', ...goodSelection })
  assert.equal(changedVerdict.code, 'door-identity-changed')
  assert.equal(changed.door.state.openCount, 0, 'an identity mismatch stops the dispatch before the open')
})

test('a rotated token surfacing at the catalog: /models answering 401 blocks the dispatch before the open', async (t) => {
  const { adapter, door, workspace } = await rig(t, { double: { catalog401: true } })
  const verdict = await adapter.dispatch({ cwd: workspace, prompt: 'x', ...goodSelection })
  assert.equal(verdict.outcome, 'not-dispatched')
  assert.equal(verdict.code, 'door-unauthorized', 'the catalog refusal names the stale credential')
  assert.equal(door.state.openCount, 0, 'nothing opened past a refused catalog')
  assert.equal(door.state.mintedCount, 0)
})

test('a recycled PID with a closed port does not hide the one answering DSH door', async (t) => {
  const { adapter, workspace, legacy, unified, door, root } = await rig(t)
  await writeDoorFile(legacy, doorRecord({ pid: process.pid, port: await closedPort(), token: mintToken() }), 'stale.json')
  const probe = createHostsProbe({ homeDir: root, env: { SW_DSH_DOORS_DIR: legacy, SW_DOORS_DIR: unified }, resolveCodexExe: () => null })
  const checks = await probe.preflight({ host: 'dsh', models: [goodSelection.model] })
  assert.ok(checks.every(check => check.severity === 'ok'))
  const planned = await adapter.preflight({ cwd: workspace, ...goodSelection })
  assert.equal(planned.ok, true, JSON.stringify(planned.checks))
  assert.equal(planned.door.port, door.state.port)
  assert.equal(door.state.openCount, 0)
  const verdict = await adapter.dispatch({ cwd: workspace, prompt: 'x', ...goodSelection })
  assert.equal(verdict.outcome, 'opened')
  assert.equal(door.state.openCount, 1)
})

test('ambiguity: two live confirmed instances refuse; the pinned record dispatches at exactly the pinned door', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sw-dsh-ambiguous-'))
  const workspace = join(root, 'ws')
  mkdirSync(join(workspace, '.superworker'), { recursive: true })
  const legacy = join(root, 'legacy')
  const unified = join(root, 'unified')
  const first = createDshDoorDouble({ profile: 'first' })
  const second = createDshDoorDouble({ profile: 'second' })
  const [portA, portB] = await Promise.all([first.listen(), second.listen()])
  await writeDoorFile(legacy, doorRecord({ spelling: 'legacy', pid: process.pid, port: portA, token: first.token, profile: 'first', startedAt: '2026-02-08T00:00:00.000Z' }))
  await writeDoorFile(unified, doorRecord({ spelling: 'unified', pid: process.pid, port: portB, token: second.token, profile: 'second', startedAt: '2026-02-08T01:00:00.000Z' }))
  const env = { SW_DSH_DOORS_DIR: legacy, SW_DOORS_DIR: unified }
  const ambiguousAdapter = createDshDispatch(defaultDshDeps(), { env, homeDir: root })
  const preflight = env => createHostsProbe({ env, homeDir: root, resolveCodexExe: () => null })
    .preflight({ host: 'dsh', models: [goodSelection.model] })
  try {
    const verdict = await ambiguousAdapter.dispatch({ cwd: workspace, prompt: 'x', ...goodSelection })
    assert.equal(verdict.code, 'door-ambiguous')
    assert.equal(first.state.openCount, 0)
    assert.equal(second.state.openCount, 0, 'an ambiguous dispatch reaches no door at all')
    assert.ok((await preflight(env)).some(check => check.severity === 'block' && check.check === 'door-ambiguous'))
    // The explicit pin breaks the tie — and only the pinned door is asked.
    const pinnedEnv = { ...env, SW_DSH_DOOR_FILE: join(legacy, `${process.pid}.json`) }
    const otherProbes = second.state.healthCount
    assert.ok((await preflight(pinnedEnv)).every(check => check.severity === 'ok'))
    const pinned = createDshDispatch(defaultDshDeps(), {
      env: pinnedEnv,
      homeDir: root,
      auditFile: join(root, 'audit.jsonl'),
    })
    const pinnedVerdict = await pinned.dispatch({ cwd: workspace, prompt: 'x', ...goodSelection })
    assert.equal(pinnedVerdict.outcome, 'opened')
    assert.equal(pinnedVerdict.door.profile, 'first')
    assert.equal(first.state.mintedCount, 1)
    assert.equal(second.state.healthCount, otherProbes)
    assert.equal(second.state.openCount, 0, 'the unpinned door is never re-targeted')
  } finally {
    first.close()
    second.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the door refuses an open: the envelope refusal is an answer, no session, and the code rides the detail', async (t) => {
  const { adapter, door, workspace } = await rig(t)
  door.setBehavior('refuse-envelope', 'open_failed')
  const verdict = await adapter.dispatch({ cwd: workspace, prompt: 'x', ...goodSelection })
  assert.equal(verdict.outcome, 'not-dispatched')
  assert.equal(verdict.code, 'door-refused')
  assert.ok(verdict.detail.includes('open_failed'), 'the door\'s own code rides the refusal')
  assert.equal(door.state.mintedCount, 0, 'a refusal mints no session')
})

test('receipts lost after acceptance: hang and reset leave the outcome unknown, minted once, never re-sent, with the audit clue kept', async (t) => {
  for (const behavior of ['accept-hang', 'accept-reset']) {
    const { adapter, door, workspace, auditFile } = await rig(t, { timeouts: { health: 500, models: 500, open: 400 } })
    door.setBehavior(behavior)
    const verdict = await adapter.dispatch({ cwd: workspace, prompt: 'the task text', cycle: 'demo', node: 'alpha', ...goodSelection })
    assert.equal(verdict.outcome, 'unknown', `${behavior}: the outcome is unknown`)
    assert.equal(verdict.ok, false)
    assert.ok(['door-timeout', 'door-interrupted'].includes(verdict.code), `${behavior}: ${verdict.code}`)
    assert.equal(door.state.openCount, 1, `${behavior}: the open went out exactly once`)
    assert.equal(door.state.mintedCount, 1, `${behavior}: the door minted one session`)
    assert.ok(existsSync(auditFile), `${behavior}: the audit clue survives`)
    const line = JSON.parse(readFileSync(auditFile, 'utf8').trim())
    assert.equal(line.outcome, 'unknown')
    assert.equal(line.dispatchId, verdict.dispatchId)
    assert.equal(line.door.pid, process.pid)
    assert.equal(line.door.port, door.state.port)
    assert.ok(line.request.promptSha256.length === 64, 'the request fingerprint is the checking clue')
    assert.ok(!JSON.stringify(line).includes(door.token), 'the clue carries no credential')
    assert.ok(!JSON.stringify(line).includes('the task text'), 'the clue carries the fingerprint, not the task text')
  }
})

test('a receipt past the response byte cap is destroyed, not truncated: unknown, minted once, never re-sent', async (t) => {
  const { adapter, door, workspace, auditFile } = await rig(t, { openMaxBytes: 64 })
  const verdict = await adapter.dispatch({ cwd: workspace, prompt: 'x', ...goodSelection })
  assert.equal(verdict.outcome, 'unknown', 'a receipt that never came back whole proves nothing')
  assert.equal(verdict.code, 'door-response-too-large')
  assert.ok(verdict.detail.includes('destroyed'), 'the answer was destroyed, not truncated')
  assert.equal(door.state.openCount, 1, 'the open went out exactly once — no resend past a lost receipt')
  assert.equal(door.state.mintedCount, 1, 'the door minted the session; only the receipt is gone')
  const line = JSON.parse(readFileSync(auditFile, 'utf8').trim())
  assert.equal(line.outcome, 'unknown')
  assert.equal(line.code, 'door-response-too-large')
  assert.equal(line.dispatchId, verdict.dispatchId)
  assert.ok(!JSON.stringify(line).includes(door.token), 'the clue carries no credential')
})

test('abnormal answers: unreadable receipt bodies, a 500 and an ok-without-session-id are each judged honestly', async (t) => {
  const garbage = await rig(t, {})
  garbage.door.setBehavior('garbage')
  const garbageVerdict = await garbage.adapter.dispatch({ cwd: garbage.workspace, prompt: 'x', ...goodSelection })
  assert.equal(garbageVerdict.outcome, 'unknown', 'a non-JSON answer cannot prove no session')
  assert.equal(garbageVerdict.code, 'door-invalid-answer')
  const error = await rig(t, {})
  error.door.setBehavior('error-500')
  const errorVerdict = await error.adapter.dispatch({ cwd: error.workspace, prompt: 'x', ...goodSelection })
  assert.equal(errorVerdict.outcome, 'unknown', 'a 5xx after a received open leaves the outcome unknown')
  assert.equal(errorVerdict.code, 'door-error-answer')
  assert.equal(error.door.state.mintedCount, 0)
  const noReceipt = await rig(t, {})
  noReceipt.door.setBehavior('ok-no-receipt')
  const noReceiptVerdict = await noReceipt.adapter.dispatch({ cwd: noReceipt.workspace, prompt: 'x', ...goodSelection })
  assert.equal(noReceiptVerdict.outcome, 'unknown')
  assert.equal(noReceiptVerdict.code, 'receipt-lost')
  assert.equal(noReceipt.door.state.mintedCount, 1, 'the session was minted; only the id is lost')
  const line = JSON.parse(readFileSync(noReceipt.auditFile, 'utf8').trim())
  assert.equal(line.outcome, 'unknown')
  assert.equal(line.dispatchId, noReceiptVerdict.dispatchId)
})

test('transport statuses the classifier owns: 4xx refuses provably, 5xx stays unknown, and connect faults never dispatched', async (t) => {
  // A seam-level fake door: /health answers healthy, /models answers the catalog, /open answers the script.
  const scripted = (openAnswer) => async ({ path }) => {
    if (path === '/health') {
      return { status: 200, text: JSON.stringify({ ok: true, pid: process.pid, host: 'dsh', requireExplicitModel: true, capabilities: ['models'], modelFormat: null }) }
    }
    if (path === '/models') {
      return { status: 200, text: JSON.stringify({ ok: true, complete: true, models: [{ id: 'deepseek/deepseek-chat' }], defaultModel: { id: 'deepseek/deepseek-chat' } }) }
    }
    return typeof openAnswer === 'function' ? openAnswer() : openAnswer
  }
  const withFake = async (openAnswer, homeRoot) => {
    const root = homeRoot ?? mkdtempSync(join(tmpdir(), 'sw-dsh-fake-'))
    const workspace = join(root, 'ws')
    mkdirSync(join(workspace, '.superworker'), { recursive: true })
    // A door record points the adapter at the seam; the seam itself answers, whatever port it names.
    await writeDoorFile(join(root, '.dsh', 'superworker', 'doors'), doorRecord({ spelling: 'legacy', pid: process.pid, port: 1, token: mintToken() }))
    const adapter = createDshDispatch({ ...defaultDshDeps(), request: scripted(openAnswer) }, { env: {}, homeDir: root })
    return { root, workspace, adapter }
  }
  const cases = [
    [{ status: 400, text: JSON.stringify({ ok: false, code: 'invalid_body' }) }, 'not-dispatched', 'door-refused', 'invalid_body'],
    [{ status: 404, text: 'no such path' }, 'not-dispatched', 'door-refused', 'HTTP 404'],
    [{ status: 413, text: JSON.stringify({ ok: false, code: 'payload_too_large' }) }, 'not-dispatched', 'door-refused', 'payload_too_large'],
    [{ status: 500, text: JSON.stringify({ ok: false, code: 'door_error' }) }, 'unknown', 'door-error-answer', 'HTTP 500'],
    [{ status: 200, text: 'not json' }, 'unknown', 'door-invalid-answer', 'not JSON'],
    [{ status: 200, text: JSON.stringify({ ok: true }) }, 'unknown', 'receipt-lost', 'no session id'],
  ]
  for (const [answer, outcome, code, fragment] of cases) {
    const { root, workspace, adapter } = await withFake(answer)
    try {
      const verdict = await adapter.dispatch({ cwd: workspace, prompt: 'x', model: 'deepseek/deepseek-chat' })
      assert.equal(verdict.outcome, outcome, `${code}: outcome`)
      assert.equal(verdict.code, code, `${code}: code`)
      assert.ok(verdict.detail.includes(fragment), `${code}: the detail names what answered`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  const { root, workspace, adapter } = await withFake(async () => {
    throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { phase: 'connect', code: 'door-unreachable' })
  })
  try {
    const verdict = await adapter.dispatch({ cwd: workspace, prompt: 'x', model: 'deepseek/deepseek-chat' })
    assert.equal(verdict.outcome, 'not-dispatched')
    assert.equal(verdict.code, 'door-offline')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('credential hygiene across every path: the token appears in no verdict, no error, no audit line', async (t) => {
  const { adapter, door, workspace, auditFile } = await rig(t, {})
  const outcomes = []
  outcomes.push(await adapter.dispatch({ cwd: workspace, prompt: 'x', ...goodSelection }))
  door.setBehavior('refuse-envelope')
  outcomes.push(await adapter.dispatch({ cwd: workspace, prompt: 'x', ...goodSelection }))
  door.setBehavior('accept-hang')
  outcomes.push(await adapter.dispatch({ cwd: workspace, prompt: 'x', ...goodSelection }))
  for (const verdict of outcomes) {
    assert.ok(!JSON.stringify(verdict).includes(door.token), 'no token in any verdict')
  }
  const auditText = readFileSync(auditFile, 'utf8')
  assert.ok(!auditText.includes(door.token), 'no token in the audit trail')
  assert.equal(auditText.trim().split('\n').length, outcomes.length, 'one audit line per dispatch attempt')
})

test('preflight blocks what dispatch would refuse, names the blocks, and still opens nothing', async (t) => {
  const { adapter, door, workspace } = await rig(t)
  const missing = await adapter.preflight({ cwd: workspace })
  assert.equal(missing.ok, false)
  assert.equal(missing.wouldOpen, false)
  assert.ok(missing.checks.some((check) => check.code === 'model-required'))
  const unknownModel = await adapter.preflight({ cwd: workspace, model: 'other/ghost-model' })
  assert.ok(unknownModel.checks.some((check) => check.code === 'model-unknown'))
  const offline = await adapter.preflight({ cwd: join(workspace, 'nowhere'), ...goodSelection })
  assert.ok(offline.checks.some((check) => check.code === 'no-record-directory'))
  assert.equal(door.state.openCount, 0, 'rehearsals never open')
  const healthy = await adapter.preflight({ cwd: workspace, ...goodSelection })
  assert.equal(healthy.ok, true)
  assert.ok(healthy.checks.some((check) => check.code === 'door-confirmed'))
  assert.ok(healthy.checks.every((check) => check.ok === true))
})
