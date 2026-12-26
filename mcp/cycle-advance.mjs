/**
 * Authorized single-step atomic cycle advance — standalone, independently testable module for
 * downstream launcher relay (node 6) and public MCP wiring (node 7).
 *
 * Design invariants:
 * - Reuses the fixed bundled engine (`dag`, `cycles`, `conductor`, `readRelayFaults`,
 *   `recordRelayFault`) as the single source of truth for graph structure, dependencies, cycle
 *   holding/path/pause state, `started` markers, and relay faults. Never builds a second DAG
 *   engine or second authoritative state store.
 * - Machine-local execution metadata lives under `<workspaceRoot>/.superworker/meta/cycle-advance/`
 *   (`grants/`, `claims/`, `locks/`, `audit.jsonl`).
 * - A cycle grant is strictly distinct from a single-node authorization: it binds one canonical
 *   workspace root, one cycle, one owning dispatcher, an explicit node allowlist with exact
 *   host/model(/effort) per node, a graph snapshot (dependencies + modes), concurrency ceiling,
 *   optional dispatch budget, expiry, and `allowHumanBypass: false`.
 * - Read-only preview (`previewCycleAdvance`) performs zero filesystem writes, creates no
 *   directories, acquires no locks, and opens no sessions.
 * - The per-cycle lock serializes grant publication, replacement and revocation with gate checks,
 *   `cycles.hold` pinning, and exclusive durable `in-flight` intent writes (`flag: 'wx'`, flushed).
 *   Network/executor calls run after releasing the cycle lock while the per-node durable claim
 *   prevents duplicate dispatch across overlapping processes and restarts.
 * - Provable pre-send refusals safely unlink the per-node `in-flight` claim; sent-phase unknowns,
 *   lost receipts, started-marker write failures, receipt persistence failures, or process crashes
 *   leave durable `in-flight`/`pending-check` evidence and are never auto-cleared or re-sent.
 * - Codex desktop nodes stay two-step: cycle advance may perform Step 1 (`create`) only and records
 *   `awaiting-visible`. It never passes `--visible`, never calls `sendDelivery`, and never approves
 *   workspace approval prompts.
 * - Audit and claim records store hashes/IDs/metadata only: never tokens, proxy values, or prompt
 *   bodies.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DESKTOP_HOST_WORD, deliveryRecordPathOf, readDeliveryRecord } from './desktop/executor.mjs'
import { sameFilePath } from './desktop/session.mjs'

export const CYCLE_ADVANCE_SCHEMA_VERSION = 1
export const CYCLE_ADVANCE_DIR = Object.freeze(['.superworker', 'meta', 'cycle-advance'])
export const SUPPORTED_HOSTS = Object.freeze(['dsh', 'antigravity', 'codex'])
const DESKTOP_RELAY = 'desktop-launcher-relay'

const ALLOWED_GRANT_INPUT_KEYS = new Set([
  'engine', 'workspaceRoot', 'cycle', 'dispatcherId', 'nodes',
  'maxConcurrent', 'maxDispatches', 'whenShelved', 'expiresAt',
  'now', 'vendorRoot', 'pluginsDir', 'homeDir', 'hostsProbe',
  'language', 'supersedeRevoked', 'launchId', 'isDispatchAllowed',
])
const ALLOWED_NODE_SELECTION_KEYS = new Set(['host', 'model', 'effort'])
const ALLOWED_GRANT_KEYS = new Set([
  'schemaVersion', 'grantId', 'workspaceRoot', 'cycle', 'dispatcherId',
  'status', 'issuedAt', 'expiresAt', 'revokedAt', 'revokedReason',
  'supersedesGrantId', 'scope', 'digest', 'launchId',
])
const ALLOWED_SCOPE_KEYS = new Set([
  'nodes', 'graphSnapshot', 'maxConcurrent', 'maxDispatches',
  'whenShelved', 'allowHumanBypass',
])
const FORBIDDEN_BYPASS_KEYS = new Set([
  'visible', 'skipVisibleConfirmation', 'autoApprove', 'approveAll',
  'bypassHuman', 'allowExtraNodes', 'allowModelDrift', 'wildcard',
  'deliveryToken', 'token', 'proxy',
])
const SECRET_FIELD_PATTERN = /(token|secret|password|apikey|api_key|bearer|authorization|proxy)/i
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const DETAIL_LIMIT = 240
const MAX_LOCK_ATTEMPTS = 20

export class CycleAdvanceError extends Error {
  constructor(kind, code, message) {
    super(`cycle-advance-${kind} ${code}: ${message}`)
    this.name = 'CycleAdvanceError'
    this.kind = kind
    this.code = code
  }
}

const refusedError = (code, message) => new CycleAdvanceError('refused', code, message)
const unknownError = (code, message) => new CycleAdvanceError('unknown', code, message)

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeSegment(value, label) {
  if (typeof value !== 'string' || !SAFE_SEGMENT_PATTERN.test(value) || value.includes('..')) {
    throw refusedError(`bad-${label}`, `invalid ${label} identifier: ${JSON.stringify(value)}`)
  }
  return value
}

function sanitizeDetail(raw, secrets = []) {
  let line = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) line = line.split(secret).join('***')
  }
  // Redact obvious bearer / token patterns defensively.
  line = line.replace(/Bearer\s+\S+/gi, 'Bearer ***')
  line = line.replace(/delivery token:\s*\S+/gi, 'delivery token: ***')
  return line.slice(0, DETAIL_LIMIT)
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function envSpawnDrillSwitch(env = process.env) {
  const stated = typeof env?.DSH_CONDUCT_SPAWN_DRY_RUN === 'string' ? env.DSH_CONDUCT_SPAWN_DRY_RUN.trim() : ''
  return stated !== '' && !['0', 'false', 'False'].includes(stated)
}

function normalizePositiveInt(value, label) {
  if (!Number.isInteger(value) || value < 1) {
    throw refusedError(`bad-${label}`, `${label} must be a positive integer (got ${JSON.stringify(value)})`)
  }
  return value
}

function normalizeIsoTimestamp(value, label) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.trim() === '') {
    throw refusedError(`bad-${label}`, `${label} must be an ISO timestamp string or null`)
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    throw refusedError(`bad-${label}`, `${label} is not a valid ISO timestamp: ${JSON.stringify(value)}`)
  }
  return new Date(parsed).toISOString()
}

function assertWorkspaceDir(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '' || !isAbsolute(workspaceRoot)) {
    throw refusedError('bad-workspace', 'workspaceRoot must be a non-empty absolute directory path')
  }
  const resolved = resolve(workspaceRoot)
  let info
  try { info = statSync(resolved) } catch {
    throw refusedError('bad-workspace', `workspaceRoot does not exist or cannot be read: ${resolved}`)
  }
  if (!info.isDirectory()) throw refusedError('bad-workspace', `workspaceRoot is not a directory: ${resolved}`)
  let recordDir
  try { recordDir = statSync(join(resolved, '.superworker')) } catch {
    throw refusedError('no-record-directory', `no .superworker/ record directory under ${resolved}`)
  }
  if (!recordDir.isDirectory()) throw refusedError('no-record-directory', `.superworker is not a directory under ${resolved}`)
  return resolved
}

function assertDispatcherId(dispatcherId) {
  if (typeof dispatcherId !== 'string' || dispatcherId.trim() === '') {
    throw refusedError('bad-dispatcher', 'dispatcherId must be a non-empty string identifying the single owning scheduler')
  }
  const trimmed = dispatcherId.trim()
  if (trimmed.length > 128) throw refusedError('bad-dispatcher', 'dispatcherId exceeds 128 characters')
  return trimmed
}

// Legacy desktop grants remain readable for explicit revocation. A missing launch binding
// must never authorize execution, even if the caller also omitted its launch identity.
function launchMatches(grant, launchId) {
  return grant.dispatcherId !== DESKTOP_RELAY
    || (typeof grant.launchId === 'string' && grant.launchId.trim() !== '' && grant.launchId === launchId)
}

function assertDispatchPermission(input) {
  if (input.isDispatchAllowed === undefined) return
  let allowed = false
  try { allowed = input.isDispatchAllowed() === true } catch { /* a failed live check cannot authorize dispatch */ }
  if (!allowed) throw refusedError('dispatch-stopped', 'this launch no longer permits new dispatches')
}

function assertNoForbiddenKeys(obj, label) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_BYPASS_KEYS.has(key) || SECRET_FIELD_PATTERN.test(key)) {
      throw refusedError('human-bypass-forbidden', `${label} carries forbidden field "${key}"`)
    }
  }
}

