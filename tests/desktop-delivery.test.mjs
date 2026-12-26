/**
 * Fast tier: the desktop delivery through the entry, against the in-process fake app-server.
 * Locks the two-step gate decisions and the scoped close-out without spawning anything:
 *
 * - create: strict creation parameters, the broadcast observation, the delivery record (token
 *   hash only, never the token), and provable-nothing refusals (unselected model/effort,
 *   workspace association, no desktop project, second record);
 * - send: no model request without the visible confirmation (`--visible`) and the broadcast,
 *   target-drift refusal (the user spoke first — read-only ownership stays undecided), exactly
 *   one turn carrying the engine prompt + the delivery token + the explicit skill element, the
 *   record's hash swapped only with the send, already-sent idempotence, and the honest unknown
 *   when the submission is lost (never resent);
 * - close-out: `handoff`/`settle` refuse without the delivery credential, with a wrong token,
 *   for another node or another cycle; with the token the engine settles once and the record
 *   says so; a smuggled credential on any other line is refused.
 *
 * The executing host here is the entry handler itself presenting the token the dispatched turn
 * carried — the full-tier lab and the isolated acceptance drive the same words from a real
 * dispatched chat instead.
 */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSampleWorkspace, loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'
import { createFakeCodexFixture, fakeModel } from './helpers/codex-fixture.mjs'
import { createHostsProbe } from '../mcp/hosts-probe.mjs'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'
import { createFakeAppServer, fakeModel as fakeDesktopModel, fakeProject, fakeSkill } from './desktop/helpers/fake-app-server.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import {
  buildDeliveryTurnText, deliveryRecordPathOf, deliveryThreadName, gitMainRootOf,
  readDeliveryRecord, verifyDeliveryToken,
} from '../mcp/desktop/executor.mjs'


const DESKTOP_CODEX_HOME = join(tmpdir(), 'swd-delivery-home')
const SKILL_NAME = 'codex-superworker:sw-conduct'
const SKILL_PLUGIN = 'codex-superworker@superworker-local'

let base
let isoHome
let engine
let fakeCodex
let fakeCodexCwd

before(async () => {
  base = mkdtempSync(join(tmpdir(), 'sw-desktop-delivery-'))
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
  rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  try { rmSync(DESKTOP_CODEX_HOME, { recursive: true, force: true, maxRetries: 3 }) } catch { /* temp best effort */ }
})

function probeFor(home, doorsDir) {
  const env = { ...process.env, ...fakeCodex.env, HOME: home, USERPROFILE: home }
  for (const key of ['SW_DSH_DOOR_FILE', 'SW_DSH_DOORS_DIR', 'SW_DOORS_DIR', 'SW_SIDECAR_DISCOVERY_FILE', 'SW_SIDECAR_DATA_DIR', 'PLUGIN_DATA', 'SW_MCP_VENDOR_ROOT', 'CODEX_HOME']) delete env[key]
  env.SW_DSH_DOORS_DIR = doorsDir
  return createHostsProbe({ env, readCodexCwd: fakeCodexCwd })
}

async function fixtureRun(argv, root, home) {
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

const countRequests = (server, method) => server.server.received.filter((msg) => msg.method === method).length

/** One rig: temp git workspace with a claimed sample, a fake shared app-server whose project
 * holds the workspace, the installed conductor skill, and the serving catalog. `desktop.connect`
 * hands the executor a real session over the fake server's shared transport. */
async function rig(t, { name, selectModel = true, model = 'gpt-6-luna', effort = 'low' } = {}) {
  const root = join(base, name)
  const home = join(base, `${name}-home`)
  mkdirSync(home, { recursive: true })
  const ws = await createSampleWorkspace({
    root, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home, claimed: true,
  })
  const heldId = JSON.parse(readFileSync(join(root, '.superworker/state.json'), 'utf8'))
    .cycles.find((cycle) => cycle.id === 'demo').holding[0].id
  await fixtureRun(['config', 'set', 'host', 'codex', '--node', heldId], root, home)
  if (selectModel) {
    await fixtureRun(['config', 'set', 'model', model, '--host', 'codex', '--effort', effort, '--node', heldId], root, home)
  }
  const skillPath = join(root, 'skill-body.md')
  writeFileSync(skillPath, '---\nname: conductor\n---\n\nconductor skill body\n', 'utf8')
  const server = createFakeAppServer({
    codexHome: DESKTOP_CODEX_HOME,
    projects: [fakeProject({ id: 'proj-main', name: 'Main', roots: [root] })],
    models: [fakeDesktopModel({ id: 'gpt-6-luna', efforts: ['low', 'medium'] })],
    skillsByCwd: { [root]: [fakeSkill({ name: SKILL_NAME, path: skillPath, pluginId: SKILL_PLUGIN })] },
  })
  const handler = createMcpHandler({
    homeDir: home,
    hostsProbe: probeFor(home, join(base, `${name}-doors`)),
    language: 'zh',
    desktop: {
      connect: async () => connectDesktopSession({
        transport: server.createTransport({ kind: 'proxy', shared: true }),
        clientName: 'desktop-delivery-test',
        expectedCodexHome: DESKTOP_CODEX_HOME,
      }),
    },
  })
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    rmSync(join(base, `${name}-doors`), { recursive: true, force: true, maxRetries: 3 })
  })
  return { root, home, heldId, server, handler, skillPath }
}

