/**
 * The Codex plugin's own host discovery half: door-record scanning plus the loopback `/health` and
 * `/models` probes, and the driving host's local Codex model catalog.
 *
 * Semantics follow the DSH host's `hosts-probe` (door scan, per-candidate `/health`, targeted
 * `/models` for one named host only, graceful degradation when a host lacks `/models`) without the
 * two-host assumption: a record in the unified doors directory is judged by the fields every door
 * carries (`pid`, `port`, `token`), never by its host name or kind, so a harness this file has
 * never heard of joins the scan unchanged.
 *
 * Codex dispatch preflight needs the shared desktop's live door and visible catalog.
 * When it is offline, planning can still query the local executable for
 * `model/list` (initialize → initialized → model/list, stdio JSONL, bounded, cached briefly). The
 * query never starts a thread or a turn, never writes the pipeline, and never returns a credential.
 *
 * Everything is read-only: HTTP GET on loopback doors only, one child process for the catalog, no
 * inbound service, no queue, no forwarding.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chooseDoor, parseDoorHealth, pidIsAlive, validateDoorRecord } from './dsh/door-record.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
/** The vendored engine carries the one door-location reader (`SW_DOORS_DIR` and friends live there). */
const DEFAULT_VENDOR_ROOT = resolve(MODULE_DIR, '..', 'vendor', 'superworker-core')

const HEALTH_TIMEOUT_MS = 2000
const MODELS_TIMEOUT_MS = 8000
const CODEX_TIMEOUT_MS = 8000
const CODEX_CACHE_TTL_MS = 15000
const CODEX_VERSION_PROBE_MS = 3000
const CODEX_EMPTY_RETRY_MS = 300
/** The page bound a catalog read walks before it stops and marks the reading incomplete. */
const CODEX_MAX_CATALOG_PAGES = 32
const DETAIL_LIMIT = 200

/**
 * The door record's declared host word that keys the AG-style routing rule: the Antigravity
 * sidecar publishes its unified door with `host: "antigravity"` (its own door convention, owned
 * once in its `door-convention.mjs`), and a door that declares itself that host declares the
 * sidecar's routing rule with it — the route rides whole and the opener strips the provider
 * prefix when the session opens. Nothing else keys on a host name: door admission still judges
 * records by their fields only.
 */
const AG_STYLE_DOOR_HOST = 'antigravity'

function isRecordObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function loopbackAddressOf(value) {
  const address = nonEmptyString(value)
  if (address === null) return null
  return address === '127.0.0.1' || address === '::1' || address === 'localhost' ? address : null
}

/** Keep one detail line: no stack, no multi-line dump, bounded length. */
function sanitizeDetail(text) {
  const line = String(text ?? '').split('\n').map((part) => part.trim()).filter((part) => part.length > 0)[0] ?? ''
  return line.replace(/\s+/g, ' ').slice(0, DETAIL_LIMIT)
}

async function readJsonFile(filePath) {
  let text
  try {
    text = await readFile(filePath, 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(text)
    return isRecordObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** One loopback GET with a bearer token; resolves `{status, text}` or throws. */
function loopbackGet(address, port, path, token, timeoutMs) {
  const hostPart = address.includes(':') ? `[${address}]` : address
  const url = `http://${hostPart}:${port}${path}`
  return new Promise((resolveRequest, rejectRequest) => {
    // `agent: false` keeps every probe off the keep-alive pool: one request, one socket, released
    // as soon as the answer is read, so neither this process nor a probed door holds connections.
    const request = http.request(url, { method: 'GET', headers: { authorization: `Bearer ${token}` }, agent: false }, (response) => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => resolveRequest({ status: response.statusCode ?? 0, text }))
      response.on('error', rejectRequest)
    })
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`loopback ${path} timed out after ${timeoutMs}ms`))
    })
    request.on('error', rejectRequest)
    request.end()
  })
}

/**
 * One door record as a probe candidate, before its own `/health` is asked. In the unified
 * directory (`requireKind === null`) the record is judged by its fields only, so any harness can
 * publish a door; the legacy DSH and sidecar locations keep the kind their writers pin.
 */
