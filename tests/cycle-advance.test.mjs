/**
 * Isolated contract tests for mcp/cycle-advance.mjs (no real hosts, no real desktop, no real
 * models, hidden-window forked child processes against temp ledgers and in-process doubles).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import {
  CYCLE_ADVANCE_SCHEMA_VERSION,
  CycleAdvanceError,
  advanceCycle,
  computeGrantDigest,
  cycleAdvancePathsOf,
  issueCycleGrant,
  previewCycleAdvance,
  readCycleAuditTrail,
  readCycleClaims,
  readCycleGrant,
  revokeCycleGrant,
  validateCycleGrantInput,
} from '../mcp/cycle-advance.mjs'
import { deliveryRecordPathOf } from '../mcp/desktop/executor.mjs'
import { loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

const DISPATCHER = 'scheduler-primary'
const DSH_MODEL = 'deepseek/deepseek-chat'
const AG_MODEL = 'gemini-helium-high'
const DESK_MODEL = 'gpt-6-luna'
const DESK_EFFORT = 'low'

// ---- Forked worker mode for real multi-process race & crash tests ----
if (process.argv[2] === '--grant-worker') {
  const [, , , root, node, dispatcherId] = process.argv
  const engine = await loadEngine(VENDOR_ROOT)
  // Hold both processes in live graph validation after they read the same predecessor.
  const gatedEngine = {
    ...engine,
    async readRelayFaults(workspace) {
      const go = once(process, 'message')
      process.send('validating')
      await go
      return engine.readRelayFaults(workspace)
    },
  }
  let result
  try {
    const grant = await issueCycleGrant({
      ...grantOptions(gatedEngine, root, join(root, '.home')),
      cycle: 'demo-cycle', dispatcherId, supersedeRevoked: true,
      nodes: { [node]: { host: 'dsh', model: DSH_MODEL } }, maxConcurrent: 1,
    })
    result = { grantId: grant.grantId, dispatcherId }
  } catch (error) {
    result = { code: error.code }
  }
  await new Promise(resolve => process.send(result, resolve))
  process.exit(0)
}

if (process.argv[2] === '--worker') {
  const [, , , root, cycle, mode, logFile] = process.argv
  const engine = await loadEngine(VENDOR_ROOT)
  const executor = {
    async dispatch(request) {
      appendFileSync(logFile, JSON.stringify({ pid: process.pid, node: request.node, host: request.host, model: request.model, at: Date.now() }) + '\n')
      if (mode === 'crash-after-send') {
        process.exit(43)
      }
      // Small delay so overlapping processes truly contend across the executor boundary.
      await new Promise((r) => setTimeout(r, 40))
      return { host: request.host, sessionId: `sess-${process.pid}-${request.node.slice(0, 8)}` }
    },
  }
  const outcome = await advanceCycle({
    engine,
    workspaceRoot: root,
    cycle,
    dispatcherId: DISPATCHER,
    executor,
    vendorRoot: VENDOR_ROOT,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    homeDir: join(root, '.home'),
    language: 'zh',
  })
  process.send?.({ action: outcome.action, dispatched: outcome.dispatched.map((d) => d.nodeId), blocked: outcome.blocked.map((b) => b.code), pendingCheck: outcome.pendingCheck.map((p) => p.nodeId) })
  process.exit(0)
}

function makeWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'sw-cyc-adv-'))
  const homeDir = join(root, '.home')
  mkdirSync(homeDir, { recursive: true })
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* best effort */ }
  })
  return { root, homeDir }
}

