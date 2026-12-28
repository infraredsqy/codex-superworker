/**
 * One loopback door per live shared desktop: `GET /health`, `GET /models`, `POST /open`.
 * Mirrors the DSH and Antigravity inbound door contract — loopback-only, bearer-token auth,
 * workspace `.superworker/` check, configurable `requireExplicitModel` (default `true`).
 */
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { globalDoorsDir, open } from '../vendor/superworker-core/dist/index.mjs'
import { createDesktopExecutor, gitMainRootOf } from '../mcp/desktop/executor.mjs'
import { sameFilePath } from '../mcp/desktop/session.mjs'
import { openVerifiedDesktopClient, readDesktopBinding } from './plugin-link.mjs'

const address = '127.0.0.1'
const host = 'codex'
const protocolVersion = '1'
const root = resolve(import.meta.dirname, '../vendor/superworker-core')
const bodyLimit = 1_000_000
const text = value => typeof value === 'string' && value.trim() !== ''
const safeId = value => text(value) && !/[\\/:*?"<>|\x00-\x1f]/.test(value) && !/[. ]$/.test(value) && !value.includes('..')
const refuse = (code, detail) => ({ ok: false, code, detail })
const unavailable = () => refuse('desktop_unavailable', 'This desktop connection is not available.')

function defaultRequireExplicitModel(env = process.env) {
  const raw = typeof env.SW_CODEX_REQUIRE_EXPLICIT_MODEL === 'string' ? env.SW_CODEX_REQUIRE_EXPLICIT_MODEL.trim().toLowerCase() : ''
  return raw !== '0' && raw !== 'false'
}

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

async function catalogOf({ installation, launchId, connect, current, requireExplicitModel }) {
  const client = await connect({ installation, clientName: 'superworker-codex-door' })
  if (!client.ok) return unavailable()
  try {
    if (client.identity.launchId !== launchId || !current()) return unavailable()
    const models = []
    let cursor
    for (let page = 0; page < 32; page += 1) {
      const answer = await client.session.call('model/list', { limit: 200, includeHidden: true, ...(cursor ? { cursor } : {}) })
      if (!current() || !client.check().ok || !Array.isArray(answer?.data)) return unavailable()
      for (const entry of answer.data) {
        if (!text(entry?.id)) continue
        const efforts = Array.isArray(entry.supportedReasoningEfforts)
          ? entry.supportedReasoningEfforts.map(item => item?.reasoningEffort).filter(text)
          : []
        models.push({
          id: entry.id,
          ...(efforts.length > 0 ? { efforts } : {}),
          ...(text(entry.displayName) ? { label: entry.displayName } : {}),
          ...(efforts.includes(entry.defaultReasoningEffort) ? { defaultEffort: entry.defaultReasoningEffort } : {}),
        })
      }
      cursor = answer.nextCursor
      if (!text(cursor)) break
    }
    return { ok: true, models, complete: !text(cursor), requireExplicitModel }
  } finally {
    client.session.close()
  }
}

async function handleOpen(body, { installation, launchId, executorFor, current, opening, homeDir, requireExplicitModel }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return refuse('invalid_body', 'Expected a JSON object.')
  }
  if (!text(body.cwd) || !isAbsolute(body.cwd) || body.cwd.includes('\0')) {
    return refuse('invalid_body', 'An absolute workspace cwd is required.')
  }
  if (!text(body.prompt)) {
    return refuse('invalid_body', 'A non-empty prompt is required.')
  }
  const model = text(body.model) ? body.model.trim() : undefined
  const effort = text(body.effort) ? body.effort.trim() : undefined
  if (effort !== undefined && model === undefined) {
    return refuse('invalid_body', 'An effort requires an explicit model.')
  }
  if (requireExplicitModel && model === undefined) {
    return refuse('model_required', 'This host requires an explicit model on opens through the inbound door.')
  }
  if (body.cycle !== undefined && !safeId(body.cycle)) return refuse('invalid_body', 'Invalid cycle id.')
  if (body.node !== undefined && !safeId(body.node)) return refuse('invalid_body', 'Invalid node id.')

  const threadCwd = realpathSync(body.cwd)
  const main = gitMainRootOf(threadCwd)
  const workspaceRoot = main.ok && main.association === 'worktree'
    && lstatSync(join(main.repoRoot, '.superworker'), { throwIfNoEntry: false })?.isDirectory()
    ? main.repoRoot
    : threadCwd
  const ledger = join(workspaceRoot, '.superworker')
  if (!lstatSync(ledger, { throwIfNoEntry: false })?.isDirectory()) {
    return refuse('no_record_directory', 'The workspace has no local record directory.')
  }
  const cycle = text(body.cycle) ? body.cycle.trim() : 'inbound'
  const node = text(body.node) ? body.node.trim() : undefined
  const key = node ? join(ledger, 'nodes', node) : null
  if (key && opening.has(key)) return refuse('already_opening', 'A delivery is already in progress for this node.')
  if (key) opening.add(key)
  try {
    if (!current()) return unavailable()
    const core = node === undefined ? null : open(workspaceRoot, { packageRoot: root, pluginsDir: join(root, 'plugins'), homeDir })
    if (core && (await core.ledger.dag.get(node))?.inserted_by === 'review') {
      return refuse('review_host', 'Acceptance review opens from its source on the driving Codex desktop.')
    }
    if (!current()) return unavailable()
    const executor = executorFor({ installation, expectedLaunchId: launchId, workspaceRoot, threadCwd })
    const opened = await executor.dispatch({
      host,
      cycle,
      node: node ?? 'inbound',
      prompt: body.prompt,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    })
    if (!text(opened?.sessionId)) {
      return refuse('open_failed', 'Codex returned no session id.')
    }
    if (node !== undefined) {
      await core.sessions.note(node, 'run', opened.sessionId, host).catch(() => undefined)
    }
    return { ok: true, sessionId: opened.sessionId, ...(text(opened.turnId) ? { turnId: opened.turnId } : {}) }
  } catch (error) {
    const code = error?.kind === 'refused' && text(error.code) ? error.code : 'open_failed'
    return refuse(code, error instanceof Error ? error.message : String(error))
  } finally {
    if (key) opening.delete(key)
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

/** Start the loopback Codex inbound door for a live shared desktop. */
export async function startCodexDoor({
  installation,
  launchId,
  epoch,
  homeDir,
  doorsDir = globalDoorsDir(homeDir),
  connect = openVerifiedDesktopClient,
  executorFor = createDesktopExecutor,
  requireExplicitModel = defaultRequireExplicitModel(),
}) {
  if (!installation || !text(launchId) || typeof epoch !== 'function') {
    throw new TypeError('A Codex door requires its verified launcher and connection identity.')
  }
  if (sameFilePath(doorsDir, globalDoorsDir(undefined, {}))) {
    const bound = readDesktopBinding()
    if (!bound.ok || !['stateRoot', 'codexHome', 'exe'].every(key => sameFilePath(bound.binding[key], installation[key]))) {
      throw new Error('The default Codex door requires this installation’s launcher binding.')
    }
  }
  const token = randomBytes(32).toString('base64url')
  const expected = Buffer.from('Bearer ' + token)
  const opening = new Set()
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
      return reply({ ok: true, pid: process.pid, capabilities: ['models', 'auto-start'], requireExplicitModel })
    }
    if (path === '/models') {
      try { return reply(await catalogOf({ installation, launchId, connect, current, requireExplicitModel })) }
      catch { return reply(unavailable()) }
    }
    try {
      const body = await readBody(request)
      if (body === undefined) return reply(refuse('too_large', 'Request is too large.'), 413)
      return reply(await handleOpen(body, { installation, launchId, executorFor, current, opening, homeDir, requireExplicitModel }))
    } catch {
      return reply(refuse('invalid_request', 'A readable Core workspace and a valid request are required.'))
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