test('ordinary plugin refuses a desktop launch before claim, even with a workspace binding and socket variable', async t => {
  const { root, home, heldId } = await rig(t, { name: 'ordinary' })
  const handler = createMcpHandler({
    homeDir: home, hostsProbe: probeFor(home, join(base, 'ordinary-doors')),
    desktop: { env: { SW_DESKTOP_SOCK: join(root, 'stray.sock') } },
  })
  const path = join(root, '.superworker', 'state.json')
  const before = readFileSync(path)
  mkdirSync(join(root, 'mcp'))
  writeFileSync(join(root, 'mcp', 'desktop-binding.json'), JSON.stringify({ stateRoot: root, exe: process.execPath, codexHome: home }))
  const result = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(result.isError, true)
  assert.match(result.text, /desktop-dispatch-refused not-installed/)
  assert.deepEqual(readFileSync(path), before)
  assert.equal(readDeliveryRecord(root, heldId), null)
})

test('create: strict parameters, broadcast observed, record on disk with a token hash only, no model request', async (t) => {
  const { root, heldId, server, handler } = await rig(t, { name: 'create-happy' })
  const created = await call(handler, { word: 'dispatch', args: ['demo', '--json'], cwd: root, authorize: { node: heldId } })
  assert.equal(created.isError, false, created.text)
  assert.match(created.text, /"action": "opened"/)
  assert.match(created.text, /"status": "created-pending-visible"/)
  assert.match(created.text, /no model request has been made/)
  const threadIds = [...server.server.threads.keys()]
  assert.equal(threadIds.length, 1, 'exactly one chat was created')
  const thread = server.threadState(threadIds[0])
  const startedCall = server.server.received.find((msg) => msg.method === 'thread/start')
  assert.equal(startedCall.params.approvalPolicy, 'on-request')
  assert.equal(startedCall.params.approvalsReviewer, 'user')
  assert.equal(startedCall.params.ephemeral, false)
  assert.equal(startedCall.params.allowProviderModelFallback, false)
  assert.equal(startedCall.params.sandbox, undefined)
  assert.equal(startedCall.params.permissions, ':workspace')
  assert.equal(startedCall.params.config.model_reasoning_effort, 'low')
  assert.equal(thread.model, 'gpt-6-luna')
  assert.equal(thread.name, deliveryThreadName(heldId, ''))
  assert.equal(countRequests(server, 'turn/start'), 0, 'no model request at create time')
  const record = readDeliveryRecord(root, heldId)
  assert.equal(record.status, 'created-pending-visible')
  assert.equal(record.broadcastObserved, true, 'the fake service broadcast creation and naming to the same-service connection')
  assert.equal(record.threadId, threadIds[0])
  assert.equal(record.cycle, 'demo')
  assert.equal(record.skill.name, SKILL_NAME)
  assert.match(record.tokenHash, /^[0-9a-f]{64}$/)
  assert.equal(readFileSync(deliveryRecordPathOf(root, heldId), 'utf8').includes(record.tokenHash.slice(0, 8)), true)
  // The second same-line call reads pending_visible and never touches the chat.
  const again = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(again.isError, false, again.text)
  assert.match(again.text, /pending visible confirmation/)
  assert.match(again.text, /--visible/)
  assert.equal(countRequests(server, 'turn/start'), 0, 'still no model request without the confirmation')
})

