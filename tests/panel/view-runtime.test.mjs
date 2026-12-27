// P10-B view runtime invariants, proven against the exact page script the browser runs. The
// script is loaded DOM-free in a vm sandbox and driven with a scripted JSON-RPC host, a manual
// clock and a mount recorder: the MCP Apps handshake, the preselect contract over
// `panel_projects` items, the explicit-pick-only snapshot reads, merged manual/focus/restore
// refreshes, stale answers dropped on a workspace switch, timeouts that recover, failure retries,
// theme/language context switches, read-only refusals, and a teardown that leaves no timer,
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
      // Mimic the real panel's first channel: with a session identity its own workspace is read
      // at once; without one nothing is read before the reader picks a workspace.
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

  const pendingSnapshots = () => host.sent.filter((message) => message.method === 'tools/call'
    && message.params?.name === 'panel_snapshot' && !answered.has(message.id))
  const answerOne = (message, body) => {
    answered.add(message.id)
    host.deliver({ jsonrpc: '2.0', id: message.id, result: body })
  }
  const snapshotBody = (message) => {
    const workspaceId = message.params.arguments.workspaceId
    const frame = frameOf(workspaceId === 'w1' ? '/one' : workspaceId === 'w2' ? '/two' : '/' + workspaceId)
    return { structuredContent: { workspaceId, frame } }
  }
  return {
    runtime, host, schedule, applied, mounts, unmounts, statuses, visible,
    snapshotCalls: () => host.sent.filter((message) => message.params?.name === 'panel_snapshot'),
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

test('handshake mounts the read-only Codex seat and reads nothing before an explicit pick', async () => {
  const rig = await boot()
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
  assert.equal(props.readonly, true)
  assert.equal(props.includeGlobalSettings, false)
  assert.equal(props.sessionId, undefined, 'no item claims the source chat, so no session identity')
  assert.equal(props.container.id, 'superworker-root')
  assert.equal(typeof props.port.watch, 'function')
  assert.equal(typeof props.prefs.write, 'function')
  assert.equal(typeof props.workspaces.subscribe, 'function')
  assert.ok(statuses.includes(null), 'the pre-mount status clears when the project list lands')

  assert.equal(rig.snapshotCalls().length, 0, 'nothing is read before the reader picks a workspace')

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
  host.deliver({ jsonrpc: '2.0', id: pending.id, result: { structuredContent: { workspaceId: 'w2', frame } } })
  await flush()
  assert.deepEqual(seen, [frame], 'the frame passes through untouched')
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

test('clearing the workspace stops refreshes even with a queued read and a pending answer', async () => {
  const rig = await boot()
  const { runtime, schedule } = rig
  const off = runtime.port.watch('', '/one', () => assert.fail('cleared workspace received a frame'))
  runtime.requestRefresh()
  off()
  rig.answerSnapshot()
  await flush()
  runtime.requestRefresh()
  runtime.visibilityChanged()
  await schedule.advance(15000)
  assert.equal(rig.snapshotCalls().length, 1)
  assert.equal(schedule.count(), 0)
  runtime.destroy()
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

test('every write, door and config read refuses without sending anything', async () => {
  const rig = await boot()
  const { runtime, host } = rig
  const port = rig.mounts[0].port
  const before = host.sent.length
  // Objects are built on the page's side of the vm boundary: compare by their JSON shape.
  const refusal = JSON.stringify({ ok: false, code: 'tool-refused', detail: 'read-only' })
  assert.equal(JSON.stringify(await port.write('archive', '', '/one', 'i1')), refusal)
  assert.equal(JSON.stringify(await port.say('', '/one', 'text', 'scope', 'c1')), refusal)
  assert.equal(JSON.stringify(await port.openNodeSession('', '/one', 'c1', 'n1')), refusal)
  assert.equal(JSON.stringify(await port.consultRoute('', '/one')), refusal)
  assert.equal(JSON.stringify(await port.advanceCycle('', '/one', 'c1')), refusal)
  assert.equal(await port.readConfig('', '/one'), null)
  assert.equal(await port.readGlobalConfig('', '/one'), null)
  assert.equal((await port.readPluginEvents('', '/one')).length, 0)
  assert.equal(host.sent.length, before, 'not one request left the page for these')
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

test('an in-flight call that dies with the page never fires its timeout', async () => {
  const rig = await boot({ callTimeoutMs: 50 })
  const { runtime, schedule } = rig
  rig.mounts[0].port.watch('', '/one', () => {})
  await flush()
  runtime.destroy()
  assert.equal(schedule.count(), 0, 'the pending call timeout went with the page')
  await schedule.advance(100000)
  runtime.destroy()
})

test('the mount seams hold their identities: stable prefs snapshot, live workspace list', async () => {
  const rig = await boot()
  const { runtime } = rig
  const prefs = runtime.prefs
  const first = prefs.getSnapshot()
  assert.equal(prefs.getSnapshot(), first, 'an unchanged read hands back the same snapshot')
  assert.equal(first.status, 'ready')
  assert.equal(first.settled, true)
  assert.equal(first.writable, true)
  assert.equal(first.prefs.mapStyle, UI.DEFAULT_PREFS.mapStyle, 'factory defaults ride the synced bundle')
  const told = []
  prefs.subscribe(() => told.push(prefs.getSnapshot().prefs.mapStyle))
  await prefs.write('mapStyle', 'plain')
  assert.deepEqual(told, ['plain'], 'the change is announced')
  assert.equal(prefs.getSnapshot().prefs.mapStyle, 'plain', 'the display preference lives in memory only')

  const workspaces = runtime.workspaces
  const listBefore = workspaces.getSnapshot()
  workspaces.setItems(GLOBAL_ITEMS)
  assert.equal(workspaces.getSnapshot(), listBefore, 'an unchanged list does not churn the panel')
  const fresh = [{ workspaceId: 'w3', title: 'Three', path: '/three', sessionIds: [] }]
  const toldList = []
  workspaces.subscribe(() => toldList.push(workspaces.getSnapshot().items.length))
  workspaces.setItems(fresh)
  assert.deepEqual(toldList, [1], 'a new list reaches the picker live')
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
