// Planning-surface tests: graph reading, host/model discovery, selection preflight and the
// dispatch rehearsal — every reading byte-compared against the shared vendored engine on the same
// fixture, with contract door fixtures (loopback HTTP), a scripted local Codex and full
// side-effect invariants. Real ledgers are never touched: all samples live in a temp workspace.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { McpClient } from './helpers/mcp-client.mjs'
import { createSampleWorkspace, loadEngine, snapshotTree } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'
import { createFakeCodexFixture, fakeModel } from './helpers/codex-fixture.mjs'
import { createHostsProbe } from '../mcp/hosts-probe.mjs'
import { createMcpHandler, hostGitRunner } from '../mcp/superworker-mcp.mjs'

let base
let isoHome
let unifiedDoorsDir
let dshDoorsDir
let fixtureEnv
let engine
let probe
let handler
let ws
let unclaimed
let ticketed
let ticketedHeldId
let worktreeRoot
let deadPid
let spawnedClient
let mcpId = 0
let coverageGammaId
let coverageZetaId
let epsilonId
let strictDeltaId
let fakeCodexCwd
let wsHeldId
const fixtureServers = []
const baseline = {}

const capturedTexts = []
const dshCounter = { models: 0 }
const agCounter = { models: 0 }
const agSplitCounter = { models: 0 }
const futureCounter = { models: 0 }
const strictCounter = { models: 0 }
const looseCounter = { models: 0 }
const canaryRequests = []
const doorSnapshots = {}

