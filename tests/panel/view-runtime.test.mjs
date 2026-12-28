// View runtime invariants, proven against the exact page script the browser runs. The
// script is loaded DOM-free in a vm sandbox and driven with a scripted JSON-RPC host, a manual
// clock and a mount recorder: the MCP Apps handshake, the preselect contract over
// `panel_projects` items, workspace snapshot reads, merged manual/focus/restore
// refreshes, stale answers dropped on a workspace switch, timeouts that recover, failure retries,
// theme/language context switches, panel operations, and a teardown that leaves no timer,
// callback, subscription or request behind.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const PAGE_PATH = fileURLToPath(new URL('../../mcp/panel/view/page.js', import.meta.url))
const PAGE = await readFile(PAGE_PATH, 'utf8')

function loadView() {
  const sandbox = { console }
  vm.createContext(sandbox)
  vm.runInContext(PAGE, sandbox, { filename: 'panel-view-page.js' })
  assert.ok(sandbox.SuperworkerPanelView, 'the page script exposes its controller API without a document')
  return sandbox.SuperworkerPanelView
}

const VIEW = loadView()

/** The real synced bundle, loaded the same DOM-free way: its tables and defaults are the truth. */
const UI_SANDBOX = { console }
vm.createContext(UI_SANDBOX)
vm.runInContext(
  await readFile(fileURLToPath(new URL('../../vendor/superworker-ui/superworker-ui.js', import.meta.url)), 'utf8'),
  UI_SANDBOX,
  { filename: 'superworker-ui.js' },
)
const UI = UI_SANDBOX.SuperworkerUI
assert.ok(UI, 'the synced bundle exposes its exports in a bare context')

const flush = () => new Promise((resolve) => setImmediate(resolve))

/* ---- fakes ---- */

/** A manual clock: timers fire only when advanced, and cancelled ones never do. */
function fakeSchedule() {
  const timeouts = new Set()
  const intervals = new Set()
  let clock = 0
  let seq = 0
  const schedule = {
    setTimeout(ms, fn) {
      const timer = { id: ++seq, at: clock + ms, fn }
      timeouts.add(timer)
      return () => timeouts.delete(timer)
    },
    setInterval(ms, fn) {
      const timer = { id: ++seq, at: clock + ms, ms, fn }
      intervals.add(timer)
      return timer
    },
    clearInterval(timer) { intervals.delete(timer) },
    now: () => clock,
    async advance(ms) {
      const target = clock + ms
      for (;;) {
        let next = null
        for (const timer of timeouts) {
          if (timer.at <= target && (next === null || timer.at < next.at)) next = { kind: 'timeout', timer }
        }
        for (const timer of intervals) {
          if (timer.at <= target && (next === null || timer.at < next.at)) next = { kind: 'interval', timer }
        }
        if (next === null) break
        clock = next.timer.at
        if (next.kind === 'timeout') {
          timeouts.delete(next.timer)
          next.timer.fn()
        } else {
          next.timer.at = clock + next.timer.ms
          next.timer.fn()
        }
      }
      clock = target
      await flush()
    },
    count() { return timeouts.size + intervals.size },
  }
  return schedule
}

/** A scripted JSON-RPC host on the other side of the transport. */
function fakeHost() {
  const sent = []
  const answered = new Set()
  let handler = null
  let off = false
  const pendingCalls = (method) => sent.filter((message) => message.method === method && !answered.has(message.id))
  const host = {
    sent,
    send(message) { sent.push(message) },
    listen(fn) {
      handler = fn
      return () => { off = true; handler = null }
    },
    deliver(message) { if (!off && handler !== null) handler(message) },
    calls(method) { return pendingCalls(method) },
    respond(method, result, which = 0) {
      const message = pendingCalls(method)[which]
      assert.ok(message, `host has a pending ${method} call to answer`)
      answered.add(message.id)
      host.deliver({ jsonrpc: '2.0', id: message.id, result })
    },
    get off() { return off },
  }
  return host
}

function frameOf(root, extra = {}) {
  return {
    workspaceRoot: root,
    at: 1000,
    reading: { workspaceRoot: root, recordPath: '.superworker', state: 'records', nodes: {}, cycles: [], instructions: [], issues: {}, sparks: {} },
    sessions: { workspaceRoot: root, recordPath: '.superworker', state: 'read', notes: {}, claims: {}, tickets: {}, relayFaults: {}, nodeConfigs: [], alive: null },
    ...extra,
  }
}

