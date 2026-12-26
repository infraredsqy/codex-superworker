/**
 * In-process fake Codex app-server for the fast tier of the desktop tests: it answers the
 * desktop protocol surface from fixture data, keeps mutable thread state (names, settings pins,
 * turns, interruptions), can emit server-pushed events, stop answering, or drop the connection.
 * No child process, no network, no timers — tests drive completions explicitly, so every gate
 * and guard decision is deterministic.
 *
 * One fake server can hand out several transports (stdio-shaped for standalone refusals,
 * proxy-shaped for the shared-connection gate), so guard reconnect paths exercise the same
 * server state a second client would see.
 */
import { randomUUID } from 'node:crypto'
import { account } from './permission-state.mjs'

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

export function fakeProject({ id, name, roots }) {
  return { id, name, roots: roots.map((path) => ({ path })), defaultCwd: roots[0] }
}

export function fakeModel({ id, efforts = ['low', 'medium', 'high'], hidden = false, isDefault = false }) {
  return {
    id,
    model: id,
    displayName: id,
    hidden,
    isDefault,
    supportedReasoningEfforts: efforts.map((effort) => ({ reasoningEffort: effort, description: `${effort} reasoning` })),
  }
}

export function fakeSkill({ name, path, enabled = true, pluginId = null }) {
  return { name, path, enabled, pluginId, description: `fixture skill ${name}` }
}

