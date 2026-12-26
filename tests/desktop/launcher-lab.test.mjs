/**
 * Full tier (isolated real-Codex lab): the delivered launcher end to end —
 * - the launch's own real `codex app-server --listen unix://` as the shared service, spawned
 *   and supervised by the launcher;
 * - the real platform bridge (Windows: the compiled named-pipe helper with peer validation;
 *   POSIX: the direct private endpoint) with the desktop surrogate joining exactly like the
 *   desktop — per-launch WS URL from its scrubbed environment, home pin, diagnostics pid;
 * - the real plugin connection layer reading the protected record and binding to the same
 *   launch;
 * - one directly started independent control service proving old-launch cleanup isolation.
 *
 * Covers the acceptance matrix with a desktop stand-in: cold start, duplicate click, tray
 * (connection drop while the process lives), temporary disconnection and recovery, true
 * desktop exit and recycle, abnormal service/bridge exit, and reopen with a new identity.
 * The surrogate's confirmation is a *simulated* visibility gate (creation + naming events on
 * the same service), recorded as such everywhere; a real sidebar confirmation remains field
 * validation. No real model, no network beyond 127.0.0.1, no user configuration touched.
 *
 *   node --test --test-force-exit tests/desktop/launcher-lab.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DesktopLauncher, LOCK_NAME, POINTER_NAME } from '../../launcher/desktop-launcher.mjs'
import { dispatchAvailability, openVerifiedDesktopClient, readLaunchPointer, readLaunchRecord, verifySameLaunch, epochChanged } from '../../launcher/plugin-link.mjs'
import { buildServiceChildEnv, resolveCodexExe } from '../../launcher/platforms/common.mjs'
import { applyPrivateAcl } from '../../launcher/platforms/win32.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { createProxyTransport } from '../../mcp/desktop/transport.mjs'
import {
  buildTurnInput, createDesktopThread, readServiceIdentity,
} from '../../mcp/desktop/dispatch.mjs'
import { startMockModel } from './helpers/lab.mjs'
import { controlCommand, readControlInfo, writeHome } from './helpers/launcher-control.mjs'

const MODEL = 'gpt-6-luna'
const EFFORT = 'low'
const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const SURROGATE = join(REPO_ROOT, 'tests', 'desktop', 'helpers', 'launcher-surrogate.mjs')
const WSCLIENT = join(REPO_ROOT, 'mcp', 'desktop', 'wsclient.mjs')
const DEAD_PROXY = { HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' }
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function labBase() {
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? homedir(), 'superworker-desktop')
  return process.env.XDG_RUNTIME_DIR ?? join(homedir(), '.local', 'state', 'superworker-desktop')
}

function makeRoot(label) {
  // Short prefix: the socket path under it must stay under the probed 88-byte AF_UNIX dial
  // bound on Windows even before the launch dir is added.
  mkdirSync(labBase(), { recursive: true })
  return mkdtempSync(join(labBase(), `${label.slice(0, 6)}-`))
}

async function until(predicate, { timeoutMs = 8000, what = 'condition' } = {}) {
  const startedAt = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

function cleanupRoot(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}

/**
 * Boot one launcher lab: temp launcher root, mock model, surrogate chain config. The launcher
 * itself uses the REAL platform adapter — on Windows that is the compiled pipe helper.
 */
async function bootLab(label) {
  const root = makeRoot(label)
  // The real service demands user-private paths for CODEX_HOME and the socket: lock the whole
  // lab root the way the product locks a launch dir (subdirs inherit the single ACE).
  if (process.platform === 'win32') applyPrivateAcl(root)
  const mock = startMockModel()
  const mockPort = await mock.ready()
  const codexHome = join(root, 'home')
  writeHome(codexHome, mockPort)
  const wsDir = join(root, 'ws')
  mkdirSync(wsDir, { recursive: true })
  const controlInfo = join(root, 'control-info.txt')
  const config = {
    platform: process.platform,
    codexHome,
    entry: {
      executablePath: process.execPath,
      chainCommand: [process.execPath, SURROGATE, WSCLIENT, codexHome, controlInfo],
    },
    service: { exe: resolveCodexExe({}), env: { ...DEAD_PROXY } },
    timeouts: { desktopArriveMs: 20000, serviceReadyMs: 25000, backendLinkMs: 15000 },
  }
  return {
    root, mock, codexHome, wsDir, controlInfo, config,
    launcher: new DesktopLauncher({ stateRoot: root, doorsDir: join(root, 'doors'), config }),
  }
}