const GLOBAL_ITEMS = [
  { workspaceId: 'w1', title: 'One', path: '/one', sessionIds: [] },
  { workspaceId: 'w2', title: 'Two', path: '/two', sessionIds: [] },
]
const PRESELECT_ITEMS = [
  { workspaceId: 'w1', title: 'One', path: '/one', sessionIds: ['thread-9'] },
  { workspaceId: 'w2', title: 'Two', path: '/two', sessionIds: [] },
]

/**
 * Boot one runtime against the fake host, answer the handshake and the project list, and return
 * the rig. `answerSnapshot`/`failSnapshot` answer pending `panel_snapshot` calls oldest first;
 * `which` picks one, `null` means all.
 */
async function boot({
  view = VIEW,
  items = GLOBAL_ITEMS,
  projects = null,
  hostContext = { theme: 'dark', locale: 'zh-CN' },
  visible = { value: true },
  callTimeoutMs,
  refreshIntervalMs,
} = {}) {
  const host = fakeHost()
  const schedule = fakeSchedule()
  const applied = []
  const mounts = []
  const unmounts = []
  const statuses = []
  const answered = new Set()
  const runtime = view.createRuntime({
    ui: UI,
    appInfo: { name: 'SuperWorker Panel', version: '0.0.0' },
    container: { id: 'superworker-root' },
    transport: host,
    schedule,
    visible: () => visible.value,
    applyContext: (context) => applied.push({ ...context }),
    mountPanel: (props) => {
      mounts.push(props)
      // Simulate the source-chat watch. The packed panel test exercises default selection.
      let off = null
      if (typeof props.sessionId === 'string' && props.sessionId.length > 0) {
        const item = props.workspaces.getSnapshot().items.find((it) => (it.sessionIds ?? []).includes(props.sessionId))
        if (item !== undefined) off = props.port.watch(props.sessionId, item.path, () => {})
      }
      return {
        unmount: () => {
          unmounts.push('unmount')
          if (off !== null) off()
        },
      }
    },
    setStatus: (text) => statuses.push(text),
    ...(callTimeoutMs !== undefined ? { callTimeoutMs } : {}),
    ...(refreshIntervalMs !== undefined ? { refreshIntervalMs } : {}),
  })
  runtime.start()
  await flush()
  host.respond('ui/initialize', { hostInfo: { name: 'Test Host', version: '1' }, hostContext })
  await flush()
  const projectsPayload = projects ?? { items, selectedRoot: null }
  {
    const pending = host.sent.filter((message) => message.method === 'tools/call'
      && message.params?.name === 'panel_projects' && !answered.has(message.id))
    const message = pending[0]
    assert.ok(message, 'the project list is requested once the handshake lands')
    answered.add(message.id)
    host.deliver({ jsonrpc: '2.0', id: message.id, result: { structuredContent: projectsPayload } })
  }
  await flush()

  const pendingTool = (name) => host.sent.filter((message) => message.method === 'tools/call'
    && message.params?.name === name && !answered.has(message.id))
  const pendingSnapshots = () => pendingTool('panel_snapshot')
  const answerOne = (message, body) => {
    answered.add(message.id)
    host.deliver({ jsonrpc: '2.0', id: message.id, result: body })
  }
  const snapshotBody = (message) => {
    const workspaceId = message.params.arguments.workspaceId
    const item = runtime.workspaces.getSnapshot().items.find((item) => item.workspaceId === workspaceId)
    return { structuredContent: { workspaceId, frame: frameOf(item?.path ?? '/' + workspaceId) } }
  }
  return {
    runtime, host, schedule, applied, mounts, unmounts, statuses, visible,
    snapshotCalls: () => host.sent.filter((message) => message.params?.name === 'panel_snapshot'),
    answerTool(name, args, result) {
      const message = pendingTool(name)[0]
      assert.ok(message, `a pending ${name} call to answer`)
      assert.deepEqual(JSON.parse(JSON.stringify(message.params.arguments)), args)
      assert.equal(message.params._meta, undefined, 'tool calls carry no invented origin')
      answerOne(message, result)
    },
    answerSnapshot(which = null) {
      const pending = pendingSnapshots()
      const picked = which === null ? pending : [pending[which]].filter(Boolean)
      assert.ok(picked.length > 0, 'a pending panel_snapshot call to answer')
      for (const message of picked) answerOne(message, snapshotBody(message))
      return picked.length
    },
    failSnapshot(text, which = 0) {
      const pending = pendingSnapshots()
      const message = pending[which]
      assert.ok(message, 'a pending panel_snapshot call to fail')
      answerOne(message, { content: [{ type: 'text', text }], isError: true })
    },
  }
}

