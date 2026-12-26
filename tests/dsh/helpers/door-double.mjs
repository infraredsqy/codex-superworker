// The isolated DSH door double: an in-process stand-in for a real DSH host's inbound local door,
// speaking the same receiving contract (`GET /health`, `GET /models`, `POST /open`, bearer token,
// one envelope) so the dispatch adapter can be driven through every acceptance path — success,
// refusal, stale record, identity change, ambiguity, lost receipt — without any real host, real
// model or real desktop. Everything runs on 127.0.0.1 ephemeral ports inside the test process; no
// child process is ever spawned.
import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pidIsAlive } from '../../../mcp/dsh/door-record.mjs'

export const DSH_DOOR_KIND = 'superworker-dsh-door'
export const UNIFIED_DOOR_KIND = 'superworker-door'

/** A fresh door token, spelled the way the real door mints one (32 random bytes, base64url). */
export function mintToken() {
  return randomBytes(32).toString('base64url')
}

/** A pid this machine proves dead — a stale door record's pid, never guessed blindly. */
export function deadPid() {
  for (let candidate = 4_000_000; candidate < 4_000_100; candidate += 1) {
    if (!pidIsAlive(candidate)) return candidate
  }
  throw new Error('door double: no dead pid found in the probe range')
}

/**
 * One door record in either spelling: legacy (`superworker-dsh-door`, host is the loopback) or
 * unified (`superworker-door`, host `dsh`, address the loopback). `startedAt` defaults to now and
 * may be pinned stale by a test.
 */
export function doorRecord({ spelling = 'legacy', pid, port, token, profile = 'test', startedAt = new Date().toISOString() } = {}) {
  if (spelling === 'legacy') {
    return { kind: DSH_DOOR_KIND, protocolVersion: '1', pid, profile, port, host: '127.0.0.1', token, startedAt }
  }
  return { kind: UNIFIED_DOOR_KIND, protocolVersion: '1', host: 'dsh', pid, profile, address: '127.0.0.1', port, token, startedAt }
}

