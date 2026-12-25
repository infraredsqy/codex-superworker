/**
 * native-compat 快档测试（纯进程内，无子进程、无网络、无真实 CLI；秒级完成）。
 *
 * 用途：锁定实验判定库的不变量——三态判定永不允许「仅凭进程启动或空工具清单宣称恢复」，
 * 工作区档案应答的核验口径与 dispatch.mjs 同一不变量集，审批裁决核只裁本实验标记，
 * 以及会话库客户端对服务端发起请求的 -32601 自动应答基线（S2b 干扰读数的解释依据）。
 *
 *   node --test --test-force-exit experiments/native-compat/native-compat.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  STATE, classifyApprovalOutcome, classifyInstall, classifyLegacySandboxAnswer,
  classifyManifest, classifyRegistrationActiveInSharedMode, classifyToolsListing,
  createApprovalGate, evaluateWorkspaceStartAnswer,
} from './native-compat-lib.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'

const WS = resolve(tmpdir(), 'nc-fake-workspace')

/* ---------------- 三态判定：可列层 ---------------- */

test('tools/list refused naming the desktop channel reads unavailable and keeps the channel name', () => {
  const verdict = classifyToolsListing({ initializeOk: true, listingError: 'CODEX_APP_TOOLS_PIPE_PATH is not set: no desktop connection channel', listing: null })
  assert.equal(verdict.state, STATE.UNAVAILABLE)
  assert.equal(verdict.desktopChannelRefused, true)
  assert.match(verdict.reason, /CODEX_APP_TOOLS_PIPE_PATH/)
})

test('an initialize success alone never verifies the tool surface; an empty list never passes either', () => {
  const startupOnly = classifyToolsListing({ initializeOk: true, listingError: null, listing: undefined })
  assert.equal(startupOnly.state, STATE.UNKNOWN)
  const emptyList = classifyToolsListing({ initializeOk: true, listingError: null, listing: { tools: [] } })
  assert.equal(emptyList.state, STATE.UNAVAILABLE)
  assert.match(emptyList.reason, /empty list/)
  const startupAlone = classifyToolsListing({ initializeOk: true, listingError: null, listing: null })
  assert.equal(startupAlone.state, STATE.UNKNOWN)
})

test('a nonempty inventory outside the desktop would be a verified change; failures stay unknown', () => {
  const listed = classifyToolsListing({ initializeOk: true, listingError: null, listing: { tools: [{ name: 'create_thread' }] } })
  assert.equal(listed.state, STATE.VERIFIED)
  assert.equal(listed.toolCount, 1)
  const failed = classifyToolsListing({ initializeOk: false, listingError: null, listing: null, error: 'stdio entry exited early' })
  assert.equal(failed.state, STATE.UNKNOWN)
})

/* ---------------- 三态判定：安装与注册 ---------------- */

test('install layer: no cache is unavailable, a half cache stays unknown, a full cache verifies', () => {
  assert.equal(classifyInstall({ dirFound: false }).state, STATE.UNAVAILABLE)
  assert.equal(classifyInstall({ dirFound: true, version: '1.0', serverFileExists: false, manifestReadable: false }).state, STATE.UNKNOWN)
  const full = classifyInstall({ dirFound: true, version: '1.0', serverFileExists: true, manifestReadable: true })
  assert.equal(full.state, STATE.VERIFIED)
})

test('manifest registration: the disabled default and the desktop pipe requirement are read as facts', () => {
  const reading = classifyManifest({
    mcpServers: {
      codex_app: {
        enabled: false,
        default_tools_approval_mode: 'approve',
        env: { CODEX_MCP_PARENT_BINDING_ID: 'app-tools-v1' },
        env_vars: ['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_APP_TOOLS_CALLER_HOST_ID'],
        tools: { create_thread: { approval_mode: 'prompt' }, set_thread_speed: { approval_mode: 'prompt' } },
      },
    },
  })
  assert.equal(reading.state, STATE.VERIFIED)
  assert.equal(reading.enabledDefault, false)
  assert.equal(reading.requiresDesktopPipeEnv, true)
  assert.equal(reading.requiresCallerHostId, true)
  assert.equal(reading.parentBindingId, 'app-tools-v1')
  assert.deepEqual(reading.promptTools.sort(), ['create_thread', 'set_thread_speed'])
})

/* ---------------- 共享形态注册生效判定（探针 JSON registrationActiveInSharedMode 的不变量） ---------------- */

