/**
 * The DSH local dispatch adapter: the executor face this plugin hands the pipeline when a node's
 * route names the `dsh` host, speaking the receiving contract of the DSH host's inbound local door
 * (`GET /health`, `GET /models`, `POST /open`, bearer token, one envelope). The dispatch it makes
 * is governed by four lines that admit no exception:
 *
 * 1. **A confirmed door only.** The `/open` rides a door whose record named a live pid, whose
 *    `/health` answered with the same pid and the door's own envelope — a probe-confirmed local
 *    instance, never a guess from a file alone.
 * 2. **One attempt, no resend.** Every dispatch is one call. A refusal, a fault, a lost receipt —
 *    the adapter never sends the open again and never re-targets another host or model; a second
 *    dispatch is always a fresh, explicit caller decision.
 * 3. **Honest outcomes.** `opened` names the host and the one session minted; `not-dispatched`
 *    proves nothing left this process (a local gate, an offline door, a refusal the door
 *    answered); `unknown` means the request may have reached the door and the receipt did not
 *    come back — the audit trail keeps the checking clue (dispatch id, door pid/port, request
 *    fingerprint) so a person can verify against the DSH record without re-dispatching.
 * 4. **No credential ever leaves the audit.** The door token is redacted from every detail,
 *    refusal, receipt and audit line this module produces.
 *
 * The opening receipt is an acceptance receipt only: it says the host opened the chat — never
 * that the task settled. Settlement lives in the pipeline record, downstream of this module.
 *
 * Standalone by construction: Node builtins only, no other checkout, no child process.
 */
import { createHash, randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  DEFAULT_HEALTH_TIMEOUT_MS, DEFAULT_MODELS_TIMEOUT_MS, DEFAULT_OPEN_TIMEOUT_MS,
  assertDoorWriteAllowed, doorRequest, executionModeFields, isConnectPhase,
} from './loopback-door.mjs'
import { RECORD_DIR_NAME, chooseDoor, discoverDshDoors, pidIsAlive } from './door-record.mjs'

/** The host word this adapter dispatches at — and at no other. */
export const DISPATCH_HOST_WORD = 'dsh'

/** The machine seams: the real loopback request, the real file reads, the real liveness check. */
export function defaultDshDeps() {
  return {
    request: doorRequest,
    readText: (path) => readFile(path, 'utf8'),
    readdir: (dir) => readdir(dir),
    stat,
    pidIsAlive,
    now: () => new Date().toISOString(),
  }
}

function isRecordObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** One detail line: no stack, no multi-line dump, bounded — and every credential redacted. */
function sanitizeDetail(text, secrets) {
  let line = String(text ?? '').split('\n').map((part) => part.trim()).filter((part) => part.length > 0)[0] ?? ''
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) line = line.split(secret).join('***')
  }
  return line.replace(/\s+/g, ' ').slice(0, 400)
}

const refused = (code, detail) => ({ ok: false, outcome: 'not-dispatched', code, detail })
const unknown = (code, detail) => ({ ok: false, outcome: 'unknown', code, detail })

/** The session id an `/open` answer names: flat `sessionId`, or a `session.id` cell beside it. */
function sessionIdOf(parsed) {
  if (typeof parsed.sessionId === 'string' && parsed.sessionId.length > 0) return parsed.sessionId
  const session = parsed.session
  if (isRecordObject(session) && typeof session.id === 'string' && session.id.length > 0) return session.id
  return null
}

/** The one route resolution a door host serves: the whole word matches its own entry (or the default), nothing else. */
function routeEntryOf(reading, word) {
  const exact = reading.models.find((model) => model.id === word)
  if (exact !== undefined) return exact
  if (reading.defaultModel !== null && reading.defaultModel.id === word) {
    return { id: reading.defaultModel.id, ...(reading.defaultModel.efforts === undefined ? {} : { efforts: reading.defaultModel.efforts }) }
  }
  return null
}