/* ---- tests ---- */

test('handshake mounts a writable Codex seat with no ledger reads when no projects exist', async () => {
  const rig = await boot({ items: [] })
  const { runtime, host, mounts, applied, statuses } = rig

  const init = host.sent.find((message) => message.method === 'ui/initialize')
  assert.ok(init, 'ui/initialize is sent')
  assert.equal(init.params.protocolVersion, '2026-01-26')
  assert.equal(init.params.appInfo.name, 'SuperWorker Panel')
  assert.equal(init.params._meta, undefined, 'the page never invents request origin')
  const notice = host.sent.find((message) => message.method === 'ui/notifications/initialized')
  assert.ok(notice && notice.id === undefined, 'the initialized notification carries no id')
  assert.deepEqual(applied, [{ theme: 'dark', locale: 'zh-CN' }], 'the host context reaches the DOM side once')

  assert.equal(mounts.length, 1, 'the panel mounts once, right after the project list')
  const props = mounts[0]
  assert.equal(props.host, 'codex')
  assert.equal(props.readonly, false)
  assert.equal(props.includeGlobalSettings, true)
  assert.equal(props.openSession, undefined, 'existing-session navigation is absent')
  assert.equal(props.sessionId, undefined, 'no item claims the source chat, so no session identity')
  assert.equal(props.container.id, 'superworker-root')
  assert.equal(typeof props.port.watch, 'function')
  assert.equal(typeof props.prefs.write, 'function')
  assert.equal(typeof props.workspaces.subscribe, 'function')
  assert.ok(statuses.includes(null), 'the pre-mount status clears when the project list lands')

  assert.equal(rig.snapshotCalls().length, 0)

  // The empty-selection guard: even a forced watch on an empty root reads nothing.
  const seen = []
  const off = props.port.watch('', '', (frame) => seen.push(frame))
  await flush()
  assert.equal(rig.snapshotCalls().length, 0)
  assert.equal(seen.length, 1, 'the guard answers a refusal instead of guessing a directory')
  assert.equal(seen[0].reading, null)
  assert.match(seen[0].failure.detail, /unknown workspace/)
  off()

  runtime.destroy()
})

test('the real session identity is mounted only when exactly one item claims the source chat', async () => {
  assert.equal(VIEW.sessionIdOf(PRESELECT_ITEMS), 'thread-9')
  assert.equal(VIEW.sessionIdOf(GLOBAL_ITEMS), undefined, 'global seat: no identity')
  assert.equal(VIEW.sessionIdOf([{ workspaceId: 'w1', path: '/one', sessionIds: ['a', 'b'] }]), undefined, 'a row naming two ids is ambiguous')
  assert.equal(VIEW.sessionIdOf([
    { workspaceId: 'w1', path: '/one', sessionIds: ['a'] },
    { workspaceId: 'w2', path: '/two', sessionIds: ['b'] },
  ]), undefined, 'two rows claiming the chat are ambiguous')
  assert.equal(VIEW.sessionIdOf([{ workspaceId: 'w1', path: '/one', sessionIds: [''] }]), undefined, 'an empty id is no identity')
  assert.equal(VIEW.sessionIdOf([]), undefined, 'no projects, no identity')

  const rig = await boot({ items: PRESELECT_ITEMS })
  assert.equal(rig.mounts[0].sessionId, 'thread-9', 'the mount carries the one real identity')
  assert.equal(rig.snapshotCalls().length, 1, 'the preselected workspace is read at once')
  rig.answerSnapshot()
  await flush()
  rig.runtime.destroy()
})

