// The DSH single-node delivery through the single superworker tool: graph writes, selection,
// preflight, rehearsal, the hold claim, the authorized dispatch to an isolated DSH door double,
// the read-back after the execution host settles on the same ledger, and the four failure
// scenarios (concurrent duplicate requests, lost receipt after acceptance, write failure, process
// restart). Everything is isolated: temp workspaces, a loopback door double, no real host, no
// real model, no desktop.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSampleWorkspace, loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'
import { createFakeCodexFixture, fakeModel } from './helpers/codex-fixture.mjs'
import { createHostsProbe } from '../mcp/hosts-probe.mjs'
import { createDshDoorDouble, doorRecord, writeDoorFile } from './dsh/helpers/door-double.mjs'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'

const DOOR_ENV = { SW_DSH_DOORS_DIR: '' } // per-test doors dir, set below
const SHORT_TIMEOUTS = { healthTimeoutMs: 800, modelsTimeoutMs: 800, openTimeoutMs: 900 }

let base
let isoHome
let engine
let fakeCodex
let fakeCodexCwd

/** The hosts probe of one rig: it sees exactly this rig's DSH door, the fixture Codex as the
 * driving host and nothing else — no real machine doors, no real Codex. */
function probeFor(home, doorsDir) {
  const env = { ...process.env, ...fakeCodex.env, HOME: home, USERPROFILE: home }
  for (const key of ['SW_DSH_DOOR_FILE', 'SW_DSH_DOORS_DIR', 'SW_DOORS_DIR', 'SW_SIDECAR_DISCOVERY_FILE', 'SW_SIDECAR_DATA_DIR', 'PLUGIN_DATA', 'SW_MCP_VENDOR_ROOT', 'CODEX_HOME']) delete env[key]
  env.SW_DSH_DOORS_DIR = doorsDir
  return createHostsProbe({ env, readCodexCwd: fakeCodexCwd })
}

