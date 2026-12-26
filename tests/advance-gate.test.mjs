/**
 * Fast-tier end-to-end tests for the restricted whole-line advance gate (node 7): the tool faces
 * (`cycle grant`, `advance <cycle> --preview`, `advance <cycle>`, `advance <cycle> --stop`) are
 * driven through the real MCP handler against the real packaged vendor engine, temp ledgers,
 * loopback door doubles (DSH + Antigravity) and the in-memory fake app-server. No real host, no
 * real model, no real desktop; child-free except loopback servers inside this process.
 *
 * Groups:
 *  1. Gate refusals and payload validation — refused lines leave the workspace byte-identical.
 *  2. Grant issuance → read-only preview → one wave per call completes a three-node dependency
 *     chain across dsh and antigravity hosts; receipts stay acceptance-only.
 *  3. Stop (`--stop`) revokes only the named owner's grant; the relay latches on revocation;
 *     `supersedeRevoked` issues a fresh grantId; the entry never runs another scheduler's grant.
 *  4. Graph/model/extra-node drift, drill switch, lost receipts (pending check, never re-sent),
 *     and a planted in-flight claim surviving a "restart" (a fresh handler instance).
 *  5. The desktop-lifecycle relay completes a granted chain after the planning chat leaves, then
 *     latches on cycle completion — the truly automatic part.
 *  6. A codex-routed wave stays create-only: one chat, zero model requests, `awaiting-visible`.
 *
 * Truly automatic vs. human: the relay chain, waves and latches run unattended; the settlements
 * (`handoff`/`settle` below), the desktop visible confirmation (`turn/start` stays 0) and every
 * workspace approval remain human steps — stand-ins perform them here so no prompt is bypassed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpHandler, PLANNING_ENTRY_DISPATCHER_ID } from '../mcp/superworker-mcp.mjs'
import {
  advanceCycle,
  cycleAdvancePathsOf,
  issueCycleGrant,
  previewCycleAdvance,
  readCycleGrant,
  revokeCycleGrant,
} from '../mcp/cycle-advance.mjs'
import { createHostsProbe } from '../mcp/hosts-probe.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeModel as fakeDesktopModel, fakeProject, fakeSkill } from './desktop/helpers/fake-app-server.mjs'
import { createDshDoorDouble, doorRecord, writeDoorFile } from './dsh/helpers/door-double.mjs'
import { DesktopLifecycleRelay } from '../launcher/relay.mjs'
import { snapshotTree } from './helpers/sample.mjs'
import { loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

const DSH_MODEL = 'deepseek/deepseek-chat'
const AG_MODEL = 'gemini-helium-high'
const AG_TOKEN = 'ag-advance-gate-fixture-token'
const DESK_MODEL = 'gpt-6-luna'
const DESK_EFFORT = 'low'
const RELAY_DISPATCHER = 'desktop-launcher-relay'
const LAUNCH_ID = '76b5c91c36ea4e2598f75952c908f02d'
const SKILL_NAME = 'codex-superworker:sw-conduct'
const SKILL_PLUGIN = 'codex-superworker@superworker-local'
const SHORT_DSH_TIMEOUTS = { healthTimeoutMs: 800, modelsTimeoutMs: 800, openTimeoutMs: 900 }

let engine

test.before(async () => {
  engine = await loadEngine(VENDOR_ROOT)
})

function parseNodeId(stdout, label) {
  const match = /Node created: ([0-9a-f-]{36})/.exec(stdout)
  assert.notEqual(match, null, `${label} did not report a node id: ${stdout}`)
  return match[1]
}

async function runEngine(argv, root, homeDir) {
  const result = await engine.answer(argv, {
    root,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    packageRoot: VENDOR_ROOT,
    homeDir,
    drivingHost: 'codex',
    language: 'zh',
    readInput: () => Promise.reject(new Error('no input stream in advance-gate fixture')),
  })
  assert.equal(result.code, 0, `engine failed (${result.code}): ${argv.join(' ')}\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

async function callTool(handler, args) {
  const response = await handler({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'superworker', arguments: args },
  })
  const result = response?.result ?? {}
  const text = (result.content ?? []).map((item) => item.text ?? '').join('')
  assert.equal(text.includes(AG_TOKEN), false, 'Antigravity door token must never appear in tool output')
  return { isError: result.isError === true, text }
}

async function settleNode(root, homeDir, cycle, nodeId, status = 'completed') {
  const handle = engine.open(root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir, drivingHost: 'codex' })
  await handle.conductor.handoff({ cycle, node: nodeId, status, summary: `advance-gate ${status}` })
  await handle.conductor.settle({ cycle, node: nodeId })
}

function claimPathOf(root, cycle, nodeId) {
  return join(root, '.superworker', 'meta', 'cycle-advance', 'claims', cycle, `${nodeId}.json`)
}

async function until(getter, { what = 'condition', timeoutMs = 5000 } = {}) {
  const startedAt = Date.now()
  for (;;) {
    if (await getter()) return
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`)
    }
    await new Promise((pace) => setTimeout(pace, 10))
  }
}

/**
 * One isolated rig: a temp workspace whose chain (or single node) is colored into a cycle with
 * explicit host/model selections, a loopback DSH door double, an Antigravity loopback double and
 * the in-memory fake desktop app-server. `connect()` builds fresh MCP handlers (a fresh handler
 * is also the stand-in for "the entry process restarted").
 */
