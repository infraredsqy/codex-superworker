#!/usr/bin/env node
/**
 * The desktop-lifecycle relay (node ⑥): authorized auto-advance that exists only while the
 * shared desktop launch is open.
 *
 * The launcher process is the relay's whole lifetime: it boots with the desktop, and a true
 * desktop exit recycles the launch and stops the relay with it — no resident daemon, no second
 * dispatch route, no cross-host re-targeting. The relay subscribes to two notification kinds and
 * never polls:
 *   1. launcher lifecycle transitions (`open`, `desktop-lost`, `faulted`, `draining`, `closed`);
 *   2. changes to the workspace's authoritative records (the engine's ledger and the cycle's
 *      own grant, including its first issuance after the desktop opened).
 * Every trigger re-reads the authoritative plan (`previewCycleAdvance`) before anything happens,
 * so duplicate, coalesced and out-of-order notifications are side-effect free, and only real
 * settlement (node records) or authoritative state change can start the next authorized wave.
 *
 * Stop discipline (contract `docs/cycle-advance-contract.md` §7): the relay holds one fixed
 * `dispatcherId`; `pending-check`, `awaiting-visible`, revoked/expired/tampered grants,
 * checkpoint/shelved stop gates, `dispatcher-mismatch` and a finished line latch the relay shut
 * (watcher closed, human reconciliation required). `paused`, transient `blocked` codes
 * (`cycle-busy`, engine gates), missing grants, grants from previous launches and `idle`
 * stand by — still watching, never dispatching. The relay
 * never clears locks or claims, never retries a pending-check, and never aborts an attempt that
 * already left this process: on stop its outcome is recorded as facts, nothing more.
 *
 * Zero credentials: status and logs carry ids, codes and counts only — no tokens, no proxy
 * values, no prompt bodies (prompts are hashed inside the cycle-advance module).
 *
 * Library: new DesktopLifecycleRelay({ workspaceRoot, cycle, preview, advance, createWatcher })
 * Wiring:  attachRelay(launcher, relay); buildDesktopRelay({ config, launcher }) builds the real one.
 */
import { watch } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const DEFAULT_RELAY_DISPATCHER_ID = 'desktop-launcher-relay'
export const RELAY_SETTLE_MS = 250

/** Same shape as the cycle-advance module's safe-segment rule (kept local so the relay core
 *  stays dependency-free; the authoritative check still runs inside previewCycleAdvance). */
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const ALLOWED_RELAY_KEYS = new Set(['workspaceRoot', 'cycle', 'dispatcherId', 'threadCwd', 'settleMs'])
/** Blocked codes that never resolve on their own: only a human decision can clear them. */
const LATCH_CODES = new Set([
  'dispatcher-mismatch', 'grant-revoked', 'grant-expired',
  'grant-unreadable', 'grant-invalid', 'grant-tampered', 'workspace-mismatch', 'cycle-mismatch',
  'checkpoint-stop', 'shelved-stop',
])
const MANUAL_HANDOFF_MESSAGE = 'the grant belongs to another dispatcher, so this relay cannot prove it is the only advancing host — standing down at a manual handoff point; reconcile the records and re-authorize by hand'

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeIdentifier(value, label) {
  if (typeof value !== 'string' || !SAFE_SEGMENT_PATTERN.test(value) || value.includes('..')) {
    throw new Error(`relay config: ${label} must be a safe identifier (got ${JSON.stringify(value ?? null)})`)
  }
  return value
}

/**
 * Parse the optional `relay` block of the launcher config. `undefined` / `null` / `false` mean
 * "relay off" (null). Unknown keys are refused — the launcher never guesses relay intent.
 */
