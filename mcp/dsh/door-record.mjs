/**
 * The DSH door-record half of the local dispatch adapter: where this machine's DSH inbound doors
 * publish their discovery files, which records are the contract's shape, and which of them name a
 * live process — everything a caller must know before any dispatch request may leave.
 *
 * The conventions are the receiving side's own (dsh `inbound-door`): a DSH host publishes one
 * per-process legacy door file (`<dshHome>/superworker/doors/<pid>.json`, kind
 * `superworker-dsh-door`) and one unified door file (`<home>/.superworker/doors/dsh-<pid>.json`,
 * kind `superworker-door`, host `dsh`), both loopback-only, both carrying a per-start bearer token.
 * This module is deliberately standalone: it imports nothing but Node builtins, so the adapter
 * ships without the bundled engine and without any other checkout (packaged-dir-only dependency).
 *
 * Overrides, in the same words the engine and the hosts probe read: `SW_DSH_DOOR_FILE` pins one
 * file verbatim (the ambiguity breaker — a pinned file is scanned alone), `SW_DSH_DOORS_DIR` moves
 * the legacy directory, `DSH_HOME` moves the DSH home the legacy directory hangs under, and
 * `SW_DOORS_DIR` moves the unified directory. A blank or non-string value counts as unset.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The legacy DSH door record's kind word. */
export const DSH_DOOR_KIND = 'superworker-dsh-door'
/** The unified door record's kind word, shared by every host. */
export const UNIFIED_DOOR_KIND = 'superworker-door'
/** The host word a unified door record must name to count as a DSH door. */
export const DSH_HOST_WORD = 'dsh'
/** The loopback addresses a door record may name (legacy `host` / unified `address`). */
export const DOOR_LOOPBACK = '127.0.0.1'
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', 'localhost'])
/** The door protocol versions this adapter speaks. */
export const SUPPORTED_DOOR_PROTOCOL_VERSIONS = new Set(['1'])
/** The floor under a door token: the writer mints 32 random bytes, so anything shorter is not a door token. */
export const DOOR_TOKEN_MIN_LENGTH = 32
/** The record-directory segment a dispatch workspace must hold (the receiving side's own gate). */
export const RECORD_DIR_NAME = '.superworker'

function isRecordObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A set-but-blank value counts as unset; a non-string counts as unset too. */
function switchOf(env, name) {
  const value = env[name]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function homeDirOf(env, homeDir) {
  return homeDir ?? switchOf(env, 'HOME') ?? switchOf(env, 'USERPROFILE') ?? homedir()
}

/**
 * Resolve the door locations this scan reads. `SW_DSH_DOOR_FILE` wins whole (one pinned file);
 * otherwise the legacy DSH doors directory and the unified doors directory are both returned —
 * the same door usually sits in both, and the identity dedupe folds it back into one candidate.
 */
export function resolveDoorScan(env = process.env, homeDir) {
  const pinned = switchOf(env, 'SW_DSH_DOOR_FILE')
  if (pinned !== null) return { pinnedFile: pinned }
  const dshHome = switchOf(env, 'DSH_HOME')
  const legacyDir = switchOf(env, 'SW_DSH_DOORS_DIR') ?? (dshHome !== null ? join(dshHome, 'superworker', 'doors') : join(homeDirOf(env, homeDir), '.dsh', 'superworker', 'doors'))
  const unifiedDir = switchOf(env, 'SW_DOORS_DIR') ?? join(homeDirOf(env, homeDir), '.superworker', 'doors')
  return { legacyDir, unifiedDir: unifiedDir === legacyDir ? null : unifiedDir }
}

/**
 * Judge one parsed door file against the record contract's shape, both spellings accepted, the
 * loopback the only address, the token past its floor, `startedAt` a readable moment (the order
 * key). A record that is not the shape answers the reason — a stray or hand-edited file can never
 * route a dispatch at a wrong port.
 */
export function validateDoorRecord(value, path) {
  const fail = (what) => ({ ok: false, detail: `the DSH door file at ${path} is not the contract's shape (${what})` })
  if (!isRecordObject(value)) return fail('not an object')
  const isLegacy = value.kind === DSH_DOOR_KIND
  const isUnified = value.kind === UNIFIED_DOOR_KIND
  if (!isLegacy && !isUnified) return fail(`kind is neither ${DSH_DOOR_KIND} nor ${UNIFIED_DOOR_KIND}`)
  if (typeof value.protocolVersion !== 'string' || !SUPPORTED_DOOR_PROTOCOL_VERSIONS.has(value.protocolVersion)) {
    return fail('protocolVersion is not a supported version')
  }
  if (!Number.isInteger(value.pid) || value.pid < 1) return fail('pid is not a positive integer')
  let profile
  if (isLegacy) {
    if (typeof value.profile !== 'string' || value.profile.length === 0) return fail('profile is not a non-empty string')
    profile = value.profile
  } else {
    if (value.host !== DSH_HOST_WORD) return fail(`host is not ${DSH_HOST_WORD}`)
    if (!LOOPBACK_ADDRESSES.has(value.address)) return fail('address is not a loopback address')
    if (value.profile !== undefined && (typeof value.profile !== 'string' || value.profile.length === 0)) {
      return fail('profile is not a non-empty string')
    }
    profile = typeof value.profile === 'string' && value.profile.length > 0 ? value.profile : 'web'
  }
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65_535) return fail('port is out of range')
  if (isLegacy && !LOOPBACK_ADDRESSES.has(value.host)) return fail('host is not a loopback address')
  if (typeof value.token !== 'string' || value.token.length < DOOR_TOKEN_MIN_LENGTH) {
    return fail(`token is shorter than ${DOOR_TOKEN_MIN_LENGTH} characters`)
  }
  if (typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))) {
    return fail('startedAt is not a readable moment')
  }
  return {
    ok: true,
    door: {
      path,
      kind: value.kind,
      protocolVersion: value.protocolVersion,
      pid: value.pid,
      profile,
      port: value.port,
      host: isLegacy ? value.host : value.address,
      token: value.token,
      startedAt: value.startedAt,
    },
  }
}