function doorCandidateOf(record, requireKind, fallbackHost) {
  if (!isRecordObject(record)) return null
  if (requireKind !== null && record.kind !== requireKind) return null
  const pid = record.pid
  const port = record.port
  const token = record.token
  if (
    typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1 ||
    typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof token !== 'string' || token.length === 0
  ) {
    return null
  }
  const declaredAddress = loopbackAddressOf(record.address)
  const legacyHost = loopbackAddressOf(record.host)
  const address = declaredAddress ?? legacyHost ?? (record.address === undefined ? '127.0.0.1' : null)
  if (address === null) return null
  const recordHost = nonEmptyString(record.host)
  const namedHost = recordHost !== null && legacyHost === null ? recordHost : null
  return {
    pid,
    port,
    token,
    address,
    namedHost: namedHost ?? fallbackHost,
    codexV1: record.kind === 'superworker-door' && record.protocolVersion === '1' &&
      record.host === 'codex' && token.trim().length >= 16 &&
      Number.isFinite(Date.parse(record.startedAt)),
    // Reading catalogs is deliberately more permissive than writing to a sidecar.
    antigravityV1: record.protocolVersion === '1' && token.length >= 16 && (
      (record.kind === 'superworker-door' && record.host === AG_STYLE_DOOR_HOST && record.address === address) ||
      (record.kind === 'superworker-sidecar' && record.plugin === 'antigravity-superworker' && record.host === address)
    ),
    startedAt: nonEmptyString(record.startedAt) ?? '',
  }
}

async function jsonFilesIn(dir) {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => join(dir, name))
  } catch {
    return []
  }
}

/** The one default-model reader, shared by `/health` and `/models` bodies. */
function defaultModelOf(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const id = nonEmptyString(value)
    return id === null ? null : { id, label: id }
  }
  if (!isRecordObject(value)) return null
  const id = nonEmptyString(value.id)
  if (id === null) return null
  return {
    id,
    label: nonEmptyString(value.label) ?? id,
    ...effortsOf(value.efforts),
    ...defaultEffortOf(value.defaultEffort),
  }
}

function effortsOf(value) {
  if (!Array.isArray(value)) return {}
  const efforts = value.map(nonEmptyString).filter((word) => word !== null)
  return efforts.length > 0 ? { efforts } : {}
}

function defaultEffortOf(value) {
  const effort = nonEmptyString(value)
  return effort === null ? {} : { defaultEffort: effort }
}

/**
 * The one reading of a served catalog for one route word, mirrored from the shared engine's
 * `src/hosts/catalog.ts`: the whole word the host itself spells matches its own entry and nothing
 * else — a `provider/model` id matches its own entry (or the default reading) and never a
 * same-named sibling under another provider — and the model and its effort table are answered
 * from this one resolution, so a caller cannot drift onto another entry between the two questions.
 * One door's own routing rule rides beside the exact match: a door that declared itself the
 * AG-style host carries its routes whole and strips the provider prefix when it opens, so its
 * `provider/model` names the served entry `model`. That fallback fires only when no exact entry
 * exists, only for that declared door, and only on an unambiguous single bare entry — a lenient
 * recognition of how the target host resolves its own routes, never a cross-provider borrow.
 */
export function resolveRouteOf(reading, routeWord, declaredDoorHost) {
  const exact = reading.models.find((model) => model.id === routeWord)
  if (exact !== undefined) return { entry: exact, how: 'exact' }
  if (reading.defaultModel !== null && reading.defaultModel.id === routeWord) {
    return {
      entry: { id: reading.defaultModel.id, ...(reading.defaultModel.efforts === undefined ? {} : { efforts: reading.defaultModel.efforts }) },
      how: 'exact-default',
    }
  }
  if (declaredDoorHost === AG_STYLE_DOOR_HOST) {
    const at = routeWord.lastIndexOf('/')
    if (at > 0 && at < routeWord.length - 1) {
      const bare = routeWord.slice(at + 1)
      const stripped = reading.models.filter((model) => model.id === bare)
      if (stripped.length === 1) return { entry: stripped[0], how: 'provider-prefix', bare }
    }
  }
  return null
}

/** The per-model availability judgement the door branch and the driving-host branch share. */
function missingModelCheck(host, missing, complete) {
  return complete
    ? {
        check: 'model-unknown',
        severity: 'warn',
        summary: `host "${host}" does not list ${missing.join(', ')} in its complete catalog`,
        remediation: `Ask \`hosts --models ${host}\` for the real catalog and set a listed route (\`config set model <provider/model> --host ${host} ...\`).`,
      }
    : {
        check: 'model-unconfirmed',
        severity: 'warn',
        summary: `host "${host}" catalog is marked incomplete, so ${missing.join(', ')} cannot be confirmed or denied from this planning view`,
        remediation: `Re-check on the host side; this entry does not guess model IDs.`,
      }
}

