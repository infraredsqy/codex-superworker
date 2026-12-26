// Dispatch one Core claim to the local Antigravity v1 door.
import { isAbsolute, relative, resolve } from 'node:path'
import { doorRequest, isConnectPhase } from './dsh/loopback-door.mjs'
import { resolveRouteOf } from './hosts-probe.mjs'

const HOST = 'antigravity'

function refuse(reason) {
  throw new Error('antigravity-dispatch-refused ' + reason)
}

function unknown(reason) {
  throw new Error('antigravity-dispatch-unknown ' + reason)
}

function sameProject(actual, expected) {
  if (typeof actual !== 'string' || !isAbsolute(actual)) return false
  const left = process.platform === 'win32' ? resolve(actual).toLowerCase() : resolve(actual)
  const right = process.platform === 'win32' ? resolve(expected).toLowerCase() : resolve(expected)
  return relative(left, right) === ''
}

async function post(door, path, payload) {
  const creating = path === '/sessions/create'
  const response = await doorRequest({
    address: door.address === '::1' ? '[::1]' : door.address,
    port: door.capability.port,
    token: door.token,
    method: 'POST',
    path,
    body: JSON.stringify(payload),
    timeoutMs: creating ? 25_000 : 5_000,
  }).catch((error) => {
    if (!creating || isConnectPhase(error)) refuse(path + ' unreachable')
    unknown('connection lost during create')
  })
  let body
  try { body = JSON.parse(response.text) } catch { /* untrusted response, never echo */ }
  if (response.status === 200 && body?.ok === true) return body
  if (response.status < 500 && body?.ok === false && typeof body.error === 'string' && body.error !== 'outcome_unknown') {
    refuse(body.error)
  }
  if (creating) unknown('unconfirmed create receipt (HTTP ' + response.status + ')')
  refuse('project registration not confirmed (HTTP ' + response.status + ')')
}

export function createAntigravityExecutor({ probe, workspaceRoot }) {
  let door
  let model
  return {
    async prepare(preview = {}) {
      const live = (await probe.discover()).filter((entry) => entry.capability.host === HOST)
      if (live.length !== 1 || !live[0].antigravityV1) refuse('expected one verified local Antigravity v1 door')
      door = live[0]
      const requested = typeof preview.model === 'string' && preview.model.trim() !== '' ? preview.model.trim() : undefined
      if (requested === undefined) {
        if (door.capability.requireExplicitModel === true) {
          refuse('model-required: select a listed Antigravity model')
        }
        model = undefined
        return
      }
      const catalog = await probe.fetchModels(door)
      if (catalog.supported && catalog.complete) {
        const selected = resolveRouteOf(catalog, requested, HOST)
        if (!selected?.entry?.id) refuse('model-unconfirmed: use hosts --models antigravity')
        model = selected.entry.id
      } else {
        model = requested
      }
    },
    async dispatch(request) {
      if (!door || request.host !== HOST || request.dryRun) refuse('no prepared live route')
      const registered = await post(door, '/projects/register', { path: workspaceRoot })
      if (!sameProject(registered.project?.path, workspaceRoot)) refuse('project mismatch at registration')
      const { session } = await post(door, '/sessions/create', {
        project: workspaceRoot,
        prompt: request.prompt,
        ...(model === undefined ? {} : { model }),
      })
      if (typeof session?.id !== 'string' || session.id.trim() === '' || session.id === door.token) {
        unknown('missing or mismatched session receipt')
      }
      return { host: HOST, sessionId: session.id, ...(model === undefined ? {} : { model }) }
    },
  }
}
