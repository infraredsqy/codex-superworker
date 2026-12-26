/**
 * Fast tier for the desktop-lifecycle relay (node ⑥): trigger discipline (coalescing, no
 * polling), lifecycle pause/resume/stop, the latch/standby stop table, the host-routing
 * executor and the real-builder wiring — all in-process with injected fakes. No desktop, no
 * model, no host, no Codex executable. Real ledger/watcher cases create their own temporary
 * workspaces and exercise the bundled engine against a stand-in executor.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DesktopLauncher } from '../../launcher/desktop-launcher.mjs'
import { loadEngine } from '../helpers/sample.mjs'
import { VENDOR_ROOT } from '../helpers/upstream.mjs'
import {
  DEFAULT_RELAY_DISPATCHER_ID, DesktopLifecycleRelay, attachRelay, buildDesktopRelay,
  createRecordWatcher, relayConfigOf,
} from '../../launcher/relay.mjs'
import { createRelayExecutor } from '../../mcp/relay-executor.mjs'
import { CycleAdvanceError, issueCycleGrant, revokeCycleGrant } from '../../mcp/cycle-advance.mjs'

async function until(predicate, { timeoutMs = 4000, what = 'condition' } = {}) {
  const startedAt = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolvePace) => setTimeout(resolvePace, 5))
  }
}

const settle = (ms = 40) => new Promise((resolvePace) => setTimeout(resolvePace, ms))
const MOCK_ROOT = resolve('granted', 'workspace')

function makeFakeLauncher(initial = 'idle') {
  const handlers = new Set()
  return {
    state: initial,
    onEvent(handler) { handlers.add(handler); return () => handlers.delete(handler) },
    emit(event) { for (const handler of [...handlers]) handler(event) },
  }
}

function makeFakeWatcher() {
  const watcher = {
    closed: false,
    onChange: null,
    onError: null,
    close() { watcher.closed = true },
    get active() { return !watcher.closed },
  }
  watcher.factory = (root, onChange, onError) => {
    watcher.root = root
    watcher.onChange = onChange
    watcher.onError = onError
    return watcher
  }
  return watcher
}

const READY_PLAN = (nodeId = 'n1') => ({
  canAdvance: true, status: 'ready', blocked: [], warnings: [],
  plannedNodes: [{ nodeId, host: 'dsh', model: 'zai-coding-cn/glm-5.3-flash' }],
})
const DISPATCHED = (nodeId = 'n1') => ({
  action: 'dispatched', blocked: [], warnings: [],
  dispatched: [{ nodeId, host: 'dsh', sessionId: 's-1', outcome: 'opened' }],
  refused: [], pendingCheck: [],
})
const IDLE_PLAN = { canAdvance: false, status: 'idle', blocked: [] }

/** A relay with a scripted preview/advance pair; both record every call. */
function makeScriptedRelay({ plans = [], receipts = [], settleMs = 15, log = () => {} } = {}) {
  const script = {
    previewCalls: [],
    advanceCalls: [],
    previewQueue: [...plans],
    advanceQueue: [...receipts],
    async preview(input) {
      script.previewCalls.push(input)
      const next = script.previewQueue.shift()
      if (next === undefined) throw new Error('test preview queue is empty')
      return typeof next === 'function' ? next() : next
    },
    async advance(input) {
      script.advanceCalls.push(input)
      const next = script.advanceQueue.shift()
      if (next === undefined) throw new Error('test advance queue is empty')
      return typeof next === 'function' ? next() : next
    },
  }
  const watcher = makeFakeWatcher()
  const lines = []
  const relay = new DesktopLifecycleRelay({
    workspaceRoot: MOCK_ROOT, cycle: 'codex-p5-p6',
    preview: script.preview, advance: script.advance,
    createWatcher: watcher.factory, settleMs,
    log: (line) => { lines.push(line); log(line) },
  })
  return { relay, script, watcher, lines }
}

