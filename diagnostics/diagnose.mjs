#!/usr/bin/env node
/**
 * SuperWorker cross-platform environment diagnostic (read-only).
 *
 * Answers, from evidence only, where an install/launch problem lives and how to recover:
 *   入口可用 / 连接已建立 / 聊天可见 / 原生工具可用 are judged separately, each marked known or
 *   unknown, each with recovery advice. Basis: ⑥'s connection judgment (launcher/plugin-link)
 *   and ⑦'s compatibility conclusions (experiments/native-compat/RESULTS.md).
 *
 * Red lines (enforced by construction): no daily service is started, no session or thread is
 * created, no quota is consumed, no configuration is written, no global scope is touched. The
 * only child processes are the version probe (`<exe> --version`) and — only when the recorded
 * launch is open — the CLI's own per-client proxy bridge joining the *already running* shared
 * service, both hidden-window. The connection surface calls read-only methods only; its
 * advisory turn scan takes a single thread/list + thread/read snapshot and NEVER creates, resumes,
 * claims, approves, or interrupts a turn — resuming would deliver a hung approval request to this
 * client, whose session library auto-answers with -32601 (i.e. cancelling the user's approval). Chat
 * visibility is never claimed: a probe cannot prove a GUI rendered, so that answer is always
 * "unknown, confirm on site".
 *
 * Usage:
 *   node diagnostics/diagnose.mjs [--state-root <dir>] [--expect auto|shared|normal]
 *                                 [--json <out.json>] [--json-stdout]
 *                                 [--skip-connect] [--app-tools-dir <dir>]
 *
 * Exit codes: 0 diagnosis completed (finding faults is success), 2 usage error, 1 internal error.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dispatchAvailability, readLaunchPointer, readLaunchRecord, verifySameLaunch } from '../launcher/plugin-link.mjs'
import { probeExeVersion } from '../launcher/platforms/common.mjs'
import { AppServerError, connectDesktopSession } from '../mcp/desktop/session.mjs'
import { createProxyTransport } from '../mcp/desktop/transport.mjs'
import {
  STATE_LABELS, TESTED_VERSIONS, buildReport, checkResult, classifyConnection, classifyEntry,
  classifyNativeTools, classifyTurnScan, classifyVersion, classifyVisibility,
} from './diagnose-lib.mjs'
import { judgeConnectionLayer, probeInstallLayer } from './native-tools.mjs'

const CONNECT_TIMEOUT_MS = 6000
const SESSION_TIMEOUT_MS = 8000
/** The advisory turn scan turn-reads at most this many running-state threads (bounded snapshot). */
const TURN_SCAN_THREAD_LIMIT = 5

const SAMPLE_NAMES = Object.freeze(['win32', 'darwin', 'linux'])
const SAMPLE_PLACEHOLDER = '__SAMPLE_DIR__'
const RECORD_NAME = 'launch-record.json'
const POINTER_NAME = 'current-launch.json'

/**
 * Materialize one shipped platform sample into a fresh temp dir (self-created, removed after the
 * run) and diagnose it offline: the sample's paths are placeholders, so the connection dial and
 * the version probe are skipped and marked unknown. This is the no-install smoke path: it proves
 * the diagnostic itself works and shows the nine-state vocabulary on a multi-platform fixture.
 */
function materializeSample(name) {
  if (!SAMPLE_NAMES.includes(name)) throw new Error(`--sample must be one of ${SAMPLE_NAMES.join('|')} (got ${JSON.stringify(name)})`)
  const templatePath = join(import.meta.dirname, 'samples', `${name}.json`)
  const template = JSON.parse(readFileSync(templatePath, 'utf8'))
  const dir = mkdtempSync(join(tmpdir(), 'sw-diag-sample-'))
  const launchDir = template.pointer.dir.replaceAll(SAMPLE_PLACEHOLDER, dir)
  mkdirSync(launchDir, { recursive: true })
  writeFileSync(join(dir, POINTER_NAME), JSON.stringify(template.pointer, (key, value) => (typeof value === 'string' ? value.replaceAll(SAMPLE_PLACEHOLDER, dir) : value), null, 2), 'utf8')
  writeFileSync(join(launchDir, RECORD_NAME), JSON.stringify(template.record, (key, value) => (typeof value === 'string' ? value.replaceAll(SAMPLE_PLACEHOLDER, dir) : value), null, 2), 'utf8')
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }
}

