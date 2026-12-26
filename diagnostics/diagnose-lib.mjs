/**
 * The cross-platform environment diagnostic: pure judgment core (no I/O, no child processes).
 *
 * Nine result states (the node spec's vocabulary), each with a stable English code, a Chinese
 * label and a recovery advice line. Every check answers with one of these codes plus an explicit
 * known/unknown mark: a check that could not gather evidence answers `unverified` and says what
 * is missing — it never guesses. Chat visibility is *always* unverified from a probe: no probe
 * can prove a GUI rendered, so only the user on the machine can confirm it.
 *
 * Basis: ⑥'s connection judgment (launcher/plugin-link.mjs refusal codes and the launch-record
 * gate) and ⑦'s compatibility conclusions (experiments/native-compat/RESULTS.md — the three-layer
 * codex_app criteria, the approver-strand criterion and the version-bound retest trigger). Both
 * are read-only facts; this module never starts a service, never creates a session, never touches
 * configuration. ⑦'s approver-strand reading (criterion #3: "审批人掉线 + 轮次 inProgress 无进展")
 * is carried *inside* this fixed vocabulary — never as a tenth state.
 */

export const DIAGNOSTIC_SCHEMA = 1

/** The nine states, in reporting order (priority for the overall verdict is separate). */
export const STATE_CODES = Object.freeze([
  'missing-dependency',
  'version-drift',
  'normal-entry',
  'desktop-not-open',
  'stale-launch',
  'identity-mismatch',
  'shared-service-available',
  'native-tools-limited',
  'unverified',
])

export const STATE_LABELS = Object.freeze({
  'missing-dependency': '缺依赖',
  'version-drift': '版本变化',
  'normal-entry': '普通入口',
  'desktop-not-open': '桌面未开',
  'stale-launch': '旧连接',
  'identity-mismatch': '权限不匹配',
  'shared-service-available': '共享服务可用',
  'native-tools-limited': '原生工具受限',
  unverified: '未检测',
})

/**
 * The version band ⑦'s results are proven against (RESULTS.md §复测触发器: any change means the
 * whole criterion set must be re-tested). The diagnostic reports out-of-band as an explicit
 * advisory note — it is evidence honesty, not a fault verdict.
 */
export const TESTED_VERSIONS = Object.freeze({
  codexCli: '0.180.0-alpha.5.1',
  appToolsCache: '26.1218.51550',
})

/**
 * The version token of a probe line: the recorded and freshly probed versions carry the CLI's
 * own banner prefix ("codex-cli 0.180.0-alpha.5.1"), while the ⑦ band is the bare version —
 * compare (and name drift with) the version token itself so a recording format can never turn
 * the in-band case into a false retest trigger. Text without a version token stays verbatim.
 */
export function versionCore(text) {
  const raw = String(text ?? '')
  const match = /\d+\.\d+\.\d+[-+.\w]*/.exec(raw)
  return match === null ? raw : match[0]
}

const ADVICE = Object.freeze({
  'missing-dependency': '安装或修复 Codex CLI（走安装入口，诊断本身不改任何配置），或用 SW_CODEX_EXE 明确指向可执行文件；修复后重开共享桌面入口。',
  'version-drift': '重开共享桌面入口：重新启动会用当前版本创建新服务与新记录；版本已离开 ⑦ 实测带时，兼容性判据需整套复测后再下结论。',
  'normal-entry': '这不是故障：普通入口保留规划与 DSH 能力。需要桌面派单时，从共享入口打开一次桌面。',
  'desktop-not-open': '从共享入口打开桌面（一次启动创建一个专属服务）；打开后重跑诊断。',
  'stale-launch': '记录属于已结束的旧启动：重开共享桌面入口建立新启动；旧记录与旧确认一律作废，不会被自动接管。',
  'identity-mismatch': '连接上的服务身份与记录不符：不得在该连接上派发。重开共享桌面入口，让记录、服务与连接三方重新一致。',
  'shared-service-available': '无需恢复：连接已建立且身份三方一致，可以派单。聊天可见性仍需用户在现场确认（探针无法证明 GUI 渲染）。',
  'native-tools-limited': '按 ⑦ 判据当前连接不承载桌面原生工具：需要 codex_app 能力时使用普通入口；缺安装件时先用 ⑦ 的复跑命令核对缓存。',
  unverified: '证据不足，无法下结论：补齐前提后重跑；涉及界面显示的，由用户现场确认，探针绝不代替用户确认。',
})

