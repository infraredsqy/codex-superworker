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
  return { root, workspace, codexHome, env, exe, info, cli, installedPath }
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
    const transport = await createProxyTransport({ exe, sock: launch.endpoints.sockPath, env })
    session = await connectDesktopSession({
      clientName: 'installed-lab', transport, expectedCodexHome: codexHome,
      grants: ['project/create', 'mcpServerStatus/list', 'mcpServer/tool/call'],
    })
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
    return await exercise({ session, call, peer, stateRoot, launchId: launch.launchId })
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
        const paused = await prepare(desktop, 'paused')
        const confirmPaused = () => call('dispatch', [paused.cycle, '--visible'], { authorize: paused.authorize }, { refused: true })
        assert.equal(await controlCommand(desktop.peer.port, 'drop'), 'dropped')
        await waitState(desktop.stateRoot, 'desktop-lost')
        assert.match(await confirmPaused(), /desktop-dispatch-refused desktop-lost/)
        assert.equal(await controlCommand(desktop.peer.port, 'reconnect'), 'reconnected')
        const rejoined = await waitState(desktop.stateRoot, 'open')
        assert.equal(rejoined.launchId, launchId, 'the original process rejoined this service')
        assert.match(await confirmPaused(), /desktop-dispatch-refused launch-changed/)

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