export function relayConfigOf(config) {
  const relay = config?.relay
  if (relay === undefined || relay === null || relay === false) return null
  if (!isPlainObject(relay)) throw new Error('relay config: the relay block must be an object')
  for (const key of Object.keys(relay)) {
    if (!ALLOWED_RELAY_KEYS.has(key)) throw new Error(`relay config: unknown key "${key}"`)
  }
  const workspaceRoot = relay.workspaceRoot
  if (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot)) {
    throw new Error('relay config: workspaceRoot must be an absolute path')
  }
  const out = { workspaceRoot: resolve(workspaceRoot), cycle: safeIdentifier(relay.cycle, 'cycle') }
  if (relay.dispatcherId !== undefined) {
    out.dispatcherId = safeIdentifier(relay.dispatcherId, 'dispatcherId')
    if (out.dispatcherId !== DEFAULT_RELAY_DISPATCHER_ID) {
      throw new Error(`relay config: dispatcherId must be ${DEFAULT_RELAY_DISPATCHER_ID}; the desktop may not act for another dispatcher`)
    }
  }
  if (relay.threadCwd !== undefined) {
    if (typeof relay.threadCwd !== 'string' || !isAbsolute(relay.threadCwd)) {
      throw new Error('relay config: threadCwd must be an absolute path')
    }
    out.threadCwd = resolve(relay.threadCwd)
  }
  if (relay.settleMs !== undefined) {
    const settleMs = Number(relay.settleMs)
    if (!Number.isInteger(settleMs) || settleMs < 0 || settleMs > 5000) {
      throw new Error('relay config: settleMs must be an integer within 0..5000')
    }
    out.settleMs = settleMs
  }
  return out
}

/**
 * Watch parent directories to survive atomic record replacement. A fresh workspace may lack
 * every directory below the ledger. Follow the grant path as it appears without writing to
 * the workspace, recursively watching worktrees or reacting to our own audit/claim writes.
 */
export function createRecordWatcher(workspaceRoot, onChange, onError = () => {}, cycle) {
  const ledgerDir = join(resolve(workspaceRoot), '.superworker')
  const parents = cycle === undefined ? [] : ['meta', 'cycle-advance', 'grants']
  const watchers = []
  let closed = false
  function closeFrom(depth) {
    while (watchers.length > depth) watchers.pop().close()
  }
  function close() {
    closed = true
    closeFrom(0)
  }
  function fail(error) {
    if (closed) return
    close()
    onError(error)
  }
  function follow(dir, depth) {
    const child = parents[depth]
    let watcher
    try {
      watcher = watch(dir, { persistent: false }, (event, name) => {
        if (closed || watcher !== watchers[depth]) return
        if (child && (!name || (name === child && event === 'rename'))) {
          closeFrom(depth + 1)
          follow(join(dir, child), depth + 1)
          // Creation may already have populated the whole subtree before we attached.
          if (!closed) onChange()
        } else if (!name || (depth === 0 && (name === 'state.json' || name === 'ideas.json')) ||
          (depth > 0 && !child && name === `${cycle}.json`)) {
          onChange()
        }
      })
    } catch (error) {
      if (depth === 0 || error.code !== 'ENOENT') fail(error)
      return
    }
    watcher.on('error', (error) => { if (watcher === watchers[depth]) fail(error) })
    watchers.push(watcher)
    if (child) follow(join(dir, child), depth + 1)
  }
  follow(ledgerDir, 0)
  return { close, get active() { return !closed } }
}

/**
 * The relay state machine. States: `idle` → `watching` ⇄ `paused` → `stopped`.
 * The production builder pins the launch identity. Every wave carries a live check of the
 * connection generation as well, since a reconnection can race an outstanding preview.
 */