function validateNodeSelection(nodeId, rawSelection) {
  if (nodeId === '*' || nodeId.includes('*')) {
    throw refusedError('wildcard-forbidden', `grant nodes must be explicit node IDs, never wildcard "${nodeId}"`)
  }
  safeSegment(nodeId, 'node-id')
  if (!isPlainObject(rawSelection)) {
    throw refusedError('bad-node-selection', `nodes["${nodeId}"] must be an object { host, model, effort? }`)
  }
  assertNoForbiddenKeys(rawSelection, `nodes["${nodeId}"]`)
  for (const key of Object.keys(rawSelection)) {
    if (!ALLOWED_NODE_SELECTION_KEYS.has(key)) {
      throw refusedError('bad-node-selection', `nodes["${nodeId}"] carries unknown field "${key}"`)
    }
  }
  const host = typeof rawSelection.host === 'string' ? rawSelection.host.trim() : ''
  if (!SUPPORTED_HOSTS.includes(host)) {
    throw refusedError('unsupported-host', `nodes["${nodeId}"].host must be one of ${SUPPORTED_HOSTS.join('/')}; got ${JSON.stringify(rawSelection.host)}`)
  }
  const model = typeof rawSelection.model === 'string' ? rawSelection.model.trim() : ''
  if (model === '') {
    throw refusedError('selection-missing', `nodes["${nodeId}"].model must be a non-empty explicit model ID or route`)
  }
  let effort
  if (rawSelection.effort !== undefined) {
    if (typeof rawSelection.effort !== 'string' || rawSelection.effort.trim() === '') {
      throw refusedError('bad-node-selection', `nodes["${nodeId}"].effort must be a non-empty string when provided`)
    }
    effort = rawSelection.effort.trim()
  }
  if (host === 'antigravity' && effort !== undefined) {
    throw refusedError('effort-unsupported', `nodes["${nodeId}"] routes to antigravity: grade belongs in the model ID, not effort`)
  }
  if (host === DESKTOP_HOST_WORD && effort === undefined) {
    throw refusedError('selection-missing', `nodes["${nodeId}"] routes to codex desktop: an explicit effort is required`)
  }
  return effort === undefined ? { host, model } : { host, model, effort }
}

function selectionsEqual(actual, expected) {
  return actual.host === expected.host
    && actual.model === expected.model
    && (actual.effort ?? undefined) === (expected.effort ?? undefined)
}

function selectionMismatchReason(nodeId, actual, expected) {
  if (!actual.host || !actual.model) {
    return { code: 'selection-missing', message: `node ${nodeId} is missing resolved host or model (got host=${JSON.stringify(actual.host ?? null)}, model=${JSON.stringify(actual.model ?? null)})` }
  }
  if (actual.host !== expected.host) {
    return { code: 'host-drift', message: `node ${nodeId} resolved host "${actual.host}", grant binds "${expected.host}"` }
  }
  if (actual.model !== expected.model) {
    return { code: 'model-drift', message: `node ${nodeId} resolved model "${actual.model}", grant binds "${expected.model}"` }
  }
  if ((actual.effort ?? undefined) !== (expected.effort ?? undefined)) {
    return { code: 'effort-drift', message: `node ${nodeId} resolved effort ${JSON.stringify(actual.effort ?? null)}, grant binds ${JSON.stringify(expected.effort ?? null)}` }
  }
  return null
}

/** All machine-local paths owned by cycle-advance under `<workspaceRoot>/.superworker/meta/cycle-advance/`. */
export function cycleAdvancePathsOf(workspaceRoot) {
  const root = resolve(workspaceRoot)
  const baseDir = join(root, ...CYCLE_ADVANCE_DIR)
  const grantsDir = join(baseDir, 'grants')
  const claimsDir = join(baseDir, 'claims')
  const locksDir = join(baseDir, 'locks')
  return {
    baseDir,
    grantsDir,
    grantPathOf: (cycle) => join(grantsDir, `${safeSegment(cycle, 'cycle')}.json`),
    claimsDir,
    claimDirOf: (cycle) => join(claimsDir, safeSegment(cycle, 'cycle')),
    claimPathOf: (cycle, node) => join(claimsDir, safeSegment(cycle, 'cycle'), `${safeSegment(node, 'node-id')}.json`),
    auditFile: join(baseDir, 'audit.jsonl'),
    locksDir,
    lockPathOf: (cycle) => join(locksDir, `${safeSegment(cycle, 'cycle')}.lock`),
  }
}

/** Canonical digest over the immutable authorization bindings (excludes revocation lifecycle fields). */
export function computeGrantDigest(grant) {
  const payload = {
    schemaVersion: grant.schemaVersion,
    grantId: grant.grantId,
    workspaceRoot: grant.workspaceRoot,
    cycle: grant.cycle,
    dispatcherId: grant.dispatcherId,
    ...(grant.launchId === undefined ? {} : { launchId: grant.launchId }),
    issuedAt: grant.issuedAt,
    expiresAt: grant.expiresAt,
    supersedesGrantId: grant.supersedesGrantId ?? null,
    scope: grant.scope,
  }
  return sha256Hex(canonicalJson(payload))
}

function writeJsonAtomic(filePath, data, { exclusive = false } = {}) {
  mkdirSync(dirname(filePath), { recursive: true })
  const text = `${JSON.stringify(data, null, 2)}\n`
  if (exclusive) {
    writeFileSync(filePath, text, { flag: 'wx', mode: 0o600, flush: true })
    return
  }
  const temp = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, filePath)
  } finally {
    try { unlinkSync(temp) } catch { /* moved into place or absent */ }
  }
}

function appendAudit(auditFile, entry) {
  try {
    mkdirSync(dirname(auditFile), { recursive: true })
    appendFileSync(auditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600, flush: true })
    return true
  } catch {
    return false
  }
}

/** Read-only audit reader (returns parsed JSONL lines, optionally filtered by cycle). */
export function readCycleAuditTrail(workspaceRoot, { cycle, limit } = {}) {
  const { auditFile } = cycleAdvancePathsOf(workspaceRoot)
  if (!existsSync(auditFile)) return []
  let text = ''
  try { text = readFileSync(auditFile, 'utf8') } catch { return [] }
  const items = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line)
      if (!isPlainObject(parsed)) continue
      if (cycle !== undefined && parsed.cycle !== cycle) continue
      items.push(parsed)
    } catch { /* skip corrupt line */ }
  }
  if (Number.isInteger(limit) && limit >= 0 && items.length > limit) {
    return items.slice(items.length - limit)
  }
  return items
}

/** Validate raw grant-issuance input (pure, no I/O). */
export function validateCycleGrantInput(input) {
  if (!isPlainObject(input)) {
    throw refusedError('bad-grant', 'cycle grant input must be a plain object')
  }
  // Explicitly refuse single-node authorization shape.
  if (Object.hasOwn(input, 'node') && !Object.hasOwn(input, 'nodes')) {
    throw refusedError('single-node-not-cycle-grant', 'single-node { node } authorization cannot be widened into a cycle grant; pass explicit nodes map')
  }
  assertNoForbiddenKeys(input, 'grant')
  for (const key of Object.keys(input)) {
    if (!ALLOWED_GRANT_INPUT_KEYS.has(key)) {
      throw refusedError('bad-grant', `unknown cycle grant field "${key}"`)
    }
  }
  const cycle = safeSegment(input.cycle, 'cycle')
  const dispatcherId = assertDispatcherId(input.dispatcherId)
  if (dispatcherId === DESKTOP_RELAY && (typeof input.launchId !== 'string' || !input.launchId.trim())) {
    throw refusedError('launch-mismatch', 'the desktop relay requires a verified current launch')
  }
  if (!isPlainObject(input.nodes)) {
    throw refusedError('bad-grant', 'nodes must be a plain object mapping explicit node IDs to { host, model, effort? }')
  }
  const rawNodeIds = Object.keys(input.nodes)
  if (rawNodeIds.length === 0) {
    throw refusedError('empty-nodes', 'cycle grant must explicitly authorize at least one node')
  }
  const nodes = {}
  for (const nodeId of rawNodeIds.sort()) {
    nodes[nodeId] = validateNodeSelection(nodeId, input.nodes[nodeId])
  }
  const maxConcurrent = normalizePositiveInt(input.maxConcurrent, 'maxConcurrent')
  const maxDispatches = input.maxDispatches === undefined || input.maxDispatches === null
    ? null
    : normalizePositiveInt(input.maxDispatches, 'maxDispatches')
  const whenShelved = input.whenShelved === undefined ? 'stop' : input.whenShelved
  if (whenShelved !== 'stop' && whenShelved !== 'continue') {
    throw refusedError('bad-when-shelved', `whenShelved must be "stop" or "continue"; got ${JSON.stringify(whenShelved)}`)
  }
  const expiresAt = normalizeIsoTimestamp(input.expiresAt, 'expiresAt')
  const nowIso = normalizeIsoTimestamp(input.now, 'now') ?? new Date().toISOString()
  if (expiresAt !== null && Date.parse(expiresAt) <= Date.parse(nowIso)) {
    throw refusedError('grant-expired', `expiresAt (${expiresAt}) must be in the future relative to issuedAt (${nowIso})`)
  }
  return {
    cycle,
    dispatcherId,
    ...(dispatcherId === DESKTOP_RELAY ? { launchId: input.launchId } : {}),
    nodes,
    maxConcurrent,
    maxDispatches,
    whenShelved,
    expiresAt,
    issuedAt: nowIso,
  }
}