test('relay config: off by default, unknown keys and bad values refused', () => {
  assert.equal(relayConfigOf({}), null)
  assert.equal(relayConfigOf({ relay: null }), null)
  assert.equal(relayConfigOf({ relay: false }), null)
  const ok = relayConfigOf({ relay: { workspaceRoot: MOCK_ROOT, cycle: 'codex-p5-p6' } })
  assert.deepEqual(ok, { workspaceRoot: MOCK_ROOT, cycle: 'codex-p5-p6' })
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: MOCK_ROOT, cycle: 'c', nope: 1 } }), /unknown key/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: 'relative/path', cycle: 'c' } }), /absolute/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: MOCK_ROOT, cycle: 'bad cycle!' } }), /safe identifier/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: MOCK_ROOT, cycle: 'c', settleMs: 9999 } }), /settleMs/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: MOCK_ROOT, cycle: 'c', dispatcherId: 'a b' } }), /safe identifier/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: resolve('w'), cycle: 'c', dispatcherId: 'codex-planning-entry' } }), /another dispatcher/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: resolve('w'), cycle: 'c', vendorRoot: resolve('alternate') } }), /unknown key/)
})

test('a ready plan advances exactly one authorized wave', async () => {
  const { relay, script, watcher } = makeScriptedRelay({ plans: [READY_PLAN('n1')], receipts: [DISPATCHED('n1')] })
  relay.start()
  await until(() => script.advanceCalls.length === 1, { what: 'the wave to dispatch' })
  assert.equal(script.previewCalls.length, 1)
  assert.deepEqual(script.previewCalls[0], { workspaceRoot: MOCK_ROOT, cycle: 'codex-p5-p6', dispatcherId: DEFAULT_RELAY_DISPATCHER_ID })
  assert.equal(script.advanceCalls[0].dispatcherId, DEFAULT_RELAY_DISPATCHER_ID)
  assert.equal(relay.status.state, 'watching')
  assert.equal(relay.status.dispatches, 1)
  assert.equal(watcher.closed, false, 'a successful wave keeps watching for the settlement')
})

test('duplicate notifications coalesce into one attempt', async () => {
  const { relay, script, watcher } = makeScriptedRelay({ plans: [READY_PLAN(), IDLE_PLAN], receipts: [DISPATCHED()] })
  relay.start()
  await until(() => script.previewCalls.length === 1, { what: 'the first attempt' })
  watcher.onChange()
  watcher.onChange()
  watcher.onChange()
  await until(() => script.previewCalls.length === 2, { what: 'the coalesced re-check' })
  await settle()
  assert.equal(script.previewCalls.length, 2, 'one coalesced window, one attempt')
  assert.equal(script.advanceCalls.length, 1, 'the re-check finds nothing new to plan')
})

test('out-of-order and duplicate events have no side effects on an idle line', async () => {
  const { relay, script } = makeScriptedRelay({ plans: [IDLE_PLAN] })
  relay.start()
  await until(() => script.previewCalls.length === 1, { what: 'the idle preview' })
  assert.equal(relay.status.state, 'watching')
  assert.equal(script.advanceCalls.length, 0, 'nothing planned, nothing dispatched')
  assert.equal(relay.status.lastAction.code, 'idle')
})

test('desktop-lost pauses new dispatch until the same verified connection resumes', async () => {
  const { relay, script, watcher } = makeScriptedRelay({ plans: [READY_PLAN(), READY_PLAN('n2')], receipts: [DISPATCHED('n1'), DISPATCHED('n2')] })
  relay.start()
  await until(() => script.advanceCalls.length === 1, { what: 'the first wave' })
  relay.pause('the desktop connection dropped')
  assert.equal(relay.status.state, 'paused')
  watcher.onChange()
  watcher.onChange()
  await settle()
  assert.equal(script.previewCalls.length, 1, 'notifications during the pause trigger nothing')
  relay.resume()
  await until(() => script.advanceCalls.length === 2, { what: 'the wave after resume' })
  assert.equal(relay.status.state, 'watching')
})