async function advanceRig(t, label, specs, capabilities = ['models', 'execute-only-v1']) {
  const dir = mkdtempSync(join(tmpdir(), `sw-advance-gate-${label}-`))
  const root = join(dir, 'repo')
  const home = join(dir, 'home')
  const dshDoors = join(dir, 'dsh-doors')
  const agDoors = join(dir, 'ag-doors')
  const codexHome = join(home, '.codex')
  mkdirSync(root, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(dshDoors, { recursive: true })
  mkdirSync(agDoors, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) })

  await runEngine(['init', '--no-own-repo'], root, home)
  await runEngine(['cycle', 'create', 'line', '--title', `Advance gate line (${label})`], root, home)
  const ids = {}
  for (const spec of specs) {
    const argv = ['dag', 'add', spec.title, '--cycle', 'line', '--mode', 'auto']
    const id = parseNodeId(await runEngine(argv, root, home), spec.key)
    ids[spec.key] = id
    await runEngine(['config', 'set', 'host', spec.host, '--node', id], root, home)
    const modelArgs = ['config', 'set', 'model', spec.model, '--host', spec.host]
    if (spec.effort) modelArgs.push('--effort', spec.effort)
    modelArgs.push('--node', id)
    await runEngine(modelArgs, root, home)
    for (const dep of spec.deps ?? []) {
      await runEngine(['dag', 'depend', id, '--on', ids[dep]], root, home)
    }
  }
  await runEngine(['config', 'set', 'parallel', '2', '--cycle', 'line'], root, home)

  const dshDoor = createDshDoorDouble({ profile: label, capabilities })
  const dshPort = await dshDoor.listen()
  await writeDoorFile(dshDoors, doorRecord({ spelling: 'legacy', pid: process.pid, port: dshPort, token: dshDoor.token, profile: label }))
  t.after(async () => { await dshDoor.close() })

  const agPosts = []
  const agServer = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${AG_TOKEN}`)
    const reply = (body) => res.end(JSON.stringify({ ok: true, protocolVersion: '1', ...body }))
    if (req.url === '/health') return reply({ pid: process.pid, host: 'antigravity', capabilities })
    if (req.url === '/models') return reply({ host: 'antigravity', complete: true, models: [{ id: AG_MODEL }] })
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    agPosts.push({ path: req.url, body })
    if (req.url === '/projects/register') return reply({ project: { path: body.path } })
    assert.equal(req.url, '/sessions/create')
    return reply({ session: { project: body.project, id: `ag-session-${agPosts.filter((p) => p.path === '/sessions/create').length}` } })
  })
  await new Promise((resolve) => agServer.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => agServer.close(resolve)))
  writeFileSync(join(agDoors, 'ag.json'), JSON.stringify({
    kind: 'superworker-door', protocolVersion: '1', host: 'antigravity',
    address: '127.0.0.1', pid: process.pid, port: agServer.address().port, token: AG_TOKEN,
  }))

  const skillPath = join(dir, 'SKILL.md')
  writeFileSync(skillPath, '---\nname: sw-conduct\n---\n\nadvance-gate conductor fixture\n', 'utf8')
  const app = createFakeAppServer({
    codexHome,
    projects: [fakeProject({ id: `proj-${label}`, name: label, roots: [root] })],
    models: [fakeDesktopModel({ id: DESK_MODEL, efforts: ['low', 'medium'] })],
    skillsByCwd: { [root]: [fakeSkill({ name: SKILL_NAME, path: skillPath, pluginId: SKILL_PLUGIN })] },
  })

  const connect = () => createMcpHandler({
    homeDir: home,
    language: 'zh',
    hostsProbe: createHostsProbe({ env: { HOME: home, USERPROFILE: home, SW_DSH_DOORS_DIR: dshDoors, SW_DOORS_DIR: agDoors }, homeDir: home }),
    dshEnv: { SW_DSH_DOORS_DIR: dshDoors },
    dshTimeouts: SHORT_DSH_TIMEOUTS,
    desktop: {
      connect: async () => connectDesktopSession({
        transport: app.createTransport({ kind: 'proxy', shared: true }),
        clientName: 'advance-gate',
        expectedCodexHome: codexHome,
      }),
    },
  })

  const grantNodes = {}
  for (const spec of specs) {
    grantNodes[ids[spec.key]] = { host: spec.host, model: spec.model, ...(spec.effort === undefined ? {} : { effort: spec.effort }) }
  }

  return {
    dir, root, home, ids, grantNodes,
    dshDoor, agPosts, agCreates: () => agPosts.filter((p) => p.path === '/sessions/create'),
    app, connect,
    countDesktop: (method) => app.server.received.filter((msg) => msg.method === method).length,
  }
}

// ---- 1. Gate refusals, smuggled payloads and shape validation ----
test('advance and cycle grant refuse cleanly without grants or payloads and leave the workspace byte-identical', async (t) => {
  const rig = await advanceRig(t, 'refusals', [
    { key: 'a', title: 'A', host: 'dsh', model: DSH_MODEL },
  ])
  const handler = rig.connect()
  const before = snapshotTree(rig.root)

  const refused = [
    ['bare advance without a grant', { word: 'advance', args: ['line'], cwd: rig.root }],
    ['advance with flags but no cycle name', { word: 'advance', args: ['--json'], cwd: rig.root }],
    ['advance run wearing a help flag', { word: 'advance', args: ['line', '--help'], cwd: rig.root }],
    ['advance stop wearing a help flag', { word: 'advance', args: ['line', '--stop', '--help'], cwd: rig.root }],
    ['advance with an unknown flag', { word: 'advance', args: ['line', '--model', 'x'], cwd: rig.root }],
    ['advance stop without the grant payload', { word: 'advance', args: ['line', '--stop'], cwd: rig.root }],
    ['cycle grant without the grant payload', { word: 'cycle', args: ['grant', 'line'], cwd: rig.root }],
    ['cycle grant without a cycle', { word: 'cycle', args: ['grant'], cwd: rig.root }],
    ['cycle grant with a foreign flag', { word: 'cycle', args: ['grant', 'line', '--start'], cwd: rig.root }],
  ]
  for (const [label, args] of refused) {
    const result = await callTool(handler, args)
    assert.equal(result.isError, true, `${label} must be refused: ${result.text}`)
    assert.match(result.text, /Refused by the Codex SuperWorker planning entry/, label)
  }

  // The whole-line grant payload rides its two lines only.
  const grant = { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: rig.grantNodes, maxConcurrent: 2 }
  for (const [label, args] of [
    ['grant payload on a read', { word: 'plan', args: [], cwd: rig.root, grant }],
    ['grant payload on a rehearsal', { word: 'dispatch', args: ['line', '--dry-run'], cwd: rig.root, grant }],
    ['grant payload on a real dispatch', { word: 'dispatch', args: ['line'], cwd: rig.root, authorize: { node: rig.ids.a }, grant }],
    ['grant payload on hold', { word: 'hold', args: [rig.ids.a, '--cycle', 'line'], cwd: rig.root, grant }],
    ['grant payload on handoff', { word: 'handoff', args: ['line', rig.ids.a, 'completed'], cwd: rig.root, grant }],
    ['grant payload on cycle grant help', { word: 'cycle', args: ['grant', 'line'], help: true, cwd: rig.root, grant }],
    ['grant payload on plain preview', { word: 'advance', args: ['line', '--preview'], cwd: rig.root, grant }],
  ]) {
    const result = await callTool(handler, args)
    assert.equal(result.isError, true, `${label} must refuse the smuggled whole-line authorization: ${result.text}`)
    assert.match(result.text, /smuggled whole-line authorization/, label)
  }
  // A single-node `authorize` payload never widens into a whole-line advance either.
  const authorizeOnAdvance = await callTool(handler, { word: 'advance', args: ['line'], cwd: rig.root, authorize: { node: rig.ids.a } })
  assert.equal(authorizeOnAdvance.isError, true)
  assert.match(authorizeOnAdvance.text, /smuggled authorization/)

  // Bad grant shapes are refused before anything is written.
  const badShapes = [
    ['single-node shape', { node: rig.ids.a, dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, maxConcurrent: 1 }],
    ['empty nodes', { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: {}, maxConcurrent: 1 }],
    ['wildcard node key', { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: { '*': { host: 'dsh', model: DSH_MODEL } }, maxConcurrent: 1 }],
    ['human-bypass field', { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: rig.grantNodes, maxConcurrent: 2, visible: true }],
    ['delivery token inside the grant', { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: rig.grantNodes, maxConcurrent: 2, deliveryToken: 'x'.repeat(48) }],
    ['bad maxConcurrent', { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: rig.grantNodes, maxConcurrent: 0 }],
    ['bad dispatcher id', { dispatcherId: '../escape', nodes: rig.grantNodes, maxConcurrent: 2 }],
    ['unknown field', { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: rig.grantNodes, maxConcurrent: 2, allowModelDrift: true }],
    ['bad whenShelved', { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: rig.grantNodes, maxConcurrent: 2, whenShelved: 'maybe' }],
  ]
  for (const [label, payload] of badShapes) {
    const result = await callTool(handler, { word: 'cycle', args: ['grant', 'line'], cwd: rig.root, grant: payload })
    assert.equal(result.isError, true, `${label} must refuse: ${result.text}`)
  }

  // Help requests answer the plugin-authored pages without executing anything.
  const advanceHelp = await callTool(handler, { word: 'advance', help: true, cwd: rig.root })
  assert.equal(advanceHelp.isError, false, advanceHelp.text)
  assert.match(advanceHelp.text, /usage: advance <cycle>/)
  const grantHelp = await callTool(handler, { word: 'cycle', args: ['grant'], help: true, cwd: rig.root })
  assert.equal(grantHelp.isError, false, grantHelp.text)
  assert.match(grantHelp.text, /usage: cycle grant <cycle>/)
  const previewHelp = await callTool(handler, { word: 'advance', args: ['line', '--preview', '--help'], cwd: rig.root })
  assert.equal(previewHelp.isError, false, previewHelp.text)
  assert.match(previewHelp.text, /usage: advance <cycle>/)

  // The no-grant preview is a read-only honest report.
  const preview = await callTool(handler, { word: 'advance', args: ['line', '--preview'], cwd: rig.root })
  assert.equal(preview.isError, false, preview.text)
  assert.match(preview.text, /advance preview \(read-only/)
  assert.match(preview.text, /grant-missing/)

  assert.deepEqual(snapshotTree(rig.root), before, 'refused and read-only calls must leave the workspace byte-identical')
  await engine // keep the handle alive for the fixture lifetime
})

// ---- 2. Grant → preview → one wave per call completes a cross-host dependency chain ----
test('a whole-line grant drives one wave per call through a dsh→antigravity→dsh chain with acceptance-only receipts', async (t) => {
  const rig = await advanceRig(t, 'chain', [
    { key: 'a', title: 'A dsh', host: 'dsh', model: DSH_MODEL },
    { key: 'b', title: 'B antigravity', host: 'antigravity', model: AG_MODEL, deps: ['a'] },
    { key: 'c', title: 'C dsh again', host: 'dsh', model: DSH_MODEL, deps: ['b'] },
  ])
  const handler = rig.connect()

  const issue = await callTool(handler, {
    word: 'cycle', args: ['grant', 'line'], cwd: rig.root,
    grant: { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: rig.grantNodes, maxConcurrent: 2 },
  })
  assert.equal(issue.isError, false, issue.text)
  assert.match(issue.text, /cycle grant issued: cg-/)
  assert.match(issue.text, new RegExp(`dispatcher: ${PLANNING_ENTRY_DISPATCHER_ID}`))
  const stored = readCycleGrant(rig.root, 'line')
  assert.equal(stored.ok, true, stored.error)
  assert.equal(stored.grant.scope.graphSnapshot.unfinishedCycleNodes.length, 3)

  // A second issuance refuses while the grant is active.
  const second = await callTool(handler, {
    word: 'cycle', args: ['grant', 'line'], cwd: rig.root,
    grant: { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: rig.grantNodes, maxConcurrent: 2 },
  })
  assert.equal(second.isError, true)
  assert.match(second.text, /grant-already-active/)

  // Preview before any wave: only `a` is ready; b and c wait on dependencies.
  const preview1 = await callTool(handler, { word: 'advance', args: ['line', '--preview', '--json'], cwd: rig.root })
  assert.equal(preview1.isError, false, preview1.text)
  const plan1 = JSON.parse(preview1.text)
  assert.equal(plan1.canAdvance, true)
  assert.deepEqual(plan1.plannedNodes.map((node) => node.nodeId), [rig.ids.a])
  assert.deepEqual(plan1.pendingDependencies.map((item) => item.nodeId).sort(), [rig.ids.b, rig.ids.c].sort())
  assert.equal(plan1.dryRun, true)

  // Wave 1: opens `a` on the DSH door only, pins it, leaves b/c untouched.
  const wave1 = await callTool(handler, { word: 'advance', args: ['line'], cwd: rig.root })
  assert.equal(wave1.isError, false, wave1.text)
  assert.match(wave1.text, /advance dispatched: cycle line/)
  assert.match(wave1.text, /dispatched this wave \(1\)/)
  assert.match(wave1.text, new RegExp(rig.ids.a))
  assert.equal(rig.dshDoor.state.opens.length, 1)
  assert.equal(rig.dshDoor.state.opens[0].model, DSH_MODEL)
  assert.equal(rig.dshDoor.state.opens[0].executionMode, 'execute-only-v1')
  assert.equal(rig.agCreates().length, 0)
  assert.equal(readFileSync(claimPathOf(rig.root, 'line', rig.ids.a), 'utf8').includes('"status": "opened"'), true)
  assert.equal(existsSync(claimPathOf(rig.root, 'line', rig.ids.b)), false)

  // One call runs one wave: an immediate second call has nothing ready (a is opened but not
  // completed, so b and c still wait on dependencies) — and no door opens twice for one node.
  const again = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
  assert.equal(again.isError, false, again.text)
  const receiptAgain = JSON.parse(again.text)
  assert.deepEqual(receiptAgain.dispatched, [])
  assert.equal(rig.dshDoor.state.opens.length, 1, 'no door may be opened twice for the same node')

  // The execution side settles a (the dispatched chat's own close-out, stand-in here).
  await settleNode(rig.root, rig.home, 'line', rig.ids.a)

  // Wave 2: antigravity.
  const wave2 = await callTool(handler, { word: 'advance', args: ['line'], cwd: rig.root })
  assert.equal(wave2.isError, false, wave2.text)
  assert.match(wave2.text, new RegExp(rig.ids.b))
  assert.equal(rig.agCreates().length, 1)
  assert.equal(rig.agCreates()[0].body.model, AG_MODEL)
  assert.equal(rig.agCreates()[0].body.executionMode, 'execute-only-v1')
  assert.equal(rig.dshDoor.state.opens.length, 1)

  await settleNode(rig.root, rig.home, 'line', rig.ids.b)

  // Wave 3: the second dsh node; then the line reads back complete.
  const wave3 = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
  assert.equal(wave3.isError, false, wave3.text)
  const receipt3 = JSON.parse(wave3.text)
  assert.deepEqual(receipt3.dispatched.map((item) => item.nodeId), [rig.ids.c])
  assert.equal(rig.dshDoor.state.opens.length, 2)

  await settleNode(rig.root, rig.home, 'line', rig.ids.c)
  const previewEnd = await callTool(handler, { word: 'advance', args: ['line', '--preview'], cwd: rig.root })
  assert.match(previewEnd.text, /status: complete/)
  assert.match(previewEnd.text, /canAdvance: false/)

  // The audit trail records the grant issuance and every dispatch honestly.
  const audit = readFileSync(join(rig.root, '.superworker', 'meta', 'cycle-advance', 'audit.jsonl'), 'utf8')
  assert.match(audit, /"event":"grant-issued"/)
  assert.match(audit, /"event":"dispatch-opened"/)
  assert.equal(audit.includes(AG_TOKEN), false, 'no door token may reach the audit trail')
})

for (const host of ['dsh', 'antigravity']) {
  test(`an ordinary ${host} door requires manual handoff before any whole-line POST`, async t => {
    const rig = await advanceRig(t, host, [
      { key: 'a', title: 'First', host, model: host === 'dsh' ? DSH_MODEL : AG_MODEL },
    ], ['models'])
    const handler = rig.connect()
    const issue = await callTool(handler, {
      word: 'cycle', args: ['grant', 'line'], cwd: rig.root,
      grant: { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, nodes: rig.grantNodes, maxConcurrent: 1 },
    })
    assert.equal(issue.isError, false, issue.text)
    const wave = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
    assert.equal(wave.isError, false, wave.text)
    const result = JSON.parse(wave.text)
    assert.equal(result.refused[0]?.code, 'manual-handoff', wave.text)
    assert.deepEqual(result.dispatched, [])
    assert.deepEqual(result.pendingCheck, [])
    assert.equal(rig.dshDoor.state.openCount, 0)
    assert.equal(rig.agPosts.length, 0, 'no project registration or chat creation')
    assert.equal(existsSync(claimPathOf(rig.root, 'line', rig.ids.a)), false)
  })
}

test('the tool cannot issue a desktop grant without a matching installed listener or invent a launch', async t => {
  const rig = await advanceRig(t, 'unbound', [{ key: 'a', title: 'First', host: 'dsh', model: DSH_MODEL }])
  const before = snapshotTree(rig.root)
  for (const payload of [
    { dispatcherId: RELAY_DISPATCHER },
    { dispatcherId: RELAY_DISPATCHER, launchId: LAUNCH_ID },
    { dispatcherId: 'other-relay' },
  ]) {
    const result = await callTool(rig.connect(), {
      word: 'cycle', args: ['grant', 'line'], cwd: rig.root,
      grant: { ...payload, nodes: rig.grantNodes, maxConcurrent: 1 },
    })
    assert.equal(result.isError, true, result.text)
    assert.match(result.text, /not-installed|unknown field|dispatcherId/)
  }
  assert.deepEqual(snapshotTree(rig.root), before)
})

// ---- 3. Stop revokes the named owner's grant; the relay latches; supersede issues a fresh id ----
test('advance --stop revokes only the named dispatcher grant, the relay latches on revocation, supersede re-issues', async (t) => {
  const rig = await advanceRig(t, 'stop', [
    { key: 'a', title: 'A', host: 'dsh', model: DSH_MODEL },
  ])
  const handler = rig.connect()
  // The relay-bound grant is minted through the module here: this call is the stand-in for the
  // user's explicit "authorize the desktop relay" decision, recorded with the relay's dispatcher.
  const grant = await issueCycleGrant({
    engine, workspaceRoot: rig.root, cycle: 'line', dispatcherId: RELAY_DISPATCHER, launchId: LAUNCH_ID,
    nodes: rig.grantNodes, maxConcurrent: 2,
    vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home, language: 'zh',
  })

  // The entry refuses to run another scheduler's grant — and stops nothing without the payload.
  const hijack = await callTool(handler, { word: 'advance', args: ['line'], cwd: rig.root })
  assert.equal(hijack.isError, true)
  assert.match(hijack.text, /dispatcher-mismatch|belongs to dispatcher/)
  assert.equal(rig.dshDoor.state.opens.length, 0)

  // The stop face must name the owner; the entry's own id refuses.
  const wrongOwner = await callTool(handler, {
    word: 'advance', args: ['line', '--stop'], cwd: rig.root,
    grant: { dispatcherId: PLANNING_ENTRY_DISPATCHER_ID, reason: 'wrong owner' },
  })
  assert.equal(wrongOwner.isError, true)
  assert.match(wrongOwner.text, /dispatcher-mismatch/)

  // The honest stop names the relay and revokes it; the audit records who stopped it.
  const stop = await callTool(handler, {
    word: 'advance', args: ['line', '--stop'], cwd: rig.root,
    grant: { dispatcherId: RELAY_DISPATCHER, reason: 'user asked to stop the line' },
  })
  assert.equal(stop.isError, false, stop.text)
  assert.match(stop.text, /advance stopped: grant cg-/)
  assert.match(stop.text, /user asked to stop the line/)
  const revoked = readCycleGrant(rig.root, 'line')
  assert.equal(revoked.grant.status, 'revoked')
  assert.equal(revoked.grant.dispatcherId, RELAY_DISPATCHER)
  const audit = readFileSync(join(rig.root, '.superworker', 'meta', 'cycle-advance', 'audit.jsonl'), 'utf8')
  assert.match(audit, /"event":"grant-revoked"/)

  // A relay holding this grant latches shut on its next honest check (never retries).
  const relay = new DesktopLifecycleRelay({
    workspaceRoot: rig.root,
    cycle: 'line',
    dispatcherId: RELAY_DISPATCHER, launchId: LAUNCH_ID,
    preview: (input) => previewCycleAdvance({ ...input, engine, vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home, language: 'zh' }),
    advance: (input) => advanceCycle({ ...input, engine, executor: { async dispatch() { throw new Error('must not dispatch a revoked line') } }, vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home, language: 'zh' }),
    createWatcher: (workspaceRoot, onChange) => { void workspaceRoot; void onChange; return { close() {}, get active() { return true } } },
  })
  relay.start()
  await until(() => relay.status.stoppedReason?.code === 'grant-revoked', { what: 'the relay to latch on grant-revoked' })
  assert.equal(rig.dshDoor.state.opens.length, 0)

  // Re-authorization is a fresh human decision: supersede issues a NEW grant id.
  const replacement = await issueCycleGrant({
    engine, workspaceRoot: rig.root, cycle: 'line', dispatcherId: RELAY_DISPATCHER, launchId: LAUNCH_ID,
    nodes: rig.grantNodes, maxConcurrent: 2, supersedeRevoked: true,
    vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home, language: 'zh',
  })
  assert.equal(replacement.grantId === grant.grantId, false, 'supersede must mint a fresh grantId')
  assert.equal(replacement.supersedesGrantId, grant.grantId)
  // ...and the entry still only runs its own dispatcher's grants, never the relay's new one.
  const stillRefused = await callTool(handler, { word: 'advance', args: ['line'], cwd: rig.root })
  assert.equal(stillRefused.isError, true)
  assert.match(stillRefused.text, /belongs to dispatcher/)
})

// ---- 4. Drift, drill switch, lost receipts and planted pending-checks survive a restart ----
test('graph, model and extra-node drift block the wave; the drill switch refuses; a lost receipt and a planted in-flight claim survive a fresh handler', async (t) => {
  const rig = await advanceRig(t, 'drift', [
    { key: 'a', title: 'A', host: 'dsh', model: DSH_MODEL },
    { key: 'b', title: 'B', host: 'dsh', model: DSH_MODEL },
  ])
  let handler = rig.connect()
  await issueCycleGrant({
    engine, workspaceRoot: rig.root, cycle: 'line', dispatcherId: PLANNING_ENTRY_DISPATCHER_ID,
    nodes: rig.grantNodes, maxConcurrent: 2,
    vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home, language: 'zh',
  })

  // Both nodes are ready in the first wave, so a drifted selection really lands in the plan.
  // Mode drift on b (upstream `dag update`, which this entry itself never exposes).
  await runEngine(['dag', 'update', rig.ids.b, '--mode', 'checkpoint'], rig.root, rig.home)
  const modeDrift = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
  assert.equal(modeDrift.isError, false, modeDrift.text)
  const modeDriftCodes = JSON.parse(modeDrift.text).blocked.map((item) => item.code).join(',')
  assert.match(modeDriftCodes, /graph-drift|checkpoint-stop/)

  // Model drift: the live selection walks away from the grant.
  await runEngine(['dag', 'update', rig.ids.b, '--mode', 'auto'], rig.root, rig.home)
  await runEngine(['config', 'set', 'model', 'deepseek/deepseek-reasoner', '--host', 'dsh', '--node', rig.ids.b], rig.root, rig.home)
  const modelDrift = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
  assert.match(JSON.parse(modelDrift.text).blocked.map((item) => item.code).join(','), /model-drift/)

  // An unauthorized extra node colored into the line after issuance.
  await runEngine(['config', 'set', 'model', DSH_MODEL, '--host', 'dsh', '--node', rig.ids.b], rig.root, rig.home)
  const extra = parseNodeId(await runEngine(['dag', 'add', 'Sneaky'], rig.root, rig.home), 'extra')
  await runEngine(['cycle', 'add', 'line', extra], rig.root, rig.home)
  const unauth = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
  assert.match(JSON.parse(unauth.text).blocked.map((item) => item.code).join(','), /unauthorized-node/)
  await runEngine(['dag', 'rm', extra], rig.root, rig.home)

  // The drill switch refuses a real advance and leaves the door untouched (preview still answers).
  const drillHandler = createMcpHandler({
    homeDir: rig.home,
    language: 'zh',
    dshEnv: { SW_DSH_DOORS_DIR: join(rig.dir, 'dsh-doors'), DSH_CONDUCT_SPAWN_DRY_RUN: '1' },
    dshTimeouts: SHORT_DSH_TIMEOUTS,
  })
  const drill = await callTool(drillHandler, { word: 'advance', args: ['line'], cwd: rig.root })
  assert.equal(drill.isError, true)
  assert.match(drill.text, /DSH_CONDUCT_SPAWN_DRY_RUN/)
  assert.equal(rig.dshDoor.state.opens.length, 0)

  // Lost receipt: the door mints but destroys the socket — the claim stays in-flight, the wave
  // halts, and a FRESH handler ("the entry restarted") still refuses, never re-sending.
  rig.dshDoor.setBehavior('accept-reset')
  const lost = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
  assert.equal(lost.isError, false, lost.text)
  assert.equal(rig.dshDoor.state.mintedCount, 1, 'the door minted a session before the receipt was lost')
  const lostNode = JSON.parse(lost.text).pendingCheck[0].nodeId
  const claimFile = claimPathOf(rig.root, 'line', lostNode)
  assert.equal(existsSync(claimFile), true, 'the in-flight claim must survive')
  const claimBefore = readFileSync(claimFile, 'utf8')
  const haltedAgain = await callTool(handler, { word: 'advance', args: ['line'], cwd: rig.root })
  assert.match(haltedAgain.text, /pending-check/)
  assert.equal(rig.dshDoor.state.mintedCount, 1, 'no re-send after a pending check')

  handler = rig.connect() // restart stand-in: a fresh handler over the same records
  const afterRestart = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
  const receipt = JSON.parse(afterRestart.text)
  assert.equal(receipt.action, 'pending_check')
  assert.deepEqual(receipt.dispatched, [])
  assert.equal(readFileSync(claimFile, 'utf8'), claimBefore, 'the claim is never rewritten or cleared by a restart')
  const previewRestart = await callTool(handler, { word: 'advance', args: ['line', '--preview'], cwd: rig.root })
  assert.match(previewRestart.text, /status: pending-check/)
})

// ---- 5. The relay completes a granted chain after the planning chat leaves, then latches ----
test('the desktop-lifecycle relay advances a granted chain unattended and latches on cycle completion', async (t) => {
  const rig = await advanceRig(t, 'relay', [
    { key: 'a', title: 'A', host: 'dsh', model: DSH_MODEL },
    { key: 'b', title: 'B', host: 'dsh', model: DSH_MODEL, deps: ['a'] },
    { key: 'c', title: 'C', host: 'dsh', model: DSH_MODEL, deps: ['b'] },
  ])
  await issueCycleGrant({
    engine, workspaceRoot: rig.root, cycle: 'line', dispatcherId: RELAY_DISPATCHER, launchId: LAUNCH_ID,
    nodes: rig.grantNodes, maxConcurrent: 2,
    vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home, language: 'zh',
  })

  const dispatches = []
  let fire = () => {}
  const relay = new DesktopLifecycleRelay({
    workspaceRoot: rig.root,
    cycle: 'line',
    dispatcherId: RELAY_DISPATCHER, launchId: LAUNCH_ID,
    preview: (input) => previewCycleAdvance({ ...input, engine, vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home, language: 'zh' }),
    advance: (input) => advanceCycle({
      ...input, engine,
      executor: { async dispatch(request) { dispatches.push(request.node); return { host: request.host, sessionId: `sess-${request.node.slice(0, 8)}` } } },
      vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home, language: 'zh',
    }),
    createWatcher: (workspaceRoot, onChange) => { void workspaceRoot; fire = onChange; return { close() {}, get active() { return true } } },
  })
  relay.start()

  // The planning chat has left: only the relay's notifications (and the stand-in settlements)
  // drive the line forward now.
  await until(() => dispatches.length === 1, { what: 'the first relay wave' })
  await settleNode(rig.root, rig.home, 'line', rig.ids.a)
  fire()
  await until(() => dispatches.length === 2, { what: 'the second relay wave' })
  await settleNode(rig.root, rig.home, 'line', rig.ids.b)
  fire()
  await until(() => dispatches.length === 3, { what: 'the third relay wave' })
  await settleNode(rig.root, rig.home, 'line', rig.ids.c)
  fire()
  await until(() => relay.status.stoppedReason?.code === 'cycle-complete', { what: 'the relay to latch on completion' })
  assert.deepEqual(dispatches, [rig.ids.a, rig.ids.b, rig.ids.c])
  assert.equal(rig.dshDoor.state.opens.length, 0, 'the relay here uses the stand-in executor, never a real door')
  assert.equal(relay.status.dispatches, 3)
})

// ---- 6. A codex-routed wave stays create-only and the line waits for the human gate ----
test('a codex-routed wave only creates the desktop chat and the line latches awaiting-visible', async (t) => {
  const rig = await advanceRig(t, 'codex', [
    { key: 'desk', title: 'Desktop node', host: 'codex', model: DESK_MODEL, effort: DESK_EFFORT },
  ])
  const handler = rig.connect()
  await issueCycleGrant({
    engine, workspaceRoot: rig.root, cycle: 'line', dispatcherId: PLANNING_ENTRY_DISPATCHER_ID,
    nodes: rig.grantNodes, maxConcurrent: 2,
    vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home, language: 'zh',
  })

  const wave = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
  assert.equal(wave.isError, false, wave.text)
  const receipt = JSON.parse(wave.text)
  assert.deepEqual(receipt.dispatched.map((item) => item.nodeId), [rig.ids.desk])
  assert.equal(rig.app.server.threads.size, 1, 'exactly one desktop chat is created')
  assert.equal(rig.countDesktop('turn/start'), 0, 'no model request may leave before the visible confirmation')
  const claim = JSON.parse(readFileSync(claimPathOf(rig.root, 'line', rig.ids.desk), 'utf8'))
  assert.equal(claim.status, 'awaiting-visible')

  // The preview names the human gate; a second wave adds nothing and sends nothing.
  const preview = await callTool(handler, { word: 'advance', args: ['line', '--preview'], cwd: rig.root })
  assert.match(preview.text, /awaiting-visible: .*desk|awaiting-visible:/)
  assert.match(preview.text, /create-only|requiresVisibleConfirmation|awaiting/)
  const second = await callTool(handler, { word: 'advance', args: ['line', '--json'], cwd: rig.root })
  const receipt2 = JSON.parse(second.text)
  assert.equal(receipt2.action, 'awaiting_visible')
  assert.deepEqual(receipt2.dispatched, [])
  assert.equal(rig.countDesktop('turn/start'), 0, 'the visible confirmation stays with the user')
})