/**
 * Advice overrides for the two `shared-service-available` sub-paths where the default line would
 * overclaim (m1): an entry-only answer never proves the connection, and a desktop-lost answer
 * means dispatch is paused — "可以派单" would contradict the evidence.
 */
const ENTRY_ONLY_ADVICE = '记录在位（⑥ 实例判定通过）；连接面另测：连接是否建立由 connection 检查单独判定，聊天可见仍需用户现场确认。'
const DESKTOP_LOST_ADVICE = '同一桌面重连前派发暂停（⑥ desktop-lost 态明令暂停派发）：等同一桌面重连，或重开共享桌面入口；恢复派发前重跑诊断确认。'
const VERSION_ONLY_ADVICE = '版本核对通过；连接是否建立由 connection 检查单独判定，聊天可见仍需用户现场确认。'

/** One recovery-advice line per state code. */
export function adviceFor(code) {
  return ADVICE[code] ?? ADVICE.unverified
}

function isKnown(value) {
  return value !== null && typeof value === 'object' && typeof value.status === 'string'
}

/** Build one check answer; the status must be one of the nine codes. */
export function checkResult(status, { known = true, detail = '', advice = null, evidence = null } = {}) {
  if (!STATE_CODES.includes(status)) throw new Error(`checkResult: unknown status code ${JSON.stringify(status)}`)
  return {
    status,
    label: STATE_LABELS[status],
    known,
    detail: String(detail),
    advice: advice ?? adviceFor(status),
    ...(evidence === null ? {} : { evidence }),
  }
}

/** An unknown answer is always `unverified`, and must name what evidence is missing. */
export function unknownResult(detail, { evidence = null } = {}) {
  return checkResult('unverified', { known: false, detail, advice: adviceFor('unverified'), evidence })
}

/* --------------------------------------------------------- entry check (入口可用) */

/**
 * Entry evidence from ⑥'s instance judgment alone: the protected pointer + launch record + the
 * state gate. `facts` = { pointerCode, recordCode, availabilityCode, launcherAlive, desktopPid }.
 * `launcherAlive` is null when it could not be judged (sample records, foreign pid).
 * This proves the shared *launch* is open — never that a window is visible.
 */
export function classifyEntry({ pointerCode, recordCode = null, availabilityCode = null, launcherAlive = null, desktopPid = null, expectation = 'auto' }) {
  const evidence = {
    pointer: pointerCode,
    record: recordCode,
    availability: availabilityCode,
    launcherAlive,
    desktopPidRecorded: typeof desktopPid === 'number' && desktopPid >= 1,
  }
  if (pointerCode === 'no-launcher') {
    // No current record. The expectation decides the framing; both are known facts about the
    // record store, neither is a fault verdict.
    return expectation === 'shared'
      ? checkResult('desktop-not-open', { detail: 'no shared desktop launch is recorded (no current-launch pointer); the shared entry is not open now', evidence })
      : checkResult('normal-entry', { detail: 'no shared desktop launch is recorded; the normal entry keeps planning and DSH (the shared entry is simply not open)', evidence })
  }
  if (pointerCode === 'corrupt') {
    return checkResult('stale-launch', { detail: 'the launch pointer is unreadable/corrupt; the recorded launch cannot be claimed', evidence })
  }
  if (recordCode === 'stale') {
    return checkResult('stale-launch', { detail: 'the recorded launch directory or record is gone (the desktop was closed and the launch recycled)', evidence })
  }
  if (recordCode === 'corrupt') {
    return checkResult('stale-launch', { detail: 'the launch record is unreadable/corrupt; the recorded launch cannot be verified', evidence })
  }
  if (availabilityCode === 'open') {
    const desktopOnline = launcherAlive === true && evidence.desktopPidRecorded
      ? 'yes (launcher process alive and a validated desktop pid is recorded; per the ⑥ instance judgment)'
      : 'unknown'
    evidence.desktopOnline = desktopOnline
    return checkResult('shared-service-available', { detail: 'the recorded launch is open per the protected record (⑥ instance judgment); connection re-verification is a separate check', advice: ENTRY_ONLY_ADVICE, evidence })
  }
  if (availabilityCode === 'desktop-lost') {
    evidence.desktopOnline = launcherAlive === true ? 'no (the desktop connection dropped; the same desktop may reconnect)' : 'unknown'
    return checkResult('shared-service-available', {
      detail: 'the launch is open but the desktop connection dropped: dispatch pauses until the same desktop reconnects',
      advice: DESKTOP_LOST_ADVICE,
      evidence,
    })
  }
  if (availabilityCode === 'faulted' || availabilityCode === 'draining') {
    return checkResult('stale-launch', { detail: `the recorded launch is ${availabilityCode}: the bridge or service ended abnormally and nothing restarts on its own`, evidence })
  }
  if (availabilityCode === 'starting') {
    return checkResult('desktop-not-open', { detail: 'the launch is still starting; no desktop peer has been validated yet', evidence })
  }
  return unknownResult(`the launch state gate answered ${JSON.stringify(availabilityCode)}; no conclusion`, { evidence })
}