function validateStoredGrant(raw, expectedCycle) {
  if (!isPlainObject(raw)) return { ok: false, code: 'grant-invalid', error: 'stored cycle grant is not a JSON object' }
  try {
    assertNoForbiddenKeys(raw, 'stored grant')
  } catch (error) {
    return { ok: false, code: error.code, error: error.message }
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_GRANT_KEYS.has(key)) {
      return { ok: false, code: 'grant-invalid', error: `stored cycle grant carries unknown field "${key}"` }
    }
  }
  if (raw.schemaVersion !== CYCLE_ADVANCE_SCHEMA_VERSION) {
    return { ok: false, code: 'grant-invalid', error: `unsupported grant schemaVersion: ${JSON.stringify(raw.schemaVersion)}` }
  }
  if (typeof raw.grantId !== 'string' || raw.grantId.trim() === '') {
    return { ok: false, code: 'grant-invalid', error: 'stored grant is missing grantId' }
  }
  if (typeof raw.workspaceRoot !== 'string' || !isAbsolute(raw.workspaceRoot)) {
    return { ok: false, code: 'grant-invalid', error: 'stored grant carries invalid workspaceRoot' }
  }
  if (expectedCycle !== undefined && raw.cycle !== expectedCycle) {
    return { ok: false, code: 'cycle-mismatch', error: `stored grant binds cycle ${JSON.stringify(raw.cycle)}, not ${JSON.stringify(expectedCycle)}` }
  }
  if (typeof raw.dispatcherId !== 'string' || raw.dispatcherId.trim() === '') {
    return { ok: false, code: 'grant-invalid', error: 'stored grant is missing dispatcherId' }
  }
  if (raw.status !== 'active' && raw.status !== 'revoked') {
    return { ok: false, code: 'grant-invalid', error: `stored grant has invalid status: ${JSON.stringify(raw.status)}` }
  }
  if (!isPlainObject(raw.scope)) {
    return { ok: false, code: 'grant-invalid', error: 'stored grant is missing scope' }
  }
  try {
    assertNoForbiddenKeys(raw.scope, 'stored grant.scope')
  } catch (error) {
    return { ok: false, code: error.code, error: error.message }
  }
  for (const key of Object.keys(raw.scope)) {
    if (!ALLOWED_SCOPE_KEYS.has(key)) {
      return { ok: false, code: 'grant-invalid', error: `stored grant.scope carries unknown field "${key}"` }
    }
  }
  if (raw.scope.allowHumanBypass !== false) {
    return { ok: false, code: 'human-bypass-forbidden', error: 'stored grant must have allowHumanBypass === false' }
  }
  if (!isPlainObject(raw.scope.nodes) || Object.keys(raw.scope.nodes).length === 0) {
    return { ok: false, code: 'grant-invalid', error: 'stored grant.scope.nodes must be a non-empty object' }
  }
  try {
    for (const [nodeId, sel] of Object.entries(raw.scope.nodes)) {
      validateNodeSelection(nodeId, sel)
    }
    normalizePositiveInt(raw.scope.maxConcurrent, 'maxConcurrent')
    if (raw.scope.maxDispatches !== null) normalizePositiveInt(raw.scope.maxDispatches, 'maxDispatches')
  } catch (error) {
    return { ok: false, code: error.code ?? 'grant-invalid', error: error.message }
  }
  if (raw.scope.whenShelved !== 'stop' && raw.scope.whenShelved !== 'continue') {
    return { ok: false, code: 'grant-invalid', error: 'stored grant.scope.whenShelved must be "stop" or "continue"' }
  }
  if (!isPlainObject(raw.scope.graphSnapshot)
      || !Array.isArray(raw.scope.graphSnapshot.unfinishedCycleNodes)
      || !isPlainObject(raw.scope.graphSnapshot.dependencies)
      || !isPlainObject(raw.scope.graphSnapshot.modes)) {
    return { ok: false, code: 'grant-invalid', error: 'stored grant.scope.graphSnapshot is missing or malformed' }
  }
  const expectedDigest = computeGrantDigest(raw)
  if (typeof raw.digest !== 'string' || raw.digest !== expectedDigest) {
    return { ok: false, code: 'grant-tampered', error: 'stored cycle grant digest mismatch; refusing tampered authorization' }
  }
  return { ok: true, grant: raw }
}

/** Read and verify one stored cycle grant (read-only). */
export function readCycleGrant(workspaceRoot, cycle) {
  let grantPath
  try { grantPath = cycleAdvancePathsOf(workspaceRoot).grantPathOf(cycle) } catch (error) {
    return { ok: false, code: error.code, error: error.message }
  }
  if (!existsSync(grantPath)) {
    return { ok: false, code: 'grant-missing', error: `no cycle advance grant found for cycle "${cycle}"` }
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(grantPath, 'utf8'))
  } catch (error) {
    return { ok: false, code: 'grant-unreadable', error: `cycle advance grant at ${grantPath} could not be parsed: ${sanitizeDetail(error?.message)}` }
  }
  return validateStoredGrant(parsed, cycle)
}

/** Read all per-node durable claim records for a cycle (read-only; corrupt files fail closed as pending-check). */
export function readCycleClaims(workspaceRoot, cycle) {
  const { claimDirOf } = cycleAdvancePathsOf(workspaceRoot)
  const dir = claimDirOf(cycle)
  if (!existsSync(dir)) return []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const claims = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const nodeId = entry.name.slice(0, -'.json'.length)
    const fullPath = join(dir, entry.name)
    try {
      const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
      if (!isPlainObject(parsed) || typeof parsed.status !== 'string') {
        claims.push({ node: nodeId, cycle, status: 'pending-check', code: 'claim-corrupt', detail: 'claim file is unreadable or malformed', path: fullPath })
        continue
      }
      claims.push({ ...parsed, node: parsed.node ?? nodeId, path: fullPath })
    } catch {
      claims.push({ node: nodeId, cycle, status: 'pending-check', code: 'claim-corrupt', detail: 'claim file is not valid JSON', path: fullPath })
    }
  }
  return claims.sort((a, b) => String(a.node).localeCompare(String(b.node)))
}

function openEngineHandle(engine, workspaceRoot, { executor, vendorRoot, pluginsDir, homeDir, hostsProbe, language } = {}) {
  const resolvedPluginsDir = pluginsDir ?? (vendorRoot ? join(vendorRoot, 'plugins') : undefined)
  return engine.open(workspaceRoot, {
    ...(executor === undefined ? {} : { executor }),
    ...(vendorRoot === undefined ? {} : { packageRoot: vendorRoot }),
    ...(resolvedPluginsDir === undefined ? {} : { pluginsDir: resolvedPluginsDir }),
    ...(homeDir === undefined ? {} : { homeDir }),
    ...(hostsProbe === undefined ? {} : { hostsProbe, preflightHost: hostsProbe.preflight }),
    drivingHost: 'codex',
    ...(language === undefined ? {} : { language }),
  })
}

async function readEngineSnapshot(engine, workspaceRoot, cycle, options = {}) {
  const handle = openEngineHandle(engine, workspaceRoot, options)
  const cycleRecord = await handle.ledger.cycles.show(cycle)
  const policies = await handle.ledger.cycles.policies(cycle)
  const listed = await handle.ledger.dag.list()
  const graph = new Map()
  for (const row of listed) {
    const full = await handle.ledger.dag.get(row.id)
    if (full !== null) graph.set(row.id, { ...row, ...full, id: row.id })
  }
  const startedIds = new Set(await handle.conductor.startedHolding({ cycle }))
  const relayFaults = await engine.readRelayFaults(workspaceRoot)
  const plan = await handle.conductor.next({ cycle })
  return { handle, cycleRecord, policies, graph, startedIds, relayFaults, plan }
}

function sortedUnique(items) {
  return [...new Set(items)].sort()
}

function normalizeDependencies(node) {
  return sortedUnique(Array.isArray(node?.dependencies) ? node.dependencies.filter((d) => typeof d === 'string') : [])
}

function nodeModeOf(node) {
  return typeof node?.mode === 'string' && node.mode !== '' ? node.mode : 'auto'
}

function holdingIdsOf(cycleRecord) {
  const raw = Array.isArray(cycleRecord?.holding) ? cycleRecord.holding : []
  return raw.flatMap((item) => {
    if (typeof item === 'string') return [item]
    if (isPlainObject(item) && typeof item.id === 'string') return [item.id]
    return []
  })
}

function cycleNodesOf(cycleRecord) {
  return sortedUnique(Array.isArray(cycleRecord?.nodes) ? cycleRecord.nodes.filter((id) => typeof id === 'string') : [])
}

function normalizeParallel(value) {
  const num = Number(value)
  return Number.isInteger(num) && num >= 1 ? num : 1
}

function deliveryApproved(node) {
  if (!node?.approved_at || !node?.completed_at) return false
  return String(node.approved_at) >= String(node.completed_at)
}

function stopGateOf(cycleRecord, graph, effectiveWhenShelved) {
  const path = Array.isArray(cycleRecord?.path) ? cycleRecord.path : []
  const last = path[path.length - 1]
  if (!last || typeof last.node !== 'string' || last.node === '') return null
  const node = graph.get(last.node)
  if (last.result === 'completed' && node?.status === 'completed' && nodeModeOf(node) === 'checkpoint' && !deliveryApproved(node)) {
    return {
      code: 'checkpoint-stop',
      nodeId: last.node,
      message: `node ${last.node} completed in checkpoint mode and awaits human approval before advancing`,
    }
  }
  if (last.result !== 'completed' && effectiveWhenShelved !== 'continue' && node?.status === 'shelved') {
    return {
      code: 'shelved-stop',
      nodeId: last.node,
      message: `node ${last.node} did not complete (${last.result}) and is shelved under when_shelved=stop`,
    }
  }
  return null
}

function costOwnerFor(host, model, effort) {
  const label = effort === undefined ? `${host}:${model}` : `${host}:${model} (effort=${effort})`
  if (host === DESKTOP_HOST_WORD) {
    return `user codex account via ${label}; Step 1 creates chat only (no model request); Step 2 requires user --visible confirmation & approvals`
  }
  if (host === 'antigravity') {
    return `user antigravity account via ${label} (grade included in model ID)`
  }
  return `user dsh account via ${label}`
}