/** Write one door record under `dir` with the real file names (`<pid>.json` / `dsh-<pid>.json`) unless `name` pins one. */
export async function writeDoorFile(dir, record, name) {
  await mkdir(dir, { recursive: true })
  const file = name ?? (record.kind === DSH_DOOR_KIND ? `${record.pid}.json` : `dsh-${record.pid}.json`)
  await writeFile(join(dir, file), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  return join(dir, file)
}

/**
 * The door double itself. Behaviors for `/open` (set with `setBehavior`):
 * - `'open'` (default): mint `session-<uuid>`, answer the receipt;
 * - `'accept-hang'`: mint, then never answer (receipt lost — timeout);
 * - `'accept-reset'`: mint, then destroy the socket (receipt lost — connection reset);
 * - `'ok-no-receipt'`: mint, answer ok:true without a session id (receipt unreadable);
 * - `'refuse-envelope'`: answer the door's own refusal envelope (code from `refusalCode`);
 * - `'garbage'`: answer HTTP 200 with a non-JSON body;
 * - `'error-500'`: answer HTTP 500 door_error;
 * - `'wrong-pid-health'`: like `'open'`, but /health names a foreign pid (identity change).
 *
 * The receiving contract the double enforces mirrors the real door: bad shape → 400; explicit
 * model required → `model_required`; workspace without `.superworker/` → `no_record_directory`.
 * Every minted session is recorded (`opens`), so a test can prove exactly how many opens ran.
 */
export function createDshDoorDouble({
  token = mintToken(),
  pid = process.pid,
  profile = 'test',
  requireExplicitModel = true,
  capabilities = ['models'],
  // The default route word: a plain string, null (none), or the catalog entry itself (`{ id, efforts }`) —
  // the entry form lets `/models` serve the efforts the door binds to its default route.
  defaultModel = 'deepseek/deepseek-chat',
  models = [{ id: 'deepseek/deepseek-chat', efforts: ['low', 'medium', 'high'] }, { id: 'deepseek/deepseek-reasoner', efforts: ['high'] }],
  complete = true,
  healthPid,
  catalog401 = false,
} = {}) {
  const defaultRoute = typeof defaultModel === 'string' || defaultModel === null
    ? (defaultModel === null ? null : { id: defaultModel })
    : defaultModel
  const state = {
    token,
    pid,
    port: 0,
    behavior: 'open',
    refusalCode: 'open_failed',
    healthCount: 0,
    modelsCount: 0,
    /** Opens the door received (past the gates), minted or not. */
    openCount: 0,
    /** Sessions actually minted (`session-…`), one per accepted open — the acceptance record. */
    mintedCount: 0,
    opens: [],
    unauthorized: 0,
  }
  const server = createServer((request, response) => {
    const given = /^Bearer\s+(.+)$/i.exec(String(request.headers.authorization ?? '').trim())
    if (given === null || given[1] !== token) {
      state.unauthorized += 1
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: 'unauthorized' }))
      return
    }
    const path = (request.url ?? '').split('?')[0]
    if (path === '/health') {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: 'method_not_allowed' }))
        return
      }
      state.healthCount += 1
      const named = healthPid ?? state.pid
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        ok: true,
        protocolVersion: '1',
        kind: DSH_DOOR_KIND,
        host: 'dsh',
        modelFormat: '<provider>/<model>',
        ...(defaultRoute === null ? {} : { defaultModel: defaultRoute.id }),
        capabilities,
        requireExplicitModel,
        pid: named,
        profile,
        port: state.port,
        startedAt: new Date().toISOString(),
        uptimeMs: 1,
      }))
      return
    }
    if (path === '/models') {
      if (request.method !== 'GET') {
        response.writeHead(405, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: 'method_not_allowed' }))
        return
      }
      if (catalog401) {
        state.unauthorized += 1
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: 'unauthorized' }))
        return
      }
      state.modelsCount += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true, protocolVersion: '1', host: 'dsh', defaultModel: defaultRoute === null ? null : { id: defaultRoute.id, ...(defaultRoute.efforts === undefined ? {} : { efforts: defaultRoute.efforts }) }, models, complete }))
      return
    }
    if (path !== '/open' || request.method !== 'POST') {
      response.writeHead(path === '/open' ? 405 : 404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: path === '/open' ? 'method_not_allowed' : 'no_such_path' }))
      return
    }
    let text = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      text += chunk
    })
    request.on('end', () => {
      let body
      try {
        body = JSON.parse(text)
      } catch {
        body = null
      }
      const badShape = body === null || typeof body !== 'object'
        || typeof body.cwd !== 'string' || body.cwd.trim().length === 0
        || typeof body.prompt !== 'string' || body.prompt.trim().length === 0
        || (body.model !== undefined && typeof body.model !== 'string')
        || (body.effort !== undefined && typeof body.effort !== 'string')
      if (badShape) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: 'invalid_body' }))
        return
      }
      if (requireExplicitModel && (typeof body.model !== 'string' || body.model.trim().length === 0)) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: 'model_required', detail: 'this door requires an explicit model' }))
        return
      }
      stat(join(body.cwd, '.superworker')).then(
        async (record) => {
          if (!record.isDirectory()) {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: 'no_record_directory', detail: `no .superworker/ at ${body.cwd}` }))
            return
          }
          const sessionId = `session-${randomUUID()}`
          state.openCount += 1
          const behaviorsThatMint = ['open', 'accept-hang', 'accept-reset', 'ok-no-receipt', 'wrong-pid-health']
          if (behaviorsThatMint.includes(state.behavior)) {
            state.mintedCount += 1
            state.opens.push({ ...body, minted: sessionId })
          }
          if (state.behavior === 'accept-hang') return // minted, never answered
          if (state.behavior === 'accept-reset') {
            response.destroy()
            return
          }
          if (state.behavior === 'ok-no-receipt') {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: true, protocolVersion: '1' }))
            return
          }
          if (state.behavior === 'refuse-envelope') {
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: state.refusalCode, detail: 'the door refused this open' }))
            return
          }
          if (state.behavior === 'garbage') {
            response.writeHead(200, { 'content-type': 'text/plain' })
            response.end('this is not json at all')
            return
          }
          if (state.behavior === 'error-500') {
            response.writeHead(500, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: 'door_error' }))
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: true, protocolVersion: '1', sessionId, state: 'created', cwd: body.cwd }))
        },
        () => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ ok: false, protocolVersion: '1', code: 'no_record_directory', detail: `no .superworker/ at ${body.cwd}` }))
        },
      )
    })
  })
  return {
    state,
    token,
    pid,
    profile,
    listen: () => new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        state.port = typeof address === 'object' && address !== null ? address.port : 0
        resolveListen(state.port)
      })
    }),
    setBehavior(behavior, refusalCode) {
      state.behavior = behavior
      if (refusalCode !== undefined) state.refusalCode = refusalCode
    },
    close: () => new Promise((resolveClose) => {
      server.close(() => resolveClose())
      // A hanging open holds its socket; close() must not wait on it — the connections are destroyed.
      server.closeAllConnections()
    }),
  }
}