test('a snapshot read maps the picked root to its workspaceId and pushes the frame verbatim', async () => {
  const rig = await boot()
  const { runtime, host } = rig
  const props = rig.mounts[0]
  const seen = []
  props.port.watch('', '/two', (frame) => seen.push(frame))
  await flush()
  const calls = rig.snapshotCalls()
  assert.equal(calls.length, 1)
  assert.equal(JSON.stringify(calls[0].params.arguments), JSON.stringify({ workspaceId: 'w2' }), 'the picked root maps to its workspaceId')
  assert.equal(calls[0].params._meta, undefined, 'tool calls carry no invented origin')

  const frame = frameOf('/two')
  const pending = host.calls('tools/call').at(-1)
  const activity = [{ row: { id: 'worker', running: true }, events: [{ type: 'session/start' }] }]
  host.deliver({ jsonrpc: '2.0', id: pending.id, result: { structuredContent: { workspaceId: 'w2', frame, activity } } })
  await flush()
  assert.deepEqual(seen, [frame], 'the frame passes through untouched')
  assert.equal(props.sessions.byId.worker.running, true)
  assert.equal(props.windows.getSnapshot().worker, activity[0].events)
  props.port.watch('', '/one', () => {})
  assert.equal(props.sessions.ids.length, 0, 'switching drops the old worker even before the new frame')
  assert.equal(props.windows.getSnapshot().worker, undefined)
  runtime.destroy()
})

test('a workspace switch drops the previous project late success and late refusal', async () => {
  const rig = await boot()
  const { runtime } = rig
  const props = rig.mounts[0]
  const one = []
  const two = []
  const three = []

  // The next subscription starts before the old one is disposed.
  const offOne = props.port.watch('', '/one', (frame) => one.push(frame))
  await flush()
  assert.equal(rig.snapshotCalls().length, 1)
  props.port.watch('', '/two', (frame) => two.push(frame))
  offOne() // late cleanup of the old channel must leave its replacement alone
  await flush()
  assert.equal(rig.snapshotCalls().length, 2)

  rig.answerSnapshot(1) // answer only the newest call
  await flush()
  assert.deepEqual(one, [], 'the new frame stays on its own subscription')
  assert.equal(two.length, 1)
  assert.equal(two[0].workspaceRoot, '/two', 'the new workspace drew its own frame')

  // Return to /one with the original /one read and a second /two read still pending.
  runtime.requestRefresh()
  props.port.watch('', '/one', (frame) => three.push(frame))
  await flush()
  rig.answerSnapshot(1) // the switched-away /two succeeds
  await flush()
  assert.equal(two.length, 1, 'the late success never redraws the old project')
  assert.deepEqual(three, [], 'nor does it land on the current project')
  rig.failSnapshot('workspace offline', 0) // the original /one subscription
  await flush()
  assert.deepEqual(one, [], 'the late refusal never draws on the old subscription')
  assert.deepEqual(three, [], 'the new subscription to the same root ignores it too')
  rig.answerSnapshot()
  await flush()
  assert.equal(three.length, 1, 'the current read is untouched by the stale refusal')
  assert.equal(three[0].workspaceRoot, '/one', 'the current workspace still receives its own frame')
  runtime.destroy()
})

test('discovering the first workspace supplies a default to the already open panel', async () => {
  const rig = await boot({ items: [] })
  const { runtime, schedule } = rig
  assert.equal(runtime.workspaces.getSnapshot().defaultWorkspaceId, undefined)
  await schedule.advance(5000)
  const added = { workspaceId: 'w3', title: 'Three', path: '/three', sessionIds: [] }
  rig.answerTool('panel_projects', {}, { structuredContent: { items: [added] } })
  await flush()
  assert.equal(runtime.workspaces.getSnapshot().defaultWorkspaceId, 'w3')
  assert.equal(schedule.count(), 1)
  runtime.destroy()
  assert.equal(schedule.count(), 0)
})

test('manual, focus, restore and timer requests merge into one read and one queued follow-up', async () => {
  const rig = await boot({ refreshIntervalMs: 5000, callTimeoutMs: 3600000 })
  const { runtime, schedule, visible } = rig
  const seen = []
  rig.mounts[0].port.watch('', '/one', (frame) => seen.push(frame))
  await flush()

  runtime.requestRefresh() // manual
  runtime.requestRefresh() // manual again
  runtime.visibilityChanged() // restore while already visible
  await schedule.advance(60000) // many timer beats while the read is out
  const snapshots = () => rig.snapshotCalls().length
  assert.equal(snapshots(), 1, 'no parallel read while one is out')

  rig.answerSnapshot()
  await flush()
  assert.ok(seen.length >= 1, 'the frame reached the panel')
  assert.equal(snapshots(), 2, 'exactly one merged follow-up ran after the read settled')

  rig.answerSnapshot()
  await flush()
  await schedule.advance(60000)
  assert.equal(snapshots(), 3, 'after the follow-up the beat continues at its own pace')
  assert.ok(seen.length >= 2, 'each settled read reached the panel')
  visible.value = false
  runtime.destroy()
})