export function createFakeAppServer({ codexHome, projects = [], models = [], skillsByCwd = {} } = {}) {
  const server = {
    received: [],
    requestCounts: new Map(),
    threads: new Map(),
    events: [],
    /** Methods the fake answers with an error (for app-server-error paths). */
    errorMethods: new Map(),
    /** Methods the fake never answers (client timeout paths). */
    ignoreMethods: new Set(),
    /** After this many requests the connection drops instead of answering (receipt-loss paths). */
    dropConnectionAfter: null,
    /** Requests of these methods are answered with a connection drop (submission-loss paths). */
    dropMethods: new Set(),
  }
  const transports = new Set()
  let requestCount = 0

  function broadcast(message) {
    server.events.push(message)
    for (const transport of transports) transport._emitFromServer(message)
  }

  function threadRecord({ id, projectId, cwd, model, effort, name, modelProvider }) {
    return {
      id,
      projectId,
      cwd,
      model,
      reasoningEffort: effort,
      modelProvider,
      name,
      status: { type: 'idle' },
      turns: [],
      queue: [],
      goal: null,
      originator: 'external-lab',
    }
  }

  function publicThread(record) {
    return clone({ ...record, turns: undefined })
  }

  function startTurn(record, input, { status = 'completed', text = 'OK' } = {}) {
    const turn = { id: `turn-${record.turns.length + 1}`, status: 'inProgress', input: clone(input) }
    record.turns.push(turn)
    record.status = { type: 'active' }
    broadcast({ method: 'turn/started', params: { threadId: record.id, turn } })
    return turn
  }

  function finishTurn(record, turn, status, text) {
    turn.status = status
    if (typeof text === 'string') turn.agentMessage = text
    record.status = { type: 'idle' }
    broadcast({ method: 'turn/completed', params: { threadId: record.id, turn: clone(turn) } })
  }

  function answer(msg) {
    const { method, params = {} } = msg
    switch (method) {
      case 'server/diagnostics':
        return { process: { id: 4242 }, codexHome }
      case 'account/read':
        return account
      case 'config/read':
        return { config: {}, origins: {} }
      case 'configRequirements/read':
        return { requirements: null }
      case 'windowsSandbox/readiness':
        return { status: 'ready' }
      case 'permissionProfile/list':
        return { data: [':workspace', ':danger-full-access', ':read-only'].map(id => ({ id, allowed: true })) }
      case 'project/list':
        return { data: clone(projects) }
      case 'project/read': {
        const project = projects.find((item) => item.id === params.projectId)
        return project === undefined ? { error: { code: -32600, message: 'project not found' } } : { project: clone(project) }
      }
      case 'model/list':
        return { data: clone(models), nextCursor: null }
      case 'skills/list': {
        const cwds = Array.isArray(params.cwds) ? params.cwds : []
        return { data: cwds.map((cwd) => ({ cwd, errors: [], skills: clone(skillsByCwd[cwd] ?? skillsByCwd['*'] ?? []) })) }
      }
      case 'thread/start': {
        const id = `thread-${server.threads.size + 1}`
        const record = threadRecord({
          id,
          projectId: params.projectId ?? null,
          cwd: params.cwd,
          model: params.model,
          effort: params.config?.model_reasoning_effort ?? null,
          name: null,
          modelProvider: params.modelProvider,
        })
        server.threads.set(id, record)
        broadcast({ method: 'thread/started', params: { thread: publicThread(record) } })
        return { thread: publicThread(record), model: params.model, modelProvider: params.modelProvider,
          approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
          activePermissionProfile: { id: params.permissions },
          sandbox: { type: params.permissions === ':workspace' ? 'workspaceWrite' : 'readOnly', networkAccess: false, writableRoots: [] },
        }
      }
      case 'thread/read': {
        const record = server.threads.get(params.threadId)
        if (record === undefined) return { error: { code: -32600, message: 'thread not found' } }
        const thread = publicThread(record)
        if (params.includeTurns === true) thread.turns = clone(record.turns)
        return { thread }
      }
      case 'thread/turns/list':
        return { data: clone(server.threads.get(params.threadId)?.turns ?? []) }
      case 'thread/queue/list':
        return { data: clone(server.threads.get(params.threadId)?.queue ?? []) }
      case 'thread/goal/get':
        return { goal: clone(server.threads.get(params.threadId)?.goal ?? null) }
      case 'thread/name/set': {
        const record = server.threads.get(params.threadId)
        if (record === undefined) return { error: { code: -32600, message: 'thread not found' } }
        record.name = params.name
        broadcast({ method: 'thread/name/updated', params: { threadId: record.id, name: params.name } })
        return {}
      }
      case 'thread/settings/update': {
        const record = server.threads.get(params.threadId)
        if (record === undefined) return { error: { code: -32600, message: 'thread not found' } }
        record.model = params.model
        record.reasoningEffort = params.effort
        return {}
      }
      case 'thread/list': {
        const data = []
        for (const record of server.threads.values()) {
          if (params.projectId !== undefined && record.projectId !== params.projectId) continue
          if (Array.isArray(params.includedThreadIds) && params.includedThreadIds.length > 0 && !params.includedThreadIds.includes(record.id)) continue
          data.push(publicThread(record))
        }
        return { data }
      }
      case 'turn/start': {
        const record = server.threads.get(params.threadId)
        if (record === undefined) return { error: { code: -32600, message: 'thread not found' } }
        const turn = startTurn(record, params.input)
        return { turn: clone(turn) }
      }
      case 'turn/interrupt': {
        const record = server.threads.get(params.threadId)
        if (record === undefined) return { error: { code: -32600, message: 'thread not found' } }
        const turn = record.turns.find((item) => item.id === params.turnId)
        if (turn === undefined) return { error: { code: -32600, message: 'turn not found' } }
        finishTurn(record, turn, 'interrupted')
        return {}
      }
      default:
        return { error: { code: -32601, message: `fake app-server: method not implemented: ${method}` } }
    }
  }

  function serverSide(text) {
    const msg = JSON.parse(text)
    server.received.push(msg)
    if (msg.method !== undefined) server.requestCounts.set(msg.method, (server.requestCounts.get(msg.method) ?? 0) + 1)
    if (msg.method === 'initialize') {
      broadcast({ id: msg.id, result: { userAgent: 'fake-codex-desktop/1.0', codexHome } })
      return
    }
    if (msg.method === 'initialized') return
    if (server.dropMethods.has(msg.method)) {
      for (const transport of transports) transport._drop()
      return
    }
    if (server.dropConnectionAfter !== null && requestCount >= server.dropConnectionAfter) {
      for (const transport of transports) transport._drop()
      return
    }
    requestCount += 1
    if (server.errorMethods.has(msg.method)) {
      broadcast({ id: msg.id, error: server.errorMethods.get(msg.method) })
      return
    }
    if (server.ignoreMethods.has(msg.method)) return
    const answerMessage = answer(msg)
    broadcast({ id: msg.id, ...(answerMessage.error !== undefined ? { error: answerMessage.error } : { result: answerMessage }) })
  }

  function makeTransport({ kind = 'proxy', shared = true } = {}) {
    let open = true
    const lineHandlers = new Set()
    const closeHandlers = new Set()
    const transport = {
      kind,
      shared,
      pid: 4242,
      writeLine(text) {
        if (!open) throw new Error(`${kind} transport is closed`)
        serverSide(text)
      },
      onLine(handler) {
        lineHandlers.add(handler)
        return () => lineHandlers.delete(handler)
      },
      onClose(handler) {
        closeHandlers.add(handler)
        return () => closeHandlers.delete(handler)
      },
      stderrTail: () => '',
      close() {
        if (!open) return
        open = false
        transports.delete(transport)
        for (const handler of [...closeHandlers]) handler()
      },
      _emitFromServer(message) {
        if (!open) return
        const line = JSON.stringify(message)
        for (const handler of [...lineHandlers]) handler(line)
      },
      _drop() {
        transport.close()
      },
    }
    transports.add(transport)
    return transport
  }

  return {
    codexHome,
    server,
    createTransport: makeTransport,
    addProject(project) {
      projects.push(project)
      broadcast({ method: 'project/changed', params: { changeType: 'created', projectId: project.id } })
    },
    /** Push a server-initiated event to every connected client (verification harness only). */
    emitEvent(method, params) {
      broadcast({ method, params })
    },
    /** Complete or interrupt the running turn deterministically — no timers in the fake. */
    finishRunningTurn(threadId, { status = 'completed', text = 'OK' } = {}) {
      const record = server.threads.get(threadId)
      if (record === undefined) throw new Error(`fake: unknown thread ${threadId}`)
      const turn = record.turns[record.turns.length - 1]
      if (turn === undefined || turn.status !== 'inProgress') throw new Error(`fake: thread ${threadId} has no running turn`)
      finishTurn(record, turn, status, text)
      return turn
    },
    threadState(threadId) {
      return server.threads.get(threadId) ?? null
    },
  }
}

/** The turn id a fresh fake thread will answer for its first turn (turn-1, turn-2, ...). */
export function nthTurnId(n) {
  return `turn-${n}`
}

export function newProjectId() {
  return randomUUID()
}