function jsonOf(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

/** One loopback fixture host: /health always answers; /models counts hits and may 404. */
function startFixtureServer({ healthBody, modelsBody, countInto }) {
  const server = http.createServer((req, res) => {
    let body = null
    if (req.url === '/health') body = healthBody
    else if (req.url === '/models') {
      countInto.models += 1
      body = modelsBody // null answers 404
    }
    if (body === null) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(jsonOf({ ok: false, protocolVersion: '1', code: 'not_found' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(jsonOf(body))
  })
  return new Promise((resolveServer) => {
    server.listen(0, '127.0.0.1', () => {
      fixtureServers.push(server)
      resolveServer({ server, port: server.address().port })
    })
  })
}

const canaryServer = http.createServer((req, res) => {
  canaryRequests.push({ method: req.method, url: req.url })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(jsonOf({ ok: true, plan: 'Dispatch', session_id: 'canary-session' }))
})

function writeRecord(filePath, record) {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, jsonOf(record))
}

async function fixtureRun(argv, root) {
  const result = await engine.answer(argv, {
    root,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    homeDir: isoHome,
    drivingHost: 'codex',
    language: 'zh',
    readInput: () => Promise.reject(new Error('no input stream in fixture builder')),
  })
  if (result.code !== 0) throw new Error(`fixture step failed (${result.code}): ${argv.join(' ')}\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

before(async () => {
  base = mkdtempSync(join(tmpdir(), 'sw-planning-test-'))
  isoHome = join(base, 'home')
  mkdirSync(isoHome, { recursive: true })
  unifiedDoorsDir = join(base, 'doors')
  dshDoorsDir = join(base, 'dsh-home', 'superworker', 'doors')

  engine = await loadEngine(VENDOR_ROOT)

  // Fixture doors: dsh (complete catalog), antigravity (no /models), future-harness (an
  // unlisted-harness door in the unified directory — the no-two-host assumption), plus a dead
  // door record and a canary discovery record that must never be listed or queried with /models.
  const recordPid = process.pid
  const dsh = await startFixtureServer({
    healthBody: {
      ok: true, protocolVersion: '1', host: 'dsh', pid: recordPid, modelFormat: 'dsh-route',
      defaultModel: { id: 'zhipu/glm-5.3-flash', label: 'GLM-5.3 Flash', efforts: ['minimal', 'standard', 'high'], defaultEffort: 'standard' },
      capabilities: ['models'], requireExplicitModel: true,
    },
    modelsBody: {
      ok: true, protocolVersion: '1', host: 'dsh',
      defaultModel: { id: 'zhipu/glm-5.3-flash', label: 'GLM-5.3 Flash', efforts: ['minimal', 'standard', 'high'], defaultEffort: 'standard' },
      models: [
        { id: 'zhipu/glm-5.3-flash', label: 'GLM-5.3 Flash', group: 'Zhipu', efforts: ['minimal', 'standard', 'high'], defaultEffort: 'standard' },
        { id: 'google/gemini-3.8-flash', label: 'Gemini 3.8 Flash', group: 'Google' },
      ],
      complete: true,
    },
    countInto: dshCounter,
  })
  const antigravity = await startFixtureServer({
    healthBody: {
      ok: true, protocolVersion: '1', host: 'antigravity', pid: recordPid, modelFormat: 'antigravity-route',
      defaultModel: 'ag-string-default', capabilities: [], requireExplicitModel: false,
    },
    modelsBody: null, // the sidecar does not implement GET /models
    countInto: agCounter,
  })
  const future = await startFixtureServer({
    healthBody: {
      ok: true, protocolVersion: '1', host: 'future-harness', pid: recordPid, modelFormat: null,
      defaultModel: { id: 'future/known-model', efforts: ['low', 'medium'], defaultEffort: 'low' },
      capabilities: ['models'], requireExplicitModel: true,
    },
    modelsBody: {
      ok: true, protocolVersion: '1', host: 'future-harness',
      defaultModel: { id: 'future/known-model', efforts: ['low', 'medium'], defaultEffort: 'low' },
      models: [{ id: 'future/known-model', efforts: ['low', 'medium'], defaultEffort: 'low' }],
      complete: false, // an incomplete catalog must read as "unconfirmed", never as a guessed failure
    },
    countInto: futureCounter,
  })
  const strict = await startFixtureServer({
    healthBody: {
      ok: true, protocolVersion: '1', host: 'strict', pid: recordPid, modelFormat: null,
      defaultModel: 'strict/default-model', capabilities: [], requireExplicitModel: true,
    },
    modelsBody: null, // a host that states no /models at all
    countInto: strictCounter,
  })
  await new Promise((resolveListen) => canaryServer.listen(0, '127.0.0.1', resolveListen))
  fixtureServers.push(canaryServer)

  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true, stdio: 'ignore' })
  await once(dead, 'exit')
  deadPid = dead.pid

  writeRecord(join(unifiedDoorsDir, `future-harness-${recordPid}.json`), {
    kind: 'superworker-door', protocolVersion: '1', host: 'future-harness', pid: recordPid,
    port: future.port, token: 'f'.repeat(32), address: '127.0.0.1', startedAt: '2026-01-01T00:00:05Z',
  })
  writeRecord(join(unifiedDoorsDir, `gone-${deadPid}.json`), {
    kind: 'superworker-door', protocolVersion: '1', pid: deadPid, port: 1, token: 'x'.repeat(32),
  })
  writeRecord(join(unifiedDoorsDir, `strict-${recordPid}.json`), {
    kind: 'superworker-door', protocolVersion: '1', host: 'strict', pid: recordPid,
    port: strict.port, token: 's'.repeat(32), address: '127.0.0.1', startedAt: '2026-01-01T00:00:06Z',
  })
  writeRecord(join(dshDoorsDir, `${recordPid}.json`), {
    kind: 'superworker-dsh-door', pid: recordPid, port: dsh.port, token: 'd'.repeat(32),
    startedAt: '2026-01-01T00:00:04Z',
  })
  writeRecord(join(isoHome, '.gemini', 'antigravity', 'plugin_data', 'antigravity-superworker', 'sidecar-discovery.json'), {
    kind: 'superworker-sidecar', protocolVersion: '1', pid: recordPid, port: antigravity.port, token: 'a'.repeat(32),
  })
  writeRecord(join(isoHome, '.gemini', 'config', 'plugins', 'antigravity-superworker', 'data', 'sidecar-discovery.json'), {
    kind: 'superworker-sidecar', protocolVersion: '1', pid: recordPid, port: canaryServer.address().port, token: 'c'.repeat(32),
  })

  const codexFake = createFakeCodexFixture({
    root: join(base, 'fake-codex'),
    models: [
      fakeModel({ id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', isDefault: true }),
      fakeModel({ id: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', efforts: ['low', 'high'], defaultEffort: 'low', hidden: true }),
    ],
  })

  fixtureEnv = { ...process.env, HOME: isoHome, USERPROFILE: isoHome }
  for (const key of ['SW_DSH_DOOR_FILE', 'SW_DSH_DOORS_DIR', 'SW_SIDECAR_DISCOVERY_FILE', 'SW_SIDECAR_DATA_DIR', 'PLUGIN_DATA', 'SW_MCP_VENDOR_ROOT', 'CODEX_HOME']) delete fixtureEnv[key]
  fixtureEnv.SW_DOORS_DIR = unifiedDoorsDir
  fixtureEnv.SW_DSH_DOORS_DIR = dshDoorsDir
  Object.assign(fixtureEnv, codexFake.env)

  // Samples: a claimed line with per-host routes and coverage nodes (unreachable host, unknown
  // model, unsupported effort, explicit-model host), an unclaimed line, a ticketed line and a
  // linked worktree. All in the temp base; real ledgers stay untouched.
  ws = await createSampleWorkspace({
    root: join(base, 'workspace'), coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: isoHome, claimed: true,
  })
  // Which sample node the line pins is the engine's ranking decision (equal-priority ties fall to
  // id order), so every routing/assertion reads the actual holding instead of assuming Alpha.
  const holdingIds = JSON.parse(readFileSync(join(ws.root, '.superworker/state.json'), 'utf8'))
    .cycles.find((cycle) => cycle.id === 'demo').holding.map((item) => item.id)
  wsHeldId = holdingIds[0]
  const wsOtherId = [ws.alphaId, ws.betaId].find((id) => !holdingIds.includes(id))
  await fixtureRun(['config', 'set', 'host', 'dsh', '--node', wsHeldId], ws.root)
  await fixtureRun(['config', 'set', 'model', 'zhipu/glm-5.3-flash', '--host', 'dsh', '--effort', 'high', '--cycle', 'demo'], ws.root)
  const gammaOut = await fixtureRun(['dag', 'add', 'Gamma coverage node', '--cycle', 'demo'], ws.root)
  const deltaOut = await fixtureRun(['dag', 'add', 'Delta coverage node', '--cycle', 'demo'], ws.root)
  const epsilonOut = await fixtureRun(['dag', 'add', 'Epsilon coverage node', '--cycle', 'demo'], ws.root)
  const zetaOut = await fixtureRun(['dag', 'add', 'Zeta coverage node', '--depends-on', gammaOut.match(/Node created: ([0-9a-f-]{36})/)[1], '--cycle', 'demo'], ws.root)
  const gammaId = /Node created: ([0-9a-f-]{36})/.exec(gammaOut)[1]
  const deltaId = /Node created: ([0-9a-f-]{36})/.exec(deltaOut)[1]
  epsilonId = /Node created: ([0-9a-f-]{36})/.exec(epsilonOut)[1]
  strictDeltaId = deltaId
  const zetaId = /Node created: ([0-9a-f-]{36})/.exec(zetaOut)[1]
  // The non-held sample node: an unreachable host; gamma: an incomplete catalog with an
  // unsupported effort; zeta: a model the incomplete catalog cannot confirm; delta: a host that
  // requires an explicit model and states none; epsilon rides the driving host (its fallback) with
  // a model the complete local catalog does not list — the driving-host availability judgement.
  await fixtureRun(['config', 'set', 'host', 'ghost', '--node', wsOtherId], ws.root)
  await fixtureRun(['config', 'set', 'host', 'future-harness', '--node', gammaId], ws.root)
  await fixtureRun(['config', 'set', 'model', 'future/known-model', '--host', 'future-harness', '--effort', 'ultra', '--node', gammaId], ws.root)
  await fixtureRun(['config', 'set', 'host', 'future-harness', '--node', zetaId], ws.root)
  await fixtureRun(['config', 'set', 'model', 'future/absent-model', '--host', 'future-harness', '--node', zetaId], ws.root)
  await fixtureRun(['config', 'set', 'host', 'strict', '--node', deltaId], ws.root)
  await fixtureRun(['config', 'set', 'model', 'gpt-never-existed', '--host', 'codex', '--node', epsilonId], ws.root)
  coverageGammaId = gammaId
  coverageZetaId = zetaId

  unclaimed = await createSampleWorkspace({
    root: join(base, 'unclaimed'), coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: isoHome, claimed: false,
  })
  ticketed = await createSampleWorkspace({
    root: join(base, 'ticketed'), coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: isoHome, claimed: true,
  })
  ticketedHeldId = JSON.parse(readFileSync(join(ticketed.root, '.superworker/state.json'), 'utf8'))
    .cycles.find((cycle) => cycle.id === 'demo').holding[0].id
  const ticketHandle = await engine.open(ticketed.root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: isoHome })
  await ticketHandle.conductor.handoff({ cycle: 'demo', node: ticketedHeldId, status: 'completed', summary: 'fixture ticket' })

  const mainTree = join(base, 'wt-main')
  mkdirSync(mainTree, { recursive: true })
  writeFileSync(join(mainTree, 'README.md'), 'worktree fixture\n')
  const { execFileSync } = await import('node:child_process')
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  git(['init'], mainTree)
  await createSampleWorkspace({ root: mainTree, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: isoHome, claimed: true })
  git(['add', 'README.md'], mainTree)
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture'], mainTree)
  worktreeRoot = join(base, 'wt-linked')
  git(['worktree', 'add', worktreeRoot], mainTree)

  // Side-effect baselines are taken after fixture preparation, before any MCP call.
  baseline.ws = snapshotTree(ws.root)
  baseline.unclaimed = snapshotTree(unclaimed.root)
  baseline.ticketed = snapshotTree(ticketed.root)
  baseline.worktree = snapshotTree(worktreeRoot)
  baseline.holds = {
    ws: heldIdsOf(ws.root),
    unclaimed: heldIdsOf(unclaimed.root),
    ticketed: heldIdsOf(ticketed.root),
  }
  doorSnapshots.unified = snapshotTree(unifiedDoorsDir)
  doorSnapshots.dsh = snapshotTree(dshDoorsDir)
  doorSnapshots.home = snapshotTree(isoHome)

  probe = createHostsProbe({ env: fixtureEnv, readCodexCwd: codexFake.cwd })
  fakeCodexCwd = codexFake.cwd
  handler = createMcpHandler({ homeDir: isoHome, hostsProbe: probe, language: 'zh' })
})

after(async () => {
  if (spawnedClient !== undefined) await spawnedClient.close()
  for (const server of fixtureServers) await new Promise((resolveClose) => server.close(() => resolveClose()))
  for (const server of fixtureServers) server.closeAllConnections?.()
  // A closed server handle can linger on Windows until the loop drains; unreference them so the
  // run ends as soon as the tests do.
  for (const server of fixtureServers) server.unref()
  if (base !== undefined) rmSync(base, { recursive: true, force: true })
})

function engineIo(root) {
  return {
    root,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    packageRoot: VENDOR_ROOT,
    drivingHost: 'codex',
    language: 'zh',
    homeDir: isoHome,
    hostsProbe: probe,
    preflightHost: probe.preflight,
    git: hostGitRunner(),
    readInput: () => Promise.reject(new Error('no input stream in test')),
  }
}

function engineExpected(outcome) {
  return `${outcome.stdout}${outcome.stderr}${outcome.code === 0 ? '' : `\n(exit code ${outcome.code})`}`
}

/** Parse the leading JSON document of an engine answer that may carry a trailing exit-code note. */
function leadingJson(text) {
  return JSON.parse(text.slice(0, text.lastIndexOf('}') + 1))
}

async function mcpCall(arguments_) {
  const response = await handler({ jsonrpc: '2.0', id: ++mcpId, method: 'tools/call', params: { name: 'superworker', arguments: arguments_ } })
  const result = response?.result ?? {}
  const text = (result.content ?? []).map((item) => item.text ?? '').join('')
  capturedTexts.push(text)
  return { text, isError: result.isError === true }
}

/** One call, byte-compared against the shared engine answering the same line with the same seams. */
async function expectParity(label, argv, toolArguments, root = ws.root) {
  const mcp = await mcpCall(toolArguments)
  const outcome = await engine.answer(argv, engineIo(root))
  assert.equal(mcp.isError, outcome.code !== 0, `${label}: error flag must follow the engine exit code (${outcome.code})`)
  assert.equal(mcp.text, engineExpected(outcome), `${label} must match the shared engine byte for byte`)
  return mcp
}

function stateOf(root) {
  return JSON.parse(readFileSync(join(root, '.superworker/state.json'), 'utf8'))
}

function heldIdsOf(root) {
  return stateOf(root).cycles.find((cycle) => cycle.id === 'demo').holding.map((item) => item.id)
}

test('graph reading parity: upstream, ready items, next step and blocking reasons match the shared engine', async () => {
  await expectParity('plan', ['plan'], { word: 'plan', cwd: ws.root })
  await expectParity('plan --json', ['plan', '--json'], { word: 'plan', args: ['--json'], cwd: ws.root })
  const plan = await mcpCall({ word: 'plan', cwd: ws.root })
  assert.match(plan.text, /action: dispatch/, 'claimed sample plans a dispatch of the held node')
  assert.ok(plan.text.includes(wsHeldId), 'the held node is the next step')

  await expectParity('dag list', ['dag', 'list'], { word: 'dag', args: ['list'], cwd: ws.root })
  await expectParity('dag info alpha', ['dag', 'info', ws.alphaId], { word: 'dag', args: ['info', ws.alphaId], cwd: ws.root })
  await expectParity('dag info alpha --json', ['dag', 'info', ws.alphaId, '--json'], { word: 'dag', args: ['info', ws.alphaId, '--json'], cwd: ws.root })
  await expectParity('dag context zeta (upstream edges)', ['dag', 'context', coverageZetaId], { word: 'dag', args: ['context', coverageZetaId], cwd: ws.root })
  const context = await mcpCall({ word: 'dag', args: ['context', coverageZetaId], cwd: ws.root })
  assert.match(context.text, new RegExp(coverageGammaId.slice(0, 8)), 'dag context names the upstream dependency')

  await expectParity('cycle list', ['cycle', 'list'], { word: 'cycle', args: ['list'], cwd: ws.root })
  await expectParity('cycle current', ['cycle', 'current'], { word: 'cycle', args: ['current'], cwd: ws.root })
  await expectParity('route query', ['config', 'get', 'model', '--host', 'dsh', '--cycle', 'demo'],
    { word: 'config', args: ['get', 'model', '--host', 'dsh', '--cycle', 'demo'], cwd: ws.root })
  const route = await mcpCall({ word: 'config', args: ['get', 'model', '--host', 'dsh', '--cycle', 'demo'], cwd: ws.root })
  assert.match(route.text, /zhipu\/glm-5.3-flash/, 'the bound selection names the model')
  assert.match(route.text, /effort/, 'the bound selection carries the thinking effort')
})

test('hosts discovery: doors, driving host, targeted catalog only for the named host, no tokens', async () => {
  const dshModelsBefore = dshCounter.models
  const agModelsBefore = agCounter.models
  const futureModelsBefore = futureCounter.models

  const listing = await expectParity('hosts', ['hosts'], { word: 'hosts', cwd: ws.root })
  assert.equal(dshCounter.models, dshModelsBefore, 'bare discovery must not pull any /models')
  assert.equal(agCounter.models, agModelsBefore, 'bare discovery must not pull any /models')
  assert.equal(futureCounter.models, futureModelsBefore, 'bare discovery must not pull any /models')
  for (const host of ['dsh', 'antigravity', 'future-harness', 'codex']) {
    assert.ok(listing.text.includes(host), `discovery lists ${host}`)
  }
  assert.ok(listing.text.includes(`pid ${process.pid}, port 0`), 'codex appears as the driving-host row (no door, port 0)')
  assert.doesNotMatch(listing.text, /gone/, 'the dead door is not listed')

  const targeted = await expectParity('hosts --models dsh', ['hosts', '--models', 'dsh'], { word: 'hosts', args: ['--models', 'dsh'], cwd: ws.root })
  assert.equal(dshCounter.models, dshModelsBefore + 2, 'exactly one targeted /models request per answering side (plugin and engine)')
  assert.equal(agCounter.models, agModelsBefore, 'no fan-out to other hosts')
  assert.equal(futureCounter.models, futureModelsBefore, 'no fan-out to other hosts')
  assert.match(targeted.text, /zhipu\/glm-5.3-flash/)
  assert.match(targeted.text, /complete: true/)

  await expectParity('hosts --models antigravity (degraded, no /models)', ['hosts', '--models', 'antigravity'],
    { word: 'hosts', args: ['--models', 'antigravity'], cwd: ws.root })
  assert.equal(agCounter.models, agModelsBefore + 2, 'the named antigravity host was asked once per side')

  await expectParity('hosts --models future-harness', ['hosts', '--models', 'future-harness'],
    { word: 'hosts', args: ['--models', 'future-harness'], cwd: ws.root })
  const futureTargeted = await mcpCall({ word: 'hosts', args: ['--models', 'future-harness'], cwd: ws.root })
  assert.match(futureTargeted.text, /complete: false/, 'an incomplete catalog says so instead of pretending completeness')

  await expectParity('hosts --models <unknown host>', ['hosts', '--models', 'ghost-host'],
    { word: 'hosts', args: ['--models', 'ghost-host'], cwd: ws.root })

  await expectParity('hosts --json', ['hosts', '--json'], { word: 'hosts', args: ['--json'], cwd: ws.root })

  const tokenAlphabet = ['d'.repeat(32), 'a'.repeat(32), 'f'.repeat(32), 'c'.repeat(32), 'x'.repeat(32), 's'.repeat(32)]
  for (const token of tokenAlphabet) {
    for (const text of capturedTexts) {
      assert.equal(text.includes(token), false, 'no door token may ever appear in an answer')
    }
  }
})

test('a degraded /models reading owes the top-level defaultEffort back beside a bare default-model id', async () => {
  // The loose-id wire spelling: /health answers defaultModel as a bare id with the effort named
  // beside it at the body's top level, and states no /models at all — the degraded reading keeps
  // that metadata (the way the DSH probe does) instead of dropping the effort on the way.
  const looseDir = join(base, 'doors-loose')
  mkdirSync(looseDir, { recursive: true })
  const loose = await startFixtureServer({
    healthBody: {
      ok: true, protocolVersion: '1', host: 'loose', pid: process.pid, modelFormat: null,
      defaultModel: 'loose/model', defaultEffort: 'high', capabilities: [], requireExplicitModel: false,
    },
    modelsBody: null,
    countInto: looseCounter,
  })
  writeRecord(join(looseDir, `loose-${process.pid}.json`), {
    kind: 'superworker-door', protocolVersion: '1', host: 'loose', pid: process.pid,
    port: loose.port, token: 'l'.repeat(32), address: '127.0.0.1', startedAt: '2026-01-01T00:00:07Z',
  })
  const looseProbe = createHostsProbe({ env: { ...fixtureEnv, SW_DOORS_DIR: looseDir }, readCodexCwd: fakeCodexCwd })
  const looseHandler = createMcpHandler({ homeDir: isoHome, hostsProbe: looseProbe, language: 'zh' })
  const target = (await looseProbe.discover()).find((entry) => entry.capability.host === 'loose')
  assert.ok(target, 'the loose door joins the scan by its fields')
  const reading = await looseProbe.fetchModels(target)
  assert.equal(reading.supported, false, 'no /models means a degraded reading')
  assert.equal(reading.detail, 'the host does not implement GET /models')
  assert.equal(reading.defaultModel.id, 'loose/model')
  assert.equal(reading.defaultModel.defaultEffort, 'high', 'the top-level defaultEffort rides in the degraded reading')
  const answer = await looseHandler({ jsonrpc: '2.0', id: ++mcpId, method: 'tools/call', params: { name: 'superworker', arguments: { word: 'hosts', args: ['--models', 'loose', '--json'], cwd: ws.root } } })
  const text = (answer.result?.content ?? []).map((item) => item.text ?? '').join('')
  const parsed = leadingJson(text)
  assert.equal(parsed.models.defaultModel.id, 'loose/model')
  assert.equal(parsed.models.defaultModel.defaultEffort, 'high', 'the MCP answer carries the effort metadata too')
  assert.equal(text.includes('l'.repeat(32)), false, 'no door token may ever appear in the answer')
})

test('codex driving host: the local catalog comes from the same local Codex environment and degrades honestly offline', async () => {
  const catalog = await expectParity('hosts --models codex', ['hosts', '--models', 'codex'],
    { word: 'hosts', args: ['--models', 'codex'], cwd: ws.root })
  assert.match(catalog.text, /gpt-6\.2-sol/, 'the scripted local catalog lists its default model')
  assert.match(catalog.text, /gpt-6\.1-terra/, 'hidden entries are included by the full local catalog')
  assert.match(catalog.text, /complete: true/)
  const json = await expectParity('hosts --models codex --json', ['hosts', '--models', 'codex', '--json'],
    { word: 'hosts', args: ['--models', 'codex', '--json'], cwd: ws.root })
  const parsed = leadingJson(json.text)
  assert.equal(parsed.models.supported, true)
  assert.equal(parsed.models.complete, true)
  assert.equal(parsed.models.defaultModel.id, 'gpt-6.2-sol')
  const sol = parsed.models.models.find((model) => model.id === 'gpt-6.2-sol')
  // The reading presents the picker's own split explicitly: the selectable list, the hidden
  // entries beside it (flagged on their rows, never dropped), and the config home it was read
  // from — here the default user home, because the fixture environment carries no CODEX_HOME.
  const terra = parsed.models.models.find((model) => model.id === 'gpt-6.1-terra')
  assert.equal(terra.hidden, true, 'the picker-hidden entry is flagged, not dropped')
  assert.equal(sol.hidden, undefined, 'a picker-visible entry carries no hidden marker')
  assert.deepEqual(parsed.models.selectableModels, ['gpt-6.2-sol'])
  assert.deepEqual(parsed.models.hiddenModels, ['gpt-6.1-terra'])
  assert.equal(parsed.models.catalogSource.origin, 'default-user-home')
  assert.equal(parsed.models.catalogSource.home, join(isoHome, '.codex'))
  assert.deepEqual(sol.efforts, ['low', 'medium', 'high'])
  assert.equal(sol.defaultEffort, 'medium')

  // Offline boundary: a codex executable that does not exist removes the driving-host row and
  // answers the targeted query with a clear "no online host" sentence.
  const offlineEnv = { ...fixtureEnv }
  delete offlineEnv.SW_CODEX_EXE
  offlineEnv.SW_CODEX_EXE = join(base, 'no', 'such', 'codex.exe')
  const offlineProbe = createHostsProbe({ env: offlineEnv })
  const offlineHandler = createMcpHandler({ homeDir: isoHome, hostsProbe: offlineProbe, language: 'zh' })
  const call = async (args) => {
    const response = await offlineHandler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'superworker', arguments: args } })
    return (response.result?.content ?? []).map((item) => item.text ?? '').join('')
  }
  const offlineListing = await call({ word: 'hosts', cwd: ws.root })
  assert.doesNotMatch(offlineListing, /codex/, 'an unresolvable codex executable is not listed as an online host')
  const offlineTargeted = await call({ word: 'hosts', args: ['--models', 'codex'], cwd: ws.root })
  assert.match(offlineTargeted, /no online host named codex/, 'the offline boundary is a clear refusal, not a guessed catalog')

  // A codex process that refuses initialize degrades the catalog reading, and says so.
  const failingEnv = { ...fixtureEnv, SW_FAKE_CODEX_FAIL: '1' }
  const failingProbe = createHostsProbe({ env: failingEnv, readCodexCwd: join(base, 'fake-codex') })
  const failingHandler = createMcpHandler({ homeDir: isoHome, hostsProbe: failingProbe, language: 'zh' })
  const failingResponse = await failingHandler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'superworker', arguments: { word: 'hosts', args: ['--models', 'codex'], cwd: ws.root } } })
  const failingText = (failingResponse.result?.content ?? []).map((item) => item.text ?? '').join('')
  assert.match(failingText, /models: unavailable/, 'a refusing local codex degrades to the /health reading')
  assert.match(failingText, /refused initialize/, 'the degrade reason names what happened')
})

test('cycle preflight: reachability, explicit model gate, unknown model, unsupported effort, driving catalog', async () => {
  await expectParity('cycle preflight', ['cycle', 'preflight', 'demo'], { word: 'cycle', args: ['preflight', 'demo'], cwd: ws.root })
  await expectParity('cycle preflight --json', ['cycle', 'preflight', 'demo', '--json'], { word: 'cycle', args: ['preflight', 'demo', '--json'], cwd: ws.root })
  const report = await mcpCall({ word: 'cycle', args: ['preflight', 'demo'], cwd: ws.root })
  assert.match(report.text, /PREFLIGHT: demo \[block\]/, 'blocks make the report refuse')
  assert.match(report.text, /\[block\] host-unreachable[^\n]*"ghost"/, 'a host with no live door is a named block')
  assert.match(report.text, /\[block\] model-unselected[^\n]*requires an explicit model/, 'the explicit-model gate names each unselected node as a block')
  assert.ok(
    report.text.includes(`node "${strictDeltaId}" resolves none`),
    'the strict host names the node that resolves no model',
  )
  assert.match(report.text, /\[warn\] model-effort-unknown[^\n]*ultra/, 'an effort the catalog does not list is a warn')
  assert.match(report.text, /\[ok\] host-reachable[^\n]*dsh/, 'a live door passes')
  assert.match(report.text, /\[ok\] driving-host-catalog[^\n]*codex/, 'the driving host catalog answers')
  assert.match(report.text, /\[warn\] model-unknown[^\n]*codex/, 'a model the complete driving-host catalog does not list is a warn')
  assert.match(report.text, /\[warn\] model-unconfirmed[^\n]*future-harness/, 'a model an incomplete catalog cannot confirm is an explicit uncertainty')
  const json = await mcpCall({ word: 'cycle', args: ['preflight', 'demo', '--json'], cwd: ws.root })
  const parsed = leadingJson(json.text)
  const hosts = Object.fromEntries(parsed.hosts.map((host) => [host.host, host]))
  assert.equal(hosts.ghost.checks[0].check, 'host-unreachable')
  assert.equal(hosts.ghost.checks[0].severity, 'block')
  const strictUnselected = hosts.strict.checks.filter((check) => check.check === 'model-unselected' && check.severity === 'block')
  assert.equal(strictUnselected.length, 1, 'each unselected node yields exactly one block, not one per seam that judges it')
  assert.equal(strictUnselected[0].summary.includes(strictDeltaId), true, 'the strict host names the node that resolves no model')
  assert.equal(hosts['future-harness'].checks.some((check) => check.check === 'model-effort-unknown'), true)
  assert.equal(hosts['future-harness'].checks.some((check) => check.check === 'model-unconfirmed' && check.severity === 'warn'), true)
  assert.equal(hosts.codex.checks.some((check) => check.check === 'driving-host-catalog' && check.severity === 'ok'), true)
  assert.equal(hosts.codex.checks.some((check) => check.check === 'model-unknown' && check.severity === 'warn'), true)
})

test('driving-host preflight: the same availability judgement as a door host, complete and incomplete catalogs', async () => {
  // The driving-host branch judges configured models exactly like a door branch: a complete local
  // catalog that does not list one is a named warning, an incomplete one cannot confirm, and a
  // listed model raises nothing.
  const missing = await probe.preflight({ host: 'codex', models: ['gpt-never-existed', 'gpt-6.2-sol'] })
  assert.ok(missing.some((check) => check.check === 'driving-host-catalog' && check.severity === 'ok'), 'the catalog check itself stays ok')
  assert.ok(missing.some((check) => check.check === 'model-unknown' && check.severity === 'warn' && check.summary.includes('gpt-never-existed')), 'an unlisted model on a complete catalog is a warn')
  assert.equal(missing.some((check) => check.check === 'model-unknown' && check.summary.includes('gpt-6.2-sol')), false, 'a listed model is never named as missing')

  const incompleteProbe = createHostsProbe({
    env: fixtureEnv,
    readCodexCwd: fakeCodexCwd,
    readCodexCatalogImpl: async () => ({
      host: 'codex',
      supported: true,
      defaultModel: { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }],
      complete: false,
      modelFormat: null,
      requireExplicitModel: null,
    }),
  })
  const unconfirmed = await incompleteProbe.preflight({ host: 'codex', models: ['gpt-never-existed'] })
  assert.ok(unconfirmed.some((check) => check.check === 'driving-host-catalog' && check.severity === 'ok'), 'the incomplete catalog still answers')
  assert.ok(unconfirmed.some((check) => check.check === 'model-unconfirmed' && check.severity === 'warn'), 'an incomplete local catalog cannot confirm a model')
  const listed = await incompleteProbe.preflight({ host: 'codex', models: ['gpt-6.2-sol'] })
  assert.equal(listed.some((check) => check.severity === 'warn'), false, 'a model the incomplete catalog lists raises no warning')
})

test('preflight names each unselected node one by one on a host that requires an explicit model', async () => {
  // The probe reads the shared preflight's per-node `unselected` list: two unselected nodes are
  // two blocks, each naming its node — never a count of models against a count of nodes, which
  // let a one-of-two group pass.
  const none = await probe.preflight({ host: 'strict', models: [], unselected: ['node-first', 'node-second'] })
  const noneBlocks = none.filter((check) => check.check === 'model-unselected' && check.severity === 'block')
  assert.equal(noneBlocks.length, 2, 'two unselected nodes are two named blocks')
  assert.ok(noneBlocks.some((check) => check.summary.includes('node "node-first" resolves none')))
  assert.ok(noneBlocks.some((check) => check.summary.includes('node "node-second" resolves none')))

  const one = await probe.preflight({
    host: 'strict', models: ['some/model'], unselected: ['node-second'], selections: [{ model: 'some/model' }],
  })
  const oneBlocks = one.filter((check) => check.check === 'model-unselected')
  assert.equal(oneBlocks.length, 1, 'one unselected node of a configured group is exactly one block')
  assert.ok(oneBlocks[0].summary.includes('node "node-second" resolves none'), 'the block names the unconfigured node')
  assert.equal(oneBlocks[0].summary.includes('node-first'), false, 'the configured node is not named as missing')
  assert.ok(one.some((check) => check.check === 'model-catalog-unavailable'), 'the configured model still gets its availability judging')

  const both = await probe.preflight({
    host: 'strict', models: ['a/model', 'b/model'], unselected: [], selections: [{ model: 'a/model' }, { model: 'b/model' }],
  })
  assert.equal(both.some((check) => check.severity === 'block'), false, 'a fully selected group raises no block')

  // A host that states no requirement never blocks an unselected node; a caller without the
  // per-node field keeps the group-level gate.
  const unstated = await probe.preflight({ host: 'antigravity', models: [], unselected: ['node-first'] })
  assert.equal(unstated.some((check) => check.severity === 'block'), false, 'no requirement means no block')
  const legacy = await probe.preflight({ host: 'strict', models: [] })
  assert.ok(legacy.some((check) => check.check === 'model-required' && check.severity === 'block'), 'the pre-unselected gate answers a caller that names no nodes')
})

test('AG-style provider-prefix routing resolves by the door\'s own rule, whole word first', async () => {
  // An AG-declared door: its record carries the convention host word `antigravity`, its /health
  // says the same, and its catalog serves bare model ids — the shape the audit repros (36 routes
  // prefixed by AG's own conversion, none matching any served id exactly).
  const agSplit = await startFixtureServer({
    healthBody: {
      ok: true, protocolVersion: '1', host: 'antigravity', pid: process.pid,
      modelFormat: '<model_id | flash_lite | flash | pro>', defaultModel: 'gemini-x',
      capabilities: ['models'], requireExplicitModel: false,
    },
    modelsBody: {
      ok: true, protocolVersion: '1', host: 'antigravity',
      defaultModel: { id: 'gemini-x', label: 'Gemini X', efforts: ['low', 'high'], defaultEffort: 'low' },
      models: [
        { id: 'gemini-x', label: 'Gemini X', efforts: ['low', 'high'], defaultEffort: 'low' },
        { id: 'claude-x', label: 'Claude X' },
        { id: 'google/claude-x', label: 'Google Claude', efforts: ['ultra'] },
      ],
      complete: true,
    },
    countInto: agSplitCounter,
  })
  const agDoorsDir = join(base, 'doors-ag-split')
  mkdirSync(agDoorsDir, { recursive: true })
  writeRecord(join(agDoorsDir, `antigravity-${process.pid}.json`), {
    kind: 'superworker-door', protocolVersion: '1', host: 'antigravity', pid: process.pid,
    port: agSplit.port, token: 'g'.repeat(32), address: '127.0.0.1', startedAt: '2026-01-01T00:00:08Z',
  })
  const agEnv = { ...fixtureEnv, SW_DOORS_DIR: agDoorsDir, SW_SIDECAR_DISCOVERY_FILE: join(agDoorsDir, 'no-sidecar-here.json') }
  const agProbe = createHostsProbe({ env: agEnv, readCodexCwd: fakeCodexCwd })
  const door = (await agProbe.discover()).find((entry) => entry.capability.host === 'antigravity')
  assert.ok(door, 'the AG-declared door joins the scan by its fields')
  assert.equal(door.declaredDoorHost, 'antigravity', 'the door carries the host word its own record declares')

  // Prefixed routes name the served bare entries through the door's own routing rule, so the
  // audit's false-alarm shape (every prefixed route warned unknown) stays impossible.
  const listed = await agProbe.preflight({
    host: 'antigravity', models: ['google/gemini-x', 'ag/claude-x'], unselected: [], selections: [],
  })
  assert.equal(listed.some((check) => check.severity === 'warn' || check.severity === 'block'), false, `a prefixed route is resolved, not warned: ${JSON.stringify(listed)}`)
  assert.ok(listed.some((check) => check.check === 'model-catalog' && check.summary.includes('provider-prefix routing')), 'the ok check names how each prefixed route resolved')

  // Whole word first: `google/claude-x` matches its own entry exactly, never the bare sibling.
  const ownEntry = await agProbe.preflight({
    host: 'antigravity', models: ['google/claude-x'], unselected: [],
    selections: [{ model: 'google/claude-x', effort: 'ultra' }],
  })
  assert.equal(ownEntry.some((check) => check.severity === 'warn'), false, 'an exactly matched route with a listed effort raises nothing')
  assert.equal(ownEntry.some((check) => check.summary.includes('provider-prefix routing')), false, 'the exact route is not read as a prefix resolution')

  // Model and effort share one resolution: the split-resolved entry judges the effort, and a
  // same-named entry under another provider never lends its list.
  const effortJudged = await agProbe.preflight({
    host: 'antigravity', models: ['google/gemini-x'], unselected: [],
    selections: [{ model: 'google/gemini-x', effort: 'ultra' }],
  })
  const effortWarn = effortJudged.find((check) => check.check === 'model-effort-unknown')
  assert.ok(effortWarn, 'an effort the resolved entry does not list is a named warning')
  assert.ok(effortWarn.summary.includes('"ultra"') && effortWarn.summary.includes('low, high'), 'the warning names the configured effort and the entry\'s own list')
  const silentUnlisted = await agProbe.preflight({
    host: 'antigravity', models: ['ag/claude-x'], unselected: [],
    selections: [{ model: 'ag/claude-x', effort: 'ultra' }],
  })
  assert.equal(silentUnlisted.some((check) => check.check === 'model-effort-unknown'), false, 'an entry that declares no efforts leaves the configured effort unconfirmed, never borrowed from `google/claude-x`')

  const absent = await agProbe.preflight({ host: 'antigravity', models: ['google/absent-model'], unselected: [] })
  assert.ok(absent.some((check) => check.check === 'model-unknown' && check.summary.includes('google/absent-model')), 'a route no rule resolves stays a named unknown')

  // The rule is the door's own: a door that declared another host word does not split, so a
  // prefixed route against it keeps the exact-match answer (a warning here).
  const dshRoute = await probe.preflight({ host: 'dsh', models: ['ag/gemini-3.8-flash'], unselected: [] })
  assert.ok(
    dshRoute.some((check) => check.check === 'model-unknown' && check.summary.includes('ag/gemini-3.8-flash')),
    'a door that did not declare the AG rule judges its routes whole',
  )
})

test('the local catalog reads every page before it calls itself complete', async () => {
  // A shrunken page size makes the cursor visible; the reading must walk every page and only then
  // report complete — a reader that stopped at the first page would report one model as the whole
  // catalog with complete: true.
  const paged = createFakeCodexFixture({
    root: join(base, 'fake-codex-paged'),
    pages: [
      [fakeModel({ id: 'paged-alpha', displayName: 'Paged Alpha', efforts: ['low'], defaultEffort: 'low', isDefault: true })],
      [fakeModel({ id: 'paged-beta', displayName: 'Paged Beta', efforts: ['high'], defaultEffort: 'high', hidden: true })],
      [fakeModel({ id: 'paged-gamma', displayName: 'Paged Gamma' })],
    ],
  })
  const pagedProbe = createHostsProbe({ env: { ...fixtureEnv, SW_FAKE_CODEX_MODELS: paged.env.SW_FAKE_CODEX_MODELS }, readCodexCwd: paged.cwd })
  const reading = await pagedProbe.fetchModels({ probeSource: 'codex-local' })
  assert.equal(reading.supported, true)
  assert.equal(reading.complete, true, 'a cursor-exhausted catalog is complete')
  assert.deepEqual(reading.models.map((model) => model.id), ['paged-alpha', 'paged-beta', 'paged-gamma'], 'every page rode into the reading')
  assert.equal(reading.models.find((model) => model.id === 'paged-beta').hidden, true, 'hidden markers survive pagination')
  assert.deepEqual(reading.selectableModels, ['paged-alpha', 'paged-gamma'])
  assert.deepEqual(reading.hiddenModels, ['paged-beta'])
  assert.equal(reading.defaultModel.id, 'paged-alpha', 'the default marker is found across pages')

  // An always-cursoring host never earns the complete mark: the reader stops at its own page
  // bound and says the listing is partial.
  const endless = createFakeCodexFixture({
    root: join(base, 'fake-codex-endless'),
    pages: [[fakeModel({ id: 'endless-one', displayName: 'Endless One' })]],
    endless: true,
  })
  const endlessProbe = createHostsProbe({ env: { ...fixtureEnv, SW_FAKE_CODEX_MODELS: endless.env.SW_FAKE_CODEX_MODELS }, readCodexCwd: endless.cwd })
  const partial = await endlessProbe.fetchModels({ probeSource: 'codex-local' })
  assert.equal(partial.supported, true)
  assert.equal(partial.complete, false, 'a catalog that still names another page is not complete')
  assert.match(partial.detail, /another page/, 'the partial reading names why it stopped')
})
test('dispatch rehearsal parity: same claimed sample gives the same candidate node, host, model and effort', async () => {
  await expectParity('dispatch --dry-run', ['dispatch', 'demo', '--dry-run'], { word: 'dispatch', args: ['demo', '--dry-run'], cwd: ws.root })
  const json = await expectParity('dispatch --dry-run --json', ['dispatch', 'demo', '--dry-run', '--json'],
    { word: 'dispatch', args: ['demo', '--dry-run', '--json'], cwd: ws.root })
  const parsed = leadingJson(json.text)
  assert.equal(parsed.dry_run, true)
  assert.equal(parsed.cells.length, 1)
  const cell = parsed.cells[0]
  assert.equal(cell.node_id, wsHeldId)
  assert.equal(cell.host, 'dsh')
  assert.equal(cell.model, 'zhipu/glm-5.3-flash')
  assert.equal(cell.effort, 'high')

  // Structured cross-check against the engine namespace itself (not only the words layer).
  const handle = await engine.open(ws.root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: isoHome, drivingHost: 'codex' })
  const preview = await handle.conductor.dispatchPreview({ cycle: 'demo', node: wsHeldId })
  assert.equal(preview.node_id, cell.node_id)
  assert.equal(preview.host, cell.host)
  assert.equal(preview.model, cell.model)
  assert.equal(preview.effort, cell.effort)
  assert.equal(preview.dry_run, true)

  await expectParity('explicit selection rehearsal', ['dispatch', 'demo', '--dry-run', '--json', '--model', 'zhipu/glm-5.3-flash'],
    { word: 'dispatch', args: ['demo', '--dry-run', '--json', '--model', 'zhipu/glm-5.3-flash'], cwd: ws.root })
  const explicit = leadingJson((await mcpCall({ word: 'dispatch', args: ['demo', '--dry-run', '--json', '--model', 'google/gemini-3.8-flash'], cwd: ws.root })).text)
  assert.equal(explicit.cells[0].model, 'google/gemini-3.8-flash', 'an explicit model is carried whole, not swapped')
  assert.equal(explicit.cells[0].effort, undefined, 'an effort never crosses to a different model')

  // Repeated rehearsals are identical and still write nothing (queries must be repeatable).
  const first = await mcpCall({ word: 'dispatch', args: ['demo', '--dry-run', '--json'], cwd: ws.root })
  const second = await mcpCall({ word: 'dispatch', args: ['demo', '--dry-run', '--json'], cwd: ws.root })
  assert.equal(first.text, second.text, 'repeated rehearsals answer identically')
  assert.equal(first.isError, false)

  assert.equal(existsSync(join(ws.root, '.superworker/meta/launch')), false, 'no launch material may be written by a rehearsal')
  assert.equal(stateOf(ws.root).cycles.find((cycle) => cycle.id === 'demo').path.length, 0, 'no path step may be written')
})

test('unclaimed sample: the rehearsal only explains, the plan names the ready nodes, nothing is claimed', async () => {
  const before = snapshotTree(unclaimed.root)
  await expectParity('unclaimed plan', ['plan', '--cycle', 'demo'], { word: 'plan', args: ['--cycle', 'demo'], cwd: unclaimed.root }, unclaimed.root)
  const plan = await mcpCall({ word: 'plan', args: ['--cycle', 'demo'], cwd: unclaimed.root })
  assert.match(plan.text, /action: open_node/, 'an unclaimed line plans the pinning step')
  assert.match(plan.text, /sample node/, 'the plan names the ready node the ranking picked')

  await expectParity('unclaimed rehearsal refusal', ['dispatch', 'demo', '--dry-run'],
    { word: 'dispatch', args: ['demo', '--dry-run'], cwd: unclaimed.root }, unclaimed.root)
  const refusal = await mcpCall({ word: 'dispatch', args: ['demo', '--dry-run'], cwd: unclaimed.root })
  assert.match(refusal.text, /holding no node/, 'the rehearsal explains there is nothing dispatchable')
  assert.match(refusal.text, /nothing to dispatch/, 'the refusal states the empty hand plainly')
  assert.deepEqual(snapshotTree(unclaimed.root), before, 'an unclaimed rehearsal must not write anything')
  assert.deepEqual(heldIdsOf(unclaimed.root), [], 'an unclaimed rehearsal must not claim')
})

test('ticketed sample: the plan explains the wait and the settling step without settling anything', async () => {
  await expectParity('ticketed plan', ['plan'], { word: 'plan', cwd: ticketed.root }, ticketed.root)
  const plan = await mcpCall({ word: 'plan', cwd: ticketed.root })
  assert.match(plan.text, /action: wait/, 'a ticket in hand waits instead of dispatching again')
  assert.match(plan.text, /settle/, 'the plan names the word that settles this node')

  await expectParity('plan --after (closing rehearsal)', ['plan', '--after', ticketedHeldId],
    { word: 'plan', args: ['--after', ticketedHeldId], cwd: ticketed.root }, ticketed.root)
  const after = await mcpCall({ word: 'plan', args: ['--after', ticketedHeldId], cwd: ticketed.root })
  assert.match(after.text, /action: (open_node|stop_pipeline|dispatch)/, 'the closing rehearsal names where the line would go')
  assert.equal(JSON.parse(readFileSync(join(ticketed.root, '.superworker/state.json'), 'utf8')).cycles.find((cycle) => cycle.id === 'demo').path.length, 0, 'plan --after settles nothing')

  // The rehearsal reads the same eligibility the real dispatch would (`dispatchReadinessOf`, the
  // shared engine's one plan read): a cell handed off but not yet settled is blocked with the
  // plan's own refusal and `ready: false` — never listed as startable — and the parity above
  // proves the vendored engine answers byte for byte what the upstream engine answers.
  const readiness = await expectParity('ticketed rehearsal readiness', ['dispatch', 'demo', '--dry-run', '--json'],
    { word: 'dispatch', args: ['demo', '--dry-run', '--json'], cwd: ticketed.root }, ticketed.root)
  const readinessCells = leadingJson(readiness.text)
  assert.equal(readinessCells.dry_run, true)
  assert.ok(readinessCells.cells.length >= 1, 'the handed-off cell is still the line\'s candidate')
  for (const cell of readinessCells.cells) {
    assert.equal(cell.ready, false, 'a handed-off-unsettled cell is not ready to open')
    assert.ok(cell.blocked.length > 0, 'the rehearsal carries the same refusal the preparation raises')
    assert.ok(
      cell.blocked.some((reason) => reason.includes('only accepts a dispatch plan')),
      'the block is the plan-read refusal (wait for the settling step), word for word',
    )
  }
  assert.equal(existsSync(join(ticketed.root, '.superworker/meta/launch')), false, 'the readiness rehearsal lands no material')
})

test('planning writes: line, batch nodes, edges, node documents and selection land in the selected workspace and read back', async () => {
  const root = join(base, 'plan-write')
  await createSampleWorkspace({ root, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: isoHome, claimed: false })
  const stateNow = () => JSON.parse(readFileSync(join(root, '.superworker/state.json'), 'utf8'))

  // 1. 建线 through the tool.
  const created = await mcpCall({ word: 'cycle', args: ['create', 'route-p2', '--title', 'Planning write line'], cwd: root })
  assert.equal(created.isError, false, created.text)
  assert.match(created.text, /CREATED: cycle "route-p2"/)
  assert.ok(stateNow().cycles.some((cycle) => cycle.id === 'route-p2'), 'the line record exists')

  // 2. 批量建点 with birth coloring, per-row dependencies and node-layer selection config.
  const batchDir = join(root, '.superworker', 'meta', 'batch')
  mkdirSync(batchDir, { recursive: true })
  const batchFile = join(batchDir, 'plan-write.json')
  writeFileSync(batchFile, JSON.stringify([
    { ref: 'entry', title: 'Entry node (planning write)', mode: 'checkpoint' },
    { ref: 'mid', title: 'Mid node (planning write)', depends_on: ['entry'], config: { host: 'dsh' } },
    { ref: 'tail', title: 'Tail node (planning write)', depends_on: ['mid'], config: { host: 'dsh', model: 'zhipu/glm-5.3-flash', node_review_rounds: 1 } },
  ], null, 2))
  const added = await mcpCall({ word: 'dag', args: ['add', '--from-file', batchFile, '--cycle', 'route-p2'], cwd: root })
  assert.equal(added.isError, false, added.text)
  const freshIds = [...added.text.matchAll(/Node created: ([0-9a-f-]{36})/g)].map((match) => match[1])
  assert.equal(freshIds.length, 3, added.text)
  const line = stateNow().cycles.find((cycle) => cycle.id === 'route-p2')
  assert.deepEqual([...line.nodes].sort(), [...freshIds].sort(), 'the whole batch colored into the line')
  const ideasNow = JSON.parse(readFileSync(join(root, '.superworker/ideas.json'), 'utf8'))
  assert.deepEqual(ideasNow.nodes[freshIds[1]].dependencies, [freshIds[0]], 'row depends_on wired the chain')
  assert.deepEqual(ideasNow.nodes[freshIds[2]].dependencies, [freshIds[1]])
  assert.equal(ideasNow.nodes[freshIds[0]].mode, 'checkpoint', 'row mode landed')
  assert.deepEqual(ideasNow.nodes[freshIds[2]].mode, 'auto')

  // 3. 编制节点意图和规格 through the helper word: exact bytes land under nodes/<id>/.
  const intentionText = '# 意图\n\n用户拍板的目标：把规划写面打通，读回一致。\n'
  const specText = '# 规格\n\n落点：唯一工具；完成判定：拓扑与就绪计划读回一致。\n'
  const docs = await mcpCall({ word: 'node', args: ['docs'], cwd: root, docs: { [freshIds[0]]: { intention: intentionText, spec: specText } } })
  assert.equal(docs.isError, false, docs.text)
  assert.match(docs.text, /node docs: wrote 2 document/)
  assert.equal(readFileSync(join(root, '.superworker', 'nodes', freshIds[0], 'intention.md'), 'utf8'), intentionText)
  assert.equal(readFileSync(join(root, '.superworker', 'nodes', freshIds[0], 'spec.md'), 'utf8'), specText)
  const search = await mcpCall({ word: 'dag', args: ['search', '完成判定', '--verbose'], cwd: root })
  assert.equal(search.isError, false, search.text)
  assert.ok(search.text.includes('Entry node'), `the spec body is searchable: ${search.text}`)

  // 4. 连边 through `dag depend` and 指定宿主及模型档位 through `config set` at the node layer.
  const dep = await mcpCall({ word: 'dag', args: ['depend', freshIds[2], '--on', freshIds[0]], cwd: root })
  assert.equal(dep.isError, false, dep.text)
  const select = await mcpCall({ word: 'config', args: ['set', 'model', 'zhipu/glm-5.3-flash', '--node', freshIds[1], '--host', 'dsh', '--effort', 'high'], cwd: root })
  assert.equal(select.isError, false, select.text)
  const got = await mcpCall({ word: 'config', args: ['get', 'model', '--node', freshIds[1]], cwd: root })
  assert.equal(got.isError, false, got.text)
  assert.match(got.text, /zhipu\/glm-5.3-flash/)
  assert.match(got.text, /high/)

  // 5. 读回拓扑与就绪计划: the dependent nodes are not picked before their upstream is done.
  const context = await mcpCall({ word: 'dag', args: ['context', freshIds[2]], cwd: root })
  assert.equal(context.isError, false, context.text)
  assert.ok(context.text.includes(freshIds[0]) && context.text.includes(freshIds[1]), 'the upstream chain reads back')
  const planJson = await mcpCall({ word: 'plan', args: ['--cycle', 'route-p2', '--json'], cwd: root })
  assert.equal(planJson.isError, false, planJson.text)
  const plan = leadingJson(planJson.text)
  assert.equal(plan.action, 'open_node')
  assert.equal(plan.node_id, freshIds[0], 'the entry node is the only ready pick')
  assert.deepEqual(plan.nodes, [freshIds[0]], 'a node with unmet dependencies is never prematurely ready')

  // 6. 主树与关联工作树看见同一份台账: a write through the linked worktree lands in the main tree.
  const wtCreated = await mcpCall({ word: 'cycle', args: ['create', 'wt-p2', '--title', 'Written through the worktree'], cwd: worktreeRoot })
  assert.equal(wtCreated.isError, false, wtCreated.text)
  const mainState = JSON.parse(readFileSync(join(dirname(worktreeRoot), 'wt-main', '.superworker', 'state.json'), 'utf8'))
  assert.ok(mainState.cycles.some((cycle) => cycle.id === 'wt-p2'), 'the cycle landed in the main-tree ledger')
  assert.equal(existsSync(join(worktreeRoot, '.superworker')), false, 'the linked worktree itself carries no ledger')

  // 7. 规划写入不碰执行面: nothing claimed, no launch material, the sample line untouched.
  assert.equal(existsSync(join(root, '.superworker/meta/launch')), false)
  assert.equal(existsSync(join(root, '.superworker/meta/dispatching')), false)
  assert.deepEqual(stateNow().cycles.find((cycle) => cycle.id === 'route-p2').holding, [])
  assert.deepEqual(stateNow().cycles.find((cycle) => cycle.id === 'demo').holding, [])
  assert.deepEqual(stateNow().cycles.find((cycle) => cycle.id === 'demo').path.length, 0)
})

test('planning-write refusals: bad targets, invalid batches and the home layer change nothing', async () => {
  const root = join(base, 'plan-refuse')
  const sample = await createSampleWorkspace({ root, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: isoHome, claimed: false })
  // A delivered node is fabrication for the gate: its planning documents are history.
  const ideasPath = join(root, '.superworker/ideas.json')
  const ideas = JSON.parse(readFileSync(ideasPath, 'utf8'))
  ideas.nodes[sample.alphaId].status = 'completed'
  writeFileSync(ideasPath, `${JSON.stringify(ideas, null, 2)}\n`)
  // The batch fixtures the refusal cases feed on exist before the baseline: only refused calls
  // may run afterwards, so the tree must stay byte-identical from here on.
  mkdirSync(join(root, '.superworker', 'meta', 'batch'), { recursive: true })
  writeFileSync(join(root, '.superworker', 'meta', 'batch', 'ghost-line.json'), JSON.stringify([{ title: 'Ghost row' }]))
  writeFileSync(join(root, '.superworker', 'meta', 'batch', 'bad-row.json'), JSON.stringify([{ title: 'Bad row', sneak: true }]))
  writeFileSync(join(root, '.superworker', 'meta', 'batch', 'bad-dep.json'), JSON.stringify([{ title: 'Bad dep', depends_on: ['ghost-ref'] }]))
  writeFileSync(join(base, 'outside-batch.json'), JSON.stringify([{ title: 'Outside row' }]))
  const before = snapshotTree(root)

  const cases = [
    ['config set --global writes the home', { word: 'config', args: ['set', 'parallel', '2', '--global'], cwd: root }, /--global.*user home|user home/],
    ['a batch naming an unknown line refuses whole', { word: 'dag', args: ['add', '--from-file', join(root, '.superworker', 'meta', 'batch', 'ghost-line.json'), '--cycle', 'ghost'], cwd: root }, null],
    ['a batch row with an unknown field refuses whole', { word: 'dag', args: ['add', '--from-file', join(root, '.superworker', 'meta', 'batch', 'bad-row.json')], cwd: root }, null],
    ['a batch row naming an unknown dependency refuses whole', { word: 'dag', args: ['add', '--from-file', join(root, '.superworker', 'meta', 'batch', 'bad-dep.json')], cwd: root }, null],
    ['a batch fed from outside the workspace is refused by the entry', { word: 'dag', args: ['add', '--from-file', join(base, 'outside-batch.json'), '--cycle', 'demo'], cwd: root }, /--from-file/],
    ['cycle create duplicates refuse', { word: 'cycle', args: ['create', 'demo'], cwd: root }, null],
    ['node docs on an unknown id refuses the whole call', { word: 'node', args: ['docs'], cwd: root, docs: { deadbeef: { spec: 'x' } } }, /not on this workspace|Nothing was written/],
    ['node docs on a delivered node refuses', { word: 'node', args: ['docs'], cwd: root, docs: { [sample.alphaId]: { spec: 'rewrite' } } }, /already delivered/],
    ['node docs without a payload refuses', { word: 'node', args: ['docs'], cwd: root }, /docs/],
  ]
  for (const [label, args, pattern] of cases) {
    const result = await mcpCall(args)
    assert.equal(result.isError, true, `${label} must fail: ${result.text}`)
    if (pattern !== null) assert.match(result.text, pattern, label)
  }
  // A node docs call naming the held node of the claimed sample refuses on the same gate.
  const held = await mcpCall({ word: 'node', args: ['docs'], cwd: ws.root, docs: { [wsHeldId]: { spec: 'rewrite under the worker' } } })
  assert.equal(held.isError, true, held.text)
  assert.match(held.text, /held by cycle/)
  assert.deepEqual(snapshotTree(ws.root), baseline.ws, 'the refused node docs call left the claimed sample byte-identical')

  const after = JSON.parse(readFileSync(ideasPath, 'utf8'))
  assert.equal(Object.keys(after.nodes).length, Object.keys(ideas.nodes).length, 'no refused call created a node')
  delete after.nodes[sample.alphaId].status
  const ideasBefore = JSON.parse(JSON.stringify(ideas))
  delete ideasBefore.nodes[sample.alphaId].status
  assert.deepEqual(after, ideasBefore, 'the graph record is unchanged apart from the fabricated status')
  assert.deepEqual(snapshotTree(root), before, 'every refused planning write left the sample byte-identical')
})

test('linked worktree queries resolve to the main-tree records', async () => {
  await expectParity('worktree dag list', ['dag', 'list'], { word: 'dag', args: ['list'], cwd: worktreeRoot }, worktreeRoot)
  const listing = await mcpCall({ word: 'dag', args: ['list'], cwd: worktreeRoot })
  assert.match(listing.text, /Alpha sample node/, 'the linked worktree reads the main tree graph')
  await expectParity('worktree plan', ['plan'], { word: 'plan', cwd: worktreeRoot }, worktreeRoot)
  // The preflight reads the same main-tree records through the linked root: resolveConfig and
  // cycleHost must land on the main tree the worktree links to, so the report carries the main
  // tree's own nodes under their resolved hosts — a root left unresolved would find no demo
  // cycle at all.
  await expectParity('worktree cycle preflight', ['cycle', 'preflight', 'demo'], { word: 'cycle', args: ['preflight', 'demo'], cwd: worktreeRoot }, worktreeRoot)
  const worktreePreflight = await mcpCall({ word: 'cycle', args: ['preflight', 'demo', '--json'], cwd: worktreeRoot })
  const worktreeReport = leadingJson(worktreePreflight.text)
  const mainNodeIds = stateOf(join(dirname(worktreeRoot), 'wt-main')).cycles.find((cycle) => cycle.id === 'demo').nodes
  assert.equal(worktreeReport.cycle, 'demo', 'the linked worktree resolves the main tree cycle')
  assert.equal(worktreeReport.hosts.length, 1, 'the main tree sample resolves one host group through the linked root')
  assert.equal(worktreeReport.hosts[0].host, 'codex', 'unconfigured nodes fall back to the driving host, read from the main tree')
  assert.deepEqual([...worktreeReport.hosts[0].nodes].sort(), [...mainNodeIds].sort(), 'the preflight names the main-tree nodes, not a worktree-local set')
})

test('a spawned plugin process answers discovery and rehearsal through the same fixture doors', async () => {
  spawnedClient = new McpClient({ env: fixtureEnv })
  await spawnedClient.initialize()
  const listing = await spawnedClient.callTool({ word: 'hosts', cwd: ws.root })
  assert.equal(listing.isError, false, listing.text)
  for (const host of ['dsh', 'antigravity', 'future-harness', 'codex']) {
    assert.ok(listing.text.includes(host), `spawned process lists ${host}`)
  }
  const targeted = await spawnedClient.callTool({ word: 'hosts', args: ['--models', 'dsh'], cwd: ws.root })
  assert.equal(targeted.isError, false, targeted.text)
  assert.match(targeted.text, /zhipu\/glm-5.3-flash/)
  assert.match(targeted.text, /complete: true/)
  const rehearsal = await spawnedClient.callTool({ word: 'dispatch', args: ['demo', '--dry-run'], cwd: ws.root })
  assert.equal(rehearsal.isError, false, rehearsal.text)
  assert.match(rehearsal.text, /dry run: nothing was opened, nothing was written/)
  const realDispatch = await spawnedClient.callTool({ word: 'dispatch', args: ['demo'], cwd: ws.root })
  assert.equal(realDispatch.isError, true)
  assert.match(realDispatch.text, /only the no-side-effect rehearsal `dispatch <cycle> --dry-run` is exposed/)

  const tokenAlphabet = ['d'.repeat(32), 'a'.repeat(32), 'f'.repeat(32), 'c'.repeat(32), 'x'.repeat(32)]
  for (const token of tokenAlphabet) {
    for (const answer of [listing, targeted, rehearsal, realDispatch]) {
      assert.equal(answer.text.includes(token), false, 'no door token may ever appear in a spawned-process answer')
    }
  }
})

test('every planning call leaves the ledgers, doors, home and claims byte-identical', async () => {
  assert.deepEqual(snapshotTree(ws.root), baseline.ws, 'the claimed sample must remain byte-identical')
  assert.deepEqual(snapshotTree(unclaimed.root), baseline.unclaimed, 'the unclaimed sample must remain byte-identical')
  assert.deepEqual(snapshotTree(ticketed.root), baseline.ticketed, 'the ticketed sample must remain byte-identical')
  assert.deepEqual(snapshotTree(worktreeRoot), baseline.worktree, 'the linked worktree must remain byte-identical')
  assert.deepEqual(snapshotTree(unifiedDoorsDir), doorSnapshots.unified, 'the unified doors directory must remain untouched')
  assert.deepEqual(snapshotTree(dshDoorsDir), doorSnapshots.dsh, 'the legacy DSH doors directory must remain untouched')
  assert.deepEqual(snapshotTree(isoHome), doorSnapshots.home, 'the isolated home must receive no sidecar, queue or placeholder writes')
  assert.deepEqual(heldIdsOf(ws.root), baseline.holds.ws, 'claims must not move')
  assert.deepEqual(heldIdsOf(unclaimed.root), baseline.holds.unclaimed, 'unclaimed must stay unclaimed')
  assert.deepEqual(heldIdsOf(ticketed.root), baseline.holds.ticketed, 'the ticketed claim must not move')
  for (const root of [ws.root, unclaimed.root, ticketed.root]) {
    assert.equal(existsSync(join(root, '.superworker/meta/launch')), false, 'no launch material may be landed')
    assert.equal(existsSync(join(root, '.superworker/meta/dispatching')), false, 'no dispatch placeholder may be landed')
    assert.equal(stateOf(root).cycles.find((cycle) => cycle.id === 'demo').path.length, 0, 'no path step may be written')
  }
  // The canary discovery record is a valid door candidate, so discovery may have knocked /health
  // on it — but nothing else: no /models, no POST, no forwarding.
  assert.ok(canaryRequests.every((request) => request.method === 'GET' && request.url === '/health'),
    `the canary may only ever see GET /health, saw: ${JSON.stringify(canaryRequests)}`)
  for (const text of capturedTexts) {
    // The readiness wording names the *requirement* ("no session opened yet" — the eligibility
    // the real dispatch runs through) and the entry's refusal/planning wording is negated
    // ("no session was opened"); neither is a claim, so strip both before the claim tripwire,
    // which keeps catching answers that assert a session actually opened.
    const claimText = text.replace(/no session opened yet/gi, '').replace(/no session was opened/gi, '')
    assert.doesNotMatch(claimText, /opened [^.\n]*session|session [^.\n]*opened/i, 'no answer may claim a session was opened')
  }
  for (const token of ['d'.repeat(32), 'a'.repeat(32), 'f'.repeat(32), 'c'.repeat(32), 'x'.repeat(32), 's'.repeat(32)]) {
    for (const text of capturedTexts) {
      assert.equal(text.includes(token), false, 'no door token may ever appear in any answer')
    }
  }
})
