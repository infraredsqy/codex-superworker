/**
 * The Codex read-only panel page's controller. One plain script, inlined into the single offline
 * document the `panel` entry serves (`assemble.mjs`), and the one place this node owns browser
 * adaptation: the MCP Apps handshake, the host context (theme, language), the two app tools
 * (`panel_projects`, `panel_snapshot`) mapped onto the upstream panel's seams, and the refresh
 * engine — only-visible refreshing, merged manual/focus/restore requests, stale answers dropped on
 * a workspace switch, timeouts that recover, and a teardown that leaves no timer, callback,
 * subscription or request behind.
 *
 * The controller core is DOM-free: `createRuntime` takes every effect as a dependency, so the
 * Node tests in tests/panel/ drive the exact script the browser runs with fakes, and the browser
 * bootstrap at the bottom only wires real timers, real postMessage and the two DOM touches
 * (theme attributes, status line).
 *
 * Contract it implements (spec「前后端对接格式」):
 * - `panel_projects` `{}` → `{items, selectedRoot}`; items are DSH `WorkspaceChoice` rows, one
 *   per root. The request metadata side of the contract belongs to the server; this page only
 *   reads the items. The single real session identity — when and only when exactly one item
 *   carries exactly one thread id — is the mount identity; global, unmatched and ambiguous
 *   sources mount with no session identity and stay unselected until an explicit pick.
 * - `panel_snapshot` `{workspaceId}` → `{workspaceId, frame}`; the frame is the upstream
 *   `SuperworkerFrame` and is pushed through `port.watch` verbatim. Snapshots are read for the
 *   explicitly picked workspace only; an empty selection reads nothing.
 * - The mount is read-only browsing: `host: 'codex'`, `readonly: true`, no global settings page,
 *   an in-memory preferences source (the iframe offers no persistent storage and none is used),
 *   and a port whose every write or door refuses without sending anything.
 */
;(function (global) {
'use strict'

/* ---- the words: one bundled-table locale source the host's language flips ---- */

/** Substitute `{name}` placeholders; a name with no value is left standing, visible. */
function interpolate(template, params) {
  if (params === undefined) return template
  return String(template).replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) => (
    Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined
      ? String(params[name])
      : whole
  ))
}

/**
 * The language port the panel is mounted with: the upstream bundle's own tables (`zh`, `en`),
 * `zh` until the host says otherwise. One stable snapshot per state — the panel compares snapshot
 * identity, so an unchanged read must hand back the same object.
 */
function createLocaleSource(tables) {
  const held = tables && typeof tables === 'object' ? tables : {}
  const listeners = new Set()
  let active = 'zh'
  let revision = 0
  let snapshot = null
  const word = (key, params) => {
    const table = held[active] || held.zh || {}
    const raw = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : key
    return interpolate(raw, params)
  }
  const publish = () => { snapshot = Object.freeze({ active, revision, t: word }) }
  publish()
  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => snapshot,
    /** `zh` / `en`; any other word leaves the current language standing. */
    setActive(next) {
      const name = next === 'en' || next === 'zh' ? next : active
      if (name === active) return
      active = name
      revision += 1
      publish()
      for (const listener of [...listeners]) listener()
    },
  }
}

/* ---- the mount inputs derived from `panel_projects` ---- */

function itemList(items) {
  return Array.isArray(items) ? items.filter((item) => item !== null && typeof item === 'object') : []
}

/**
 * The session identity to mount with, per the preselect contract: only a source chat that
 * uniquely matches one workspace is real, and only that item carries its one thread id in
 * `sessionIds` — every other row is empty. Two claimed rows, one row naming two ids, or a
 * non-string id are all ambiguity: no identity, empty selection.
 */
function sessionIdOf(items) {
  let found
  for (const item of itemList(items)) {
    const ids = Array.isArray(item.sessionIds) ? item.sessionIds : []
    if (ids.length === 0) continue
    if (ids.length > 1 || found !== undefined) return undefined
    found = ids[0]
  }
  return typeof found === 'string' && found.length > 0 ? found : undefined
}