test('desktop exit stops the relay: watcher closed, in-flight outcome recorded as facts', async () => {
  const { relay, script, watcher } = makeScriptedRelay({ plans: [READY_PLAN()] })
  let release
  script.advanceQueue.push(() => new Promise((resolveIt) => { release = resolveIt }))
  relay.start()
  await until(() => script.advanceCalls.length === 1, { what: 'the wave to go out' })
  relay.stop('the desktop exited')
  assert.equal(relay.status.state, 'stopped')
  assert.equal(watcher.closed, true, 'no listener survives the desktop exit')
  watcher.onChange()
  release({ action: 'dispatched', dispatched: [{ nodeId: 'n1' }], refused: [], pendingCheck: [], blocked: [] })
  await until(() => relay.status.dispatches === 1, { what: 'the in-flight outcome to be recorded' })
  assert.equal(relay.status.state, 'stopped', 'a settled in-flight wave never revives a stopped relay')
  assert.equal(relay.status.stoppedReason.code, 'relay-stopped')
  watcher.onChange()
  await settle()
  assert.equal(script.previewCalls.length, 1, 'no further attempts after the stop')
})

for (const transition of ['stop', 'pause', 'pause and resume']) {
  test(`a pending preview cannot authorize a new wave after ${transition}`, async () => {
    const pending = Promise.withResolvers()
    const { relay, script } = makeScriptedRelay({ plans: [pending.promise, IDLE_PLAN] })
    relay.start()
    await until(() => script.previewCalls.length === 1)
    if (transition === 'stop') relay.stop()
    else relay.pause()
    if (transition === 'pause and resume') relay.resume()
    pending.resolve(READY_PLAN())
    await new Promise(resolveTurn => setImmediate(resolveTurn))
    assert.equal(script.advanceCalls.length, 0)
    assert.equal(script.previewCalls.length, transition === 'pause and resume' ? 2 : 1)
    assert.equal(relay.status.state, transition === 'stop' ? 'stopped' : transition === 'pause' ? 'paused' : 'watching')
    relay.stop()
  })
}

test('a wave pins its grant and its live guard remains closed after a reconnect', async () => {
  const pending = Promise.withResolvers()
  const { relay, script } = makeScriptedRelay({
    plans: [{ ...READY_PLAN(), grantId: 'first' }, { ...READY_PLAN(), grantId: 'second' }],
    receipts: [pending.promise, DISPATCHED('second')],
  })
  relay.start()
  await until(() => script.advanceCalls.length === 1)
  const first = script.advanceCalls[0]
  assert.equal(first.expectedGrantId, 'first')
  assert.equal(first.isDispatchAllowed(), true)
  relay.pause()
  assert.equal(first.isDispatchAllowed(), false)
  relay.resume()
  assert.equal(first.isDispatchAllowed(), false)
  pending.reject(new CycleAdvanceError('refused', 'dispatch-stopped', 'lost connection while waiting for the hold'))
  await until(() => script.advanceCalls.length === 2)
  const second = script.advanceCalls[1]
  assert.equal(second.expectedGrantId, 'second')
  assert.equal(second.isDispatchAllowed(), true)
  relay.stop()
  assert.equal(second.isDispatchAllowed(), false)
})

test('manual handoff latches before dispatch or after a partial wave', async () => {
  for (const partial of [false, true]) {
    const handoff = { code: 'manual-handoff' }
    const { relay, watcher } = makeScriptedRelay({
      plans: [partial ? READY_PLAN() : { status: 'blocked', blocked: [handoff] }],
      receipts: [{ ...DISPATCHED(), refused: [handoff] }],
    })
    relay.start()
    await relay.waitUntilState('stopped')
    assert.equal(relay.status.stoppedReason.code, 'manual-handoff')
    assert.equal(relay.status.dispatches, Number(partial))
    assert.equal(watcher.closed, true)
  }
})

test('pending-check latches the relay shut and never retries', async () => {
  const { relay, script, watcher } = makeScriptedRelay({ plans: [{ canAdvance: false, status: 'pending-check', blocked: [{ code: 'pending-check', message: '1 unresolved record' }] }] })
  relay.start()
  await relay.waitUntilState('stopped')
  assert.equal(relay.status.stoppedReason.code, 'pending-check')
  assert.equal(watcher.closed, true)
  watcher.onChange()
  await settle()
  assert.equal(script.previewCalls.length, 1, 'a latched relay never retries on its own')
})