const UNHELD_READINESS_PATTERN = /^(?:the preparation of conductor\.dispatch only accepts a dispatch plan|node .+ is not on this dispatch's list)/i

async function resolveNodeSelectionReadOnly(handle, cycleRecord, cycle, nodeId, { ignoreNotHeld = false } = {}) {
  // Pause causes dispatchPreview to throw `dispatch_blocked`, so callers check pause first.
  const preview = await handle.conductor.dispatchPreview({ cycle, node: nodeId })
  const rawBlocked = Array.isArray(preview.blocked) ? preview.blocked : []
  const blocked = ignoreNotHeld
    ? rawBlocked.filter((reason) => !UNHELD_READINESS_PATTERN.test(String(reason)))
    : rawBlocked
  return {
    host: typeof preview.host === 'string' && preview.host.trim() !== '' ? preview.host.trim() : undefined,
    model: typeof preview.model === 'string' && preview.model.trim() !== '' ? preview.model.trim() : undefined,
    effort: typeof preview.effort === 'string' && preview.effort.trim() !== '' ? preview.effort.trim() : undefined,
    blocked,
    warnings: Array.isArray(preview.warnings) ? preview.warnings : [],
    material: preview.material,
  }
}

function acquireCycleLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true })
  try {
    mkdirSync(lockPath)
    return { ok: true }
  } catch (error) {
    if (error?.code === 'EEXIST') return { ok: false, code: 'cycle-busy' }
    return { ok: false, code: 'lock-failed', detail: sanitizeDetail(error?.message) }
  }
}

function releaseCycleLock(lockPath) {
  try { rmdirSync(lockPath) } catch { /* leave intact if removed externally */ }
}

// Grant validation can wait on the engine. Publish only if the exact predecessor we saw
// before validation still owns the slot. Keep this critical section synchronous and short.
function publishGrant(paths, grant, previous, event) {
  const lockPath = paths.lockPathOf(grant.cycle)
  const lock = acquireCycleLock(lockPath)
  if (!lock.ok) throw refusedError(lock.code, 'could not lock the cycle; the grant was not changed')
  try {
    const current = readCycleGrant(grant.workspaceRoot, grant.cycle)
    if (!current.ok && current.code !== 'grant-missing') throw refusedError(current.code, current.error)
    if (current.grant?.grantId !== previous?.grantId || current.grant?.status !== previous?.status
        || current.grant?.digest !== previous?.digest) {
      if (grant.status === 'revoked' && current.grant?.status === 'revoked' && current.grant.digest === grant.digest) {
        return current.grant
      }
      throw refusedError('grant-changed', 'the cycle grant changed while the request was being validated; check the current grant')
    }
    writeJsonAtomic(paths.grantPathOf(grant.cycle), grant)
    appendAudit(paths.auditFile, event)
    return grant
  } finally {
    releaseCycleLock(lockPath)
  }
}

/**
 * Issue a durable cycle grant bound to this workspace, cycle, owning dispatcher, explicit nodes &
 * host/model(/effort) selections, live graph snapshot, concurrency ceiling, and optional budget.
 */
export async function issueCycleGrant(input) {
  const validated = validateCycleGrantInput(input)
  const workspaceRoot = assertWorkspaceDir(input.workspaceRoot)
  if (!input.engine) throw refusedError('missing-engine', 'issueCycleGrant requires the bundled engine')
  const paths = cycleAdvancePathsOf(workspaceRoot)
  const grantPath = paths.grantPathOf(validated.cycle)

  let previous = null
  if (existsSync(grantPath)) {
    const existing = readCycleGrant(workspaceRoot, validated.cycle)
    if (!existing.ok) {
      throw refusedError(existing.code, `cannot issue new grant while existing grant is unreadable/invalid: ${existing.error}`)
    }
    if (existing.grant.status === 'active') {
      throw refusedError('grant-already-active', `cycle "${validated.cycle}" already has active grant ${existing.grant.grantId}; revoke it explicitly before issuing another`)
    }
    if (input.supersedeRevoked !== true) {
      throw refusedError('grant-revoked-exists', `cycle "${validated.cycle}" carries revoked grant ${existing.grant.grantId}; pass supersedeRevoked: true to explicitly issue a replacement`)
    }
    previous = existing.grant
  }

  const snapshot = await readEngineSnapshot(input.engine, workspaceRoot, validated.cycle, input)
  const { handle, cycleRecord, graph } = snapshot
  if (cycleRecord.paused === true) {
    throw refusedError('cycle-paused', `cycle "${validated.cycle}" is paused; resume it or keep it paused before issuing a grant`)
  }
  const coloredNodes = cycleNodesOf(cycleRecord)
  const heldNodes = holdingIdsOf(cycleRecord)
  const cycleSet = new Set([...coloredNodes, ...heldNodes])
  const grantedIds = Object.keys(validated.nodes).sort()

  // Every granted node must exist on the graph and belong to this cycle.
  for (const nodeId of grantedIds) {
    if (!graph.has(nodeId)) {
      throw refusedError('node-not-found', `granted node "${nodeId}" does not exist on the workspace graph`)
    }
    if (!cycleSet.has(nodeId)) {
      throw refusedError('node-outside-cycle', `granted node "${nodeId}" does not belong to cycle "${validated.cycle}"`)
    }
  }
  // Every unfinished node in this cycle must be explicitly covered by the grant.
  for (const nodeId of sortedUnique([...coloredNodes, ...heldNodes])) {
    const node = graph.get(nodeId)
    if (!node) throw refusedError('graph-drift', `cycle "${validated.cycle}" references missing node "${nodeId}"`)
    if (node.status === 'completed') continue
    if (!Object.hasOwn(validated.nodes, nodeId)) {
      throw refusedError('unauthorized-node', `unfinished cycle node "${nodeId}" is not covered by the proposed grant; explicit coverage is required`)
    }
  }

  // Snapshot graph dependencies & modes, and verify live engine selection matches the grant exactly.
  const dependencies = {}
  const modes = {}
  const unfinishedCycleNodes = []
  for (const nodeId of grantedIds) {
    const node = graph.get(nodeId)
    dependencies[nodeId] = normalizeDependencies(node)
    modes[nodeId] = nodeModeOf(node)
    if (node.status !== 'completed') {
      unfinishedCycleNodes.push(nodeId)
      const resolved = await resolveNodeSelectionReadOnly(handle, cycleRecord, validated.cycle, nodeId, {
        ignoreNotHeld: !heldNodes.includes(nodeId),
      })
      const mismatch = selectionMismatchReason(nodeId, resolved, validated.nodes[nodeId])
      if (mismatch !== null) {
        throw refusedError(mismatch.code, `${mismatch.message} (grant issuance refused)`)
      }
    }
  }

  const grant = {
    schemaVersion: CYCLE_ADVANCE_SCHEMA_VERSION,
    grantId: `cg-${randomUUID()}`,
    workspaceRoot,
    cycle: validated.cycle,
    dispatcherId: validated.dispatcherId,
    ...(validated.launchId === undefined ? {} : { launchId: validated.launchId }),
    status: 'active',
    issuedAt: validated.issuedAt,
    expiresAt: validated.expiresAt,
    revokedAt: null,
    revokedReason: null,
    supersedesGrantId: previous?.grantId ?? null,
    scope: {
      nodes: validated.nodes,
      graphSnapshot: {
        unfinishedCycleNodes: unfinishedCycleNodes.sort(),
        dependencies,
        modes,
      },
      maxConcurrent: validated.maxConcurrent,
      maxDispatches: validated.maxDispatches,
      whenShelved: validated.whenShelved,
      allowHumanBypass: false,
    },
  }
  grant.digest = computeGrantDigest(grant)
  assertDispatchPermission(input)
  if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= (input.now == null ? Date.now() : Date.parse(input.now))) {
    throw refusedError('grant-expired', 'the authorization expired during grant validation')
  }
  return publishGrant(paths, grant, previous, {
    event: 'grant-issued',
    at: validated.issuedAt,
    grantId: grant.grantId,
    cycle: grant.cycle,
    dispatcherId: grant.dispatcherId,
    nodeCount: grantedIds.length,
    maxConcurrent: grant.scope.maxConcurrent,
    maxDispatches: grant.scope.maxDispatches,
    whenShelved: grant.scope.whenShelved,
    expiresAt: grant.expiresAt,
  })
}

/** Revoke an active cycle grant. Only the owning dispatcher may revoke; idempotent if already revoked. */
export function revokeCycleGrant({ workspaceRoot, cycle, dispatcherId, reason, now, expectedGrantId }) {
  const root = assertWorkspaceDir(workspaceRoot)
  const owner = assertDispatcherId(dispatcherId)
  const cycleId = safeSegment(cycle, 'cycle')
  const paths = cycleAdvancePathsOf(root)
  const existing = readCycleGrant(root, cycleId)
  if (!existing.ok) throw refusedError(existing.code, existing.error)
  const grant = existing.grant
  if (!sameFilePath(grant.workspaceRoot, root)) {
    throw refusedError('workspace-mismatch', `grant binds workspace ${grant.workspaceRoot}, not ${root}`)
  }
  if (grant.dispatcherId !== owner) {
    throw refusedError('dispatcher-mismatch', `grant belongs to dispatcher "${grant.dispatcherId}", not "${owner}"`)
  }
  if (expectedGrantId !== undefined && grant.grantId !== expectedGrantId) {
    throw refusedError('grant-changed', 'the named grant has been replaced; check the current grant before stopping')
  }
  if (grant.status === 'revoked') return grant
  const revokedAt = normalizeIsoTimestamp(now, 'now') ?? new Date().toISOString()
  const next = {
    ...grant,
    status: 'revoked',
    revokedAt,
    revokedReason: reason === undefined ? null : sanitizeDetail(reason),
  }
  return publishGrant(paths, next, grant, {
    event: 'grant-revoked',
    at: revokedAt,
    grantId: next.grantId,
    cycle: cycleId,
    dispatcherId: owner,
    reason: next.revokedReason,
  })
}

