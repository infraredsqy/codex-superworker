// One authorized dispatch uses the same loopback identity for catalog, registration and create.
// Only the shared engine may call dispatch, after taking the node's exclusive claim.
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, relative } from 'node:path'
import { assertDoorWriteAllowed, doorRequest, executionModeFields, isConnectPhase } from './dsh/loopback-door.mjs'
import { resolveRouteOf } from './hosts-probe.mjs'

const HOST = 'antigravity'
const beforeCreate = new Set([
  'unauthorized', 'inbound_door_disabled', 'method_not_allowed', 'invalid_json', 'invalid_body',
  'project_not_registered', 'project_records_unreadable', 'model_required',
])

function refuse(reason) {
  throw new Error('antigravity-dispatch-refused ' + reason)
}

function unknown(reason) {
  throw new Error('antigravity-dispatch-unknown ' + reason)
}

function sameProject(actual, expected) {
  return typeof actual === 'string' && isAbsolute(actual) && relative(actual, expected) === ''
}

async function post(door, path, payload) {
  const creating = path === '/sessions/create'
  const response = await doorRequest({
    address: door.address === '::1' ? '[::1]' : door.address,
    port: door.capability.port, token: door.token, method: 'POST', path,
    body: JSON.stringify(payload), timeoutMs: creating ? 25_000 : 5_000,
  }).catch((error) => {
    if (!creating || isConnectPhase(error)) refuse(path + ' unreachable')
    unknown('connection lost during create')
  })
  let body
  try { body = JSON.parse(response.text) } catch { /* untrusted response, never echo */ }
  if (body?.protocolVersion === '1') {
    if (response.status === 200 && body.ok === true) return body
    if (body.ok === false && beforeCreate.has(body.error) && response.status < 500) refuse(body.error)
  }
  // Even an explicit executor failure can mean the CLI lost its conversation ID.
  if (creating) unknown('unconfirmed create receipt (HTTP ' + response.status + ')')
  refuse('project registration not confirmed (HTTP ' + response.status + ')')
}

export function createAntigravityExecutor({ probe, workspaceRoot, auditFile }) {
  const trail = []
  let prepared
  return {
    adapter: { auditTrail: () => trail },
    async prepare(preview) {
      if (!preview.model) refuse('model-required: select a listed Antigravity model')
      if (preview.effort !== undefined) refuse('effort-unsupported: select the grade in the model ID')
      const live = (await probe.discover()).filter((entry) => entry.capability.host === HOST)
      if (live.length !== 1 || !live[0].antigravityV1) refuse('expected one verified local Antigravity v1 door')
      const catalog = await probe.fetchModels(live[0])
      if (catalog.host !== HOST || !catalog.supported) refuse('catalog unavailable')
      const selected = resolveRouteOf(catalog, preview.model, HOST)
      const id = selected?.entry.id
      if (!id || id.includes('/') || !catalog.models.some((entry) => entry.id === id)) {
        refuse('model-unconfirmed: use hosts --models antigravity')
      }
      prepared = { door: live[0], model: id }
    },
    async dispatch(request) {
      if (!prepared || request.host !== HOST || request.dryRun) refuse('no prepared live route')
      const { door, model } = prepared
      const audit = {
        dispatchId: randomUUID(), at: new Date().toISOString(), host: HOST,
        node: request.node, cycle: request.cycle, model, cwd: workspaceRoot,
        pid: door.capability.pid, port: door.capability.port,
        promptSha256: createHash('sha256').update(request.prompt).digest('hex'),
      }
      try {
        const mode = executionModeFields(request.executeOnly, HOST, door.capability.capabilities)
        assertDoorWriteAllowed(request.assertDispatchAllowed)
        const registered = await post(door, '/projects/register', { path: workspaceRoot })
        if (!sameProject(registered.project?.path, workspaceRoot)) refuse('project mismatch at registration')
        assertDoorWriteAllowed(request.assertDispatchAllowed)
        const { session } = await post(door, '/sessions/create', {
          project: workspaceRoot, prompt: request.prompt, model, ...mode,
        })
        if (!sameProject(session?.project, workspaceRoot) || typeof session.id !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,128}$/.test(session.id) || session.id === request.node || session.id === door.token) {
          unknown('missing or mismatched session receipt')
        }
        audit.outcome = 'opened'
        audit.sessionId = session.id
        return { host: HOST, sessionId: session.id, model }
      } catch (error) {
        audit.outcome = error.kind === 'refused' || error.message.startsWith('antigravity-dispatch-refused ') ? 'refused' : 'unknown'
        throw error
      } finally {
        trail.push(audit)
        try {
          mkdirSync(dirname(auditFile), { recursive: true })
          appendFileSync(auditFile, JSON.stringify(audit) + '\n', { mode: 0o600 })
        } catch {
          audit.auditWriteFailed = true
        }
      }
    },
  }
}