test('hiding stops the beat and spends nothing; restoring re-reads once and re-arms', async () => {
  const rig = await boot({ refreshIntervalMs: 5000 })
  const { runtime, schedule, visible } = rig
  rig.mounts[0].port.watch('', '/one', () => {})
  await flush()
  rig.answerSnapshot()
  await flush()
  const snapshots = () => rig.snapshotCalls().length
  const baseline = snapshots()
  assert.equal(schedule.count(), 1, 'only the refresh beat is armed while visible')

  visible.value = false
  runtime.visibilityChanged()
  assert.equal(schedule.count(), 0, 'hiding cancels the timer outright')
  runtime.requestRefresh() // manual while hidden: remembered, not spent
  await schedule.advance(600000)
  assert.equal(snapshots(), baseline, 'nothing is read while the panel is hidden')

  visible.value = true
  runtime.visibilityChanged()
  await flush()
  assert.equal(snapshots(), baseline + 1, 'restoring reads exactly once')
  rig.answerSnapshot()
  await flush()
  assert.equal(schedule.count(), 1, 'with the read settled, only the beat is armed again')
  runtime.destroy()
})

test('a timed-out read surfaces a recoverable refusal and ignores the late answer', async () => {
  const rig = await boot({ callTimeoutMs: 50, refreshIntervalMs: 3600000 })
  const { runtime, schedule } = rig
  const seen = []
  rig.mounts[0].port.watch('', '/one', (frame) => seen.push(frame))
  await flush()

  await schedule.advance(50)
  assert.equal(seen.length, 1, 'the timeout became a refusal the panel can show')
  assert.equal(seen[0].reading, null)
  assert.match(seen[0].failure.detail, /timed out/)
  assert.equal(rig.snapshotCalls().length, 1)

  rig.answerSnapshot() // the host answers after the timeout: nobody is waiting on that id
  await flush()
  assert.equal(seen.length, 1, 'the late answer is ignored')
  assert.equal(rig.snapshotCalls().length, 1)

  await schedule.advance(3599999) // the beat fires just before the next read's own timeout could
  rig.answerSnapshot()
  await flush()
  assert.equal(seen.length, 2, 'the next read recovers')
  assert.equal(seen[1].reading.state, 'records')
  runtime.destroy()
})

test('a failed tool call surfaces the tool own words and the beat retries through it', async () => {
  const rig = await boot({ refreshIntervalMs: 1000 })
  const { runtime, schedule } = rig
  const seen = []
  rig.mounts[0].port.watch('', '/one', (frame) => seen.push(frame))
  await flush()
  rig.failSnapshot('workspace offline')
  await flush()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].reading, null)
  assert.equal(seen[0].failure.detail, 'workspace offline')

  await schedule.advance(1000)
  rig.answerSnapshot()
  await flush()
  assert.equal(seen.at(-1).reading.state, 'records', 'the retry after the failure recovers the frame')
  runtime.destroy()
})

