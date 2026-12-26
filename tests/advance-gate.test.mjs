import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'
import { createHostsProbe } from '../mcp/hosts-probe.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeModel as fakeDesktopModel, fakeProject, fakeSkill } from './desktop/helpers/fake-app-server.mjs'
import { createDshDoorDouble, doorRecord, writeDoorFile } from './dsh/helpers/door-double.mjs'
import { snapshotTree, loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

const DSH_MODEL = 'deepseek/deepseek-chat'
const AG_MODEL = 'gemini-helium-high'
const AG_TOKEN = 'ag-advance-gate-fixture-token'
const DESK_MODEL = 'gpt-6-luna'
const DESK_EFFORT = 'low'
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

/**
 * One isolated rig: a temp workspace whose chain (or single node) is colored into a cycle with
 * explicit host/model selections, a loopback DSH door double, an Antigravity loopback double and
 * the in-memory fake desktop app-server. `connect()` builds fresh MCP handlers (a fresh handler
 * is also the stand-in for "the entry process restarted").
 */
async function advanceRig(t, label, specs) {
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

  const dshDoor = createDshDoorDouble({ profile: label })
  const dshPort = await dshDoor.listen()
  await writeDoorFile(dshDoors, doorRecord({ spelling: 'legacy', pid: process.pid, port: dshPort, token: dshDoor.token, profile: label }))
  t.after(async () => { await dshDoor.close() })

  const agPosts = []
  const hooks = {}
  const agServer = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${AG_TOKEN}`)
    const reply = (body) => res.end(JSON.stringify({ ok: true, protocolVersion: '1', ...body }))
    if (req.url === '/health') return reply({ pid: process.pid, host: 'antigravity', capabilities: ['models'] })
    if (req.url === '/models') return reply({ host: 'antigravity', complete: true, models: [{ id: AG_MODEL }] })
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    agPosts.push({ path: req.url, body })
    if (req.url === '/projects/register') {
      await hooks.onRegistration?.()
      return reply({ project: { path: body.path } })
    }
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

  return {
    dir, root, home, ids,
    dshDoor, agPosts, hooks, agCreates: () => agPosts.filter((p) => p.path === '/sessions/create'),
    app, connect,
    countDesktop: (method) => app.server.received.filter((msg) => msg.method === method).length,
  }
}

const dsh = { key:'a', title:'A', host:'dsh', model:DSH_MODEL }
const ag = { key:'b', title:'B', host:'antigravity', model:AG_MODEL }
const desktop = { key:'c', title:'C', host:'codex', model:DESK_MODEL, effort:DESK_EFFORT }
const authorize = { cycle:'line' }
const wave = { word:'advance', args:['line'], authorize }

test('preview is read-only and only the exact authorized cycle can advance, pause or resume', async t => {
  const rig = await advanceRig(t, 'scope', [dsh])
  const cwd = rig.root
  const handler = rig.connect()
  const call = args => callTool(handler, { ...args, cwd })
  const before = snapshotTree(cwd)
  for (const request of [
    { word:'advance', args:['line'] },
    { ...wave, authorize:{ cycle:'other' } },
    { ...wave, authorize:{ node:rig.ids.a } },
    { ...wave, args:['line','--preview'] },
    { ...wave, args:['line','--stop'] },
    { word:'cycle', args:['pause','line'] },
    { word:'cycle', args:['resume','other'], authorize },
    { word:'cycle', args:['grant','line'], grant:{} },
  ]) {
    const result = await call(request)
    assert.equal(result.isError, true, result.text)
  }
  const preview = await call({word:'advance', args:['--cycle','line','--preview']})
  assert.equal(preview.isError, false, preview.text)
  assert.equal(JSON.parse(preview.text).action, 'preview')
  assert.deepEqual(snapshotTree(cwd), before)
  for (const command of ['pause','resume']) {
    const change = await call({word:'cycle', args:[command,'line'], authorize})
    assert.equal(change.isError, false, change.text)
    const step = await call(wave)
    assert.equal(step.isError, false, step.text)
    assert.equal(rig.dshDoor.state.opens.length, command === 'pause' ? 0 : 1, step.text)
  }
})

test('one Core wave opens ordinary host sessions, skips claimed nodes and respects dependencies', async t => {
  const rig = await advanceRig(t, 'mixed', [dsh, { ...ag, deps:['a'] }])
  const run = async () => {
    const step = await callTool(rig.connect(), { ...wave, cwd:rig.root })
    assert.equal(step.isError, false, step.text)
    const result = JSON.parse(step.text)
    assert.deepEqual(result.failures, [], step.text)
    return result.dispatches
  }
  const [a] = await run()
  assert.equal(a.node, rig.ids.a)
  assert.equal(a.sessionId, rig.dshDoor.state.opens[0].minted)
  assert.equal(rig.dshDoor.state.opens[0].executionMode, undefined)
  assert.ok(rig.dshDoor.state.opens[0].prompt.includes(a.node))
  assert.deepEqual(await run(), [])
  await settleNode(rig.root, rig.home, 'line', a.node)
  assert.equal(rig.agCreates().length, 0)
  const [b] = await run()
  assert.equal(b.node, rig.ids.b)
  assert.equal(b.sessionId, 'ag-session-1')
  assert.equal(rig.agCreates()[0].body.executionMode, undefined)
  assert.equal(rig.dshDoor.state.opens.length, 1)
})

test('an unconfirmed Codex chat is a pipeline delivery, never an automatic turn', async t => {
  const rig = await advanceRig(t, 'desktop', [desktop, { ...ag, deps:['c'] }])
  const step = await callTool(rig.connect(), { ...wave, cwd:rig.root })
  assert.equal(step.isError, false, step.text)
  const result = JSON.parse(step.text)
  assert.equal(result.dispatches[0]?.pendingVisible, true, step.text)
  assert.equal(result.dispatches[0]?.node, rig.ids.c)
  assert.equal(rig.countDesktop('turn/start'), 0)
  assert.equal(rig.agCreates().length, 0)
})

test('a lost receipt pauses Core and survives restarts, resume and a single-node dispatch', async t => {
  const rig = await advanceRig(t, 'uncertain', [dsh])
  const run = args => callTool(rig.connect(), { ...args, cwd:rig.root })
  rig.dshDoor.setBehavior('accept-reset')
  const step = await run(wave)
  assert.equal(step.isError, false, step.text)
  assert.deepEqual(JSON.parse(step.text).pendingCheck, [rig.ids.a], step.text)
  rig.dshDoor.setBehavior('open')
  const handle = engine.open(rig.root, { pluginsDir:join(VENDOR_ROOT, 'plugins'), homeDir:rig.home, drivingHost:'dsh' })
  assert.match(JSON.stringify(await handle.conductor.next({cycle:'line'})), /paus/i)
  await run({word:'cycle', args:['resume','line'], authorize})
  const retry = await run(wave)
  assert.deepEqual(JSON.parse(retry.text).pendingCheck, [rig.ids.a], retry.text)
  const single = await run({word:'dispatch', args:['line'], authorize:{node:rig.ids.a}})
  assert.equal(single.isError, true, single.text)
  assert.equal(rig.dshDoor.state.opens.length, 1)
})

test('pausing from a peer while Antigravity registers the project prevents the open', async t => {
  const rig = await advanceRig(t, 'pause-peer', [ag])
  const peer = engine.open(rig.root, { pluginsDir:join(VENDOR_ROOT, 'plugins'), homeDir:rig.home, drivingHost:'dsh' })
  rig.hooks.onRegistration = () => peer.ledger.cycles.pause('line')
  const step = await callTool(rig.connect(), { ...wave, cwd:rig.root })
  assert.equal(step.isError, false, step.text)
  const result = JSON.parse(step.text)
  assert.deepEqual(result.dispatches, [])
  assert.deepEqual(result.pendingCheck, [])
  assert.match(result.failures[0].error, /refused/)
  assert.equal(rig.agCreates().length, 0)
  assert.equal((await peer.ledger.cycles.show('line')).paused, true)
})

test('a wave can start a mixed fork but cannot exceed the shared capacity', async t => {
  const rig = await advanceRig(t, 'parallel', [dsh, ag, desktop])
  const run = () => callTool(rig.connect(), { ...wave, cwd:rig.root })
  const first = await run()
  assert.equal(first.isError, false, first.text)
  const result = JSON.parse(first.text)
  assert.equal(result.dispatches.length, 2, first.text)
  assert.equal(new Set(result.dispatches.map(row => row.host)).size, 2)
  assert.equal(JSON.parse((await run()).text).dispatches.length, 0)
  assert.equal(rig.dshDoor.state.opens.length + rig.agCreates().length + rig.countDesktop('thread/start'), 2)
  assert.equal(rig.countDesktop('turn/start'), 0)
})

test('an unresolved delivery from an earlier launcher cannot be replayed by Core', async t => {
  const rig = await advanceRig(t, 'legacy', [dsh])
  const dir = join(rig.root, '.superworker', 'meta', 'cycle-advance', 'claims', 'line')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, rig.ids.a + '.json'), JSON.stringify({ status: 'in-flight' }))
  const step = await callTool(rig.connect(), { ...wave, cwd: rig.root })
  assert.equal(step.isError, false, step.text)
  assert.deepEqual(JSON.parse(step.text).pendingCheck, [rig.ids.a])
  assert.equal(rig.dshDoor.state.opens.length, 0)
})
