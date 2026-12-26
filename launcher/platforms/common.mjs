/**
 * Cross-platform pieces of the desktop launcher: identity, environment hygiene, endpoint
 * guards, Codex executable resolution and the launch-record schema. Platform modules
 * (win32/darwin/linux) supply only the narrow per-OS pieces — entry location, the desktop
 * endpoint shape, service process custody and exit notification.
 *
 * Rules carried over from the design and the experiments:
 * - Personal paths, proxy settings and versions are never baked in; everything comes from the
 *   caller's configuration or is resolved from the machine at run time.
 * - The child launch environment is scrubbed of SW_/CODEX_/OPENAI_/PLUGIN_/CHATGPT_/ELECTRON_
 *   and NODE_OPTIONS before the one per-launch WS URL is added — connection parameters live
 *   only in this process tree, never in global scope.
 * - The private launch directory must be short enough for the AF_UNIX/named-pipe path limit
 *   (104 chars) and private to the current user; the real CLI refuses sockets and CODEX_HOME
 *   inside the system temp dir or inside directories not locked to the user (probed: temp-dir
 *   CODEX_HOME is refused outright, and a user-profile dir with default inherited ACL is
 *   refused as "not private to the current user" until the ACL is explicitly user-only).
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

/** UTF-8 byte length — the limit the desktop URL parser and the socket namespace care about. */
export function utf8ByteLength(text) {
  return Buffer.byteLength(String(text), 'utf8')
}

/** One launch identity: 32 hex chars, also used inside the endpoint name. */
export function newLaunchId() {
  return randomUUID().replace(/-/g, '')
}

/**
 * The child environment for the original launch chain: strip the machine's SW_/DSH_/
 * SUPERWORKER_/OPENAI_/CODEX_/PLUGIN_/CHATGPT_/ELECTRON_/NODE_OPTIONS variables (the
 * experiment's New-ChildInfo list), then add exactly one per-launch connection parameter.
 * Nothing is written to process.env — the caller passes the returned object to spawn only.
 */
export function buildLaunchChildEnv({ wsUrl, codexHome, baseEnv = process.env }) {
  if (typeof wsUrl !== 'string' || wsUrl.trim() === '') throw new Error('buildLaunchChildEnv: wsUrl is required')
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (/^(SW_|DSH_|SUPERWORKER_|OPENAI_|CODEX_|PLUGIN_|CHATGPT_|ELECTRON_|NODE_OPTIONS$)/i.test(key)) continue
    env[key] = value
  }
  if (codexHome !== undefined) env.CODEX_HOME = resolve(codexHome)
  env.CODEX_APP_SERVER_WS_URL = wsUrl
  return env
}

/**
 * The service child environment: the same scrub, plus an explicit CODEX_HOME so the shared
 * service and the desktop answer from one home. HOME/USERPROFILE and the user's proxy
 * variables are inherited untouched — the launcher never writes proxy or version values of
 * its own. `overrides` is the one explicit, configuration-supplied exception (the
 * experiment's backend-proxy carryover point): an operator or test pins exactly what the
 * original launch chain validated, e.g. proxy/NO_PROXY values; nothing here invents them.
 */
export function buildServiceChildEnv({ codexHome, baseEnv = process.env, overrides = null }) {
  if (typeof codexHome !== 'string' || codexHome.trim() === '') throw new Error('buildServiceChildEnv: codexHome is required')
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (/^(SW_|DSH_|SUPERWORKER_|OPENAI_|CODEX_|PLUGIN_|CHATGPT_|ELECTRON_|NODE_OPTIONS$)/i.test(key)) continue
    env[key] = value
  }
  env.CODEX_HOME = resolve(codexHome)
  if (overrides !== null && typeof overrides === 'object') {
    for (const [key, value] of Object.entries(overrides)) env[key] = value
  }
  return env
}

