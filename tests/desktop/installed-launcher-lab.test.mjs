/**
 * Windows full tier: the installed CLI launcher, a surrogate desktop, and a real App Server
 * loading the installed plugin itself. The test sends no socket/exe overrides to the MCP
 * server. A mock model sees exactly one turn. The visibility check simulates a user's eyes
 * with the surrogate's observations; real rendering and user approvals remain field tests.
 *
 *   node --test --test-force-exit tests/desktop/installed-launcher-lab.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { PLUGIN_ID } from '../../install/install.mjs'
import { describeLaunch } from '../../launcher/plugin-link.mjs'
import { applyPrivateAcl } from '../../launcher/platforms/win32.mjs'
import { createDesktopThread } from '../../mcp/desktop/dispatch.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { createProxyTransport } from '../../mcp/desktop/transport.mjs'
import { resolveCodexExe } from '../../launcher/platforms/common.mjs'
import { makeLabEnv, startMockModel } from './helpers/lab.mjs'
import { controlCommand, readControlInfo, writeHome } from './helpers/launcher-control.mjs'
import { createDshDoorDouble, doorRecord, writeDoorFile } from '../dsh/helpers/door-double.mjs'
import { readDeliveryRecord } from '../../mcp/desktop/executor.mjs'

const repo = resolve(import.meta.dirname, '../..')
const surrogate = join(import.meta.dirname, 'helpers', 'launcher-electron.mjs')
const model = 'gpt-6-luna'
const effort = 'low'

function run(exe, args, { env, cwd }) {
  const child = spawnSync(exe, args, { env, cwd, windowsHide: true, encoding: 'utf8', timeout: 90000 })
  assert.equal(child.status, 0, String(child.error ?? (child.stderr || child.stdout)).slice(-600))
  return child.stdout
}

async function install(base, mock) {
  const workspace = join(base, 'workspace')
  const userHome = base
  const codexHome = join(userHome, '.codex')
  const root = join(base, 'L', 'app')
  const artifact = join(base, 'pack')
  const info = join(base, 'peer.txt')
  const env = makeLabEnv({ userHome, codexHome })
  env.LOCALAPPDATA = join(base, 'L')
  env.ALL_PROXY = env.HTTPS_PROXY
  for (const dir of [workspace, env.APPDATA, env.LOCALAPPDATA]) mkdirSync(dir, { recursive: true })
  writeHome(codexHome, await mock.ready())
  applyPrivateAcl(codexHome)
  const exe = resolveCodexExe()
  run(process.execPath, [join(repo, 'scripts', 'pack.mjs'), '--out', artifact], { cwd: base, env })
  const cli = (action, args = []) => JSON.parse(run(process.execPath, [
    join(artifact, 'install', 'install.mjs'), action, '--json', '--root', root,
    '--codex-home', codexHome, '--codex-exe', exe, ...args,
  ], { env, cwd: artifact }))
  // The real original shortcut sets the proxy outside the saved launch chain.
  const bootstrap = join(base, 'bootstrap.cjs')
  writeFileSync(bootstrap, `require('node:child_process').spawn(process.execPath,
    [...process.argv.slice(2), '--proxy-server=127.0.0.1:2'], { windowsHide: true, stdio: 'ignore' })`)
  const chain = [process.execPath, bootstrap, surrogate, join(root, 'app', 'mcp', 'desktop', 'wsclient.mjs'), codexHome, info]
  const entry = ['--entry-exe', process.execPath, '--entry-chain', JSON.stringify(chain), '--desktop-loopback-proxy']
  assert.deepEqual(cli('preview', entry).wouldRefuse, [])
  const installation = cli('install', entry)
  assert.equal(installation.action, 'installed')
  assert.equal(installation.registration.state, 'registered')
  const installedPath = installation.registration.installedPath
  assert.ok(existsSync(join(installedPath, 'mcp', 'desktop-binding.json')))

  // init is intentionally unavailable through the planning tool. Use the installed engine
  // only for initialization; all subsequent pipeline writes go through the installed MCP.
  run('git', ['init'], { env, cwd: workspace })
  const packageRoot = join(root, 'app', 'vendor', 'superworker-core')
  const engine = await import(pathToFileURL(join(packageRoot, 'dist', 'index.mjs')).href)
  const init = await engine.answer(['init', '--no-own-repo', '--preset', 'code'], {
    root: workspace, packageRoot, pluginsDir: join(packageRoot, 'plugins'),
    drivingHost: 'codex', language: 'zh', homeDir: userHome,
  })
  assert.equal(init.code, 0, init.stderr)
  return { root, workspace, codexHome, env, exe, info, cli, installedPath, engine, packageRoot }
}

async function waitState(stateRoot, expected) {
  const deadline = Date.now() + 5000
  for (;;) {
    const launch = describeLaunch({ stateRoot })
    if (launch.state === expected) return launch
    if (Date.now() > deadline) throw new Error('expected launcher state ' + expected + ', saw ' + (launch.state ?? launch.code))
    await sleep(50)
  }
}

// The harness itself uses the private socket only to simulate a controlling desktop client.
// mcpServer/tool/call reaches the stdio server from the CLI's installed plugin cache.
async function withDesktop(lab, generation, exercise) {
  const { root, workspace, codexHome, env, exe, info } = lab
  const stateRoot = join(root, 'state')
  const child = spawn(process.execPath, [
    join(root, 'app', 'launcher', 'desktop-launcher.mjs'),
    '--config', join(root, 'config', 'launcher.json'), '--state-root', stateRoot,
  ], { env, cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log = (log + data).slice(-1200) })
  const exit = new Promise(resolveExit => child.once('exit', resolveExit))
  let peer, session
  try {
    peer = await readControlInfo(info, { controlIndex: generation, timeoutMs: 30000 })
    const launch = await waitState(stateRoot, 'open')
    assert.equal(launch.service.pid, peer.readyPid)
    assert.ok(launch.desktop.peerPid > 0 && launch.desktop.pid > 0)
    assert.notEqual(launch.desktop.peerPid, launch.desktop.pid)
    assert.ok(!JSON.stringify(launch).includes('127.0.0.1:2'))
    const connect = async () => {
      const transport = await createProxyTransport({ exe, sock: launch.endpoints.sockPath, env })
      session = await connectDesktopSession({
        clientName: 'installed-lab', transport, expectedCodexHome: codexHome,
        grants: ['project/create', 'mcpServerStatus/list', 'mcpServer/tool/call'],
      })
      return session
    }
    await connect()
    const project = generation === 0
      ? (await session.call('project/create', {
        name: 'Installed launcher lab', roots: [{ path: workspace }], idempotencyKey: randomUUID(),
      })).project
      : (await session.call('project/list', {})).data.find(item => item.name === 'Installed launcher lab')
    const { threadId } = await createDesktopThread({
      session, projectId: project.id, workspaceRoot: workspace, name: 'Controller',
      model, effort, modelProvider: 'mock',
    })
    const status = await session.call('mcpServerStatus/list', { threadId })
    const plugin = status.data.find(item => item.name === 'superworker')
    assert.equal(plugin?.pluginId, PLUGIN_ID)
    assert.equal(plugin.runtimeStatus, 'connected')
    const call = async (word, args, extra = {}, { from = threadId, refused = false } = {}) => {
      const result = await session.call('mcpServer/tool/call', {
        threadId: from, server: 'superworker', tool: 'superworker',
        arguments: { word, args, cwd: workspace, ...extra },
      }, { timeoutMs: 30000 })
      const text = result.content.map(item => item.text ?? '').join('')
      assert.equal(result.isError === true, refused, word + ': ' + text.slice(0, 600))
      return text
    }
    const normalize = value => value.replaceAll('\\', '/').toLowerCase()
    const version = await call('version', [])
    assert.ok(normalize(version).includes(normalize(join(lab.installedPath, 'vendor', 'superworker-core'))))
    return await exercise({ session, connect, call, peer, launcherPid: child.pid, stateRoot, launchId: launch.launchId, log: () => log })
  } catch (error) {
    error.message += '\n' + log
    throw error
  } finally {
    session?.close()
    try {
      if (peer) assert.equal(await controlCommand(peer.port, 'quit'), 'quitting')
      if (peer) assert.equal(await Promise.race([exit, sleep(15000, 'timeout', { ref: false })]), 0, log)
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 })
      }
    }
  }
}

async function prepare({ call, peer }, cycle) {
  await call('cycle', ['create', cycle, '--title', cycle])
  const node = /Node created: ([0-9a-f-]{36})/.exec(await call('dag', ['add', 'Installed delivery ' + cycle]))?.[1]
  assert.ok(node)
  await call('config', ['set', 'host', 'codex', '--node', node])
  await call('config', ['set', 'model', model, '--host', 'codex', '--effort', effort, '--node', node])
  await call('node', ['docs'], { docs: { [node]: {
    intention: '# One isolated desktop turn', spec: '# Reply OK through the installed plugin',
  } } })
  await call('hold', [node, '--cycle', cycle])
  const authorize = { node }
  const created = JSON.parse(await call('dispatch', [cycle, '--json'], { authorize }))
  assert.equal(created.delivery.status, 'created-pending-visible')
  assert.equal(created.delivery.broadcast_observed, true)
  assert.match(await call('dispatch', [cycle], { authorize }), /pending visible confirmation/)
  const visible = { threadId: created.thread_id, name: created.thread_name }
  assert.equal(await controlCommand(peer.port, 'saw ' + JSON.stringify(visible)), 'saw-yes')
  return { cycle, node, authorize, threadId: created.thread_id, record: created.delivery.record }
}

// A remote Core advances into a packed Codex launcher. Only the receiving
// chat's authenticated close-out may trigger the next wave.
test('installed Codex accepts a peer claim and relays its own settlement without a planning client',
  { skip: process.platform !== 'win32' && 'Windows installer and desktop surrogate' }, async () => {
    const base = mkdtempSync(join(process.env.LOCALAPPDATA, 'sw-'))
    const mock = startMockModel()
    const door = createDshDoorDouble()
    try {
      applyPrivateAcl(base)
      const lab = await install(base, mock)
      const { root, workspace, engine, packageRoot } = lab
      const cycle = 'installed-relay'
      lab.env.SW_DOORS_DIR = join(base, '.superworker', 'doors')
      const doors = join(base, '.dsh', 'superworker', 'doors')
      const port = await door.listen()
      await writeDoorFile(doors, doorRecord({ pid: process.pid, port, token: door.token }))
      lab.env.SW_DSH_DOORS_DIR = doors
      await withDesktop(lab, 0, async ({ session, connect, call, peer, launchId, log, launcherPid }) => {
        const waitFor = async (fn, label) => {
          const end = Date.now() + 15000
          while (!await fn()) {
            if (Date.now() > end) assert.fail('Timed out waiting for ' + label + '\n' + log())
            await sleep(40)
          }
        }
        await call('cycle', ['create', cycle, '--title', 'Installed relay'])
        const ids = []
        for (const selection of [
          { host: 'codex', model, effort },
          { host: 'dsh', model: 'deepseek/deepseek-chat' },
        ]) {
          const text = await call('dag', ['add', 'Relay ' + ids.length, '--cycle', cycle, '--mode', 'auto'])
          const id = /Node created: ([0-9a-f-]{36})/.exec(text)?.[1]
          assert.ok(id, text)
          if (ids.length) await call('dag', ['depend', id, '--on', ids.at(-1)])
          await call('config', ['set', 'host', selection.host, '--node', id])
          await call('config', ['set', 'model', selection.model, '--host', selection.host, '--node', id,
            ...(selection.effort ? ['--effort', selection.effort] : [])])
          ids.push(id)
        }
        const file = join(lab.env.SW_DOORS_DIR, 'codex-' + launcherPid + '.json')
        await waitFor(() => existsSync(file), 'Codex discovery')
        const discovery = JSON.parse(readFileSync(file, 'utf8'))
        const host = engine.open(workspace, {
          pluginsDir: join(packageRoot, 'plugins'), homeDir: base, drivingHost: 'dsh',
          executor: {
            async dispatch({ cycle, node, model, effort, prompt }) {
              const response = await fetch('http://127.0.0.1:' + discovery.port + '/open', {
                method: 'POST',
                headers: { authorization: 'Bearer ' + discovery.token, 'content-type': 'application/json' },
                body: JSON.stringify({ cycle, node, model, effort, prompt, cwd: workspace }),
              })
              const body = await response.json()
              assert.equal(body.pendingVisible, true, JSON.stringify(body))
              return { host: 'codex', sessionId: body.sessionId }
            },
          },
        })
        session.close()
        const first = await host.conductor.advance({ cycle })
        assert.equal(first.dispatches.length, 1, JSON.stringify(first.failures))
        const node = ids[0]
        const delivery = readDeliveryRecord(workspace, node)
        assert.equal(first.dispatches[0].receipt.session.sessionId, delivery.threadId)
        assert.equal(delivery.pipeline, true)
        assert.equal(delivery.launch.launchId, launchId)
        assert.equal(delivery.status, 'created-pending-visible')
        assert.equal(await controlCommand(peer.port, 'saw ' + JSON.stringify({
          threadId: delivery.threadId, name: delivery.threadName,
        })), 'saw-yes')
        assert.equal(mock.requests.length, 0)
        assert.equal(door.state.opens.length, 0)
        // Only the surrogate above confirmed visibility. Rejoin as a new client
        // and exercise the same explicit single-node send as a user would.
        const returning = await connect()
        const authorize = { node }
        const visible = ['dispatch', [cycle, '--visible', '--json'], { authorize }]
        mock.setScript({ mode: 'hold' })
        const sent = JSON.parse(await call(...visible))
        assert.equal(sent.action, 'sent')
        assert.equal(sent.thread_id, delivery.threadId)
        await mock.whenRequests(1)
        assert.equal(JSON.parse(await call(...visible)).action, 'already_sent')
        const idle = returning.waitEvent('thread/status/changed', {
          predicate: p => p.threadId === delivery.threadId && p.status?.type === 'idle',
        })
        mock.releaseAll()
        await idle
        const token = /delivery token: ([0-9a-f]{48})/.exec(JSON.stringify(mock.requests[0].input))?.[1]
        assert.ok(token)
        const extra = { delivery: { token } }
        const source = { from: delivery.threadId }
        await call('handoff', [cycle, node, 'completed', '-s', 'Delivered', '-o',
          '{"deliverable":"OK","acceptance":"one relay turn","touched":"none"}'], extra, source)
        assert.equal(door.state.opens.length, 0)
        const preview = await call('settle', [node, '--dry-run', '--json'], extra, source)
        assert.match(preview, /"dry_run":\s*true/)
        assert.equal(door.state.opens.length, 0)
        assert.ok(!readDeliveryRecord(workspace, node).settled)
        const settled = await call('settle', [node, '--json'], extra, source)
        assert.equal(door.state.opens.length, 1, settled)
        const duplicate = await call('settle', [node, '--json'], extra, { ...source, refused: true })
        assert.match(duplicate, /nothing to settle/i)
        assert.equal(door.state.opens.length, 1, 'a rejected second settlement cannot relay')
        assert.ok(door.state.opens[0].prompt.includes(ids[1]))
        assert.equal(door.state.opens[0].executionMode, undefined)
        assert.deepEqual(await host.conductor.startedHolding({ cycle }), [ids[1]])
        await host.conductor.handoff({ cycle, node: ids[1], status: 'completed', summary: 'isolated host done' })
        await host.conductor.settle({ cycle, node: ids[1] })
        for (const id of ids) assert.match(await call('cycle', ['show', cycle, id]), /completed/)
        assert.equal(mock.requests.length, 1)
        assert.equal(door.state.opens.length, 1)
      })
      assert.equal(lab.cli('uninstall').registration.state, 'removed')
    } finally {
      await door.close()
      await mock.close()
      rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
    }
  })

test('installed plugin dispatches once through the launcher and rejects a previous launch confirmation',
  { skip: process.platform !== 'win32' && 'Windows installer and desktop surrogate' }, async () => {
    const base = mkdtempSync(join(process.env.LOCALAPPDATA, 'sw-'))
    const mock = startMockModel()
    try {
      applyPrivateAcl(base)
      const lab = await install(base, mock)
      const old = await withDesktop(lab, 0, async desktop => {
        const pending = await prepare(desktop, 'stale')
        assert.equal(mock.requests.length, 0)
        return { ...pending, launchId: desktop.launchId }
      })
      await withDesktop(lab, 1, async desktop => {
        const { session, call, launchId } = desktop
        assert.notEqual(launchId, old.launchId)
        const blocked = await call('dispatch', [old.cycle, '--visible'], { authorize: old.authorize }, { refused: true })
        assert.match(blocked, /desktop-dispatch-refused launch-changed/)
        const release = async ({ cycle, node, authorize, threadId }) => {
          const review = JSON.parse(await call('release-pending', [cycle, node, '--preview']))
          assert.equal(review.reason, 'launch-changed')
          assert.equal(review.threadId, threadId)
          await call('cycle', ['pause', cycle], { authorize: { cycle } })
          const released = JSON.parse(await call('release-pending', [cycle, node, review.dispatchId], { authorize }))
          assert.equal(released.action, 'released_pending')
          assert.equal(JSON.parse(readFileSync(released.archive, 'utf8')).threadId, threadId)
          await call('cycle', ['resume', cycle], { authorize: { cycle } })
          const fresh = JSON.parse(await call('dispatch', [cycle, '--json'], { authorize }))
          assert.notEqual(fresh.thread_id, threadId)
          assert.equal(fresh.delivery.status, 'created-pending-visible')
          assert.match(await call('release-pending', [cycle, node, '--preview'], {}, { refused: true }), /still-current/)
        }
        await release(old)
        const paused = await prepare(desktop, 'paused')
        const confirmPaused = () => call('dispatch', [paused.cycle, '--visible'], { authorize: paused.authorize }, { refused: true })
        assert.equal(await controlCommand(desktop.peer.port, 'drop'), 'dropped')
        await waitState(desktop.stateRoot, 'desktop-lost')
        assert.match(await confirmPaused(), /desktop-dispatch-refused desktop-lost/)
        assert.equal(await controlCommand(desktop.peer.port, 'reconnect'), 'reconnected')
        const rejoined = await waitState(desktop.stateRoot, 'open')
        assert.equal(rejoined.launchId, launchId, 'the original process rejoined this service')
        assert.match(await confirmPaused(), /desktop-dispatch-refused launch-changed/)
        await release(paused)

        const current = await prepare(desktop, 'fresh')
        assert.equal(mock.requests.length, 0, 'no model turn before confirmation on this launch')
        const args = [current.cycle, '--visible', '--json']
        // Hold the reply until the observer subscribes, so fast machines cannot miss
        // the idle event while the dispatcher is acknowledging the turn.
        mock.setScript({ mode: 'hold' })
        const sent = JSON.parse(await call('dispatch', args, { authorize: current.authorize }))
        assert.equal(sent.action, 'sent')
        assert.equal(sent.thread_id, current.threadId)
        await mock.whenRequests(1)
        const duplicate = JSON.parse(await call('dispatch', args, { authorize: current.authorize }))
        assert.equal(duplicate.action, 'already_sent')
        assert.equal(duplicate.turn_id, sent.turn_id)
        const idle = session.waitEvent('thread/status/changed', {
          predicate: params => params.threadId === current.threadId && params.status?.type === 'idle',
        })
        mock.releaseAll()
        await idle
        const { thread } = await session.call('thread/read', { threadId: sent.thread_id, includeTurns: true })
        assert.equal(thread.turns.length, 1)
        assert.equal(thread.turns[0].id, sent.turn_id)
        assert.equal(thread.turns[0].status, 'completed')
        // Simulate the local model handing back its own credential through the delivered
        // chat's MCP server. No tool execution or automatic approvals in this test.
        const token = /delivery token: ([0-9a-f]{48})/.exec(JSON.stringify(mock.requests[0].input))?.[1]
        assert.ok(token, 'the one prompt carries the execution credential')
        const extra = { delivery: { token } }
        const source = { from: current.threadId }
        await call('handoff', [current.cycle, current.node, 'completed', '-s', 'Delivered', '-o',
          '{"deliverable":"OK","acceptance":"single turn","touched":"none"}'], extra, source)
        await call('settle', [current.node, '--json'], extra, source)
        assert.equal(JSON.parse(readFileSync(current.record, 'utf8')).settled, true)
        assert.match(await call('dag', ['info', current.node]), /completed/)
        assert.equal(mock.requests.length, 1)
      })
      assert.equal(lab.cli('uninstall').registration.state, 'removed')
      assert.equal(existsSync(lab.root), false)
    } finally {
      await mock.close()
      rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
    }
  })