/** The workspace list as the panel's `WorkspaceSource`: identity-stable snapshots, live updates. */
function createWorkspacesStore(items) {
  let snapshot = Object.freeze({ items: itemList(items) })
  const listeners = new Set()
  const same = (left, right) => (
    left.length === right.length && left.every((item, index) => item === right[index])
  )
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setItems(items) {
      const list = itemList(items)
      if (same(snapshot.items, list)) return
      snapshot = Object.freeze({ items: list })
      for (const listener of [...listeners]) listener()
    },
  }
}

/**
 * The display preferences: in-memory only. The seat has no persistent storage (a sandboxed
 * iframe's storage is not guaranteed) and none is assumed; a change lives on this screen for the
 * mount's life. Writes always land — this source is the display state itself.
 */
function createPrefsSource(defaults) {
  const base = defaults && typeof defaults === 'object' ? defaults : {}
  const listeners = new Set()
  let overrides = {}
  let snapshot = null
  const publish = () => {
    snapshot = Object.freeze({
      prefs: Object.freeze({ ...base, ...overrides }),
      status: 'ready',
      settled: true,
      revision: undefined,
      writable: true,
      refused: false,
    })
  }
  publish()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    write(field, value) {
      overrides = { ...overrides, [field]: value }
      publish()
      for (const listener of [...listeners]) listener()
      return Promise.resolve(true)
    },
  }
}

function textOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/* ---- the runtime: handshake, tools, refresh engine, teardown ---- */

/**
 * Build one panel runtime. Every effect is injected:
 *
 * - `transport`: `{ send(message), listen(handler) → off }` over full JSON-RPC message objects.
 * - `schedule`: `{ setTimeout(ms, fn) → cancel, setInterval(ms, fn) → token, clearInterval(token), now() }`.
 * - `visible()`: whether the panel page may spend a read right now.
 * - `applyContext(ctx)`: the host context's DOM side (theme attributes); called per change.
 * - `mountPanel(props)`: the upstream mount hand, wrapped; returns `{ unmount() }`.
 * - `setStatus(text | null)`: the pre-mount / fatal status line; `null` hides it.
 * - `appInfo`, `callTimeoutMs`, `refreshIntervalMs`: handshake identity and engine pacing.
 */