async function fixtureRun(argv, root, home = isoHome) {
  const result = await engine.answer(argv, {
    root,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    homeDir: home,
    drivingHost: 'codex',
    language: 'zh',
    readInput: () => Promise.reject(new Error('no input stream in fixture builder')),
  })
  if (result.code !== 0) throw new Error(`fixture step failed (${result.code}): ${argv.join(' ')}\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

/** One isolated rig: a temp workspace with a claimed sample, a door double with its own doors
 * directory, an MCP handler whose DSH executor discovers exactly that door. */
async function rig(t, { name, claimed = true, double: doubleOpts = {}, behavior, auditBlock = false } = {}) {
  const root = join(base, name)
  const home = join(base, `${name}-home`)
  mkdirSync(home, { recursive: true })
  const ws = await createSampleWorkspace({
    root, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home, claimed,
  })
  const heldId = JSON.parse(readFileSync(join(root, '.superworker/state.json'), 'utf8'))
    .cycles.find((cycle) => cycle.id === 'demo').holding[0].id
  await fixtureRun(['config', 'set', 'host', 'dsh', '--node', heldId], root, home)
  await fixtureRun(['config', 'set', 'model', 'deepseek/deepseek-chat', '--host', 'dsh', '--effort', 'medium', '--node', heldId], root, home)
  const doorsDir = join(base, `${name}-doors`)
  const door = createDshDoorDouble({ profile: name, ...doubleOpts })
  const port = await door.listen()
  await writeDoorFile(doorsDir, doorRecord({ spelling: 'legacy', pid: process.pid, port, token: door.token, profile: name }))
  if (typeof behavior === 'string') door.setBehavior(behavior)
  if (auditBlock) {
    // The audit "file" as a directory: every append lands EISDIR, so the audit write fails while
    // the engine's own record writes (launch material, relay faults) stay untouched.
    mkdirSync(join(root, '.superworker', 'meta', 'dsh-dispatch-audit.jsonl'), { recursive: true })
  }
  const handler = createMcpHandler({
    homeDir: home,
    hostsProbe: probeFor(home, doorsDir),
    dshEnv: { ...DOOR_ENV, SW_DSH_DOORS_DIR: doorsDir },
    dshTimeouts: SHORT_TIMEOUTS,
    language: 'zh',
  })
  t.after(async () => {
    await door.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(doorsDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })
  return { root, home, ws, heldId, door, handler, doorsDir, auditFile: join(root, '.superworker', 'meta', 'dsh-dispatch-audit.jsonl') }
}

let seq = 0
async function call(handler, args) {
  seq += 1
  const response = await handler({ jsonrpc: '2.0', id: seq, method: 'tools/call', params: { name: 'superworker', arguments: args } })
  const result = response?.result ?? {}
  return {
    isError: result.isError === true,
    text: (result.content ?? []).map((item) => item.text ?? '').join(''),
  }
}

function stateOf(root) {
  return JSON.parse(readFileSync(join(root, '.superworker/state.json'), 'utf8'))
}

/** The receiving end, simulated on the same temp ledger with the shared engine: the execution host
 * files its ticket and settles its own node. The planning entry never does this. */
async function receivingEndSettles(root, home, cycle, nodeId) {
  const handle = await engine.open(root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home })
  await handle.conductor.handoff({ cycle, node: nodeId, status: 'completed', summary: 'the DSH side delivered' })
  return handle.conductor.settle({ cycle, node: nodeId })
}

before(async () => {
  base = mkdtempSync(join(tmpdir(), 'sw-dsh-entry-'))
  isoHome = join(base, 'iso-home')
  mkdirSync(isoHome, { recursive: true })
  engine = await loadEngine(VENDOR_ROOT)
  fakeCodex = createFakeCodexFixture({
    root: join(base, 'fake-codex'),
    models: [fakeModel({ id: 'gpt-fixture', displayName: 'Fixture GPT', efforts: ['low', 'medium'], defaultEffort: 'low', isDefault: true })],
  })
  fakeCodexCwd = fakeCodex.cwd
})

after(async () => {
  if (base !== undefined) rmSync(base, { recursive: true, force: true })
})

test('one authorization delivers one held node to the isolated DSH door and reads back after the host settles', async (t) => {
  // The whole flow through the tool: line, node, selection, claim, rehearsal, dispatch, read-back.
  const root = join(base, 'flow')
  const home = join(base, 'flow-home')
  mkdirSync(home, { recursive: true })
  await engine.answer(['init', '--no-own-repo', '--preset', 'code'], {
    root, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home, drivingHost: 'codex', language: 'zh',
    readInput: () => Promise.reject(new Error('no input stream')),
  }).then((r) => assert.equal(r.code, 0, r.stderr))
  const doorsDir = join(base, 'flow-doors')
  const door = createDshDoorDouble({ profile: 'flow' })
  const port = await door.listen()
  await writeDoorFile(doorsDir, doorRecord({ spelling: 'legacy', pid: process.pid, port, token: door.token, profile: 'flow' }))
  const handler = createMcpHandler({ homeDir: home, hostsProbe: probeFor(home, doorsDir), dshEnv: { ...DOOR_ENV, SW_DSH_DOORS_DIR: doorsDir }, dshTimeouts: SHORT_TIMEOUTS, language: 'zh' })
  t.after(async () => {
    await door.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(doorsDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })

  // 1. 建线 + 批量建点 + 节点文档 + 选型, all through the tool.
  const create = await call(handler, { word: 'cycle', args: ['create', 'dshline', '--title', 'DSH delivery line'], cwd: root })
  assert.equal(create.isError, false, create.text)
  const batchDir = join(root, '.superworker', 'meta', 'batch')
  mkdirSync(batchDir, { recursive: true })
  const batchFile = join(batchDir, 'flow.json')
  writeFileSync(batchFile, JSON.stringify([
    { ref: 'solo', title: 'Solo DSH node', config: { host: 'dsh' } },
    { ref: 'next', title: 'Next node, not selected', depends_on: ['solo'] },
  ], null, 2))
  const added = await call(handler, { word: 'dag', args: ['add', '--from-file', batchFile, '--cycle', 'dshline'], cwd: root })
  assert.equal(added.isError, false, added.text)
  const ids = [...added.text.matchAll(/Node created: ([0-9a-f-]{36})/g)].map((match) => match[1])
  assert.equal(ids.length, 2, added.text)
  const soloId = ids[0]
  const nextId = ids[1]
  const select = await call(handler, { word: 'config', args: ['set', 'model', 'deepseek/deepseek-chat', '--node', soloId, '--host', 'dsh', '--effort', 'medium'], cwd: root })
  assert.equal(select.isError, false, select.text)

  // 2. 认领 through the tool: hold pins exactly the selected node, and the other ready node stays
  // unpinned — the selection is the authorization's reach.
  const hold = await call(handler, { word: 'hold', args: [soloId, '--cycle', 'dshline'], cwd: root })
  assert.equal(hold.isError, false, hold.text)
  assert.match(hold.text, /CURRENT_NODE/)
  const holding = stateOf(root).cycles.find((cycle) => cycle.id === 'dshline').holding.map((item) => item.id)
  assert.deepEqual(holding, [soloId], 'hold pins only the named node')
  assert.equal(stateOf(root).cycles.find((cycle) => cycle.id === 'dshline').nodes.includes(nextId), true, 'the second node stays colored in the line subgraph')

  // 3. 预检与预演: same reading the real dispatch will be judged by.
  const implicit = await call(handler, { word: 'cycle', args: ['preflight', 'dshline'], cwd: root })
  assert.equal(implicit.isError, true)
  assert.match(implicit.text, /codex-desktop-unavailable/)
  assert.ok(implicit.text.includes(nextId))
  await fixtureRun(['config', 'set', 'host', 'dsh', '--node', nextId], root, home)
  await fixtureRun(['config', 'set', 'model', 'deepseek/deepseek-chat', '--host', 'dsh', '--effort', 'medium', '--node', nextId], root, home)
  const preflight = await call(handler, { word: 'cycle', args: ['preflight', 'dshline'], cwd: root })
  assert.equal(preflight.isError, false, preflight.text)
  assert.match(preflight.text, /PREFLIGHT: dshline \[ok\]/)
  const rehearsal = await call(handler, { word: 'dispatch', args: ['dshline', '--dry-run', '--json'], cwd: root })
  assert.equal(rehearsal.isError, false, rehearsal.text)
  const preview = JSON.parse(rehearsal.text.slice(rehearsal.text.indexOf('{'), rehearsal.text.lastIndexOf('}') + 1))
  assert.equal(preview.dry_run, true)
  assert.equal(preview.cells.length, 1)
  assert.equal(preview.cells[0].node_id, soloId)
  assert.equal(preview.cells[0].host, 'dsh')
  assert.equal(preview.cells[0].model, 'deepseek/deepseek-chat')
  assert.equal(preview.cells[0].effort, 'medium')
  assert.equal(preview.cells[0].ready, true)
  assert.equal(existsSync(join(root, '.superworker/meta/launch')), false, 'the rehearsal lands no material')

  // 4. The dispatch without authorization is refused; with it, exactly one node is delivered.
  const unauthorized = await call(handler, { word: 'dispatch', args: ['dshline'], cwd: root })
  assert.equal(unauthorized.isError, true)
  assert.match(unauthorized.text, /Refused by the Codex SuperWorker planning entry/)
  assert.match(unauthorized.text, /authorize/)
  const granted = await call(handler, { word: 'dispatch', args: ['dshline'], cwd: root, authorize: { node: soloId } })
  assert.equal(granted.isError, false, granted.text)
  assert.match(granted.text, new RegExp(`dispatch opened: ${soloId}`))
  assert.match(granted.text, /session: session-/)
  assert.match(granted.text, /host: dsh/)
  assert.match(granted.text, /acceptance only/, 'the receipt states it is acceptance, not settlement')
  assert.equal(door.state.mintedCount, 1, 'the door double minted exactly one session')
  assert.equal(door.state.openCount, 1)
  const open = door.state.opens[0]
  assert.equal(open.cwd, root, 'the door receives the workspace root')
  assert.equal(open.model, 'deepseek/deepseek-chat', 'the door receives the selected model')
  assert.equal(open.effort, 'medium', 'the bound effort rides with the model')
  assert.ok(open.prompt.includes(soloId), 'the prompt is the node command task')
  // The second ready node was never pinned, so the default parallel configuration could not
  // widen this dispatch beyond the one authorized task.
  assert.equal(door.state.opens.length, 1, 'no other node was dispatched')
  const auditText = readFileSync(join(root, '.superworker', 'meta', 'dsh-dispatch-audit.jsonl'), 'utf8')
  const auditLine = JSON.parse(auditText.trim().split('\n').pop())
  assert.equal(auditLine.outcome, 'opened')
  assert.equal(auditLine.request.node, soloId)
  assert.equal(auditLine.request.cycle, 'dshline')
  assert.ok(!auditText.includes(door.token), 'no door token in the audit trail')
  const markerRel = Object.keys(snapshotOf(join(root, '.superworker'))).find((rel) => rel === `meta/launch/dshline/${soloId}/started`)
  assert.ok(markerRel !== undefined, 'the started claim marker exists on disk')

  // 5. The reading end never settles: the settle word is still refused, plan waits on the ticket.
  const settleWord = await call(handler, { word: 'settle', args: [soloId, '--json'], cwd: root })
  assert.equal(settleWord.isError, true)
  assert.match(settleWord.text, /Refused by the Codex SuperWorker planning entry/)
  const planWait = await call(handler, { word: 'plan', args: ['--cycle', 'dshline', '--json'], cwd: root })
  assert.equal(planWait.isError, false, planWait.text)
  const waitPlan = JSON.parse(planWait.text.slice(planWait.text.indexOf('{'), planWait.text.lastIndexOf('}') + 1))
  assert.equal(waitPlan.action, 'wait', 'the plan waits on the execution host instead of re-dispatching')
  assert.equal(door.state.openCount, 1, 'reading back opens nothing')

  // 6. The execution host settles on the same ledger; the planning end reads the result back.
  const settled = await receivingEndSettles(root, home, 'dshline', soloId)
  assert.equal(settled.path.some((step) => step.node === soloId && step.result === 'completed'), true, 'the receiving end settled the node')
  const readBack = await call(handler, { word: 'dag', args: ['info', soloId], cwd: root })
  assert.equal(readBack.isError, false, readBack.text)
  assert.match(readBack.text, /completed/)
  const planAfter = await call(handler, { word: 'plan', args: ['--cycle', 'dshline', '--json'], cwd: root })
  const afterPlan = JSON.parse(planAfter.text.slice(planAfter.text.indexOf('{'), planAfter.text.lastIndexOf('}') + 1))
  assert.equal(afterPlan.action, 'open_node', 'the settled upstream frees the next node in the plan reading')
  assert.equal(afterPlan.node_id, nextId, 'the next node is now the ready pick')
  // No double settlement: the receiving side settles once; a second settle refuses.
  const doubleSettle = await (async () => {
    const handle = await engine.open(root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home })
    try {
      await handle.conductor.settle({ cycle: 'dshline', node: soloId })
      return 'settled again'
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  })()
  assert.match(doubleSettle, /nothing_to_settle|nothing to settle|there is nothing to settle/, 'a second settlement refuses')
  assert.equal(door.state.openCount, 1, 'no extra dispatch anywhere in the cycle')
})

function snapshotOf(root) {
  const out = {}
  const walk = (dir, prefix) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const rel = `${prefix}${entry.name}`
      if (entry.isDirectory()) {
        out[`${rel}/`] = 'dir'
        walk(join(dir, entry.name), `${rel}/`)
      } else {
        out[rel] = 'file'
      }
    }
  }
  walk(root, '')
  return out
}

test('concurrent duplicate authorizations open one session: the loser reads already_open', async (t) => {
  const { root, door, handler, heldId } = await rig(t, { name: `concurrent-${Date.now()}` })
  const first = call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  const second = call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  const [a, b] = await Promise.all([first, second])
  const outcomes = [a, b].map((r) => ({ isError: r.isError, opened: /dispatch opened/.test(r.text), skipped: /already has its session out/.test(r.text) }))
  assert.equal(outcomes.filter((o) => o.opened).length, 1, `exactly one call reports opened: ${JSON.stringify(outcomes)}`)
  assert.equal(outcomes.filter((o) => o.skipped).length, 1, 'exactly one call reports already_open')
  assert.equal(door.state.mintedCount, 1, 'the door double minted exactly one session')
  assert.equal(door.state.openCount, 1, 'the door double received exactly one open')
  const startedSnap = snapshotOf(join(root, '.superworker', 'meta'))
  assert.ok(Object.keys(startedSnap).some((rel) => rel === `launch/demo/${heldId}/started`), 'the winner wrote the started claim')
})

test('a lost receipt after acceptance stays unknown, never re-dispatched, and is pending check on the ledger', async (t) => {
  const { root, home, door, handler, heldId, auditFile } = await rig(t, { name: `lost-receipt-${Date.now()}`, behavior: 'accept-hang' })
  const granted = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(granted.isError, true, granted.text)
  assert.match(granted.text, /dsh-dispatch-unknown/)
  assert.match(granted.text, /UNKNOWN/)
  assert.match(granted.text, /do not re-dispatch/i)
  assert.match(granted.text, /dsh-\w+-\w+/)
  assert.ok(granted.text.includes(auditFile), 'the answer names the audit file the clue lives in')
  assert.match(granted.text, /pending check/)
  assert.equal(door.state.mintedCount, 1, 'the host minted one session behind the lost receipt')
  assert.equal(door.state.openCount, 1, 'the adapter never sent a second open')
  assert.equal(existsSync(auditFile), true, 'the audit line landed on disk')
  const auditLine = JSON.parse(readFileSync(auditFile, 'utf8').trim())
  assert.equal(auditLine.outcome, 'unknown')
  assert.ok(!JSON.stringify(auditLine).includes(door.token), 'no credential in the audit line')
  const faultPath = join(root, '.superworker', 'meta', 'relay-faults', `${heldId}.json`)
  assert.equal(existsSync(faultPath), true, 'the relay fault is recorded on the ledger')
  const fault = JSON.parse(readFileSync(faultPath, 'utf8'))
  assert.equal(fault.node, heldId)
  assert.equal(fault.code, 'dsh-dispatch-unknown')
  assert.equal(fault.host, 'dsh')
  const handle = await engine.open(root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home })
  const plan = await handle.conductor.next({ cycle: 'demo' })
  assert.ok(plan.last_relay_fault !== undefined, 'the plan reading carries the pending fault')
  assert.equal(plan.last_relay_fault.code, 'dsh-dispatch-unknown')
  const meta = snapshotOf(join(root, '.superworker', 'meta'))
  assert.equal(Object.keys(meta).some((rel) => rel === `launch/demo/${heldId}/started`), false, 'no started claim was written behind an unknown outcome')
})

test('a failed audit write keeps the outcome unknown and lands the durable relay fault anyway', async (t) => {
  const { root, home, door, handler, heldId, auditFile } = await rig(t, { name: `write-failure-${Date.now()}`, behavior: 'accept-hang', auditBlock: true })
  const granted = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(granted.isError, true, granted.text)
  assert.match(granted.text, /dsh-dispatch-unknown/)
  assert.match(granted.text, /audit line could not be appended/, 'the failed audit write is named, never swallowed')
  assert.match(granted.text, /do not re-dispatch/i)
  assert.equal(door.state.openCount, 1)
  const faultPath = join(root, '.superworker', 'meta', 'relay-faults', `${heldId}.json`)
  assert.equal(existsSync(faultPath), true, 'the fault record (a different file) still lands')
  const handle = await engine.open(root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home })
  const plan = await handle.conductor.next({ cycle: 'demo' })
  assert.equal(plan.last_relay_fault?.code, 'dsh-dispatch-unknown')
  const auditProbe = readdirSync(join(root, '.superworker', 'meta', 'dsh-dispatch-audit.jsonl'))
  assert.deepEqual(auditProbe, [], 'the audit target stays an empty directory — nothing pretended to be a written audit line')
})

test('the machine-wide drill switch refuses an authorized dispatch: no open, no started marker', async (t) => {
  const { root, home, door, handler, heldId, doorsDir } = await rig(t, { name: `drill-${Date.now()}` })
  // A second handler over the same rig, with the machine-wide drill switch on: an authorized
  // dispatch must be refused, not silently degraded into a drill receipt.
  const drillHandler = createMcpHandler({
    homeDir: home,
    hostsProbe: probeFor(home, doorsDir),
    dshEnv: { SW_DSH_DOORS_DIR: doorsDir, DSH_CONDUCT_SPAWN_DRY_RUN: '1' },
    dshTimeouts: SHORT_TIMEOUTS,
    language: 'zh',
  })
  const rehearsal = await call(drillHandler, { word: 'dispatch', args: ['demo', '--dry-run'], cwd: root })
  assert.equal(rehearsal.isError, false, rehearsal.text)
  assert.match(rehearsal.text, /dry run: nothing was opened/, 'the rehearsal stays open under the drill switch')
  assert.equal(door.state.openCount, 0, 'the rehearsal still opens nothing')
  const granted = await call(drillHandler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(granted.isError, true, granted.text)
  assert.match(granted.text, /DSH_CONDUCT_SPAWN_DRY_RUN/, 'the answer names the drill switch')
  assert.equal(door.state.openCount, 0, 'the authorized dispatch under the drill switch opened nothing')
  assert.equal(door.state.mintedCount, 0, 'no session was minted behind the refusal')
  const meta = snapshotOf(join(root, '.superworker', 'meta'))
  assert.equal(Object.keys(meta).some((rel) => rel === `launch/demo/${heldId}/started`), false, 'no started claim behind a refused dispatch')
  void handler
})

test('an opened dispatch whose audit write failed names the failure in the answer, never swallowed', async (t) => {
  const { root, home, door, handler, heldId, auditFile } = await rig(t, { name: `audit-open-${Date.now()}`, auditBlock: true })
  const granted = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(granted.isError, false, granted.text)
  assert.match(granted.text, /dispatch opened/, 'the dispatch itself succeeded')
  assert.ok(granted.text.includes(auditFile), 'the answer names the audit file that could not be written')
  assert.match(granted.text, /audit line could not be appended/, 'the failed audit write is named, never swallowed')
  assert.equal(door.state.openCount, 1, 'the open itself went through')
  assert.deepEqual(readdirSync(auditFile), [], 'the audit target stays an empty directory — the clue lives in the in-memory trail')
  // The same disclosure rides the JSON payload's warnings, on a second node of the same
  // audit-blocked workspace (the first is already out).
  const freshId = await fixtureRun(['dag', 'add', 'Second disclosed node', '--cycle', 'demo'], root, home)
    .then((out) => /Node created: ([0-9a-f-]{36})/.exec(out)[1])
  await fixtureRun(['config', 'set', 'host', 'dsh', '--node', freshId], root, home)
  await fixtureRun(['config', 'set', 'model', 'deepseek/deepseek-chat', '--host', 'dsh', '--effort', 'medium', '--node', freshId], root, home)
  await fixtureRun(['hold', freshId, '--cycle', 'demo'], root, home)
  const asJson = await call(handler, { word: 'dispatch', args: ['demo', '--json'], cwd: root, authorize: { node: freshId } })
  assert.equal(asJson.isError, false, asJson.text)
  const payload = JSON.parse(asJson.text.slice(asJson.text.indexOf('{'), asJson.text.lastIndexOf('}') + 1))
  assert.equal(payload.action, 'opened')
  assert.ok(Array.isArray(payload.warnings) && payload.warnings.some((w) => w.includes(auditFile) && /audit line could not be appended/.test(w)), 'the JSON payload carries the audit warning too')
  assert.equal(door.state.openCount, 2)
})

test('after a process restart the ledger and audit keep every clue, reads open nothing, and an explicit new dispatch is the only road', async (t) => {
  const name = `restart-${Date.now()}`
  const root = join(base, name)
  const home = join(base, `${name}-home`)
  mkdirSync(home, { recursive: true })
  const ws = await createSampleWorkspace({ root, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home, claimed: true })
  const heldId = JSON.parse(readFileSync(join(root, '.superworker/state.json'), 'utf8'))
    .cycles.find((cycle) => cycle.id === 'demo').holding[0].id
  await fixtureRun(['config', 'set', 'host', 'dsh', '--node', heldId], root, home)
  await fixtureRun(['config', 'set', 'model', 'deepseek/deepseek-chat', '--host', 'dsh', '--effort', 'medium', '--node', heldId], root, home)
  const doorsDir = join(base, `${name}-doors`)
  const door = createDshDoorDouble({ profile: name })
  const port = await door.listen()
  await writeDoorFile(doorsDir, doorRecord({ spelling: 'legacy', pid: process.pid, port, token: door.token, profile: name }))
  const handlerOne = createMcpHandler({ homeDir: home, hostsProbe: probeFor(home, doorsDir), dshEnv: { ...DOOR_ENV, SW_DSH_DOORS_DIR: doorsDir }, dshTimeouts: SHORT_TIMEOUTS, language: 'zh' })
  t.after(async () => {
    await door.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(doorsDir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
    void ws
  })

  // First process: the receipt is lost — unknown on the ledger, one minted session at the door.
  door.setBehavior('accept-hang')
  const lost = await call(handlerOne, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(lost.isError, true)
  assert.match(lost.text, /dsh-dispatch-unknown/)

  // "Restart": a fresh handler (fresh in-memory trails, fresh executor), same workspace, same door.
  const handlerTwo = createMcpHandler({ homeDir: home, hostsProbe: probeFor(home, doorsDir), dshEnv: { ...DOOR_ENV, SW_DSH_DOORS_DIR: doorsDir }, dshTimeouts: SHORT_TIMEOUTS, language: 'zh' })
  const plan = await call(handlerTwo, { word: 'plan', args: ['--cycle', 'demo', '--json'], cwd: root })
  assert.equal(plan.isError, false, plan.text)
  assert.match(plan.text, /last_relay_fault/, 'the pending fault survives the restart')
  const rehearsal = await call(handlerTwo, { word: 'dispatch', args: ['demo', '--dry-run'], cwd: root })
  assert.equal(rehearsal.isError, false, rehearsal.text)
  assert.equal(door.state.openCount, 1, 'reads and rehearsals after the restart open nothing')
  assert.equal(door.state.mintedCount, 1)

  // The explicit new decision: a second authorized dispatch is the caller's own fresh act. It
  // opens exactly one more session and washes the fault on success.
  door.setBehavior('open')
  const again = await call(handlerTwo, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(again.isError, false, again.text)
  assert.match(again.text, /dispatch opened/)
  assert.equal(door.state.mintedCount, 2, 'exactly one more session, by explicit decision')
  assert.equal(door.state.openCount, 2)
  const faultPath = join(root, '.superworker', 'meta', 'relay-faults', `${heldId}.json`)
  assert.equal(existsSync(faultPath), false, 'a successful dispatch washes the fault')
  const handle = await engine.open(root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home })
  const cleanPlan = await handle.conductor.next({ cycle: 'demo' })
  assert.equal(cleanPlan.last_relay_fault, undefined, 'the plan no longer carries the fault')

  // And a second dispatch of the same node after success reads already_open — the started claim
  // on disk keeps one node to one session across restarts.
  const encore = await call(handlerTwo, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(encore.isError, false, encore.text)
  assert.match(encore.text, /already has its session out/)
  assert.equal(door.state.mintedCount, 2, 'no second session for the same node')
})

test('an unselected or unsupported host is refused before the claim, and a missing selection is refused at the wire gate', async (t) => {
  const { root, ws, home, door, handler, heldId } = await rig(t, { name: `wrong-host-${Date.now()}` })
  // Two fresh nodes joined to the sample line: one naming an unreachable, non-dsh host, one with
  // no host at all (the chain would fall back to the driving host, which the DSH executor cannot
  // serve), and the held rig node stripped of its model for the wire-gate case.
  const fresh = (title) => fixtureRun(['dag', 'add', title, '--cycle', 'demo'], root).then((out) => /Node created: ([0-9a-f-]{36})/.exec(out)[1])
  const ghostId = await fresh('Ghost-hosted node')
  const unroutedId = await fresh('Unrouted node')
  const bareId = await fresh('Dsh-hosted node without a model')
  await fixtureRun(['config', 'set', 'host', 'ghost', '--node', ghostId], root)
  await fixtureRun(['hold', ghostId, '--cycle', 'demo'], root)
  const ghost = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: ghostId } })
  assert.equal(ghost.isError, true, ghost.text)
  assert.match(ghost.text, /refused before the claim/)
  assert.match(ghost.text, /host "ghost"/)
  assert.equal(door.state.mintedCount, 0)
  assert.equal(door.state.healthCount, 0, 'a non-dsh host is refused before any door is touched')

  await fixtureRun(['hold', unroutedId, '--cycle', 'demo'], root)
  const unrouted = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: unroutedId } })
  assert.equal(unrouted.isError, true, unrouted.text)
  assert.match(unrouted.text, /refused before the claim/)
  assert.match(unrouted.text, /no host/)
  assert.equal(door.state.mintedCount, 0)

  await fixtureRun(['config', 'set', 'host', 'dsh', '--node', bareId], root)
  await fixtureRun(['hold', bareId, '--cycle', 'demo'], root)
  const bare = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: bareId } })
  assert.equal(bare.isError, true, bare.text)
  assert.match(bare.text, /dsh-dispatch-refused model-required/, 'the door requires an explicit model; the adapter refuses pre-send')
  assert.equal(door.state.mintedCount, 0, 'nothing was opened without the selection')
  assert.equal(door.state.openCount, 0, 'not even one open left the process')

  // The selected-and-routed node from the rig still answers normally afterwards.
  const ok = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(ok.isError, false, ok.text)
  assert.equal(door.state.mintedCount, 1)
  void ws
  void home
})

test('the audit line of every attempt (opened and refused) carries node, cycle and door clues without credentials', async (t) => {
  const { root, door, handler, heldId, auditFile } = await rig(t, { name: `audit-${Date.now()}` })
  const ok = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(ok.isError, false, ok.text)
  const lines = readFileSync(auditFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].outcome, 'opened')
  assert.equal(lines[0].host, 'dsh')
  assert.equal(lines[0].request.node, heldId)
  assert.equal(lines[0].request.cycle, 'demo')
  assert.ok(lines[0].request.promptSha256.length === 64)
  assert.equal(typeof lines[0].door.port, 'number')
  assert.equal(JSON.stringify(lines).includes(door.token), false)
})
