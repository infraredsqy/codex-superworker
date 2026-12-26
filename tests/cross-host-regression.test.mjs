/**
 * Fast-tier cross-host regression suite (isolated temp ledgers, loopback door doubles, in-memory
 * fake app-server, packed artifact stdio MCP, and isolated Windows after-exit + diagnostics):
 *
 * 1. One cycle routes three held nodes to three different hosts (dsh, antigravity, codex desktop)
 *    with strict host/model pinning, zero cross-host leakage, desktop visibility gate, and the
 *    boundary between an acceptance receipt and genuine handoff+settle completion.
 * 2. Concurrent dispatch calls across separate MCP handler instances open strictly one
 *    session/thread/turn per node across all three hosts.
 * 3. Model and host cannot be silently substituted or cross-wired across hosts (including after
 *    changing a node's host), and Codex desktop pins allowProviderModelFallback: false.
 * 4. Disconnecting mid-delivery leaves outcomes unknown and never resends across restarts on
 *    all three hosts.
 * 5. P6 boundaries stay closed at the MCP entry (unauthorized dispatch, unheld authorization,
 *    grant-less whole-line advance, cross-host delivery-token close-out, receipt-only
 *    non-advancement); the open `advance` help page is presentation only.
 * 6. Packed artifact stdio MCP entry routes DSH and Antigravity nodes cleanly against temp
 *    ledgers and local doubles, honoring refusals and receipt != completion.
 * 7. Combined ①+② regression: upgrade v1 -> v2 with reopen skipped (reopenShared=false,
 *    shared-entry already active before reopen, registration pending) stays cleanly separable,
 *    and ①'s active inProgress turn stays shared-service-available (never identity-mismatch),
 *    while a real identity conflict still blocks both summarize and reopen-only's real
 *    diagnose.mjs CLI check.
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'
import { createHostsProbe } from '../mcp/hosts-probe.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { deliveryRecordPathOf, readDeliveryRecord } from '../mcp/desktop/executor.mjs'
import { createFakeAppServer, fakeModel as fakeDesktopModel, fakeProject, fakeSkill } from './desktop/helpers/fake-app-server.mjs'
import { createDshDoorDouble, doorRecord, writeDoorFile } from './dsh/helpers/door-double.mjs'
import { McpClient } from './helpers/mcp-client.mjs'
import { loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'
import {
  APP_DIR, installProduct, previewInstall, readInstallManifest, verifyArtifact,
} from '../install/install.mjs'
import { buildAfterExitPlan, runAfterExitWorker } from '../install/after-exit.mjs'
import {
  buildReport, checkResult, classifyTurnScan, classifyVisibility, summarize,
} from '../diagnostics/diagnose-lib.mjs'
import { initialLaunchRecord, probeExeVersion, serializeRecord } from '../launcher/platforms/common.mjs'
import { POINTER_NAME, RECORD_NAME } from '../launcher/desktop-launcher.mjs'
import { cleanupKept, makeFakeCodex, makeIso, packArtifact } from './install/helpers/install-fixtures.mjs'

const DSH_MODEL = 'deepseek/deepseek-chat'
const DSH_EFFORT = 'medium'
const AG_MODEL = 'gemini-helium-high'
const AG_TOKEN = 'ag-cross-host-fixture-token'
const DESK_MODEL = 'gpt-6-luna'
const DESK_EFFORT = 'low'
const SKILL_NAME = 'codex-superworker:sw-conduct'
const SKILL_PLUGIN = 'codex-superworker@superworker-local'
const SHORT_DSH_TIMEOUTS = { healthTimeoutMs: 800, modelsTimeoutMs: 800, openTimeoutMs: 900 }

let base
let engine
let packedV1
let packedV2
let v1Digest
let v2Digest

before(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-cross-host-')))
  engine = await loadEngine(VENDOR_ROOT)
  const packed = packArtifact()
  packedV1 = packed.artifact
  v1Digest = verifyArtifact(packedV1).digest
  packedV2 = mkdtempSync(join(tmpdir(), 'sw-cross-art2-'))
  cpSync(packedV1, packedV2, { recursive: true })
  const pluginPath = join(packedV2, 'plugin.json')
  const plugin = JSON.parse(readFileSync(pluginPath, 'utf8'))
  plugin.version = '9.8.9-cross-host'
  writeFileSync(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`, 'utf8')
  v2Digest = verifyArtifact(packedV2).digest
  assert.notEqual(v1Digest, v2Digest)
})

after(() => {
  cleanupKept()
  for (const dir of [base, packedV1, packedV2]) {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  }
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
    homeDir,
    drivingHost: 'codex',
    language: 'zh',
    readInput: () => Promise.reject(new Error('no input stream in cross-host fixture')),
  })
  assert.equal(result.code, 0, `engine failed (${result.code}): ${argv.join(' ')}\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

async function createAntigravityDouble(t, { mode = 'ok' } = {}) {
  const posts = []
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${AG_TOKEN}`)
    const reply = (body) => res.end(JSON.stringify({ ok: true, protocolVersion: '1', ...body }))
    if (req.url === '/health') return reply({ pid: process.pid, host: 'antigravity', capabilities: ['models'] })
    if (req.url === '/models') return reply({ host: 'antigravity', complete: true, models: [{ id: AG_MODEL }] })
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    posts.push({ path: req.url, body })
    if (req.url === '/projects/register') return reply({ project: { path: body.path } })
    assert.equal(req.url, '/sessions/create')
    if (mode === 'lost') return res.destroy()
    return reply({ session: { project: body.project, id: `ag-session-${posts.filter((p) => p.path === '/sessions/create').length}` } })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return {
    port: server.address().port,
    posts,
    creates: () => posts.filter((p) => p.path === '/sessions/create'),
  }
}

async function callMcp(handler, args) {
  const response = await handler({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'superworker', arguments: args },
  })
  const result = response?.result ?? {}
  const text = (result.content ?? []).map((item) => item.text ?? '').join('')
  assert.equal(text.includes(AG_TOKEN), false, 'Antigravity door token must never appear in tool output')
  return { isError: result.isError === true, text }
}

function stateOf(root) {
  return JSON.parse(readFileSync(join(root, '.superworker', 'state.json'), 'utf8'))
}

function nodeStatus(root, nodeId) {
  return JSON.parse(readFileSync(join(root, '.superworker', 'ideas.json'), 'utf8')).nodes[nodeId].status
}

async function crossHostRig(t, label, { dshBehavior, agMode = 'ok', dropDesktopMethods = [] } = {}) {
  const dir = join(base, label)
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
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

  // Create workspace with a single cycle holding 3 parallel nodes (plus 1 unheld downstream node).
  await runEngine(['init', '--no-own-repo', '--preset', 'code'], root, home)
  const nDsh = parseNodeId(await runEngine(['dag', 'add', 'DSH node'], root, home), 'nDsh')
  const nAg = parseNodeId(await runEngine(['dag', 'add', 'AG node'], root, home), 'nAg')
  const nDesk = parseNodeId(await runEngine(['dag', 'add', 'Desktop node'], root, home), 'nDesk')
  const nNext = parseNodeId(await runEngine(['dag', 'add', 'Downstream node'], root, home), 'nNext')
  await runEngine(['dag', 'depend', nNext, '--on', nDsh], root, home)
  await runEngine(['cycle', 'start', 'cross', '--title', 'Cross-host line', '--nodes', `${nDsh},${nAg},${nDesk}`], root, home)
  await runEngine(['cycle', 'add', 'cross', nNext], root, home)
  await runEngine(['config', 'set', 'parallel', '3', '--cycle', 'cross'], root, home)
  await runEngine(['hold', nDsh, '--cycle', 'cross'], root, home)
  await runEngine(['hold', nAg, '--cycle', 'cross'], root, home)
  await runEngine(['hold', nDesk, '--cycle', 'cross'], root, home)

  // DSH isolated door double
  const dshDoor = createDshDoorDouble({ profile: label })
  const dshPort = await dshDoor.listen()
  if (dshBehavior) dshDoor.setBehavior(dshBehavior)
  await writeDoorFile(dshDoors, doorRecord({ spelling: 'legacy', pid: process.pid, port: dshPort, token: dshDoor.token, profile: label }))
  t.after(async () => { await dshDoor.close() })

  // Antigravity isolated door double
  const agDoor = await createAntigravityDouble(t, { mode: agMode })
  writeFileSync(join(agDoors, 'ag.json'), JSON.stringify({
    kind: 'superworker-door', protocolVersion: '1', host: 'antigravity',
    address: '127.0.0.1', pid: process.pid, port: agDoor.port, token: AG_TOKEN,
  }))

  // Codex desktop in-memory fake shared app-server
  const skillPath = join(dir, 'SKILL.md')
  writeFileSync(skillPath, '---\nname: sw-conduct\n---\n\ncross-host conductor fixture\n', 'utf8')
  const app = createFakeAppServer({
    codexHome,
    projects: [fakeProject({ id: 'proj-cross', name: 'Cross', roots: [root] })],
    models: [fakeDesktopModel({ id: DESK_MODEL, efforts: ['low', 'medium'] })],
    skillsByCwd: { [root]: [fakeSkill({ name: SKILL_NAME, path: skillPath, pluginId: SKILL_PLUGIN })] },
  })
  for (const method of dropDesktopMethods) app.server.dropMethods.add(method)

  const env = { HOME: home, USERPROFILE: home, SW_DSH_DOORS_DIR: dshDoors, SW_DOORS_DIR: agDoors }
  const connect = () => createMcpHandler({
    homeDir: home,
    language: 'zh',
    hostsProbe: createHostsProbe({ env, homeDir: home }),
    dshEnv: { SW_DSH_DOORS_DIR: dshDoors },
    dshTimeouts: SHORT_DSH_TIMEOUTS,
    desktop: {
      connect: async () => connectDesktopSession({
        transport: app.createTransport({ kind: 'proxy', shared: true }),
        clientName: 'cross-host-regression',
        expectedCodexHome: codexHome,
      }),
    },
  })

  const setRoute = async (handler, node, host, model, effort) => {
    const h = await callMcp(handler, { word: 'config', args: ['set', 'host', host, '--node', node], cwd: root })
    assert.equal(h.isError, false, h.text)
    const args = ['set', 'model', model, '--host', host]
    if (effort) args.push('--effort', effort)
    args.push('--node', node)
    const m = await callMcp(handler, { word: 'config', args, cwd: root })
    assert.equal(m.isError, false, m.text)
  }

  return {
    dir, root, home, dshDoors, agDoors, codexHome,
    nDsh, nAg, nDesk, nNext,
    dshDoor, agDoor, app, connect, setRoute,
    countDesktop: (method) => app.server.received.filter((msg) => msg.method === method).length,
  }
}

test('one cycle routes three nodes to three hosts with visibility gate and receipt-vs-completion separation', async (t) => {
  const rig = await crossHostRig(t, 'three-hosts')
  const handler = rig.connect()
  await rig.setRoute(handler, rig.nDsh, 'dsh', DSH_MODEL, DSH_EFFORT)
  await rig.setRoute(handler, rig.nAg, 'antigravity', AG_MODEL)
  await rig.setRoute(handler, rig.nDesk, 'codex', DESK_MODEL, DESK_EFFORT)

  // Dispatch DSH node -> only DSH door opens.
  const dshRes = await callMcp(handler, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nDsh } })
  assert.equal(dshRes.isError, false, dshRes.text)
  assert.equal(rig.dshDoor.state.opens.length, 1)
  assert.equal(rig.agDoor.creates().length, 0)
  assert.equal(rig.app.server.threads.size, 0)
  assert.equal(rig.dshDoor.state.opens[0].model, DSH_MODEL)
  assert.equal(rig.dshDoor.state.opens[0].effort, DSH_EFFORT)

  // Dispatch Antigravity node -> only AG door creates.
  const agRes = await callMcp(handler, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nAg } })
  assert.equal(agRes.isError, false, agRes.text)
  assert.equal(rig.dshDoor.state.opens.length, 1)
  assert.equal(rig.agDoor.creates().length, 1)
  assert.equal(rig.app.server.threads.size, 0)
  assert.equal(rig.agDoor.creates()[0].body.model, AG_MODEL)

  // Dispatch Codex desktop node (step 1: create only, no model request).
  const deskCreate = await callMcp(handler, { word: 'dispatch', args: ['cross', '--json'], cwd: rig.root, authorize: { node: rig.nDesk } })
  assert.equal(deskCreate.isError, false, deskCreate.text)
  assert.match(deskCreate.text, /"action": "opened"/)
  assert.equal(rig.app.server.threads.size, 1)
  assert.equal(rig.countDesktop('turn/start'), 0, 'desktop must not send a model request before --visible')
  const threadStart = rig.app.server.received.find((msg) => msg.method === 'thread/start')
  assert.equal(threadStart.params.allowProviderModelFallback, false)
  assert.equal(threadStart.params.model, DESK_MODEL)
  assert.equal(threadStart.params.config.model_reasoning_effort, DESK_EFFORT)

  // Calling desktop dispatch again without --visible keeps turn/start at 0.
  const stillPending = await callMcp(handler, { word: 'dispatch', args: ['cross', '--json'], cwd: rig.root, authorize: { node: rig.nDesk } })
  assert.equal(stillPending.isError, false, stillPending.text)
  assert.match(stillPending.text, /"action": "pending_visible"/)
  assert.equal(rig.countDesktop('turn/start'), 0)

  // Confirm visible -> exactly one turn/start.
  const deskSend = await callMcp(handler, { word: 'dispatch', args: ['cross', '--visible', '--json'], cwd: rig.root, authorize: { node: rig.nDesk } })
  assert.equal(deskSend.isError, false, deskSend.text)
  assert.match(deskSend.text, /"action": "sent"/)
  assert.equal(rig.countDesktop('turn/start'), 1)

  // Receipt != completion: all three nodes remain todo and held, downstream untouched.
  for (const id of [rig.nDsh, rig.nAg, rig.nDesk, rig.nNext]) {
    assert.equal(nodeStatus(rig.root, id), 'todo', `node ${id} must remain todo after acceptance receipt`)
  }
  const heldAfterReceipts = stateOf(rig.root).cycles.find((c) => c.id === 'cross').holding.map((h) => h.id)
  assert.deepEqual(new Set(heldAfterReceipts), new Set([rig.nDsh, rig.nAg, rig.nDesk]))

  // Desktop delivery token only closes its own node — never DSH or AG nodes.
  const threadId = [...rig.app.server.threads.keys()][0]
  const turnInput = JSON.stringify(rig.app.threadState(threadId).turns[0].input)
  const token = /delivery token: ([0-9a-f]{48})/.exec(turnInput)[1]
  for (const other of [rig.nDsh, rig.nAg]) {
    const hijack = await callMcp(handler, { word: 'settle', args: [other, '--json'], cwd: rig.root, delivery: { token } })
    assert.equal(hijack.isError, true)
    assert.match(hijack.text, /no desktop delivery record/)
  }

  // Real close-out for desktop node leaves DSH and AG still todo.
  const handoffDesk = await callMcp(handler, {
    word: 'handoff', args: ['cross', rig.nDesk, 'completed', '-s', 'desk done', '-o', '{"deliverable":"d","acceptance":"ok","touched":"f"}'],
    cwd: rig.root, delivery: { token },
  })
  assert.equal(handoffDesk.isError, false, handoffDesk.text)
  const settleDesk = await callMcp(handler, { word: 'settle', args: [rig.nDesk, '--json'], cwd: rig.root, delivery: { token } })
  assert.equal(settleDesk.isError, false, settleDesk.text)
  assert.equal(nodeStatus(rig.root, rig.nDesk), 'completed')
  assert.equal(nodeStatus(rig.root, rig.nDsh), 'todo')
  assert.equal(nodeStatus(rig.root, rig.nAg), 'todo')

  // Genuine engine handoff+settle closes DSH and AG nodes.
  const handle = await engine.open(rig.root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: rig.home })
  for (const id of [rig.nDsh, rig.nAg]) {
    await handle.conductor.handoff({ cycle: 'cross', node: id, status: 'completed', summary: 'host delivered' })
    await handle.conductor.settle({ cycle: 'cross', node: id })
    assert.equal(nodeStatus(rig.root, id), 'completed')
  }
  assert.equal(nodeStatus(rig.root, rig.nNext), 'todo', 'completing nodes via receipts/settle never auto-dispatches downstream')
})

test('concurrent calls across separate MCP handlers open strictly one session/thread/turn per host', async (t) => {
  const rig = await crossHostRig(t, 'concurrent')
  const h1 = rig.connect()
  await rig.setRoute(h1, rig.nDsh, 'dsh', DSH_MODEL, DSH_EFFORT)
  await rig.setRoute(h1, rig.nAg, 'antigravity', AG_MODEL)
  await rig.setRoute(h1, rig.nDesk, 'codex', DESK_MODEL, DESK_EFFORT)

  const [dshA, dshB] = await Promise.all([
    callMcp(rig.connect(), { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nDsh } }),
    callMcp(rig.connect(), { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nDsh } }),
  ])
  assert.equal(dshA.isError, false, dshA.text)
  assert.equal(dshB.isError, false, dshB.text)
  assert.equal(rig.dshDoor.state.opens.length, 1, 'concurrent DSH requests must open strictly one session')

  const [agA, agB] = await Promise.all([
    callMcp(rig.connect(), { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nAg } }),
    callMcp(rig.connect(), { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nAg } }),
  ])
  assert.equal(agA.isError, false, agA.text)
  assert.equal(agB.isError, false, agB.text)
  assert.equal(rig.agDoor.creates().length, 1, 'concurrent Antigravity requests must open strictly one session')

  const deskCreate = await Promise.all([
    callMcp(rig.connect(), { word: 'dispatch', args: ['cross', '--json'], cwd: rig.root, authorize: { node: rig.nDesk } }),
    callMcp(rig.connect(), { word: 'dispatch', args: ['cross', '--json'], cwd: rig.root, authorize: { node: rig.nDesk } }),
  ])
  assert.ok(deskCreate.every((r) => !r.isError), JSON.stringify(deskCreate))
  assert.equal(rig.app.server.threads.size, 1, 'concurrent desktop create requests must create strictly one thread')
  assert.equal(rig.countDesktop('turn/start'), 0)

  const deskSend = await Promise.all([
    callMcp(rig.connect(), { word: 'dispatch', args: ['cross', '--visible', '--json'], cwd: rig.root, authorize: { node: rig.nDesk } }),
    callMcp(rig.connect(), { word: 'dispatch', args: ['cross', '--visible', '--json'], cwd: rig.root, authorize: { node: rig.nDesk } }),
  ])
  assert.equal(deskSend.filter((r) => !r.isError).length >= 1, true, JSON.stringify(deskSend))
  assert.equal(rig.countDesktop('turn/start'), 1, 'concurrent desktop visible sends must issue strictly one turn/start')
})

test('model and host cannot be silently substituted or cross-wired across hosts', async (t) => {
  const rig = await crossHostRig(t, 'no-substitute')
  const handler = rig.connect()

  // Cross-host models: Codex model on DSH, DSH model on AG, AG effort on AG, DSH model on Codex.
  await rig.setRoute(handler, rig.nDsh, 'dsh', DESK_MODEL, DESK_EFFORT)
  const badDsh = await callMcp(handler, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nDsh } })
  assert.equal(badDsh.isError, true)
  assert.equal(rig.dshDoor.state.opens.length, 0)

  await rig.setRoute(handler, rig.nAg, 'antigravity', DSH_MODEL)
  const badAgModel = await callMcp(handler, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nAg } })
  assert.equal(badAgModel.isError, true)
  assert.match(badAgModel.text, /model-unconfirmed|antigravity-dispatch-refused/)
  assert.equal(rig.agDoor.creates().length, 0)

  await rig.setRoute(handler, rig.nAg, 'antigravity', AG_MODEL, 'high')
  const badAgEffort = await callMcp(handler, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nAg } })
  assert.equal(badAgEffort.isError, true)
  assert.match(badAgEffort.text, /effort-unsupported/)
  assert.equal(rig.agDoor.creates().length, 0)

  await rig.setRoute(handler, rig.nDesk, 'codex', DSH_MODEL, DESK_EFFORT)
  const badDeskModel = await callMcp(handler, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nDesk } })
  assert.equal(badDeskModel.isError, true)
  assert.match(badDeskModel.text, /model-not-listed/)
  assert.equal(rig.app.server.threads.size, 0)

  // Switching host from codex to dsh must NOT silently reuse codex's model selection.
  await rig.setRoute(handler, rig.nDesk, 'codex', DESK_MODEL, DESK_EFFORT)
  const switchHost = await callMcp(handler, { word: 'config', args: ['set', 'host', 'dsh', '--node', rig.nDesk], cwd: rig.root })
  assert.equal(switchHost.isError, false, switchHost.text)
  const afterSwitch = await callMcp(handler, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nDesk } })
  assert.equal(afterSwitch.isError, true)
  assert.equal(rig.dshDoor.state.opens.length, 0)
  assert.equal(rig.app.server.threads.size, 0)
})

test('disconnect mid-delivery stays unknown and never resends across restarts on all three hosts', async (t) => {
  const rig = await crossHostRig(t, 'disconnect-no-resend', {
    dshBehavior: 'accept-reset',
    agMode: 'lost',
    dropDesktopMethods: ['turn/start'],
  })
  const first = rig.connect()
  await rig.setRoute(first, rig.nDsh, 'dsh', DSH_MODEL, DSH_EFFORT)
  await rig.setRoute(first, rig.nAg, 'antigravity', AG_MODEL)
  await rig.setRoute(first, rig.nDesk, 'codex', DESK_MODEL, DESK_EFFORT)

  const dshLost = await callMcp(first, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nDsh } })
  assert.equal(dshLost.isError, true)
  assert.match(dshLost.text, /dsh-dispatch-unknown/)
  const agLost = await callMcp(first, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nAg } })
  assert.equal(agLost.isError, true)
  assert.match(agLost.text, /antigravity-dispatch-unknown/)
  const deskCreated = await callMcp(first, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nDesk } })
  assert.equal(deskCreated.isError, false, deskCreated.text)
  const deskLost = await callMcp(first, { word: 'dispatch', args: ['cross', '--visible'], cwd: rig.root, authorize: { node: rig.nDesk } })
  assert.equal(deskLost.isError, true)
  assert.match(deskLost.text, /desktop-dispatch-unknown/)
  assert.equal(readDeliveryRecord(rig.root, rig.nDesk).status, 'unknown')

  // Fresh MCP handler simulating restart:
  // - Antigravity and Codex desktop hard-refuse even an explicit repeated dispatch (pending check).
  // - DSH does not auto-resend on reads/rehearsals (plan / --dry-run) and preserves last_relay_fault
  //   on the ledger; unlike AG/Codex, DSH treats an explicit new authorize call as a caller retry
  //   (see tests/dsh-entry.test.mjs:425-434) — documented in report as a cross-host asymmetry.
  const restarted = rig.connect()
  const dshPlan = await callMcp(restarted, { word: 'plan', args: ['--cycle', 'cross', '--json'], cwd: rig.root })
  assert.equal(dshPlan.isError, false, dshPlan.text)
  assert.match(dshPlan.text, /last_relay_fault/)
  assert.equal((await callMcp(restarted, { word: 'dispatch', args: ['cross', '--dry-run'], cwd: rig.root })).isError, false)
  assert.equal(rig.dshDoor.state.opens.length, 1, 'DSH must not auto-resend after disconnect on restart reads/rehearsals')
  assert.match((await callMcp(restarted, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nAg } })).text, /pending check/)
  assert.match((await callMcp(restarted, { word: 'dispatch', args: ['cross', '--visible'], cwd: rig.root, authorize: { node: rig.nDesk } })).text, /pending check/)
  assert.equal(rig.agDoor.creates().length, 1, 'Antigravity must never resend after disconnect')
  assert.equal(rig.countDesktop('turn/start'), 1, 'Codex desktop must never resend after disconnect')
})

test('P6 boundaries stay closed at the MCP entry', async (t) => {
  const rig = await crossHostRig(t, 'p6-closed')
  const handler = rig.connect()
  await rig.setRoute(handler, rig.nDsh, 'dsh', DSH_MODEL, DSH_EFFORT)

  assert.equal((await callMcp(handler, { word: 'dispatch', args: ['cross'], cwd: rig.root })).isError, true)
  assert.equal((await callMcp(handler, { word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nNext } })).isError, true)
  // The whole-line faces are open but bounded: without a grant a bare advance refuses, while the
  // read-only preview and the word's help answer honestly (no grant, nothing dispatched anywhere).
  assert.equal((await callMcp(handler, { word: 'advance', args: ['--cycle', 'cross'], cwd: rig.root })).isError, true)
  const advanceHelp = await callMcp(handler, { word: 'advance', help: true })
  assert.equal(advanceHelp.isError, false, advanceHelp.text)
  assert.match(advanceHelp.text, /usage: advance <cycle>/)
  const advancePreview = await callMcp(handler, { word: 'advance', args: ['--cycle', 'cross', '--preview'], cwd: rig.root })
  assert.equal(advancePreview.isError, false, advancePreview.text)
  assert.match(advancePreview.text, /grant-missing/)
  assert.equal(rig.dshDoor.state.opens.length, 0)
  assert.equal(rig.agDoor.creates().length, 0)
  assert.equal(rig.app.server.threads.size, 0)
})

test('packed artifact stdio MCP entry routes DSH and Antigravity against temp ledger and doubles', async (t) => {
  const rig = await crossHostRig(t, 'packed-stdio')
  const serverPath = join(packedV1, 'mcp', 'superworker-mcp.mjs')
  const env = {
    ...process.env,
    HOME: rig.home,
    USERPROFILE: rig.home,
    SW_DSH_DOORS_DIR: rig.dshDoors,
    SW_DOORS_DIR: rig.agDoors,
  }
  for (const key of ['SW_DSH_DOOR_FILE', 'SW_SIDECAR_DISCOVERY_FILE', 'SW_SIDECAR_DATA_DIR', 'PLUGIN_DATA', 'SW_MCP_VENDOR_ROOT']) delete env[key]
  const client = new McpClient({ serverPath, env })
  t.after(async () => { await client.close() })
  await client.initialize()
  const tools = await client.listTools()
  assert.deepEqual(tools.map((tool) => tool.name), ['superworker'])

  assert.equal((await client.callTool({ word: 'advance', args: ['--cycle', 'cross'], cwd: rig.root })).isError, true)
  assert.equal((await client.callTool({ word: 'dispatch', args: ['cross'], cwd: rig.root })).isError, true)

  for (const [node, host, model, effort] of [
    [rig.nDsh, 'dsh', DSH_MODEL, DSH_EFFORT],
    [rig.nAg, 'antigravity', AG_MODEL, null],
  ]) {
    assert.equal((await client.callTool({ word: 'config', args: ['set', 'host', host, '--node', node], cwd: rig.root })).isError, false)
    const args = ['set', 'model', model, '--host', host, ...(effort ? ['--effort', effort] : []), '--node', node]
    assert.equal((await client.callTool({ word: 'config', args, cwd: rig.root })).isError, false)
  }

  const dshRes = await client.callTool({ word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nDsh } })
  assert.equal(dshRes.isError, false, dshRes.text)
  const agRes = await client.callTool({ word: 'dispatch', args: ['cross'], cwd: rig.root, authorize: { node: rig.nAg } })
  assert.equal(agRes.isError, false, agRes.text)
  assert.equal(rig.dshDoor.state.opens.length, 1)
  assert.equal(rig.agDoor.creates().length, 1)
  assert.equal(nodeStatus(rig.root, rig.nDsh), 'todo')
  assert.equal(nodeStatus(rig.root, rig.nAg), 'todo')
  assert.equal(existsSync(deliveryRecordPathOf(rig.root, rig.nDsh)), false)
})

function makeFakeWinShell() {
  const links = new Map()
  const quoted = (command) => [...command.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"))
  const runner = (command) => {
    if (command.includes('$sc.Save()')) {
      const [entryPath, target, args, wd] = quoted(command)
      const link = { path: entryPath, target, arguments: args, workingDirectory: wd }
      links.set(entryPath.toLowerCase(), link)
      mkdirSync(join(entryPath, '..'), { recursive: true })
      writeFileSync(entryPath, JSON.stringify(link), 'utf8')
      return { status: 0, stdout: JSON.stringify(link), stderr: '' }
    }
    if (command.includes('Get-ChildItem')) {
      const dirs = quoted(command).map((dir) => `${dir.toLowerCase()}\\`)
      const found = [...links.values()].filter((link) => dirs.some((dir) => link.path.toLowerCase().startsWith(dir)))
      return { status: 0, stdout: JSON.stringify(found), stderr: '' }
    }
    if (command.includes('Test-Path -LiteralPath $p')) {
      const found = quoted(command).map((p) => links.get(p.toLowerCase())).filter(Boolean)
      return { status: 0, stdout: JSON.stringify(found), stderr: '' }
    }
    return { status: 1, stdout: '', stderr: 'fake win32 shell: unhandled command shape' }
  }
  return { runner, links }
}

async function fakePreviewInstall(opts) {
  const preview = await previewInstall(opts)
  if (String(opts.codexExe ?? '').endsWith('fake-codex')) {
    preview.wouldRefuse = preview.wouldRefuse.filter((r) => r !== 'could not verify the configured Codex CLI version; check --codex-exe')
    preview.codex.version = 'codex-cli 9.9.9-fake'
  }
  return preview
}

function writeSyntheticStateRoot(stateRoot, { launcherPid = process.pid, state = 'open', version = probeExeVersion(process.execPath), exe = process.execPath } = {}) {
  const launchId = 'c0000000000000000000000000000001'
  const dir = join(stateRoot, 'l-combo')
  mkdirSync(join(dir, 'home'), { recursive: true })
  const record = initialLaunchRecord({
    launchId, launcherPid, platform: process.platform, codexHome: join(dir, 'home'), sockPath: join(dir, 'rpc.sock'),
    service: { exe, version },
  })
  record.service.pid = null
  record.desktop.pid = launcherPid
  record.state = state
  writeFileSync(join(dir, RECORD_NAME), serializeRecord(record), 'utf8')
  writeFileSync(join(stateRoot, POINTER_NAME), JSON.stringify({ launchId, dir, pid: launcherPid }), 'utf8')
}

test('combined ①+② regression: active inProgress turn stays healthy alongside upgrade with reopen skipped', async () => {
  const setup = async (label) => {
    const iso = makeIso(label)
    const fake = makeFakeCodex()
    const shell = makeFakeWinShell()
    const desktopExe = join(iso.base, 'fake-desktop.exe')
    writeFileSync(desktopExe, 'fake-desktop-exe', 'utf8')
    const env = { ...process.env, HOME: iso.home, USERPROFILE: iso.home, APPDATA: iso.appData, LOCALAPPDATA: join(iso.home, 'local'), CODEX_HOME: iso.codexHome }
    await installProduct({
      from: packedV1, root: iso.root, entryChain: [desktopExe], entryExe: desktopExe,
      codexHome: iso.codexHome, codexExe: 'fake-codex', env, platform: 'win32',
      shell: shell.runner, runCodex: fake.runner,
    })
    const stateDir = join(iso.base, 'ae-state')
    const plan = await buildAfterExitPlan({
      from: packedV2, root: iso.root, entryChain: [desktopExe], entryExe: desktopExe,
      codexExe: 'fake-codex', codexHome: iso.codexHome,
      desktopPid: 4242, desktopStart: '134427312063573161', desktopExe,
      stateDir, waitTimeoutMs: 5000, cleanupTimeoutMs: 100, connectTimeoutMs: 300, pollIntervalMs: 15,
      env, platform: 'win32', shell: shell.runner, previewFn: fakePreviewInstall, reopenShared: true,
    })
    return { iso, fake, shell, desktopExe, env, plan }
  }

  // Case A: upgrade completes, then shared-entry appears before step 7 -> reopen skipped (already-running).
  // ①'s single inProgress reading on that healthy shared service keeps overall shared-service-available.
  {
    const ctx = await setup('cmb-skip')
    let activeChecks = 0
    let openCount = 0
    const res = await runAfterExitWorker(ctx.plan, {
      seams: {
        platform: 'win32', env: ctx.env, shell: ctx.shell.runner, runCodex: ctx.fake.runner,
        previewInstall: (opts) => fakePreviewInstall({ ...opts, shell: ctx.shell.runner }),
        inspectDesktop: () => ({ ok: true, alive: true, info: { pid: 4242, startTimeTicks: '134427312063573161', executablePath: ctx.desktopExe } }),
        waitForExit: async () => ({ ok: true, exited: true }),
        inspectActive: () => {
          activeChecks += 1
          return activeChecks >= 3
            ? { kind: 'shared-entry', active: true, originalStillAlive: false }
            : { kind: 'none', active: false, originalStillAlive: false }
        },
        verifyRegistration: () => ({ ok: true, version: '9.8.9-cross-host' }),
        openSharedEntry: () => { openCount += 1 },
        sleep: async () => {},
      },
    })
    assert.equal(res.state, 'already-running')
    assert.equal(res.outcomes.install, 'upgraded')
    assert.equal(res.outcomes.registration, 'registered')
    assert.equal(res.outcomes.reopen, 'already-running')
    assert.equal(res.outcomes.connection, 'skipped')
    assert.equal(openCount, 0, 'must not open a second window when shared-entry is already active')
    assert.equal(readInstallManifest(ctx.iso.root).artifactDigest, v2Digest)

    // Run the REAL upgraded diagnostics CLI offline on a healthy state root.
    const stateRoot = join(ctx.iso.root, 'state')
    writeSyntheticStateRoot(stateRoot)
    const diagJson = join(ctx.iso.base, 'diag-combo.json')
    const diag = spawnSync(process.execPath, [
      join(ctx.iso.root, APP_DIR, 'diagnostics', 'diagnose.mjs'),
      '--state-root', stateRoot, '--skip-connect', '--expect', 'shared', '--json', diagJson,
    ], { env: ctx.env, encoding: 'utf8', windowsHide: true, timeout: 30000 })
    assert.equal(diag.status, 0, diag.stderr)
    const report = JSON.parse(readFileSync(diagJson, 'utf8'))
    assert.equal(report.overall.status, 'shared-service-available')
    assert.notEqual(report.overall.status, 'identity-mismatch')

    // Combine with ①'s single inProgress turn scan: healthy connection stays shared-service-available.
    const activeTurn = classifyTurnScan({
      threadCount: 1, activeCount: 1, readActive: 1, truncated: false, openCursor: false,
      threads: [{ id: 't-active', statusType: 'active', turnCount: 2, inProgressTurns: 1, statuses: ['completed', 'inProgress'] }],
    })
    assert.equal(activeTurn.status, 'unverified')
    assert.equal(activeTurn.evidence.classification.kind, 'insufficient-evidence')
    const combined = buildReport({
      stateRoot, expectation: 'shared', platform: process.platform,
      checks: {
        entry: checkResult('shared-service-available', { detail: 'open' }),
        connection: checkResult('shared-service-available', { detail: 'bound' }),
        turns: activeTurn,
        visibility: classifyVisibility(),
      },
      startedAt: new Date().toISOString(),
    })
    assert.equal(combined.overall.status, 'shared-service-available')
    assert.deepEqual(combined.coverage.unverified, ['turns', 'visibility'])

    // A genuine identity-mismatch still blocks even alongside the same active turn reading.
    const realConflict = summarize({
      entry: checkResult('shared-service-available', { detail: 'open' }),
      connection: checkResult('identity-mismatch', { detail: 'codexHome mismatch' }),
      turns: activeTurn,
    })
    assert.equal(realConflict.overall.status, 'identity-mismatch')
  }

  // Case B: upgrade succeeds with registration pending -> reopen skipped cleanly, never launches.
  {
    const ctx = await setup('cmb-reg')
    let openCount = 0
    const res = await runAfterExitWorker(ctx.plan, {
      seams: {
        platform: 'win32', env: ctx.env, shell: ctx.shell.runner,
        runCodex: ({ args }) => {
          if (args[0] === '--version') return { status: 0, stdout: 'codex-cli 9.9.9-fake', stderr: '' }
          if (args[0] === 'plugin' && args[1] === 'add') return { status: 1, stdout: '', stderr: 'simulated add failure' }
          return ctx.fake.runner({ exe: 'fake-codex', args, env: ctx.env })
        },
        previewInstall: (opts) => fakePreviewInstall({ ...opts, shell: ctx.shell.runner }),
        inspectDesktop: () => ({ ok: true, alive: true, info: { pid: 4242, startTimeTicks: '134427312063573161', executablePath: ctx.desktopExe } }),
        waitForExit: async () => ({ ok: true, exited: true }),
        inspectActive: () => ({ kind: 'none', active: false, originalStillAlive: false }),
        openSharedEntry: () => { openCount += 1 },
        sleep: async () => {},
      },
    })
    assert.equal(res.state, 'stopped')
    assert.equal(res.outcomes.install, 'upgraded')
    assert.equal(res.outcomes.registration, 'pending')
    assert.equal(res.outcomes.reopen, 'skipped')
    assert.equal(res.outcomes.connection, 'skipped')
    assert.equal(openCount, 0)
    assert.match(res.recovery, /install/)
  }

  // Case C: reopen-only wired to the REAL upgraded diagnose.mjs against a stale launch -> check-desktop, opened only once.
  {
    const iso = makeIso('cmb-reopen-diag')
    const fake = makeFakeCodex()
    const shell = makeFakeWinShell()
    const desktopExe = join(iso.base, 'fake-desktop.exe')
    writeFileSync(desktopExe, 'fake-desktop-exe', 'utf8')
    const env = { ...process.env, HOME: iso.home, USERPROFILE: iso.home, APPDATA: iso.appData, LOCALAPPDATA: join(iso.home, 'local'), CODEX_HOME: iso.codexHome }
    await installProduct({
      from: packedV2, root: iso.root, entryChain: [desktopExe], entryExe: desktopExe,
      codexHome: iso.codexHome, codexExe: 'fake-codex', env, platform: 'win32',
      shell: shell.runner, runCodex: fake.runner,
    })
    const stateRoot = join(iso.root, 'state')
    mkdirSync(stateRoot, { recursive: true })
    writeFileSync(join(stateRoot, POINTER_NAME), JSON.stringify({ launchId: 'stale000000000000000000000000001', dir: join(stateRoot, 'l-gone'), pid: 999999 }), 'utf8')
    const plan = await buildAfterExitPlan({
      from: packedV2, root: iso.root, entryChain: [desktopExe], entryExe: desktopExe,
      codexExe: 'fake-codex', codexHome: iso.codexHome,
      desktopPid: 4242, desktopStart: '134427312063573161', desktopExe,
      stateDir: join(iso.base, 'ae-reopen'), waitTimeoutMs: 5000, cleanupTimeoutMs: 100, connectTimeoutMs: 200, pollIntervalMs: 15,
      env, platform: 'win32', shell: shell.runner, previewFn: fakePreviewInstall, reopenOnly: true, reopenShared: true,
    })
    let openCount = 0
    const res = await runAfterExitWorker(plan, {
      seams: {
        platform: 'win32', env, shell: shell.runner, runCodex: fake.runner,
        previewInstall: (opts) => fakePreviewInstall({ ...opts, shell: shell.runner }),
        inspectDesktop: () => ({ ok: true, alive: true, info: { pid: 4242, startTimeTicks: '134427312063573161', executablePath: desktopExe } }),
        waitForExit: async () => ({ ok: true, exited: true }),
        inspectActive: () => ({ kind: 'none', active: false, originalStillAlive: false }),
        openSharedEntry: () => { openCount += 1 },
        waitForLaunchRecord: async () => ({ ok: true, state: 'open' }),
        sleep: async () => {},
      },
    })
    assert.equal(res.state, 'check-desktop')
    assert.equal(res.outcomes.reopen, 'opened-once')
    assert.equal(res.outcomes.connection, 'check-desktop')
    assert.equal(openCount, 1)
    const diagReport = JSON.parse(readFileSync(plan.paths.diagOut, 'utf8'))
    assert.equal(diagReport.overall.status, 'stale-launch')
  }
})