async function probeDoorCandidate(candidate, timeoutMs) {
  if (!pidIsAlive(candidate.pid)) return null
  let health
  try {
    health = await loopbackGet(candidate.address, candidate.port, '/health', candidate.token, timeoutMs)
  } catch {
    return null
  }
  if (health.status !== 200) return null
  const { health: body } = parseDoorHealth(health.text, candidate.pid)
  if (!body) return null
  const host = nonEmptyString(body.host) ?? candidate.namedHost
  if (host === null) return null
  const capabilities = Array.isArray(body.capabilities)
    ? body.capabilities.map(nonEmptyString).filter((word) => word !== null)
    : []
  const defaultModelReading = defaultModelOf(body.defaultModel)
  // The default effort rides beside its model in either wire spelling: named inside the cell, or at
  // the body's top level when the default model is a bare id. The cell's own word wins, the loose
  // one is read only when the cell named none, and a body that names no model carries no effort at
  // all. The degraded /models reading owes this metadata back, the way the DSH probe does.
  const defaultModelEffort = defaultModelReading?.defaultEffort
    ?? (defaultModelReading === null ? undefined : defaultEffortOf(body.defaultEffort).defaultEffort)
  return {
    capability: {
      host,
      pid: candidate.pid,
      port: candidate.port,
      modelFormat: nonEmptyString(body.modelFormat),
      defaultModel: defaultModelReading?.id ?? null,
      capabilities,
      requireExplicitModel: typeof body.requireExplicitModel === 'boolean' ? body.requireExplicitModel : null,
    },
    ...(defaultModelReading === null ? {} : {
      defaultModelReading: { ...defaultModelReading, ...(defaultModelEffort === undefined ? {} : { defaultEffort: defaultModelEffort }) },
    }),
    token: candidate.token,
    address: candidate.address,
    startedAt: candidate.startedAt,
    // The door record's own declared host word (its convention name, not the runtime /health
    // body's): the only routing semantics a probe may key on a name.
    declaredDoorHost: candidate.namedHost,
    codexV1: candidate.codexV1 && body.host === 'codex' && body.protocolVersion === '1' &&
      capabilities.includes('models'),
    antigravityV1: candidate.antigravityV1 && body.host === AG_STYLE_DOOR_HOST && body.protocolVersion === '1',
    probeSource: 'door',
  }
}

/**
 * Resolve the local Codex executable, once per process: `SW_CODEX_EXE` when it names an existing
 * file, then `codex` on PATH (asked `--version`, bounded), then the newest Windows install under
 * `%LOCALAPPDATA%/OpenAI/Codex/bin`. `null` means this machine exposes no local Codex.
 */
function defaultResolveCodexExe(env) {
  const explicit = nonEmptyString(env.SW_CODEX_EXE)
  if (explicit !== null) {
    try {
      return statSync(explicit).isFile() ? explicit : null
    } catch {
      return null
    }
  }
  const onPath = spawnSync('codex', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: CODEX_VERSION_PROBE_MS })
  if (!onPath.error && onPath.status === 0) return 'codex'
  const localAppData = nonEmptyString(env.LOCALAPPDATA)
  if (localAppData !== null) {
    const binRoot = join(localAppData, 'OpenAI', 'Codex', 'bin')
    if (existsSync(binRoot)) {
      const candidates = []
      try {
        for (const entry of readdirSync(binRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const exe = join(binRoot, entry.name, 'codex.exe')
          if (existsSync(exe)) candidates.push({ exe, mtime: statSync(exe).mtimeMs })
        }
      } catch {
        return null
      }
      candidates.sort((a, b) => b.mtime - a.mtime)
      if (candidates.length > 0) return candidates[0].exe
    }
  }
  return null
}

/** Map one `model/list` entry onto the engine's `HostModel` shape; the reasoning efforts travel beside the id. */
export function codexModelOf(entry) {
  if (!isRecordObject(entry)) return null
  const id = nonEmptyString(entry.id) ?? nonEmptyString(entry.model)
  if (id === null) return null
  const label = nonEmptyString(entry.displayName) ?? id
  const efforts = Array.isArray(entry.supportedReasoningEfforts)
    ? entry.supportedReasoningEfforts.map((item) => (isRecordObject(item) ? nonEmptyString(item.reasoningEffort) : nonEmptyString(item))).filter((word) => word !== null)
    : []
  const defaultEffort = nonEmptyString(entry.defaultReasoningEffort)
  return {
    id,
    label,
    ...(efforts.length > 0 ? { efforts } : {}),
    ...(defaultEffort === null ? {} : { defaultEffort }),
    // The picker's own hidden marker rides beside the entry: a model the Codex picker hides is
    // still served and still dispatchable, so it stays in `models` — flagged, never dropped.
    ...(entry.hidden === true ? { hidden: true } : {}),
  }
}