test('awaiting-visible latches at the human gate', async () => {
  const { relay } = makeScriptedRelay({ plans: [{ canAdvance: false, status: 'awaiting-visible', blocked: [], awaitingVisible: [{ nodeId: 'n9' }] }] })
  relay.start()
  await relay.waitUntilState('stopped')
  assert.equal(relay.status.stoppedReason.code, 'awaiting-visible')
})

test('advance-time pending-check and awaiting-visible latch too', async () => {
  const a = makeScriptedRelay({ plans: [READY_PLAN()], receipts: [{ action: 'pending_check', dispatched: [], refused: [], pendingCheck: [{ nodeId: 'n1', code: 'dsh-dispatch-unknown' }], blocked: [] }] })
  a.relay.start()
  await a.relay.waitUntilState('stopped')
  assert.equal(a.relay.status.stoppedReason.code, 'pending-check')

  const b = makeScriptedRelay({ plans: [READY_PLAN()], receipts: [{ action: 'awaiting_visible', dispatched: [{ nodeId: 'n1', outcome: 'awaiting-visible' }], refused: [], pendingCheck: [], blocked: [] }] })
  b.relay.start()
  await b.relay.waitUntilState('stopped')
  assert.equal(b.relay.status.stoppedReason.code, 'awaiting-visible')
})

test('revoked and expired grants are never woken', async () => {
  const revoked = makeScriptedRelay({ plans: [{ canAdvance: false, status: 'revoked', blocked: [{ code: 'grant-revoked', message: 'revoked at 2026-01-01' }] }] })
  revoked.relay.start()
  await revoked.relay.waitUntilState('stopped')
  assert.equal(revoked.relay.status.stoppedReason.code, 'grant-revoked')

  const expired = makeScriptedRelay({ plans: [{ canAdvance: false, status: 'blocked', blocked: [{ code: 'grant-expired', message: 'expired' }] }] })
  expired.relay.start()
  await expired.relay.waitUntilState('stopped')
  assert.equal(expired.relay.status.stoppedReason.code, 'grant-expired')
})

test('checkpoint stop gates latch; a paused line stands by until the unpause', async () => {
  const stopped = makeScriptedRelay({ plans: [{ canAdvance: false, status: 'stopped', blocked: [{ code: 'checkpoint-stop', message: 'awaits human approval' }] }] })
  stopped.relay.start()
  await stopped.relay.waitUntilState('stopped')
  assert.equal(stopped.relay.status.stoppedReason.code, 'checkpoint-stop')

  const paused = makeScriptedRelay({ plans: [{ canAdvance: false, status: 'paused', blocked: [{ code: 'cycle-paused', message: 'paused' }] }, READY_PLAN('n2')], receipts: [DISPATCHED('n2')] })
  paused.relay.start()
  await until(() => paused.script.previewCalls.length === 1, { what: 'the paused preview' })
  assert.equal(paused.relay.status.state, 'watching', 'a paused line stands by instead of latching')
  assert.equal(paused.script.advanceCalls.length, 0)
  paused.watcher.onChange() // the unpause lands in the records: a real settlement-shaped change
  await until(() => paused.script.advanceCalls.length === 1, { what: 'the wave after the unpause' })
})

test('cycle-busy stands down without latching and retries on the next change', async () => {
  const busy = makeScriptedRelay({ plans: [READY_PLAN(), READY_PLAN()], receipts: [{ action: 'blocked', blocked: [{ code: 'cycle-busy', message: 'lock held' }], dispatched: [], refused: [], pendingCheck: [] }, DISPATCHED('n1')] })
  busy.relay.start()
  await until(() => busy.script.previewCalls.length === 1, { what: 'the busy attempt' })
  assert.equal(busy.script.advanceCalls.length, 1)
  assert.equal(busy.relay.status.state, 'watching', 'cycle-busy stands down without latching')
  busy.watcher.onChange()
  await until(() => busy.script.advanceCalls.length === 2, { what: 'the wave after the lock frees' })
})