/** The default liveness check: signal 0 answers alive; EPERM counts as alive (the pid exists, access is denied). */
export function pidIsAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** The `.json` names of one doors directory, sorted; an unreadable or missing directory is empty. */
async function doorFileNames(deps, dir) {
  try {
    return (await deps.readdir(dir)).filter((name) => typeof name === 'string' && name.endsWith('.json')).sort()
  } catch {
    return []
  }
}

/**
 * Scan the door locations, keep the contract-shaped records that name a live process, and fold the
 * same door (one `pid:port:token` identity) met in several directories back into one candidate,
 * latest start first. The scan answers the config it read, so a refusal can name the road it
 * walked. No probe rides here — this is the file-side half only; the `/health` confirmation is the
 * dispatch's own step.
 */
export async function discoverDshDoors(deps, env = process.env, homeDir) {
  const config = resolveDoorScan(env, homeDir)
  const paths = []
  if (config.pinnedFile !== undefined) {
    paths.push(config.pinnedFile)
  } else {
    for (const name of await doorFileNames(deps, config.legacyDir)) paths.push(join(config.legacyDir, name))
    if (config.unifiedDir !== null) {
      for (const name of await doorFileNames(deps, config.unifiedDir)) paths.push(join(config.unifiedDir, name))
    }
  }
  const byIdentity = new Map()
  for (const path of paths) {
    let parsed
    try {
      parsed = JSON.parse(await deps.readText(path))
    } catch {
      continue
    }
    const checked = validateDoorRecord(parsed, path)
    if (!checked.ok) continue
    if (!deps.pidIsAlive(checked.door.pid)) continue
    const key = `${checked.door.pid}:${checked.door.port}:${checked.door.token}`
    if (!byIdentity.has(key)) byIdentity.set(key, checked.door)
  }
  const doors = [...byIdentity.values()]
  doors.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.pid - a.pid)
  return { ok: true, doors, config }
}

/** Planning and dispatch use the same /health envelope. A PID alone can be recycled. */
export function parseDoorHealth(text, pid) {
  let health
  try {
    health = JSON.parse(text)
  } catch {
    return { ok: false, code: 'door-invalid-response', detail: '/health answered a body that is not JSON' }
  }
  if (!isRecordObject(health) || health.ok !== true) {
    return { ok: false, code: 'door-invalid-response', detail: '/health answered without the door envelope' }
  }
  if (health.pid !== pid) {
    return { ok: false, code: 'door-identity-changed', detail: `/health named pid ${JSON.stringify(health.pid)} but the door record names pid ${pid} — nothing was dispatched` }
  }
  return { ok: true, health }
}

/** Count only doors that answered /health. SW_DSH_DOOR_FILE can select a specific instance. */
export function chooseDoor(doors, config) {
  if (doors.length === 1) return { ok: true, door: doors[0] }
  if (doors.length === 0) {
    const scanned = config.pinnedFile !== undefined ? config.pinnedFile : config.legacyDir
    return {
      ok: false,
      code: 'door-offline',
      detail: `no live DSH door record found at ${scanned} — the door file is absent, unreadable, malformed, or names a dead pid; is \`dsh web\` running with its superworker inbound door on?`,
    }
  }
  return {
    ok: false,
    code: 'door-ambiguous',
    detail: `${doors.length} live DSH door records answer at once (pids ${doors.map((door) => door.pid).join(', ')}) — the instance to dispatch at is ambiguous; set SW_DSH_DOOR_FILE to pin one door record and retry explicitly`,
  }
}