/* --------------------------------------------------------- version check (版本变化) */

/**
 * Compare the recorded service version with a fresh probe of the recorded executable.
 * `facts` = { recordedVersion, currentVersion, exeExists, probeWorked }.
 * A version match alone is not "service available": it only clears the version question.
 */
export function classifyVersion({ recordedVersion = null, currentVersion = null, exeExists = null }) {
  const recordedCore = versionCore(recordedVersion)
  const currentCore = versionCore(currentVersion)
  const evidence = { recorded: recordedVersion, current: currentVersion, recordedCore, currentCore, exeExists, testedBand: TESTED_VERSIONS.codexCli }
  if (exeExists === false) {
    return checkResult('missing-dependency', { detail: 'the recorded service executable no longer exists on disk', evidence })
  }
  if (recordedVersion === null) {
    return unknownResult('the launch record carries no verified service version', { evidence })
  }
  if (currentVersion === null) {
    return unknownResult('the service executable could not be version-probed', { evidence })
  }
  if (currentCore !== recordedCore) {
    return checkResult('version-drift', { detail: `the service executable changed version since the launch (recorded ${JSON.stringify(recordedVersion)}, now ${JSON.stringify(currentVersion)})`, evidence })
  }
  if (currentCore !== TESTED_VERSIONS.codexCli) {
    // Known and matching the record — but outside the band ⑦'s criteria were proven on. The
    // check passes; the out-of-band fact rides along as the detail line.
    return checkResult('shared-service-available', { detail: `version matches the recorded launch (${currentCore}); it is outside the version band ⑦'s criteria were proven on — retest trigger`, advice: VERSION_ONLY_ADVICE, evidence })
  }
  return checkResult('shared-service-available', { detail: `version matches the recorded launch and the ⑦ tested band (${currentCore})`, advice: VERSION_ONLY_ADVICE, evidence })
}

/* ----------------------------------------------------- connection check (连接已建立) */

/**
 * Judge one connection attempt. `facts`:
 * - skipped:        { skipped: true, reason }
 * - refused:        { stage: 'record'|'gate', code, reason }   — ⑥'s refusal codes
 * - dialFailed:     { stage: 'dial', error }                    — proxy/handshake failure
 * - homeMismatch:   { stage: 'handshake', answeredHome }        — the codexHome pin refused
 * - bindRefused:    { stage: 'bind', code, reason }             — verifySameLaunch refusal
 * - established:    { stage: 'established', servicePid, latencyMs }
 */
