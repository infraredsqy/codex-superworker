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
 * The driving host itself (`codex`, the harness this MCP answers inside) has no door record; it is
 * listed as the driving-host row when the local Codex executable resolves, and its model catalog is
 * read from the *same local Codex environment* by asking the real `codex app-server` for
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

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
/** The vendored engine carries the one door-location reader (`SW_DOORS_DIR` and friends live there). */
const DEFAULT_VENDOR_ROOT = resolve(MODULE_DIR, '..', 'vendor', 'superworker-core')

const HEALTH_TIMEOUT_MS = 2000
const MODELS_TIMEOUT_MS = 8000
const CODEX_TIMEOUT_MS = 8000
const CODEX_CACHE_TTL_MS = 15000
const CODEX_VERSION_PROBE_MS = 3000
const CODEX_EMPTY_RETRY_MS = 300
const DETAIL_LIMIT = 200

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

function pidIsAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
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
    request.on('timeout', () => {
      request.destroy(new Error(`loopback ${path} timed out after ${timeoutMs}ms`))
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
  const body = (() => {
    try {
      const parsed = JSON.parse(health.text)
      return isRecordObject(parsed) ? parsed : null
    } catch {
      return null
    }
  })()
  if (body === null) return null
  if (body.ok !== true || body.pid !== candidate.pid) return null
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
function codexModelOf(entry) {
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
        const readOnce = async () => {
          const answer = await request('model/list', { includeHidden: true })
          if (answer.error !== undefined) {
            return { error: sanitizeDetail(answer.error.message ?? JSON.stringify(answer.error)) }
          }
          const data = Array.isArray(answer.result?.data) ? answer.result.data : null
          if (data === null) return { error: 'model/list answered without a data list' }
          return { data, nextCursor: answer.result?.nextCursor ?? null }
        }
        let reading = await readOnce()
        if (reading.error === undefined && reading.data.length === 0) {
          await new Promise((resolveWait) => setTimeout(resolveWait, CODEX_EMPTY_RETRY_MS))
          reading = await readOnce()
        }
        if (reading.error !== undefined) {
          degraded(`model/list refused the catalog query: ${reading.error}`)
          return
        }
        const models = reading.data.map(codexModelOf).filter((model) => model !== null)
        const markedDefault = reading.data.find((entry) => isRecordObject(entry) && entry.isDefault === true)
        const defaultModel = codexModelOf(markedDefault) ?? null
        finish({
          host: 'codex',
          supported: true,
          defaultModel,
          models,
          complete: true,
          modelFormat: null,
          requireExplicitModel: null,
          ...(stderr.trim() === '' ? {} : { detail: sanitizeDetail(stderr) }),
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
    if (exe === null) {
      codexCatalogCache = {
        host: 'codex',
        supported: false,
        defaultModel: null,
        models: [],
        complete: false,
        modelFormat: null,
        requireExplicitModel: null,
        detail: 'the local codex executable was not found on this machine',
      }
    } else {
      codexCatalogCache = readCodexCatalogImpl({ exe, env, timeoutMs: codexTimeoutMs, ...(readCodexCwd === undefined ? {} : { cwd: readCodexCwd }) })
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

    for (const file of await jsonFilesIn(globalDoorsDir(home, env))) {
      add(doorCandidateOf(await readJsonFile(file), null, null))
    }
    const explicitDshFile = nonEmptyString(env.SW_DSH_DOOR_FILE)
    if (explicitDshFile !== null) {
      add(doorCandidateOf(await readJsonFile(explicitDshFile), 'superworker-dsh-door', 'dsh'))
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
    // The driving host row goes last; a door host that already names `codex` (a future native
    // Codex door) wins and no synthetic row is added.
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

  /**
   * The read-only preflight probe the engine's `cycle preflight` asks once per resolved host
   * group: reachability for door hosts (a host with no live door is a block), the explicit-model
   * gate (`model_required` shape), and per-model availability against that one host's own
   * catalog. Uncertainty is worded as such: an incomplete catalog or a host without `/models`
   * never turns into a false "model unknown" alarm. Effort legality is the engine's own
   * `modelsCatalog` seam (wired from this same probe), not duplicated here.
   */
  async function preflight(input = {}) {
    const host = String(input.host ?? '')
    const models = Array.isArray(input.models) ? input.models.map(nonEmptyString).filter((word) => word !== null) : []
    const checks = []
    const discovered = await discover()
    const target = discovered.find((entry) => entry.capability.host === host)
    if (target === null || target === undefined) {
      checks.push({
        check: 'host-unreachable',
        severity: 'block',
        summary: `host "${host}" has no live door on this machine; nothing would be able to open there from this planning view`,
        remediation: `Start the "${host}" harness with its superworker door, or route these nodes to a host that is online (see \`hosts\`).`,
      })
      return checks
    }
    if (target.probeSource === 'codex-local') {
      const reading = await fetchModels(target)
      if (!reading.supported) {
        checks.push({
          check: 'driving-host-catalog-unavailable',
          severity: 'warn',
          summary: `driving host "${host}" is this session's own harness, but its local model catalog did not answer: ${reading.detail ?? 'no detail'}`,
          remediation: 'Treat the Codex model selection as unconfirmed until the catalog answers.',
        })
        return checks
      }
      checks.push({
        check: 'driving-host-catalog',
        severity: 'ok',
        summary: `driving host "${host}" answered its local model catalog (${reading.models.length} model(s), complete=${reading.complete}${reading.defaultModel === null ? '' : `, default ${reading.defaultModel.id}`})`,
      })
      // The driving host gets the same per-model availability judgement as a door host: a model its
      // complete catalog does not list is an explicit warning, never a silent ok.
      const listedIds = new Set(reading.models.map((model) => model.id))
      const missing = models.filter((model) => !listedIds.has(model))
      if (missing.length > 0) checks.push(missingModelCheck(host, missing, reading.complete))
      return checks
    }
    checks.push({
      check: 'host-reachable',
      severity: 'ok',
      summary: `door for "${host}" answered /health (pid ${target.capability.pid}, port ${target.capability.port})`,
    })
    if (target.capability.requireExplicitModel === true && models.length === 0) {
      checks.push({
        check: 'model-required',
        severity: 'block',
        summary: `host "${host}" requires an explicit model (model_required) and no node in this group states one`,
        remediation: `Set a route before dispatch: \`config set model <provider/model> --host ${host} --node <id>\` (or --cycle).`,
      })
      return checks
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
    const listedIds = new Set(reading.models.map((model) => model.id))
    const missing = models.filter((model) => !listedIds.has(model))
    if (missing.length === 0) {
      checks.push({
        check: 'model-catalog',
        severity: 'ok',
        summary: `host "${host}" lists every configured model (${models.join(', ')})`,
      })
    } else {
      checks.push(missingModelCheck(host, missing, reading.complete))
    }
    return checks
  }

  return { discover, fetchModels, preflight }
}