test('dispatcher-mismatch stops at the manual handoff point without dispatching', async () => {
  const { relay, script } = makeScriptedRelay({ plans: [{ canAdvance: false, status: 'blocked', blocked: [{ code: 'dispatcher-mismatch', message: 'grant belongs to dispatcher "someone-else"' }] }] })
  relay.start()
  await relay.waitUntilState('stopped')
  assert.equal(script.advanceCalls.length, 0, 'no double dispatch to prove automation')
  assert.equal(relay.status.stoppedReason.code, 'dispatcher-mismatch')
  assert.match(relay.status.stoppedReason.message, /manual handoff/)
})

test('a revoked previous owner leaves the new desktop waiting for fresh authorization', async () => {
  const { relay, script } = makeScriptedRelay({
    plans: [{ status: 'revoked', blocked: [{ code: 'dispatcher-mismatch' }, { code: 'grant-revoked' }] }],
  })
  relay.start()
  await until(() => relay.status.lastAction?.code === 'waiting-for-grant')
  assert.equal(script.advanceCalls.length, 0)
  assert.equal(relay.status.watcherActive, true)
  relay.stop()
})

test('a two-node chain advances across settlements, then the line completes and latches', async () => {
  const { relay, script, watcher } = makeScriptedRelay({
    plans: [READY_PLAN('n1'), READY_PLAN('n2'), { canAdvance: false, status: 'complete', blocked: [] }],
    receipts: [DISPATCHED('n1'), DISPATCHED('n2')],
  })
  relay.start()
  await until(() => script.advanceCalls.length === 1, { what: 'wave one' })
  await settle()
  assert.equal(script.previewCalls.length, 1, 'the second wave waits for a real settlement')
  watcher.onChange() // node n1 settled: the authoritative records changed
  await until(() => script.advanceCalls.length === 2, { what: 'wave two' })
  watcher.onChange() // node n2 settled
  await relay.waitUntilState('stopped')
  assert.equal(relay.status.stoppedReason.code, 'cycle-complete')
  assert.equal(relay.status.dispatches, 2)
})

test('relay status and logs carry no prompts, tokens or proxy values', async () => {
  const lines = []
  const { relay, script } = makeScriptedRelay({
    plans: [READY_PLAN()],
    receipts: [DISPATCHED('n1')],
    log: (line) => lines.push(line),
  })
  relay.start()
  await until(() => script.advanceCalls.length === 1, { what: 'the wave' })
  await settle()
  const statusText = JSON.stringify(relay.status)
  for (const text of [statusText, ...lines]) {
    assert.ok(!text.includes('supersecret'), 'no secret material in relay output')
    assert.ok(!/token|proxy/i.test(text), `no token/proxy words in relay output: ${text}`)
    assert.ok(!text.includes('prompt'), 'no prompt material in relay output')
  }
})

test('the routing executor picks the route by host word and refuses everything else', async () => {
  const calls = []
  const dsh = { dispatch: async (request) => { calls.push(['dsh', request.node]); return { sessionId: 'd1', host: 'dsh' } } }
  const codex = {
    order: [],
    async prepare() { codex.order.push('prepare') },
    async dispatch(request) { codex.order.push('dispatch'); return { sessionId: 'c1', host: 'codex', request } },
    release() { codex.order.push('release') },
  }
  const antigravity = {
    preparedWith: null,
    async prepare(preview) { antigravity.preparedWith = preview },
    async dispatch(request) { return { sessionId: 'a1', host: 'antigravity', request } },
  }
  const router = createRelayExecutor({ dsh, antigravity })
  const dshReceipt = await router.dispatch({ host: 'dsh', node: 'n1', cycle: 'c', model: 'm' })
  assert.equal(dshReceipt.sessionId, 'd1')
  assert.deepEqual(calls, [['dsh', 'n1']])

  const codexRouter = createRelayExecutor({ desktop: codex })
  const codexReceipt = await codexRouter.dispatch({ host: 'codex', node: 'n2', cycle: 'c', model: 'm', effort: 'low' })
  assert.equal(codexReceipt.sessionId, 'c1')
  assert.deepEqual(codex.order, ['prepare', 'dispatch', 'release'], 'the desktop route claims per request and always releases')

  const agRouter = createRelayExecutor({ antigravity })
  const agReceipt = await agRouter.dispatch({ host: 'antigravity', node: 'n3', cycle: 'c', model: 'claude-x' })
  assert.equal(agReceipt.sessionId, 'a1')
  assert.deepEqual(antigravity.preparedWith, { model: 'claude-x' }, 'the antigravity route prepares from the request itself')

  for (const bad of [{}, { host: '' }, { host: 'claude' }, { host: 'dsh' }]) {
    await assert.rejects(
      () => createRelayExecutor({}).dispatch(bad),
      (error) => error instanceof CycleAdvanceError && error.kind === 'refused' && error.code === 'unselected-host',
      `unroutable request must refuse provably-not-sent: ${JSON.stringify(bad)}`,
    )
  }
  await assert.rejects(
    () => createRelayExecutor({ dsh: null }).dispatch({ host: 'dsh', node: 'n' }),
    (error) => error instanceof CycleAdvanceError && error.code === 'unselected-host',
  )
})

