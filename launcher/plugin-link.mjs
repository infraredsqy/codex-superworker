/**
 * The plugin connection layer: how a SuperWorker MCP process (possibly from the packed
 * release, in its own process tree) attaches to the one shared App Server of the *current*
 * desktop launch — or explains, precisely, why it must not.
 *
 * It reuses the existing desktop session library only (transport/session/dispatch); no new
 * node operations are introduced here. Every refusal carries its reason:
 * - no protected launch record → the shared entry is not open. The normal entry supports
 *   planning and dispatch to DSH and Antigravity. This layer never forwards anywhere.
 * - a stale pointer or record (launch dir gone) → the desktop was closed; reopen it
 * - record state `starting` / `desktop-lost` / `faulted` / `draining` → dispatch paused or
 *   stopped; `faulted` and `draining` mean the desktop must be reopened
 * - identity checks bind to the same launch: `initialize` pins the record's codexHome and
 *   `server/diagnostics` must answer the recorded service pid; the recorded service
 *   executable and version must still be what the record says (service generation, path or
 *   version drift refuses dispatch). Each connection has its own identity: the caller compares
 *   the launch `epoch` captured when a chat was created against the epoch at send time.
 *
 * The record lives inside the user-private per-launch dir; connection parameters are read
 * from this launch record or inherited through the process tree — nothing is scanned on
 * default sockets, no TCP port is opened, and nothing is written to global scope.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { connectDesktopSession, sameFilePath } from '../mcp/desktop/session.mjs'
import { createProxyTransport } from '../mcp/desktop/transport.mjs'
import { readServiceIdentity } from '../mcp/desktop/dispatch.mjs'
import { buildLaunchChildEnv, probeExeVersion } from './platforms/common.mjs'
import { POINTER_NAME, RECORD_NAME } from './desktop-launcher.mjs'

/** Forward a folder to the running desktop's single-instance handler. Only the project
 * notification on the verified service confirms registration, never the child exit code. */
export function openDesktopProject(client, root, start = spawn) {
  const { desktop, endpoints, codexHome } = client.record
  if (!client.check().ok) throw new Error('the shared desktop is no longer running')
  const env = buildLaunchChildEnv({ wsUrl: endpoints.desktopUrl, codexHome })
  const child = start(desktop.exe, ['--open-project', root], { env, windowsHide: true, stdio: 'ignore' })
  child.unref()
  return new Promise((resolveExit, reject) => {
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolveExit() : reject(new Error('desktop command exited with ' + code)))
  })
}

/**
 * Read-only summary for install and diagnostics: pointer + record + availability in one
 * answer, side-effect free.
 */
export function describeLaunch({ stateRoot }) {
  const pointer = readLaunchPointer({ stateRoot })
  if (!pointer.ok) return { ok: false, code: pointer.code, reason: pointer.reason }
  const record = readLaunchRecord({ stateRoot, pointer: pointer.pointer })
  if (!record.ok) return { ok: false, code: record.code, reason: record.reason }
  return {
    ok: true,
    launchId: record.record.launchId,
    epoch: record.epoch,
    state: record.record.state,
    stateReason: record.record.stateReason ?? null,
    codexHome: record.record.codexHome,
    service: record.record.service,
    desktop: record.record.desktop,
    endpoints: record.endpoints,
    availability: dispatchAvailability(record.record),
  }
}

/** The protected pointer written by the launcher while it lives; removed on clean recycle. */
export function readLaunchPointer({ stateRoot }) {
  const pointerPath = join(resolve(stateRoot), POINTER_NAME)
  let text
  try { text = readFileSync(pointerPath, 'utf8') } catch {
    return { ok: false, code: 'no-launcher', reason: 'no shared desktop launch is recorded — open SuperWorker Desktop for Codex dispatch and the panel. The normal entry supports planning and dispatch to DSH and Antigravity. Nothing is auto-forwarded.' }
  }
  let pointer
  try {
    pointer = JSON.parse(text)
    if (pointer === null || typeof pointer !== 'object' || typeof pointer.dir !== 'string' || typeof pointer.launchId !== 'string') {
      return { ok: false, code: 'corrupt', reason: `the launch pointer is not a readable launch record: ${pointerPath}` }
    }
  } catch {
    return { ok: false, code: 'corrupt', reason: `the launch pointer is not valid JSON: ${pointerPath}` }
  }
  return { ok: true, pointer, pointerPath }
}