function rankCandidates(nodes) {
  return [...nodes].sort((a, b) => {
    const uDiff = (Number(b.urgency_level ?? 0)) - (Number(a.urgency_level ?? 0))
    if (uDiff !== 0) return uDiff
    const iDiff = (Number(b.importance_score ?? 0)) - (Number(a.importance_score ?? 0))
    if (iDiff !== 0) return iDiff
    return String(a.id).localeCompare(String(b.id))
  })
}

async function evaluateCycleState({ engine, workspaceRoot, cycle, dispatcherId, launchId, expectedGrantId, now, env, vendorRoot, pluginsDir, homeDir, hostsProbe, language }) {
  const blocked = []
  const warnings = []
  const root = assertWorkspaceDir(workspaceRoot)
  const cycleId = safeSegment(cycle, 'cycle')
  const owner = assertDispatcherId(dispatcherId)
  const nowIso = normalizeIsoTimestamp(now, 'now') ?? new Date().toISOString()
  const paths = cycleAdvancePathsOf(root)

  if (envSpawnDrillSwitch(env)) {
    blocked.push({ code: 'drill-switch-on', message: 'DSH_CONDUCT_SPAWN_DRY_RUN is enabled; real authorized advance is refused' })
  }

  const grantRead = readCycleGrant(root, cycleId)
  const grant = grantRead.ok ? grantRead.grant : null
  if (!grantRead.ok) {
    blocked.push({ code: grantRead.code, message: grantRead.error })
  } else {
    if (!sameFilePath(grant.workspaceRoot, root)) {
      blocked.push({ code: 'workspace-mismatch', message: `grant binds workspace ${grant.workspaceRoot}, not ${root}` })
    }
    if (grant.dispatcherId !== owner) {
      blocked.push({ code: 'dispatcher-mismatch', message: `grant belongs to dispatcher "${grant.dispatcherId}", not "${owner}"` })
    }
    if (!launchMatches(grant, launchId)) {
      blocked.push({ code: 'launch-mismatch', message: 'the grant is not bound to this desktop launch; a new authorization is required' })
    }
    if (expectedGrantId !== undefined && grant.grantId !== expectedGrantId) {
      blocked.push({ code: 'grant-changed', message: 'the previewed grant has been replaced; check the current grant before advancing' })
    }
    if (grant.status === 'revoked') {
      blocked.push({ code: 'grant-revoked', message: `grant ${grant.grantId} was revoked at ${grant.revokedAt}` })
    }
    if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= Date.parse(nowIso)) {
      blocked.push({ code: 'grant-expired', message: `grant ${grant.grantId} expired at ${grant.expiresAt}` })
    }
  }

  const snapshot = await readEngineSnapshot(engine, root, cycleId, { vendorRoot, pluginsDir, homeDir, hostsProbe, language })
  const { handle, cycleRecord, policies, graph, startedIds, relayFaults, plan } = snapshot
  const claims = readCycleClaims(root, cycleId)
  const claimsByNode = new Map(claims.map((claim) => [claim.node, claim]))
  const coloredNodes = cycleNodesOf(cycleRecord)
  const heldNodes = holdingIdsOf(cycleRecord)
  const heldSet = new Set(heldNodes)
  const grantedNodes = grant ? grant.scope.nodes : {}
  const grantedIds = Object.keys(grantedNodes).sort()
  const grantedSet = new Set(grantedIds)

  const effectiveWhenShelved = grant
    ? (grant.scope.whenShelved === 'stop' ? 'stop' : (policies.when_shelved === 'continue' ? 'continue' : 'stop'))
    : (policies.when_shelved === 'continue' ? 'continue' : 'stop')

  const isPaused = cycleRecord.paused === true
  if (isPaused) {
    blocked.push({ code: 'cycle-paused', message: `cycle "${cycleId}" is paused; claiming and opening new sessions are blocked` })
  }

  // Stop gates (checkpoint / shelved) from engine records.
  const stopGate = stopGateOf(cycleRecord, graph, effectiveWhenShelved)
  if (stopGate !== null) {
    blocked.push(stopGate)
  }

  // Unauthorized / outside-grant nodes & graph drift checks.
  const outsideGrant = []
  for (const nodeId of sortedUnique([...coloredNodes, ...heldNodes])) {
    const node = graph.get(nodeId)
    if (!node) {
      blocked.push({ code: 'graph-drift', nodeId, message: `cycle "${cycleId}" references missing node "${nodeId}"` })
      continue
    }
    if (grant && !grantedSet.has(nodeId) && node.status !== 'completed') {
      outsideGrant.push(nodeId)
      blocked.push({ code: 'unauthorized-node', nodeId, message: `unfinished node "${nodeId}" in cycle "${cycleId}" is not covered by grant ${grant.grantId}` })
    }
  }
  if (grant) {
    for (const nodeId of grantedIds) {
      const node = graph.get(nodeId)
      if (!node) {
        blocked.push({ code: 'graph-drift', nodeId, message: `granted node "${nodeId}" disappeared from the graph` })
        continue
      }
      const actualDeps = normalizeDependencies(node)
      const expectedDeps = grant.scope.graphSnapshot.dependencies[nodeId] ?? []
      if (canonicalJson(actualDeps) !== canonicalJson(expectedDeps)) {
        blocked.push({ code: 'graph-drift', nodeId, message: `dependencies of node "${nodeId}" changed since grant issuance (expected ${JSON.stringify(expectedDeps)}, got ${JSON.stringify(actualDeps)})` })
      }
      const actualMode = nodeModeOf(node)
      const expectedMode = grant.scope.graphSnapshot.modes[nodeId]
      if (actualMode !== expectedMode) {
        blocked.push({ code: 'graph-drift', nodeId, message: `mode of node "${nodeId}" changed since grant issuance (expected "${expectedMode}", got "${actualMode}")` })
      }
    }
  }

  // Pending-check evidence: unresolved claims (`in-flight`/`pending-check`), relay faults, desktop `unknown`.
  const pendingCheck = []
  for (const claim of claims) {
    if (claim.status === 'in-flight' || claim.status === 'pending-check') {
      pendingCheck.push({
        nodeId: claim.node,
        source: 'claim',
        code: claim.code ?? (claim.status === 'in-flight' ? 'in-flight-unresolved' : 'pending-check'),
        ...(claim.sessionId ? { sessionId: claim.sessionId } : {}),
        ...(claim.detail ? { detail: claim.detail } : {}),
        claimPath: claim.path,
      })
    }
  }
  for (const [nodeId, fault] of Object.entries(relayFaults)) {
    if (fault?.cycle === cycleId || grantedSet.has(nodeId)) {
      pendingCheck.push({
        nodeId,
        source: 'relay-fault',
        code: fault.code ?? 'relay-fault',
        ...(fault.detail ? { detail: fault.detail } : {}),
      })
    }
  }
  const awaitingVisible = []
  for (const nodeId of sortedUnique([...grantedIds, ...heldNodes])) {
    const sel = grantedNodes[nodeId]
    const delivery = readDeliveryRecord(root, nodeId)
    if (!delivery) continue
    if (delivery.cycle !== cycleId && sel?.host !== DESKTOP_HOST_WORD) continue
    if (graph.get(nodeId)?.status === 'completed' && delivery.status !== 'unknown') continue
    if (delivery.status === 'unknown') {
      pendingCheck.push({
        nodeId,
        source: 'desktop-delivery',
        code: 'desktop-dispatch-unknown',
        detail: 'desktop delivery record is in status "unknown"',
      })
    } else if (delivery.status === 'created-pending-visible') {
      awaitingVisible.push({
        nodeId,
        threadId: delivery.threadId,
        deliveryRecord: deliveryRecordPathOf(root, nodeId),
        broadcastObserved: delivery.broadcastObserved === true,
      })
    }
  }
  if (pendingCheck.length > 0) {
    blocked.push({
      code: 'pending-check',
      message: `${pendingCheck.length} unresolved pending-check record(s) require reconciliation before advancing`,
    })
  }

  // Concurrency and dispatch budget computation.
  const cycleParallel = normalizeParallel(policies.parallel)
  const grantMaxConcurrent = grant ? grant.scope.maxConcurrent : cycleParallel
  const effectiveMaxConcurrent = Math.min(grantMaxConcurrent, cycleParallel)
  const activeSet = new Set(heldNodes)
  for (const claim of claims) {
    if (claim.status === 'in-flight' || claim.status === 'pending-check') {
      activeSet.add(claim.node)
    } else if (claim.status === 'awaiting-visible' && graph.get(claim.node)?.status !== 'completed') {
      activeSet.add(claim.node)
    }
  }
  const activeCount = activeSet.size
  const freeSlots = Math.max(0, effectiveMaxConcurrent - activeCount)

  const grantDispatchedClaims = grant
    ? claims.filter((claim) => claim.grantId === grant.grantId && ['opened', 'awaiting-visible', 'in-flight', 'pending-check'].includes(claim.status))
    : []
  const maxDispatches = grant ? grant.scope.maxDispatches : null
  const dispatchedCount = grantDispatchedClaims.length
  const remainingDispatches = maxDispatches === null ? null : Math.max(0, maxDispatches - dispatchedCount)

  // Partition nodes by status.
  const completed = []
  const pendingDependencies = []
  const alreadyHeldDispatchable = []
  const readyUnheld = []
  for (const nodeId of sortedUnique([...coloredNodes, ...heldNodes])) {
    const node = graph.get(nodeId)
    if (!node) continue
    if (node.status === 'completed') {
      completed.push(nodeId)
      continue
    }
    if (node.status === 'shelved') continue
    const claim = claimsByNode.get(nodeId)
    const alreadyDispatched = startedIds.has(nodeId)
      || (claim && ['opened', 'awaiting-visible', 'in-flight', 'pending-check'].includes(claim.status))
      || awaitingVisible.some((item) => item.nodeId === nodeId)
    if (alreadyDispatched) continue
    const deps = normalizeDependencies(node)
    const waitingOn = deps.filter((dep) => graph.get(dep)?.status !== 'completed')
    if (heldSet.has(nodeId)) {
      alreadyHeldDispatchable.push(node)
    } else if (waitingOn.length > 0) {
      pendingDependencies.push({ nodeId, waitingOn })
    } else {
      readyUnheld.push(node)
    }
  }

  // Respect effectiveMaxConcurrent strictly even if held nodes exceed it.
  if (heldNodes.length > effectiveMaxConcurrent) {
    blocked.push({
      code: 'concurrency-exceeded',
      message: `cycle "${cycleId}" holds ${heldNodes.length} node(s), exceeding effectiveMaxConcurrent=${effectiveMaxConcurrent}`,
    })
  }

  const rankedUnheld = rankCandidates(readyUnheld)
  const plannedHeld = rankCandidates(alreadyHeldDispatchable)
  const toPin = plannedHeld.length === 0 || freeSlots > 0 ? rankedUnheld.slice(0, freeSlots) : []
  const candidatePool = [
    ...plannedHeld.map((node) => ({ node, action: 'dispatch-held' })),
    ...toPin.map((node) => ({ node, action: 'pin-and-dispatch' })),
  ]
  const plannedRaw = remainingDispatches === null ? candidatePool : candidatePool.slice(0, remainingDispatches)
  if (maxDispatches !== null && candidatePool.length > 0 && remainingDispatches === 0) {
    blocked.push({
      code: 'dispatch-budget-exhausted',
      message: `grant ${grant.grantId} reached maxDispatches=${maxDispatches}`,
    })
  }

  // Resolve and verify host/model/effort against the grant (read-only; skip preview if paused).
  const plannedNodes = []
  if (!isPaused && grant) {
    for (const item of plannedRaw) {
      const nodeId = item.node.id
      const expected = grantedNodes[nodeId]
      if (!expected) {
        blocked.push({ code: 'unauthorized-node', nodeId, message: `candidate node "${nodeId}" is not in grant ${grant.grantId}` })
        continue
      }
      const resolved = await resolveNodeSelectionReadOnly(handle, cycleRecord, cycleId, nodeId, {
        ignoreNotHeld: item.action === 'pin-and-dispatch',
      })
      warnings.push(...resolved.warnings)
      const mismatch = selectionMismatchReason(nodeId, resolved, expected)
      if (mismatch !== null) {
        blocked.push({ ...mismatch, nodeId })
        continue
      }
      if (resolved.blocked.length > 0) {
        for (const reason of resolved.blocked) {
          blocked.push({ code: 'engine-blocked', nodeId, message: String(reason) })
        }
        continue
      }
      if (expected.host === DESKTOP_HOST_WORD) {
        const delivery = readDeliveryRecord(root, nodeId)
        if (delivery !== null) {
          blocked.push({ code: 'delivery-record-exists', nodeId, message: `desktop delivery record already exists for node "${nodeId}" (status=${delivery.status})` })
          continue
        }
      }
      plannedNodes.push({
        nodeId,
        title: String(item.node.title ?? ''),
        action: item.action,
        host: expected.host,
        model: expected.model,
        ...(expected.effort === undefined ? {} : { effort: expected.effort }),
        mode: nodeModeOf(item.node),
        requiresVisibleConfirmation: expected.host === DESKTOP_HOST_WORD,
        requiresUserApproval: expected.host === DESKTOP_HOST_WORD,
        maxAutomatedStep: expected.host === DESKTOP_HOST_WORD ? 'create-only' : 'open-session',
        costOwner: costOwnerFor(expected.host, expected.model, expected.effort),
      })
    }
  }

  // Cost summary grouped by host.
  const hostGroups = new Map()
  for (const entry of plannedNodes) {
    let group = hostGroups.get(entry.host)
    if (!group) {
      group = { host: entry.host, models: new Set(), nodeCount: 0, billingNote: costOwnerFor(entry.host, entry.model, entry.effort) }
      hostGroups.set(entry.host, group)
    }
    group.models.add(entry.effort === undefined ? entry.model : `${entry.model} (${entry.effort})`)
    group.nodeCount += 1
  }
  const byHost = [...hostGroups.values()].map((group) => ({
    host: group.host,
    models: [...group.models].sort(),
    nodeCount: group.nodeCount,
    billingNote: group.billingNote,
  }))

  // Determine overall status word.
  const allGrantedDone = grantedIds.length > 0 && grantedIds.every((id) => graph.get(id)?.status === 'completed')
  let status = 'idle'
  if (grant && grant.status === 'revoked') status = 'revoked'
  else if (isPaused) status = 'paused'
  else if (pendingCheck.length > 0) status = 'pending-check'
  else if (stopGate !== null) status = 'stopped'
  else if (blocked.length > 0) status = 'blocked'
  else if (plannedNodes.length > 0) status = 'ready'
  else if (awaitingVisible.length > 0) status = 'awaiting-visible'
  else if (allGrantedDone) status = 'complete'

  return {
    root,
    cycleId,
    owner,
    nowIso,
    paths,
    grant,
    handle,
    cycleRecord,
    policies,
    graph,
    startedIds,
    plan,
    status,
    concurrency: { grantMaxConcurrent, cycleParallel, effectiveMaxConcurrent, activeCount, freeSlots },
    budget: { maxDispatches, dispatchedCount, remainingDispatches },
    costOwner: {
      summary: byHost.length === 0
        ? 'no new sessions planned; no host quota will be consumed'
        : `planned ${plannedNodes.length} node(s) across ${byHost.map((g) => `${g.host}(${g.nodeCount})`).join(', ')}; user/host accounts bear quota`,
      byHost,
    },
    plannedNodes,
    awaitingVisible,
    alreadyActive: [...activeSet].sort(),
    completed: completed.sort(),
    pendingDependencies,
    outsideGrant: sortedUnique(outsideGrant),
    pendingCheck,
    blocked,
    warnings: sortedUnique(warnings),
  }
}

