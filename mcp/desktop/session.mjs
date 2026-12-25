/**
 * One authenticated client of a local Codex app-server.
 *
 * Handshake: `initialize` with the experimental-API capability, a hard `codexHome` pin (a client
 * that answered from a different home is disconnected immediately — a wrong home can never pass),
 * then the `initialized` notification.
 *
 * Requests: one promise per JSON-RPC request, no automatic retry anywhere (a lost request or
 * response stays lost; callers reconcile read-only instead), explicit timeouts, and a strict
 * client-side method allowlist that refuses write, queue and goal-set methods before a single
 * byte leaves the process.
 *
 * Events: server-pushed notifications are subscribable; nothing here polls.
 */
import { isAbsolute, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

/** The red lines no grant may widen: no queuing work, no goal writes (the paused-goal display
 * trick stays out of this client), no goal clearing. */
export const HARD_REFUSED_METHODS = Object.freeze(new Set([
  'thread/queue/add',
  'thread/goal/set',
  'thread/goal/clear',
]))

/** The read/verify/dispatch surface this client speaks by default. Everything not listed (and not
 * explicitly granted) is refused before it is ever sent. */
export const DEFAULT_ALLOWED_METHODS = Object.freeze(new Set([
  'server/diagnostics',
  'project/list',
  'project/read',
  'model/list',
  'skills/list',
  'thread/start',
  'thread/read',
  'thread/list',
  'thread/resume',
  'thread/name/set',
  'thread/settings/update',
  'thread/turns/list',
  'thread/items/list',
  'thread/queue/list',
  'thread/goal/get',
  'turn/start',
  'turn/interrupt',
]))

export class MethodRefusedError extends Error {
  constructor(method, reason) {
    super(`refused client-side without sending anything: ${method} (${reason})`)
    this.name = 'MethodRefusedError'
    this.code = 'method-refused'
    this.method = method
  }
}

export class AppServerError extends Error {
  constructor(method, code, message) {
    super(`app-server ${method} failed (${code}): ${message}`)
    this.name = 'AppServerError'
    this.code = 'app-server-error'
    this.method = method
    this.appServerCode = code
  }
}

export class SessionClosedError extends Error {
  constructor(detail = 'session transport is closed') {
    super(detail)
    this.name = 'SessionClosedError'
    this.code = 'session-closed'
  }
}

/** Case-insensitive path equality where the platform is case-insensitive. */
export function sameFilePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function isInside(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string') return false
  const p = process.platform === 'win32' ? resolve(parent).toLowerCase() : resolve(parent)
  const c = process.platform === 'win32' ? resolve(child).toLowerCase() : resolve(child)
  return c === p || c.startsWith(`${p}${sep}`) || c.startsWith(`${p}/`)
}

/**
 * Connect and authenticate one client over an existing `transport` (the lab and the field build
 * transports with transport.mjs; tests inject fakes). The session refuses to come up against any
 * codexHome other than `expectedCodexHome`.
 *
 * `grants` may widen the allowlist with extra read/verify methods (e.g. `project/create` for lab
 * bootstrap); the hard-refused red lines can never be granted.
 */
export async function connectDesktopSession({
  transport,
  clientName,
  clientVersion = '0.1.0',
  expectedCodexHome,
  timeoutMs = 10000,
  grants = [],
}) {
  if (transport === null || typeof transport !== 'object') throw new Error('connectDesktopSession: transport is required')
  if (typeof clientName !== 'string' || clientName.trim() === '') throw new Error('connectDesktopSession: clientName is required')
  if (typeof expectedCodexHome !== 'string' || expectedCodexHome.trim() === '') throw new Error('connectDesktopSession: expectedCodexHome is required')
  const allowed = new Set(DEFAULT_ALLOWED_METHODS)
  for (const grant of grants) {
    if (typeof grant !== 'string' || grant.length === 0) throw new Error('connectDesktopSession: grants must be method-name strings')
    if (HARD_REFUSED_METHODS.has(grant)) {
      throw new Error(`connectDesktopSession: ${grant} is a hard-refused red line and cannot be granted`)
    }
    allowed.add(grant)
  }

  const pending = new Map()
  const eventHandlers = new Map()
  const recentEvents = []
  let closed = false
  let nextId = 0

  const removeTransportClose = transport.onClose(() => {
    markClosed(new SessionClosedError(`the ${transport.kind} transport closed`))
  })

  function markClosed(error) {
    if (closed) return
    closed = true
    removeTransportClose()
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  }

  transport.onLine((line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message === null || typeof message !== 'object') return
    if (Object.hasOwn(message, 'method')) {
      if (Object.hasOwn(message, 'id') && message.id !== undefined && message.id !== null) {
        // A server-initiated request: this client supports none, so answer per the JSON-RPC
        // baseline instead of letting the server wait.
        try {
          transport.writeLine(JSON.stringify({ id: message.id, error: { code: -32601, message: 'unsupported by the desktop session client' } }))
        } catch { /* transport already gone */ }
      }
      const handlers = eventHandlers.get(message.method)
      if (handlers !== undefined) {
        for (const handler of [...handlers]) {
          try { handler(message.params ?? null) } catch { /* a bad handler must not break the feed */ }
        }
      }
      recentEvents.push({ method: message.method, params: message.params ?? null })
      if (recentEvents.length > 100) recentEvents.shift()
      return
    }
    if (!Object.hasOwn(message, 'id')) return
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error !== undefined && message.error !== null) {
      entry.reject(new AppServerError(entry.method, message.error.code ?? 'invalid', String(message.error.message ?? '')))
    } else if (!Object.hasOwn(message, 'result')) {
      entry.reject(new AppServerError(entry.method, 'invalid-response', 'response carried neither result nor error'))
    } else {
      entry.resolve(message.result)
    }
  })

  /** Subscribe to one server-pushed notification; returns the unsubscribe function. A closure on
   * `eventHandlers`, so every method that needs it (waitEvent included) stays `this`-free and
   * destructuring off the session object is safe. */
  const on = (method, handler) => {
    if (typeof handler !== 'function') throw new Error('session.on: handler must be a function')
    let handlers = eventHandlers.get(method)
    if (handlers === undefined) {
      handlers = new Set()
      eventHandlers.set(method, handlers)
    }
    handlers.add(handler)
    return () => handlers.delete(handler)
  }

  const rawCall = (method, params, timeoutMsLocal) => new Promise((callResolve, callReject) => {
    if (closed) {
      callReject(new SessionClosedError())
      return
    }
    const id = ++nextId
    const timer = setTimeout(() => {
      pending.delete(id)
      callReject(new AppServerError(method, 'timeout', `no answer within ${timeoutMsLocal}ms`))
    }, timeoutMsLocal)
    pending.set(id, { method, resolve: callResolve, reject: callReject, timer })
    try {
      transport.writeLine(JSON.stringify({ id, method, params: params ?? {} }))
    } catch (error) {
      pending.delete(id)
      clearTimeout(timer)
      callReject(new SessionClosedError(error instanceof Error ? error.message : String(error)))
    }
  })

  const initializeResult = await rawCall('initialize', {
    clientInfo: { name: clientName, version: clientVersion },
    capabilities: { experimentalApi: true },
  }, timeoutMs)
  const answeredHome = typeof initializeResult?.codexHome === 'string' ? initializeResult.codexHome : ''
  if (answeredHome === '' || !isAbsolute(answeredHome) || !sameFilePath(answeredHome, expectedCodexHome)) {
    markClosed(new SessionClosedError())
    // A refused handshake must tear the transport down too: the caller never receives a session
    // object, so nobody else can close it — a proxy bridge child or live socket left behind here
    // would outlive the refused connection.
    try { transport.close() } catch { /* the transport was already gone */ }
    throw new AppServerError(
      'initialize',
      'codex-home-mismatch',
      `the app-server answered from codexHome ${JSON.stringify(answeredHome || '(none)')} but this client is pinned to ${JSON.stringify(resolve(expectedCodexHome))}; disconnected without any further call`,
    )
  }
  try {
    transport.writeLine(JSON.stringify({ method: 'initialized', params: {} }))
  } catch (error) {
    markClosed(new SessionClosedError())
    throw new SessionClosedError(error instanceof Error ? error.message : String(error))
  }

  return {
    kind: transport.kind,
    shared: transport.shared === true,
    codexHome: resolve(answeredHome),
    clientName,
    get closed() {
      return closed
    },
    /** Whether `method` may be sent through this session right now. */
    allows(method) {
      return allowed.has(method)
    },
    /** One request, one response. Never retried; lost receipts are reconciled read-only. */
    async call(method, params, { timeoutMs: callTimeout = 10000 } = {}) {
      if (closed) throw new SessionClosedError()
      if (typeof method !== 'string' || method.length === 0) throw new Error('session.call: method must be a non-empty string')
      if (!allowed.has(method)) {
        throw new MethodRefusedError(
          method,
          HARD_REFUSED_METHODS.has(method)
            ? 'it is one of the hard-refused red lines (no queueing, no goal writes) that no grant may widen'
            : 'it is not on the allowed method surface of this client (pass an explicit grant at connect time if it is genuinely needed)',
        )
      }
      return rawCall(method, params, callTimeout)
    },
    /**
     * Fire-and-forget one interrupt for a known thread/turn. Used only by the exit guard on the
     * process-exit path, where nothing can be awaited: one write, no receipt expectation, no
     * retry.
     */
    interruptBestEffort(threadId, turnId) {
      if (closed || typeof threadId !== 'string' || typeof turnId !== 'string') return false
      if (!allowed.has('turn/interrupt')) return false
      const id = ++nextId
      try {
        transport.writeLine(JSON.stringify({ id, method: 'turn/interrupt', params: { threadId, turnId } }))
        return true
      } catch {
        return false
      }
    },
    on,
    /** Wait for one event matching `predicate` (defaults to any), with a bounded timeout.
     * Closure-bound like the rest of the surface: destructuring off the session is safe. */
    waitEvent(method, { predicate, timeoutMs: waitTimeout = 15000 } = {}) {
      return new Promise((resolveEvent, rejectEvent) => {
        if (closed) {
          rejectEvent(new SessionClosedError())
          return
        }
        const off = on(method, (params) => {
          if (predicate !== undefined && !predicate(params)) return
          off()
          clearTimeout(timer)
          resolveEvent(params)
        })
        const timer = setTimeout(() => {
          off()
          rejectEvent(new AppServerError(`event:${method}`, 'timeout', `no matching ${method} event within ${waitTimeout}ms`))
        }, waitTimeout)
      })
    },
    recentEvents() {
      return [...recentEvents]
    },
    /** A fresh JSON-RPC id, for ledgers that want to correlate the submission marker. */
    nextRequestId() {
      return nextId + 1
    },
    correlationId() {
      return randomUUID()
    },
    close() {
      if (closed) {
        transport.close()
        return
      }
      markClosed(new SessionClosedError('session closed by the client'))
      transport.close()
    },
    transportRef: transport,
  }
}
