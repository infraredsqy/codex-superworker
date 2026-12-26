/**
 * Two peers in isolated directories. The sender uses the bundled Core's real
 * dispatch transaction. Only the verified desktop connection is a test double.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { startCodexDoor } from '../../launcher/inbound-door.mjs'
import { createHostsProbe } from '../../mcp/hosts-probe.mjs'
import { createMcpHandler } from '../../mcp/superworker-mcp.mjs'
import { createDesktopExecutor, deliveryRecordPathOf, readDeliveryRecord } from '../../mcp/desktop/executor.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { createSampleWorkspace, loadEngine } from '../helpers/sample.mjs'
import { VENDOR_ROOT } from '../helpers/upstream.mjs'
import { createFakeAppServer, fakeModel, fakeProject, fakeSkill } from './helpers/fake-app-server.mjs'

const model = 'gpt-6-luna'
const effort = 'low'
const cycle = 'demo'

async function rig(t, { route = 'node', skipBroadcast = false } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-codex-inbound-')))
  const cwd = join(base, 'project')
  const homeDir = join(base, 'home')
  const doorsDir = join(base, 'doors')
  const file = join(doorsDir, 'codex-' + process.pid + '.json')
  const launchId = 'installed-desktop'
  const installation = { stateRoot: base, codexHome: homeDir, exe: process.execPath }
  const control = { epoch: 'connected', launchId, current: true, intercept: null, skipBroadcast }
  let door
  t.after(() => {
    door?.close()
    rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })
  const engine = await loadEngine(VENDOR_ROOT)
  const options = { homeDir, pluginsDir: join(VENDOR_ROOT, 'plugins'), packageRoot: VENDOR_ROOT, drivingHost: 'dsh' }
  await createSampleWorkspace({ ...options, root: cwd, coreDir: VENDOR_ROOT })
  const line = await engine.open(cwd, options).ledger.cycles.show(cycle)
  const node = line.holding[0].id
  const command = async argv => {
    const result = await engine.answer(argv, { root: cwd, ...options })
    assert.equal(result.code, 0, result.stderr)
  }
  if (route) await command(['config', 'set', 'host', 'codex', ...(route === 'node' ? ['--node', node] : ['--cycle', cycle])])
  await command(['config', 'set', 'model', model, '--host', 'codex', '--effort', effort, '--node', node])
  const skillPath = join(cwd, 'skill.md')
  writeFileSync(skillPath, '---\nname: conductor\n---\n\nconductor skill\n')
  const server = createFakeAppServer({
    codexHome: homeDir,
    projects: [fakeProject({ id: 'main', name: 'Main', roots: [cwd] })],
    models: [
      { ...fakeModel({ id: model, efforts: [effort, 'medium'] }), defaultReasoningEffort: effort },
      fakeModel({ id: 'hidden', hidden: true }),
    ],
    skillsByCwd: { [cwd]: [fakeSkill({ name: 'codex-superworker:sw-conduct', pluginId: 'codex-superworker@superworker-local', path: skillPath })] },
  })
  const session = () => {
    const transport = server.createTransport({ kind: 'proxy', shared: true })
    if (control.skipBroadcast) {
      const emit = transport._emitFromServer.bind(transport)
      transport._emitFromServer = message => {
        if (message.method !== 'thread/name/updated') emit(message)
      }
    }
    return connectDesktopSession({ transport, clientName: 'inbound-test', expectedCodexHome: homeDir })
  }
  const calls = []
  door = await startCodexDoor({
    installation, launchId, doorsDir, homeDir, epoch: () => control.epoch,
    connect: async options => {
      assert.equal(options.installation, installation)
      return { ok: true, identity: { launchId: control.launchId }, session: await session(), check: () => ({ ok: control.current }) }
    },
    executorFor: options => {
      assert.deepEqual(options, { workspaceRoot: cwd, expectedLaunchId: launchId, installation })
      const executor = createDesktopExecutor({ ...options, connect: session, broadcastTimeoutMs: 200 })
      return {
        async dispatch(request) {
          calls.push(request)
          if (control.intercept) await control.intercept(request)
          return executor.dispatch(request)
        },
      }
    },
  })
  const record = JSON.parse(readFileSync(file, 'utf8'))
  const url = 'http://' + record.address + ':' + record.port
  const send = async (path, body, token = record.token) => {
    const response = await fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(JSON.stringify(result).includes(record.token), false)
    assert.equal(result.protocolVersion, '1')
    assert.equal(result.host, 'codex')
    return result
  }
  const post = body => send('/open', body)
  const dispatch = callback => {
    const executor = {
      dispatch: ({ prompt, cycle, node, model, effort }) => callback({ cwd, prompt, cycle, node, model, effort }),
    }
    return engine.open(cwd, { ...options, executor }).conductor.dispatch({ cycle, node })
  }
  const launch = join(cwd, '.superworker', 'meta', 'launch', cycle, node)
  const body = { cwd, node, cycle, prompt: '/sw-conduct ' + node + ' [pipeline]\n', model, effort }
  return { cwd, node, launch, file, record, door, installation, launchId, send, post, dispatch, body, calls, control, command, server: server.server, homeDir, engine }
}

test('an unbound checkout cannot publish to the default user home and respects an isolated SW_DOORS_DIR', t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-codex-home-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict'
    import { existsSync } from 'node:fs'
    import { homedir } from 'node:os'
    import { join } from 'node:path'
    import { startCodexDoor } from '${new URL('../../launcher/inbound-door.mjs', import.meta.url).href}'
    assert.equal(homedir(), process.env.HOME)
    const options = { installation: { stateRoot: homedir(), codexHome: homedir(), exe: process.execPath }, launchId: 'test', epoch: () => null }
    await assert.rejects(startCodexDoor(options), /launcher binding/)
    assert.equal(existsSync(join(homedir(), '.superworker')), false)
    process.env.SW_DOORS_DIR = join(homedir(), 'lab')
    const door = await startCodexDoor(options)
    const path = join(process.env.SW_DOORS_DIR, 'codex-' + process.pid + '.json')
    assert.equal(existsSync(path), true)
    door.close()
    assert.equal(existsSync(path), false)
  `], {
    env: { ...process.env, HOME: base, USERPROFILE: base, SW_DOORS_DIR: '', SUPERWORKER_HOME_DIR: '' },
    windowsHide: true, encoding: 'utf8', timeout: 10000,
  })
  assert.equal(child.status, 0, child.stderr)
})

test('private Codex discovery, bearer auth and verified live model catalog', async t => {
  const { record, file, door, installation, launchId, send, control, server } = await rig(t)
  assert.equal(record.kind, 'superworker-door')
  assert.equal(record.protocolVersion, '1')
  assert.equal(record.host, 'codex')
  assert.equal(record.address, '127.0.0.1')
  assert.equal(record.pid, process.pid)
  assert.ok(Number.isFinite(Date.parse(record.startedAt)))
  assert.equal(Buffer.from(record.token, 'base64url').length, 32)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0)
  await assert.rejects(startCodexDoor({ installation, launchId, epoch: () => null, doorsDir: dirname(file) }), { code: 'EEXIST' })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, record.token)
  for (const path of ['/health', '/models', '/open']) {
    assert.equal((await send(path, undefined, 'wrong')).code, 'unauthorized')
  }
  assert.equal((await send('/health', {})).code, 'method_not_allowed')
  assert.equal((await send('/dispatch')).code, 'not_found')
  assert.deepEqual(await send('/health'), {
    ok: true, protocolVersion: '1', host: 'codex', pid: process.pid, capabilities: ['models'], requireExplicitModel: true,
  })
  const catalog = await send('/models')
  assert.equal(catalog.complete, true)
  assert.deepEqual(catalog.models, [{ id: model, label: model, efforts: [effort, 'medium'], defaultEffort: effort }])
  control.current = false
  assert.equal((await send('/models')).code, 'desktop_unavailable')
  control.current = true
  control.launchId = 'replaced'
  assert.equal((await send('/models')).code, 'desktop_unavailable')
  control.epoch = null
  assert.equal((await send('/health')).code, 'desktop_unavailable')
  assert.equal((await send('/open', {})).code, 'desktop_unavailable')
  assert.equal(server.threads.size, 0)
  door.close()
  assert.equal(existsSync(file), false)
})

test('Codex preflight requires a live desktop and exact model and effort for every target', async t => {
  const { file, node, control, server } = await rig(t)
  const probe = createHostsProbe({ env: { SW_DOORS_DIR: dirname(file) }, homeDir: dirname(file), resolveCodexExe: () => process.execPath })
  const blocks = async overrides => (await probe.preflight({
    host: 'codex', nodeIds: [node], models: [model], selections: [{ model, effort }], ...overrides,
  })).filter(check => check.severity === 'block').map(check => check.check)
  assert.deepEqual(await blocks({}), [])
  assert.deepEqual(await blocks({ nodeIds: [], selections: [], models: [] }), [])
  assert.deepEqual(await blocks({ nodeIds: [node, 'other'], unselected: ['other'] }), ['model-unselected'])
  assert.deepEqual(await blocks({ selections: [{ model, effort }, { model }] }), ['codex-selection-required'])
  assert.deepEqual(await blocks({ selections: [{ model, effort: 'impossible' }] }), ['codex-selection-unavailable'])
  assert.deepEqual(await blocks({ models: ['unknown'], selections: [{ model: 'unknown', effort }] }), ['codex-selection-unavailable'])
  control.current = false
  assert.deepEqual(await blocks({}), ['codex-catalog-unavailable'])
  control.epoch = null
  assert.deepEqual(await blocks({}), ['codex-desktop-unavailable'])
  assert.equal(server.threads.size, 0)
})

test('sender Core exclusively claims and starts while Codex creates one pending chat without a turn', async t => {
  const { cwd, node, body, dispatch, launch, calls, server, post } = await rig(t)
  assert.equal((await post(body)).code, 'not_dispatching')
  const receipt = await dispatch(async request => {
    assert.deepEqual(request, body)
    assert.equal(existsSync(join(launch, 'dispatching')), true)
    const answer = await post(request)
    assert.equal(answer.ok, true, JSON.stringify(answer))
    assert.equal(answer.pendingVisible, true)
    assert.equal(answer.broadcastObserved, true)
    assert.equal(answer.sessionId, 'thread-1')
    assert.equal(existsSync(join(launch, 'started')), false)
    assert.equal((await post(request)).code, 'delivery-record-exists')
    return { host: answer.host, sessionId: answer.sessionId }
  })
  assert.equal(receipt.action, 'opened')
  assert.equal(existsSync(join(launch, 'started')), true)
  assert.equal(existsSync(join(launch, 'dispatching')), false)
  assert.equal((await post(body)).code, 'not_dispatching')
  assert.equal(calls[0].pipeline, true)
  assert.equal(calls[0].host, 'codex')
  const delivery = readDeliveryRecord(cwd, node)
  assert.equal(delivery.status, 'created-pending-visible')
  assert.equal(delivery.pipeline, true)
  assert.equal(server.threads.size, 1)
  assert.equal(server.received.some(msg => msg.method === 'turn/start'), false)
})

test('a model alone does not route to Codex, while a saved cycle route suffices', async t => {
  const { post, body, dispatch, command, calls } = await rig(t, { route: null })
  await dispatch(async () => {
    assert.equal((await post(body)).code, 'selection_mismatch')
    assert.equal(calls.length, 0)
    await command(['config', 'set', 'host', 'codex', '--cycle', cycle])
    const answer = await post(body)
    assert.equal(answer.ok, true, JSON.stringify(answer))
    return { host: answer.host, sessionId: answer.sessionId }
  })
  assert.equal(calls.length, 1)
})

test('a missing naming broadcast keeps the chat and returns uncertainty without a started claim', async t => {
  const { cwd, node, launch, post, dispatch, server, homeDir, engine, command, control } = await rig(t, { skipBroadcast: true })
  await assert.rejects(dispatch(async request => {
    const answer = await post(request)
    assert.equal(answer.ok, false)
    assert.equal(answer.code, 'outcome_unknown')
    assert.equal(answer.pendingVisible, undefined)
    assert.equal((await post(request)).code, 'outcome_unknown')
    throw new Error('peer uncertain')
  }), /peer uncertain/)
  assert.equal(existsSync(join(launch, 'started')), false)
  const delivery = readDeliveryRecord(cwd, node)
  assert.equal(delivery.status, 'created-pending-visible')
  assert.equal(delivery.broadcastObserved, false)
  assert.equal(server.threads.size, 1)
  await command(['cycle', 'pause', cycle])
  await engine.recordRelayFault(cwd, { cycle, node, source: 'advance', host: 'dsh', code: 'dispatch-failed',
    detail: 'codex-outcome-unknown: inspect the Codex delivery and desktop before retrying. Cycle paused.' })
  const handler = createMcpHandler({ homeDir })
  const recover = async (id, extra) => {
    const response = await handler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'superworker',
      arguments: { word: 'release-pending', args: [cycle, node, id], cwd, ...extra } } })
    const result = response.result
    assert.ok(!result.isError, result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const preview = await recover('--preview')
  assert.equal(preview.reason, 'broadcast-unconfirmed')
  assert.equal(preview.threadId, delivery.threadId)
  assert.deepEqual(readDeliveryRecord(cwd, node), delivery)
  const released = await recover(preview.dispatchId, { authorize: { node } })
  assert.equal(readDeliveryRecord(cwd, node), null)
  assert.deepEqual(JSON.parse(readFileSync(released.archive, 'utf8')), delivery)
  assert.equal((await engine.readRelayFaults(cwd))[node], undefined)
  assert.equal((await engine.open(cwd).ledger.cycles.show(cycle)).paused, true)
  assert.equal(server.threads.size, 1)
  await command(['cycle', 'resume', cycle])
  control.skipBroadcast = false
  await dispatch(async request => {
    const response = await post(request)
    assert.equal(response.ok, true, response.detail)
    assert.notEqual(response.sessionId, preview.threadId)
    return response
  })
  assert.equal(server.threads.size, 2)
  assert.ok(!server.received.some(msg => msg.method === 'turn/start'))
})

test('reject missing selection, arbitrary prompts, extra controls, path traversal and stale bindings', async t => {
  const { post, dispatch, command, node, calls, body } = await rig(t)
  assert.equal((await post('{')).code, 'invalid_request')
  assert.equal((await post(' '.repeat(17000))).code, 'too_large')
  for (const patch of [
    { prompt: body.prompt + ' --visible' }, { prompt: 'hello' }, { visible: true },
    { cycle: '..' }, { node: '../test' }, { cwd: '.' }, { model: '' }, { effort: undefined },
  ]) assert.equal((await post({ ...body, ...patch })).code, 'invalid_body')
  await assert.rejects(dispatch(async request => {
    assert.equal((await post({ ...request, model: 'other' })).code, 'selection_mismatch')
    assert.equal((await post({ ...request, effort: 'medium' })).code, 'selection_mismatch')
    await command(['config', 'set', 'host', 'dsh', '--node', node])
    assert.equal((await post(request)).code, 'selection_mismatch')
    throw new Error('peer refused')
  }), /peer refused/)
  assert.equal(calls.length, 0)
})

test('duplicate, disconnected and uncertain opens cannot create a second chat', async t => {
  const { post, body, dispatch, control, calls, server } = await rig(t)
  await assert.rejects(dispatch(async request => {
    let duplicate
    control.intercept = async () => {
      duplicate = await post(request)
      control.epoch = 'reconnected'
    }
    assert.equal((await post(request)).code, 'dispatch_stopped')
    assert.equal(duplicate.code, 'already_opening')
    control.intercept = () => { throw new Error('ambiguous creation') }
    assert.equal((await post(request)).code, 'outcome_unknown')
    assert.equal((await post(request)).code, 'outcome_unknown')
    throw new Error('peer uncertain')
  }), /peer uncertain/)
  assert.equal((await post(body)).code, 'not_dispatching')
  assert.equal(calls.length, 2)
  assert.equal(server.threads.size, 0)
})

test('a changed caller claim stops the final desktop write and cleanup leaves a replacement door intact', async t => {
  const { post, dispatch, control, launch, file, door, server } = await rig(t)
  await assert.rejects(dispatch(async request => {
    control.intercept = () => rmSync(join(launch, 'dispatching'))
    assert.equal((await post(request)).code, 'dispatch_stopped')
    throw new Error('peer lost')
  }), /peer lost/)
  assert.equal(server.threads.size, 0)
  writeFileSync(file, JSON.stringify({ token: 'replacement' }))
  door.close()
  assert.equal(existsSync(file), true)
})

test('a changed Core selection or paused cycle stops the final write even after the initial checks', async t => {
  const { node, post, command, dispatch, control, server } = await rig(t)
  await assert.rejects(dispatch(async request => {
    control.intercept = () => command(['config', 'set', 'model', model, '--host', 'codex', '--effort', 'medium', '--node', node])
    assert.equal((await post(request)).code, 'dispatch_stopped')
    await command(['config', 'set', 'model', model, '--host', 'codex', '--effort', effort, '--node', node])
    control.intercept = () => command(['cycle', 'pause', cycle])
    assert.equal((await post(request)).code, 'dispatch_stopped')
    assert.equal((await post(request)).code, 'not_held')
    throw new Error('peer stopped')
  }), /peer stopped/)
  assert.equal(server.threads.size, 0)
})

test('an unresolved durable creation survives a new claim and forbids a new session', async t => {
  const { cwd, node, post, dispatch, calls, server } = await rig(t)
  const path = deliveryRecordPathOf(cwd, node)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ node, cycle, status: 'unknown', phase: 'create' }))
  await assert.rejects(dispatch(async request => {
    assert.equal((await post(request)).code, 'outcome_unknown')
    throw new Error('peer uncertain')
  }), /peer uncertain/)
  assert.equal(calls.length, 0)
  assert.equal(server.threads.size, 0)
})