/**
 * The per-launch record inside the private dir; a vanished dir means the launch ended.
 * `pointer` is the raw pointer object ({ launchId, dir, pid }), i.e. `readLaunchPointer(...).pointer`.
 */
export function readLaunchRecord({ stateRoot, pointer }) {
  const dir = resolve(pointer.dir)
  const recordPath = join(dir, RECORD_NAME)
  let text
  try { text = readFileSync(recordPath, 'utf8') } catch {
    return { ok: false, code: 'stale', reason: `the recorded launch directory is gone (the desktop was closed or the launch was recycled): ${recordPath}` }
  }
  let record
  try {
    record = JSON.parse(text)
    if (record === null || typeof record !== 'object' || typeof record.launchId !== 'string' || typeof record.state !== 'string') {
      return { ok: false, code: 'corrupt', reason: `the launch record is not a readable launch record: ${recordPath}` }
    }
  } catch {
    return { ok: false, code: 'corrupt', reason: `the launch record is not valid JSON: ${recordPath}` }
  }
  if (record.launchId !== pointer.launchId) {
    return { ok: false, code: 'stale', reason: `the pointer names launch ${pointer.launchId} but the record names ${record.launchId}; the desktop was reopened between reads` }
  }
  const endpoints = record.endpoints ?? {}
  if (typeof endpoints.sockPath !== 'string' || endpoints.sockPath === '') {
    return { ok: false, code: 'corrupt', reason: `the launch record carries no private endpoint path: ${recordPath}` }
  }
  return { ok: true, record, dir, recordPath, epoch: record.desktop?.connectionId ?? record.launchId, endpoints }
}

/** A reconnect of the same desktop invalidates the previous connection identity. */
export function readLaunchEpoch({ stateRoot }) {
  const current = describeLaunch({ stateRoot })
  if (!current.ok) return current
  if (!current.availability.allowed) return { ok: false, ...current.availability }
  return { ok: true, epoch: current.epoch }
}
export function epochChanged(a, b) {
  return a !== b
}

/**
 * The dispatch gate over the launch state. Only `open` allows dispatch; every other state
 * names what the user should do (wait, reconnect, or reopen the desktop).
 */
export function dispatchAvailability(record) {
  switch (record?.state) {
    case 'open':
      return { allowed: true, code: 'open', reason: null }
    case 'starting':
      return { allowed: false, code: 'starting', reason: 'the shared service is still starting; dispatch is not open yet' }
    case 'desktop-lost':
      return { allowed: false, code: 'desktop-lost', reason: 'the desktop connection dropped; new dispatch pauses until the same desktop reconnects' }
    case 'faulted':
      return { allowed: false, code: 'faulted', reason: 'the desktop bridge or its service exited abnormally — reopen the desktop to start a new launch (no restart happens on its own)' }
    case 'draining':
      return { allowed: false, code: 'draining', reason: 'this launch is shutting down; reopen the desktop to start a new launch' }
    default:
      return { allowed: false, code: 'unknown', reason: `the launch record state is unreadable: ${JSON.stringify(record?.state ?? null)}` }
  }
}

/**
 * Bind a live session to this exact launch: the recorded service executable and version must
 * still be the recorded ones (path/version trust), and `server/diagnostics` must answer the
 * recorded service pid (no service generation drift). The codexHome pin already happened in
 * `connectDesktopSession`; this closes the same-launch binding.
 */