function createRuntime(deps) {
  const ui = deps.ui
  const transport = deps.transport
  const schedule = deps.schedule
  const callTimeoutMs = deps.callTimeoutMs ?? 10000
  const refreshIntervalMs = deps.refreshIntervalMs ?? 5000
  const appInfo = deps.appInfo && typeof deps.appInfo === 'object'
    ? deps.appInfo
    : { name: 'SuperWorker Panel', version: '0.0.0' }

  let closed = true
  let offTransport = null
  let nextId = 0
  const pending = new Map()
  let context = {}

  /* The refresh engine. `epoch` rises on every workspace re-subscription and on teardown, so a
   * fetch that outlives either is dropped whole — success and refusal alike. At most one fetch is
   * out at a time; every trigger seen mid-flight folds into one queued follow-up. */
  let epoch = 0
  let currentRoot = null
  let currentDeliver = null
  let inFlight = null
  let again = false
  let timer = null
  let dirtyWhileHidden = false
  let handle = null
  let items = []

  const locale = createLocaleSource(ui && ui.WORD_TABLES)
  const workspaces = createWorkspacesStore([])
  const prefs = createPrefsSource(ui && ui.DEFAULT_PREFS)

  const visible = () => (typeof deps.visible === 'function' ? deps.visible() : true)

  function hostContext(params) {
    context = { ...context, ...(params && typeof params === 'object' ? params : {}) }
    if (typeof deps.applyContext === 'function') deps.applyContext(context)
    const name = String(context.locale ?? '')
    locale.setActive(name.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en')
  }

  /* ---- JSON-RPC over the transport ---- */

  function call(method, params) {
    return new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error('destroyed'))
        return
      }
      const id = ++nextId
      const cancel = schedule.setTimeout(callTimeoutMs, () => {
        pending.delete(id)
        reject(new Error(method + ' timed out'))
      })
      pending.set(id, { resolve, reject, cancel })
      transport.send({ id, method, params })
    })
  }

  function receive(message) {
    if (closed || message === null || typeof message !== 'object') return
    if (typeof message.method === 'string' && message.method.length > 0) {
      if (message.method === 'ui/notifications/host-context-changed') {
        hostContext(message.params)
        return
      }
      if (message.method === 'ui/resource-teardown') {
        transport.send({ id: message.id, result: {} })
        destroy()
      }
      return
    }
    const entry = pending.get(message.id)
    if (entry === undefined) return /* a late or foreign answer: nobody is waiting */
    entry.cancel()
    pending.delete(message.id)
    if (message.error !== undefined && message.error !== null) {
      entry.reject(new Error(message.error.message || 'call failed'))
      return
    }
    entry.resolve(message.result)
  }

  async function callTool(name, args) {
    const result = await call('tools/call', { name, arguments: args })
    const held = result !== null && typeof result === 'object' ? result : {}
    const content = Array.isArray(held.content) ? held.content : []
    if (held.isError === true) {
      const text = content.filter((part) => part && part.type === 'text').map((part) => part.text).join('\n')
      throw new Error(text.length > 0 ? text : name + ' failed')
    }
    const data = held.structuredContent
    if (data === null || typeof data !== 'object') throw new Error(name + ' returned no structured content')
    return data
  }

  /* ---- the tool reads ---- */

  function workspaceIdOf(root) {
    if (typeof root !== 'string' || root.length === 0) return null
    const hit = items.find((item) => item.path === root)
    return hit === undefined ? null : hit.workspaceId
  }

  /** One snapshot read for the explicitly named root; throws with the tool's own words on refusal. */
  async function fetchFrame(root) {
    const workspaceId = workspaceIdOf(root)
    if (workspaceId === null) throw new Error('unknown workspace: ' + String(root))
    const data = await callTool('panel_snapshot', { workspaceId })
    const frame = data && typeof data === 'object' ? data.frame : null
    if (frame === null || typeof frame !== 'object') throw new Error('panel_snapshot returned no frame')
    return frame
  }

  function failureFrame(root, error) {
    return {
      workspaceRoot: root,
      at: schedule.now(),
      reading: null,
      sessions: null,
      failure: { code: 'transport-failed', detail: textOf(error) },
    }
  }

  /* ---- the port the panel is mounted with ---- */

  const refusedWrite = async () => ({ ok: false, code: 'tool-refused', detail: 'read-only' })
  const noConfig = async () => null
  const noEvents = async () => []

  function createPort() {
    const readFrame = async (root) => {
      const frame = await fetchFrame(root)
      return frame
    }
    const port = {
      source: 'carrier',
      /**
       * The one channel. The panel opens it per picked workspace and re-opens it on its own
       * refresh moves; every open is the engine's `subscribeRoot`, so concurrent triggers share
       * one fetch and an answer from a superseded subscription is dropped whole.
       */
      watch(sessionId, workspaceRoot, onFrame) {
        let live = true
        subscribeRoot(workspaceRoot, (frame) => {
          if (live && !closed) onFrame(frame)
        })
        return () => { live = false }
      },
      read: async (sessionId, workspaceRoot) => {
        const frame = await readFrame(workspaceRoot)
        if (frame.reading === null || frame.reading === undefined) throw new Error('no reading for ' + String(workspaceRoot))
        return frame.reading
      },
      readSessions: async (sessionId, workspaceRoot) => {
        const frame = await readFrame(workspaceRoot)
        if (frame.sessions === null || frame.sessions === undefined) throw new Error('no sessions for ' + String(workspaceRoot))
        return frame.sessions
      },
      readConfig: noConfig,
      readGlobalConfig: noConfig,
      readNodeConfig: noConfig,
      readLineConfig: noConfig,
      readPluginEvents: noEvents,
    }
    /* Every write, door and navigation road refuses without sending anything: the readonly mount
     * draws the affordances out, this is the floor that keeps a pressed leftover harmless. */
    const writeNames = [
      'say', 'write', 'addSpark', 'dropSpark', 'doneSpark',
      'setConfig', 'unsetConfig', 'setLineConfig', 'unsetLineConfig',
      'setNodeConfig', 'unsetNodeConfig', 'setGlobalConfig', 'unsetGlobalConfig',
      'applyGlobalPreset', 'resetGlobalConfig', 'backfillProjectPreset', 'dismissPluginEvent',
      'openNodeSession', 'advanceCycle', 'retryNode',
      'consultMigration', 'consultRoute', 'consultConduct', 'consultUnassigned', 'consultInit',
    ]
    for (const name of writeNames) port[name] = refusedWrite
    return port
  }

  const port = createPort()

  /* ---- the refresh engine ---- */

  /** A new subscription (first open, workspace switch, or the panel's own refresh re-arm). */
  function subscribeRoot(root, deliver) {
    epoch += 1
    currentRoot = root
    currentDeliver = deliver
    inFlight = null
    again = false
    requestRefresh()
  }

  /** Manual, focus, restore and timer requests all land here: at most one fetch runs, and one
   * more is queued at most; a request while hidden is remembered for the return, not spent. */
  function requestRefresh() {
    if (closed || currentDeliver === null) return
    if (!visible()) {
      dirtyWhileHidden = true
      return
    }
    if (inFlight !== null) {
      again = true
      return
    }
    beginFetch()
  }

  function beginFetch() {
    const my = epoch
    const root = currentRoot
    const deliver = currentDeliver
    inFlight = { my }
    fetchFrame(root).then(
      (frame) => {
        if (closed || my !== epoch) return /* the previous project's late success: dropped */
        inFlight = null
        deliver(frame)
        settle()
      },
      (error) => {
        if (closed || my !== epoch) return /* the previous project's late refusal: dropped */
        inFlight = null
        deliver(failureFrame(root, error))
        settle()
      },
    )
  }

  function settle() {
    const queued = again
    again = false
    if (queued && !closed && visible() && inFlight === null) beginFetch()
  }

  function armTimer() {
    if (closed || timer !== null || !visible()) return
    timer = schedule.setInterval(refreshIntervalMs, () => requestRefresh())
  }

  function clearTimer() {
    if (timer !== null) {
      schedule.clearInterval(timer)
      timer = null
    }
  }

  /** The host's visibility signal: restore re-reads once and re-arms the beat; hiding stops it. */
  function visibilityChanged() {
    if (closed) return
    if (visible()) {
      dirtyWhileHidden = false
      armTimer()
      requestRefresh()
    } else {
      clearTimer()
    }
  }

  /* ---- mount and lifecycle ---- */

  async function loadProjects() {
    const data = await callTool('panel_projects', {})
    if (closed) return
    items = itemList(data.items)
    workspaces.setItems(items)
    if (typeof deps.setStatus === 'function') deps.setStatus(null)
    if (handle === null) {
      handle = deps.mountPanel({
        container: deps.container,
        locale,
        port,
        sessionId: sessionIdOf(items),
        prefs,
        workspaces,
        includeGlobalSettings: false,
        host: 'codex',
        readonly: true,
      })
    }
    if (visible()) armTimer()
  }

  async function start() {
    if (!closed) return
    closed = false
    offTransport = transport.listen(receive)
    try {
      const info = await call('ui/initialize', {
        protocolVersion: '2026-01-26',
        appInfo,
        appCapabilities: {},
      })
      if (closed) return
      hostContext(info && typeof info === 'object' ? info.hostContext : {})
      transport.send({ method: 'ui/notifications/initialized', params: {} })
      await loadProjects()
    } catch (error) {
      if (!closed && typeof deps.setStatus === 'function') deps.setStatus(textOf(error))
    }
  }

  /** The whole teardown: no timer, no pending request, no subscription, no mount left behind. */
  function destroy() {
    if (closed) return
    closed = true
    clearTimer()
    epoch += 1
    for (const entry of pending.values()) {
      entry.cancel()
      entry.reject(new Error('destroyed'))
    }
    pending.clear()
    inFlight = null
    again = false
    currentDeliver = null
    dirtyWhileHidden = false
    if (offTransport !== null) offTransport()
    offTransport = null
    if (handle !== null) {
      handle.unmount()
      handle = null
    }
  }

  return {
    start,
    destroy,
    receive,
    requestRefresh,
    visibilityChanged,
    get locale() { return locale },
    get workspaces() { return workspaces },
    get prefs() { return prefs },
    get port() { return port },
    get closed() { return closed },
  }
}