function parseArgs(argv) {
  const out = { stateRoot: null, expect: 'auto', json: null, jsonStdout: false, skipConnect: false, appToolsDir: null, sample: null, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = () => {
      const eq = arg.indexOf('=')
      return eq >= 0 ? arg.slice(eq + 1) : argv[++i]
    }
    if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--state-root' || arg.startsWith('--state-root=')) out.stateRoot = resolve(value())
    else if (arg === '--expect' || arg.startsWith('--expect=')) {
      out.expect = value()
      if (!['auto', 'shared', 'normal'].includes(out.expect)) throw new Error(`--expect must be auto|shared|normal (got ${JSON.stringify(out.expect)})`)
    } else if (arg === '--json' || arg.startsWith('--json=')) out.json = resolve(value())
    else if (arg === '--json-stdout') out.jsonStdout = true
    else if (arg === '--skip-connect') out.skipConnect = true
    else if (arg === '--app-tools-dir' || arg.startsWith('--app-tools-dir=')) out.appToolsDir = resolve(value())
    else if (arg === '--sample' || arg.startsWith('--sample=')) out.sample = value()
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

/** Liveness of the recorded launcher pid (⑥ instance judgment). Foreign pids answer null. */
function pidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM' ? true : false
  }
}

async function defaultStateRoot() {
  const platform = await import(`../launcher/platforms/${process.platform}.mjs`)
  return platform.defaultStateRoot()
}

/**
 * The connection check reuses ⑥'s own judgment pieces in the same order openVerifiedDesktopClient
 * uses (pointer → record → state gate → per-client proxy dial → codexHome pin → same-launch
 * binding), but keeps each refusal granular so the diagnostic can name which evidence failed.
 * Returns the check answer plus the native-tools connection-layer answer gathered on the same
 * session (or the reason no session was joined), and — once the same-launch binding passed —
 * the ⑦ advisory turn-scan facts (`turnsRun`, null when no session was opened). The session —
 * when one was opened — is closed by this function on every path.
 */