test('release requires an exact unsent delivery, consent and a paused line, including after external retry --drop', async t => {
  const { root, home, heldId: node, server, handler } = await rig(t, { name: 'release-pending' })
  const cycle = 'demo'
  const authorize = { node }
  const run = (id, extra = {}) => call(handler, { word: 'release-pending', args: [cycle, node, id], cwd: root, ...extra })
  const create = () => call(handler, { word: 'dispatch', args: [cycle, '--json'], cwd: root, authorize })
  assert.equal((await create()).isError, false)
  const path = deliveryRecordPathOf(root, node)
  const record = { ...readDeliveryRecord(root, node), broadcastObserved: false }
  const write = patch => writeFileSync(path, JSON.stringify({ ...record, ...patch }))
  const { dispatchId } = record
  write({})
  assert.equal(verifyDeliveryToken(record, 'pending:' + dispatchId), false)
  assert.equal((await run('--preview', { authorize })).isError, true)
  assert.equal((await run(dispatchId)).isError, true)
  assert.equal((await run(dispatchId, { authorize: { node: 'other' } })).isError, true)
  assert.equal((await run(dispatchId, { authorize, help: true })).isError, true)
  assert.match((await run(dispatchId, { authorize })).text, /pause this cycle/)
  await fixtureRun(['cycle', 'pause', cycle], root, home)
  assert.match((await run('desktop-0-aaaaaaaa', { authorize })).text, /delivery-changed/)
  for (const patch of [{ status: 'sent' }, { status: 'unknown' }, { turnId: 'sent' }, { prompt: 'queued' },
    { tokenHash: 'a'.repeat(64) }, { unknownAt: 'yesterday' }, { ticketFiledAt: 'today' }, { settled: true }]) {
    write(patch)
    assert.match((await run(dispatchId, { authorize })).text, /not-unsent/)
    assert.deepEqual(readDeliveryRecord(root, node), { ...record, ...patch })
  }
  write({})
  const handle = engine.open(root, { homeDir: home })
  assert.deepEqual(await handle.conductor.startedHolding({ cycle }), [node])
  await fixtureRun(['cycle', 'retry', cycle, node, '--drop'], root, home)
  assert.deepEqual(await handle.conductor.startedHolding({ cycle }), [])
  await engine.recordRelayFault(root, { cycle, node, code: 'dsh-dispatch-unknown', source: 'advance', host: 'dsh' })
  assert.match((await run(dispatchId, { authorize })).text, /separate uncertain dispatch/)
  assert.equal((await engine.readRelayFaults(root))[node].code, 'dsh-dispatch-unknown')
  await engine.clearRelayFault(root, node)
  const result = await run(dispatchId, { authorize })
  assert.equal(result.isError, false, result.text)
  assert.equal(readDeliveryRecord(root, node), null)
  assert.deepEqual(JSON.parse(readFileSync(JSON.parse(result.text).archive, 'utf8')), record)
  assert.equal((await handle.ledger.cycles.show(cycle)).paused, true)
  await fixtureRun(['cycle', 'resume', cycle], root, home)
  const obsolete = await call(handler, { word: 'dispatch', args: [cycle, '--visible'], cwd: root, authorize })
  assert.equal(obsolete.isError, true)
  assert.equal(countRequests(server, 'thread/start'), 1)
  assert.equal((await create()).isError, false)
  assert.equal(countRequests(server, 'thread/start'), 2)
  assert.equal(countRequests(server, 'turn/start'), 0)
  assert.match((await run(dispatchId, { authorize })).text, /delivery-changed/)
})