export function classifyConnection(facts) {
  if (facts.skipped === true) {
    return unknownResult(`the connection check was skipped: ${facts.reason ?? 'no reason given'}`)
  }
  if (facts.stage === 'record' || facts.stage === 'gate') {
    // ⑥ refused before any dial: map its own codes onto the diagnostic vocabulary.
    if (facts.code === 'no-launcher') return classifyEntry({ pointerCode: 'no-launcher', expectation: facts.expectation ?? 'auto' })
    if (facts.code === 'stale') return checkResult('stale-launch', { detail: facts.reason })
    if (facts.code === 'corrupt') return checkResult('stale-launch', { detail: facts.reason })
    if (facts.code === 'faulted' || facts.code === 'draining') return checkResult('stale-launch', { detail: facts.reason })
    if (facts.code === 'desktop-lost') return checkResult('shared-service-available', { detail: facts.reason, advice: DESKTOP_LOST_ADVICE })
    if (facts.code === 'starting') return checkResult('desktop-not-open', { detail: facts.reason })
    if (facts.code === 'exe') return checkResult('missing-dependency', { detail: facts.reason })
    if (facts.code === 'version') return checkResult('version-drift', { detail: facts.reason })
    if (facts.code === 'identity') return checkResult('identity-mismatch', { detail: facts.reason })
    if (facts.code === 'connect') return checkResult('stale-launch', { detail: facts.reason })
    return unknownResult(facts.reason ?? 'the connection gate refused without a known code')
  }
  if (facts.stage === 'dial') {
    return checkResult('stale-launch', { detail: `the recorded endpoint did not accept a connection: ${facts.error} — the launch has ended or its service died` })
  }
  if (facts.stage === 'handshake') {
    return checkResult('identity-mismatch', { detail: `the service answered from a different codexHome (${facts.answeredHome ?? '(unreadable)'}); the connection was refused and torn down` })
  }
  if (facts.stage === 'bind') {
    if (facts.code === 'version') return checkResult('version-drift', { detail: facts.reason })
    if (facts.code === 'identity') return checkResult('identity-mismatch', { detail: facts.reason })
    if (facts.code === 'exe') return checkResult('missing-dependency', { detail: facts.reason })
    return checkResult('identity-mismatch', { detail: facts.reason })
  }
  if (facts.stage === 'established') {
    return checkResult('shared-service-available', {
      detail: `connected through the per-client proxy bridge; initialize pinned the recorded codexHome and server/diagnostics answered the recorded service pid (${facts.servicePid})`,
      evidence: { servicePid: facts.servicePid ?? null, latencyMs: facts.latencyMs ?? null, transport: 'proxy (shared)' },
    })
  }
  return unknownResult('the connection attempt produced no known evidence shape')
}

/* ---------------------------------------------------- turn scan (轮次搁浅，建议性) */

/**
 * ⑦ criterion #3's identifiable reading: "审批人掉线 + 轮次 inProgress 无进展" — a turn left
 * inProgress strands forever, because a hung approval request is never re-delivered to another
 * client; recovery needs a new client to claim the thread (`thread/resume`) or a manual stop.
 * This diagnostic takes ONE read-only snapshot and never resumes or interrupts anything —
 * resuming would deliver the hung approval request to the diagnostic itself, whose session
 * library auto-answers server requests with -32601, i.e. it would cancel the user's approval.
 *
 * `reading` is the scan fact set diagnose.mjs gathered (thread/list page + per-thread
 * `thread/read`): { error?, threadCount, activeCount, readActive, truncated, openCursor?,
 * threads: [{ id, statusType, turnCount, inProgressTurns, statuses }] } — ids and turn-status
 * words only, never thread names, previews or turn input (no conversation content leaves the
 * service). `activeCount` counts listed threads not clearly idle; `readActive` counts those
 * actually turn-read. The reading rides inside the nine-state vocabulary: the approval-binding
 * break maps to 权限不匹配 (the connection is healthy but no approver can be bound to the hung
 * request — like an identity refusal, that turn cannot be dispatched to); the all-clear maps
 * to 共享服务可用; an unanswerable or incomplete scan stays 未检测.
 */