export class DesktopLifecycleRelay {
  constructor({
    workspaceRoot, cycle, dispatcherId = DEFAULT_RELAY_DISPATCHER_ID, launchId,
    isCurrentLaunch = () => true, onListening = () => {},
    preview, advance, createWatcher, log = () => {}, settleMs = RELAY_SETTLE_MS,
    now = () => new Date().toISOString(),
  } = {}) {
    if (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot)) throw new Error('DesktopLifecycleRelay: workspaceRoot must be an absolute path')
    this.workspaceRoot = resolve(workspaceRoot)
    this.cycle = cycle
    this.dispatcherId = dispatcherId
    this.#launchId = launchId
    this.#isCurrentLaunch = isCurrentLaunch
    this.#onListening = onListening
    if (typeof preview !== 'function') throw new Error('DesktopLifecycleRelay: preview(input) is required')
    if (typeof advance !== 'function') throw new Error('DesktopLifecycleRelay: advance(input) is required')
    if (typeof createWatcher !== 'function') throw new Error('DesktopLifecycleRelay: createWatcher is required')
    this.#preview = preview
    this.#advance = advance
    this.#createWatcher = createWatcher
    this.#log = log
    this.#settleMs = settleMs
    this.#now = now
  }

  #preview
  #advance
  #launchId
  #isCurrentLaunch
  #onListening
  #generation = 0
  #createWatcher
  #log
  #settleMs
  #now
  #state = 'idle'
  #watcher = null
  #timer = null
  #pending = false
  #running = false
  #attempts = 0
  #dispatches = 0
  #startedAt = null
  #pausedReason = null
  #pauseWhenStarted = null
  #stoppedReason = null
  #lastTrigger = null
  #lastAction = null

  get status() {
    return {
      state: this.#state,
      workspaceRoot: this.workspaceRoot,
      cycle: this.cycle,
      dispatcherId: this.dispatcherId,
      watcherActive: this.#watcher !== null,
      startedAt: this.#startedAt,
      pausedReason: this.#pausedReason,
      stoppedReason: this.#stoppedReason === null ? null : { ...this.#stoppedReason },
      lastTrigger: this.#lastTrigger === null ? null : { ...this.#lastTrigger },
      lastAction: this.#lastAction === null ? null : { ...this.#lastAction },
      attempts: this.#attempts,
      dispatches: this.#dispatches,
    }
  }

  /** Begin watching. Idempotent; a latched (stopped) relay never restarts itself. */
  start() {
    if (this.#state !== 'idle') return this
    this.#state = 'starting'
    this.#startedAt = this.#now()
    const fail = (error) => this.#latch('watcher-failed', `the workspace record watcher failed: ${error instanceof Error ? error.message : String(error)}`)
    try {
      const watcher = this.#createWatcher(this.workspaceRoot, () => this.#trigger('record-change'), fail, this.cycle)
      // fs.watch may fail synchronously and already have called fail().
      if (this.#state === 'stopped') {
        watcher?.close()
        return this
      }
      this.#watcher = watcher
      this.#onListening({ workspaceRoot: this.workspaceRoot, cycle: this.cycle })
    } catch (error) {
      fail(error)
      return this
    }
    this.#log(`watching the ledger of ${this.workspaceRoot} (cycle ${this.cycle}, dispatcher ${this.dispatcherId})`)
    if (this.#pauseWhenStarted !== null) {
      this.#state = 'paused'
      this.#pausedReason = this.#pauseWhenStarted
      this.#pauseWhenStarted = null
      this.#log(`paused before the first attempt: ${this.#pausedReason}`)
      return this
    }
    this.#state = 'watching'
    this.#trigger('start')
    return this
  }

  /** Pause new dispatch (desktop connection lost). An attempt already running is not aborted. */
  pause(reason = 'paused') {
    if (this.#state === 'stopped') return
    if (this.#state === 'idle' || this.#state === 'starting') {
      this.#pauseWhenStarted = reason
      return
    }
    if (this.#state === 'watching') {
      this.#generation += 1
      this.#state = 'paused'
      this.#pausedReason = reason
      this.#pending = false
      this.#clearTimer()
      this.#log(`paused: ${reason}`)
    }
  }

  /** Resume after the launcher verified the same desktop connection again (or start the relay). */
  resume() {
    if (this.#state === 'stopped') return // latched shut: only a human restart re-arms the relay
    if (this.#state === 'idle') { this.#pauseWhenStarted = null; this.start(); return }
    if (this.#state === 'starting') { this.#pauseWhenStarted = null; return }
    if (this.#state === 'paused') {
      this.#state = 'watching'
      this.#pausedReason = null
      this.#log('resumed on the verified same connection')
      this.#trigger('resume')
    }
  }

  /**
   * Stop for good (desktop exit, launch fault). The watcher closes now; an attempt already in
   * flight is left alone and its outcome is recorded as facts when it settles.
   */
  stop(reason = 'stopped') {
    this.#latch('relay-stopped', reason)
  }

  #clearTimer() {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
  }

  /** Coalesce a notification into one attempt; triggers during a running attempt queue one recheck. */
  #trigger(reason) {
    this.#lastTrigger = { at: this.#now(), reason }
    if (this.#state !== 'watching') return
    this.#pending = true
    if (this.#running || this.#timer !== null) return
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#drain()
    }, this.#settleMs)
    this.#timer.unref?.()
  }

  #drain() {
    if (this.#running) return
    this.#running = true
    void (async () => {
      try {
        while (this.#pending && this.#state === 'watching') {
          this.#pending = false
          await this.#attemptOnce()
        }
      } finally {
        this.#running = false
      }
    })()
  }

  async #attemptOnce() {
    const generation = this.#generation
    const isDispatchAllowed = () => this.#state === 'watching' && generation === this.#generation && this.#isCurrentLaunch()
    if (!isDispatchAllowed()) return
    this.#attempts += 1
    const input = {
      workspaceRoot: this.workspaceRoot, cycle: this.cycle, dispatcherId: this.dispatcherId,
      ...(this.#launchId === undefined ? {} : { launchId: this.#launchId }),
    }
    let plan
    try {
      plan = await this.#preview(input)
    } catch (error) {
      if (!isDispatchAllowed()) return
      this.#latch(error?.code ?? 'preview-failed', `the authoritative plan could not be read: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!isDispatchAllowed()) return
    if (!isPlainObject(plan)) {
      this.#latch('preview-invalid', 'the preview did not return a plan object')
      return
    }
    if (plan.canAdvance === true) {
      await this.#runAdvance({ ...input, expectedGrantId: plan.grantId, isDispatchAllowed })
      return
    }
    this.#applyOutcome({ action: plan.status, blocked: Array.isArray(plan.blocked) ? plan.blocked : [] })
  }

  async #runAdvance(input) {
    let receipt
    try {
      receipt = await this.#advance(input)
    } catch (error) {
      if (error?.code === 'dispatch-stopped' && !input.isDispatchAllowed()) return
      this.#latch(error?.code ?? 'advance-failed', `the advance did not return a receipt; reconcile the records before resuming: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!isPlainObject(receipt)) {
      this.#latch('advance-invalid', 'the advance did not return a receipt object')
      return
    }
    this.#dispatches += Array.isArray(receipt.dispatched) ? receipt.dispatched.length : 0
    this.#applyOutcome({
      action: receipt.action,
      blocked: Array.isArray(receipt.blocked) ? receipt.blocked : [],
      dispatched: Array.isArray(receipt.dispatched) ? receipt.dispatched : [],
      refused: Array.isArray(receipt.refused) ? receipt.refused : [],
    })
  }

  /** Map one outcome to latch / standby. Reads codes only — never payloads. */
  #applyOutcome({ action, blocked = [], dispatched = [], refused = [] }) {
    const codes = blocked.map((entry) => entry?.code).filter((code) => typeof code === 'string')
    const dispatchedIds = dispatched.map((entry) => entry?.nodeId).filter((id) => typeof id === 'string')
    const refusedCodes = refused.map((entry) => entry?.code).filter((code) => typeof code === 'string')
    if (codes.includes('manual-handoff') || refusedCodes.includes('manual-handoff')) {
      return this.#latch('manual-handoff', 'the host cannot confirm execute-only-v1; hand off manually after checking any sessions already opened')
    }
    if (action === 'awaiting_visible' || action === 'awaiting-visible') {
      return this.#latch('awaiting-visible', 'a desktop chat waits for the user to confirm it is visible in the sidebar; the relay never sends and never bypasses the human gate')
    }
    if (action === 'pending_check' || action === 'pending-check') {
      return this.#latch('pending-check', 'unresolved in-flight/pending-check records require human reconciliation; the relay never retries them')
    }
    if (action === 'refused') {
      if (refusedCodes.includes('dispatcher-mismatch')) return this.#latch('dispatcher-mismatch', MANUAL_HANDOFF_MESSAGE)
      return this.#standby('refused', `the wave was refused before anything left this process (${refusedCodes.join(', ') || 'unspecified'}); waiting for the next authoritative change`)
    }
    if (action === 'dispatched') {
      return this.#standby('dispatched', `dispatched ${dispatchedIds.join(', ') || 'no node'}; the next settlement notification may open the next wave`)
    }
    // After a manual grant is revoked it remains on disk for audit. A freshly opened
    // desktop must still be able to receive a new, explicitly superseding authorization.
    const previousOwnerStopped = codes.includes('dispatcher-mismatch') && codes.includes('grant-revoked')
    if (previousOwnerStopped || codes.includes('launch-mismatch') || codes.includes('grant-missing')) {
      return this.#standby('waiting-for-grant', 'waiting for a grant bound to this launch')
    }
    if (codes.includes('dispatcher-mismatch')) return this.#latch('dispatcher-mismatch', MANUAL_HANDOFF_MESSAGE)
    const latchedCode = codes.find((code) => LATCH_CODES.has(code))
    if (latchedCode !== undefined) {
      const entry = blocked.find((item) => item?.code === latchedCode)
      return this.#latch(latchedCode, entry?.message ?? latchedCode)
    }
    if (action === 'revoked') return this.#latch('grant-revoked', 'the cycle grant is revoked; re-authorization is a human decision')
    if (action === 'stopped') return this.#latch('stop-gate', 'the line sits at a human stop gate (checkpoint approval or shelved stop)')
    if (action === 'complete') return this.#latch('cycle-complete', 'every granted node is completed; the relay has nothing left to advance')
    // `paused`, `blocked` (cycle-busy, engine gates, budget) and `idle` stand by: still
    // watching, never dispatching — the next authoritative change re-checks honestly.
    return this.#standby(action === 'idle' ? 'idle' : 'blocked', `standing by (${action}${codes.length > 0 ? `: ${codes.join(', ')}` : ''})`)
  }

  #latch(code, message) {
    if (this.#state === 'stopped') return
    this.#state = 'stopped'
    this.#pending = false
    this.#clearTimer()
    this.#watcher?.close()
    this.#watcher = null
    try { this.#onListening(null) } catch { this.#log('could not clear relay availability from the launch record') }
    this.#stoppedReason = { code, message }
    this.#log(`latched shut (${code}): ${message}`)
  }

  #standby(code, message) {
    this.#lastAction = { at: this.#now(), kind: 'standby', code, message }
    this.#log(`${code}: ${message}`)
  }

  async waitUntilState(wanted, { timeoutMs = 4000 } = {}) {
    const startedAt = Date.now()
    for (;;) {
      if (this.#state === wanted) return
      if (Date.now() - startedAt > timeoutMs) throw new Error(`the relay stayed in ${this.#state} instead of reaching ${wanted} within ${timeoutMs}ms`)
      await new Promise((resolvePace) => setTimeout(resolvePace, 5))
    }
  }
}

/** Wire a relay to launcher lifecycle transitions; seeds from the launcher's current state. */
export function attachRelay(launcher, relay) {
  const applyState = (state, reason) => {
    if (state === 'open') relay.resume()
    else if (state === 'desktop-lost') relay.pause(reason ?? 'the desktop connection dropped')
    else if (state === 'faulted') relay.stop(reason ?? 'the launch faulted')
    else if (state === 'draining' || state === 'closed') relay.stop(reason ?? 'the launch is recycling')
  }
  const off = launcher.onEvent((event) => {
    if (event?.type === 'state') applyState(event.payload?.state, event.payload?.reason)
  })
  applyState(launcher.state, launcher.stateReason)
  return off
}

/**
 * Build the real relay from the launcher config's optional `relay` block, binding this launch's
 * own verified service connection for codex-routed nodes. Returns null when `config.relay` is
 * absent (relay off; manual dispatch untouched). Throws when the relay cannot bind — the caller
 * logs and continues without the relay rather than failing the launch.
 *
 * `overrides` exists for isolated tests: `{ preview, advance, executorFactory, engineLoader,
 * createWatcher, hostsProbe, homeDir }`. Production uses the packaged cycle-advance module,
 * bundled engine and host executors.
 */
export async function buildDesktopRelay({ config, launcher, log = () => {}, overrides = {} } = {}) {
  const relay = relayConfigOf(config ?? {})
  if (relay === null) return null
  const connection = launcher.relayConnection()
  if (connection === null) {
    throw new Error('the launch service connection is not confirmed yet; the relay cannot bind to this launch')
  }
  const launchId = safeIdentifier(launcher.launchId, 'launchId')
  const workspaceRoot = relay.workspaceRoot
  const dispatcherId = relay.dispatcherId ?? DEFAULT_RELAY_DISPATCHER_ID
  const settleMs = relay.settleMs ?? RELAY_SETTLE_MS
  const vendorRoot = join(fileURLToPath(new URL('..', import.meta.url)), 'vendor', 'superworker-core')
  const pluginsDir = join(vendorRoot, 'plugins')

  const createWatcher = overrides.createWatcher ?? createRecordWatcher
  let boundPreview = overrides.preview ?? null
  let boundAdvance = overrides.advance ?? null
  if (boundPreview === null || boundAdvance === null) {
    const loadEngine = overrides.engineLoader ?? (() => import(pathToFileURL(join(vendorRoot, 'dist', 'index.mjs')).href))
    const engine = await loadEngine()
    const cycleAdvance = await import('../mcp/cycle-advance.mjs')
    const { createHostsProbe } = await import('../mcp/hosts-probe.mjs')
    const hostsProbe = overrides.hostsProbe ?? createHostsProbe({ env: { ...process.env, CODEX_HOME: connection.codexHome } })
    const options = { engine, hostsProbe, vendorRoot, pluginsDir, homeDir: overrides.homeDir }
    boundPreview ??= (input) => {
      // The user may create the cycle *after* opening this desktop. No graph lookup or host
      // discovery is needed while waiting for its first grant.
      const stored = cycleAdvance.readCycleGrant(input.workspaceRoot, input.cycle)
      if (!stored.ok && stored.code === 'grant-missing') {
        return { canAdvance: false, status: 'blocked', blocked: [{ code: stored.code }] }
      }
      return cycleAdvance.previewCycleAdvance({ ...input, ...options })
    }
    if (boundAdvance === null) {
      const executorFactory = overrides.executorFactory ?? (() => createRelayExecutorRouter({
        workspaceRoot, threadCwd: relay.threadCwd, probe: hostsProbe, launchId,
        installation: { stateRoot: launcher.stateRoot, codexHome: connection.codexHome, exe: connection.exe },
      }))
      boundAdvance = async (input) => {
        const executor = await executorFactory()
        if (!input.isDispatchAllowed()) return { action: 'paused' }
        return cycleAdvance.advanceCycle({ ...input, ...options, executor })
      }
    }
  }

  return new DesktopLifecycleRelay({
    workspaceRoot, cycle: relay.cycle, dispatcherId, settleMs, launchId,
    isCurrentLaunch: () => launcher.launchId === launchId && launcher.state === 'open',
    onListening: (binding) => launcher.setRelayBinding?.(binding),
    preview: boundPreview, advance: boundAdvance, createWatcher, log,
  })
}

/** Indirect so tests can stub the router module without pulling its real dependencies. */
async function createRelayExecutorRouter({ workspaceRoot, threadCwd, probe, installation, launchId }) {
  const [{ createRelayExecutor }, { createDshExecutor, defaultDshDeps }, { createAntigravityExecutor }, { createDesktopExecutor }] = await Promise.all([
    import('../mcp/relay-executor.mjs'),
    import('../mcp/dsh/dsh-dispatch.mjs'),
    import('../mcp/antigravity-dispatch.mjs'),
    import('../mcp/desktop/executor.mjs'),
  ])
  const auditDir = join(workspaceRoot, '.superworker', 'meta')
  return createRelayExecutor({
    dsh: createDshExecutor(defaultDshDeps(), { workspaceRoot, auditFile: join(auditDir, 'dsh-dispatch-audit.jsonl') }),
    antigravity: createAntigravityExecutor({ probe, workspaceRoot, auditFile: join(auditDir, 'antigravity-dispatch-audit.jsonl') }),
    desktop: createDesktopExecutor({ workspaceRoot, threadCwd, installation, expectedLaunchId: launchId }),
  })
}