export async function verifySameLaunch({ session, record, verifyVersion = true }) {
  const serviceExe = record?.service?.exe
  if (typeof serviceExe !== 'string' || serviceExe === '' || !isAbsolute(serviceExe) || !existsSync(serviceExe)) {
    return { ok: false, code: 'exe', reason: `the recorded service executable is missing or unusable: ${JSON.stringify(serviceExe ?? null)} — reopen the desktop` }
  }
  const recordedVersion = record?.service?.version ?? null
  if (verifyVersion) {
    // An unverified recorded version is exactly "version not trustworthy": refuse instead of
    // comparing against nothing.
    if (recordedVersion === null) {
      return { ok: false, code: 'version', reason: 'the launch record carries no verified service version; refusing dispatch — reopen the desktop' }
    }
    const current = probeExeVersion(serviceExe, { env: { ...process.env, CODEX_HOME: record.codexHome } })
    if (current === null) {
      return { ok: false, code: 'version', reason: 'the service executable could not be version-probed; refusing dispatch' }
    }
    if (current !== recordedVersion) {
      return { ok: false, code: 'version', reason: `the service executable changed version since the launch (recorded ${JSON.stringify(recordedVersion)}, now ${JSON.stringify(current)}); refusing dispatch — reopen the desktop` }
    }
  }
  const recordedPid = record?.service?.pid
  if (typeof recordedPid !== 'number') {
    return { ok: false, code: 'identity', reason: 'the launch record carries no confirmed service pid yet (the service is still starting or never opened)' }
  }
  const identity = await readServiceIdentity(session)
  if (identity.pid !== recordedPid) {
    return { ok: false, code: 'identity', reason: `server/diagnostics answered service pid ${identity.pid} but the record confirms ${recordedPid}; this is a different service generation — reopen the desktop` }
  }
  return { ok: true, pid: identity.pid }
}

// The installer adds this file to the plugin copy *before* Codex caches it.
// No workspace, process environment, default socket or user-supplied tool
// argument can redirect the dispatcher to an arbitrary CLI or endpoint.
export function readDesktopBinding(path = new URL('../mcp/desktop-binding.json', import.meta.url)) {
  try {
    const binding = JSON.parse(readFileSync(path, 'utf8'))
    if (['stateRoot', 'codexHome', 'exe'].every(k => typeof binding?.[k] === 'string' && isAbsolute(binding[k]))) {
      return { ok: true, binding }
    }
  } catch { /* ordinary entry or incomplete installation */ }
  return { ok: false, code: 'not-installed', reason: 'no valid SuperWorker installation binding. Install the plugin and use the shared desktop entry. Planning and dispatch to DSH and Antigravity remain available.' }
}

const changed = () => ({
  ok: false, code: 'launch-changed',
  reason: 'the desktop launch or connection changed. Reconcile the existing chat before proceeding',
})

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