/** A launcher-independent service (the isolation witness): direct spawn, real app-server. */
async function startControlService(root, exe) {
  const dir = join(root, 'control')
  mkdirSync(dir, { recursive: true })
  // Probed boundary: the real CLI demands a user-private socket dir and CODEX_HOME (an
  // explicit user-only ACL on the immediate dir is the proven shape) and refuses broad-access
  // spots such as the system temp dir. Parent dirs keep their inherited default ACLs and are
  // accepted as-is — this lab passes without locking %LOCALAPPDATA% or the superworker-desktop
  // root, so locking every intermediate dir is NOT something the evidence demands.
  if (process.platform === 'win32') applyPrivateAcl(dir)
  const codexHome = join(dir, 'home')
  writeHome(codexHome, 1)
  const sockPath = join(dir, 'rpc.sock')
  const env = buildServiceChildEnv({ codexHome, overrides: { ...DEAD_PROXY } })
  const child = spawn(exe, ['app-server', '--listen', `unix://${sockPath}`], {
    cwd: dir, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderrTail = ''
  child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-2000) })
  const startedAt = Date.now()
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`the control service exited during startup (code ${child.exitCode}): ${stderrTail.slice(-200)}`)
    }
    let probe = null
    try {
      const transport = await createProxyTransport({ exe, sock: sockPath, env, handshakeTimeoutMs: 2000 })
      probe = await connectDesktopSession({ transport, clientName: 'lab-control-probe', expectedCodexHome: codexHome, timeoutMs: 3000 })
      const identity = await probe.call('server/diagnostics', {}, { timeoutMs: 3000 })
      if (identity?.process?.id === child.pid) {
        probe.close()
        return { child, pid: child.pid, codexHome, sockPath, env, exe }
      }
      probe.close()
    } catch { try { probe?.close() } catch { /* already gone */ } }
    if (Date.now() - startedAt > 20000) throw new Error(`the control service never became ready: ${stderrTail.slice(-200)}`)
    await sleep(300)
  }
}

/** A fresh verified client of the control service (same shape the plugin layer uses). */
async function connectControlService(control) {
  const transport = await createProxyTransport({ exe: control.exe, sock: control.sockPath, env: control.env, handshakeTimeoutMs: 3000 })
  const session = await connectDesktopSession({
    transport, clientName: 'lab-control-check', expectedCodexHome: control.codexHome, timeoutMs: 5000,
  })
  const identity = await readServiceIdentity(session)
  assert.equal(identity.pid, control.pid, 'the independent control service still answers with its own pid')
  return session
}

function killTree(pid) {
  if (process.platform === 'win32') {
    return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 })
  }
  return spawnSync('kill', ['-9', String(pid)], { timeout: 5000 })
}

test('Windows Electron utility connects while the main process owns the proxy and lifetime',
  { skip: process.platform !== 'win32' }, async () => {
    const lab = await bootLab('electron')
    const { launcher, config } = lab
    config.entry.chainCommand[1] = join(import.meta.dirname, 'helpers', 'launcher-electron.mjs')
    config.entry.chainCommand.push('--proxy-server=127.0.0.1:2')
    config.service.desktopLoopbackProxy = true
    let info
    try {
      await launcher.start()
      info = await readControlInfo(lab.controlInfo)
      const main = launcher._chain.child
      const peer = launcher.events.find(e => e.type === 'desktop-peer').payload.pid
      assert.notEqual(peer, main.pid)
      assert.equal(launcher.record.desktop.pid, main.pid)
      assert.equal(launcher.record.desktop.peerPid, peer)
      assert.equal(launcher._serviceEnv.HTTPS_PROXY, 'http://127.0.0.1:2')
      assert.ok(!JSON.stringify([launcher.record, launcher.events]).includes('127.0.0.1:2'))
      await controlCommand(info.port, 'drop')
      await launcher.waitUntilState('desktop-lost')
      await controlCommand(info.port, 'reconnect')
      await launcher.waitUntilState('open')
      assert.equal(launcher.record.desktop.pid, main.pid, 'a new peer event cannot replace the main PID')
      await controlCommand(info.port, 'crash').catch(() => {})
      info = null
      await launcher.waitUntilState('desktop-lost')
      await sleep(450)
      assert.equal(launcher.state, 'desktop-lost')
      assert.equal(main.exitCode, null)
      assert.equal(launcher._service.child.exitCode, null)
      main.kill()
      await launcher.waitUntilState('closed')
      assert.equal(existsSync(join(lab.root, POINTER_NAME)), false)
    } finally {
      if (info) await controlCommand(info.port, 'quit').catch(() => {})
      launcher._chain?.child?.kill()
      if (launcher.state !== 'closed') await launcher.shutdown()
      await lab.mock.close()
      cleanupRoot(lab.root)
    }
  })