test('registrationActiveInSharedMode: false exactly when manifest facts prove shared-mode inactivity, and never true offline', () => {
  const manifestOf = (server) => ({ mcpServers: { codex_app: server } })
  // 本机读数形状：默认关闭 → 共享形态注册不生效（防止 verified 被误读成「已注册可用」的落点）。
  const disabled = classifyManifest(manifestOf({
    enabled: false,
    env_vars: ['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_APP_TOOLS_CALLER_HOST_ID'],
    tools: { create_thread: { approval_mode: 'prompt' } },
  }))
  assert.equal(disabled.state, STATE.VERIFIED)
  assert.equal(classifyRegistrationActiveInSharedMode(disabled), false)
  // 默认开启但要求桌面注入通道：共享形态拿不到该环境变量，注册仍被证明不生效。
  const desktopGated = classifyManifest(manifestOf({ enabled: true, env_vars: ['CODEX_APP_TOOLS_PIPE_PATH'], tools: {} }))
  assert.equal(classifyRegistrationActiveInSharedMode(desktopGated), false)
  // manifest 事实不决定生效与否（默认开启且无需桌面通道）：只允许 null——离线事实永远给不出 true。
  const undecided = classifyManifest(manifestOf({ enabled: true, env_vars: [], tools: {} }))
  assert.equal(classifyRegistrationActiveInSharedMode(undecided), null)
  // manifest 不可读（unknown）：禁止下任何结论。
  assert.equal(classifyRegistrationActiveInSharedMode({ state: STATE.UNKNOWN, reason: 'manifest is not an object' }), null)
  assert.equal(classifyRegistrationActiveInSharedMode(null), null)
})

/* ---------------- 工作区档案应答核验 ---------------- */

test(':workspace answer confirmed only in full; every dispatch.test.mjs mismatch shape refuses', () => {
  const confirmed = {
    activePermissionProfile: { id: ':workspace' },
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [WS] },
  }
  assert.equal(evaluateWorkspaceStartAnswer(confirmed, WS).verdict, 'confirmed')
  // 空的额外可写根与产品门同口径：workspaceWrite 的 cwd 沙箱照常生效，判 confirmed。
  assert.equal(
    evaluateWorkspaceStartAnswer({ ...confirmed, sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] } }, WS).verdict,
    'confirmed',
  )
  const mismatches = [
    { ...confirmed, sandbox: { type: 'dangerFullAccess', networkAccess: false, writableRoots: [WS] } },
    { ...confirmed, sandbox: { type: 'readOnly', networkAccess: false, writableRoots: [] } },
    { ...confirmed, sandbox: { ...confirmed.sandbox, networkAccess: true } },
    { ...confirmed, sandbox: { ...confirmed.sandbox, writableRoots: [tmpdir()] } },
    { ...confirmed, sandbox: { ...confirmed.sandbox, writableRoots: 'workspace' } },
    { ...confirmed, activePermissionProfile: null },
    { ...confirmed, approvalPolicy: 'never' },
    { ...confirmed, approvalsReviewer: 'auto_review' },
  ]
  for (const answer of mismatches) {
    const verdict = evaluateWorkspaceStartAnswer(answer, WS)
    assert.equal(verdict.verdict, 'mismatch')
    assert.ok(verdict.problems.length >= 1, 'every mismatch names the offending fields')
  }
})

test('legacy sandbox field: the silent mapping to read-only is flagged as the hazard', () => {
  assert.equal(classifyLegacySandboxAnswer({ sandbox: { type: 'workspaceWrite' } }).hazard, false)
  const mapped = classifyLegacySandboxAnswer({ sandbox: { type: 'readOnly' } })
  assert.equal(mapped.effective, 'read-only')
  assert.equal(mapped.hazard, true)
  assert.equal(classifyLegacySandboxAnswer({}).effective, 'unknown')
})

/* ---------------- 审批裁决核 ---------------- */

test('the approval gate accepts exactly the marked command of its own thread and workspace, once', () => {
  const gate = createApprovalGate({ threadId: 't1', workspaceRoot: WS, tag: 'nc-x', decision: 'accept' })
  const request = { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 't1', cwd: WS, command: 'node nc-fixture.cjs nc-x' } }
  assert.deepEqual(gate.inspect(request), { decision: 'accept' })
  assert.equal(gate.accepted, 1)
  assert.equal(gate.inspect(request), false, 'a decided id never gets answered twice')
  assert.equal(gate.accepted, 1)
})

