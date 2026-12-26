#!/usr/bin/env node
/**
 * The shared desktop launcher (option A: one explicit shared App Server per desktop launch).
 *
 * One user entry starts one desktop and one App Server for that launch:
 *   validate the original entry → take the single-instance lock → create the user-private
 *   launch dir (short, ACL-locked path) → open the desktop endpoint → launch the original
 *   chain with only this tree's WS URL → validate the desktop peer (pid + executable) →
 *   start the launch's own service → confirm the service identity through a real connection
 *   (initialize codexHome pin + server/diagnostics pid, never a socket-file stat) → open the
 *   desktop relay → record state `open`.
 *
 * Lifetime follows the desktop main process only: tray, window close, connection drops and
 * dispatcher exits never end the service. A true desktop exit (process-handle notification)
 * drains: service stopped, bridge retired, private dir and pointer removed, lock released —
 * only this launch's own resources. A service or bridge dying first flips to `faulted`:
 * dispatch stops, nothing is restarted, the user is told to reopen the desktop.
 *
 * Duplicate starts are refused while a launcher lives; a stale lock from a dead launcher is
 * taken over atomically. Connection parameters exist only in this process tree and in the
 * user-private per-launch record — never in global scope.
 *
 * CLI: node launcher/desktop-launcher.mjs --config <config.json> [--state-root <dir>]
 * Library: new DesktopLauncher({ stateRoot, config, platform }).start()
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireLock } from './lock.mjs'
import {
  buildLaunchChildEnv, buildServiceChildEnv, guardPrivatePath, initialLaunchRecord,
  newLaunchId, probeExeVersion, resolveCodexExe, serializeRecord, serviceCommand,
} from './platforms/common.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { createProxyTransport } from '../mcp/desktop/transport.mjs'
import { attachRelay, buildDesktopRelay } from './relay.mjs'

export const POINTER_NAME = 'current-launch.json'
export const RECORD_NAME = 'launch-record.json'
export const LOCK_NAME = 'launcher.lock'

const DEFAULT_TIMEOUTS = Object.freeze({
  desktopArriveMs: 75000,
  serviceReadyMs: 20000,
  backendLinkMs: 10000,
  serviceExitMs: 8000,
})
const READY_PACE_MS = 300

function loadPlatformAdapter(name) {
  if (name === process.platform) {
    return import(`./platforms/${name}.mjs`).then((module) => module.default ?? module)
  }
  throw new Error(`the launcher configuration requests platform ${name} but this process runs on ${process.platform}; refusing to mix platform layers`)
}

function atomicWrite(path, text) {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, path)
}

export class DesktopLauncher {
  /**
   * `platform` defaults to this process's platform module; tests inject fakes with the same
   * shape. `connect` defaults to the real desktop session library used to confirm the
   * service identity; fast tests inject an in-process fake so the state machine can run
   * without a Codex executable — the real identity path is exercised by the launcher lab.
   */
  constructor({ stateRoot, config, platform, connect = { createProxyTransport, connectDesktopSession }, log = () => {} } = {}) {
    if (typeof stateRoot !== 'string' || stateRoot.trim() === '') throw new Error('DesktopLauncher: stateRoot is required')
    if (config === null || typeof config !== 'object') throw new Error('DesktopLauncher: config is required')
    this.stateRoot = resolve(stateRoot)
    this.config = config
    this.platformPromise = platform ? Promise.resolve(platform) : loadPlatformAdapter(config.platform ?? process.platform)
    this._connect = connect
    this.log = log
    this.state = 'idle'
    this.stateReason = null
    this.launchId = null
    this.dir = null
    this.record = null
    this.lockPath = join(this.stateRoot, LOCK_NAME)
    this.pointerPath = join(this.stateRoot, POINTER_NAME)
    this.events = []
    this.eventHandlers = new Set()
    this._started = false
    this._closed = false
    this._lock = null
    this._bridge = null
    this._chain = null
    this._service = null
    this._serviceEnv = null
    this._peerPid = null
    this._desktopPid = null
    this._linked = false
    this._faulted = false
    this._pointerWritten = false
  }

  onEvent(handler) {
    this.eventHandlers.add(handler)
    return () => this.eventHandlers.delete(handler)
  }

  emit(event) {
    this.events.push({ at: Date.now(), ...event })
    this.log(`[${event.type}] ${JSON.stringify(event.payload ?? {})}`)
    for (const handler of [...this.eventHandlers]) {
      try { handler(event) } catch { /* a listener must not break the launcher */ }
    }
  }

  async transition(state, reason = null, { recordPatch = {} } = {}) {
    if (this.state === 'closed') return
    this.state = state
    this.stateReason = reason
    if (this.record !== null) {
      this.record = { ...this.record, ...recordPatch, state, stateReason: reason }
      atomicWrite(join(this.dir, RECORD_NAME), serializeRecord(this.record))
    }
    this.emit({ type: 'state', payload: { state, reason } })
  }

  get recordPath() {
    return this.dir === null ? null : join(this.dir, RECORD_NAME)
  }

  /**
   * The relay uses the same verified client and pending-chat identity as the installed MCP.
   * The desktop might disconnect after this snapshot, so the live gate still runs per call.
   */
  relayConnection() {
    if (this._service === null || this._serviceEnv === null || this.record === null) return null
    if (this.record.service?.pid === null || this.record.service?.pid === undefined) return null
    const sockPath = this.record.endpoints?.sockPath
    if (typeof sockPath !== 'string' || sockPath === '') return null
    return { exe: this.record.service.exe, codexHome: this.record.codexHome }
  }

  /** Advertise the one listening workspace and cycle in the private record used by MCP. */
  setRelayBinding(binding) {
    if (!this.record || (binding === null && !this.record.relay)) return
    if (binding !== null && this.state !== 'open') throw new Error('the desktop is no longer open')
    const next = { ...this.record, relay: binding }
    atomicWrite(this.recordPath, serializeRecord(next))
    this.record = next
  }

  /** Bounded wait for a launcher state; rejects with the state reason on faulted. */
  waitUntilState(wanted, { timeoutMs = 30000 } = {}) {
    return new Promise((resolveWait, rejectWait) => {
      if (this.state === wanted) { resolveWait(); return }
      // A faulted launch can still legitimately reach `closed`/`draining` (the desktop exits
      // later, or the operator shuts down) — only terminal-dead ends reject up front.
      if (this.state === 'faulted' && wanted !== 'faulted' && wanted !== 'closed' && wanted !== 'draining') {
        rejectWait(new Error(`the launcher is already faulted (${this.stateReason}); wanted ${wanted}`))
        return
      }
      const timer = setTimeout(() => {
        off()
        rejectWait(new Error(`the launcher stayed in ${this.state}${this.stateReason === null ? '' : ` (${this.stateReason})`} instead of reaching ${wanted} within ${timeoutMs}ms`))
      }, timeoutMs)
      const off = this.onEvent((event) => {
        if (event.type !== 'state') return
        if (event.payload.state === wanted) { clearTimeout(timer); off(); resolveWait() }
        if (event.payload.state === 'faulted' && wanted !== 'faulted') {
          clearTimeout(timer)
          off()
          rejectWait(new Error(`the launcher faulted before ${wanted}: ${event.payload.reason}`))
        }
      })
    })
  }

  async #entryLaunch() {
    const platform = await this.platformPromise
    const located = platform.locateEntry(this.config)
    if (!located.ok) throw Object.assign(new Error(located.reason), { code: 'entry-refused' })
    return { platform, located }
  }

  /**
   * Boot this launch. Only this launcher's own resources are created, and on any refusal or
   * failure everything already created is reclaimed before the error surfaces.
   */
  async start() {
    if (this._started) throw new Error('DesktopLauncher.start: already started')
    this._started = true
    const timeouts = { ...DEFAULT_TIMEOUTS, ...this.config.timeouts }
    let platform
    let located
    try {
      ({ platform, located } = await this.#entryLaunch())
      this._platform = platform
      mkdirSync(this.stateRoot, { recursive: true, mode: 0o700 })
      this.launchId = newLaunchId()
      this._lock = acquireLock(this.lockPath, { executablePath: process.execPath, launchId: this.launchId })
      if (!this._lock.ok) {
        const failure = this._lock
        throw Object.assign(new Error(failure.reason), { code: `lock-${failure.code}`, holderPid: failure.holderPid ?? null })
      }
      this.dir = platform.createLaunchDir(this.stateRoot, this.launchId)
      if (!this.config.codexHome || !isAbsolute(this.config.codexHome)) {
        throw Object.assign(new Error('the configured codexHome must be absolute'), { code: 'codex-home-missing' })
      }
      const codexHome = resolve(this.config.codexHome)
      if (!existsSync(codexHome)) {
        throw Object.assign(new Error(`the configured codexHome does not exist: ${codexHome}`), { code: 'codex-home-missing' })
      }
      const sockPath = join(this.dir, 'rpc.sock')
      guardPrivatePath({ dir: this.dir, sockPath })
      mkdirSync(join(this.dir, 'user'), { recursive: true })

      const exe = resolveCodexExe({ codexExe: this.config.service?.exe })
      const version = probeExeVersion(exe, { env: buildServiceChildEnv({ codexHome }) })
      if (!version) throw Object.assign(new Error('the installed CLI could not be version-probed; check the configured executable before opening the desktop'), { code: 'invalid-cli' })
      this.record = initialLaunchRecord({
        launchId: this.launchId, launcherPid: process.pid, platform: platform.id,
        codexHome, sockPath, service: { exe, version },
      })

      this._bridge = await platform.openBridge({
        sockPath, peerExe: located.executablePath,
        onEvent: (line) => this.#bridgeEvent(line),
      })
      this.record.endpoints = { ...this.record.endpoints, pipeName: this._bridge.pipeName ?? null, desktopUrl: this._bridge.desktopUrl }
      this.record.bridge = { kind: this._bridge.kind ?? null, pid: this._bridge.child?.pid ?? null }
      atomicWrite(this.pointerPath, JSON.stringify({ launchId: this.launchId, dir: this.dir, pid: process.pid }, null, 2))
      this._pointerWritten = true
      atomicWrite(join(this.dir, RECORD_NAME), serializeRecord(this.record))
      await this.transition('starting')

      // Pin the configuration home on both sides of the connection.
      const chain = platform.buildLaunchChain({
        entry: { ...located, workingDirectory: located.workingDirectory ?? this.config.entry?.workingDirectory ?? null },
        wsUrl: this._bridge.desktopUrl,
        env: buildLaunchChildEnv({ wsUrl: this._bridge.desktopUrl, codexHome }),
      })
      this._chain = this.#spawnChain(platform, chain)

      const peer = await this.#awaitDesktopPeer(timeouts.desktopArriveMs)
      const requireLoopback = this.config.service?.desktopLoopbackProxy === true
      if (requireLoopback && platform.id !== 'win32') throw new Error('desktop loopback proxy detection requires Windows')
      const desktop = platform.id === 'win32'
        ? platform.resolveDesktopProcess({
            peerPid: peer.pid, peerStart: peer.started, executablePath: located.executablePath,
            launchAfter: Date.parse(this.record.createdAt), requireLoopback,
          })
        : { pid: peer.pid }
      this._desktopPid = desktop.pid
      this.#wireDesktopExit(platform, desktop.started)

      await this.#startService(platform, { exe, codexHome, sockPath, proxy: desktop.proxy })
      await this.#confirmServiceIdentity({ exe, codexHome, sockPath, env: this._serviceEnv, timeoutMs: timeouts.serviceReadyMs })

      // Identity confirmed: only now does the relay open toward the validated peer.
      this._bridge.command?.('enable-backend')
      await this.#awaitBackendLink(timeouts.backendLinkMs)

      await this.transition('open', null, {
        recordPatch: {
          service: { ...this.record.service, pid: this._service.child.pid, startedAt: new Date().toISOString() },
          desktop: { ...this.record.desktop, pid: this._desktopPid, peerPid: this._peerPid, connectionId: this.launchId, connectedAt: new Date().toISOString() },
        },
      })
      // Opt in only after verifying this launch. A relay binding failure disables automatic
      // scheduling without taking the desktop or manual dispatch down with it.
      if (this.config.relay) {
        const log = (line) => this.emit({ type: 'relay', payload: { line } })
        try {
          const relay = await buildDesktopRelay({ config: this.config, launcher: this, log })
          if (relay !== null) attachRelay(this, relay)
        } catch (error) {
          log(`disabled: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return this
    } catch (error) {
      this.emit({ type: 'start-failed', payload: { reason: error.message, code: error.code ?? null } })
      if (!this._faulted) await this.#recycle({ keepRecordForDiagnostics: false }).catch(() => {})
      throw error
    }
  }

  #spawnChain(platform, chain) {
    const handle = platform.spawnChain?.(chain) ?? null
    const child = handle?.child ?? null
    if (child !== null && (platform.chainIsDesktop ?? platform.id !== 'win32')) {
      // Direct-child platforms: the chain *is* the desktop main process. On Windows the
      // bootstrap script (wscript/vbs/powershell) legitimately exits before the desktop dials
      // the pipe, so a chain exit there is not a fault — the arrive timeout is.
      child.once('exit', (code, signal) => {
        this.emit({ type: 'chain-exit', payload: { code, signal } })
        if ((this.state === 'starting' || this.state === 'idle') && this._desktopPid === null) {
          void this.#fault(`the launch chain exited before any desktop peer arrived (code ${code}, signal ${signal})`)
        }
      })
    }
    return handle
  }

  #bridgeEvent(line) {
    this.emit({ type: 'bridge-event', payload: { line } })
    const space = line.indexOf(' ')
    const kind = space < 0 ? line : line.slice(0, space)
    const rest = space < 0 ? '' : line.slice(space + 1)
    switch (kind) {
      case 'peer': {
        // Windows pins a process incarnation. A reconnect never changes the owner.
        const match = /^(\d+) (?:(\d{17,19}) )?(.+)$/.exec(rest)
        if (!match) break
        const [, rawPid, started, exe] = match
        if (this._peerPid !== null) break
        this._peerPid = Number(rawPid)
        this.emit({ type: 'desktop-peer', payload: { pid: this._peerPid, started, exe } })
        break
      }
      case 'connected': {
        // Split off only the pid prefix of the remainder itself — the whole-line space index
        // would make `rest.slice(0, -1)` drop the last digit when no further field follows.
        const pidSpace = rest.indexOf(' ')
        const pid = Number(pidSpace < 0 ? rest : rest.slice(0, pidSpace))
        this._linked = true
        this.emit({ type: 'desktop-linked', payload: { pid } })
        if (this.state === 'desktop-lost') {
          void this.transition('open', null, { recordPatch: { desktop: { ...this.record.desktop, connectionId: newLaunchId(), connectedAt: new Date().toISOString(), disconnectedAt: null } } })
        }
        break
      }
      case 'disconnected': {
        const pidSpace = rest.indexOf(' ')
        const pid = Number(pidSpace < 0 ? rest : rest.slice(0, pidSpace))
        this._linked = false
        this.emit({ type: 'desktop-disconnected', payload: { pid } })
        // The connection dropped, but the desktop process is still watched and alive: pause
        // new dispatch, keep the service, allow only this pid to reconnect.
        if (this.state === 'open') {
          void this.transition('desktop-lost', 'the desktop connection dropped; new dispatch pauses until the same desktop reconnects', {
            recordPatch: { desktop: { ...this.record.desktop, disconnectedAt: new Date().toISOString() } },
          })
        }
        break
      }
      case 'peer-rejected':
        this.emit({ type: 'desktop-peer-rejected', payload: { line } })
        break
      case 'desktop-exited': {
        const pid = Number(rest)
        this.emit({ type: 'desktop-exit', payload: { pid } })
        void this.#desktopExited()
        break
      }
      case 'service-watched':
        break
      case 'stage':
        this.emit({ type: 'bridge-stage', payload: { stage: rest } })
        break
      case 'helper-exit':
        // The bridge is gone (and its kill-on-close job retires the service): abnormal end —
        // stop dispatch, never restart, ask for a desktop reopen.
        if (this.state === 'open' || this.state === 'desktop-lost' || this.state === 'starting') {
          this.#fault('the desktop bridge exited unexpectedly; the launch must be reopened on the desktop')
        }
        break
      default:
        break
    }
  }

  #awaitDesktopPeer(timeoutMs) {
    return new Promise((resolvePeer, rejectPeer) => {
      const timer = setTimeout(() => {
        off()
        rejectPeer(Object.assign(new Error(`no desktop peer arrived within ${timeoutMs}ms; no service was started — check the original launch chain output`), { code: 'desktop-timeout' }))
      }, timeoutMs)
      const off = this.onEvent((event) => {
        if (event.type === 'desktop-peer') { clearTimeout(timer); off(); resolvePeer(event.payload) }
        if (event.type === 'state' && event.payload.state === 'faulted') {
          clearTimeout(timer)
          off()
          rejectPeer(new Error(`the launch faulted before the desktop peer arrived: ${event.payload.reason}`))
        }
      })
    })
  }

  #wireDesktopExit(platform, started) {
    if (platform.id === 'win32') {
      // Watch the desktop main process even if its utility drops the connection or exits.
      this._bridge.command?.(`watch-desktop ${this._desktopPid} ${started}`)
    } else {
      this._chain?.child?.once('exit', () => { void this.#desktopExited() })
    }
  }

  async #startService(platform, { exe, codexHome, sockPath, proxy }) {
    const { exe: serviceExe, args } = serviceCommand({ exe, sockPath })
    const env = buildServiceChildEnv({ codexHome, overrides: this.config.service?.env ?? null })
    if (proxy) {
      // Windows env keys are case-insensitive but Node deduplicates by spelling at spawn.
      for (const key of Object.keys(env)) if (Object.hasOwn(proxy, key.toUpperCase())) delete env[key]
      Object.assign(env, proxy)
    }
    this._serviceEnv = env
    this._service = platform.spawnService({ exe: serviceExe, args, cwd: join(this.dir, 'user'), env })
    this._service.child.once('exit', (code, signal) => {
      this.emit({ type: 'service-exit', payload: { code, signal } })
      if (this.state === 'starting') {
        this.#fault(`the service exited during startup (code ${code}, signal ${signal})`)
      } else if (this.state === 'open' || this.state === 'desktop-lost') {
        // Abnormal service death while the desktop lives: stop dispatch, never restart.
        this.#fault('the launch service exited unexpectedly; new dispatch stops — reopen the desktop to start a new launch')
      }
    })
    if (platform.id === 'win32') {
      const watched = new Promise((resolveWatch, rejectWatch) => {
        const timer = setTimeout(() => { offWatch(); rejectWatch(new Error('the bridge did not confirm the service job assignment')) }, 5000)
        const offWatch = this.onEvent((event) => {
          if (event.type === 'bridge-event' && event.payload?.line?.startsWith('service-watched')) {
            clearTimeout(timer); offWatch(); resolveWatch()
          }
        })
      })
      this._bridge.command?.(`watch-service ${this._service.child.pid}`)
      await watched
    }
  }

  /**
   * Readiness and identity in one: a real proxy connection whose `initialize` pins the home
   * and whose `server/diagnostics` answers the launched service's pid. A file stat would
   * never work on Windows (AF_UNIX reparse point), and a pid alone would not prove identity.
   */
  async #confirmServiceIdentity({ exe, codexHome, sockPath, env, timeoutMs }) {
    const startedAt = Date.now()
    const exitDetail = () => `code ${this._service.child.exitCode}, signal ${this._service.child.signalCode}`
    for (;;) {
      if (this._service.child.exitCode !== null || this._service.child.signalCode !== null) {
        throw Object.assign(new Error(`the service exited before accepting a connection (${exitDetail()})`), { code: 'service-exited' })
      }
      if (Date.now() - startedAt > timeoutMs) {
        throw Object.assign(new Error(`the service did not accept an identity check within ${timeoutMs}ms (still running; ${exitDetail()})`), { code: 'service-ready-timeout' })
      }
      let probe = null
      try {
        const transport = await this._connect.createProxyTransport({ exe, sock: sockPath, env, handshakeTimeoutMs: 2000 })
        probe = await this._connect.connectDesktopSession({
          transport, clientName: 'sw-desktop-launcher', expectedCodexHome: codexHome, timeoutMs: 3000,
        })
        const identity = await probe.call('server/diagnostics', {}, { timeoutMs: 3000 })
        if (identity?.process?.id === this._service.child.pid) {
          probe.close()
          return
        }
        probe.close()
        throw Object.assign(new Error(`server/diagnostics answered pid ${identity?.process?.id}, expected the launched ${this._service.child.pid}`), { code: 'service-identity-mismatch' })
      } catch (error) {
        try { probe?.close() } catch { /* already gone */ }
        if (error.code === 'service-identity-mismatch') throw error
        if (this._service.child.exitCode !== null || this._service.child.signalCode !== null) {
          throw Object.assign(new Error(`the service exited before accepting a connection (${exitDetail()})`), { code: 'service-exited' })
        }
      }
      await new Promise((resolvePace) => setTimeout(resolvePace, READY_PACE_MS))
    }
  }

  async #awaitBackendLink(timeoutMs) {
    if (this._platform.id !== 'win32') return
    if (this._linked === true) return
    await new Promise((resolveLink, rejectLink) => {
      const timer = setTimeout(() => {
        off()
        rejectLink(Object.assign(new Error(`the desktop link did not complete its websocket upgrade within ${timeoutMs}ms`), { code: 'backend-link-timeout' }))
      }, timeoutMs)
      const off = this.onEvent((event) => {
        if (event.type === 'desktop-linked') { clearTimeout(timer); off(); resolveLink() }
        if (event.type === 'state' && event.payload.state === 'faulted') {
          clearTimeout(timer)
          off()
          rejectLink(new Error(`the launch faulted before the desktop link opened: ${event.payload.reason}`))
        }
      })
    })
  }

  async #fault(reason) {
    if (this._faulted || this.state === 'closed' || this.state === 'draining') return
    this._faulted = true
    await this.transition('faulted', reason)
    if (this._desktopPid === null) {
      // No desktop ever locked this launch, so no exit notification can ever arrive: reclaim
      // everything now instead of holding the lock on a launch that cannot resume.
      await this.#recycle({ keepRecordForDiagnostics: false })
      this.emit({ type: 'recycled', payload: { launchId: this.launchId } })
    }
  }

  async #desktopExited() {
    if (this.state === 'closed' || this.state === 'draining') return
    this.emit({ type: 'recycle-begin', payload: { reason: 'desktop-exited' } })
    await this.#recycle({ keepRecordForDiagnostics: false })
    this.emit({ type: 'recycled', payload: { launchId: this.launchId } })
  }

  /**
   * Reclaim exactly this launch's own resources: service first, then bridge/lock/pointer/dir.
   * Never touches third-party processes, other launches' directories, or the user config.
   */
  async #recycle({ keepRecordForDiagnostics }) {
    if (this._closed) return
    this._closed = true
    await this.transition('draining', 'recycling this launch', { recordPatch: {} })
    const platform = this._platform
    if (this._service !== null) {
      const child = this._service.child
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolveExit) => child.once('exit', resolveExit))
        try { platform.killTree(child) } catch { /* already gone */ }
        await Promise.race([exited, new Promise((resolveTimeout) => setTimeout(resolveTimeout, DEFAULT_TIMEOUTS.serviceExitMs))])
      }
    }
    try { this._bridge?.dispose?.() } catch { /* already gone */ }
    try { this._chain?.child?.kill?.() } catch { /* already gone */ }
    // Ownership: only remove the pointer and dir this instance actually wrote — a refused
    // duplicate shares the same paths with the live launch and must not touch them.
    if (this._pointerWritten) {
      try { rmSync(this.pointerPath, { force: true }) } catch { /* nothing to remove */ }
    }
    try { this._lock?.release() } catch { /* already released */ }
    if (!keepRecordForDiagnostics && this.dir !== null) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try { rmSync(this.dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); break } catch {
          await new Promise((resolveRetry) => setTimeout(resolveRetry, 250))
        }
      }
    }
    // The record lived in the recycled dir: it is gone with it, so the closing transition
    // must not try to write it back.
    this.record = null
    await this.transition('closed', null, {})
  }

  /** Graceful shutdown from any state (SIGINT, operator request): drain, then recycle. */
  async shutdown({ reason = 'shutdown requested' } = {}) {
    if (this._closed && this.state === 'closed') return
    await this.#recycle({ keepRecordForDiagnostics: false })
    this.stateReason = reason
  }
}

export function platformFor(name = process.platform) {
  return loadPlatformAdapter(name)
}

function parseArgs(argv) {
  const out = { config: null, stateRoot: null, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--config') out.config = argv[++i]
    else if (arg.startsWith('--config=')) out.config = arg.slice('--config='.length)
    else if (arg === '--state-root') out.stateRoot = argv[++i]
    else if (arg.startsWith('--state-root=')) out.stateRoot = arg.slice('--state-root='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (out.config === null && !out.help) throw new Error('--config <config.json> is required')
  return out
}

/** CLI: run one launch; SIGINT drains. The desktop's true exit is the normal end. */
export async function runCli(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.help) {
    console.log('usage: node launcher/desktop-launcher.mjs --config <config.json> [--state-root <dir>]')
    console.log('config: { "codexHome": "...", "platform": "win32|darwin|linux", "entry": { platform-specific }, "service": { "exe": "..." }, "relay": { "workspaceRoot": "...", "cycle": "..." } }')
    return 0
  }
  const config = JSON.parse(readFileSync(resolve(options.config), 'utf8'))
  const launcher = new DesktopLauncher({ stateRoot: options.stateRoot ?? (await platformFor(config.platform ?? process.platform)).defaultStateRoot(), config })
  launcher.onEvent((event) => {
    if (event.type === 'state') console.log(`[launcher] state ${event.payload.state}${event.payload.reason === null ? '' : `: ${event.payload.reason}`}`)
    if (event.type === 'desktop-peer') console.log(`[launcher] desktop peer pid ${event.payload.pid}`)
    if (event.type === 'start-failed') console.error(`[launcher] start failed: ${event.payload.reason}`)
    if (event.type === 'relay') console.log(`[relay] ${event.payload.line}`)
  })
  const signalShutdown = () => { void launcher.shutdown({ reason: 'interrupted' }) }
  process.once('SIGINT', signalShutdown)
  process.once('SIGTERM', signalShutdown)
  try {
    await launcher.start()
  } catch (error) {
    console.error(`[launcher] refused: ${error.message}`)
    return error.code === 'lock-duplicate' ? 2 : 1
  }
  console.log(`[launcher] shared desktop is open (launch ${launcher.launchId}); quit the desktop to end it`)
  if (launcher.state === 'faulted') {
    console.error('[launcher] the launch faulted — new dispatch stops. Reopen the desktop to start again.')
    return 1
  }
  if (launcher.state === 'closed') return 0
  await new Promise((resolveExit) => {
    launcher.onEvent((event) => {
      if (event.type === 'state' && event.payload.state === 'faulted') {
        console.error('[launcher] the launch faulted — new dispatch stops. Reopen the desktop to start again.')
      }
      if (event.type === 'state' && event.payload.state === 'closed') resolveExit()
    })
  })
  return 0
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code }).catch((error) => {
    console.error(`[launcher] ERROR: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
