/**
 * One loopback door per live shared desktop. The sender's Core owns the dispatching
 * marker and writes started on receipt. This endpoint can create a pending desktop
 * delivery only. No arbitrary prompt, visible confirmation or turn is accepted here.
 */
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { globalDoorsDir, open } from '../vendor/superworker-core/dist/index.mjs'
import { createDesktopExecutor, readDeliveryRecord } from '../mcp/desktop/executor.mjs'
import { sameFilePath } from '../mcp/desktop/session.mjs'
import { openVerifiedDesktopClient, readDesktopBinding } from './plugin-link.mjs'

const address = '127.0.0.1'
const host = 'codex'
const protocolVersion = '1'
const root = resolve(import.meta.dirname, '../vendor/superworker-core')
const bodyLimit = 16384
const fields = ['cwd', 'cycle', 'node', 'prompt', 'model', 'effort']
const text = value => typeof value === 'string' && value.trim() !== ''
const nodeId = value => /^[a-z0-9][a-z0-9_.-]*$/i.test(value) && !value.includes('..')
const cycleId = value => !/[\\/:*?"<>|\x00-\x1f]/.test(value) && !/[. ]$/.test(value)
const refuse = (code, detail) => ({ ok: false, code, detail })
const unknown = () => refuse('outcome_unknown', 'Check the desktop and the delivery record before proceeding. Do not resend.')
const unavailable = () => refuse('desktop_unavailable', 'This desktop connection is not available.')

// Create the file under a private ACL before writing the credential. Publish only
// the finished inode, without overwriting a different instance's discovery file.
async function publish(directory, record) {
  const file = join(directory, `codex-${record.pid}.json`)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = mkdtempSync(join(directory, '.codex-'))
  const staging = join(temporary, 'discovery')
  try {
    if (process.platform === 'win32') {
      const { applyPrivateAcl } = await import('./platforms/win32.mjs')
      applyPrivateAcl(temporary)
    }
    writeFileSync(staging, JSON.stringify(record) + '\n', { flag: 'wx', mode: 0o600 })
    linkSync(staging, file)
  } finally {
    try { unlinkSync(staging) } catch {}
    try { rmdirSync(temporary) } catch {}
  }
  return () => {
    try {
      const current = JSON.parse(readFileSync(file, 'utf8'))
      if (current.kind === record.kind && current.host === host && current.pid === record.pid && current.token === record.token) {
        unlinkSync(file)
      }
    } catch { /* already gone, unreadable, or a replacement that is not ours */ }
  }
}

async function catalogOf({ installation, launchId, connect, current }) {
  const client = await connect({ installation, clientName: 'superworker-codex-door' })
  if (!client.ok) return unavailable()
  try {
    if (client.identity.launchId !== launchId || !current()) return unavailable()
    const models = []
    let cursor
    for (let page = 0; page < 10; page++) {
      const answer = await client.session.call('model/list', { limit: 200, ...(cursor ? { cursor } : {}) })
      if (!current() || !client.check().ok || !Array.isArray(answer?.data)) return unavailable()
      for (const entry of answer.data) {
        if (!text(entry?.id) || entry.hidden === true || !Array.isArray(entry.supportedReasoningEfforts)) continue
        const efforts = entry.supportedReasoningEfforts.map(item => item?.reasoningEffort).filter(text)
        if (efforts.length === 0) continue
        models.push({
          id: entry.id, efforts, ...(text(entry.displayName) ? { label: entry.displayName } : {}),
          ...(efforts.includes(entry.defaultReasoningEffort) ? { defaultEffort: entry.defaultReasoningEffort } : {}),
        })
      }
      cursor = answer.nextCursor
      if (!text(cursor)) break
    }
    return { ok: true, models, complete: !text(cursor), requireExplicitModel: true }
  } finally {
    client.session.close()
  }
}

function validRequest(body) {
  if (!body || !fields.every(name => text(body[name])) || Object.keys(body).some(key => !fields.includes(key))) return false
  const { cwd, node, cycle, prompt } = body
  return isAbsolute(cwd) && !cwd.includes('\0') && nodeId(node) && cycleId(cycle)
    && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(cwd))
    && (prompt === `/sw-conduct ${node} [pipeline]\n` || prompt === `/sw-conduct ${node} [pipeline]`)
}

