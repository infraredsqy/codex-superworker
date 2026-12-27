/**
 * Fast tier for the environment diagnostic: the nine-state judgment core, the honesty red lines
 * (unknown never passes as known; GUI visibility is never claimed), the CLI envelope, the
 * read-only guarantee and host-check independence — all in-process or through hidden-window CLI
 * children against synthetic/sampled state roots. No Codex executable, no shared service, no
 * network. The isolated real-CLI tier (true connection, wrong identity, drift against a live
 * server) is diagnose-lab.test.mjs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import {
  STATE_CODES, STATE_LABELS, TESTED_VERSIONS, adviceFor, buildReport, checkResult, classifyConnection,
  classifyEntry, classifyNativeTools, classifyTurnScan, classifyVersion, classifyVisibility, summarize, unknownResult, versionCore,
} from '../../diagnostics/diagnose-lib.mjs'
import { probeInstallLayer, probeNativeConnection, resolveAppToolsDir } from '../../diagnostics/native-tools.mjs'
import { initialLaunchRecord, probeExeVersion, serializeRecord } from '../../launcher/platforms/common.mjs'
import { POINTER_NAME, RECORD_NAME } from '../../launcher/desktop-launcher.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const DIAGNOSE_CLI = join(REPO_ROOT, 'diagnostics', 'diagnose.mjs')
const DIAGNOSTIC_SOURCES = ['diagnose.mjs', 'diagnose-lib.mjs', 'native-tools.mjs']

function makeRoot(label) {
  return mkdtempSync(join(tmpdir(), `sw-diagtest-${label}-`))
}

/** Write one synthetic launch record + pointer into a state root. */
function writeLaunch({ root, state, version = probeExeVersion(process.execPath), exe = process.execPath, launcherPid = 0, desktopPid = null, codexHome = join(root, 'home') }) {
  const launchId = `d0000000000000000000000000000${state.length.toString(16)}`
  const dir = join(root, `l-${launchId.slice(0, 8)}`)
  mkdirSync(join(dir, 'home'), { recursive: true })
  const record = initialLaunchRecord({
    launchId, launcherPid, platform: 'fake', codexHome, sockPath: join(dir, 'rpc.sock'),
    service: { exe, version },
  })
  record.service.pid = null
  record.desktop.pid = desktopPid
  record.state = state
  writeFileSync(join(dir, RECORD_NAME), serializeRecord(record), 'utf8')
  writeFileSync(join(root, POINTER_NAME), JSON.stringify({ launchId, dir, pid: launcherPid }), 'utf8')
  return record
}