/**
 * The DSH dispatch adapter. `deps` substitutes any machine seam; `options.env` pins the discovery
 * environment, `options.homeDir` pins the home the default door directories hang under,
 * `options.auditFile` names the JSONL file every dispatch attempt is appended to (absent: the
 * in-memory trail only), and the `timeoutMs` bounds each door call.
 */
export function createDshDispatch(deps = defaultDshDeps(), options = {}) {
  const env = options.env ?? process.env
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS
  const modelsTimeoutMs = options.modelsTimeoutMs ?? DEFAULT_MODELS_TIMEOUT_MS
  const openTimeoutMs = options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS
  const auditFile = typeof options.auditFile === 'string' && options.auditFile.trim().length > 0 ? options.auditFile : null
  /** The in-memory trail: every attempt this process made, oldest first. */
  const trail = []

  const stamp = () => ({
    dispatchId: `dsh-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
    at: deps.now(),
  })

  /** Append one audit record: on-disk when `auditFile` is set, in memory always. No credential field exists here. */
  async function audit(record) {
    trail.push(record)
    if (auditFile === null) return
    try {
      await mkdir(dirname(auditFile), { recursive: true })
      await appendFile(auditFile, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      /* A failed audit append is named in the returned record's own trail state, never swallowed silently. */
      record.auditWriteFailed = true
    }
  }

  const requestFingerprintOf = (prompt) => ({
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    promptSha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
  })

  /**
   * One `/open` attempt, judged once: transport phase, status, envelope shape, business outcome.
   * The three read-only words above are the only things that clear an open to leave; everything
   * the open call itself earns stands on the first answer.
   */
  function judgeOpenAnswer(answerOrError, door, secrets) {
    if (answerOrError instanceof Error) {
      if (isConnectPhase(answerOrError)) {
        return refused('door-offline', `the door did not take the open at http://${door.host}:${door.port}/open (${sanitizeDetail(answerOrError.message, secrets)}) — nothing was dispatched`)
      }
      return unknown(answerOrError.code === 'door-response-too-large' ? 'door-response-too-large' : answerOrError.code === 'door-timeout' ? 'door-timeout' : 'door-interrupted', `the open reached http://${door.host}:${door.port}/open but the receipt did not come back whole (${sanitizeDetail(answerOrError.message, secrets)}) — whether the host opened a chat is unknown`)
    }
    const { status, text } = answerOrError
    if (status === 401 || status === 403) {
      return refused('door-unauthorized', `the door refused the open with HTTP ${status} — the token read from the door record does not match the process holding the port (the record is stale); nothing was dispatched`)
    }
    if (status >= 500) {
      return unknown('door-error-answer', `/open answered HTTP ${status} at http://${door.host}:${door.port} — the door errored on a request it received; whether it opened a chat is unknown`)
    }
    if (status < 200 || status >= 300) {
      // The door's transport layer (400/404/405/413) refuses before its open verb runs: provably nothing opened.
      let code = ''
      try {
        const envelope = JSON.parse(text)
        if (isRecordObject(envelope) && typeof envelope.code === 'string' && envelope.code.length > 0) code = envelope.code
      } catch {
        /* an unreadable transport answer still proves the verb never ran */
      }
      return refused('door-refused', `/open answered HTTP ${status}${code.length > 0 ? ` (${code})` : ''} at http://${door.host}:${door.port} — the request was refused before any open could run`)
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return unknown('door-invalid-answer', `/open answered HTTP 200 with a body that is not JSON — the receipt is unreadable and whether the host opened a chat is unknown`)
    }
    if (!isRecordObject(parsed)) {
      return unknown('door-invalid-answer', `/open answered HTTP 200 with a body that is not a JSON object — the receipt is unreadable`)
    }
    if (parsed.ok !== true) {
      const code = typeof parsed.code === 'string' && parsed.code.length > 0 ? parsed.code : 'unknown'
      const detail = typeof parsed.detail === 'string' ? sanitizeDetail(parsed.detail, secrets) : ''
      return refused('door-refused', `/open refused: ${code}${detail.length > 0 ? ` — ${detail}` : ''} — the door answered, no chat was opened`)
    }
    const sessionId = sessionIdOf(parsed)
    if (sessionId === null) {
      return unknown('receipt-lost', `/open answered ok but named no session id — the receipt is lost; whether the host minted the chat is unknown`)
    }
    return {
      ok: true,
      outcome: 'opened',
      // An acceptance receipt only: the host opened the chat; nothing here claims it settled.
      receipt: { sessionId, state: typeof parsed.state === 'string' ? parsed.state : 'created', settled: false },
    }
  }

  /** The probe-confirmed door of this call: record shape, live pid, `/health` identity, the envelope's own facts. */
  async function confirmedDoor(secrets) {
    const found = await discoverDshDoors(deps, env, options.homeDir)
    if (!found.ok) return refused('dsh-config-invalid', 'the DSH door discovery settings are unusable')
    const chosen = chooseDoor(found.doors, found.config)
    if (!chosen.ok) return refused(chosen.code, chosen.detail)
    const door = chosen.door
    let answer
    try {
      answer = await deps.request({ address: door.host, port: door.port, path: '/health', method: 'GET', token: door.token, timeoutMs: healthTimeoutMs })
    } catch (error) {
      if (isConnectPhase(error)) return refused('door-offline', `the door record at ${door.path} names pid ${door.pid} on port ${door.port}, which no listener took (${sanitizeDetail(error.message, secrets)}) — the record is stale; nothing was dispatched`)
      return refused('door-offline', `the door at http://${door.host}:${door.port} did not answer /health (${sanitizeDetail(error.message, secrets)}) — nothing was dispatched`)
    }
    if (answer.status === 401 || answer.status === 403) {
      return refused('door-unauthorized', `the door refused /health with HTTP ${answer.status} — the token read from ${door.path} does not match the process holding the port (the record is stale)`)
    }
    if (answer.status !== 200) {
      return refused('door-invalid-response', `/health answered HTTP ${answer.status} at http://${door.host}:${door.port}`)
    }
    let health
    try {
      health = JSON.parse(answer.text)
    } catch {
      return refused('door-invalid-response', '/health answered a body that is not JSON')
    }
    if (!isRecordObject(health) || health.ok !== true) {
      return refused('door-invalid-response', '/health answered without the door envelope')
    }
    if (health.pid !== door.pid) {
      return refused('door-identity-changed', `/health named pid ${JSON.stringify(health.pid)} but the door record at ${door.path} records pid ${door.pid} — the instance behind the door changed; nothing was dispatched`)
    }
    return { ok: true, door, health }
  }

  /** The catalog reading behind a named model: the word is judged only when the catalog proves it. */
  async function catalogReading(door, secrets) {
    try {
      const answer = await deps.request({ address: door.host, port: door.port, path: '/models', method: 'GET', token: door.token, timeoutMs: modelsTimeoutMs })
      if (answer.status === 401 || answer.status === 403) {
        return { fatal: refused('door-unauthorized', `the door refused /models with HTTP ${answer.status} — the door record is stale; nothing was dispatched`) }
      }
      if (answer.status !== 200) return { reading: null }
      let parsed
      try {
        parsed = JSON.parse(answer.text)
      } catch {
        return { reading: null }
      }
      if (!isRecordObject(parsed) || parsed.ok !== true) return { reading: null }
      // One shape for every catalog entry: the default route carries its efforts exactly like the models do.
      const effortsOf = (entry) => (Array.isArray(entry.efforts) ? entry.efforts.filter((word) => typeof word === 'string' && word.length > 0) : undefined)
      const models = Array.isArray(parsed.models)
        ? parsed.models.map((entry) => {
            if (!isRecordObject(entry)) return null
            const id = typeof entry.id === 'string' && entry.id.trim().length > 0 ? entry.id : null
            if (id === null) return null
            return { id, efforts: effortsOf(entry) }
          }).filter((entry) => entry !== null)
        : []
      const defaultModel = isRecordObject(parsed.defaultModel) && typeof parsed.defaultModel.id === 'string'
        ? { id: parsed.defaultModel.id, efforts: effortsOf(parsed.defaultModel) }
        : null
      return { reading: { models, defaultModel, complete: parsed.complete === true } }
    } catch (error) {
      if (isConnectPhase(error)) {
        return { fatal: refused('door-offline', `the door stopped answering while the catalog was read (${sanitizeDetail(error.message, secrets)}) — nothing was dispatched`) }
      }
      return { reading: null }
    }
  }

  /** The read-only gates every open runs first — the same words `preflight` reports. */
  function selectionGate(health, reading, model, effort) {
    const word = typeof model === 'string' ? model.trim() : ''
    if (word.length === 0) {
      if (health.requireExplicitModel === true) {
        return refused('model-required', 'this host requires an explicit model on opens through the inbound door; name the model before dispatching (nothing was dispatched)')
      }
      return { ok: true, model: undefined, unconfirmed: ['model: the host default speaks (no model named)'] }
    }
    if (reading === null) {
      return { ok: true, model: word, unconfirmed: [`model ${word}: the host catalog did not answer, so the route is unconfirmed (the host resolves its own words)`] }
    }
    const entry = routeEntryOf(reading, word)
    if (entry === null) {
      if (reading.complete) {
        return refused('model-unknown', `the host's complete catalog lists no route "${word}" — the selection is refused (nothing was dispatched)`)
      }
      return { ok: true, model: word, unconfirmed: [`model ${word}: the catalog is marked incomplete, so the route is unconfirmed`] }
    }
    const effortWord = typeof effort === 'string' ? effort.trim() : ''
    if (effortWord.length > 0 && Array.isArray(entry.efforts) && !entry.efforts.includes(effortWord)) {
      return refused('effort-unknown', `the host serves "${word}" without the effort "${effortWord}" (its catalog lists: ${entry.efforts.join(', ')}) — the selection is refused (nothing was dispatched)`)
    }
    return { ok: true, model: word, unconfirmed: [] }
  }

  /** The workspace gate the receiving side applies by name, applied here before anything leaves. */
  async function workspaceGate(cwd, secrets) {
    let root
    try {
      root = await deps.stat(cwd)
    } catch {
      return refused('no-record-directory', `the workspace at ${cwd} does not exist (nothing was dispatched)`)
    }
    if (!root.isDirectory()) return refused('no-record-directory', `the workspace at ${cwd} is not a directory (nothing was dispatched)`)
    let record
    try {
      record = await deps.stat(join(cwd, RECORD_DIR_NAME))
    } catch {
      record = undefined
    }
    if (record === undefined || !record.isDirectory()) {
      return refused('no-record-directory', `the workspace at ${cwd} holds no ${RECORD_DIR_NAME}/ directory to dispatch into (nothing was dispatched)`)
    }
    return { ok: true }
  }

  /**
   * One dispatch attempt at the DSH door: the local gates, the probe-confirmed door, the explicit
   * model and its bound effort, one `/open` — answered with `opened` / `not-dispatched` /
   * `unknown`, and one audit line either way. Exactly one attempt: no resend, no re-target.
   *
   * @param input.cwd - the workspace root the node works in (must hold the record tree).
   * @param input.prompt - the full pipeline task, handed to the door as the first instruction.
   * @param input.model - the explicit model route; required when the door requires one.
   * @param input.effort - the thinking effort, bound to `model` (refused beside none).
   * @param input.cycle / input.node / input.role - optional labels the audit trail carries.
   */
  async function dispatch(input = {}) {
    const { dispatchId, at } = stamp()
    const secrets = []
    const finish = async (verdict, extra) => {
      const record = {
        dispatchId,
        at,
        host: DISPATCH_HOST_WORD,
        outcome: verdict.outcome,
        ...(verdict.code === undefined ? {} : { code: verdict.code }),
        ...(verdict.detail === undefined ? {} : { detail: verdict.detail }),
        ...(verdict.receipt === undefined ? {} : { sessionId: verdict.receipt.sessionId }),
        ...(extra?.door === undefined ? {} : { door: { pid: extra.door.pid, port: extra.door.port, profile: extra.door.profile } }),
        ...(extra?.request === undefined ? {} : { request: extra.request }),
      }
      await audit(record)
      return {
        dispatchId,
        at,
        ok: verdict.ok,
        outcome: verdict.outcome,
        ...(verdict.code === undefined ? {} : { code: verdict.code }),
        ...(verdict.detail === undefined ? {} : { detail: verdict.detail }),
        ...(verdict.unconfirmed === undefined ? {} : { unconfirmed: verdict.unconfirmed }),
        ...(verdict.receipt === undefined ? {} : { receipt: verdict.receipt }),
        ...(extra?.door === undefined ? {} : { door: { pid: extra.door.pid, port: extra.door.port, profile: extra.door.profile, record: extra.door.path } }),
      }
    }

    // Local gates: nothing has left this process, so every verdict here is provably not-dispatched.
    const cwd = typeof input.cwd === 'string' && input.cwd.trim().length > 0 ? input.cwd : undefined
    const prompt = typeof input.prompt === 'string' ? input.prompt : ''
    const model = typeof input.model === 'string' && input.model.trim().length > 0 ? input.model.trim() : undefined
    const effort = typeof input.effort === 'string' && input.effort.trim().length > 0 ? input.effort.trim() : undefined
    const labels = {
      ...(input.cycle === undefined ? {} : { cycle: input.cycle }),
      ...(input.node === undefined ? {} : { node: input.node }),
      ...(input.role === undefined ? {} : { role: input.role }),
    }
    if (cwd === undefined) return finish(refused('verb-refused', 'the dispatch names no workspace root (cwd); nothing was dispatched'), { request: { ...labels, ...(await requestFingerprintOf(prompt)) } })
    if (prompt.trim().length === 0) return finish(refused('verb-refused', 'the dispatch carries no pipeline task (prompt); nothing was dispatched'), { request: { cwd, ...labels } })
    if (effort !== undefined && model === undefined) return finish(refused('verb-refused', 'an effort names nothing without the model it is bound to; nothing was dispatched'), { request: { cwd, ...labels, ...(await requestFingerprintOf(prompt)) } })
    const workspace = await workspaceGate(cwd)
    if (!workspace.ok) return finish(workspace, { request: { cwd, ...labels, ...(await requestFingerprintOf(prompt)) } })

    // The probe-confirmed door: discovery, then this door's own /health identity check.
    const confirmed = await confirmedDoor(secrets)
    if (!confirmed.ok) return finish(confirmed, { request: { cwd, ...labels, ...(await requestFingerprintOf(prompt)) } })
    const { door, health } = confirmed
    secrets.push(door.token)
    const stopBeforeOpen = async (error) => {
      await finish(refused(error.code, sanitizeDetail(error.message, secrets)), {
        door, request: { cwd, ...labels, model, effort, ...requestFingerprintOf(prompt) },
      })
      throw error
    }
    let mode
    try {
      mode = executionModeFields(input.executeOnly, DISPATCH_HOST_WORD, health.capabilities)
    } catch (error) {
      return stopBeforeOpen(error)
    }

    // The explicit model and its bound effort, judged against the door's own catalog.
    const catalog = model === undefined ? { reading: null, fatal: undefined } : await catalogReading(door, secrets)
    if (catalog.fatal !== undefined) return finish(catalog.fatal, { door, request: { cwd, ...labels, model, ...(effort === undefined ? {} : { effort }), ...(await requestFingerprintOf(prompt)) } })
    const gate = selectionGate(health, catalog.reading, model, effort)
    if (!gate.ok) return finish(gate, { door, request: { cwd, ...labels, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }), ...(await requestFingerprintOf(prompt)) } })

    // The open: one call, the full task, the model beside its effort — then the verdict stands.
    const body = JSON.stringify({ cwd, prompt, ...mode, ...(gate.model === undefined ? {} : { model: gate.model }), ...(effort === undefined ? {} : { effort }) })
    let answer
    // A local stop while reading the catalog is a refusal, never a lost wire receipt.
    try {
      assertDoorWriteAllowed(input.assertDispatchAllowed)
    } catch (error) {
      return stopBeforeOpen(error)
    }
    try {
      answer = await deps.request({ address: door.host, port: door.port, path: '/open', method: 'POST', token: door.token, body, timeoutMs: openTimeoutMs })
    } catch (error) {
      return finish({ ...judgeOpenAnswer(error, door, secrets), unconfirmed: gate.unconfirmed }, { door, request: { cwd, ...labels, ...(gate.model === undefined ? {} : { model: gate.model }), ...(effort === undefined ? {} : { effort }), ...(await requestFingerprintOf(prompt)) } })
    }
    const verdict = judgeOpenAnswer(answer, door, secrets)
    return finish({ ...verdict, unconfirmed: gate.unconfirmed }, {
      door,
      request: { cwd, ...labels, ...(gate.model === undefined ? {} : { model: gate.model }), ...(effort === undefined ? {} : { effort }), ...(await requestFingerprintOf(prompt)) },
    })
  }

  /** The read-only probe: the confirmed door and its own self-description, without any dispatch. */
  async function probe() {
    const secrets = []
    const confirmed = await confirmedDoor(secrets)
    if (!confirmed.ok) return confirmed
    const { door, health } = confirmed
    return {
      ok: true,
      door: { pid: door.pid, port: door.port, profile: door.profile, record: door.path },
      health: {
        host: typeof health.host === 'string' ? health.host : DISPATCH_HOST_WORD,
        modelFormat: typeof health.modelFormat === 'string' ? health.modelFormat : null,
        defaultModel: typeof health.defaultModel === 'string' ? health.defaultModel : null,
        capabilities: Array.isArray(health.capabilities) ? health.capabilities : [],
        requireExplicitModel: health.requireExplicitModel === true,
        startedAt: typeof health.startedAt === 'string' ? health.startedAt : null,
      },
    }
  }

  /**
   * The dispatch rehearsal: the same local gates, the same confirmed door, the same selection
   * judgement — the reading of what a real dispatch would hand over, with nothing opened. The
   * `checks` list names every block (`ok: false` blocks a real dispatch the same way); `unconfirmed`
   * carries the words a reading could not prove, so "unknown" never dresses up as a pass.
   */
  async function preflight(input = {}) {
    const checks = []
    const cwd = typeof input.cwd === 'string' && input.cwd.trim().length > 0 ? input.cwd : undefined
    const model = typeof input.model === 'string' && input.model.trim().length > 0 ? input.model.trim() : undefined
    const effort = typeof input.effort === 'string' && input.effort.trim().length > 0 ? input.effort.trim() : undefined
    if (cwd === undefined) checks.push(refused('verb-refused', 'the dispatch names no workspace root (cwd)'))
    else {
      const workspace = await workspaceGate(cwd)
      if (!workspace.ok) checks.push(workspace)
    }
    if (effort !== undefined && model === undefined) checks.push(refused('verb-refused', 'an effort names nothing without the model it is bound to'))
    if (checks.length > 0) return { ok: false, wouldOpen: false, checks, unconfirmed: [] }
    const secrets = []
    const confirmed = await confirmedDoor(secrets)
    if (!confirmed.ok) return { ok: false, wouldOpen: false, checks: [confirmed], unconfirmed: [] }
    const { door, health } = confirmed
    secrets.push(door.token)
    checks.push({ ok: true, code: 'door-confirmed', detail: `door record at ${door.path} answered /health (pid ${door.pid}, port ${door.port})` })
    const catalog = model === undefined ? { reading: null, fatal: undefined } : await catalogReading(door, secrets)
    if (catalog.fatal !== undefined) return { ok: false, wouldOpen: false, checks: [...checks, catalog.fatal], unconfirmed: [] }
    const gate = selectionGate(health, catalog.reading, model, effort)
    checks.push(gate.ok ? { ok: true, code: 'selection', detail: gate.model === undefined ? 'no model named; the host default speaks' : `model ${gate.model}${effort === undefined ? '' : ` with effort ${effort}`} judged against the door${gate.unconfirmed.length > 0 ? ' (unconfirmed, see unconfirmed)' : ''}` } : gate)
    const blocks = checks.filter((check) => check.ok === false)
    return {
      ok: blocks.length === 0,
      wouldOpen: blocks.length === 0,
      door: { pid: door.pid, port: door.port, profile: door.profile, record: door.path },
      checks,
      unconfirmed: gate.ok ? gate.unconfirmed : [],
    }
  }

  return {
    probe,
    preflight,
    dispatch,
    /** The audit trail this process holds: one line per dispatch attempt, oldest first. */
    auditTrail: () => trail.map((record) => ({ ...record })),
  }
}

