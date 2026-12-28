/**
 * The Codex panel page's controller. One plain script, inlined into the single offline
 * document the `panel` entry serves (`assemble.mjs`), and the one place this node owns browser
 * adaptation: the MCP Apps handshake, the host context (theme, language), the app tools
 * mapped onto the upstream panel's seams, and the refresh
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
 * - `panel_projects` `{}` → `{items, selectedRoot, prefs}`. A real source chat takes
 *   precedence over the remembered or first listed workspace.
 * - `panel_snapshot` `{workspaceId}` → `{workspaceId, frame, items, activity}`; the frame is the upstream
 *   `SuperworkerFrame` and is pushed through `port.watch` verbatim. Snapshots are read for the
 *   selected workspace only. With no workspace only the project list refreshes.
 * - `panel_query` / `panel_action` `{workspaceId, action, args}` → `{value}`; `action` is the
 *   upstream port's method name, `args` are its arguments besides session and workspace ids.
 *   Machine settings and the roster use an empty workspace id.
 * - `panel_prefs` `{patch}` → `{prefs}`; both preference payloads use the upstream field names.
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
function createWorkspacesStore(rememberPick) {
  let snapshot = Object.freeze({ items: [] })
  const listeners = new Set()
  // WorkspaceChoice is a small, fixed-shape JSON record. MCP returns fresh objects every time.
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)
  function setItems(items, preferredId = snapshot.defaultWorkspaceId) {
    const list = itemList(items)
    const preferred = list.find(item => item.workspaceId === preferredId)
    const defaultWorkspaceId = (preferred ?? list[0])?.workspaceId
    if (defaultWorkspaceId === snapshot.defaultWorkspaceId && same(snapshot.items, list)) return
    snapshot = Object.freeze({ items: list, defaultWorkspaceId })
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setItems,
    onPick(workspaceId) {
      if (!snapshot.items.some(item => item.workspaceId === workspaceId)) return
      setItems(snapshot.items, workspaceId)
      rememberPick(workspaceId)
    },
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The panel takes its session list at mount and reads it again on each frame.
 * Event rows come on that same beat, without a second watch or streaming channel. */