async function runConnectionCheck({ pointer, record: loaded, stateRoot, expectation, skipConnect }) {
  if (skipConnect) {
    return { result: classifyConnection({ skipped: true, reason: '--skip-connect (offline mode)' }), statusAnswer: { error: 'skipped: --skip-connect' }, turnsRun: null }
  }
  if (!pointer.ok) {
    return { result: classifyConnection({ stage: 'record', code: pointer.code, reason: pointer.reason, expectation }), statusAnswer: { error: `skipped: no verified launch record (${pointer.code})` }, turnsRun: null }
  }
  if (!loaded.ok) {
    return { result: classifyConnection({ stage: 'record', code: loaded.code, reason: loaded.reason }), statusAnswer: { error: `skipped: no verified launch record (${loaded.code})` }, turnsRun: null }
  }
  const gate = dispatchAvailability(loaded.record)
  if (!gate.allowed) {
    return { result: classifyConnection({ stage: 'gate', code: gate.code, reason: gate.reason ?? '' }), statusAnswer: { error: `skipped: launch state ${gate.code}` }, turnsRun: null }
  }
  const exe = loaded.record.service?.exe
  if (typeof exe !== 'string' || exe === '') {
    return { result: classifyConnection({ stage: 'gate', code: 'exe', reason: 'the launch record carries no service executable' }), statusAnswer: { error: 'skipped: no recorded service executable' }, turnsRun: null }
  }
  const startedAt = Date.now()
  let transport = null
  let session = null
  try {
    transport = await createProxyTransport({ exe, sock: loaded.endpoints.sockPath, handshakeTimeoutMs: CONNECT_TIMEOUT_MS })
    session = await connectDesktopSession({
      transport,
      clientName: 'sw-diagnostics',
      expectedCodexHome: loaded.record.codexHome,
      grants: ['mcpServerStatus/list'],
      timeoutMs: SESSION_TIMEOUT_MS,
    })
  } catch (error) {
    try { session?.close() } catch { /* already gone */ }
    try { transport?.close() } catch { /* already gone */ }
    // AppServerError keeps its own `.code` fixed at 'app-server-error'; the wire code lives on
    // `.appServerCode` — the codexHome pin refusal is identified there.
    if (error instanceof AppServerError && error.appServerCode === 'codex-home-mismatch') {
      // The captured group already carries its JSON quoting from the refusal message itself.
      const answered = /codexHome ("(?:[^"\\]|\\.)*")/.exec(error.message)?.[1] ?? '(unreadable)'
      return { result: classifyConnection({ stage: 'handshake', answeredHome: answered }), statusAnswer: { error: 'skipped: the connection was refused (codexHome mismatch)' }, turnsRun: null }
    }
    return { result: classifyConnection({ stage: 'dial', error: error instanceof Error ? error.message : String(error) }), statusAnswer: { error: `skipped: the endpoint did not accept a connection (${error instanceof Error ? error.message : String(error)})` }, turnsRun: null }
  }
  try {
    const binding = await verifySameLaunch({ session, record: loaded.record })
    if (!binding.ok) {
      return { result: classifyConnection({ stage: 'bind', code: binding.code, reason: binding.reason }), statusAnswer: { error: `skipped: the same-launch binding refused (${binding.code})` }, turnsRun: null }
    }
    let statusAnswer
    try {
      statusAnswer = { answer: await session.call('mcpServerStatus/list', {}, { timeoutMs: SESSION_TIMEOUT_MS }) }
    } catch (error) {
      statusAnswer = { error: error instanceof Error ? error.message : String(error) }
    }
    // Advisory turn-activity snapshot on the verified connection — one read-only thread/list +
    // thread/read snapshot (scanTurns); never creates, resumes, claims, approves, or interrupts.
    const turnsRun = await scanTurns(session)
    return {
      result: classifyConnection({ stage: 'established', servicePid: binding.pid, latencyMs: Date.now() - startedAt }),
      statusAnswer,
      turnsRun,
    }
  } finally {
    try { session?.close() } catch { /* already gone */ }
    try { transport?.close() } catch { /* already gone */ }
  }
}

/**
 * Advisory read-only snapshot: does the recorded launch currently have any `inProgress` turns?
 * One `thread/list` page, then `thread/read {includeTurns}` for threads not clearly idle (bounded).
 * READ-ONLY by construction: no create, no resume, no claim, no approve, no interrupt, no turn is
 * ever started, and no background sampling or timeout guessing is added. Conversation content
 * never leaves the server: list entries carry a `preview` of the user's text, so every entry is
 * projected to id + status word before anything else happens; turn reads contribute counts and
 * status words only.
 */
function projectListedThread(entry) {
  const status = entry?.status
  const statusType = typeof status === 'string'
    ? status
    : (status !== null && typeof status === 'object' && typeof status.type === 'string' ? status.type : null)
  return { id: typeof entry?.id === 'string' && entry.id !== '' ? entry.id : null, statusType }
}

async function turnFacts(session, threadId) {
  const read = await session.call('thread/read', { threadId, includeTurns: true }, { timeoutMs: SESSION_TIMEOUT_MS })
  const turns = Array.isArray(read?.thread?.turns) ? read.thread.turns : []
  const statuses = [...new Set(turns.map((turn) => (typeof turn?.status === 'string' ? turn.status : null)).filter((status) => status !== null))]
  return {
    turnCount: turns.length,
    inProgressTurns: turns.filter((turn) => turn?.status === 'inProgress').length,
    statuses,
  }
}