export function classifyTurnScan(reading) {
  if (reading === null || typeof reading !== 'object') {
    return unknownResult('the advisory turn scan did not run (no verified connection or --skip-connect)')
  }
  if (typeof reading.error === 'string' && reading.error.length > 0) {
    return unknownResult(`the read-only turn scan did not answer: ${reading.error.slice(0, 200)} — whether a turn is stranded stays unknown`, { evidence: reading })
  }
  const threads = Array.isArray(reading.threads) ? reading.threads : []
  const scope = `listed ${reading.threadCount ?? threads.length} thread(s), ${reading.activeCount ?? 0} in a running state, turn-read ${reading.readActive ?? 0} of them${reading.truncated === true ? ' (scan capped)' : ''}`
  const stranded = threads.filter((thread) => thread?.inProgressTurns > 0)
  if (stranded.length > 0) {
    const turns = stranded.reduce((sum, thread) => sum + thread.inProgressTurns, 0)
    return checkResult('identity-mismatch', {
      detail: `${turns} turn(s) sit inProgress across ${stranded.length} thread(s) (${scope}): per ⑦, an inProgress turn with no bound approver is stranded — the hung approval request is never re-delivered and the turn waits indefinitely (single snapshot; the no-progress observation is confirmed on site). This scan is read-only: it never resumes, claims or interrupts anything.`,
      advice: '轮次搁浅（⑦判据#3，建议性读数）：悬起的审批请求不转投，轮次无限期挂起。恢复需新客户端 thread/resume 认领该线程，或人工停止该轮；诊断只读，绝不代替你 resume 或打断。',
      evidence: reading,
    })
  }
  const incomplete = reading.truncated === true
    || (reading.readActive ?? 0) < (reading.activeCount ?? 0)
    || (reading.openCursor ?? false) === true
  if (incomplete) {
    return unknownResult(`the turn scan could not cover every listed thread (${scope}) — whether a turn is stranded stays unknown`, { evidence: reading })
  }
  return checkResult('shared-service-available', {
    detail: `no running turn visible on the recorded launch (${scope}): nothing stranded by the ⑦ approver-offline shape in this single snapshot (a stranded turn keeps its thread in a running state — exactly what this scan looks for)`,
    evidence: reading,
  })
}

/* ------------------------------------------------- visibility check (聊天可见) */

/**
 * The fixed honesty answer: a probe cannot prove a GUI rendered anything, so chat visibility is
 * *always* unknown and the user must confirm it on the machine. There is no code path in this
 * diagnostic that returns a positive visibility verdict.
 */
export function classifyVisibility() {
  return checkResult('unverified', {
    known: false,
    detail: 'GUI rendering cannot be proven by any read-only probe: whether the SuperWorker chat is visible in the desktop sidebar must be confirmed by the user on the machine',
    advice: '由用户现场确认：在桌面侧栏查看本次 SuperWorker 聊天是否真实出现。探针不代替用户确认。',
    evidence: { probed: false, byDesign: 'visibility is a human confirmation, never a probe result' },
  })
}

/* --------------------------------------------- native tools check (原生工具受限) */

/**
 * ⑦'s three-layer codex_app judgment (RESULTS.md §判据): "available" needs install present AND
 * the codex_app entry connected on the current connection AND a tool listed+called on a thread.
 * The diagnostic never creates threads, so the third layer can never be proven here — per ⑦,
 * missing any layer reports *unavailable* (受限), never available. The reason line distinguishes
 * 缺安装件 (install layer fails) from 缺桌面绑定 / 共享形态不承载 (connection layer not proven).
 * `facts` = { install: {state, reason, version?}, connection: {state, reason, entries?} } with
 * ⑦ three-state layer values 'verified' | 'unavailable' | 'unknown'.
 */