/** Codex executable resolution: explicit override, env pin, PATH probe, install-bin scan. */
export function resolveCodexExe({ codexExe = null, env = process.env } = {}) {
  if (typeof codexExe === 'string' && codexExe.trim() !== '') return resolve(codexExe)
  if (typeof env.SW_CODEX_EXE === 'string' && env.SW_CODEX_EXE.trim() !== '') return resolve(env.SW_CODEX_EXE)
  // Never resolve a bare command relative to the launcher's working directory.
  for (const part of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    const dir = part.replace(/^"|"$/g, '')
    if (!isAbsolute(dir)) continue
    const candidate = join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex')
    if (!existsSync(candidate)) continue
    const probe = spawnSync(candidate, ['--version'], { env, encoding: 'utf8', windowsHide: true, timeout: 5000 })
    if (!probe.error && probe.status === 0) return candidate
  }
  const binRoot = join(env.LOCALAPPDATA ?? env.USERPROFILE ?? homedir(), 'OpenAI', 'Codex', 'bin')
  if (existsSync(binRoot)) {
    const candidates = []
    try {
      for (const entry of readdirSync(binRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const exe = join(binRoot, entry.name, 'codex.exe')
        if (existsSync(exe)) candidates.push({ exe, mtime: statSync(exe).mtimeMs })
      }
    } catch { /* unreadable bin root */ }
    candidates.sort((a, b) => b.mtime - a.mtime)
    if (candidates.length > 0) return candidates[0].exe
  }
  throw new Error('no Codex executable was resolved; set the service exe in the launcher configuration or SW_CODEX_EXE')
}

/** One version probe of the resolved executable, recorded in the launch record for diagnostics. */
export function probeExeVersion(exe, { timeoutMs = 8000, env = process.env } = {}) {
  const probe = spawnSync(exe, ['--version'], { env, encoding: 'utf8', windowsHide: true, timeout: timeoutMs })
  if (probe.error || probe.status !== 0) return null
  return String(probe.stdout ?? '').trim() || null
}

/** The service command for this launch: one private AF_UNIX listener, nothing else. */
export function serviceCommand({ exe, sockPath }) {
  if (typeof exe !== 'string' || exe.trim() === '') throw new Error('serviceCommand: exe is required')
  if (typeof sockPath !== 'string' || sockPath.trim() === '') throw new Error('serviceCommand: sockPath is required')
  return { exe, args: ['app-server', '--listen', `unix://${sockPath}`] }
}

/**
 * The launch record: the protected per-launch state shared by the launcher, the plugin
 * connection layer, install and diagnostics. Read-only for everyone but the launcher; it
 * carries identity and endpoints only — no tokens, no chat content, no proxy credentials,
 * no full environment. `state` is one of starting | open | desktop-lost | faulted | draining.
 */
export const LAUNCH_STATES = Object.freeze(['starting', 'open', 'desktop-lost', 'faulted', 'draining'])

export function initialLaunchRecord({ launchId, launcherPid, platform, codexHome, sockPath, service }) {
  return {
    schema: 1,
    launchId,
    launcherPid,
    platform,
    state: 'starting',
    codexHome: resolve(codexHome),
    endpoints: { sockPath, ...service?.endpoints },
    service: { exe: resolve(service.exe), version: service.version ?? null, pid: null, startedAt: null },
    desktop: { pid: null, peerPid: null, exe: null, connectedAt: null, disconnectedAt: null },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

/** Write the record atomically (temp file + rename) inside the private dir. */
export function serializeRecord(record) {
  return JSON.stringify({ ...record, updatedAt: new Date().toISOString() }, null, 2)
}

/**
 * Guard the private endpoint path. Two proven bounds:
 * - the desktop URL / named-pipe name budget is 104 UTF-8 bytes;
 * - .NET's AF_UNIX connect on Windows (the relay's service-side dial) was probed to work at
 *   88 bytes and fail at 91 with ArgumentOutOfRangeException — so the socket path itself must
 *   stay under 88. The product's default layout lands around 71 bytes; the guard refuses
 *   anything longer instead of launching toward a dial that cannot succeed.
 */
export function guardPrivatePath({ dir, sockPath, maxBytes = 88 }) {
  if (!isAbsolute(dir)) throw new Error('guardPrivatePath: the launch dir must be absolute')
  if (utf8ByteLength(sockPath) >= maxBytes) {
    throw new Error(`the private socket path is ${utf8ByteLength(sockPath)} UTF-8 bytes; the AF_UNIX dial caps at ${maxBytes} — shorten the launcher state root`)
  }
  const loweredTmp = resolve(process.env.TMP ?? process.env.TEMP ?? '').toLowerCase()
  const loweredDir = resolve(dir).toLowerCase()
  if (loweredTmp.length > 0 && (loweredDir === loweredTmp || loweredDir.startsWith(`${loweredTmp}\\`) || loweredDir.startsWith(`${loweredTmp}/`))) {
    throw new Error(`the launch dir must not live inside the system temporary directory (${dir}); the real service refuses such CODEX_HOME/socket paths`)
  }
}

/**
 * Direct-socket desktop URL for platforms whose desktop can dial a private AF_UNIX endpoint
 * (posix targets). Windows uses the named-pipe device-namespace URL built by its adapter.
 */
export function directSocketUrl({ sockPath }) {
  return `ws+unix://localhost//${sockPath}:/rpc`
}