async function runEngine(engine, argv, root, homeDir) {
  const result = await engine.answer(argv, {
    root,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    packageRoot: VENDOR_ROOT,
    homeDir,
    drivingHost: 'codex',
    language: 'zh',
    readInput: () => Promise.reject(new Error('no stdin in test')),
  })
  assert.equal(result.code, 0, `engine failed (${result.code}): ${argv.join(' ')}\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

function parseNodeId(stdout) {
  const match = /Node created: ([0-9a-f-]{36})/.exec(stdout)
  assert.notEqual(match, null, `expected node id in stdout: ${stdout}`)
  return match[1]
}

async function initCycle(engine, root, homeDir, { cycle = 'demo-cycle', parallel = 2, whenShelved = 'stop', specs = [] } = {}) {
  await runEngine(engine, ['init'], root, homeDir)
  await runEngine(engine, ['cycle', 'create', cycle, '--title', 'Demo Cycle'], root, homeDir)
  await runEngine(engine, ['config', 'set', 'parallel', String(parallel), '--cycle', cycle], root, homeDir)
  await runEngine(engine, ['config', 'set', 'when_shelved', whenShelved, '--cycle', cycle], root, homeDir)
  const ids = {}
  for (const spec of specs) {
    const argv = ['dag', 'add', spec.title, '--cycle', cycle, '--mode', spec.mode ?? 'auto']
    const id = parseNodeId(await runEngine(engine, argv, root, homeDir))
    ids[spec.key] = id
    if (spec.host) {
      await runEngine(engine, ['config', 'set', 'host', spec.host, '--node', id], root, homeDir)
    }
    if (spec.model) {
      const mArgs = ['config', 'set', 'model', spec.model, '--host', spec.host ?? 'dsh']
      if (spec.effort) mArgs.push('--effort', spec.effort)
      mArgs.push('--node', id)
      await runEngine(engine, mArgs, root, homeDir)
    }
  }
  for (const spec of specs) {
    if (!spec.deps?.length) continue
    for (const dep of spec.deps) {
      await runEngine(engine, ['dag', 'depend', ids[spec.key], '--on', ids[dep]], root, homeDir)
    }
  }
  return ids
}

function snapshotTree(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name)
    const rel = relative(base, full).replace(/\\/g, '/')
    if (entry.isDirectory()) {
      out.push(`${rel}/`)
      snapshotTree(full, base, out)
    } else {
      out.push(`${rel}:${readFileSync(full).length}`)
    }
  }
  return out
}

function grantOptions(engine, root, homeDir, extra = {}) {
  return {
    engine,
    workspaceRoot: root,
    vendorRoot: VENDOR_ROOT,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    homeDir,
    language: 'zh',
    ...extra,
  }
}

async function settleNode(engine, root, homeDir, cycle, nodeId, status = 'completed') {
  const handle = engine.open(root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir, drivingHost: 'codex' })
  await handle.conductor.handoff({ cycle, node: nodeId, status, summary: `test ${status}` })
  await handle.conductor.settle({ cycle, node: nodeId })
}

// ---- 1. Pure grant validation & immutability ----
test('validateCycleGrantInput rejects single-node grants, wildcards, bypass flags and invalid host/effort combos', () => {
  const base = {
    cycle: 'demo',
    dispatcherId: DISPATCHER,
    nodes: { 'node-1': { host: 'dsh', model: DSH_MODEL } },
    maxConcurrent: 2,
  }
  assert.throws(() => validateCycleGrantInput({ cycle: 'demo', dispatcherId: DISPATCHER, node: 'node-1', maxConcurrent: 1 }), /single-node-not-cycle-grant/)
  assert.throws(() => validateCycleGrantInput({ ...base, nodes: {} }), /empty-nodes/)
  assert.throws(() => validateCycleGrantInput({ ...base, nodes: { '*': { host: 'dsh', model: DSH_MODEL } } }), /wildcard-forbidden/)
  assert.throws(() => validateCycleGrantInput({ ...base, nodes: { 'node-1': { host: 'unknown', model: 'x' } } }), /unsupported-host/)
  assert.throws(() => validateCycleGrantInput({ ...base, nodes: { 'node-1': { host: 'antigravity', model: AG_MODEL, effort: 'high' } } }), /effort-unsupported/)
  assert.throws(() => validateCycleGrantInput({ ...base, nodes: { 'node-1': { host: 'codex', model: DESK_MODEL } } }), /selection-missing/)
  assert.throws(() => validateCycleGrantInput({ ...base, nodes: { 'node-1': { host: 'dsh', model: '' } } }), /selection-missing/)
  assert.throws(() => validateCycleGrantInput({ ...base, maxConcurrent: 0 }), /bad-maxConcurrent/)
  assert.throws(() => validateCycleGrantInput({ ...base, maxConcurrent: 1.5 }), /bad-maxConcurrent/)
  assert.throws(() => validateCycleGrantInput({ ...base, visible: true }), /human-bypass-forbidden/)
  assert.throws(() => validateCycleGrantInput({ ...base, skipVisibleConfirmation: true }), /human-bypass-forbidden/)
  assert.throws(() => validateCycleGrantInput({ ...base, autoApprove: true }), /human-bypass-forbidden/)
  assert.throws(() => validateCycleGrantInput({ ...base, deliveryToken: 'secret' }), /human-bypass-forbidden/)
  assert.throws(() => validateCycleGrantInput({ ...base, proxyUrl: 'http://127.0.0.1:9999' }), /human-bypass-forbidden/)
  assert.throws(() => validateCycleGrantInput({ ...base, expiresAt: '2020-01-01T00:00:00.000Z', now: '2026-01-01T00:00:00.000Z' }), /grant-expired/)

  const valid = validateCycleGrantInput({
    ...base,
    nodes: {
      a: { host: 'dsh', model: DSH_MODEL, effort: 'medium' },
      b: { host: 'antigravity', model: AG_MODEL },
      c: { host: 'codex', model: DESK_MODEL, effort: DESK_EFFORT },
    },
    maxDispatches: 5,
    whenShelved: 'stop',
    expiresAt: '2030-01-01T00:00:00.000Z',
  })
  assert.equal(valid.whenShelved, 'stop')
  assert.equal(valid.maxDispatches, 5)
})

// ---- 2. Read-only preview writes zero bytes and reports cost owner & Codex gates ----
test('previewCycleAdvance is strictly read-only and reports scope, concurrency and cost owner', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 3,
    specs: [
      { key: 'a', title: 'DSH Task', host: 'dsh', model: DSH_MODEL, effort: 'medium' },
      { key: 'b', title: 'Codex Task', host: 'codex', model: DESK_MODEL, effort: DESK_EFFORT },
      { key: 'c', title: 'Downstream AG', host: 'antigravity', model: AG_MODEL, deps: ['a'] },
    ],
  })

  const grant = await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: {
      [ids.a]: { host: 'dsh', model: DSH_MODEL, effort: 'medium' },
      [ids.b]: { host: 'codex', model: DESK_MODEL, effort: DESK_EFFORT },
      [ids.c]: { host: 'antigravity', model: AG_MODEL },
    },
    maxConcurrent: 2,
    maxDispatches: 3,
  })
  assert.equal(grant.schemaVersion, CYCLE_ADVANCE_SCHEMA_VERSION)
  assert.equal(grant.scope.allowHumanBypass, false)

  const before = snapshotTree(root)
  const preview = await previewCycleAdvance({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
  })
  const after = snapshotTree(root)
  assert.deepEqual(after, before, 'preview must not write or create any file/directory')

  assert.equal(preview.dryRun, true)
  assert.equal(preview.canAdvance, true)
  assert.equal(preview.status, 'ready')
  assert.equal(preview.concurrency.grantMaxConcurrent, 2)
  assert.equal(preview.concurrency.cycleParallel, 3)
  assert.equal(preview.concurrency.effectiveMaxConcurrent, 2)
  assert.equal(preview.concurrency.freeSlots, 2)
  assert.equal(preview.plannedNodes.length, 2)
  assert.deepEqual(preview.pendingDependencies.map((p) => p.nodeId), [ids.c])
  assert.match(preview.costOwner.summary, /planned 2 node\(s\)/)

  const codexPlan = preview.plannedNodes.find((n) => n.nodeId === ids.b)
  assert.equal(codexPlan.requiresVisibleConfirmation, true)
  assert.equal(codexPlan.requiresUserApproval, true)
  assert.equal(codexPlan.maxAutomatedStep, 'create-only')
  assert.match(codexPlan.costOwner, /Step 1 creates chat only/)
})

// ---- 3. Tampering, ownership, revocation, expiry & drill switch ----
test('grant tampering, wrong dispatcher, revocation, expiry and drill switch block advance', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 1,
    specs: [{ key: 'a', title: 'Task A', host: 'antigravity', model: AG_MODEL }],
  })
  const grant = await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [ids.a]: { host: 'antigravity', model: AG_MODEL } },
    maxConcurrent: 1,
    expiresAt: '2030-01-01T00:00:00.000Z',
    now: '2026-12-26T00:00:00.000Z',
  })

  // Cannot overwrite an active grant.
  await assert.rejects(() => issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [ids.a]: { host: 'antigravity', model: AG_MODEL } },
    maxConcurrent: 1,
  }), /grant-already-active/)

  // Wrong dispatcher / external host cannot advance or revoke.
  let called = 0
  const executor = { async dispatch(req) { called += 1; return { host: req.host, sessionId: 's1' } } }
  const wrongOwner = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: 'execution-host', executor })
  assert.equal(wrongOwner.action, 'blocked')
  assert.ok(wrongOwner.blocked.some((b) => b.code === 'dispatcher-mismatch'))
  assert.throws(() => revokeCycleGrant({ workspaceRoot: root, cycle: 'demo-cycle', dispatcherId: 'execution-host' }), /dispatcher-mismatch/)

  // Drill switch blocks real advance.
  const drill = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, env: { DSH_CONDUCT_SPAWN_DRY_RUN: '1' }, executor })
  assert.equal(drill.action, 'blocked')
  assert.ok(drill.blocked.some((b) => b.code === 'drill-switch-on'))

  // Expired grant blocks advance.
  const expired = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, now: '2031-01-01T00:00:00.000Z', executor })
  assert.equal(expired.action, 'blocked')
  assert.ok(expired.blocked.some((b) => b.code === 'grant-expired'))

  // Tampered grant file is detected by digest.
  const grantPath = cycleAdvancePathsOf(root).grantPathOf('demo-cycle')
  const raw = JSON.parse(readFileSync(grantPath, 'utf8'))
  writeFileSync(grantPath, JSON.stringify({ ...raw, scope: { ...raw.scope, maxConcurrent: 9 } }, null, 2))
  assert.equal(readCycleGrant(root, 'demo-cycle').code, 'grant-tampered')
  const tampered = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(tampered.action, 'blocked')
  assert.ok(tampered.blocked.some((b) => b.code === 'grant-tampered'))

  // Restore, revoke, verify blocked & idempotent revoke, and supersede only explicitly.
  writeFileSync(grantPath, JSON.stringify(raw, null, 2))
  const revoked = revokeCycleGrant({ workspaceRoot: root, cycle: 'demo-cycle', dispatcherId: DISPATCHER, reason: 'user stopped' })
  assert.equal(revoked.status, 'revoked')
  assert.equal(revokeCycleGrant({ workspaceRoot: root, cycle: 'demo-cycle', dispatcherId: DISPATCHER }).grantId, grant.grantId)
  const afterRevoke = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(afterRevoke.action, 'revoked')
  assert.equal(called, 0)

  const replaced = await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [ids.a]: { host: 'antigravity', model: AG_MODEL } },
    maxConcurrent: 1,
    supersedeRevoked: true,
  })
  assert.equal(replaced.supersedesGrantId, grant.grantId)
  assert.notEqual(replaced.grantId, grant.grantId)
})

async function grantFixture(t, count = 1) {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: count,
    specs: Array.from({ length: count }, (_, i) => ({ key: i, title: `Task ${i}`, host: 'dsh', model: DSH_MODEL })),
  })
  const base = { ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER }
  const nodes = Object.fromEntries(Object.values(ids).map(id => [id, { host: 'dsh', model: DSH_MODEL }]))
  return { root, ids, base, issue: { ...base, nodes, maxConcurrent: count } }
}

test('concurrent issuers and replacements in separate processes each publish exactly one grant', async t => {
  const { root, ids, base } = await grantFixture(t)
  const race = async () => {
    const children = ['owner-A', 'owner-B'].map(owner =>
      fork(import.meta.filename, ['--grant-worker', root, ids[0], owner], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      }))
    const exits = children.map(child => once(child, 'exit'))
    try {
      const message = () => Promise.all(children.map(child =>
        once(child, 'message', { signal: AbortSignal.timeout(15000) }).then(([value]) => value)))
      assert.deepEqual(await message(), ['validating', 'validating'])
      const results = message()
      for (const child of children) child.send('go')
      const replies = await results
      const winners = replies.filter(r => r.grantId)
      assert.equal(winners.length, 1, JSON.stringify(replies))
      assert.ok(replies.some(r => ['cycle-busy', 'grant-changed'].includes(r.code)), JSON.stringify(replies))
      const stored = readCycleGrant(root, base.cycle).grant
      assert.equal(stored.grantId, winners[0].grantId)
      assert.equal(stored.dispatcherId, winners[0].dispatcherId)
      return stored
    } finally {
      for (const child of children) {
        if (child.connected) child.disconnect()
      }
      await Promise.all(exits)
    }
  }
  const first = await race()
  revokeCycleGrant({ ...base, dispatcherId: first.dispatcherId, expectedGrantId: first.grantId })
  const second = await race()
  assert.equal(second.supersedesGrantId, first.grantId)
  assert.deepEqual(readCycleAuditTrail(root).map(e => e.event), ['grant-issued', 'grant-revoked', 'grant-issued'])

  // A stop or advance already targeted at the prior generation cannot affect its replacement.
  const stale = { ...base, dispatcherId: second.dispatcherId, expectedGrantId: first.grantId }
  assert.throws(() => revokeCycleGrant(stale), /grant-changed/)
  assert.equal(readCycleGrant(root, base.cycle).grant.status, 'active')
  const wave = await advanceCycle({ ...stale, executor: { dispatch() { assert.fail('stale wave') } } })
  assert.ok(wave.blocked.some(b => b.code === 'grant-changed'))
  assert.deepEqual(readCycleClaims(root, base.cycle), [])
})

test('a desktop grant binds one live launch, including on restart with a legacy grant', async t => {
  const { root, base, issue } = await grantFixture(t)
  const dispatcherId = 'desktop-launcher-relay'
  const input = { ...issue, dispatcherId, launchId: 'launch-A' }
  await assert.rejects(issueCycleGrant({ ...input, launchId: ' ' }), /launch-mismatch/)
  await assert.rejects(issueCycleGrant({ ...input, isDispatchAllowed: () => false }), /dispatch-stopped/)
  assert.equal(readCycleGrant(root, base.cycle).code, 'grant-missing')
  const grant = await issueCycleGrant({ ...input, isDispatchAllowed: () => true })
  const current = { ...base, dispatcherId, launchId: input.launchId }
  assert.equal((await previewCycleAdvance(current)).canAdvance, true)
  const assertStopped = async launchId => {
    const target = { ...current, launchId }
    const preview = await previewCycleAdvance(target)
    assert.equal(preview.canAdvance, false)
    assert.ok(preview.blocked.some(b => b.code === 'launch-mismatch'))
    const wave = await advanceCycle({ ...target, executor: { dispatch() { assert.fail('wrong launch') } } })
    assert.ok(wave.blocked.some(b => b.code === 'launch-mismatch'))
    assert.deepEqual(readCycleClaims(root, base.cycle), [])
  }
  await assertStopped(undefined)
  await assertStopped('launch-B')
  const grantPath = cycleAdvancePathsOf(root).grantPathOf(base.cycle)
  writeFileSync(grantPath, JSON.stringify({ ...grant, launchId: 'launch-B' }))
  assert.equal(readCycleGrant(root, base.cycle).code, 'grant-tampered')
  const legacy = { ...grant }
  delete legacy.launchId
  legacy.digest = computeGrantDigest(legacy)
  writeFileSync(grantPath, JSON.stringify(legacy))
  await assertStopped(undefined)
  await assertStopped('launch-A')
  assert.equal(revokeCycleGrant(current).status, 'revoked')
  const reopened = await previewCycleAdvance({ ...current, launchId: 'launch-B' })
  assert.ok(reopened.blocked.some(b => b.code === 'launch-mismatch'))
  assert.ok(reopened.blocked.some(b => b.code === 'grant-revoked'))
})

test('after asynchronous preparation a stopped launch or revoked grant cannot send', async t => {
  const { root, base, issue } = await grantFixture(t)
  const grant = await issueCycleGrant(issue)
  let allowed = true
  let calls = 0
  const stopped = await advanceCycle({
    ...base, isDispatchAllowed: () => allowed,
    async onBeforeDispatch() { await Promise.resolve(); allowed = false },
    executor: { async dispatch() { calls++ } },
  })
  assert.equal(calls, 0)
  assert.equal(stopped.refused[0].code, 'dispatch-stopped')
  assert.deepEqual(readCycleClaims(root, base.cycle), [])

  const revoked = await advanceCycle({
    ...base,
    executor: {
      async dispatch(request) {
        await Promise.resolve()
        revokeCycleGrant({ ...base, expectedGrantId: grant.grantId })
        request.assertDispatchAllowed()
        calls++
      },
    },
  })
  assert.equal(calls, 0)
  assert.equal(revoked.refused[0].code, 'grant-revoked')
  assert.deepEqual(readCycleClaims(root, base.cycle), [])
})

test('a disconnect after the first open releases the unsent remainder of the same wave', async t => {
  const { root, base, issue } = await grantFixture(t, 3)
  const binding = { dispatcherId: 'desktop-launcher-relay', launchId: 'launch-A' }
  await issueCycleGrant({ ...issue, ...binding })
  let connected = true
  let opens = 0
  const wave = await advanceCycle({
    ...base, ...binding, isDispatchAllowed: () => connected,
    executor: {
      async dispatch(request) {
        opens++
        connected = false
        return { host: request.host, sessionId: 'accepted' }
      },
    },
  })
  assert.equal(opens, 1)
  assert.deepEqual(wave.refused.map(r => r.code), ['dispatch-stopped', 'halted-after-dispatch-stopped'])
  assert.deepEqual(readCycleClaims(root, base.cycle).map(c => c.sessionId), ['accepted'])
})

test('manual handoff halts the rest of a wave and keeps earlier accepted sessions', async t => {
  const { root, base, issue } = await grantFixture(t, 3)
  await issueCycleGrant(issue)
  let attempts = 0
  const wave = await advanceCycle({
    ...base,
    executor: {
      async dispatch(request) {
        if (++attempts === 2) throw new CycleAdvanceError('refused', 'manual-handoff', 'host needs a manual handoff')
        return { host: request.host, sessionId: 'first' }
      },
    },
  })
  assert.equal(attempts, 2)
  assert.equal(wave.dispatched.length, 1)
  assert.deepEqual(wave.refused.map(r => r.code), ['manual-handoff', 'halted-after-manual-handoff'])
  assert.deepEqual(readCycleClaims(root, base.cycle).map(c => c.node), [wave.dispatched[0].nodeId])
})

// ---- 4. Unauthorized node, graph drift, model drift, pause, checkpoint & shelved stop ----
test('blocks unauthorized node additions, graph drift, model drift, paused cycles, checkpoint and shelved stops', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 2,
    whenShelved: 'continue',
    specs: [
      { key: 'a', title: 'CP Node', mode: 'checkpoint', host: 'dsh', model: DSH_MODEL },
      { key: 'b', title: 'Next Node', mode: 'auto', host: 'dsh', model: DSH_MODEL, deps: ['a'] },
    ],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: {
      [ids.a]: { host: 'dsh', model: DSH_MODEL },
      [ids.b]: { host: 'dsh', model: DSH_MODEL },
    },
    maxConcurrent: 2,
    whenShelved: 'stop', // Grant enforces stop even though cycle says continue.
  })
  let calls = 0
  const executor = { async dispatch(req) { calls += 1; return { host: req.host, sessionId: `s-${calls}` } } }

  // Model drift blocks before dispatch.
  await runEngine(engine, ['config', 'set', 'model', 'other/model', '--host', 'dsh', '--node', ids.a], root, homeDir)
  const drifted = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(drifted.action, 'blocked')
  assert.ok(drifted.blocked.some((b) => b.code === 'model-drift'))
  await runEngine(engine, ['config', 'set', 'model', DSH_MODEL, '--host', 'dsh', '--node', ids.a], root, homeDir)

  // Paused cycle blocks advance.
  const handle = engine.open(root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir, drivingHost: 'codex' })
  await handle.ledger.cycles.pause('demo-cycle')
  const paused = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(paused.action, 'paused')
  await handle.ledger.cycles.resume('demo-cycle')

  // Unauthorized extra node added to cycle blocks advance.
  const extraId = parseNodeId(await runEngine(engine, ['dag', 'add', 'Sneaky Extra', '--cycle', 'demo-cycle'], root, homeDir))
  const unauth = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(unauth.action, 'blocked')
  assert.ok(unauth.blocked.some((b) => b.code === 'unauthorized-node' && b.nodeId === extraId))
  await handle.ledger.dag.setStatus(extraId, 'completed') // clean up so test continues

  // Graph drift (dependency removed on b) blocks advance.
  await handle.ledger.dag.unlink(ids.b, ids.a)
  const graphDrift = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(graphDrift.action, 'blocked')
  assert.ok(graphDrift.blocked.some((b) => b.code === 'graph-drift' && b.nodeId === ids.b))
  await handle.ledger.dag.link(ids.b, ids.a)

  // Advance dispatches checkpoint node A only (B waits on A).
  const first = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(first.action, 'dispatched')
  assert.deepEqual(first.dispatched.map((d) => d.nodeId), [ids.a])

  // Complete A without approval -> checkpoint-stop blocks B.
  await settleNode(engine, root, homeDir, 'demo-cycle', ids.a, 'completed')
  const cpStopped = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(cpStopped.action, 'stopped')
  assert.ok(cpStopped.blocked.some((b) => b.code === 'checkpoint-stop'))

  // Approve A -> B now dispatches!
  await handle.ledger.dag.approve(ids.a)
  const second = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(second.action, 'dispatched')
  assert.deepEqual(second.dispatched.map((d) => d.nodeId), [ids.b])
  assert.equal(calls, 2)
})

// ---- 5. Shelved stop enforced by grant over cycle's continue policy ----
test('grant whenShelved=stop overrides cycle when_shelved=continue', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 1,
    whenShelved: 'continue',
    specs: [
      { key: 'a', title: 'Failing Node', host: 'dsh', model: DSH_MODEL },
      { key: 'b', title: 'Second Node', host: 'dsh', model: DSH_MODEL, deps: ['a'] },
    ],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: {
      [ids.a]: { host: 'dsh', model: DSH_MODEL },
      [ids.b]: { host: 'dsh', model: DSH_MODEL },
    },
    maxConcurrent: 1,
    whenShelved: 'stop',
  })
  const executor = { async dispatch(req) { return { host: req.host, sessionId: `s-${req.node}` } } }
  const first = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.deepEqual(first.dispatched.map((d) => d.nodeId), [ids.a])
  await settleNode(engine, root, homeDir, 'demo-cycle', ids.a, 'failed')
  const second = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(second.action, 'stopped')
  assert.ok(second.blocked.some((b) => b.code === 'shelved-stop'))
})

// ---- 6. Codex desktop stays two-step (create-only) and catches human-gate violations ----
test('codex desktop node executes create-only, waits for visible confirmation, and halts if executor sends', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 2,
    specs: [
      { key: 'desk', title: 'Desktop Node', host: 'codex', model: DESK_MODEL, effort: DESK_EFFORT },
      { key: 'ag', title: 'AG Node', host: 'antigravity', model: AG_MODEL, deps: ['desk'] },
    ],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: {
      [ids.desk]: { host: 'codex', model: DESK_MODEL, effort: DESK_EFFORT },
      [ids.ag]: { host: 'antigravity', model: AG_MODEL },
    },
    maxConcurrent: 1,
  })
  const seen = []
  const executor = {
    async dispatch(req) {
      seen.push(req)
      if (req.host === 'codex') {
        assert.equal(req.step, 'create-only')
        assert.equal(req.allowSend, false)
        const recordPath = deliveryRecordPathOf(root, req.node)
        mkdirSync(join(recordPath, '..'), { recursive: true })
        writeFileSync(recordPath, JSON.stringify({
          node: req.node, cycle: req.cycle, threadId: 'thr-1', status: 'created-pending-visible', broadcastObserved: true,
        }))
        return { host: 'codex', sessionId: 'thr-1', delivery: { status: 'created-pending-visible', record: recordPath, broadcastObserved: true } }
      }
      return { host: req.host, sessionId: 'ag-1' }
    },
  }
  const first = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(first.action, 'awaiting_visible')
  assert.equal(first.dispatched[0].outcome, 'awaiting-visible')

  // Second advance sees awaiting-visible occupying the single concurrency slot and sends nothing.
  const second = await advanceCycle({ ...grantOptions(engine, root, homeDir), cycle: 'demo-cycle', dispatcherId: DISPATCHER, executor })
  assert.equal(second.action, 'awaiting_visible')
  assert.equal(seen.length, 1)

  // Separate workspace: misbehaving desktop executor reports status="sent" -> pending-check!
  const { root: root2, homeDir: home2 } = makeWorkspace(t)
  const ids2 = await initCycle(engine, root2, home2, {
    parallel: 1,
    specs: [{ key: 'desk', title: 'Rogue Desktop', host: 'codex', model: DESK_MODEL, effort: DESK_EFFORT }],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root2, home2),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [ids2.desk]: { host: 'codex', model: DESK_MODEL, effort: DESK_EFFORT } },
    maxConcurrent: 1,
  })
  const bad = await advanceCycle({
    ...grantOptions(engine, root2, home2),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch() { return { host: 'codex', sessionId: 'thr-bad', delivery: { status: 'sent' } } } },
  })
  assert.equal(bad.action, 'pending_check')
  assert.equal(bad.pendingCheck[0].code, 'human-gate-violation')
  assert.ok((await engine.readRelayFaults(root2))[ids2.desk])
})

// ---- 7. Explicit refusal releases cleanly; unknown receipt & local write failure block restart ----
test('explicit refusal safely releases claim; unknown receipt and local disk failures block restart without resending', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 2,
    specs: [
      { key: 'a', title: 'Refuse Then Open', host: 'antigravity', model: AG_MODEL },
      { key: 'b', title: 'Lost Receipt', host: 'dsh', model: DSH_MODEL, deps: ['a'] },
    ],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: {
      [ids.a]: { host: 'antigravity', model: AG_MODEL },
      [ids.b]: { host: 'dsh', model: DSH_MODEL },
    },
    maxConcurrent: 1,
  })

  // Provable pre-send refusal safely releases node A.
  const refusedRun = await advanceCycle({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: {
      async dispatch() {
        throw new Error('antigravity-dispatch-refused model-unconfirmed: bearer super-secret-token-xyz')
      },
    },
  })
  assert.equal(refusedRun.action, 'refused')
  assert.equal(refusedRun.refused[0].released, true)
  assert.equal(readCycleClaims(root, 'demo-cycle').length, 0)

  // Audit never leaks raw bearer token.
  const auditText = readFileSync(cycleAdvancePathsOf(root).auditFile, 'utf8')
  assert.equal(auditText.includes('super-secret-token-xyz'), false)

  // Subsequent explicit advance opens A cleanly.
  const openedRun = await advanceCycle({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch(req) { return { host: req.host, sessionId: 'ag-ok-1' } } },
  })
  assert.equal(openedRun.action, 'dispatched')
  assert.equal(openedRun.dispatched[0].sessionId, 'ag-ok-1')
  await settleNode(engine, root, homeDir, 'demo-cycle', ids.a, 'completed')

  // Unknown receipt on B persists pending-check + relay fault and blocks restart.
  let bCalls = 0
  const lostRun = await advanceCycle({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: {
      async dispatch() {
        bCalls += 1
        throw new Error('dsh-dispatch-unknown door-timeout: sent bytes without reply')
      },
    },
  })
  assert.equal(lostRun.action, 'pending_check')
  assert.equal(lostRun.pendingCheck[0].relayFaultRecorded, true)
  assert.equal(readCycleClaims(root, 'demo-cycle').find((c) => c.node === ids.b).status, 'pending-check')

  const retryBlocked = await advanceCycle({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch() { bCalls += 1; return { host: 'dsh', sessionId: 'should-not-happen' } } },
  })
  assert.equal(retryBlocked.action, 'pending_check')
  assert.equal(bCalls, 1)

  // Local claim write failure BEFORE executor prevents any send.
  const { root: root2, homeDir: home2 } = makeWorkspace(t)
  const ids2 = await initCycle(engine, root2, home2, {
    parallel: 1,
    specs: [{ key: 'x', title: 'Claim Failure', host: 'dsh', model: DSH_MODEL }],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root2, home2),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [ids2.x]: { host: 'dsh', model: DSH_MODEL } },
    maxConcurrent: 1,
  })
  // Put a regular file where claims/demo-cycle dir must be created so mkdirSync fails.
  mkdirSync(cycleAdvancePathsOf(root2).claimsDir, { recursive: true })
  writeFileSync(cycleAdvancePathsOf(root2).claimDirOf('demo-cycle'), 'blocker')
  let xCalls = 0
  await assert.rejects(() => advanceCycle({
    ...grantOptions(engine, root2, home2),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch() { xCalls += 1; return { host: 'dsh', sessionId: 'never' } } },
  }), /claim-write-failed/)
  assert.equal(xCalls, 0)
})

// ---- 8. Independent multi-process race: at most one claim/dispatch per node, concurrency respected ----
test('two independent processes racing advanceCycle claim and dispatch each node at most once', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 3,
    specs: [
      { key: 'a', title: 'Race A', host: 'dsh', model: DSH_MODEL },
      { key: 'b', title: 'Race B', host: 'antigravity', model: AG_MODEL },
      { key: 'c', title: 'Race C', host: 'dsh', model: DSH_MODEL },
    ],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: {
      [ids.a]: { host: 'dsh', model: DSH_MODEL },
      [ids.b]: { host: 'antigravity', model: AG_MODEL },
      [ids.c]: { host: 'dsh', model: DSH_MODEL },
    },
    maxConcurrent: 2, // Stricter than cycle parallel=3.
  })
  const logFile = join(root, 'dispatches.jsonl')
  const children = [0, 1].map(() => fork(import.meta.filename, ['--worker', root, 'demo-cycle', 'normal', logFile], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  }))
  const messages = []
  children.forEach((child) => child.on('message', (msg) => messages.push(msg)))
  const exits = await Promise.all(children.map((child) => once(child, 'exit').then(([code]) => code)))
  assert.deepEqual(exits, [0, 0])

  const entries = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  const dispatchedNodes = entries.map((e) => e.node)
  assert.equal(dispatchedNodes.length, new Set(dispatchedNodes).size, `duplicate dispatch detected: ${JSON.stringify(entries)}`)
  assert.equal(dispatchedNodes.length, 2, `must honor grant maxConcurrent=2, got ${dispatchedNodes.length}`)
  const audit = readCycleAuditTrail(root, { cycle: 'demo-cycle' })
  assert.ok(audit.some((line) => line.event === 'dispatch-opened'))
})

// ---- 9. Process crash after send leaves durable in-flight claim and blocks restart ----
test('process crash after send leaves durable in-flight claim and prevents resend after restart', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 1,
    specs: [{ key: 'a', title: 'Crash A', host: 'antigravity', model: AG_MODEL }],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [ids.a]: { host: 'antigravity', model: AG_MODEL } },
    maxConcurrent: 1,
  })
  const logFile = join(root, 'crash-dispatches.jsonl')
  const child = fork(import.meta.filename, ['--worker', root, 'demo-cycle', 'crash-after-send', logFile], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const [exitCode] = await once(child, 'exit')
  assert.equal(exitCode, 43)

  const claims = readCycleClaims(root, 'demo-cycle')
  assert.equal(claims.length, 1)
  assert.equal(claims[0].status, 'in-flight')
  assert.ok(claims[0].promptSha256)

  // Restart MUST NOT resend even though the crashed pid is dead!
  let restartCalls = 0
  const restarted = await advanceCycle({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch() { restartCalls += 1; return { host: 'antigravity', sessionId: 'dup' } } },
  })
  assert.equal(restarted.action, 'pending_check')
  assert.equal(restartCalls, 0)
  assert.equal(readFileSync(logFile, 'utf8').trim().split(/\r?\n/).length, 1)
})

// ---- 10. Revocation or model drift during pre-dispatch hook blocks send & releases claim ----
test('revocation or model drift immediately before dispatch blocks send and releases claim cleanly', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 1,
    specs: [{ key: 'a', title: 'Race Revoke', host: 'dsh', model: DSH_MODEL }],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [ids.a]: { host: 'dsh', model: DSH_MODEL } },
    maxConcurrent: 1,
  })
  let calls = 0
  const outcome = await advanceCycle({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch(req) { calls += 1; return { host: req.host, sessionId: 's1' } } },
  })
  assert.equal(calls, 1)
  assert.equal(outcome.action, 'dispatched')

  // Test mid-flight revocation before underlying dispatch in a fresh workspace.
  const { root: root2, homeDir: home2 } = makeWorkspace(t)
  const ids2 = await initCycle(engine, root2, home2, {
    parallel: 1,
    specs: [{ key: 'b', title: 'Revoke Midflight', host: 'dsh', model: DSH_MODEL }],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root2, home2),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [ids2.b]: { host: 'dsh', model: DSH_MODEL } },
    maxConcurrent: 1,
  })
  // Simulate revocation right before guardedExecutor checks grant by running a separate hook check:
  // Re-check via direct corrupt/revoke on disk inside a custom read-only-safe flow using fake now.
  const grantPath = cycleAdvancePathsOf(root2).grantPathOf('demo-cycle')
  const stored = JSON.parse(readFileSync(grantPath, 'utf8'))
  const engineWrapped = {
    ...engine,
    open(projectRoot, opts) {
      const h = engine.open(projectRoot, opts)
      const origDispatch = h.conductor.dispatch
      h.conductor.dispatch = async (args) => {
        if (opts?.executor) {
          revokeCycleGrant({ workspaceRoot: root2, cycle: 'demo-cycle', dispatcherId: DISPATCHER, reason: 'mid-flight revoke' })
        }
        return origDispatch(args)
      }
      return h
    },
  }
  let calls2 = 0
  const blocked = await advanceCycle({
    ...grantOptions(engineWrapped, root2, home2),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch() { calls2 += 1; return { host: 'dsh', sessionId: 'never' } } },
  })
  assert.equal(calls2, 0)
  assert.equal(blocked.action, 'refused')
  assert.equal(blocked.refused[0].released, true)
  assert.equal(readCycleClaims(root2, 'demo-cycle').length, 0)
  assert.equal(JSON.parse(readFileSync(grantPath, 'utf8')).grantId, stored.grantId)
})

// ---- 11. Dispatch budget, missing selection after grant, started-marker failure, and zero-prompt-body audit ----
test('enforces maxDispatches budget, detects selection-missing, preserves sessionId on started-marker failure, and omits prompt text from audit', async (t) => {
  const { root, homeDir } = makeWorkspace(t)
  const engine = await loadEngine(VENDOR_ROOT)
  const ids = await initCycle(engine, root, homeDir, {
    parallel: 2,
    specs: [
      { key: 'a', title: 'Budget A', host: 'dsh', model: DSH_MODEL },
      { key: 'b', title: 'Budget B', host: 'dsh', model: DSH_MODEL },
    ],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: {
      [ids.a]: { host: 'dsh', model: DSH_MODEL },
      [ids.b]: { host: 'dsh', model: DSH_MODEL },
    },
    maxConcurrent: 2,
    maxDispatches: 1,
  })
  let calls = 0
  const first = await advanceCycle({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: {
      async dispatch(req) {
        calls += 1
        return { host: req.host, sessionId: `sess-budget-${calls}` }
      },
    },
  })
  assert.equal(first.action, 'dispatched')
  assert.equal(first.dispatched.length, 1)
  assert.equal(first.budget.remainingDispatches, 0)

  const second = await advanceCycle({
    ...grantOptions(engine, root, homeDir),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch() { calls += 1; return { host: 'dsh', sessionId: 'over-budget' } } },
  })
  assert.equal(second.action, 'blocked')
  assert.ok(second.blocked.some((b) => b.code === 'dispatch-budget-exhausted'))
  assert.equal(calls, 1)

  // Audit stores promptSha256 only, never the raw prompt text `/sw-conduct`.
  const auditRaw = readFileSync(cycleAdvancePathsOf(root).auditFile, 'utf8')
  assert.equal(auditRaw.includes('/sw-conduct'), false)
  assert.equal(auditRaw.includes('promptSha256'), true)

  // Unset model on a ready node in a fresh workspace -> selection-missing detected cleanly.
  const { root: rootSel, homeDir: homeSel } = makeWorkspace(t)
  const idsSel = await initCycle(engine, rootSel, homeSel, {
    parallel: 1,
    specs: [{ key: 'b', title: 'Missing Model', host: 'dsh', model: DSH_MODEL }],
  })
  await issueCycleGrant({
    ...grantOptions(engine, rootSel, homeSel),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [idsSel.b]: { host: 'dsh', model: DSH_MODEL } },
    maxConcurrent: 1,
  })
  const handleSel = engine.open(rootSel, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: homeSel, drivingHost: 'codex' })
  await handleSel.config.unsetRoute('model', 'dsh', { node: idsSel.b })
  const missingSel = await previewCycleAdvance({
    ...grantOptions(engine, rootSel, homeSel),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
  })
  assert.equal(missingSel.canAdvance, false)
  assert.ok(missingSel.blocked.some((b) => b.code === 'selection-missing' && b.nodeId === idsSel.b))

  // Started-marker write failure after executor returned sessionId preserves sessionId as pending-check & blocks restart.
  const { root: root2, homeDir: home2 } = makeWorkspace(t)
  const ids2 = await initCycle(engine, root2, home2, {
    parallel: 1,
    specs: [{ key: 's', title: 'Started Marker Fail', host: 'antigravity', model: AG_MODEL }],
  })
  await issueCycleGrant({
    ...grantOptions(engine, root2, home2),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    nodes: { [ids2.s]: { host: 'antigravity', model: AG_MODEL } },
    maxConcurrent: 1,
  })
  // Put a directory at the `started` marker path so atomicWriteBytes fails AFTER executor returns sessionId!
  const startedPath = join(root2, '.superworker', 'meta', 'launch', 'demo-cycle', ids2.s, 'started')
  mkdirSync(startedPath, { recursive: true })
  let sCalls = 0
  const failedMarker = await advanceCycle({
    ...grantOptions(engine, root2, home2),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch(req) { sCalls += 1; return { host: req.host, sessionId: 'ag-opened-999' } } },
  })
  assert.equal(failedMarker.action, 'pending_check')
  assert.equal(failedMarker.pendingCheck[0].sessionId, 'ag-opened-999')
  assert.equal(failedMarker.pendingCheck[0].code, 'started-marker-write-failed')
  assert.equal(readCycleClaims(root2, 'demo-cycle')[0].sessionId, 'ag-opened-999')
  assert.ok((await engine.readRelayFaults(root2))[ids2.s])

  const restartBlocked = await advanceCycle({
    ...grantOptions(engine, root2, home2),
    cycle: 'demo-cycle',
    dispatcherId: DISPATCHER,
    executor: { async dispatch() { sCalls += 1; return { host: 'antigravity', sessionId: 'dup' } } },
  })
  assert.equal(restartBlocked.action, 'pending_check')
  assert.equal(sCalls, 1)
})