test('launcher lifecycle: cold start, dispatch once, duplicate refused, drop/recover, true exit recycles, control service isolated', async () => {
  const lab = await bootLab('life')
  if (process.platform === 'win32') {
    // Simulate the endpoint chosen by a custom bootstrap after it admitted the desktop.
    lab.config.entry.chainCommand.push('--proxy-server=127.0.0.1:2')
    lab.config.service.desktopLoopbackProxy = true
  }
  const sessions = []
  let control = null
  let reopened = null
  let reopenInfo = null
  try {
    // The isolation witness runs before anything launcher-made exists.
    control = await startControlService(lab.root, lab.config.service.exe)

    const started = lab.launcher.start()
    const info = await readControlInfo(lab.controlInfo)
    await started
    const launcher = lab.launcher
    await launcher.waitUntilState('open')
    const record = launcher.record

    // Cold start identity: surrogate, record and plugin layer all name the same service pid.
    assert.equal(record.state, 'open')
    assert.equal(info.readyPid, record.service.pid, 'the surrogate confirmed this launchs service pid')
    assert.equal(typeof record.desktop.pid, 'number', 'the validated desktop peer pid is recorded')
    if (process.platform === 'win32') {
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) assert.equal(launcher._serviceEnv[key], 'http://127.0.0.1:2')
      assert.equal(launcher._serviceEnv.NO_PROXY, '127.0.0.1,localhost,::1')
      assert.equal(JSON.stringify(record).includes('127.0.0.1:2'), false)
      assert.match(record.endpoints.pipeName, /^swd-[0-9a-f]{32}$/)
      assert.match(record.endpoints.desktopUrl, /^ws\+unix:\/\/localhost\/\/\.\\pipe\\swd-[0-9a-f]{32}:\/rpc$/)
    }
    assert.equal(process.env.CODEX_APP_SERVER_WS_URL, undefined, 'nothing leaks into global scope')

    // The plugin connection layer binds to this launch, twice (bootstrap + dispatcher).
    const bootstrap = await openVerifiedDesktopClient({ stateRoot: lab.root, clientName: 'lab-bootstrap', grants: ['project/create'] })
    assert.equal(bootstrap.ok, true, bootstrap.reason)
    assert.equal(bootstrap.session.shared, true, 'the plugin joins through the shared proxy transport')
    assert.equal(resolve(bootstrap.session.codexHome).toLowerCase(), resolve(lab.codexHome).toLowerCase())
    assert.equal(bootstrap.epoch, record.launchId)
    sessions.push(bootstrap.session)
    const projectId = await bootstrap.session.call('project/create', {
      name: 'Launcher Lab', roots: [{ path: resolve(lab.wsDir) }], idempotencyKey: randomUUID(),
    }).then((answer) => answer?.project?.id)
    assert.equal(typeof projectId, 'string')
    bootstrap.session.close()

    const dispatcher = await openVerifiedDesktopClient({ stateRoot: lab.root, clientName: 'lab-dispatcher' })
    assert.equal(dispatcher.ok, true, dispatcher.reason)
    assert.equal(dispatcher.record.service.pid, record.service.pid)
    sessions.push(dispatcher.session)

    // One visible-confirmed dispatch through the launcher-run service; the mock model sees
    // exactly one request.
    const name = 'SuperWorker - Launcher Lab 01'
    const { threadId } = await createDesktopThread({
      session: dispatcher.session, projectId, workspaceRoot: lab.wsDir, model: MODEL, effort: EFFORT, modelProvider: 'mock', name,
    })
    const saw = () => controlCommand(info.port, `saw ${JSON.stringify({ threadId, name })}`).then((line) => line === 'saw-yes')
    await until(saw, { timeoutMs: 8000, what: 'the surrogate to observe creation and naming on the same service' })
    const turnStarted = await dispatcher.session.call('turn/start', {
      threadId,
      input: buildTurnInput({ text: 'Reply only OK. Do not use tools or do any other work. [launcher-lab]' }),
      model: MODEL,
      effort: EFFORT,
    })
    const turnId = turnStarted?.turn?.id
    assert.equal(typeof turnId, 'string')
    const completed = dispatcher.session.recentEvents().find(
      (e) => e.method === 'turn/completed' && e.params?.threadId === threadId && e.params?.turn?.id === turnId,
    )?.params ?? await dispatcher.session.waitEvent('turn/completed', {
      predicate: (e) => e.threadId === threadId && e.turn?.id === turnId,
      timeoutMs: 30000,
    })
    assert.equal(completed.turn?.status, 'completed')
    assert.equal(lab.mock.requests.length, 1, 'exactly one model request')
    assert.equal(lab.mock.requests[0].model, MODEL)
    assert.equal(lab.mock.requests[0].reasoningEffort, EFFORT)
    assert.equal(JSON.stringify(lab.mock.requests[0].input).includes('[launcher-lab]'), true)

    // Double-click: refused with the holder named; the running launch keeps its one service.
    const duplicate = new DesktopLauncher({ stateRoot: lab.root, doorsDir: join(lab.root, 'doors'), config: lab.config })
    await assert.rejects(() => duplicate.start(), (error) => error.code === 'lock-duplicate')
    const reread = readLaunchRecord({ stateRoot: lab.root, pointer: readLaunchPointer({ stateRoot: lab.root }).pointer })
    assert.equal(reread.ok, true)
    assert.equal(reread.record.service.pid, record.service.pid, 'no second service was created')
    const launchDirs = readdirSync(lab.root).filter((entry) => entry.startsWith('l-'))
    assert.equal(launchDirs.length, 1, 'exactly one private launch dir exists')

    // Window closed to tray (connection drops, process lives): dispatch pauses, the same
    // desktop reconnects and the launch resumes.
    assert.equal(await controlCommand(info.port, 'drop'), 'dropped')
    await launcher.waitUntilState('desktop-lost')
    const pausedPointer = readLaunchPointer({ stateRoot: lab.root })
    const pausedRecord = readLaunchRecord({ stateRoot: lab.root, pointer: pausedPointer.pointer })
    assert.equal(dispatchAvailability(pausedRecord.record).code, 'desktop-lost')
    const paused = await openVerifiedDesktopClient({ stateRoot: lab.root, clientName: 'lab-paused', verifyVersion: false })
    assert.equal(paused.ok, false)
    assert.equal(paused.code, 'desktop-lost')
    assert.equal(await controlCommand(info.port, 'reconnect'), 'reconnected')
    await launcher.waitUntilState('open')
    const reverified = await openVerifiedDesktopClient({ stateRoot: lab.root, clientName: 'lab-reverified' })
    assert.equal(reverified.ok, true, reverified.reason)
    assert.notEqual(reverified.epoch, dispatcher.epoch)
    const binding = await verifySameLaunch({ session: reverified.session, record: reverified.record })
    assert.equal(binding.ok, true, binding.reason)
    assert.equal(binding.pid, record.service.pid)
    reverified.session.close()

    // True desktop exit: the launch recycles only its own things; the independent control
    // service is untouched and still answers with its own pid.
    const oldEpoch = dispatcher.epoch
    const oldPid = record.service.pid
    assert.equal(await controlCommand(info.port, 'quit'), 'quitting')
    await launcher.waitUntilState('closed')
    assert.equal(existsSync(join(lab.root, POINTER_NAME)), false, 'the pointer is gone')
    assert.equal(existsSync(launcher.dir), false, 'the private launch dir is gone')
    assert.equal(existsSync(join(lab.root, LOCK_NAME)), false, 'the lock is released')
    const controlSession = await connectControlService(control)
    controlSession.close()

    // Reopen on the same root: a new launch, a new service, old confirmations do not carry.
    reopened = new DesktopLauncher({ stateRoot: lab.root, doorsDir: join(lab.root, 'doors'), config: lab.config })
    const reopenedStart = reopened.start()
    reopenInfo = await readControlInfo(lab.controlInfo, { timeoutMs: 30000, controlIndex: 1 })
    await reopenedStart
    await reopened.waitUntilState('open')
    assert.notEqual(reopened.record.service.pid, oldPid, 'the reopened launch runs a new service')
    assert.equal(epochChanged(oldEpoch, reopened.record.launchId), true, 'the launch epoch changed')
    const afterReopen = await openVerifiedDesktopClient({ stateRoot: lab.root, clientName: 'lab-after-reopen' })
    assert.equal(afterReopen.ok, true, afterReopen.reason)
    assert.equal(afterReopen.epoch, reopened.record.launchId)
    assert.equal(afterReopen.record.service.pid, reopened.record.service.pid)
    afterReopen.session.close()
    assert.equal(reopenInfo.readyPid, reopened.record.service.pid)
    await controlCommand(reopenInfo.port, 'quit')
    await reopened.waitUntilState('closed')
    assert.equal(await connectControlService(control).then((s) => { s.close(); return true }), true)
  } finally {
    for (const session of sessions.splice(0)) { try { session.close() } catch { /* gone */ } }
    try { if (reopened !== null && reopened.state !== 'closed') await reopened.shutdown() } catch { /* gone */ }
    try { if (lab.launcher.state !== 'closed') await lab.launcher.shutdown() } catch { /* gone */ }
    try { await lab.mock.close() } catch { /* gone */ }
    try { control?.child.kill() } catch { /* gone */ }
    cleanupRoot(lab.root)
  }
})