async function runCli(args) {
  const appToolsDir = join(import.meta.dirname, 'no-app-tools-cache')
  const child = spawn(process.execPath, [DIAGNOSE_CLI, '--app-tools-dir', appToolsDir, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const [code] = await once(child, 'exit')
  return { code, stdout, stderr }
}

function dirSnapshot(root) {
  const files = []
  const walk = (base) => {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      const full = join(base, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push({ path: full, bytes: readFileSync(full).length, text: readFileSync(full, 'utf8') })
    }
  }
  walk(root)
  return files
}

function stripVolatile(report) {
  const copy = JSON.parse(JSON.stringify(report))
  copy.at = 0
  if (copy.checks?.connection?.evidence?.latencyMs !== undefined) copy.checks.connection.evidence.latencyMs = 0
  return copy
}

/* ---------------------------------------------------------------- vocabulary */

test('nine-state vocabulary: exactly the spec states, each with label and recovery advice', () => {
  assert.deepEqual([...STATE_CODES].sort(), [
    'desktop-not-open', 'identity-mismatch', 'missing-dependency', 'native-tools-limited',
    'normal-entry', 'shared-service-available', 'stale-launch', 'unverified', 'version-drift',
  ].sort())
  for (const code of STATE_CODES) {
    assert.equal(typeof STATE_LABELS[code], 'string', `label for ${code}`)
    assert.equal(typeof adviceFor(code), 'string', `advice for ${code}`)
    assert.match(adviceFor(code), /\S/, `advice for ${code} is not empty`)
  }
})

test('honesty: unknown answers are unverified and name what is missing; visibility is never claimed', () => {
  const unknown = unknownResult('nothing was readable here')
  assert.equal(unknown.status, 'unverified')
  assert.equal(unknown.known, false)
  assert.match(unknown.detail, /nothing was readable/)

  const visibility = classifyVisibility()
  assert.equal(visibility.known, false)
  assert.equal(visibility.status, 'unverified')
  assert.match(visibility.advice, /现场确认/)

  // The red line is structural: the only visibility answer this library builds is the fixed
  // unknown one, whatever a caller tries to feed into the envelope builder.
  const report = buildReport({
    stateRoot: 'x', expectation: 'auto', platform: 'fake',
    checks: { visibility: classifyVisibility() },
    startedAt: 'now',
  })
  assert.equal(report.checks.visibility.status, 'unverified')
})

/* ------------------------------------------------------------ entry / version */

test('entry classification: expectation splits normal-entry vs desktop-not-open; stale/faulted are old launches', () => {
  const none = classifyEntry({ pointerCode: 'no-launcher', expectation: 'auto' })
  assert.equal(none.status, 'normal-entry')
  assert.match(none.detail, /normal entry.*planning.*DSH.*Antigravity/)
  const expected = classifyEntry({ pointerCode: 'no-launcher', expectation: 'shared' })
  assert.equal(expected.status, 'desktop-not-open')
  assert.equal(classifyEntry({ pointerCode: 'corrupt' }).status, 'stale-launch')
  assert.equal(classifyEntry({ pointerCode: 'present', recordCode: 'stale' }).status, 'stale-launch')
  assert.equal(classifyEntry({ pointerCode: 'present', recordCode: 'corrupt' }).status, 'stale-launch')

  const open = classifyEntry({ pointerCode: 'present', recordCode: 'present', availabilityCode: 'open', launcherAlive: true, desktopPid: 4242 })
  assert.equal(open.status, 'shared-service-available')
  assert.match(open.evidence.desktopOnline, /alive/, 'launcher-alive plus a recorded desktop pid is the ⑥ instance judgment')
  assert.equal(/window|sidebar|visible/i.test(open.evidence.desktopOnline), false, 'the entry judgment never claims a visible window')

  const openUnproven = classifyEntry({ pointerCode: 'present', recordCode: 'present', availabilityCode: 'open', launcherAlive: null, desktopPid: null })
  assert.equal(openUnproven.evidence.desktopOnline, 'unknown')

  const lost = classifyEntry({ pointerCode: 'present', recordCode: 'present', availabilityCode: 'desktop-lost', launcherAlive: true })
  assert.equal(lost.status, 'shared-service-available')
  assert.match(lost.detail, /pauses/)

  for (const code of ['faulted', 'draining']) {
    assert.equal(classifyEntry({ pointerCode: 'present', recordCode: 'present', availabilityCode: code }).status, 'stale-launch', `${code} is an ended launch`)
  }
  assert.equal(classifyEntry({ pointerCode: 'present', recordCode: 'present', availabilityCode: 'starting' }).status, 'desktop-not-open')
  assert.equal(classifyEntry({ pointerCode: 'present', recordCode: 'present', availabilityCode: 'mystery' }).status, 'unverified')
})

test('version classification: missing exe is a dependency fault; only a proven mismatch is version-drift', () => {
  assert.equal(classifyVersion({ recordedVersion: 'v1', currentVersion: null, exeExists: false }).status, 'missing-dependency')
  assert.equal(classifyVersion({ recordedVersion: null, currentVersion: 'v1', exeExists: true }).status, 'unverified')
  assert.equal(classifyVersion({ recordedVersion: 'v1', currentVersion: null, exeExists: true }).status, 'unverified')
  const drift = classifyVersion({ recordedVersion: 'old', currentVersion: 'new', exeExists: true })
  assert.equal(drift.status, 'version-drift')
  assert.match(drift.detail, /recorded "old", now "new"/)
  const inBand = classifyVersion({ recordedVersion: TESTED_VERSIONS.codexCli, currentVersion: TESTED_VERSIONS.codexCli, exeExists: true })
  assert.equal(inBand.status, 'shared-service-available')
  assert.equal(inBand.detail.includes('retest trigger'), false)
  const outOfBand = classifyVersion({ recordedVersion: 'other', currentVersion: 'other', exeExists: true })
  assert.equal(outOfBand.status, 'shared-service-available', 'a matching version is not a fault even out of band')
  assert.match(outOfBand.detail, /retest trigger/, 'the ⑦ band change is named as a retest trigger in the detail')
  // The real probe/record format carries the CLI banner prefix ("codex-cli X"); the ⑦ band is the
  // bare version. The rehearsal caught the band check misreporting the in-band case as a retest
  // trigger because of that prefix, so the judged version is the version token itself.
  const prefixedInBand = classifyVersion({
    recordedVersion: `codex-cli ${TESTED_VERSIONS.codexCli}`,
    currentVersion: `codex-cli ${TESTED_VERSIONS.codexCli}`,
    exeExists: true,
  })
  assert.equal(prefixedInBand.status, 'shared-service-available')
  assert.equal(prefixedInBand.detail.includes('retest trigger'), false, 'the banner prefix must not fake an out-of-band reading')
  assert.match(prefixedInBand.detail, /tested band/, 'the prefixed in-band probe reads as in-band')
  assert.equal(versionCore(`codex-cli ${TESTED_VERSIONS.codexCli}`), TESTED_VERSIONS.codexCli)
  assert.equal(versionCore(TESTED_VERSIONS.codexCli), TESTED_VERSIONS.codexCli)
  assert.equal(versionCore('v1'), 'v1', 'text without a version token is judged verbatim')
  const mixedForm = classifyVersion({ recordedVersion: `codex-cli ${TESTED_VERSIONS.codexCli}`, currentVersion: TESTED_VERSIONS.codexCli, exeExists: true })
  assert.equal(mixedForm.status, 'shared-service-available', 'the same version in recording and bare forms is not drift')
})

/* --------------------------------------------------------- connection / native */

test('connection classification maps ⑥ refusal codes; dial/handshake/bind failures keep their state', () => {
  assert.equal(classifyConnection({ skipped: true, reason: 'offline' }).status, 'unverified')
  assert.equal(classifyConnection({ stage: 'record', code: 'no-launcher', expectation: 'auto' }).status, 'normal-entry')
  assert.equal(classifyConnection({ stage: 'record', code: 'stale', reason: 'gone' }).status, 'stale-launch')
  assert.equal(classifyConnection({ stage: 'gate', code: 'faulted', reason: 'dead' }).status, 'stale-launch')
  assert.equal(classifyConnection({ stage: 'gate', code: 'desktop-lost', reason: 'paused' }).status, 'shared-service-available')
  assert.equal(classifyConnection({ stage: 'gate', code: 'starting', reason: 'warming up' }).status, 'desktop-not-open')
  assert.equal(classifyConnection({ stage: 'gate', code: 'exe', reason: 'exe gone' }).status, 'missing-dependency')
  assert.equal(classifyConnection({ stage: 'gate', code: 'version', reason: 'changed' }).status, 'version-drift')
  assert.equal(classifyConnection({ stage: 'gate', code: 'identity', reason: 'wrong generation' }).status, 'identity-mismatch')
  assert.equal(classifyConnection({ stage: 'dial', error: 'handshake timeout' }).status, 'stale-launch')
  assert.equal(classifyConnection({ stage: 'handshake', answeredHome: '"other"' }).status, 'identity-mismatch')
  assert.equal(classifyConnection({ stage: 'bind', code: 'version', reason: 'drift' }).status, 'version-drift')
  assert.equal(classifyConnection({ stage: 'bind', code: 'identity', reason: 'pid mismatch' }).status, 'identity-mismatch')
  assert.equal(classifyConnection({ stage: 'bind', code: 'exe', reason: 'gone' }).status, 'missing-dependency')
  const established = classifyConnection({ stage: 'established', servicePid: 4242, latencyMs: 12 })
  assert.equal(established.status, 'shared-service-available')
  assert.equal(established.evidence.servicePid, 4242)
})

const NATIVE_SCOPE = { threadId: 'existing-chat', serverName: 'codex_app', detail: 'toolsAndAuthOnly' }
const NATIVE_INSTALL = { state: 'unavailable', reason: 'no cache dir' }

test('native tools: no thread ID means no discovery even when the cache is missing', async () => {
  const session = { call: () => assert.fail('unexpected status probe without a thread ID') }
  const connection = await probeNativeConnection(session, { threadId: null, timeoutMs: 8000 })
  const result = classifyNativeTools({ install: NATIVE_INSTALL, connection })
  assert.equal(result.status, 'unverified')
  assert.equal(result.known, false)
  assert.match(result.detail, /--thread-id/)
  assert.equal(result.evidence.layers.install.state, 'unavailable')
})

test('native tools: scoped pagination, explicit limitations, and catalog evidence independent of calls', async () => {
  for (const runtimeStatus of ['disabled', 'failed', 'connected']) {
    const toolCatalog = runtimeStatus === 'connected' ? { read_chat: { description: 'do not include this' } } : {}
    const replies = [
      { data: [], nextCursor: 'next' },
      { data: [{ name: 'codex_app', runtimeStatus, tools: toolCatalog }], nextCursor: null },
    ]
    const requests = []
    const session = { async call(method, params) { requests.push({ method, params }); return replies.shift() } }
    const connection = await probeNativeConnection(session, { ...NATIVE_SCOPE, timeoutMs: 8000 })
    assert.deepEqual(requests, [
      { method: 'mcpServerStatus/list', params: NATIVE_SCOPE },
      { method: 'mcpServerStatus/list', params: { ...NATIVE_SCOPE, cursor: 'next' } },
    ])

    const result = classifyNativeTools({ install: NATIVE_INSTALL, connection })
    assert.equal(result.status, runtimeStatus === 'connected' ? 'unverified' : 'native-tools-limited')
    assert.equal(result.known, runtimeStatus !== 'connected')
    assert.match(result.detail, new RegExp(runtimeStatus))
    assert.equal(result.evidence.layers.listing.toolCount, Object.keys(toolCatalog).length)
    assert.equal(result.evidence.layers.invocation.state, 'unknown')
    assert.doesNotMatch(JSON.stringify(result), /read_chat|do not include this/)
  }
})

test('native tools: empty, ambiguous, incomplete and errored scoped reads stay unverified', async () => {
  const disabled = { name: 'codex_app', runtimeStatus: 'disabled', tools: {} }
  const scenarios = [
    [{ data: [], nextCursor: null }],
    [{ data: [{ name: 'superworker', runtimeStatus: 'connected' }], nextCursor: null }],
    [{ data: [{ name: 'codex_app', runtimeStatus: null, tools: {} }], nextCursor: null }],
    [{ data: [{ name: 'codex_app', runtimeStatus: 'connected', tools: {}, toolsError: 'tool discovery failed' }], nextCursor: null }],
    [{ data: [{ name: 'codex_app', runtimeStatus: 'starting', tools: {} }], nextCursor: null }],
    [{ data: [disabled, disabled], nextCursor: null }],
    [{ data: [disabled] }],
    [{ data: [disabled], nextCursor: 'repeat' }, { data: [], nextCursor: 'repeat' }],
    Array.from({ length: 6 }, (_, index) => ({ data: index === 0 ? [disabled] : [], nextCursor: `next-${index}` })),
    [{ data: [disabled], nextCursor: 'then-error' }, Error('session closed')],
    [{}],
  ]
  for (const replies of scenarios) {
    const session = {
      async call() {
        const reply = replies.shift()
        if (reply instanceof Error) throw reply
        return reply
      },
    }
    const connection = await probeNativeConnection(session, { ...NATIVE_SCOPE, timeoutMs: 8000 })
    const result = classifyNativeTools({ install: { state: 'verified', reason: 'cache ok' }, connection })
    assert.equal(result.status, 'unverified')
    assert.equal(result.known, false)
  }
  assert.equal(scenarios[8].length, 1, 'the read stops at five pages')
})

test('turn scan: single inProgress stays conservative; verified evidence splits running / awaiting-approval / suspected-stall', () => {
  // Single inProgress snapshot (the field counterexample): no corroborating signals.
  const reading = {
    threadCount: 2, activeCount: 1, readActive: 1, truncated: false, openCursor: false,
    threads: [
      { id: 'thread-a', statusType: 'active', turnCount: 3, inProgressTurns: 1, statuses: ['completed', 'inProgress'] },
      { id: 'thread-b', statusType: 'idle', turnCount: 1, inProgressTurns: 0, statuses: ['completed'] },
    ],
  }
  const active = classifyTurnScan(reading)
  assert.equal(active.status, 'unverified', 'single inProgress must not trigger identity-mismatch')
  assert.equal(active.known, false)
  assert.equal(active.evidence.classification.kind, 'insufficient-evidence')
  assert.deepEqual(active.evidence.classification.missingSignals, ['progress-change', 'approval-state', 'approver-online'])
  assert.equal(active.evidence.classification.incompleteCoverage, false)
  assert.equal(active.advice, '检测到进行中的轮次。单次快照无法区分正常推进、等待审批与已停滞。请先回到原 Codex 聊天确认是否仍有进展或待处理审批；确认前请勿中断。')
  assert.match(active.detail, /1 turn\(s\) inProgress across 1 thread\(s\)/)
  assert.match(active.detail, /progress-change/)
  assert.match(active.detail, /approval-state/)
  assert.match(active.detail, /approver-online/)
  for (const forbidden of ['identity-mismatch', '搁浅', 'stranded', 'thread/resume', '认领', '接管', 'takeover', '打断']) {
    assert.equal(active.detail.includes(forbidden), false, `detail must not contain ${forbidden}`)
    assert.equal(active.advice.includes(forbidden), false, `advice must not contain ${forbidden}`)
  }
  assert.deepEqual(
    Object.keys(active.evidence.threads[0]).sort(),
    ['id', 'inProgressTurns', 'statusType', 'statuses', 'turnCount'],
    'the evidence carries ids/status words/counts only — no title, preview, cwd or turn input',
  )

  // Healthy connection stays shared-service-available when turns only saw a single inProgress.
  const healthy = summarize({
    entry: checkResult('shared-service-available', { detail: 'x' }),
    version: checkResult('shared-service-available', { detail: 'x' }),
    connection: checkResult('shared-service-available', { detail: 'x' }),
    turns: active,
    visibility: classifyVisibility(),
    nativeTools: checkResult('native-tools-limited', { detail: 'x' }),
  })
  assert.equal(healthy.overall.status, 'shared-service-available')
  assert.deepEqual(healthy.unverifiedChecks, ['turns', 'visibility'])

  // Real identity conflict still blocks even alongside an active turn reading.
  const conflict = summarize({
    entry: checkResult('shared-service-available', { detail: 'x' }),
    connection: checkResult('identity-mismatch', { detail: 'pid mismatch' }),
    turns: active,
  })
  assert.equal(conflict.overall.status, 'identity-mismatch')

  // Correlated evidence #1: normal execution (advancing progress).
  const running = classifyTurnScan({
    threadCount: 1, activeCount: 1, readActive: 1, truncated: false, openCursor: false,
    threads: [{
      id: 'thread-run', statusType: 'active', turnCount: 2, inProgressTurns: 1, statuses: ['completed', 'inProgress'],
      signals: { progress: { verified: true, state: 'advancing', hasNewProgress: true } },
    }],
  })
  assert.equal(running.status, 'shared-service-available')
  assert.equal(running.known, true)
  assert.equal(running.evidence.classification.kind, 'running')
  assert.equal(running.evidence.classification.title, '正在执行')
  assert.match(running.advice, /无需操作，继续在原聊天查看进展，不要中断/)

  // Correlated evidence #2: waiting for approval (must correlate to active thread & turn).
  const waiting = classifyTurnScan({
    threadCount: 1, activeCount: 1, readActive: 1, truncated: false, openCursor: false,
    threads: [{
      id: 'thread-wait', statusType: 'active', turnCount: 2, inProgressTurns: 1, inProgressTurnIds: ['turn-2'], statuses: ['completed', 'inProgress'],
      signals: {
        approval: { verified: true, pending: true, requestId: 'req-1', threadId: 'thread-wait', turnId: 'turn-2' },
      },
    }],
  })
  assert.equal(waiting.status, 'shared-service-available')
  assert.equal(waiting.known, true)
  assert.equal(waiting.evidence.classification.kind, 'awaiting-approval')
  assert.equal(waiting.evidence.classification.title, '等待你的审批')
  assert.match(waiting.advice, /请回到原聊天查看并处理待决审批/)

  // Uncorrelated or incomplete approval evidence stays conservative.
  const wrongThreadApproval = classifyTurnScan({
    threadCount: 1, activeCount: 1, readActive: 1, truncated: false, openCursor: false,
    threads: [{
      id: 'thread-wait', statusType: 'active', turnCount: 2, inProgressTurns: 1, inProgressTurnIds: ['turn-2'], statuses: ['inProgress'],
      signals: {
        approval: { verified: true, pending: true, requestId: 'req-1', threadId: 'other-thread', turnId: 'turn-2' },
      },
    }],
  })
  assert.equal(wrongThreadApproval.status, 'unverified')
  assert.equal(wrongThreadApproval.evidence.classification.kind, 'insufficient-evidence')

  const wrongTurnApproval = classifyTurnScan({
    threadCount: 1, activeCount: 1, readActive: 1, truncated: false, openCursor: false,
    threads: [{
      id: 'thread-wait', statusType: 'active', turnCount: 2, inProgressTurns: 1, inProgressTurnIds: ['turn-2'], statuses: ['inProgress'],
      signals: {
        approval: { verified: true, pending: true, requestId: 'req-1', threadId: 'thread-wait', turnId: 'turn-1' },
      },
    }],
  })
  assert.equal(wrongTurnApproval.status, 'unverified')
  assert.equal(wrongTurnApproval.evidence.classification.kind, 'insufficient-evidence')

  // Correlated evidence #3: suspected stall requires BOTH cross-interval no-progress AND unreachable approver.
  const stalled = classifyTurnScan({
    threadCount: 1, activeCount: 1, readActive: 1, truncated: false, openCursor: false,
    threads: [{
      id: 'thread-stall', statusType: 'active', turnCount: 2, inProgressTurns: 1, statuses: ['inProgress'],
      signals: {
        progress: { verified: true, state: 'no-progress', fromAt: '2026-12-26T00:00:00Z', toAt: '2026-12-26T00:01:00Z' },
        approver: { verified: true, reachable: false },
      },
    }],
  })
  assert.equal(stalled.status, 'unverified', 'suspected stall does not masquerade as identity-mismatch')
  assert.equal(stalled.known, false)
  assert.equal(stalled.evidence.classification.kind, 'suspected-stall')
  assert.equal(stalled.evidence.classification.title, '可能已停滞')
  assert.match(stalled.advice, /先在原聊天核对是否仍有更新；确认卡住后再人工停止或由新客户端认领/)

  // Reject single-timestamp or partial stall signals (never guess stall).
  for (const signals of [
    { progress: { verified: true, state: 'no-progress', fromAt: '2026-12-26T00:00:00Z', toAt: '2026-12-26T00:00:00Z' }, approver: { verified: true, reachable: false } },
    { progress: { verified: true, state: 'no-progress', fromAt: '2026-12-26T00:00:00Z', toAt: '2026-12-26T00:01:00Z' } },
    { progress: { verified: true, state: 'no-progress', fromAt: '2026-12-26T00:00:00Z', toAt: '2026-12-26T00:01:00Z' }, approver: { verified: true, reachable: true } },
    { approver: { verified: true, reachable: false } },
  ]) {
    const partial = classifyTurnScan({
      threadCount: 1, activeCount: 1, readActive: 1, truncated: false, openCursor: false,
      threads: [{ id: 'thread-p', statusType: 'active', turnCount: 1, inProgressTurns: 1, statuses: ['inProgress'], signals }],
    })
    assert.equal(partial.status, 'unverified')
    assert.equal(partial.evidence.classification.kind, 'insufficient-evidence')
  }

  // Incomplete coverage alongside an active turn preserves incompleteCoverage.
  const activeIncomplete = classifyTurnScan({
    threadCount: 6, activeCount: 6, readActive: 5, truncated: true, openCursor: false,
    threads: [{ id: 'thread-a', statusType: 'active', turnCount: 1, inProgressTurns: 1, statuses: ['inProgress'] }],
  })
  assert.equal(activeIncomplete.status, 'unverified')
  assert.equal(activeIncomplete.evidence.classification.kind, 'insufficient-evidence')
  assert.equal(activeIncomplete.evidence.classification.incompleteCoverage, true)
  assert.match(activeIncomplete.detail, /incomplete/)

  // Priority across mixed active threads: suspected-stall > insufficient-evidence > awaiting-approval > running.
  const mixed = classifyTurnScan({
    threadCount: 2, activeCount: 2, readActive: 2, truncated: false, openCursor: false,
    threads: [
      { id: 't-run', statusType: 'active', turnCount: 1, inProgressTurns: 1, statuses: ['inProgress'], signals: { progress: { verified: true, state: 'advancing', hasNewProgress: true } } },
      { id: 't-unk', statusType: 'active', turnCount: 1, inProgressTurns: 1, statuses: ['inProgress'] },
    ],
  })
  assert.equal(mixed.evidence.classification.kind, 'insufficient-evidence')

  // Zero activity: a fully covered page with no running turn keeps its independent idle semantic.
  const clear = classifyTurnScan({ threadCount: 0, activeCount: 0, readActive: 0, truncated: false, openCursor: false, threads: [] })
  assert.equal(clear.status, 'shared-service-available')
  assert.equal(clear.known, true)
  assert.equal(clear.evidence.classification.kind, 'idle')
  assert.match(clear.detail, /no running turn visible/)
  const calm = summarize({ connection: checkResult('shared-service-available', { detail: 'x' }), turns: clear })
  assert.equal(calm.overall.status, 'shared-service-available')

  // Incomplete coverage without observed active turns stays distinct unverified.
  const capped = classifyTurnScan({ threadCount: 9, activeCount: 7, readActive: 5, truncated: true, openCursor: false, threads: [] })
  assert.equal(capped.status, 'unverified')
  assert.equal(capped.known, false)
  assert.equal(capped.evidence.classification.kind, 'incomplete-coverage')
  const paged = classifyTurnScan({ threadCount: 1, activeCount: 0, readActive: 0, truncated: false, openCursor: true, threads: [] })
  assert.equal(paged.status, 'unverified', 'unread listing pages block the all-clear')
  assert.equal(paged.evidence.classification.kind, 'incomplete-coverage')

  // Scan failure / skipped stays unknown with distinct semantic.
  const failed = classifyTurnScan({ error: 'the proxy bridge closed' })
  assert.equal(failed.status, 'unverified')
  assert.equal(failed.known, false)
  assert.equal(failed.evidence.classification.kind, 'scan-error')
  assert.match(failed.detail, /active or stalled turns remain unknown/)
  const notRun = classifyTurnScan(null)
  assert.equal(notRun.status, 'unverified')
  assert.match(notRun.detail, /did not run/)
})

test('turn scan red line (C1): the diagnostic source never resumes, starts or interrupts a turn', () => {
  for (const name of DIAGNOSTIC_SOURCES) {
    const source = readFileSync(join(REPO_ROOT, 'diagnostics', name), 'utf8')
    for (const forbidden of ['thread/resume', 'turn/start', 'thread/start', 'turn/interrupt', 'thread/queue', 'thread/goal', 'mcpServer/tool/call']) {
      // The strand ADVICE may cite ⑦'s recovery wording ("thread/resume 认领") — what must never
      // appear is the call site or a grant widening.
      const callPattern = new RegExp(`call\\(\\s*['"\`]${forbidden.replaceAll('/', '\\/')}`)
      const grantPattern = new RegExp(`grants:[^\\n]*['"\`]${forbidden.replaceAll('/', '\\/')}`)
      assert.equal(callPattern.test(source), false, `${name} never calls ${forbidden}`)
      assert.equal(grantPattern.test(source), false, `${name} never grants ${forbidden}`)
    }
  }
  const cli = readFileSync(join(REPO_ROOT, 'diagnostics', 'diagnose.mjs'), 'utf8')
  assert.match(cli, /grants: threadId === null \? \[\] : \['mcpServerStatus\/list'\]/, 'only the opt-in read gets a grant')
})

test('advice honesty (m1): entry-only answers never claim the connection; desktop-lost never claims dispatch', () => {
  const open = classifyEntry({ pointerCode: 'present', recordCode: 'present', availabilityCode: 'open', launcherAlive: true, desktopPid: 4242 })
  assert.equal(/连接已建立|可以派单/.test(open.advice), false, 'entry-only advice does not claim an established connection')
  assert.match(open.advice, /connection 检查单独判定/)

  const lost = classifyEntry({ pointerCode: 'present', recordCode: 'present', availabilityCode: 'desktop-lost', launcherAlive: true })
  assert.match(lost.advice, /派发暂停/)
  assert.equal(lost.advice.includes('可以派单'), false, 'the paused state never advises dispatching')

  const gateLost = classifyConnection({ stage: 'gate', code: 'desktop-lost', reason: 'paused' })
  assert.match(gateLost.advice, /派发暂停/, 'the connection-side desktop-lost path carries the same honest advice')

  // The default advice stays for the one path where it is literally true: a verified connection.
  const established = classifyConnection({ stage: 'established', servicePid: 4242, latencyMs: 1 })
  assert.match(established.advice, /连接已建立/)

  // The version check carries its own scoped advice: a version match is not a connection proof.
  const inBand = classifyVersion({ recordedVersion: TESTED_VERSIONS.codexCli, currentVersion: TESTED_VERSIONS.codexCli, exeExists: true })
  assert.equal(/连接已建立/.test(inBand.advice), false, 'version advice does not claim an established connection')
  assert.match(inBand.advice, /connection 检查单独判定/)
})

test('summarize: priority puts unprovable identity above drift above old launches; all-unknown stays unverified', () => {
  const checks = {
    entry: checkResult('shared-service-available', { detail: 'x' }),
    version: checkResult('version-drift', { detail: 'x' }),
    connection: checkResult('identity-mismatch', { detail: 'x' }),
    visibility: classifyVisibility(),
    nativeTools: checkResult('native-tools-limited', { detail: 'x' }),
  }
  const { overall, unverifiedChecks, allKnown } = summarize(checks)
  assert.equal(overall.status, 'identity-mismatch')
  assert.deepEqual(unverifiedChecks, ['visibility'])
  assert.equal(allKnown, false)

  const allUnknown = summarize({ a: unknownResult('x'), b: unknownResult('y') })
  assert.equal(allUnknown.overall.status, 'unverified', 'nothing determinable stays honestly unverified')
  assert.equal(allUnknown.allKnown, false, 'unknown checks are counted as unknown, never as known')
  assert.deepEqual(allUnknown.unverifiedChecks, ['a', 'b'])

  // ⑦ wording: the tools limitation is the normal shared-mode reading, so it ranks below the
  // service verdict — visible as its own check, not as the overall fault.
  const calm = summarize({ entry: checkResult('shared-service-available', { detail: 'x' }), nativeTools: checkResult('native-tools-limited', { detail: 'x' }) })
  assert.equal(calm.overall.status, 'shared-service-available')
  // A machine that never opened the shared entry is not "broken native tools": normal-entry
  // headlines, the limitation stays in its own check.
  const plain = summarize({ entry: checkResult('normal-entry', { detail: 'x' }), nativeTools: checkResult('native-tools-limited', { detail: 'x' }) })
  assert.equal(plain.overall.status, 'normal-entry')
})

/* ------------------------------------------------------------- CLI end to end */

test('CLI: --help exits clean; usage errors exit 2 without diagnosing', async () => {
  const help = await runCli(['--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /--state-root/)
  assert.match(help.stdout, /--thread-id/)
  const bad = await runCli(['--nope'])
  assert.equal(bad.code, 2)
  assert.match(bad.stderr, /unknown argument/)
  const missingId = await runCli(['--thread-id', '--json-stdout'])
  assert.equal(missingId.code, 2)
  assert.match(missingId.stderr, /existing chat ID/)
})

test('CLI samples: all three platforms materialize, diagnose offline, and clean their temp copy', async (t) => {
  const expectedOverall = { win32: 'shared-service-available', darwin: 'shared-service-available', linux: 'stale-launch' }
  await Promise.all(Object.entries(expectedOverall).map(async ([sample, expected]) => {
    const out = makeRoot(`sample-${sample}`)
    t.after(() => rmSync(out, { recursive: true, force: true }))
    const jsonPath = join(out, 'report.json')
    const run = await runCli(['--sample', sample, '--json', jsonPath])
    assert.equal(run.code, 0, run.stderr)
    assert.doesNotMatch(run.stdout, /[⑥⑦⑩]|experiments\//)
    const report = JSON.parse(readFileSync(jsonPath, 'utf8'))
    assert.doesNotMatch(JSON.stringify(report), /[⑥⑦⑩]|experiments\//)
    assert.equal(report.schema, 1)
    assert.equal(report.overall.status, expected, `${sample} sample overall`)
    assert.equal(report.platform, process.platform, 'the diagnostic answers for the platform it runs on; the sample only changes the record shape')
    assert.equal(report.checks.connection.status, 'unverified', 'samples are offline by definition')
    assert.equal(report.checks.version.status, 'unverified', 'sample paths are placeholders')
    assert.equal(report.checks.turns.status, 'unverified', 'the advisory turn scan never runs offline')
    assert.equal(report.checks.visibility.status, 'unverified')
    assert.equal(report.checks.nativeTools.status, 'unverified')
    assert.equal(report.checks.nativeTools.known, false)
    assert.equal(existsSync(report.stateRoot), false, 'the sample temp dir is removed after the run')
  }))
})

test('CLI machine envelope: hygiene red lines hold on a fabricated root', async () => {
  const root = makeRoot('hygiene')
  const jsonPath = join(root, '..', 'hygiene-report.json')
  try {
    writeLaunch({ root, state: 'open', launcherPid: process.pid })
    const run = await runCli(['--state-root', root, '--skip-connect', '--thread-id=existing-chat', '--json', jsonPath])
    assert.equal(run.code, 0, run.stderr)
    const report = JSON.parse(readFileSync(jsonPath, 'utf8'))
    const text = JSON.stringify(report)
    assert.equal(report.checks.entry.status, 'shared-service-available')
    assert.equal(report.checks.version.status, 'shared-service-available', 'the probed node version matches the record built from the same exe')
    assert.match(report.checks.version.detail, /retest trigger/, 'a matching but out-of-band version names the ⑦ trigger')
    assert.equal(report.checks.connection.status, 'unverified', '--skip-connect marks the connection unknown, never guessed')
    assert.equal(report.checks.turns.status, 'unverified', 'no connection, no turn scan — the strand question stays open')
    assert.equal(report.checks.nativeTools.status, 'unverified', 'no native status call when the connection is skipped')
    assert.equal(report.checks.visibility.status, 'unverified')
    assert.equal(report.coverage.realConnection, false, 'no real-connection claim without a real connection')
    // Privacy red lines: no environment dump, no proxy values, no credential-shaped fields.
    assert.equal(text.includes('HTTP_PROXY'), false)
    assert.equal(text.includes('HTTPS_PROXY'), false)
    assert.equal(/"env"\s*:/.test(text), false, 'no environment object in the envelope')
    for (const forbidden of ['token', 'authorization', 'cookie', 'api_key', 'apikey']) {
      assert.equal(text.toLowerCase().includes(forbidden), false, `${forbidden} never appears in the envelope`)
    }
  } finally {
    rmSync(jsonPath, { force: true })
    rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
  }
})

test('CLI: read-only guarantee and host-check independence across two state roots', async () => {
  const hostA = makeRoot('host-a')
  const hostB = makeRoot('host-b')
  const emptyRoot = makeRoot('empty')
  try {
    writeLaunch({ root: hostA, state: 'open', launcherPid: process.pid })
    // Host B keeps a stale pointer: the recorded dir is gone (an old launch).
    const staleId = 'e0000000000000000000000000000001'
    writeFileSync(join(hostB, POINTER_NAME), JSON.stringify({ launchId: staleId, dir: join(hostB, 'l-gone'), pid: process.pid }), 'utf8')

    const beforeA = dirSnapshot(hostA)
    const beforeB = dirSnapshot(hostB)

    const first = await runCli(['--state-root', hostA, '--skip-connect', '--json-stdout'])
    assert.equal(first.code, 0, first.stderr)
    const reportA1 = JSON.parse(first.stdout)
    assert.equal(reportA1.overall.status, 'shared-service-available')

    const runB = await runCli(['--state-root', hostB, '--json-stdout'])
    assert.equal(runB.code, 0, runB.stderr)
    const reportB = JSON.parse(runB.stdout)
    assert.equal(reportB.overall.status, 'stale-launch', 'host B keeps its own verdict (old launch), untouched by host A')

    const again = await runCli(['--state-root', hostA, '--skip-connect', '--json-stdout'])
    const reportA2 = JSON.parse(again.stdout)
    assert.deepEqual(stripVolatile(reportA1), stripVolatile(reportA2), 'diagnosing host B changed nothing about host A')

    assert.deepEqual(dirSnapshot(hostA), beforeA, 'the diagnostic wrote nothing into host A')
    assert.deepEqual(dirSnapshot(hostB), beforeB, 'the diagnostic wrote nothing into host B')

    // An expectation changes framing only, never the verdict class of an existing record.
    const expected = await runCli(['--state-root', hostB, '--expect', 'shared', '--json-stdout'])
    assert.equal(JSON.parse(expected.stdout).overall.status, 'stale-launch')
    const none = await runCli(['--state-root', emptyRoot, '--expect', 'shared', '--json-stdout'])
    assert.equal(JSON.parse(none.stdout).overall.status, 'desktop-not-open')
    assert.deepEqual(dirSnapshot(emptyRoot), [], 'an empty root stays empty (read-only)')
  } finally {
    for (const root of [hostA, hostB, emptyRoot]) {
      rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    }
  }
})

test('native install layer: an explicit missing dir answers unavailable with the cache facts, read-only', () => {
  const empty = makeRoot('no-app-tools')
  try {
    const probe = probeInstallLayer(join(empty, 'nowhere'))
    assert.equal(probe.verdict.state, 'unavailable')
    assert.equal(resolveAppToolsDir(join(empty, 'nowhere')).found, false)
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})
