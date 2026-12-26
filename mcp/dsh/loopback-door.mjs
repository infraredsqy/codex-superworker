/**
 * The one loopback road a door call rides: plain `node:http`, one request one socket
 * (`agent: false`), the bearer header the only credential carrier, and the fault classification
 * the dispatch outcome needs — a fault that happened **before the request reached the door**
 * (`phase: 'connect'`) proves nothing was dispatched, while a fault **after the bytes left**
 * (`phase: 'sent'`) leaves the outcome unknown. The road never reads a proxy variable (Node's
 * HTTP client ignores them), never retries, and never follows a redirect: a dispatch call is
 * single-shot by contract.
 */
import http from 'node:http'

/** Loopback calls are local answers, not downloads: these bounds are generous already. */
export const DEFAULT_HEALTH_TIMEOUT_MS = 2_000
export const DEFAULT_MODELS_TIMEOUT_MS = 8_000
export const DEFAULT_OPEN_TIMEOUT_MS = 10_000
/** One answer's ceiling in UTF-8 bytes; a body past it is destroyed, not truncated. */
export const RESPONSE_BYTE_CAP = 1_000_000

/**
 * A host opting into execute-only-v1 must run and settle this node without triggering
 * native advance. Existing hosts can ignore unknown POST fields, so require the selected
 * door's explicit capability before sending even a registration request.
 */
export function executionModeFields(executeOnly, host, capabilities) {
  if (!executeOnly) return {}
  const executionMode = 'execute-only-v1'
  if (!Array.isArray(capabilities) || !capabilities.includes(executionMode)) {
    throw Object.assign(new Error(
      `${host}-dispatch-refused manual-handoff: this door does not advertise ${executionMode}; hand off manually before allowing native relay`,
    ), { kind: 'refused', code: 'manual-handoff' })
  }
  return { executionMode }
}

/** Check synchronously at the last write boundary, outside transport error handling. */
export function assertDoorWriteAllowed(check) {
  try {
    check?.()
  } catch (error) {
    if (error?.kind === 'refused') throw error
    throw Object.assign(new Error('cycle-advance-refused dispatch-stopped: unable to verify dispatch permission'), {
      kind: 'refused', code: 'dispatch-stopped',
    })
  }
}

/**
 * One door request. Resolves `{ status, text }` when the answer is read whole; rejects a fault
 * object `{ code, phase, message }` where `phase` is `'connect'` (the request never reached the
 * door) or `'sent'` (it did — whether the door acted on it is not knowable from here).
 */
export function doorRequest({ address = '127.0.0.1', port, path, method = 'GET', token, body, timeoutMs, maxBytes = RESPONSE_BYTE_CAP }) {
  return new Promise((resolveCall, rejectCall) => {
    let settled = false
    let connected = false
    let received = 0
    let text = ''
    let status = 0
    const fault = (code, phase, message) => Object.assign(new Error(message), { code, phase })
    const phaseNow = () => (connected ? 'sent' : 'connect')
    const settle = (error) => {
      if (settled) return
      settled = true
      if (error === undefined) resolveCall({ status, text })
      else rejectCall(error)
    }
    let request
    try {
      request = http.request(
        `http://${address}:${port}${path}`,
        {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          agent: false,
        },
        (response) => {
          status = response.statusCode ?? 0
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            received += Buffer.byteLength(chunk, 'utf8')
            if (received > maxBytes) {
              // Settle the fault at once, then cut the socket: a small, fully buffered answer can
              // still fire the response's own 'end' (the request's 'error' loses that race), and a
              // truncated body must never resolve as a whole answer.
              settle(fault('door-response-too-large', 'sent', `the door answer past ${maxBytes} bytes was destroyed, not truncated`))
              request.destroy()
              return
            }
            text += chunk
          })
          response.on('end', () => settle())
          response.on('aborted', () => settle(fault('door-interrupted', 'sent', `the door closed the answer to ${path} before it was read whole`)))
          response.on('error', (error) => settle(fault('door-interrupted', 'sent', `the answer to ${path} failed mid-read: ${error?.message ?? String(error)}`)))
        },
      )
    } catch (error) {
      settle(fault('door-unreachable', 'connect', `the door request to ${path} could not be started: ${error?.message ?? String(error)}`))
      return
    }
    request.on('socket', (socket) => {
      socket.once('connect', () => {
        connected = true
      })
    })
    request.setTimeout(timeoutMs, () => {
      request.destroy(fault('door-timeout', phaseNow(), `the door did not answer ${path} within ${timeoutMs}ms`))
    })
    request.on('error', (error) => {
      if (error?.code === 'door-timeout' || error?.code === 'door-response-too-large' || error?.code === 'door-interrupted') {
        settle(error)
        return
      }
      settle(fault('door-unreachable', phaseNow(), `the door at ${address}:${port} did not take ${path}: ${error?.message ?? String(error)}`))
    })
    if (body === undefined) request.end()
    else request.end(body)
  })
}

/** Whether a fault proves the request never reached the door (`'connect'`) or leaves the outcome unknown (`'sent'`). */
export function isConnectPhase(error) {
  return error?.phase === 'connect'
}