// The marker is local to the caller's Core. Validate both its live holder and
// the same file identity immediately before the desktop write, after RPCs.
function activeClaim(marker) {
  try {
    const stat = lstatSync(marker, { bigint: true })
    if (!stat.isFile() || stat.size > 128n) return null
    const match = /^([1-9]\d*) dispatching (\S+Z)\s*$/.exec(readFileSync(marker, 'utf8'))
    if (!match || !Number.isFinite(Date.parse(match[2]))) return null
    if (!Number.isSafeInteger(Number(match[1]))) return null
    process.kill(Number(match[1]), 0)
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${match[0]}`
  } catch { return null }
}

// Read Core's resolved selection including workspace, cycle and node overrides.
// Re-read after the desktop RPCs because that selection can change during a handshake.
async function selection(handle, { cycle, node, model, effort, prompt }) {
  const line = await handle.ledger.cycles.show(cycle)
  if (line.paused || !line.holding?.some(item => (item?.id ?? item) === node)) {
    return refuse('not_held', 'The named line must hold this node and be allowed to run.')
  }
  const preview = await handle.conductor.dispatchPreview({ cycle, node })
  if (!preview.ready || preview.material !== 'on_disk' || preview.cycle !== cycle || preview.node_id !== node ||
      preview.host !== host || preview.model !== model || preview.effort !== effort ||
      preview.prompt_text.trimEnd() !== prompt.trimEnd()) {
    return refuse('selection_mismatch', 'The held node and its current Core selection must match the request.')
  }
  return { ok: true, preview }
}

async function createPending(body, { installation, launchId, executorFor, current, opening, unresolved, homeDir }) {
  if (!validRequest(body)) return refuse('invalid_body', 'Expected a claimed pipeline node with an explicit model and effort.')
  const { cycle, node, model, effort } = body
  const workspaceRoot = realpathSync(body.cwd)
  const ledger = join(workspaceRoot, '.superworker')
  if (!lstatSync(ledger, { throwIfNoEntry: false })?.isDirectory()) {
    return refuse('no_record_directory', 'The workspace has no local record directory.')
  }
  const key = join(ledger, 'nodes', node)
  const marker = join(ledger, 'meta', 'launch', cycle, node, 'dispatching')
  const claim = activeClaim(marker)
  if (!claim) return refuse('not_dispatching', 'Core must be dispatching this held node.')
  if (opening.has(key)) return refuse('already_opening', 'A delivery is already in progress.')
  const prior = readDeliveryRecord(workspaceRoot, node)
  if (unresolved.has(key) || prior?.status === 'unknown' ||
      (prior?.status === 'created-pending-visible' && prior.broadcastObserved !== true)) return unknown()
  opening.add(key)
  try {
    // No drivingHost or call-time override. Only a saved node or cycle route can match.
    const handle = open(workspaceRoot, { packageRoot: root, pluginsDir: join(root, 'plugins'), homeDir })
    const initial = await selection(handle, body)
    if (!initial.ok) return initial
    const { preview } = initial
    const permitted = () => current() && activeClaim(marker) === claim
    if (!permitted()) return unavailable()
    const executor = executorFor({ installation, expectedLaunchId: launchId, workspaceRoot })
    try {
      const opened = await executor.dispatch({
        host, cycle, node, model, effort, prompt: preview.prompt_text, nodeTitle: preview.node_title, pipeline: true,
        async assertDispatchAllowed() {
          if (!permitted() || !(await selection(handle, body)).ok || !permitted()) {
            throw Object.assign(new Error('Dispatch permission changed.'), { kind: 'refused', code: 'dispatch_stopped' })
          }
        },
      })
      if (text(opened?.sessionId) && opened.delivery?.status === 'created-pending-visible') {
        // A pending chat without both broadcasts can never pass the send
        // gate. Keep the on-disk evidence, but do not let Core mark it started.
        if (opened.delivery.broadcastObserved !== true) return unknown()
        return { ok: true, sessionId: opened.sessionId, pendingVisible: true, broadcastObserved: true }
      }
    } catch (error) {
      // This uncertainty is tracked durably by the unsent delivery. A
      // verified release can retire it without restarting this launcher.
      if (error?.code === 'broadcast-unconfirmed') return unknown()
      if (error?.kind === 'refused') {
        return refuse(error.code, 'Desktop delivery was refused before creation. Check the workspace and the selected model.')
      }
    }
    unresolved.add(key)
    return unknown()
  } finally {
    opening.delete(key)
  }
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length
    if (size > bodyLimit) return undefined
    chunks.push(part)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Only the installed launcher starts this listener. Tests supply isolated
 * discovery and desktop seams. No address, token or endpoint comes from HTTP. */
export async function startCodexDoor({
  installation, launchId, epoch, homeDir, doorsDir = globalDoorsDir(homeDir),
  connect = openVerifiedDesktopClient, executorFor = createDesktopExecutor,
}) {
  if (!installation || !text(launchId) || typeof epoch !== 'function') {
    throw new TypeError('A Codex door requires its verified launcher and connection identity.')
  }
  // A checkout or an isolated lab must opt into its own discovery directory.
  // Only the installer-bound shared entry may publish into the user's default.
  if (sameFilePath(doorsDir, globalDoorsDir(undefined, {}))) {
    const bound = readDesktopBinding()
    if (!bound.ok || !['stateRoot', 'codexHome', 'exe'].every(key => sameFilePath(bound.binding[key], installation[key]))) {
      throw new Error('The default Codex door requires this installation’s launcher binding.')
    }
  }
  const token = randomBytes(32).toString('base64url')
  const expected = Buffer.from('Bearer ' + token)
  const opening = new Set()
  const unresolved = new Set()
  let closed = false
  let removeDiscovery
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (request, response) => {
    const reply = (payload, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' })
      response.end(JSON.stringify({ protocolVersion, host, ...payload }))
    }
    const given = Buffer.from(request.headers.authorization ?? '')
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return reply(refuse('unauthorized', 'Authorization required.'), 401)
    }
    const path = request.url
    if (!['/health', '/models', '/open'].includes(path)) return reply(refuse('not_found', 'Unknown endpoint.'), 404)
    if (request.method !== (path === '/open' ? 'POST' : 'GET')) return reply(refuse('method_not_allowed', 'Wrong method.'), 405)
    const connection = epoch()
    const current = () => !closed && !response.destroyed && connection && epoch() === connection
    if (!current()) return reply(unavailable())
    if (path === '/health') {
      return reply({ ok: true, pid: process.pid, capabilities: ['models'], requireExplicitModel: true })
    }
    if (path === '/models') {
      try { return reply(await catalogOf({ installation, launchId, connect, current })) }
      catch { return reply(unavailable()) }
    }
    try {
      const body = await readBody(request)
      if (body === undefined) return reply(refuse('too_large', 'Request is too large.'), 413)
      return reply(await createPending(body, { installation, launchId, executorFor, current, opening, unresolved, homeDir }))
    } catch {
      return reply(refuse('invalid_request', 'A readable Core workspace and a valid pipeline request are required.'))
    }
  })
  server.maxConnections = 32
  server.unref()
  function close() {
    if (closed) return
    closed = true
    process.off('exit', close)
    removeDiscovery?.()
    server.close()
    server.closeAllConnections()
  }
  try {
    await new Promise((ok, fail) => {
      server.once('error', fail)
      server.listen(0, address, ok)
    })
    server.once('error', close)
    removeDiscovery = await publish(doorsDir, {
      kind: 'superworker-door', protocolVersion, host, address,
      pid: process.pid, port: server.address().port, token, startedAt: new Date().toISOString(),
    })
    process.once('exit', close)
    return { close }
  } catch (error) {
    close()
    throw error
  }
}