test('attachRelay wires launcher transitions and seeds from the current state', async () => {
  // Case A: attach while the launch is already open — the relay starts immediately.
  const started = makeScriptedRelay({ plans: [READY_PLAN()], receipts: [DISPATCHED()] })
  const openLauncher = makeFakeLauncher('open')
  attachRelay(openLauncher, started.relay)
  await until(() => started.script.previewCalls.length === 1, { what: 'the seeded start' })

  // Case B: full lifecycle open → lost → open → faulted.
  const scripted = makeScriptedRelay({ plans: [READY_PLAN(), READY_PLAN('n2')], receipts: [DISPATCHED('n1'), DISPATCHED('n2')] })
  const launcher = makeFakeLauncher('idle')
  const off = attachRelay(launcher, scripted.relay)
  assert.equal(scripted.relay.status.state, 'idle')
  launcher.emit({ type: 'state', payload: { state: 'open', reason: null } })
  await until(() => scripted.script.advanceCalls.length === 1, { what: 'the first wave' })
  launcher.emit({ type: 'state', payload: { state: 'desktop-lost', reason: 'dropped' } })
  assert.equal(scripted.relay.status.state, 'paused')
  launcher.emit({ type: 'state', payload: { state: 'open', reason: null } })
  await until(() => scripted.script.advanceCalls.length === 2, { what: 'the wave after the verified reconnect' })
  launcher.emit({ type: 'state', payload: { state: 'faulted', reason: 'bridge exited' } })
  assert.equal(scripted.relay.status.state, 'stopped')
  launcher.emit({ type: 'state', payload: { state: 'open', reason: null } })
  await settle()
  assert.equal(scripted.script.previewCalls.length, 2, 'a stopped relay ignores reconnects')
  assert.equal(typeof off, 'function')
  off()
})

test('buildDesktopRelay: off without config, refuses an unconfirmed connection, honors overrides', async () => {
  assert.equal(await buildDesktopRelay({ config: {}, launcher: makeFakeLauncher('open') }), null)
  assert.equal(await buildDesktopRelay({ config: { relay: null }, launcher: makeFakeLauncher('open') }), null)
  await assert.rejects(
    () => buildDesktopRelay({
      config: { relay: { workspaceRoot: MOCK_ROOT, cycle: 'c' } },
      launcher: { relayConnection: () => null },
    }),
    /cannot bind/,
  )
  await assert.rejects(
    () => buildDesktopRelay({
      config: { relay: { workspaceRoot: MOCK_ROOT, cycle: 'c', bogus: true } },
      launcher: { relayConnection: () => ({ exe: 'e', sockPath: 's', codexHome: 'h', env: {} }) },
    }),
    /unknown key/,
  )

  const seen = { previewInputs: [], watcherRoots: [] }
  const watcher = makeFakeWatcher()
  const relay = await buildDesktopRelay({
    config: { relay: { workspaceRoot: resolve('w'), cycle: 'c', dispatcherId: DEFAULT_RELAY_DISPATCHER_ID, settleMs: 10 } },
    launcher: { state: 'open', launchId: 'test-launch', relayConnection: () => ({ exe: 'codex.exe', codexHome: resolve('h') }) },
    overrides: {
      preview: async (input) => { seen.previewInputs.push(input); return { canAdvance: false, status: 'idle', blocked: [] } },
      advance: async () => { throw new Error('should not advance on an idle plan') },
      createWatcher: (root, onChange, onError) => { seen.watcherRoots.push(root); return watcher.factory(root, onChange, onError) },
    },
    log: () => {},
  })
  assert.ok(relay instanceof DesktopLifecycleRelay)
  assert.equal(relay.dispatcherId, DEFAULT_RELAY_DISPATCHER_ID)
  relay.start()
  await until(() => seen.previewInputs.length === 1, { what: 'the bound preview to run' })
  assert.deepEqual(seen.previewInputs[0], { workspaceRoot: resolve('w'), cycle: 'c', dispatcherId: DEFAULT_RELAY_DISPATCHER_ID, launchId: 'test-launch' })
  assert.equal(seen.watcherRoots[0], resolve('w'))
  relay.stop()
})

