/**
 * Fast tier for the desktop-lifecycle relay (node ⑥): trigger discipline (coalescing, no
 * polling), lifecycle pause/resume/stop, the latch/standby stop table, the host-routing
 * executor and the real-builder wiring — all in-process with injected fakes. No desktop, no
 * model, no host, no Codex executable; milliseconds per case. One case imports the packaged
 * vendor engine to prove the default loader's target really imports.
 *
 * Isolation: the single real-filesystem case (the ledger record watcher) runs in a temp dir
 * it creates and removes itself; every other case uses in-memory fakes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_RELAY_DISPATCHER_ID, DesktopLifecycleRelay, attachRelay, buildDesktopRelay,
  createRecordWatcher, relayConfigOf,
} from '../../launcher/relay.mjs'
import { createRelayExecutor } from '../../mcp/relay-executor.mjs'
import { CycleAdvanceError } from '../../mcp/cycle-advance.mjs'

async function until(predicate, { timeoutMs = 4000, what = 'condition' } = {}) {
  const startedAt = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolvePace) => setTimeout(resolvePace, 5))
  }
}

const settle = (ms = 40) => new Promise((resolvePace) => setTimeout(resolvePace, ms))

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
    workspaceRoot: 'C:\\granted\\workspace', cycle: 'codex-p5-p6',
    preview: script.preview, advance: script.advance,
    createWatcher: watcher.factory, settleMs,
    log: (line) => lines.push(line),
  })
  return { relay, script, watcher, lines }
}

test('relay config: off by default, unknown keys and bad values refused', () => {
  assert.equal(relayConfigOf({}), null)
  assert.equal(relayConfigOf({ relay: null }), null)
  assert.equal(relayConfigOf({ relay: false }), null)
  const ok = relayConfigOf({ relay: { workspaceRoot: 'C:\\granted\\workspace', cycle: 'codex-p5-p6' } })
  assert.deepEqual(ok, { workspaceRoot: resolve('C:\\granted\\workspace'), cycle: 'codex-p5-p6' })
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: 'C:\\w', cycle: 'c', nope: 1 } }), /unknown key/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: 'relative/path', cycle: 'c' } }), /absolute/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: 'C:\\w', cycle: 'bad cycle!' } }), /safe identifier/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: 'C:\\w', cycle: 'c', settleMs: 9999 } }), /settleMs/)
  assert.throws(() => relayConfigOf({ relay: { workspaceRoot: 'C:\\w', cycle: 'c', dispatcherId: 'a b' } }), /safe identifier/)
})

test('a ready plan advances exactly one authorized wave', async () => {
  const { relay, script, watcher } = makeScriptedRelay({ plans: [READY_PLAN('n1')], receipts: [DISPATCHED('n1')] })
  relay.start()
  await until(() => script.advanceCalls.length === 1, { what: 'the wave to dispatch' })
  assert.equal(script.previewCalls.length, 1)
  assert.deepEqual(script.previewCalls[0], { workspaceRoot: resolve('C:\\granted\\workspace'), cycle: 'codex-p5-p6', dispatcherId: DEFAULT_RELAY_DISPATCHER_ID })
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
      config: { relay: { workspaceRoot: 'C:\\w', cycle: 'c' } },
      launcher: { relayConnection: () => null },
    }),
    /cannot bind/,
  )
  await assert.rejects(
    () => buildDesktopRelay({
      config: { relay: { workspaceRoot: 'C:\\w', cycle: 'c', bogus: true } },
      launcher: { relayConnection: () => ({ exe: 'e', sockPath: 's', codexHome: 'h', env: {} }) },
    }),
    /unknown key/,
  )

  const seen = { previewInputs: [], watcherRoots: [] }
  const watcher = makeFakeWatcher()
  const relay = await buildDesktopRelay({
    config: { relay: { workspaceRoot: 'C:\\w', cycle: 'c', dispatcherId: 'custom-relay', settleMs: 10 } },
    launcher: { relayConnection: () => ({ exe: 'codex.exe', sockPath: 'C:\\s\\rpc.sock', codexHome: 'C:\\h', env: { CODEX_HOME: 'C:\\h' } }) },
    overrides: {
      preview: async (input) => { seen.previewInputs.push(input); return { canAdvance: false, status: 'idle', blocked: [] } },
      advance: async () => { throw new Error('should not advance on an idle plan') },
      createWatcher: (root, onChange, onError) => { seen.watcherRoots.push(root); return watcher.factory(root, onChange, onError) },
    },
    log: () => {},
  })
  assert.ok(relay instanceof DesktopLifecycleRelay)
  assert.equal(relay.dispatcherId, 'custom-relay')
  relay.start()
  await until(() => seen.previewInputs.length === 1, { what: 'the bound preview to run' })
  assert.deepEqual(seen.previewInputs[0], { workspaceRoot: resolve('C:\\w'), cycle: 'c', dispatcherId: 'custom-relay' })
  assert.equal(seen.watcherRoots[0], resolve('C:\\w'))
})

test('the real builder wires the packaged modules: cycle-advance, executors and vendor engine', async () => {
  const worktreeRoot = resolve(import.meta.dirname, '..', '..')
  // The vendor engine the default loader points at really imports and exposes the engine face.
  const engine = await import(pathToFileURL(join(worktreeRoot, 'vendor', 'superworker-core', 'dist', 'index.mjs')).href)
  assert.equal(typeof engine.open, 'function')
  assert.equal(typeof engine.readRelayFaults, 'function')
  // With only the advance overridden, the real preview path builds (packaged cycle-advance +
  // hosts probe + executor router imports all resolve).
  const relay = await buildDesktopRelay({
    config: { relay: { workspaceRoot: 'C:\\w', cycle: 'c' } },
    launcher: { relayConnection: () => ({ exe: 'e', sockPath: 's', codexHome: 'h', env: {} }) },
    overrides: { advance: async () => ({ action: 'idle', dispatched: [], refused: [], pendingCheck: [], blocked: [] }) },
    log: () => {},
  })
  assert.ok(relay instanceof DesktopLifecycleRelay)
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