export function classifyNativeTools({ install, connection, installProbe = null }) {
  const layers = {
    install: { ...install },
    connection: { ...connection },
    // The invocation layer is structurally out of reach for a read-only diagnostic (⑦ layer 4
    // needs the desktop process tree and a dispatch thread this tool must never create).
    invocation: { state: 'unknown', reason: 'a read-only diagnostic never creates a dispatch thread, so a tool invocation cannot be proven here (⑦ keeps this layer out of reach for isolated probes)' },
  }
  const evidence = { layers, ...(installProbe === null ? {} : { installProbe: { root: installProbe.resolved.root, version: installProbe.resolved.version, versionBand: installProbe.versionBand } }) }
  if (install.state === 'unavailable') {
    return checkResult('native-tools-limited', {
      detail: `缺安装件: ${install.reason} — install-layer evidence per ⑦`,
      evidence,
    })
  }
  if (install.state === 'unknown') {
    return checkResult('native-tools-limited', {
      detail: `install layer could not be read: ${install.reason}`,
      evidence,
    })
  }
  if (connection.state === 'verified') {
    const entries = Array.isArray(connection.entries) ? connection.entries : []
    const codexApp = entries.find((entry) => entry?.name === 'codex_app')
    if (codexApp === undefined) {
      return checkResult('native-tools-limited', {
        detail: '该版本共享连接不承载桌面原生工具，普通入口保留此能力（codex_app absent from the connection status; the expected shared-mode reading per ⑦）',
        evidence,
      })
    }
    // Even a present entry is not "available" without the thread-level listing+call layer:
    // ⑦ is fail-closed on purpose. ⑦'s criterion #1 also demands runtimeStatus='connected' on
    // the connection layer: a present-but-not-connected entry leaves that layer unmet, and the
    // detail must say so instead of reading the entry as if only the third layer were missing.
    const connected = codexApp.runtimeStatus === 'connected'
    return checkResult('native-tools-limited', {
      detail: connected
        ? `codex_app appears on the connection (${JSON.stringify(codexApp.runtimeStatus)}) but the thread-level listing+invocation layer cannot be proven without creating a dispatch thread, which a diagnostic must never do; per ⑦ any missing layer reports unavailable`
        : `codex_app appears on the connection but the ⑦ connection layer is unmet (连接层未满足: runtimeStatus=${JSON.stringify(codexApp.runtimeStatus ?? null)}, criterion #1 requires 'connected'); and the thread-level listing+invocation layer cannot be proven without creating a dispatch thread, which a diagnostic must never do; per ⑦ any missing layer reports unavailable`,
      evidence,
    })
  }
  return checkResult('native-tools-limited', {
    detail: `缺桌面绑定/连接层未证实: ${connection.reason} — per ⑦, a criterion layer that cannot be proven reports unavailable, not available`,
    evidence,
  })
}

/* --------------------------------------------------------- overall summary */

const OVERALL_PRIORITY = Object.freeze([
  'missing-dependency',
  'identity-mismatch',
  'version-drift',
  'stale-launch',
  'desktop-not-open',
  'shared-service-available',
  'normal-entry',
  'native-tools-limited',
  'unverified',
])

/**
 * One overall verdict from the per-check answers. ⑦ wording makes the absent codex_app entry the
 * normal shared-mode reading, not a fault — the limitation stays visible as its own check and
 * ranks below both the service verdict and the plain normal-entry answer (a machine that never
 * opened the shared entry is not "broken native tools").
 */
export function summarize(checks) {
  const values = Object.values(checks).filter(isKnown)
  const unknown = Object.entries(checks).filter(([, value]) => isKnown(value) && value.known === false).map(([name]) => name)
  let overall = unknownResult('no check produced any evidence')
  for (const code of OVERALL_PRIORITY) {
    const match = values.find((value) => value.status === code)
    if (match !== undefined) { overall = { ...match, scope: 'overall' }; break }
  }
  return {
    overall,
    unverifiedChecks: unknown,
    allKnown: unknown.length === 0,
  }
}

/**
 * The machine-readable result envelope. `checks` are already-built answers; this only wraps them
 * with identity, coverage and the red-line notes. No environment, proxy or credential fields
 * exist anywhere in this shape — the only paths carried are the launch-record facts ⑥ itself
 * exposes (identity and endpoints only, by its record schema).
 */
export function buildReport({ stateRoot, expectation, platform, checks, startedAt, skipped = [] }) {
  const { overall, unverifiedChecks } = summarize(checks)
  return {
    schema: DIAGNOSTIC_SCHEMA,
    tool: 'superworker-diagnostics',
    at: startedAt,
    platform,
    stateRoot,
    expectation,
    overall,
    checks,
    coverage: {
      unverified: unverifiedChecks,
      skipped,
      // Honest platform claims: what this run actually exercised.
      realConnection: checks.connection?.evidence?.servicePid !== undefined && checks.connection?.status === 'shared-service-available',
      guiVisibility: 'never provable by a probe — user confirmation required',
    },
    notes: [
      'read-only diagnosis: no daily service was started, no session or thread created, no quota consumed, no configuration changed',
      'turn scan (advisory, ⑦ criterion #3): one read-only thread/list + thread/read snapshot; never thread/resume or turn/interrupt — a hung approval is never claimed or cancelled by the diagnostic',
      'basis: ⑥ connection judgment (launcher/plugin-link) + ⑦ compatibility conclusions (experiments/native-compat/RESULTS.md)',
    ],
  }
}