// Check every path and process before spawning the recorded executable. A
// second read immediately before either write closes the asynchronous RPC gap.
export function inspectInstalledLaunch(binding, expected = null) {
  const { stateRoot, codexHome, exe } = binding
  const current = readLaunchPointer({ stateRoot })
  if (!current.ok) return current
  const { pointer } = current
  if (expected && expected.launchId !== pointer.launchId) return changed()
  const dir = join(stateRoot, 'l-' + pointer.launchId.slice(0, 8))
  if (!/^[a-f0-9]{32}$/.test(pointer.launchId) || !isAbsolute(pointer.dir) || !sameFilePath(dir, pointer.dir)) {
    return { ok: false, code: 'bad-pointer', reason: 'the pointer does not name this installation’s private launch directory' }
  }
  try {
    if (!sameFilePath(realpathSync(dir), join(realpathSync(stateRoot), 'l-' + pointer.launchId.slice(0, 8)))) return changed()
  } catch { return changed() }
  const loaded = readLaunchRecord({ stateRoot, pointer })
  if (!loaded.ok) return loaded
  const { record, epoch } = loaded
  const gate = dispatchAvailability(record)
  if (!gate.allowed) return { ok: false, ...gate }
  if (record.schema !== 1 || record.platform !== process.platform ||
      ![record.service?.exe, record.codexHome, record.endpoints.sockPath].every(value => typeof value === 'string' && isAbsolute(value)) ||
      !sameFilePath(record.service?.exe, exe) || !sameFilePath(record.codexHome, codexHome) ||
      !sameFilePath(record.endpoints.sockPath, join(dir, 'rpc.sock')) ||
      !/^[a-f0-9]{32}$/.test(record.desktop?.connectionId ?? '') ||
      pointer.pid !== record.launcherPid || !alive(pointer.pid) || !alive(record.desktop?.pid) ||
      !alive(record.desktop.peerPid) || !alive(record.service?.pid)) {
    return { ok: false, code: 'launch-mismatch', reason: 'this launch no longer matches the installed CLI, home, endpoint or live desktop processes; reopen the shared desktop' }
  }
  const identity = {
    launchId: record.launchId, epoch, servicePid: record.service.pid, desktopPid: record.desktop.pid,
    peerPid: record.desktop.peerPid, launcherPid: record.launcherPid, version: record.service.version,
  }
  if (expected && Object.keys(identity).some(k => identity[k] !== expected[k])) return changed()
  return { ...loaded, identity }
}

/**
 * One verified client of the current launch's shared service. Fails closed: any refusal
 * above surfaces with its reason, and a refused handshake never leaves a proxy child or
 * socket behind (the session library tears the transport down itself).
 */
export async function openVerifiedDesktopClient({
  stateRoot,
  clientName,
  clientVersion,
  grants = [],
  timeoutMs = 10000,
  verifyVersion = true,
  installation,
  expected,
}) {
  let record
  if (installation) {
    record = inspectInstalledLaunch(installation, expected)
  } else {
    const pointer = readLaunchPointer({ stateRoot })
    if (!pointer.ok) return pointer
    record = readLaunchRecord({ stateRoot, pointer: pointer.pointer })
  }
  if (!record.ok) return record
  const availability = dispatchAvailability(record.record)
  if (!availability.allowed) return { ok: false, code: availability.code, reason: availability.reason }
  const exe = installation?.exe ?? record.record.service?.exe
  if (typeof exe !== 'string' || exe === '') {
    return { ok: false, code: 'exe', reason: 'the launch record carries no service executable' }
  }
  let transport = null
  let session = null
  try {
    transport = await createProxyTransport({
      exe, sock: record.endpoints.sockPath, handshakeTimeoutMs: timeoutMs,
      env: { ...process.env, CODEX_HOME: record.record.codexHome },
    })
    session = await connectDesktopSession({
      transport,
      clientName,
      ...(clientVersion === undefined ? {} : { clientVersion }),
      expectedCodexHome: record.record.codexHome,
      grants,
      timeoutMs,
    })
  } catch (error) {
    // Every failure path must retire the per-client proxy child, not just the mismatch path
    // the session library already covers.
    try { session?.close() } catch { /* already gone */ }
    try { transport?.close() } catch { /* already gone */ }
    return {
      ok: false,
      code: 'connect',
      reason: `could not join the recorded shared service: ${error instanceof Error ? error.message : String(error)} — reopen the desktop if the launch ended`,
    }
  }
  let binding
  try {
    binding = await verifySameLaunch({ session, record: record.record, verifyVersion })
    if (binding.ok && installation) binding = inspectInstalledLaunch(installation, record.identity)
  } catch {
    binding = { ok: false, code: 'identity', reason: 'the connected service could not confirm its identity' }
  }
  if (!binding.ok) {
    session.close()
    return binding
  }
  return {
    ok: true, session, record: record.record, dir: record.dir, epoch: record.epoch,
    ...(installation ? { identity: record.identity, check: () => inspectInstalledLaunch(installation, record.identity) } : {}),
  }
}