/**
 * Read the local Codex model catalog through the real `codex app-server` (`initialize` →
 * `initialized` → `model/list`), stdio JSONL. One bounded child per read, hidden window; the
 * catalog answers picker-visible plus hidden entries (`includeHidden: true`) so the reading is the
 * host's complete local list. An empty first answer is retried once after a short wait, because a
 * cold catalog can briefly answer empty while it refreshes; an empty answer after that is honest
 * (the host lists nothing). No thread or turn is ever started.
 */
function readCodexCatalog({ exe, env, timeoutMs = CODEX_TIMEOUT_MS, cwd }) {
  return new Promise((resolveRead) => {
    const degraded = (detail) => resolveRead({
      host: 'codex',
      supported: false,
      defaultModel: null,
      models: [],
      complete: false,
      modelFormat: null,
      requireExplicitModel: null,
      detail,
    })
    let child
    try {
      child = spawn(exe, ['app-server'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env, ...(cwd === undefined ? {} : { cwd }) })
    } catch (error) {
      degraded(`the local codex app-server could not be started: ${sanitizeDetail(error instanceof Error ? error.message : String(error))}`)
      return
    }
    let stderr = ''
    let settled = false
    const finish = (reading) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // Close the readline and the child's pipes before the kill: a killed child with a live
      // readline can leave the parent's pipe handles stuck in a pending state on Windows, which
      // would keep this process's event loop from draining.
      try { lines.close() } catch { /* already closed */ }
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        try { stream?.destroy() } catch { /* already gone */ }
      }
      try { child.kill() } catch { /* already gone */ }
      resolveRead(reading)
    }
    const timer = setTimeout(() => {
      finish({
        host: 'codex',
        supported: false,
        defaultModel: null,
        models: [],
        complete: false,
        modelFormat: null,
        requireExplicitModel: null,
        detail: `the local codex app-server did not answer model/list within ${timeoutMs}ms`,
      })
    }, timeoutMs)
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('error', (error) => {
      degraded(`the local codex app-server could not be started: ${sanitizeDetail(error instanceof Error ? error.message : String(error))}`)
    })
    const lines = createInterface({ input: child.stdout })
    const pending = new Map()
    let nextId = 0
    lines.on('line', (line) => {
      if (line.trim() === '') return
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message.id !== undefined && pending.has(message.id)) {
        const resolvePending = pending.get(message.id)
        pending.delete(message.id)
        resolvePending(message)
      }
    })
    const request = (method, params) => new Promise((resolvePending) => {
      const id = ++nextId
      pending.set(id, resolvePending)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
    void (async () => {
      try {
        const init = await request('initialize', { clientInfo: { name: 'codex-superworker', title: 'Codex SuperWorker plugin', version: '0.1.0' } })
        if (init.error !== undefined) {
          degraded(`the local codex app-server refused initialize: ${sanitizeDetail(init.error.message ?? JSON.stringify(init.error))}`)
          return
        }
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`)
        const readPage = async (cursor) => {
          const answer = await request('model/list', cursor === undefined ? { includeHidden: true } : { includeHidden: true, cursor })
          if (answer.error !== undefined) {
            return { error: sanitizeDetail(answer.error.message ?? JSON.stringify(answer.error)) }
          }
          const data = Array.isArray(answer.result?.data) ? answer.result.data : null
          if (data === null) return { error: 'model/list answered without a data list' }
          return { data, nextCursor: answer.result?.nextCursor ?? null }
        }
        // Every page the cursor names is read before the reading may call itself complete: the
        // default page size answers in one page with no cursor, a shrunken page size names one,
        // and a reading that stops at the first page while a cursor stands would be a truncated
        // list wearing a complete mark. A page error, or the page bound, leaves a partial reading
        // that says so (`complete: false`, the reason in `detail`) instead of pretending.
        const entries = []
        let incomplete = null
        let cursor
        let page = 0
        while (true) {
          let pageRead = await readPage(cursor)
          if (pageRead.error === undefined && page === 0 && pageRead.data.length === 0 && pageRead.nextCursor === null) {
            await new Promise((resolveWait) => setTimeout(resolveWait, CODEX_EMPTY_RETRY_MS))
            pageRead = await readPage(cursor)
          }
          if (pageRead.error !== undefined) {
            incomplete = page === 0
              ? `model/list refused the catalog query: ${pageRead.error}`
              : `model/list refused a catalog page after ${entries.length} model(s): ${pageRead.error}`
            break
          }
          entries.push(...pageRead.data)
          if (pageRead.nextCursor === null) break
          page += 1
          if (page >= CODEX_MAX_CATALOG_PAGES) {
            incomplete = `the catalog still names another page after ${CODEX_MAX_CATALOG_PAGES} pages (${entries.length} model(s) so far); the listing stops here and is marked incomplete`
            break
          }
          cursor = pageRead.nextCursor
        }
        if (incomplete !== null && page === 0) {
          degraded(incomplete)
          return
        }
        const models = entries.map(codexModelOf).filter((model) => model !== null)
        const markedDefault = entries.find((entry) => isRecordObject(entry) && entry.isDefault === true)
        const defaultModel = codexModelOf(markedDefault) ?? null
        // The reading presents the picker's own split explicitly: the selectable list, and the
        // hidden entries beside it — a hidden model stays in `models` (it is still served and
        // still dispatchable), so a route naming one is judged, but nothing reads as selectable
        // that the picker hides.
        const hiddenModels = models.filter((model) => model.hidden === true).map((model) => model.id)
        const selectableModels = models.filter((model) => model.hidden !== true).map((model) => model.id)
        finish({
          host: 'codex',
          supported: true,
          defaultModel,
          models,
          complete: incomplete === null,
          modelFormat: null,
          requireExplicitModel: null,
          selectableModels,
          ...(hiddenModels.length === 0 ? {} : { hiddenModels }),
          ...(incomplete !== null ? { detail: incomplete } : stderr.trim() === '' ? {} : { detail: sanitizeDetail(stderr) }),
        })
      } catch (error) {
        degraded(`the local codex catalog query failed: ${sanitizeDetail(error instanceof Error ? error.message : String(error))}`)
      }
    })()
  })
}

/**
 * Build the probe. `env`, `resolveCodexExe` and `readCodexCatalog` are injectable so tests can pin
 * the doors directory and hand a fake local Codex over; production uses the process environment
 * and the real `codex app-server`.
 */
export function createHostsProbe({
  env = process.env,
  homeDir,
  healthTimeoutMs = HEALTH_TIMEOUT_MS,
  modelsTimeoutMs = MODELS_TIMEOUT_MS,
  codexTimeoutMs = CODEX_TIMEOUT_MS,
  resolveCodexExe = defaultResolveCodexExe,
  readCodexCatalogImpl = readCodexCatalog,
  vendorRoot = DEFAULT_VENDOR_ROOT,
  readCodexCwd,
} = {}) {
  let codexExeCache
  let codexCatalogCache = null
  let codexCatalogAt = 0

  const resolveExe = () => {
    if (codexExeCache === undefined) codexExeCache = resolveCodexExe(env)
    return codexExeCache
  }

  async function codexCatalog() {
    const now = Date.now()
    if (codexCatalogCache !== null && now - codexCatalogAt < CODEX_CACHE_TTL_MS) return codexCatalogCache
    const exe = resolveExe()
    // The config home the catalog child itself resolves — `CODEX_HOME` when the environment
    // carries one (a custom or isolated configuration), the default user home otherwise — rides
    // on the reading as its source, so a caller can tell which account's catalog it judged and
    // never reads one as the other.
    const explicitHome = nonEmptyString(env.CODEX_HOME)
    const catalogSource = explicitHome !== null
      ? { home: explicitHome, origin: 'custom-home' }
      : { home: join(homeDir ?? nonEmptyString(env.HOME) ?? nonEmptyString(env.USERPROFILE) ?? homedir(), '.codex'), origin: 'default-user-home' }
    const sourced = (reading) => ({ ...reading, catalogSource })
    if (exe === null) {
      codexCatalogCache = sourced({
        host: 'codex',
        supported: false,
        defaultModel: null,
        models: [],
        complete: false,
        modelFormat: null,
        requireExplicitModel: null,
        detail: 'the local codex executable was not found on this machine',
      })
    } else {
      const reading = readCodexCatalogImpl({ exe, env, timeoutMs: codexTimeoutMs, ...(readCodexCwd === undefined ? {} : { cwd: readCodexCwd }) })
      codexCatalogCache = Promise.resolve(reading).then(sourced)
    }
    codexCatalogAt = now
    return codexCatalogCache
  }

  const codexEntry = () => {
    const exe = resolveExe()
    if (exe === null) return null
    return {
      capability: {
        host: 'codex',
        pid: process.pid,
        port: 0,
        modelFormat: null,
        defaultModel: null,
        capabilities: ['models'],
        requireExplicitModel: null,
      },
      token: '',
      address: '',
      startedAt: '',
      probeSource: 'codex-local',
    }
  }

  async function discover(home = homeDir ?? nonEmptyString(env.HOME) ?? nonEmptyString(env.USERPROFILE) ?? homedir()) {
    const engine = await import(pathToFileURL(join(vendorRoot, 'dist', 'index.mjs')).href)
    const { globalDoorsDir, legacyDshDoorsDir, sidecarDiscoveryPaths } = engine
    const byIdentity = new Map()
    const add = (candidate) => {
      if (candidate === null) return
      const key = `${candidate.pid}:${candidate.port}:${candidate.token}`
      if (!byIdentity.has(key)) byIdentity.set(key, candidate)
    }

    const explicitDshFile = nonEmptyString(env.SW_DSH_DOOR_FILE)
    for (const file of await jsonFilesIn(globalDoorsDir(home, env))) {
      const candidate = doorCandidateOf(await readJsonFile(file), null, null)
      if (explicitDshFile && candidate?.namedHost === 'dsh') continue
      add(candidate)
    }
    if (explicitDshFile !== null) {
      const record = await readJsonFile(explicitDshFile)
      if (validateDoorRecord(record, explicitDshFile).ok) add(doorCandidateOf(record, null, 'dsh'))
    } else {
      const explicitDshDir = nonEmptyString(env.SW_DSH_DOORS_DIR)
      const dshHome = nonEmptyString(env.DSH_HOME)
      const dshDoorsDir = explicitDshDir ?? legacyDshDoorsDir(dshHome !== null ? dshHome : join(home, '.dsh'))
      for (const file of await jsonFilesIn(dshDoorsDir)) {
        add(doorCandidateOf(await readJsonFile(file), 'superworker-dsh-door', 'dsh'))
      }
    }
    const explicitSidecar = nonEmptyString(env.SW_SIDECAR_DISCOVERY_FILE)
    const sidecarFiles = explicitSidecar !== null ? [explicitSidecar] : sidecarDiscoveryPaths(home)
    for (const file of sidecarFiles) {
      add(doorCandidateOf(await readJsonFile(file), 'superworker-sidecar', 'antigravity'))
    }

    const probed = (await Promise.all([...byIdentity.values()].map((candidate) => probeDoorCandidate(candidate, healthTimeoutMs))))
      .filter((entry) => entry !== null)
    probed.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))
    const seen = new Set()
    const out = []
    for (const entry of probed) {
      const key = `${entry.capability.host}:${entry.capability.pid}:${entry.capability.port}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(entry)
    }
    // A local catalog can aid planning while the shared desktop is offline.
    if (!out.some((entry) => entry.capability.host === 'codex')) {
      const driving = codexEntry()
      if (driving !== null) out.push(driving)
    }
    return out
  }

  async function fetchModels(host, timeoutMs = modelsTimeoutMs) {
    if (host?.probeSource === 'codex-local') return codexCatalog()
    const capability = host?.capability
    if (capability === undefined) {
      return {
        host: String(host?.capability?.host ?? ''),
        supported: false,
        defaultModel: null,
        models: [],
        complete: false,
        modelFormat: null,
        requireExplicitModel: null,
        detail: 'no probed host was handed in',
      }
    }
    const labeled = host
    const degraded = (detail) => ({
      host: capability.host,
      supported: false,
      defaultModel: capability.defaultModel === null
        ? null
        : {
            id: capability.defaultModel,
            label: labeled.defaultModelReading?.label ?? capability.defaultModel,
            ...(labeled.defaultModelReading?.defaultEffort === undefined ? {} : { defaultEffort: labeled.defaultModelReading.defaultEffort }),
          },
      models: [],
      complete: false,
      modelFormat: capability.modelFormat,
      requireExplicitModel: capability.requireExplicitModel,
      detail,
    })
    let answer
    try {
      answer = await loopbackGet(host.address, capability.port, '/models', host.token, timeoutMs)
    } catch (error) {
      return degraded(`GET /models did not answer: ${sanitizeDetail(error instanceof Error ? error.message : String(error))}`)
    }
    if (answer.status === 404) return degraded('the host does not implement GET /models')
    if (answer.status !== 200) return degraded(`GET /models answered HTTP ${answer.status}`)
    let parsed
    try {
      parsed = JSON.parse(answer.text)
    } catch {
      return degraded('GET /models returned invalid JSON')
    }
    if (!isRecordObject(parsed)) return degraded('GET /models returned a non-object body')
    if (parsed.ok !== true) return degraded('GET /models refused the query')
    if (host.codexV1 && (parsed.host !== 'codex' || parsed.protocolVersion !== '1')) {
      return degraded('GET /models did not identify the shared Codex desktop')
    }
    const models = Array.isArray(parsed.models) ? parsed.models.map((entry) => {
      if (!isRecordObject(entry)) return null
      const id = nonEmptyString(entry.id)
      if (id === null) return null
      const group = nonEmptyString(entry.group)
      return { id, label: nonEmptyString(entry.label) ?? id, ...(group === null ? {} : { group }), ...effortsOf(entry.efforts), ...defaultEffortOf(entry.defaultEffort) }
    }).filter((model) => model !== null) : []
    return {
      host: nonEmptyString(parsed.host) ?? capability.host,
      supported: true,
      defaultModel: defaultModelOf(parsed.defaultModel),
      models,
      complete: parsed.complete === true,
      modelFormat: capability.modelFormat,
      requireExplicitModel: capability.requireExplicitModel,
    }
  }

  async function codexPreflight(models, selections, hasTargets) {
    const checks = []
    const doors = (await discover()).filter(entry => entry.codexV1)
    if (doors.length !== 1) {
      checks.push({
        check: 'codex-desktop-unavailable',
        severity: 'block',
        summary: 'Codex dispatch requires exactly one live shared desktop. A local catalog alone cannot open a chat.',
        remediation: 'Open Codex through the SuperWorker shared launcher and check its connection.',
      })
      return checks
    }
    if (!doors[0].capability.capabilities.includes('auto-start')) {
      checks.push({
        check: 'codex-auto-start-required',
        severity: 'block',
        summary: 'This shared Codex desktop only supports creating empty chats.',
        remediation: 'Update the Codex launcher and plugin together.',
      })
      return checks
    }
    if (!hasTargets || (models.length === 0 && selections.length === 0)) {
      return [{ check: 'host-reachable', severity: 'ok', summary: 'The shared Codex desktop is available.' }]
    }
    const catalog = await fetchModels(doors[0])
    if (!catalog.supported || !catalog.complete) {
      return [{ check: 'model-catalog-unavailable', severity: 'warn', summary: 'The shared Codex desktop did not return a complete model catalog.' }]
    }
    const targets = selections.length > 0 ? selections : models.map((model) => ({ model }))
    for (const { model, effort } of targets) {
      const entries = catalog.models.filter(entry => entry.id === model)
      if (entries.length !== 1) {
        checks.push({
          check: 'model-unknown',
          severity: 'warn',
          summary: `host "codex" does not list "${model}" in its complete catalog`,
        })
      } else if (nonEmptyString(effort) !== null && Array.isArray(entries[0].efforts) && !entries[0].efforts.includes(effort)) {
        checks.push({
          check: 'model-effort-unknown',
          severity: 'warn',
          summary: `host "codex" serves "${model}" without the configured effort ${JSON.stringify(effort)} (its catalog lists: ${entries[0].efforts.join(', ')})`,
          remediation: 'Set the model without an effort to open at the model\'s own default, or pick one of the levels the catalog lists (`config set model ... --host ... --effort ...`).',
        })
      }
    }
    if (!checks.length) checks.push({ check: 'codex-ready', severity: 'ok',
      summary: 'The shared Codex desktop and selection are available.' })
    return checks
  }

  /**
   * The read-only preflight probe the engine's `cycle preflight` asks once per resolved host
   * group: reachability for door hosts (a host with no live door is a block), the explicit-model
   * gate (per node, from the shared preflight's own `unselected` list — a count of models against
   * a count of nodes cannot say *which* node is missing its route, so a group of two nodes with
   * one model configured is one block naming the unconfigured node, not a pass), and per-model
   * availability against that one host's own catalog. Uncertainty is worded as such: an
   * incomplete catalog or a host without `/models` never turns into a false "model unknown"
   * alarm. Effort legality rides the same route resolution as availability: an exactly matched
   * route is the engine's own `modelsCatalog` seam to judge, and a route reached through the
   * door's provider-prefix rule is judged here by the same resolved entry, never by a same-named
   * sibling — an effort the catalog declares nowhere stays unconfirmed, never a failure.
   */
  async function preflight(input = {}) {
    const host = String(input.host ?? '')
    const models = Array.isArray(input.models) ? input.models.map(nonEmptyString).filter((word) => word !== null) : []
    const unselected = Array.isArray(input.unselected) ? input.unselected.map(nonEmptyString).filter((word) => word !== null) : null
    const selections = Array.isArray(input.selections)
      ? input.selections.filter((item) => isRecordObject(item) && nonEmptyString(item.model) !== null)
      : []
    const checks = []
    if (host === 'codex') {
      const hasTargets = Array.isArray(input.nodeIds) ? input.nodeIds.length > 0 : Boolean(models.length || selections.length || unselected?.length)
      try {
        return await codexPreflight(models, selections, hasTargets)
      } catch {
        return [{ check: 'probe-error', severity: 'block', summary: 'Could not verify the shared Codex desktop and its model catalog.' }]
      }
    }
    const discovered = await discover()
    const targets = discovered.filter(entry => entry.capability.host === host)
    if (host === 'dsh' && targets.length > 1) {
      const choice = chooseDoor(targets.map(entry => entry.capability))
      return [{ check: choice.code, severity: 'block', summary: choice.detail }]
    }
    const target = targets[0]
    if (target === null || target === undefined) {
      checks.push({
        check: 'host-unreachable',
        severity: 'block',
        summary: `host "${host}" has no live door on this machine; nothing would be able to open there from this planning view`,
        remediation: `Start the "${host}" harness with its superworker door, or route these nodes to a host that is online (see \`hosts\`).`,
      })
      return checks
    }
    checks.push({
      check: 'host-reachable',
      severity: 'ok',
      summary: `door for "${host}" answered /health (pid ${target.capability.pid}, port ${target.capability.port})`,
    })
    if (target.capability.requireExplicitModel === true) {
      if (unselected !== null) {
        // One block per node that resolves no selection, each naming its node — never a count.
        for (const nodeId of unselected) {
          checks.push({
            check: 'model-unselected',
            severity: 'block',
            summary: `host "${host}" requires an explicit model, and node "${nodeId}" resolves none: no layer of the settings chain states a model for this host`,
            remediation: `Set one for this node or its line (config set model <route> --host ${host} --node ${nodeId}), or name the model in the dispatch call itself.`,
          })
        }
      } else if (models.length === 0 && input.nodeIds?.length !== 0) {
        // A caller without the per-node list (an engine older than the `unselected` field) keeps
        // the group-level gate; the named form above is the real answer.
        checks.push({
          check: 'model-required',
          severity: 'block',
          summary: `host "${host}" requires an explicit model (model_required) and no node in this group states one`,
          remediation: `Set a route before dispatch: \`config set model <provider/model> --host ${host} --node <id>\` (or --cycle).`,
        })
        return checks
      }
    }
    if (models.length === 0) {
      checks.push({
        check: 'model-unset',
        severity: 'ok',
        summary: `no model is configured for "${host}"; the host's own default would speak (this listing does not make the host executable)`,
      })
      return checks
    }
    const reading = await fetchModels(target)
    if (!reading.supported) {
      checks.push({
        check: 'model-catalog-unavailable',
        severity: 'ok',
        summary: `host "${host}" has no /models catalog (${reading.detail ?? 'no detail'}); availability of ${models.join(', ')} is unconfirmed here`,
      })
      return checks
    }
    const declaredDoorHost = target.declaredDoorHost ?? null
    const resolutions = models.map((model) => ({ model, resolved: resolveRouteOf(reading, model, declaredDoorHost) }))
    const missing = resolutions.filter((item) => item.resolved === null).map((item) => item.model)
    if (missing.length === 0) {
      const splitNotes = resolutions
        .filter((item) => item.resolved.how === 'provider-prefix')
        .map((item) => `route "${item.model}" names the catalog entry "${item.resolved.bare}" through the door's provider-prefix routing`)
      checks.push({
        check: 'model-catalog',
        severity: 'ok',
        summary: `host "${host}" lists every configured model (${models.join(', ')})${splitNotes.length === 0 ? '' : ` (${splitNotes.join('; ')})`}`,
      })
    } else {
      checks.push(missingModelCheck(host, missing, reading.complete))
    }
    // Effort judging for the routes only this probe can resolve (the provider-prefix ones): the
    // same one resolution availability used, so the pair is judged where the door stated it. An
    // exactly matched route is the engine seam's to judge; an entry that names no effort list
    // stays unconfirmed here, silent.
    for (const selection of selections) {
      if (selection.effort === undefined) continue
      const resolved = resolutions.find((item) => item.model === selection.model)?.resolved
      if (resolved === null || resolved === undefined || resolved.how !== 'provider-prefix') continue
      const efforts = Array.isArray(resolved.entry.efforts) ? resolved.entry.efforts : undefined
      if (efforts === undefined || efforts.includes(selection.effort)) continue
      checks.push({
        check: 'model-effort-unknown',
        severity: 'warn',
        summary:
          `host "${host}" serves "${selection.model}" without the configured effort ${JSON.stringify(selection.effort)} ` +
          `(its catalog lists for "${resolved.bare}": ${efforts.join(', ')})`,
        remediation:
          'Set the model without an effort to open at the model\'s own default, or pick one of ' +
          'the levels the catalog lists (`config set model ... --host ... --effort ...`).',
      })
    }
    return checks
  }

  return { discover, fetchModels, preflight }
}

/** The default Codex executable resolution, exported for the desktop delivery executor's
 * production seams (the same order and cache discipline the probe itself uses). */
export { defaultResolveCodexExe as resolveCodexExeDefault }