test('a different thread, workspace or command is cancelled and never accepted', () => {
  for (const params of [
    { threadId: 'other', cwd: WS, command: 'node nc-fixture.cjs nc-x' },
    { threadId: 't1', cwd: tmpdir(), command: 'node nc-fixture.cjs nc-x' },
    { threadId: 't1', cwd: WS, command: 'rm -rf /' },
  ]) {
    const gate = createApprovalGate({ threadId: 't1', workspaceRoot: WS, tag: 'nc-x', decision: 'accept' })
    assert.deepEqual(gate.inspect({ id: 1, method: 'item/commandExecution/requestApproval', params }), { decision: 'cancel' })
    assert.equal(gate.cancelled, 1)
    assert.equal(gate.accepted, 0)
  }
})

test('the cancel mode refuses the marked command, and non-approval requests are only recorded', () => {
  const cancelGate = createApprovalGate({ threadId: 't1', workspaceRoot: WS, tag: 'nc-x', decision: 'cancel' })
  assert.deepEqual(cancelGate.inspect({ id: 3, method: 'item/commandExecution/requestApproval', params: { threadId: 't1', cwd: WS, command: 'node nc-fixture.cjs nc-x' } }), { decision: 'cancel' })
  assert.equal(cancelGate.accepted, 0)
  const plain = createApprovalGate({ threadId: 't1', workspaceRoot: WS, tag: 'nc-x' })
  assert.equal(plain.inspect({ id: 9, method: 'item/fileChange/requestApproval', params: {} }), false)
  assert.deepEqual(plain.nonApprovalRequests, [{ method: 'item/fileChange/requestApproval', id: 9 }])
  assert.equal(plain.inspect(null), false)
})

/* ---------------- 审批四态观察 → 三态 ---------------- */

test('approval outcomes: filesystem evidence decides; absence of a request stays honest', () => {
  const unseenPending = classifyApprovalOutcome({ requestSeen: false, decided: false, commandRan: null, turnTerminal: false })
  assert.equal(unseenPending.state, STATE.UNKNOWN)
  const notGated = classifyApprovalOutcome({ requestSeen: false, decided: false, commandRan: false, turnTerminal: true })
  assert.equal(notGated.state, STATE.VERIFIED)
  assert.match(notGated.reason, /not gated/)
  const accepted = classifyApprovalOutcome({ requestSeen: true, decided: true, commandRan: true, turnTerminal: true })
  assert.equal(accepted.state, STATE.VERIFIED)
  const rejected = classifyApprovalOutcome({ requestSeen: true, decided: true, commandRan: false, turnTerminal: true })
  assert.equal(rejected.state, STATE.VERIFIED)
  const undecided = classifyApprovalOutcome({ requestSeen: true, decided: false, commandRan: null, turnTerminal: true })
  assert.equal(undecided.state, STATE.UNKNOWN)
  const decidedNoFs = classifyApprovalOutcome({ requestSeen: true, decided: true, commandRan: null, turnTerminal: true })
  assert.equal(decidedNoFs.state, STATE.UNKNOWN)
})

/* ---------------- 会话库基线：服务端发起的审批请求 ---------------- */

test('a plain session client answers a server-initiated approval request with -32601 and still records the arrival', async () => {
  const sent = []
  const handlers = new Set()
  const closeHandlers = new Set()
  let closed = false
  const home = tmpdir()
  const emit = (message) => {
    const line = JSON.stringify(message)
    for (const handler of [...handlers]) handler(line)
  }
  const transport = {
    kind: 'proxy',
    shared: true,
    pid: 4242,
    writeLine(text) {
      if (closed) throw new Error('transport is closed')
      sent.push(JSON.parse(text))
      // 握手应答在此回填：connectDesktopSession 的 await 正等这个 result。
      const outgoing = sent.at(-1)
      if (outgoing.method === 'initialize') {
        queueMicrotask(() => emit({ id: outgoing.id, result: { userAgent: 'nc-test-stub/0', codexHome: resolve(home) } }))
      }
    },
    onLine(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    onClose(handler) {
      closeHandlers.add(handler)
      return () => closeHandlers.delete(handler)
    },
    stderrTail: () => '',
    close() {
      if (closed) return
      closed = true
      for (const handler of [...closeHandlers]) handler()
    },
  }
  const session = await connectDesktopSession({
    transport,
    clientName: 'nc-baseline-test',
    expectedCodexHome: resolve(home),
  })
  try {
    emit({
      id: 41,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't1', cwd: WS, command: 'node nc-fixture.cjs nc-x' },
    })
    const reply = sent.find((message) => message.id === 41)
    assert.notEqual(reply, undefined, 'the library answered the server-initiated request')
    assert.equal(reply.error.code, -32601)
    assert.equal(
      session.recentEvents().some((event) => event.method === 'item/commandExecution/requestApproval'),
      true,
      'the arrival is still observable through recentEvents (the S2b interference reading rests on this)',
    )
  } finally {
    session.close()
  }
})