for (const conflict of ['dispatching', 'handoff']) {
  test('release preserves an active ' + conflict + ' and the start marker', async t => {
    const { root, home, heldId: node, handler } = await rig(t, { name: 'release-' + conflict })
    const cycle = 'demo'
    const authorize = { node }
    assert.equal((await call(handler, { word: 'dispatch', args: [cycle], cwd: root, authorize })).isError, false)
    const record = { ...readDeliveryRecord(root, node), broadcastObserved: false }
    writeFileSync(deliveryRecordPathOf(root, node), JSON.stringify(record))
    const marker = join(root, '.superworker', 'meta', 'launch', cycle, node, 'dispatching')
    if (conflict === 'dispatching') writeFileSync(marker, 'in progress')
    else await fixtureRun(['handoff', cycle, node, 'completed', '-s', 'already filed', '-o',
      '{"deliverable":"fix","acceptance":"test passes","touched":"test file"}'], root, home)
    await fixtureRun(['cycle', 'pause', cycle], root, home)
    const released = await call(handler, { word: 'release-pending', args: [cycle, node, record.dispatchId], cwd: root, authorize })
    assert.equal(released.isError, true, released.text)
    assert.match(released.text, /no handoff or in-flight dispatch/)
    const handle = engine.open(root, { homeDir: home })
    assert.deepEqual(await handle.conductor.startedHolding({ cycle }), [node])
    assert.deepEqual(readDeliveryRecord(root, node), record)
    if (conflict === 'dispatching') assert.equal(readFileSync(marker, 'utf8'), 'in progress')
    else assert.equal((await handle.ledger.cycles.standing(cycle, node)).signal.summary, 'already filed')
  })
}