/**
 * Strictly read-only preview of what one authorized cycle advance would do.
 * Writes zero bytes, creates no directories, takes no locks, opens no sessions.
 */
export async function previewCycleAdvance(input) {
  const state = await evaluateCycleState(input)
  return {
    dryRun: true,
    canAdvance: state.blocked.length === 0 && state.plannedNodes.length > 0,
    status: state.status,
    workspaceRoot: state.root,
    cycle: state.cycleId,
    grantId: state.grant?.grantId ?? null,
    dispatcherId: state.grant?.dispatcherId ?? null,
    expiresAt: state.grant?.expiresAt ?? null,
    concurrency: state.concurrency,
    budget: state.budget,
    costOwner: state.costOwner,
    plannedNodes: state.plannedNodes,
    awaitingVisible: state.awaitingVisible,
    alreadyActive: state.alreadyActive,
    completed: state.completed,
    pendingDependencies: state.pendingDependencies,
    outsideGrant: state.outsideGrant,
    pendingCheck: state.pendingCheck,
    blocked: state.blocked,
    warnings: state.warnings,
  }
}

function isExplicitPreSendRefusal(error) {
  if (error?.outcome === 'not-dispatched' || error?.kind === 'refused') return true
  const msg = error instanceof Error ? error.message : String(error)
  return /^(dsh-dispatch-refused|antigravity-dispatch-refused|desktop-dispatch-refused|cycle-advance-refused)\b/.test(msg)
}

function classifyUnknownCode(host, error) {
  const msg = error instanceof Error ? error.message : String(error)
  if (/claim that says so is missing|started.*claim/i.test(msg)) return 'started-marker-write-failed'
  const match = /^(dsh-dispatch-unknown|antigravity-dispatch-unknown|desktop-dispatch-unknown|cycle-advance-unknown)(?:\s+([A-Za-z0-9_.-]+))?/.exec(msg)
  if (match) return match[2] ?? match[1]
  return `${host}-dispatch-unknown`
}

/**
 * Execute exactly one authorized wave of cycle advance.
 * - Cross-process exclusive cycle lock covers checks + pinning + exclusive `in-flight` intent write.
 * - Network/executor dispatch runs after releasing the cycle lock while per-node claim files block
 *   duplicates across overlapping processes and restarts.
 */