async function scanTurns(session) {
  try {
    const page = await session.call('thread/list', {}, { timeoutMs: SESSION_TIMEOUT_MS })
    if (!Array.isArray(page?.data)) return { error: 'thread/list answered no data array' }
    const listed = page.data.map(projectListedThread)
    const running = listed.filter((thread) => thread.id !== null && thread.statusType !== 'idle')
    const targets = running.slice(0, TURN_SCAN_THREAD_LIMIT)
    const threads = []
    let readActive = 0
    for (const target of targets) {
      try {
        threads.push({ id: target.id, statusType: target.statusType, ...(await turnFacts(session, target.id)) })
        readActive += 1
      } catch (error) {
        threads.push({ id: target.id, statusType: target.statusType, turnCount: null, inProgressTurns: null, statuses: [], readError: error instanceof Error ? error.message : String(error) })
      }
    }
    return {
      threadCount: listed.length,
      activeCount: running.length,
      readActive,
      truncated: running.length > targets.length,
      openCursor: page.nextCursor !== null && page.nextCursor !== undefined,
      threads,
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

async function diagnose(options) {
  const stateRoot = options.stateRoot ?? await defaultStateRoot()
  const startedAt = new Date().toISOString()
  const pointer = readLaunchPointer({ stateRoot })
  const loaded = pointer.ok ? readLaunchRecord({ stateRoot, pointer: pointer.pointer }) : null
  const gate = loaded?.ok === true ? dispatchAvailability(loaded.record) : null

  const entry = classifyEntry({
    pointerCode: pointer.ok ? 'present' : pointer.code,
    recordCode: loaded === null ? null : (loaded.ok ? 'present' : loaded.code),
    availabilityCode: gate?.code ?? null,
    launcherAlive: pointer.ok ? pidAlive(pointer.pointer.pid) : null,
    desktopPid: loaded?.ok === true ? loaded.record.desktop?.pid ?? null : null,
    expectation: options.expect,
  })

  const record = loaded?.ok === true ? loaded.record : null
  let version
  if (options.sampleMode === true) {
    version = checkResult('unverified', { known: false, detail: 'sample mode: the record carries placeholder paths, so the version probe is not applicable' })
  } else if (record === null) {
    version = checkResult('unverified', { known: false, detail: 'no launch record: no recorded service version to compare against' })
  } else {
    const exe = record.service?.exe
    const exeExists = typeof exe === 'string' && exe !== '' ? existsSync(exe) : false
    version = classifyVersion({
      recordedVersion: record.service?.version ?? null,
      currentVersion: exeExists === true ? probeExeVersion(exe) : null,
      exeExists,
    })
  }

  const connectionRun = await runConnectionCheck({ pointer, record: loaded, stateRoot, expectation: options.expect, skipConnect: options.skipConnect })
  const connection = connectionRun.result
  const turns = classifyTurnScan(connectionRun.turnsRun ?? null)

  const visibility = classifyVisibility()

  const installProbe = probeInstallLayer(options.appToolsDir)
  const connectionLayer = judgeConnectionLayer(connectionRun.statusAnswer)
  const nativeTools = classifyNativeTools({ install: installProbe.verdict, connection: connectionLayer, installProbe })

  const report = buildReport({
    stateRoot,
    expectation: options.expect,
    platform: process.platform,
    checks: { entry, version, connection, turns, visibility, nativeTools },
    startedAt,
    skipped: options.skipConnect ? ['connection dial (--skip-connect)'] : [],
  })
  return { report, versionBandNotes: versionBandNotes({ installProbe, version }) }
}

/** ⑦ retest triggers (RESULTS.md §判据 #4): any version change means the whole criterion set
 *  must be re-tested — an advisory note, never folded into the fault verdicts. */
function versionBandNotes({ installProbe, version }) {
  const notes = []
  if (version.status === 'version-drift') {
    notes.push(`⑦ 复测触发器：服务版本已离开启动记录；实测判据绑定 codex-cli ${TESTED_VERSIONS.codexCli}，任一版本变化需整套复测（experiments/native-compat/RESULTS.md）。`)
  }
  if (installProbe.resolved.version !== null && installProbe.versionBand.matches === false) {
    notes.push(`⑦ 复测触发器：codex-app-tools 缓存版本 ${installProbe.resolved.version} 不是实测带 ${installProbe.versionBand.tested}。`)
  }
  return notes
}

function printHuman(report, notes, { toStderr = false } = {}) {
  const out = (text) => { if (toStderr) console.error(text); else console.log(text) }
  const line = (name, check) => {
    const mark = check.known ? '' : ' (unknown)'
    out(` ${name.padEnd(12)}: ${STATE_LABELS[check.status]} [${check.status}]${mark} — ${check.detail}`)
  }
  out(`SuperWorker environment diagnosis — ${report.platform} @ ${report.stateRoot}`)
  out(` overall    : ${STATE_LABELS[report.overall.status]} [${report.overall.status}] — ${report.overall.detail}`)
  out(` advice     : ${report.overall.advice}`)
  line('entry', report.checks.entry)
  line('version', report.checks.version)
  line('connection', report.checks.connection)
  line('turns', report.checks.turns)
  const turnKind = report.checks.turns?.evidence?.classification?.kind
  if (['insufficient-evidence', 'awaiting-approval', 'suspected-stall', 'running'].includes(turnKind)) {
    out(` turnsNote  : ${report.checks.turns.evidence.classification.title} — ${report.checks.turns.advice}`)
  }
  line('visibility', report.checks.visibility)
  line('nativeTools', report.checks.nativeTools)
  if (report.coverage.unverified.length > 0) {
    out(` unverified : ${report.coverage.unverified.join(', ')}`)
  }
  for (const note of notes) out(` note       : ${note}`)
  out(' read-only  : no service started, no session created, no config changed')
}

async function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`[diagnostics] ${error instanceof Error ? error.message : String(error)}`)
    console.error('usage: node diagnostics/diagnose.mjs [--state-root <dir>] [--expect auto|shared|normal] [--json <out.json>] [--json-stdout] [--skip-connect] [--app-tools-dir <dir>] [--sample win32|darwin|linux]')
    return 2
  }
  if (options.help) {
    console.log('usage: node diagnostics/diagnose.mjs [--state-root <dir>] [--expect auto|shared|normal]')
    console.log('                                     [--json <out.json>] [--json-stdout] [--skip-connect]')
    console.log('                                     [--app-tools-dir <dir>] [--sample win32|darwin|linux]')
    console.log('read-only diagnosis of the shared desktop launch: entry / connection / visibility / native')
    console.log('tools are judged separately, plus an advisory turn scan (read-only snapshot; never')
    console.log('creates, resumes, claims, approves, or interrupts a turn); no service is started, no')
    console.log('except the optional --json report file (and the --sample temp copy, removed after).')
    return 0
  }
  if (options.sample !== null && options.sample !== undefined) {
    // Sample smoke: offline by definition (placeholder paths), cleaned up after the run.
    let sample = null
    try {
      sample = materializeSample(options.sample)
      const { report, versionBandNotes: notes } = await diagnose({ ...options, stateRoot: sample.dir, skipConnect: true, sampleMode: true })
      printHuman(report, [...notes, `sample: ${options.sample} materialized from diagnostics/samples/${options.sample}.json (temp copy removed after this run)`], { toStderr: options.jsonStdout })
      if (options.json !== null) {
        mkdirSync(resolve(options.json, '..'), { recursive: true })
        writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
        console.log(` json       : ${options.json}`)
      }
      if (options.jsonStdout) console.log(JSON.stringify(report, null, 2))
      return 0
    } finally {
      try { sample?.cleanup() } catch { /* nothing to clean */ }
    }
  }
  const { report, versionBandNotes: notes } = await diagnose(options)
  printHuman(report, notes, { toStderr: options.jsonStdout })
  if (options.json !== null) {
    mkdirSync(resolve(options.json, '..'), { recursive: true })
    writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    console.log(` json       : ${options.json}`)
  }
  if (options.jsonStdout) {
    // The machine-readable envelope alone on stdout; the human block went to stderr.
    console.log(JSON.stringify(report, null, 2))
  }
  return 0
}

const invokedDirectly = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code }).catch((error) => {
    console.error(`[diagnostics] failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