test('create refusals are provable: unselected model, workspace association, no desktop project', async (t) => {
  const { root, heldId, server, handler } = await rig(t, { name: 'create-refused', selectModel: false })
  const noSelection = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(noSelection.isError, true)
  assert.match(noSelection.text, /desktop-dispatch-refused selection-required/)
  assert.equal(server.server.threads.size, 0, 'nothing was created')
  // With the selection in place the same rig reaches the desktop project gate.
  await fixtureRun(['config', 'set', 'model', 'gpt-6-luna', '--host', 'codex', '--effort', 'low', '--node', heldId], root, join(base, 'create-refused-home'))

  // A git checkout the desktop project list does not hold: the project gate refuses before any
  // creation. And a chat directory that is neither the ledger root nor a linked worktree of it
  // (the threadCwd seam aimed elsewhere) is caught by the association gate.
  const noProjectServer = createFakeAppServer({
    codexHome: DESKTOP_CODEX_HOME,
    projects: [],
    models: [fakeDesktopModel({ id: 'gpt-6-luna', efforts: ['low'] })],
  })
  const noProjectHandler = createMcpHandler({
    homeDir: join(base, 'create-refused-home2'),
    language: 'zh',
    desktop: {
      connect: async () => connectDesktopSession({
        transport: noProjectServer.createTransport({ kind: 'proxy', shared: true }),
        clientName: 'desktop-delivery-test-2',
        expectedCodexHome: DESKTOP_CODEX_HOME,
      }),
    },
  })
  const noProject = await call(noProjectHandler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(noProject.isError, true)
  assert.match(noProject.text, /desktop-dispatch-refused no-project/)

  const plain = join(base, 'create-refused-plain')
  mkdirSync(plain, { recursive: true })
  const plainHome = join(base, 'create-refused-plain-home')
  const mismatchHandler = createMcpHandler({
    homeDir: join(base, 'create-refused-home'),
    language: 'zh',
    desktop: {
      threadCwd: plain,
      connect: async () => connectDesktopSession({
        transport: server.createTransport({ kind: 'proxy', shared: true }),
        clientName: 'desktop-delivery-test-3',
        expectedCodexHome: DESKTOP_CODEX_HOME,
      }),
    },
  })
  const plainCall = await call(mismatchHandler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(plainCall.isError, true)
  assert.match(plainCall.text, /desktop-dispatch-refused workspace-association/)
  rmSync(plainHome, { recursive: true, force: true, maxRetries: 3 })
  rmSync(plain, { recursive: true, force: true, maxRetries: 3 })
})

test('send: no model request without --visible; drift refuses and leaves ownership to read-only checks; happy send carries prompt+token+skill exactly once', async (t) => {
  const { root, heldId, server, handler } = await rig(t, { name: 'send-gates' })
  const created = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(created.isError, false, created.text)
  const threadId = [...server.server.threads.keys()][0]
  const recordPath = deliveryRecordPathOf(root, heldId)

  // Send without the visible confirmation: a pending reading, the chat stays untouched.
  const noVisible = await call(handler, { word: 'dispatch', args: ['demo', '--json'], cwd: root, authorize: { node: heldId } })
  assert.equal(noVisible.isError, false, 'pending-visible is a reading, not an error')
  assert.match(noVisible.text, /"action": "pending_visible"/)
  assert.equal(countRequests(server, 'turn/start'), 0)

  // The broadcast flag is the service-level precondition; without it the gate stays closed.
  const record = JSON.parse(readFileSync(recordPath, 'utf8'))
  writeFileSync(recordPath, `${JSON.stringify({ ...record, broadcastObserved: false }, null, 2)}\n`, 'utf8')
  const unbroadcast = await call(handler, { word: 'dispatch', args: ['demo', '--visible'], cwd: root, authorize: { node: heldId } })
  assert.equal(unbroadcast.isError, true)
  assert.match(unbroadcast.text, /desktop-dispatch-refused broadcast-unconfirmed/)
  writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')

  // The user spoke first: the target drifted, so the gate refuses and the record stays pending —
  // read-only ownership (whose input started that turn) is not the entry's to decide.
  const userSession = await connectDesktopSession({
    transport: server.createTransport({ kind: 'proxy', shared: true }),
    clientName: 'user-first',
    expectedCodexHome: DESKTOP_CODEX_HOME,
  })
  const userTurn = await userSession.call('turn/start', { threadId, input: [{ type: 'text', text: 'user spoke first', text_elements: [] }] })
  userSession.close()
  assert.equal(typeof userTurn?.turn?.id, 'string')
  const drifted = await call(handler, { word: 'dispatch', args: ['demo', '--visible'], cwd: root, authorize: { node: heldId } })
  assert.equal(drifted.isError, true)
  assert.match(drifted.text, /desktop-dispatch-refused target-changed/)
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).status, 'created-pending-visible', 'the record stays pending; nothing was sent')
  const turnsAfterDrift = server.threadState(threadId).turns
  assert.equal(turnsAfterDrift.length, 1, 'only the user turn exists; nothing was queued or resent')
  assert.equal(JSON.stringify(turnsAfterDrift[0].input).includes('delivery token'), false, 'the drifted turn is not ours')

  // Restore the fresh state (drop the user turn) and send with the confirmation.
  server.server.threads.get(threadId).turns = []
  server.server.threads.get(threadId).status = { type: 'idle' }
  const sent = await call(handler, { word: 'dispatch', args: ['demo', '--visible', '--json'], cwd: root, authorize: { node: heldId } })
  assert.equal(sent.isError, false, sent.text)
  assert.match(sent.text, /"action": "sent"/)
  assert.match(sent.text, /"turn_id": "turn-1"/)
  assert.equal(countRequests(server, 'turn/start'), 2, 'exactly one more turn/start (the delivery send)')
  const sentParams = server.server.received.filter(msg => msg.method === 'turn/start').at(-1).params
  assert.equal(sentParams.permissions, ':workspace')
  assert.equal(sentParams.approvalPolicy, 'on-request')
  assert.equal(sentParams.approvalsReviewer, 'user')
  const turn = server.threadState(threadId).turns[0]
  const inputText = JSON.stringify(turn.input)
  assert.ok(inputText.includes('/sw-conduct'), 'the engine launch prompt rides verbatim')
  assert.match(inputText, /delivery token: [0-9a-f]{48}/)
  assert.ok(inputText.includes(SKILL_NAME), 'the explicit skill element rides the single turn')
  assert.ok(inputText.includes('skill-body.md'), 'the skill element resolves to the installed file')
  const sentRecord = JSON.parse(readFileSync(recordPath, 'utf8'))
  assert.equal(sentRecord.status, 'sent')
  assert.equal(sentRecord.turnId, 'turn-1')
  const tokenMatch = /delivery token: ([0-9a-f]{48})/.exec(inputText)
  assert.notEqual(tokenMatch, null)
  assert.equal(verifyDeliveryToken(sentRecord, tokenMatch[1]), true, 'the record hash matches the token the prompt carries')

  // A second send answers already-sent and starts nothing.
  const resend = await call(handler, { word: 'dispatch', args: ['demo', '--visible'], cwd: root, authorize: { node: heldId } })
  assert.equal(resend.isError, false, resend.text)
  assert.match(resend.text, /already sent|already_sent/)
  assert.equal(countRequests(server, 'turn/start'), 2, 'no second send, no resend')
})