function createActivityStore() {
  const sessions = { ids: [], byId: {} }
  const knownSessions = new Set()
  const empty = Object.freeze({})
  const listeners = new Set()
  let events = empty
  const windows = {
    getSnapshot: () => events,
    getLive: () => empty,
    watch() {},
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  function replace(activity = [], knownSessionIds = []) {
    // Keep the set passed at mount alive as the selected workspace's frame changes.
    knownSessions.clear()
    for (const id of knownSessionIds) knownSessions.add(id)
    for (const { row } of activity) knownSessions.add(row.id)
    if (!activity.length && !sessions.ids.length) return
    sessions.ids = activity.map(({ row }) => row.id)
    sessions.byId = Object.fromEntries(activity.map(({ row }) => [row.id, row]))
    events = Object.fromEntries(activity.map(({ row, events }) => [row.id, events]))
    for (const listener of listeners) listener()
  }
  return { sessions, knownSessions, windows, replace }
}

/** The panel reads and writes preferences through the host's settings document. */
function createPrefsSource(defaults, save) {
  const base = isRecord(defaults) ? defaults : {}
  const listeners = new Set()
  let writes = null

  const makeSnapshot = (prefs, refused) => Object.freeze({
    prefs,
    status: 'ready',
    settled: true,
    revision: undefined,
    writable: true,
    refused,
  })
  let snapshot = makeSnapshot(Object.freeze({ ...base }), false)

  const publish = (next) => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  const load = (stored) => {
    const { pinnedTabs, ...rest } = isRecord(stored) ? stored : {}
    const prefs = { ...base, ...rest }
    if (Array.isArray(pinnedTabs)) prefs.pinned = pinnedTabs
    publish(makeSnapshot(Object.freeze(prefs), false))
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    load,
    afterWrites(read) {
      return writes === null ? read() : writes.then(read)
    },
    write(field, value) {
      // Submit immediately and consume snapshots in order if the host posts replies out of order.
      const saved = save({ [field]: value }).catch(() => null)
      const settle = async () => {
        const result = await saved
        if (isRecord(result?.prefs)) {
          load(result.prefs)
          return true
        }
        if (!snapshot.refused) publish(makeSnapshot(snapshot.prefs, true))
        return false
      }
      const attempt = writes === null ? settle() : writes.then(settle)
      writes = attempt
      void attempt.then(() => { if (writes === attempt) writes = null })
      return attempt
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
 * - `setStatus(text | null, retry?)`: the pre-mount status line and optional retry action.
 * - `appInfo`, `callTimeoutMs`, `actionTimeoutMs`, `refreshIntervalMs`: handshake identity and pacing.
 */
function createRuntime(deps) {
  const ui = deps.ui
  const transport = deps.transport
  const schedule = deps.schedule
  const callTimeoutMs = deps.callTimeoutMs ?? 10000
  const actionTimeoutMs = deps.actionTimeoutMs ?? 120000
  const refreshIntervalMs = deps.refreshIntervalMs ?? 5000
  const appInfo = deps.appInfo && typeof deps.appInfo === 'object'
    ? deps.appInfo
    : { name: 'SuperWorker Panel', version: '0.0.0' }

  let closed = true
  let offTransport = null
  let nextId = 0
  const pending = new Map()
  let context = {}

  /* A subscription owns its pending read and queued follow-up. An old answer or disposer
   * can only affect the subscription it came from. */
  let subscription = null
  let sourceWorkspace = null
  let timer = null
  let handle = null
  let canOpenLinks = false

  const locale = createLocaleSource(ui && ui.WORD_TABLES)
  const activity = createActivityStore()
  const prefs = createPrefsSource(ui && ui.DEFAULT_PREFS, (patch) => callTool('panel_prefs', { patch }))
  const workspaces = createWorkspacesStore((id) => prefs.write('lastWorkspaceId', id))

  const visible = () => (typeof deps.visible === 'function' ? deps.visible() : true)

  function hostContext(params) {
    context = { ...context, ...(params && typeof params === 'object' ? params : {}) }
    if (typeof deps.applyContext === 'function') deps.applyContext(context)
    const name = String(context.locale ?? '')
    locale.setActive(name.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en')
  }

  /* ---- JSON-RPC over the transport ---- */

  function call(method, params, timeoutMs = callTimeoutMs) {
    return new Promise((resolve, reject) => {
      if (closed) {
        reject(new Error('destroyed'))
        return
      }
      const id = ++nextId
      const cancel = schedule.setTimeout(timeoutMs, () => {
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

  async function callTool(name, args, timeoutMs) {
    const result = await call('tools/call', { name, arguments: args }, timeoutMs)
    const held = result !== null && typeof result === 'object' ? result : {}
    const content = Array.isArray(held.content) ? held.content : []
    if (held.isError === true) {
      const text = content.filter((part) => part && part.type === 'text').map((part) => part.text).join('\n')
      throw Object.assign(new Error(text.length > 0 ? text : name + ' failed'), { data: held.structuredContent })
    }
    const data = held.structuredContent
    if (data === null || typeof data !== 'object') throw new Error(name + ' returned no structured content')
    return data
  }

  function openSession(threadId) {
    if (closed || !activity.knownSessions.has(threadId)) return
    deps.setStatus?.(null)
    const failed = () => {
      if (closed) return
      deps.setStatus?.(locale.getSnapshot().active === 'zh'
        ? 'Codex 未能打开这条聊天。' : 'Codex could not open this chat.')
    }
    void call('ui/open-link', { url: 'codex://threads/' + encodeURIComponent(threadId) })
      .then(result => { if (result?.isError) failed() }, failed)
  }

  /* ---- the tool reads ---- */

  function workspaceIdOf(root) {
    if (typeof root !== 'string' || root.length === 0) return null
    const id = workspaces.getSnapshot().items.find((item) => item.path === root)?.workspaceId
    return typeof id === 'string' && id.length > 0 ? id : null
  }

  /** One snapshot read for the explicitly named root; throws with the tool's own words on refusal. */
  async function fetchSnapshot(root) {
    const workspaceId = workspaceIdOf(root)
    if (workspaceId === null) throw new Error('unknown workspace: ' + String(root))
    const data = await callTool('panel_snapshot', { workspaceId })
    const frame = data && typeof data === 'object' ? data.frame : null
    if (frame === null || typeof frame !== 'object') throw new Error('panel_snapshot returned no frame')
    return data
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

  async function callPort(tool, workspaceId, action, args, timeoutMs) {
    if (workspaceId === null) throw new Error('unknown workspace for ' + action)
    const data = await callTool(tool, { workspaceId, action, args }, timeoutMs)
    if (!Object.hasOwn(data, 'value')) throw new Error(tool + ' returned no value for ' + action)
    return data.value
  }

  async function perform(workspaceId, action, args) {
    try {
      const value = await callPort('panel_action', workspaceId, action, args, actionTimeoutMs)
      if (value?.ok === true && typeof value.text === 'string') {
        // A newly created consultation may not be part of the current workspace snapshot yet.
        if (action.startsWith('consult') && !value.text) return { ...value, text: locale.getSnapshot().t('tour.stage.plus.toast') }
        return value
      }
      if (value?.ok === false && typeof value.code === 'string') return value
      return { ok: false, code: 'unparsable-answer', detail: action }
    } catch (error) {
      return { ok: false, code: 'transport-failed', detail: textOf(error) }
    }
  }

  function createPort() {
    const port = {
      source: 'carrier',
      watch(sessionId, workspaceRoot, onFrame) {
        if (workspaceRoot !== subscription?.root) activity.replace()
        if (!workspaceRoot) {
          subscription = { root: null }
          onFrame(failureFrame(workspaceRoot, 'unknown workspace: ' + workspaceRoot))
          return () => {}
        }
        const current = { root: workspaceRoot, deliver: onFrame, inFlight: false, again: false }
        subscription = current
        requestRefresh()
        return () => {
          if (current === subscription) {
            subscription = { root: null }
            activity.replace()
          }
        }
      },
      read: async (sessionId, workspaceRoot) => {
        const { frame } = await fetchSnapshot(workspaceRoot)
        if (frame.reading === null || frame.reading === undefined) throw new Error('no reading for ' + String(workspaceRoot))
        return frame.reading
      },
      readSessions: async (sessionId, workspaceRoot) => {
        const { frame } = await fetchSnapshot(workspaceRoot)
        if (frame.sessions === null || frame.sessions === undefined) throw new Error('no sessions for ' + String(workspaceRoot))
        return frame.sessions
      },
      write: (verb, sessionId, workspaceRoot, id) => perform(workspaceIdOf(workspaceRoot), 'write', [verb, id]),
      readGlobalConfig: () => prefs.afterWrites(() => callPort('panel_query', '', 'readGlobalConfig', [])),
      unsetGlobalConfig: (sessionId, workspaceRoot, key, host) => (
        perform('', 'unsetGlobalConfig', host === undefined ? [key] : [key, host])
      ),
    }
    for (const name of ['readConfig', 'readLineConfig', 'readNodeConfig', 'readPluginEvents']) {
      port[name] = (sessionId, workspaceRoot, ...args) => callPort('panel_query', workspaceIdOf(workspaceRoot), name, args)
    }
    for (const name of ['readRoster', 'readRosterModels']) {
      port[name] = (sessionId, workspaceRoot, ...args) => callPort('panel_query', '', name, args)
    }
    const projectActions = [
      'say', 'addSpark', 'dropSpark', 'doneSpark',
      'setConfig', 'unsetConfig', 'setLineConfig', 'unsetLineConfig',
      'setNodeConfig', 'unsetNodeConfig', 'backfillProjectPreset', 'dismissPluginEvent',
      'openNodeSession', 'advanceCycle', 'retryNode',
      'consultMigration', 'consultRoute', 'consultConduct', 'consultUnassigned', 'consultInit',
    ]
    for (const name of projectActions) {
      port[name] = (sessionId, workspaceRoot, ...args) => perform(workspaceIdOf(workspaceRoot), name, args)
    }
    const globalActions = ['setGlobalConfig', 'applyGlobalPreset', 'resetGlobalConfig', 'setRosterEntry', 'removeRosterEntry', 'setRosterPolicy']
    for (const name of globalActions) {
      port[name] = (sessionId, workspaceRoot, ...args) => perform('', name, args)
    }
    return port
  }

  const port = createPort()

  /* ---- the refresh engine ---- */

  /** Manual, focus, restore and timer requests share one read and one queued follow-up. */
  async function requestRefresh() {
    const current = subscription
    if (closed || current === null || !visible()) return
    if (current.inFlight) {
      current.again = true
      return
    }

    current.inFlight = true
    let data
    let failure
    try {
      data = current.root === null ? await callTool('panel_projects', {}) : await fetchSnapshot(current.root)
    } catch (error) {
      // A removed pick can still return the updated list. On a transport failure
      // leave the last good choices in place until the next visible refresh.
      data = error.data
      failure = failureFrame(current.root, error)
    }
    if (current !== subscription) return
    if (Array.isArray(data?.items)) {
      const items = itemList(data.items).map(item => sourceWorkspace && item.workspaceId === sourceWorkspace.workspaceId
        ? { ...item, sessionIds: sourceWorkspace.sessionIds } : item)
      workspaces.setItems(items)
    }
    if (current !== subscription) return
    current.inFlight = false
    activity.replace(data?.activity, data?.knownSessionIds)
    current.deliver?.(failure ?? data.frame)
    if (current === subscription && current.again) {
      current.again = false
      requestRefresh()
    }
  }

  function armTimer() {
    if (closed || subscription === null || timer !== null || !visible()) return
    timer = schedule.setInterval(refreshIntervalMs, requestRefresh)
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
      armTimer()
      requestRefresh()
    } else {
      clearTimer()
    }
  }

  /* ---- mount and lifecycle ---- */

  async function loadProjects() {
    if (closed || handle !== null) return
    try {
      const data = await callTool('panel_projects', {})
      if (closed) return
      const items = itemList(data.items)
      const sessionId = sessionIdOf(items)
      sourceWorkspace = sessionId ? items.find(item => item.sessionIds?.includes(sessionId)) : null
      workspaces.setItems(items, data.prefs?.lastWorkspaceId)
      prefs.load(data.prefs)
      deps.setStatus?.(null)
      handle = deps.mountPanel({
        container: deps.container,
        locale,
        port,
        sessionId,
        sessions: activity.sessions,
        knownSessions: activity.knownSessions,
        openSession: canOpenLinks ? openSession : undefined,
        windows: activity.windows,
        prefs,
        workspaces,
        includeGlobalSettings: true,
        host: 'codex',
        readonly: false,
      })
      // A global panel with no selection still needs to discover its first project.
      subscription ??= { root: null }
      armTimer()
    } catch (error) {
      // The handshake already succeeded. Retry only the project list, on demand.
      if (!closed) deps.setStatus?.(textOf(error), loadProjects)
    }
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
      canOpenLinks = info?.hostCapabilities?.openLinks != null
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
    subscription = null
    clearTimer()
    for (const entry of pending.values()) {
      entry.cancel()
      entry.reject(new Error('destroyed'))
    }
    pending.clear()
    deps.setStatus?.(null)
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

  const status = doc.getElementById('panel-status')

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
        doc.addEventListener('visibilitychange', runtime.visibilityChanged)
        global.addEventListener('focus', runtime.requestRefresh)
        global.addEventListener('pagehide', runtime.destroy)
        return () => {
          global.removeEventListener('message', listener)
          doc.removeEventListener('visibilitychange', runtime.visibilityChanged)
          global.removeEventListener('focus', runtime.requestRefresh)
          global.removeEventListener('pagehide', runtime.destroy)
        }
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
    setStatus(text, retry) {
      status.textContent = text ?? ''
      if (!retry) return
      const button = doc.createElement('button')
      button.type = 'button'
      button.textContent = runtime.locale.getSnapshot().t('overview.retry')
      button.onclick = () => {
        button.disabled = true
        retry()
      }
      status.append(' ', button)
    },
  })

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