/* ---- the browser bootstrap: real timers, real postMessage, the two DOM touches ---- */

function applyThemeIn(document, context) {
  const theme = context && context.theme === 'light' ? 'light' : 'dark'
  document.documentElement.dataset.theme = theme
  document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark')
}

/** Wire the runtime to a real host frame. No-op outside a document (the Node tests). */
function bootstrap(global) {
  const doc = global.document
  const container = doc !== undefined && doc !== null ? doc.getElementById('superworker-root') : null
  const ui = global.SuperworkerUI
  if (!container || !ui || !global.parent || global.parent === global) return
  const view = global.SuperworkerPanelView
  if (!view) return

  const status = doc.createElement('p')
  status.setAttribute('role', 'status')
  status.style.margin = '12px 16px'
  status.style.font = '12px/18px sans-serif'
  status.style.color = 'var(--dsw-alias-label-secondary, inherit)'
  container.parentNode.insertBefore(status, container)

  const runtime = view.createRuntime({
    ui,
    appInfo: global.SuperworkerPanelViewAppInfo,
    container,
    transport: {
      send: (message) => { global.parent.postMessage({ jsonrpc: '2.0', ...message }, '*') },
      listen: (onMessage) => {
        const listener = (event) => {
          if (event.source !== global.parent) return
          const message = event.data
          if (!message || message.jsonrpc !== '2.0') return
          onMessage(message)
        }
        global.addEventListener('message', listener)
        return () => global.removeEventListener('message', listener)
      },
    },
    schedule: {
      setTimeout: (ms, fn) => {
        const token = global.setTimeout(fn, ms)
        return () => global.clearTimeout(token)
      },
      setInterval: (ms, fn) => global.setInterval(fn, ms),
      clearInterval: (token) => global.clearInterval(token),
      now: () => Date.now(),
    },
    visible: () => doc.visibilityState === 'visible',
    applyContext: (context) => applyThemeIn(doc, context),
    mountPanel: (props) => ui.mountSuperworkerPanel(props),
    setStatus: (text) => { status.textContent = text === null || text === undefined ? '' : String(text) },
  })

  doc.addEventListener('visibilitychange', () => runtime.visibilityChanged())
  /* Focus and restore are merged refresh triggers: the engine folds them into one read. */
  global.addEventListener('focus', () => runtime.requestRefresh())
  global.addEventListener('pagehide', () => runtime.destroy())
  runtime.start()
}

const api = {
  createLocaleSource,
  sessionIdOf,
  createWorkspacesStore,
  createPrefsSource,
  createRuntime,
}

global.SuperworkerPanelView = api

if (typeof document !== 'undefined' && document !== null
  && typeof global.SuperworkerUI !== 'undefined'
  && document.getElementById('superworker-root') !== null) {
  bootstrap(global)
}
})(typeof globalThis !== 'undefined' ? globalThis : this)