test('abnormal service exit: dispatch stops, no restart, record kept for diagnostics until the desktop exits', async () => {
  const lab = await bootLab('fsvc')
  let info = null
  try {
    const started = lab.launcher.start()
    info = await readControlInfo(lab.controlInfo)
    await started
    const launcher = lab.launcher
    await launcher.waitUntilState('open')
    const servicePid = launcher.record.service.pid

    killTree(servicePid)
    await launcher.waitUntilState('faulted')
    assert.match(launcher.stateReason, /service exited|bridge/)
    assert.equal(existsSync(launcher.dir), true, 'a faulted launch keeps its record dir for diagnostics')
    assert.equal(existsSync(join(lab.root, POINTER_NAME)), true)
    const refused = await openVerifiedDesktopClient({ stateRoot: lab.root, clientName: 'lab-fault-probe', verifyVersion: false })
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'faulted')
    assert.match(refused.reason, /reopen the desktop/)

    // The desktop quits after the fault: the recycle still runs exactly once, fully.
    assert.equal(await controlCommand(info.port, 'quit'), 'quitting')
    await launcher.waitUntilState('closed')
    assert.equal(existsSync(launcher.dir), false)
    assert.equal(existsSync(join(lab.root, POINTER_NAME)), false)
    assert.equal(existsSync(join(lab.root, LOCK_NAME)), false)
  } finally {
    try { if (lab.launcher.state !== 'closed') await lab.launcher.shutdown() } catch { /* gone */ }
    try { await lab.mock.close() } catch { /* gone */ }
    cleanupRoot(lab.root)
  }
})