test('the real builder waits for a new grant, follows settlement and rejects the previous launch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sw-relay-launch-'))
  const homeDir = join(root, 'home')
  mkdirSync(homeDir)
  const engine = await loadEngine(VENDOR_ROOT)
  const pluginsDir = join(VENDOR_ROOT, 'plugins')
  const command = async (...argv) => {
    const result = await engine.answer(argv, { root, homeDir, pluginsDir, drivingHost: 'codex', language: 'zh' })
    assert.equal(result.code, 0, result.stderr)
    return result.stdout
  }
  const opens = []
  const relays = []
  t.after(() => {
    for (const relay of relays) relay.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })
  const binding = { workspaceRoot: root, cycle: 'demo' }
  const start = async launchId => {
    const config = { relay: { ...binding, settleMs: 10 } }
    // Simulate verified service facts, but publish availability through the actual private
    // launch record. The real grant and ledger watchers are the sole post-start triggers.
    const launcher = new DesktopLauncher({ stateRoot: root, platform: {}, config })
    launcher.launchId = launchId
    launcher.dir = join(root, launchId)
    mkdirSync(launcher.dir)
    launcher.record = { launchId }
    launcher.relayConnection = () => ({ exe: process.execPath, codexHome: homeDir })
    await launcher.transition('open')
    const relay = await buildDesktopRelay({
      launcher, config,
      overrides: {
        homeDir, hostsProbe: {},
        executorFactory: async () => ({
          async dispatch(request) {
            opens.push([launchId, request.node])
            return { host: request.host, sessionId: `fake-${request.node}` }
          },
        }),
      },
    })
    relays.push(relay)
    attachRelay(launcher, relay)
    const readBinding = () => JSON.parse(readFileSync(launcher.recordPath, 'utf8')).relay
    assert.deepEqual(readBinding(), binding)
    return { relay, launcher, readBinding }
  }
  await command('init', '--no-own-repo')
  const first = await start('first')
  await until(() => first.relay.status.lastAction?.code === 'waiting-for-grant')
  await command('cycle', 'create', 'demo')
  const model = 'deepseek/deepseek-chat'
  const add = async title => {
    const id = /Node created: ([0-9a-f-]{36})/.exec(await command('dag', 'add', title, '--cycle', 'demo', '--mode', 'auto'))[1]
    await command('config', 'set', 'host', 'dsh', '--node', id)
    await command('config', 'set', 'model', model, '--node', id, '--host', 'dsh')
    return id
  }
  const a = await add('A')
  const b = await add('B')
  await command('dag', 'depend', b, '--on', a)
  const owner = { ...binding, dispatcherId: DEFAULT_RELAY_DISPATCHER_ID }
  const issue = (launchId, ids) => issueCycleGrant({
    ...owner, launchId, engine, pluginsDir, homeDir, maxConcurrent: 1, supersedeRevoked: true,
    nodes: Object.fromEntries(ids.map(id => [id, { host: 'dsh', model }])),
  })
  const conductor = engine.open(root, { homeDir, pluginsDir, drivingHost: 'codex' }).conductor
  const complete = async node => {
    await conductor.handoff({ cycle: 'demo', node, status: 'completed', summary: 'fixture complete' })
    await conductor.settle({ cycle: 'demo', node })
  }

  // Ensure all pending ledger writes are consumed before the grant-only notification.
  await settle()
  assert.deepEqual(opens, [])
  await issue('first', [a, b])
  await until(() => first.relay.status.dispatches === 1, { what: 'the first grant to wake the waiting relay' })
  await first.launcher.transition('draining')
  assert.equal(first.readBinding(), null)
  assert.equal(first.relay.status.watcherActive, false)
  await complete(a)

  const second = await start('second')
  await until(() => second.relay.status.lastAction?.code === 'waiting-for-grant')
  assert.deepEqual(opens, [['first', a]])
  revokeCycleGrant(owner)
  await settle()
  assert.equal(second.relay.status.watcherActive, true, 'old grant revocation must leave room for a new grant')
  await issue('second', [b])
  await until(() => second.relay.status.dispatches === 1, { what: 'the replacement grant to wake the new launch' })
  assert.deepEqual(opens, [['first', a], ['second', b]])
  await complete(b)
  await second.relay.waitUntilState('stopped')
  assert.equal(second.relay.status.stoppedReason.code, 'cycle-complete')
  assert.equal(second.readBinding(), null)
})