/**
 * The executor face the pipeline consumes: `dispatch(request)` answers the `OpenedSession` the
 * engine's executor contract names (`{ sessionId, host }`), with the workspace root this executor
 * serves pinned at construction. A request whose host word names another host is refused here —
 * an executor never re-targets. Outcomes:
 * - `opened` → the session receipt;
 * - `not-dispatched` → throws `dsh-dispatch-refused` (provably nothing opened; a retry is safe);
 * - `unknown` → throws `dsh-dispatch-unknown` naming the dispatch id and the audit file — the
 *   caller must verify against the DSH record before any second dispatch (the engine treats a
 *   thrown dispatch as "no session", so this wording is the one place the doubt survives);
 * - `dryRun` → the drill receipt: `{ drill: true, host }`, nothing opened.
 */
export function createDshExecutor(deps = defaultDshDeps(), options = {}) {
  const adapter = createDshDispatch(deps, options)
  const workspaceRoot = options.workspaceRoot
  return {
    /** The underlying adapter face (`probe` / `preflight` / `auditTrail`), for the caller's own reads. */
    adapter,
    async dispatch(request = {}) {
      const host = typeof request.host === 'string' ? request.host.trim() : undefined
      if (host !== undefined && host !== DISPATCH_HOST_WORD) {
        throw new Error(`dsh-dispatch-refused host-mismatch: this executor dispatches at "${DISPATCH_HOST_WORD}" only, and the request names "${host}" — re-targeting is refused`)
      }
      if (request.dryRun === true) return { drill: true, host: DISPATCH_HOST_WORD }
      if (typeof workspaceRoot !== 'string' || workspaceRoot.trim().length === 0) {
        throw new Error('dsh-dispatch-refused workspace-root-missing: createDshExecutor needs options.workspaceRoot (the record-tree root this executor serves)')
      }
      const verdict = await adapter.dispatch({
        cwd: workspaceRoot,
        executeOnly: request.executeOnly,
        assertDispatchAllowed: request.assertDispatchAllowed,
        prompt: typeof request.prompt === 'string' ? request.prompt : '',
        ...(typeof request.model === 'string' ? { model: request.model } : {}),
        ...(typeof request.effort === 'string' ? { effort: request.effort } : {}),
        ...(request.cycle === undefined ? {} : { cycle: request.cycle }),
        ...(request.node === undefined ? {} : { node: request.node }),
        ...(request.role === undefined ? {} : { role: request.role }),
      })
      if (verdict.outcome === 'opened') {
        return { sessionId: verdict.receipt.sessionId, host: DISPATCH_HOST_WORD }
      }
      const auditAt = options.auditFile === undefined ? 'this process\u2019s in-memory trail' : options.auditFile
      if (verdict.outcome === 'unknown') {
        throw new Error(
          `dsh-dispatch-unknown ${verdict.code}: dispatch ${verdict.dispatchId} reached the DSH door but the receipt did not come back — ` +
            `whether the host opened a chat is UNKNOWN; do not re-dispatch. Check the DSH record for ${verdict.dispatchId} first; the audit line at ${auditAt} carries the door pid/port and request fingerprint.`,
        )
      }
      throw new Error(`dsh-dispatch-refused ${verdict.code}: ${verdict.detail ?? 'nothing was dispatched'}`)
    },
  }
}