test('send: a lost submission receipt stays unknown, never resent, and the in-flight token hash lands in the record', async (t) => {
  const { root, heldId, server, handler } = await rig(t, { name: 'send-unknown' })
  const created = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(created.isError, false, created.text)
  // The service dies mid-request exactly when turn/start arrives.
  server.server.dropMethods.add('turn/start')
  const lost = await call(handler, { word: 'dispatch', args: ['demo', '--visible'], cwd: root, authorize: { node: heldId } })
  server.server.dropMethods.delete('turn/start')
  assert.equal(lost.isError, true)
  assert.match(lost.text, /dispatch outcome UNKNOWN/)
  assert.match(lost.text, /desktop-dispatch-unknown/)
  const record = JSON.parse(readFileSync(deliveryRecordPathOf(root, heldId), 'utf8'))
  assert.equal(record.status, 'unknown')
  assert.equal(verifyDeliveryToken(record, 'x'.repeat(48)), false, 'the record carries the in-flight hash, not the placeholder')
  // The entry never resends: the next same-line call reads the pending check, not a new turn.
  const again = await call(handler, { word: 'dispatch', args: ['demo', '--visible'], cwd: root, authorize: { node: heldId } })
  assert.equal(again.isError, true)
  assert.match(again.text, /pending check/)
  assert.equal(countRequests(server, 'turn/start'), 1, 'nothing was resent')
})

test('close-out: handoff and settle answer only behind the delivery credential of the delivered node', async (t) => {
  const { root, heldId, server, handler } = await rig(t, { name: 'close-out' })
  const otherId = Object.keys(JSON.parse(readFileSync(join(root, '.superworker/ideas.json'), 'utf8')).nodes)
    .find((id) => id !== heldId)
  const created = await call(handler, { word: 'dispatch', args: ['demo'], cwd: root, authorize: { node: heldId } })
  assert.equal(created.isError, false, created.text)
  const sent = await call(handler, { word: 'dispatch', args: ['demo', '--visible'], cwd: root, authorize: { node: heldId } })
  assert.equal(sent.isError, false, sent.text)
  const turnInput = JSON.stringify(server.threadState([...server.server.threads.keys()][0]).turns[0].input)
  const token = /delivery token: ([0-9a-f]{48})/.exec(turnInput)[1]

  // Without the credential: refused (the planning surface settles nothing on its own).
  const noToken = await call(handler, { word: 'settle', args: [heldId, '--json'], cwd: root })
  assert.equal(noToken.isError, true)
  assert.match(noToken.text, /Refused by the Codex SuperWorker planning entry/)
  assert.match(noToken.text, /delivery credential/)
  // Wrong token: refused.
  const wrongToken = await call(handler, { word: 'settle', args: [heldId, '--json'], cwd: root, delivery: { token: 'a'.repeat(48) } })
  assert.equal(wrongToken.isError, true)
  assert.match(wrongToken.text, /does not match the record/)
  // Another node (no record): refused — a chat cannot close out a node it was not given.
  const otherNode = await call(handler, { word: 'settle', args: [otherId, '--json'], cwd: root, delivery: { token } })
  assert.equal(otherNode.isError, true)
  assert.match(otherNode.text, /no desktop delivery record/)
  // Wrong cycle: refused.
  const wrongCycle = await call(handler, { word: 'settle', args: [heldId, '--cycle', 'other', '--json'], cwd: root, delivery: { token } })
  assert.equal(wrongCycle.isError, true)
  assert.match(wrongCycle.text, /names cycle "demo", not "other"/)
  // A smuggled credential on any other line: refused.
  const smuggled = await call(handler, { word: 'plan', args: ['--cycle', 'demo'], cwd: root, delivery: { token } })
  assert.equal(smuggled.isError, true)
  assert.match(smuggled.text, /smuggled delivery credential/)

  // settle before a ticket exists: the engine's own gate refuses and the entry relays it.
  const earlySettle = await call(handler, { word: 'settle', args: [heldId, '--json'], cwd: root, delivery: { token } })
  assert.equal(earlySettle.isError, true)
  assert.match(earlySettle.text, /nothing_to_settle|nothing was changed/i)

  // The executing chat's real close-out, in order: handoff, then settle — exactly once.
  const handoff = await call(handler, {
    word: 'handoff', args: ['demo', heldId, 'completed', '-s', 'fixed the failing test', '-o', '{"deliverable":"fix","acceptance":"test passes","touched":"test file"}'],
    cwd: root, delivery: { token },
  })
  assert.equal(handoff.isError, false, handoff.text)
  assert.match(handoff.text, /handoff accepted for node/)
  assert.equal(JSON.parse(readFileSync(deliveryRecordPathOf(root, heldId), 'utf8')).ticketFiledAt !== undefined, true)
  const settle = await call(handler, { word: 'settle', args: [heldId, '--json'], cwd: root, delivery: { token } })
  assert.equal(settle.isError, false, settle.text)
  assert.match(settle.text, /settle accepted for node/)
  assert.doesNotMatch(settle.text, /"action":"advance"/, 'a single local dispatch ends after settlement')
  const record = JSON.parse(readFileSync(deliveryRecordPathOf(root, heldId), 'utf8'))
  assert.equal(record.pipeline, false)
  assert.equal(record.settled, true)
  // The read-back: the node is completed on the graph; a second settlement is the engine's refusal.
  const readBack = await call(handler, { word: 'dag', args: ['info', heldId], cwd: root })
  assert.equal(readBack.isError, false)
  assert.match(readBack.text, /completed/)
  const doubleSettle = await call(handler, { word: 'settle', args: [heldId, '--json'], cwd: root, delivery: { token } })
  assert.equal(doubleSettle.isError, true)
  assert.match(doubleSettle.text, /cycle "demo" is not holding .*nothing to settle/i)
})