if (process.platform === 'win32') {
  test('bridge helper dies first: job retires the service, launch faults, explicit shutdown recycles', async () => {
    const lab = await bootLab('fbrg')
    let info = null
    try {
      const started = lab.launcher.start()
      info = await readControlInfo(lab.controlInfo)
      await started
      const launcher = lab.launcher
      await launcher.waitUntilState('open')
      const bridgePid = launcher.record.bridge?.pid
      assert.equal(typeof bridgePid, 'number', 'the helper pid is recorded for diagnostics')
      const servicePid = launcher.record.service.pid

      killTree(bridgePid)
      await launcher.waitUntilState('faulted')
      assert.match(launcher.stateReason, /bridge|service/)
      // The kill-on-close job retired the launch's own service with the helper.
      const lingering = spawnSync('taskkill', ['/PID', String(servicePid), '/F'], { windowsHide: true, timeout: 8000 })
      assert.notEqual(lingering.status, 0, 'the service process is already gone (taskkill fails to find it)')
      assert.equal(existsSync(launcher.dir), true, 'faulted keeps the record dir until the launch is recycled')

      // With the helper gone there is no desktop exit notification left: the operator shuts
      // the launcher down (SIGINT path), which reclaims everything.
      assert.equal(await controlCommand(info.port, 'quit'), 'quitting')
      await launcher.shutdown({ reason: 'operator shutdown after bridge fault' })
      await launcher.waitUntilState('closed')
      assert.equal(existsSync(launcher.dir), false)
      assert.equal(existsSync(join(lab.root, POINTER_NAME)), false)
      assert.equal(existsSync(join(lab.root, LOCK_NAME)), false)
    } finally {
      try { if (lab.launcher.state !== 'closed') await lab.launcher.shutdown() } catch { /* gone */ }
      try { await lab.mock.close() } catch { /* gone */ }
      cleanupRoot(lab.root)
    }
  })
}