test('the real record watcher fires on ledger writes and closes cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sw-relay-watch-'))
  let changes = 0
  let watcher = null
  try {
    // The ledger exists before the relay attaches (a grant cannot be issued without it);
    // the watcher proves write events, not directory creation.
    const ledger = join(root, '.superworker')
    mkdirSync(ledger, { recursive: true })
    watcher = createRecordWatcher(root, () => { changes += 1 }, () => {})
    writeFileSync(join(ledger, 'state.json'), '{"cycles":[]}\n', 'utf8')
    await until(() => changes >= 1, { timeoutMs: 2000, what: 'the state.json write to be seen' })
    changes = 0
    writeFileSync(join(ledger, 'ideas.json'), '{"nodes":[]}\n', 'utf8')
    await until(() => changes >= 1, { timeoutMs: 2000, what: 'the ideas.json write to be seen' })
    assert.equal(watcher.active, true)
  } finally {
    watcher?.close()
    rmSync(root, { recursive: true, force: true })
  }
  assert.equal(watcher.active, false)
})

test('a missing ledger fails the watcher closed instead of watching nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sw-relay-watch-missing-'))
  const errors = []
  let watcher = null
  try {
    watcher = createRecordWatcher(root, () => {}, (error) => errors.push(error))
    assert.equal(errors.length >= 1, true, 'watching a ledger that is not there errors immediately')
    assert.equal(watcher.active, false)
    const relay = new DesktopLifecycleRelay({
      workspaceRoot: root, cycle: 'missing', createWatcher: createRecordWatcher,
      preview: () => assert.fail('must not preview without watcher'), advance: () => assert.fail('must not advance'),
    }).start()
    assert.equal(relay.status.state, 'stopped')
    assert.equal(relay.status.watcherActive, false)
    assert.equal(relay.status.stoppedReason.code, 'watcher-failed')
  } finally {
    watcher?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('relay lifecycle edges: idempotent start, resume no-op, stop before start, watcher failure', async () => {
  const { relay, script } = makeScriptedRelay({ plans: [READY_PLAN()] })
  relay.start()
  relay.start()
  relay.start()
  await until(() => script.previewCalls.length === 1, { what: 'the single start attempt' })
  await settle()
  assert.equal(script.previewCalls.length, 1, 'start is idempotent')
  relay.resume()
  await settle()
  assert.equal(script.previewCalls.length, 1, 'resume while watching does nothing')

  const early = makeScriptedRelay({})
  early.relay.stop('the launch faulted before the relay started')
  assert.equal(early.relay.status.state, 'stopped')
  early.relay.resume()
  assert.equal(early.relay.status.state, 'stopped', 'a stopped relay never restarts itself')

  const watcherFail = makeScriptedRelay({ plans: [READY_PLAN()] })
  watcherFail.relay.start()
  watcherFail.watcher.onError(new Error('EPERM: ledger dir vanished'))
  await watcherFail.relay.waitUntilState('stopped')
  assert.equal(watcherFail.relay.status.stoppedReason.code, 'watcher-failed')
  assert.equal(watcherFail.watcher.closed, true)
})