test('the host context flips theme and language without a remount', async () => {
  const rig = await boot()
  const { runtime, applied, mounts } = rig
  const locale = runtime.locale
  const words = []
  locale.subscribe(() => words.push(locale.getSnapshot().active))
  assert.equal(locale.getSnapshot().active, 'zh', 'zh-CN starts the bundled zh table')
  assert.equal(locale.getSnapshot().t('panel.no-workspace'), UI.WORD_TABLES.zh['panel.no-workspace'])

  runtime.receive({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light', locale: 'en-US' } })
  await flush()
  assert.equal(applied.at(-1).theme, 'light', 'the DOM side saw the light theme')
  assert.deepEqual(words, ['en'], 'the locale subscribers were told exactly once')
  assert.equal(locale.getSnapshot().t('panel.no-workspace'), UI.WORD_TABLES.en['panel.no-workspace'])
  assert.equal(mounts.length, 1, 'no remount: the same panel redrew its words')

  runtime.receive({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light', locale: 'zh-TW' } })
  await flush()
  assert.equal(locale.getSnapshot().active, 'zh', 'any zh word reads as zh')
  runtime.destroy()
})

test('project operations use the explicit workspace and preserve native replies', async () => {
  const rig = await boot({ items: PRESELECT_ITEMS })
  rig.answerSnapshot()
  const props = rig.mounts[0]
  const { port, sessionId } = props
  const reading = { ok: true, entries: {}, routes: [{ host: 'codex', model: 'luna' }] }
  const events = [{ cycle: 'c1', plugin: 'test-plugin' }]
  const refusal = { ok: false, code: 'tool-refused', detail: 'host rejected the retry' }
  const opened = { ok: true, text: '', session: 'opened-thread' }
  const args = (action, ...args) => ({ workspaceId: 'w2', action, args })
  const value = (value) => ({ structuredContent: { value } })

  const config = port.readLineConfig(sessionId, '/two', 'c1')
  rig.answerTool('panel_query', args('readLineConfig', 'c1'), value(reading))
  assert.equal(await config, reading)

  const pluginEvents = port.readPluginEvents(sessionId, '/two')
  rig.answerTool('panel_query', args('readPluginEvents'), value(events))
  assert.equal(await pluginEvents, events)

  const archive = port.write('archive', sessionId, '/two', 'i1')
  const archived = { ok: true, text: 'Archived i1' }
  rig.answerTool('panel_action', args('write', 'archive', 'i1'), value(archived))
  assert.equal(await archive, archived)

  const dismiss = port.dismissPluginEvent(sessionId, '/two', 'c1', 'test-plugin')
  rig.answerTool('panel_action', args('dismissPluginEvent', 'c1', 'test-plugin'), value({ ok: true, text: '' }))
  assert.equal((await dismiss).ok, true)

  const dispatch = port.openNodeSession(sessionId, '/two', 'c1', 'n1')
  rig.answerTool('panel_action', args('openNodeSession', 'c1', 'n1'), value(opened))
  assert.equal(await dispatch, opened)

  const retry = port.retryNode(sessionId, '/two', 'c1', 'n1')
  rig.answerTool('panel_action', args('retryNode', 'c1', 'n1'), value(refusal))
  assert.equal(await retry, refusal)
  rig.runtime.destroy()
})

test('machine settings and the model roster work with no picked workspace', async () => {
  const rig = await boot({ items: [] })
  const { port } = rig.mounts[0]
  const args = (action, ...args) => ({ workspaceId: '', action, args })
  const value = (value) => ({ structuredContent: { value } })

  const config = port.readGlobalConfig('', '')
  const reading = { ok: true, entries: {}, routes: [] }
  rig.answerTool('panel_query', args('readGlobalConfig'), value(reading))
  assert.equal(await config, reading)

  const roster = port.readRosterModels('', '', 'codex')
  const models = { ok: true, models: [{ model: 'luna' }] }
  rig.answerTool('panel_query', args('readRosterModels', 'codex'), value(models))
  assert.equal(await roster, models)

  const unset = port.unsetGlobalConfig('', '', 'parallel')
  rig.answerTool('panel_action', args('unsetGlobalConfig', 'parallel'), value({ ok: true, text: '' }))
  assert.equal((await unset).ok, true)

  const policy = port.setRosterPolicy('', '', '')
  rig.answerTool('panel_action', args('setRosterPolicy', ''), value({ ok: true, text: '' }))
  assert.equal((await policy).ok, true)
  assert.equal(rig.snapshotCalls().length, 0)
  rig.runtime.destroy()
})

test('workspace guards and host errors reach the shared refusal paths without retrying writes', async () => {
  const rig = await boot()
  const { runtime, host } = rig
  const port = rig.mounts[0].port
  const before = host.sent.length
  await assert.rejects(port.readConfig('', '/unlisted'), /unknown workspace/)
  assert.equal((await port.addSpark('', '', 'title', '')).ok, false)
  assert.equal(host.sent.length, before, 'no request left the page for an unselected workspace')

  const error = { isError: true, content: [{ type: 'text', text: 'workspace offline' }] }
  const reading = port.readNodeConfig('', '/one', 'n1')
  rig.answerTool('panel_query', { workspaceId: 'w1', action: 'readNodeConfig', args: ['n1'] }, error)
  await assert.rejects(reading, /workspace offline/)

  const consult = port.consultRoute('', '/one')
  await rig.schedule.advance(10000)
  rig.answerTool('panel_action', { workspaceId: 'w1', action: 'consultRoute', args: [] }, error)
  const outcome = await consult
  assert.equal(outcome.ok, false)
  assert.equal(outcome.detail, 'workspace offline', 'a dispatch can take longer than a read deadline')
  assert.equal(host.sent.filter(m => m.params?.name === 'panel_action').length, 1, 'the write was sent once')

  const advance = port.advanceCycle('', '/two', 'c1')
  rig.answerTool('panel_action', { workspaceId: 'w2', action: 'advanceCycle', args: ['c1'] }, {
    structuredContent: { value: { ok: true, detail: 'missing text' } },
  })
  assert.equal((await advance).code, 'unparsable-answer')
  runtime.destroy()
})

test('ui/resource-teardown answers, unmounts, and leaves no timer, subscription or request', async () => {
  const rig = await boot({ refreshIntervalMs: 1000 })
  const { runtime, host, schedule, unmounts } = rig
  const seen = []
  rig.mounts[0].port.watch('', '/one', (frame) => seen.push(frame))
  await flush()
  rig.answerSnapshot()
  await flush()
  assert.equal(seen.length, 1, 'the read settles before the page goes away')
  assert.equal(schedule.count(), 1, 'only the beat is armed before teardown')

  runtime.receive({ jsonrpc: '2.0', id: 'td-1', method: 'ui/resource-teardown', params: {} })
  await flush()
  const ack = host.sent.find((message) => message.id === 'td-1')
  assert.ok(ack && ack.result && Object.keys(ack.result).length === 0, 'the teardown request is acknowledged')
  assert.deepEqual(unmounts, ['unmount'], 'the panel is taken off the page')
  assert.equal(schedule.count(), 0, 'no timer survives')
  assert.equal(host.off, true, 'the transport subscription is gone')
  assert.equal(runtime.closed, true)

  const after = host.sent.length
  runtime.requestRefresh()
  runtime.receive({ jsonrpc: '2.0', id: 'late', result: {} }) // a response nobody is waiting for
  runtime.receive('garbage')
  await schedule.advance(600000)
  assert.equal(host.sent.length, after, 'no request is sent after teardown')
  assert.equal(seen.length, 1, 'no frame arrives after teardown')

  runtime.destroy()
  assert.deepEqual(unmounts, ['unmount'], 'destroy is idempotent')
})

test('teardown cancels current timeouts and sends no query that was waiting for prefs', async () => {
  const rig = await boot({ callTimeoutMs: 50 })
  const { runtime, host, schedule } = rig
  rig.mounts[0].port.watch('', '/one', () => {})
  const pref = runtime.prefs.write('mapStyle', 'plain')
  const query = assert.rejects(runtime.port.readGlobalConfig('', ''), /destroyed/)
  const action = runtime.port.advanceCycle('', '/one', 'c1')
  await flush()
  const before = host.sent.length
  runtime.destroy()
  assert.equal(schedule.count(), 0, 'the pending call timeout went with the page')
  assert.equal(await pref, false)
  assert.equal((await action).detail, 'destroyed')
  await query
  await schedule.advance(100000)
  assert.equal(host.sent.length, before)
  runtime.destroy()
})

test('preferences hydrate and persist through the host, and refused writes preserve the saved value', async () => {
  const pinnedTabs = ['spark', ...UI.DEFAULT_PREFS.pinned]
  const stored = { pinnedTabs, guideVersions: { core: 2 } }
  const rig = await boot({ projects: { items: GLOBAL_ITEMS, selectedRoot: null, prefs: stored } })
  const { runtime } = rig
  const prefs = runtime.prefs
  const first = prefs.getSnapshot()
  assert.equal(prefs.getSnapshot(), first, 'an unchanged read hands back the same snapshot')
  assert.equal(first.status, 'ready')
  assert.equal(first.settled, true)
  assert.equal(first.writable, true)
  assert.equal(first.prefs.mapStyle, UI.DEFAULT_PREFS.mapStyle, 'factory defaults ride the synced bundle')
  assert.equal(first.prefs.pinned, pinnedTabs, 'the stored preference field maps to the snapshot field')
  assert.equal(first.prefs.guideVersions.core, 2, 'the prior guide dismissal reaches the first render')
  const told = []
  prefs.subscribe(() => told.push(prefs.getSnapshot().prefs.mapStyle))
  const change = prefs.write('mapStyle', 'plain')
  assert.equal(prefs.getSnapshot(), first, 'the committed value leads until the host replies')
  rig.answerTool('panel_prefs', { patch: { mapStyle: 'plain' } }, {
    structuredContent: { prefs: { ...stored, mapStyle: 'plain' } },
  })
  assert.equal(await change, true)
  assert.deepEqual(told, ['plain'], 'the change is announced')

  const refused = prefs.write('mapStyle', 'flow')
  rig.answerTool('panel_prefs', { patch: { mapStyle: 'flow' } }, {
    isError: true, content: [{ type: 'text', text: 'could not save preferences' }],
  })
  assert.equal(await refused, false)
  assert.equal(prefs.getSnapshot().refused, true)
  assert.equal(prefs.getSnapshot().prefs.mapStyle, 'plain')
  runtime.destroy()
})

test('machine config waits for submitted prefs and the latest acknowledged prefs reach the panel', async () => {
  const rig = await boot()
  const { runtime, host } = rig
  const disabledPlugins = ['test-plugin']
  const first = runtime.prefs.write('disabledPlugins', disabledPlugins)
  const second = runtime.prefs.write('mapStyle', 'plain')
  const reading = runtime.port.readGlobalConfig('', '')
  assert.equal(host.sent.filter((message) => message.params?.name === 'panel_prefs').length, 2)
  assert.ok(!host.sent.some((message) => message.params?.name === 'panel_query'))
  rig.answerTool('panel_prefs', { patch: { disabledPlugins } }, { structuredContent: { prefs: { disabledPlugins } } })
  assert.equal(await first, true)
  assert.ok(!host.sent.some((message) => message.params?.name === 'panel_query'))
  rig.answerTool('panel_prefs', { patch: { mapStyle: 'plain' } }, {
    structuredContent: { prefs: { disabledPlugins, mapStyle: 'plain' } },
  })
  assert.equal(await second, true)
  const config = { ok: true, entries: {} }
  rig.answerTool('panel_query', { workspaceId: '', action: 'readGlobalConfig', args: [] }, { structuredContent: { value: config } })
  assert.equal(await reading, config)
  assert.equal(runtime.prefs.getSnapshot().prefs.mapStyle, 'plain')
  runtime.destroy()
})

test('live snapshots retain the source chat and update the default if the remembered project is removed', async () => {
  const rig = await boot({ projects: { items: PRESELECT_ITEMS, prefs: { lastWorkspaceId: 'w2' } } })
  const { runtime } = rig
  const workspaces = runtime.workspaces
  const listBefore = workspaces.getSnapshot()
  assert.equal(listBefore.defaultWorkspaceId, 'w2')
  assert.equal(rig.snapshotCalls()[0].params.arguments.workspaceId, 'w1', 'the source chat workspace prevails')
  const respond = (workspaceId, items) => rig.answerTool('panel_snapshot', { workspaceId }, {
    structuredContent: { workspaceId, items, frame: frameOf(items.find(it => it.workspaceId === workspaceId).path) },
  })
  respond('w1', structuredClone(GLOBAL_ITEMS))
  await flush()
  assert.equal(workspaces.getSnapshot(), listBefore, 'an unchanged list does not churn the panel')
  runtime.port.watch('thread-9', '/two', () => {})
  const fresh = [...GLOBAL_ITEMS, { workspaceId: 'w3', title: 'Three', path: '/three', sessionIds: [] }]
  respond('w2', fresh)
  await flush()
  assert.equal(workspaces.getSnapshot().items.length, 3)
  assert.equal(workspaces.getSnapshot().defaultWorkspaceId, 'w2')
  assert.equal(VIEW.sessionIdOf(workspaces.getSnapshot().items), 'thread-9')
  await rig.schedule.advance(5000)
  rig.answerTool('panel_snapshot', { workspaceId: 'w2' }, {
    isError: true, content: [{ type: 'text', text: 'removed' }], structuredContent: { items: [fresh[2]] },
  })
  await flush()
  assert.deepEqual(Array.from(workspaces.getSnapshot().items, it => it.path), ['/three'])
  assert.equal(workspaces.getSnapshot().defaultWorkspaceId, 'w3')
  assert.equal(rig.mounts.length, 1)
  runtime.destroy()
})

test('a broken project list still mounts the global empty seat with a clear state', async () => {
  const rig = await boot({ projects: { items: 'not-a-list', selectedRoot: null } })
  const { runtime, mounts, statuses } = rig
  assert.equal(mounts.length, 1, 'the panel mounts even when the list is not a list')
  assert.equal(mounts[0].sessionId, undefined)
  assert.deepEqual(statuses, [null], 'no fatal status: the panel itself says the selection is empty')
  runtime.destroy()
})