test('delivery primitives: turn text carries the engine prompt verbatim; node ids are safe segments; git main root resolves', async (t) => {
  const token = 'a'.repeat(48)
  const text = buildDeliveryTurnText({ prompt: '/sw-conduct n1 [pipeline]\n', dispatchId: 'desktop-x', token, cycle: 'demo', node: 'n1', workspaceRoot: 'C:/w' })
  assert.ok(text.startsWith('/sw-conduct n1 [pipeline]\n'), 'the engine prompt rides verbatim')
  assert.ok(text.includes(`delivery token: ${token}`))
  assert.ok(text.includes('Never dispatch, never advance, never relay'))
  assert.throws(() => buildDeliveryTurnText({ prompt: '', dispatchId: 'x', token: '', cycle: 'c', node: 'n', workspaceRoot: 'C:/w' }))
  const hashOf = (value) => createHash('sha256').update(value, 'utf8').digest('hex')
  assert.equal(verifyDeliveryToken({ tokenHash: hashOf(token) }, token), true)
  assert.equal(verifyDeliveryToken({ tokenHash: hashOf(token) }, 'b'.repeat(48)), false)
  assert.equal(verifyDeliveryToken(null, token), false)
  assert.equal(deliveryThreadName('0123456789abcdef', '  T  '), 'SuperWorker - T · 01234567')
  assert.equal(deliveryThreadName('short', '').length <= 200, true)
  assert.throws(() => deliveryRecordPathOf('C:/w', '../escape'), (error) => /usable node id|bad-node-id/.test(error.message))
  // git main root: repo root and worktree pointer, plus the refuses.
  const fxRoot = mkdtempSync(join(tmpdir(), 'swd-gitroot-'))
  try {
    const repo = join(fxRoot, 'repo')
    const wt = join(fxRoot, 'wt')
    mkdirSync(join(repo, '.git', 'worktrees', 'w1'), { recursive: true })
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'w1')}\n`, 'utf8')
    assert.deepEqual(gitMainRootOf(repo), { ok: true, repoRoot: repo, association: 'root' })
    const main = gitMainRootOf(wt)
    assert.equal(main.ok, true)
    assert.equal(main.repoRoot.toLowerCase(), repo.toLowerCase())
    assert.equal(main.association, 'worktree')
    const plain = join(fxRoot, 'plain')
    mkdirSync(plain, { recursive: true })
    assert.equal(gitMainRootOf(plain).ok, false)
  } finally {
    rmSync(fxRoot, { recursive: true, force: true, maxRetries: 3 })
  }
})