export async function advanceCycle(input) {
  if (!input?.engine) throw refusedError('missing-engine', 'advanceCycle requires the bundled engine')
  if (!input?.executor || typeof input.executor.dispatch !== 'function') {
    throw refusedError('missing-executor', 'advanceCycle requires an executor with dispatch(request)')
  }
  const root = assertWorkspaceDir(input.workspaceRoot)
  const cycleId = safeSegment(input.cycle, 'cycle')
  const owner = assertDispatcherId(input.dispatcherId)
  const advanceId = `adv-${randomUUID()}`
  const paths = cycleAdvancePathsOf(root)
  const lockPath = paths.lockPathOf(cycleId)

  const lock = acquireCycleLock(lockPath)
  if (!lock.ok) {
    return {
      advanceId,
      action: 'blocked',
      workspaceRoot: root,
      cycle: cycleId,
      grantId: null,
      dispatcherId: owner,
      pinned: [],
      dispatched: [],
      refused: [],
      pendingCheck: [],
      blocked: [{
        code: lock.code,
        message: lock.code === 'cycle-busy'
          ? `cycle lock at ${lockPath} is held by another caller; reconcile before proceeding (locks are never cleared by age)`
          : `could not acquire cycle lock: ${lock.detail}`,
      }],
      concurrency: null,
      budget: null,
      warnings: [],
      plan: null,
    }
  }

  const reserved = []
  const pinned = []
  let state
  try {
    state = await evaluateCycleState(input)
    if (state.blocked.length > 0 || state.plannedNodes.length === 0) {
      const action = state.status === 'pending-check' ? 'pending_check'
        : state.status === 'awaiting-visible' ? 'awaiting_visible'
          : state.status
      return {
        advanceId,
        action,
        workspaceRoot: root,
        cycle: cycleId,
        grantId: state.grant?.grantId ?? null,
        dispatcherId: owner,
        pinned: [],
        dispatched: [],
        refused: [],
        pendingCheck: state.pendingCheck,
        blocked: state.blocked,
        concurrency: state.concurrency,
        budget: state.budget,
        warnings: state.warnings,
        plan: state.plan,
      }
    }

    // Pin unheld nodes and write exclusive durable `in-flight` claims INSIDE the cycle lock.
    for (const candidate of state.plannedNodes) {
      assertDispatchPermission(input)
      const claimPath = paths.claimPathOf(cycleId, candidate.nodeId)
      try {
        mkdirSync(dirname(claimPath), { recursive: true })
      } catch (error) {
        throw refusedError('claim-write-failed', `could not prepare claim directory for node "${candidate.nodeId}": ${sanitizeDetail(error?.message)}`)
      }
      const claim = {
        schemaVersion: CYCLE_ADVANCE_SCHEMA_VERSION,
        advanceId,
        grantId: state.grant.grantId,
        cycle: cycleId,
        node: candidate.nodeId,
        dispatcherId: owner,
        host: candidate.host,
        model: candidate.model,
        ...(candidate.effort === undefined ? {} : { effort: candidate.effort }),
        status: 'in-flight',
        pid: process.pid,
        startedAt: state.nowIso,
        updatedAt: state.nowIso,
      }
      try {
        writeJsonAtomic(claimPath, claim, { exclusive: true })
      } catch (error) {
        if (error?.code === 'EEXIST') {
          state.warnings.push(`node ${candidate.nodeId} already holds an active durable claim; skipping`)
          continue
        }
        throw refusedError('claim-write-failed', `could not persist durable in-flight claim for node "${candidate.nodeId}": ${sanitizeDetail(error?.message)}`)
      }
      if (candidate.action === 'pin-and-dispatch') {
        try {
          await state.handle.ledger.cycles.hold(cycleId, candidate.nodeId)
          pinned.push(candidate.nodeId)
        } catch (error) {
          // Pinning failed before any dispatch: safely release the claim.
          try { unlinkSync(claimPath) } catch { /* already gone */ }
          throw error
        }
      }
      reserved.push({ candidate, claim, claimPath })
    }
  } catch (error) {
    // Nothing in this wave has left yet. Do not strand earlier reservations if the
    // desktop disconnects (or another reservation fails) while awaiting a hold.
    for (const { claimPath } of reserved) {
      try { unlinkSync(claimPath) } catch { /* retain evidence if cleanup failed */ }
    }
    throw error
  } finally {
    releaseCycleLock(lockPath)
  }

  // Execute each reserved node outside the cycle lock using the engine's conductor.dispatch.
  const dispatched = []
  const refused = []
  const pendingCheck = []
  const warnings = [...state.warnings]
  let haltReason = null

  // This synchronous guard travels with the request. Host adapters run it again after
  // their asynchronous preparation, immediately before opening a session.
  const assertDispatchAllowed = () => {
    assertDispatchPermission(input)
    const fresh = readCycleGrant(root, cycleId)
    if (!fresh.ok) throw refusedError(fresh.code, fresh.error)
    const grant = fresh.grant
    if (grant.digest !== state.grant.digest || grant.dispatcherId !== owner || !sameFilePath(grant.workspaceRoot, root)) {
      throw refusedError('grant-changed', 'cycle grant changed before dispatch; nothing was sent')
    }
    if (!launchMatches(grant, input.launchId)) {
      throw refusedError('launch-mismatch', 'the grant does not belong to the current desktop launch')
    }
    if (grant.status === 'revoked') {
      throw refusedError('grant-revoked', `grant ${grant.grantId} was revoked before dispatch; nothing was sent`)
    }
    const checkIso = normalizeIsoTimestamp(input.now, 'now') ?? new Date().toISOString()
    if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= Date.parse(checkIso)) {
      throw refusedError('grant-expired', `grant ${grant.grantId} expired before dispatch; nothing was sent`)
    }
    if (envSpawnDrillSwitch(input.env)) throw refusedError('drill-switch-on', 'drill switch is on; real dispatch is refused')
  }

  for (const item of reserved) {
    if (haltReason !== null) {
      // Safe release of unstarted reservations after an earlier stop in this wave.
      try { unlinkSync(item.claimPath) } catch { /* already gone */ }
      refused.push({
        nodeId: item.candidate.nodeId,
        host: item.candidate.host,
        code: `halted-after-${haltReason}`,
        message: `not dispatched because an earlier node in this wave entered ${haltReason}`,
        released: true,
      })
      continue
    }

    const { candidate, claimPath } = item
    const expected = state.grant.scope.nodes[candidate.nodeId]
    let invokedUnderlying = false
    let openedReceipt = null
    let currentClaim = { ...item.claim }
    let humanGateViolation = false

    const guardedExecutor = {
      async dispatch(request = {}) {
        // Re-verify grant & route inside the engine dispatch call right before leaving this process.
        assertDispatchAllowed()
        if (request.dryRun === true) {
          throw refusedError('drill-switch-on', 'engine flagged dryRun during authorized cycle advance; refusing')
        }
        if (request.node !== candidate.nodeId || request.cycle !== cycleId) {
          throw refusedError('unauthorized-node', 'engine dispatch target drifted from reserved node; nothing was sent')
        }
        const mismatch = selectionMismatchReason(candidate.nodeId, request, expected)
        if (mismatch !== null) {
          throw refusedError(mismatch.code, `${mismatch.message} (re-checked before dispatch; nothing was sent)`)
        }
        if (expected.host === DESKTOP_HOST_WORD && request.visible === true) {
          throw refusedError('human-bypass-forbidden', 'cycle advance cannot pass visible confirmation for codex desktop nodes')
        }

        // Persist prompt hash on the in-flight claim before invoking the underlying executor.
        const promptText = typeof request.prompt === 'string' ? request.prompt : ''
        currentClaim = {
          ...currentClaim,
          promptSha256: sha256Hex(promptText),
          updatedAt: new Date().toISOString(),
        }
        try {
          writeJsonAtomic(claimPath, currentClaim)
        } catch (error) {
          throw refusedError('claim-write-failed', `could not update in-flight claim before dispatch: ${sanitizeDetail(error?.message)}`)
        }

        if (typeof input.onBeforeDispatch === 'function') {
          await input.onBeforeDispatch({ cycle: cycleId, node: candidate.nodeId, host: expected.host, model: expected.model, effort: expected.effort, claimPath })
        }

        assertDispatchAllowed()
        invokedUnderlying = true
        const result = await input.executor.dispatch({
          ...request,
          assertDispatchAllowed,
          ...(expected.host === DESKTOP_HOST_WORD ? { step: 'create-only', allowSend: false } : {}),
        })
        openedReceipt = result ?? {}
        if (expected.host === DESKTOP_HOST_WORD && openedReceipt?.delivery?.status === 'sent') {
          humanGateViolation = true
        }
        return openedReceipt
      },
    }

    const dispatchHandle = openEngineHandle(input.engine, root, {
      executor: guardedExecutor,
      vendorRoot: input.vendorRoot,
      pluginsDir: input.pluginsDir,
      homeDir: input.homeDir,
      hostsProbe: input.hostsProbe,
      language: input.language,
    })

    try {
      const receipt = await dispatchHandle.conductor.dispatch({
        cycle: cycleId,
        node: candidate.nodeId,
        host: expected.host,
        model: expected.model,
        ...(expected.effort === undefined ? {} : { effort: expected.effort }),
      })
      if (receipt.action === 'already_open') {
        const startedNow = new Set(await dispatchHandle.conductor.startedHolding({ cycle: cycleId }))
        if (startedNow.has(candidate.nodeId)) {
          try { unlinkSync(claimPath) } catch { /* already gone */ }
          dispatched.push({
            nodeId: candidate.nodeId,
            host: expected.host,
            model: expected.model,
            ...(expected.effort === undefined ? {} : { effort: expected.effort }),
            sessionId: null,
            outcome: 'already-open',
          })
          appendAudit(paths.auditFile, {
            event: 'dispatch-already-open',
            at: new Date().toISOString(),
            advanceId,
            grantId: state.grant.grantId,
            cycle: cycleId,
            node: candidate.nodeId,
            host: expected.host,
            model: expected.model,
          })
        } else {
          // Ambiguous state: keep claim on disk as pending-check.
          throw unknownError('already-open-unverified', 'engine reported already_open without a confirmed started marker on disk')
        }
        continue
      }

      if (humanGateViolation) {
        throw unknownError('human-gate-violation', 'codex desktop executor reported status="sent" during create-only cycle advance; reconcile immediately')
      }

      const session = receipt.session ?? {}
      const sessionId = typeof session.sessionId === 'string' ? session.sessionId : null
      const finalStatus = expected.host === DESKTOP_HOST_WORD ? 'awaiting-visible' : 'opened'
      const updatedClaim = {
        ...currentClaim,
        status: finalStatus,
        sessionId,
        ...(expected.host === DESKTOP_HOST_WORD ? {
          deliveryRecord: session.delivery?.record ?? deliveryRecordPathOf(root, candidate.nodeId),
          broadcastObserved: session.delivery?.broadcastObserved === true,
        } : {}),
        updatedAt: new Date().toISOString(),
      }
      let receiptWriteFailed = false
      try {
        writeJsonAtomic(claimPath, updatedClaim)
      } catch (error) {
        receiptWriteFailed = true
        haltReason = 'pending-check'
        const detail = sanitizeDetail(`receipt persistence failed after session opened: ${error?.message ?? error}`)
        let relayFaultRecorded = false
        try {
          await input.engine.recordRelayFault(root, {
            node: candidate.nodeId,
            cycle: cycleId,
            code: 'cycle-advance-receipt-write-failed',
            detail,
            source: 'cycle-advance',
            host: expected.host,
          })
          relayFaultRecorded = true
        } catch { /* evidence stays in return value and in-flight claim */ }
        pendingCheck.push({
          nodeId: candidate.nodeId,
          host: expected.host,
          code: 'cycle-advance-receipt-write-failed',
          sessionId,
          message: detail,
          claimPath,
          relayFaultRecorded,
          receiptWriteFailed: true,
        })
        appendAudit(paths.auditFile, {
          event: 'dispatch-pending-check',
          at: new Date().toISOString(),
          advanceId,
          grantId: state.grant.grantId,
          cycle: cycleId,
          node: candidate.nodeId,
          host: expected.host,
          model: expected.model,
          sessionId,
          code: 'cycle-advance-receipt-write-failed',
          detail,
        })
        continue
      }

      const auditOk = appendAudit(paths.auditFile, {
        event: finalStatus === 'awaiting-visible' ? 'dispatch-awaiting-visible' : 'dispatch-opened',
        at: updatedClaim.updatedAt,
        advanceId,
        grantId: state.grant.grantId,
        cycle: cycleId,
        node: candidate.nodeId,
        host: expected.host,
        model: expected.model,
        ...(expected.effort === undefined ? {} : { effort: expected.effort }),
        sessionId,
        promptSha256: currentClaim.promptSha256,
      })
      dispatched.push({
        nodeId: candidate.nodeId,
        host: expected.host,
        model: expected.model,
        ...(expected.effort === undefined ? {} : { effort: expected.effort }),
        sessionId,
        outcome: finalStatus,
        ...(expected.host === DESKTOP_HOST_WORD ? {
          deliveryRecord: updatedClaim.deliveryRecord,
          broadcastObserved: updatedClaim.broadcastObserved,
        } : {}),
        ...(auditOk ? {} : { auditWriteFailed: true }),
      })
      if (!auditOk) {
        warnings.push(`audit line could not be appended to ${paths.auditFile} for node ${candidate.nodeId}`)
      }
    } catch (error) {
      const detail = sanitizeDetail(error instanceof Error ? error.message : String(error))
      const provablyNotSent = (!invokedUnderlying || isExplicitPreSendRefusal(error)) && openedReceipt === null && !humanGateViolation
      if (provablyNotSent) {
        try { unlinkSync(claimPath) } catch { /* already gone */ }
        const code = error?.code ?? (detail.split(/\s+/)[1]?.replace(/:$/, '') || 'dispatch-refused')
        if (code === 'manual-handoff' || code === 'dispatch-stopped') haltReason = code
        refused.push({
          nodeId: candidate.nodeId,
          host: expected.host,
          code,
          message: detail,
          released: true,
        })
        appendAudit(paths.auditFile, {
          event: 'dispatch-refused',
          at: new Date().toISOString(),
          advanceId,
          grantId: state.grant.grantId,
          cycle: cycleId,
          node: candidate.nodeId,
          host: expected.host,
          model: expected.model,
          code,
          detail,
        })
        continue
      }

      // Unknown / post-send / receipt-lost / started-marker-write-failed: retain durable evidence!
      haltReason = 'pending-check'
      const code = humanGateViolation ? 'human-gate-violation' : classifyUnknownCode(expected.host, error)
      const sessionId = typeof openedReceipt?.sessionId === 'string' ? openedReceipt.sessionId : null
      const pendingClaim = {
        ...currentClaim,
        status: 'pending-check',
        code,
        detail,
        ...(sessionId === null ? {} : { sessionId }),
        updatedAt: new Date().toISOString(),
      }
      let claimWriteOk = true
      try {
        writeJsonAtomic(claimPath, pendingClaim)
      } catch {
        // Original `in-flight` file remains on disk, which still blocks restart re-dispatch.
        claimWriteOk = false
      }
      let relayFaultRecorded = false
      try {
        await input.engine.recordRelayFault(root, {
          node: candidate.nodeId,
          cycle: cycleId,
          code,
          detail,
          source: 'cycle-advance',
          host: expected.host,
        })
        relayFaultRecorded = true
      } catch { /* evidence lives in claim file and response */ }
      pendingCheck.push({
        nodeId: candidate.nodeId,
        host: expected.host,
        code,
        ...(sessionId === null ? {} : { sessionId }),
        message: detail,
        claimPath,
        relayFaultRecorded,
        ...(claimWriteOk ? {} : { receiptWriteFailed: true }),
      })
      appendAudit(paths.auditFile, {
        event: 'dispatch-pending-check',
        at: pendingClaim.updatedAt,
        advanceId,
        grantId: state.grant.grantId,
        cycle: cycleId,
        node: candidate.nodeId,
        host: expected.host,
        model: expected.model,
        ...(sessionId === null ? {} : { sessionId }),
        code,
        detail,
      })
    }
  }

  const afterHandle = openEngineHandle(input.engine, root, input)
  const afterPlan = await afterHandle.conductor.next({ cycle: cycleId })
  const claimsAfter = readCycleClaims(root, cycleId)
  const heldAfter = holdingIdsOf(await afterHandle.ledger.cycles.show(cycleId))
  const activeSetAfter = new Set(heldAfter)
  for (const claim of claimsAfter) {
    if (claim.status === 'in-flight' || claim.status === 'pending-check') {
      activeSetAfter.add(claim.node)
    } else if (claim.status === 'awaiting-visible' && state.graph.get(claim.node)?.status !== 'completed') {
      activeSetAfter.add(claim.node)
    }
  }
  const dispatchedCountAfter = claimsAfter.filter(
    (claim) => claim.grantId === state.grant.grantId && ['opened', 'awaiting-visible', 'in-flight', 'pending-check'].includes(claim.status),
  ).length
  const action = pendingCheck.length > 0 ? 'pending_check'
    : dispatched.some((d) => d.outcome === 'awaiting-visible') ? 'awaiting_visible'
      : dispatched.length > 0 ? 'dispatched'
        : refused.length > 0 ? 'refused'
          : 'idle'

  return {
    advanceId,
    action,
    workspaceRoot: root,
    cycle: cycleId,
    grantId: state.grant.grantId,
    dispatcherId: owner,
    pinned,
    dispatched,
    refused,
    pendingCheck,
    blocked: [],
    concurrency: {
      grantMaxConcurrent: state.concurrency.grantMaxConcurrent,
      cycleParallel: state.concurrency.cycleParallel,
      effectiveMaxConcurrent: state.concurrency.effectiveMaxConcurrent,
      activeCountBefore: state.concurrency.activeCount,
      activeCountAfter: activeSetAfter.size,
      freeSlotsRemaining: Math.max(0, state.concurrency.effectiveMaxConcurrent - activeSetAfter.size),
    },
    budget: {
      maxDispatches: state.budget.maxDispatches,
      dispatchedCount: dispatchedCountAfter,
      remainingDispatches: state.budget.maxDispatches === null ? null : Math.max(0, state.budget.maxDispatches - dispatchedCountAfter),
    },
    warnings: sortedUnique(warnings),
    plan: afterPlan,
  }
}

export const _internal = { MAX_LOCK_ATTEMPTS, sanitizeDetail, canonicalJson }
