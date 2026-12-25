/**
 * The desktop session protocol: target verification, session creation, the single-send dispatch
 * gate, the exit guard and read-only reconciliation.
 *
 * Behaviors locked here mirror the shared-service experiments (Luna 06–09) — create with model
 * fallback disabled, pin model+effort with `thread/settings/update`, confirm a zero-turn idle
 * state immediately before the single `turn/start`, require an explicit visible confirmation
 * gate, never resend on a lost receipt, and interrupt only the turn this client dispatched.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { isInside, sameFilePath } from './session.mjs'

export class DesktopDispatchError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DesktopDispatchError'
    this.code = code
  }
}

/**
 * The standalone-connection refusal text. A private stdio server can create and verify sessions,
 * but nothing can honestly confirm what a user sees there, so this client never dispatches into
 * one; the limitation is stated instead of papered over.
 */
export const NO_SHARED_CONNECTION_NOTICE =
  'this session runs on a standalone (non-shared) app-server: nothing connects it to the running desktop, ' +
  'so no visible confirmation is possible and dispatching here would burn model quota out of sight. ' +
  'Create and verify only, or connect to the shared service through the desktop launch chain (proxy transport) before dispatching'

/* ---------------------------------------------------------------- verification pieces */

/**
 * Filesystem check that `workspaceRoot` is the repo root itself or a git worktree genuinely
 * linked to it (`.git` file pointing under `<repoRoot>/.git/worktrees/`). No git subprocess: the
 * association is judged by git's own on-disk layout, which is what "correctly associated"
 * means for a cross-repo mismatch check.
 */
export function verifyWorktreeAssociation({ workspaceRoot, repoRoot, requireBacklink = false }) {
  const isDir = (path) => {
    try { return statSync(path).isDirectory() } catch { return false }
  }
  if (typeof workspaceRoot !== 'string' || !isDir(workspaceRoot)) {
    return { ok: false, association: null, reason: `workspace root does not exist as a directory: ${workspaceRoot}` }
  }
  if (typeof repoRoot !== 'string' || !isDir(repoRoot)) {
    return { ok: false, association: null, reason: `repository root does not exist as a directory: ${repoRoot}` }
  }
  if (sameFilePath(workspaceRoot, repoRoot)) return { ok: true, association: 'root', reason: 'workspace is the repository root' }
  const repoGit = resolve(repoRoot, '.git')
  if (!existsSync(repoGit)) {
    return { ok: false, association: null, reason: `repository root carries no .git entry: ${repoRoot}` }
  }
  const workspaceGit = resolve(workspaceRoot, '.git')
  let gitStat = null
  try { gitStat = statSync(workspaceGit) } catch { gitStat = null }
  if (gitStat === null || !gitStat.isFile()) {
    return { ok: false, association: null, reason: `the workspace is not the repo root and its .git is not a worktree pointer file: ${workspaceGit}` }
  }
  let pointer = ''
  try { pointer = readFileSync(workspaceGit, 'utf8').trim() } catch { pointer = '' }
  const gitdirMatch = /^gitdir:\s*(.+)$/m.exec(pointer)
  if (gitdirMatch === null) {
    return { ok: false, association: null, reason: `the workspace .git file carries no gitdir pointer: ${workspaceGit}` }
  }
  const gitdir = resolve(workspaceRoot, gitdirMatch[1].trim())
  const worktreesBase = resolve(repoRoot, '.git', 'worktrees')
  if (!sameFilePath(dirname(gitdir), worktreesBase)) {
    return { ok: false, association: null, reason: `the workspace .git pointer targets ${gitdir}, which is outside ${worktreesBase}: this is another repository's worktree or an unrelated checkout` }
  }
  if (!isDir(gitdir)) {
    return { ok: false, association: null, reason: `the worktree pointer targets a gitdir that no longer exists (stale worktree): ${gitdir}` }
  }
  // Before an authorized dispatch, verify Git still registers this exact checkout.
  // A copied .git pointer alone can refer to another live checkout in the same repo.
  if (requireBacklink) {
    let registered = false
    try {
      const backlink = readFileSync(resolve(gitdir, 'gitdir'), 'utf8').trim()
      registered = sameFilePath(realpathSync(resolve(gitdir, backlink)), realpathSync(workspaceGit))
    } catch { /* missing registration or stale path */ }
    if (!registered) {
      return { ok: false, association: null, reason: `Git no longer registers this checkout at ${workspaceRoot}` }
    }
  }
  return { ok: true, association: 'worktree', reason: `workspace is a git worktree of the repo root (gitdir ${gitdir})` }
}

function projectRootsOf(project) {
  const roots = Array.isArray(project?.roots) ? project.roots : []
  const out = []
  for (const root of roots) {
    if (typeof root === 'string') out.push(root)
    else if (root !== null && typeof root === 'object' && typeof root.path === 'string') out.push(root.path)
  }
  return out
}

/**
 * Resolve the desktop project that owns `workspaceRoot`. A correctly associated worktree counts
 * (the project may hold the repository's main root). Zero matches, several matches, a stale
 * (vanished) root or a failed association check are all explicit refusals — never a best guess.
 */
export async function resolveProject({ session, workspaceRoot, repoRoot }) {
  const association = verifyWorktreeAssociation({ workspaceRoot, repoRoot })
  if (!association.ok) throw new DesktopDispatchError('workspace-association', association.reason)
  const answer = await session.call('project/list', {})
  const projects = Array.isArray(answer?.data) ? answer.data : []
  const allowRoots = [resolve(workspaceRoot), resolve(repoRoot)].filter((root, index, list) => list.findIndex((other) => sameFilePath(other, root)) === index)
  const matches = []
  for (const project of projects) {
    const roots = projectRootsOf(project)
    const matchedRoot = allowRoots.find((allowed) => roots.find((root) => sameFilePath(root, allowed)))
    if (matchedRoot !== undefined) matches.push({ project, matchedRoot })
  }
  if (matches.length === 0) {
    throw new DesktopDispatchError(
      'no-project',
      `no desktop project holds ${workspaceRoot} (or its repo root ${repoRoot}); the target must exist as a project before any session is created — never auto-create one`,
    )
  }
  if (matches.length > 1) {
    throw new DesktopDispatchError(
      'ambiguous-project',
      `${matches.length} desktop projects match the workspace roots (${matches.map((match) => `${match.project.id ?? '?'} ${match.project.name ?? ''}`).join('; ')}); an ambiguous target is refused`,
    )
  }
  const { project, matchedRoot } = matches[0]
  if (typeof project?.id !== 'string' || project.id === '') {
    throw new DesktopDispatchError('bad-project', `the matched project carries no id: ${JSON.stringify(project)}`)
  }
  if (!isDirExists(matchedRoot)) {
    throw new DesktopDispatchError('stale-project-root', `the matched project's root no longer exists on disk: ${matchedRoot}`)
  }
  return { projectId: project.id, projectName: project.name ?? null, matchedRoot, association }
}

function isDirExists(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

/**
 * Resolve the explicit model and effort against the served catalog. The model must be listed,
 * visible, and support the effort; nothing is ever substituted (no fallback model, no default
 * effort). `allowUnlisted` only relaxes *listing* for provider-local models a build may omit
 * from model/list — the effort check still applies and the caller still names the provider
 * explicitly.
 */
export async function resolveModel({ session, model, effort, allowUnlisted = false }) {
  if (typeof model !== 'string' || model.trim() === '') throw new DesktopDispatchError('model-mismatch', 'model must be a non-empty string')
  if (typeof effort !== 'string' || effort.trim() === '') throw new DesktopDispatchError('model-mismatch', 'effort must be a non-empty string')
  let cursor = undefined
  let entry = null
  for (let page = 0; page < 10; page += 1) {
    const answer = await session.call('model/list', cursor === undefined ? { limit: 200 } : { limit: 200, cursor })
    const data = Array.isArray(answer?.data) ? answer.data : []
    entry = data.find((item) => item !== null && typeof item === 'object' && item.id === model) ?? null
    if (entry !== null) break
    if (typeof answer?.nextCursor !== 'string' || answer.nextCursor === '') break
    cursor = answer.nextCursor
  }
  if (entry === null) {
    if (allowUnlisted) return { model, effort, listed: false, entry: null }
    throw new DesktopDispatchError('model-not-listed', `model ${JSON.stringify(model)} is not in the served catalog; refusing without substitution`)
  }
  if (entry.hidden === true) {
    throw new DesktopDispatchError('model-mismatch', `model ${JSON.stringify(model)} is hidden in the served catalog; refusing`)
  }
  const efforts = Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts.map((item) => item?.reasoningEffort) : []
  if (!efforts.includes(effort)) {
    throw new DesktopDispatchError('model-mismatch', `model ${JSON.stringify(model)} does not list effort ${JSON.stringify(effort)} (supported: ${JSON.stringify(efforts)}); refusing without substitution`)
  }
  return { model, effort, listed: true, entry }
}

/**
 * Resolve one explicitly selected skill from the installed catalog. The exact name must exist,
 * be enabled, belong to the expected plugin when one is given, and its file must exist — a
 * selection mismatch refuses the dispatch instead of silently dropping the skill.
 */
export async function resolveSkill({ session, cwd, skillName, pluginId = null }) {
  if (typeof skillName !== 'string' || skillName.trim() === '') throw new DesktopDispatchError('skill-mismatch', 'skillName must be a non-empty string')
  const answer = await session.call('skills/list', { cwds: [cwd], forceReload: true })
  const entries = Array.isArray(answer?.data) ? answer.data : []
  const entry = entries.find((item) => item !== null && typeof item === 'object' && sameFilePath(item.cwd ?? '', cwd))
  const skills = Array.isArray(entry?.skills) ? entry.skills : []
  const skill = skills.find((item) => item !== null && typeof item === 'object' && item.name === skillName) ?? null
  if (skill === null) {
    throw new DesktopDispatchError('skill-mismatch', `skill ${JSON.stringify(skillName)} is not in the installed catalog for ${cwd}; refusing instead of sending a bare text that would skip the skill body`)
  }
  if (skill.enabled !== true) {
    throw new DesktopDispatchError('skill-mismatch', `skill ${JSON.stringify(skillName)} is not enabled; refusing`)
  }
  if (pluginId !== null && skill.pluginId !== pluginId) {
    throw new DesktopDispatchError('skill-mismatch', `skill ${JSON.stringify(skillName)} belongs to plugin ${JSON.stringify(skill.pluginId)}, expected ${JSON.stringify(pluginId)}; refusing`)
  }
  if (typeof skill.path !== 'string' || !isFileExists(skill.path)) {
    throw new DesktopDispatchError('skill-mismatch', `skill ${JSON.stringify(skillName)} resolves to a missing file: ${JSON.stringify(skill.path ?? null)}; refusing`)
  }
  return { name: skill.name, path: skill.path, pluginId: skill.pluginId ?? null }
}

function isFileExists(path) {
  try { return statSync(path).isFile() } catch { return false }
}

/** The turn input the protocol speaks: one text item, plus one explicit skill element when a
 * skill was resolved. No bare slash text — the experiments showed it carries no skill body. */
export function buildTurnInput({ text, skill = null }) {
  if (typeof text !== 'string' || text.trim() === '') throw new DesktopDispatchError('bad-input', 'the turn text must be a non-empty string')
  const input = [{ type: 'text', text, text_elements: [] }]
  if (skill !== null) {
    if (typeof skill?.name !== 'string' || typeof skill?.path !== 'string') {
      throw new DesktopDispatchError('bad-input', 'the skill element needs explicit name and path strings from resolveSkill')
    }
    input.push({ type: 'skill', name: skill.name, path: skill.path })
  }
  return input
}

/* ---------------------------------------------------------------- session lifecycle */

/** Read the service identity (same-service checks compare process ids). */
export async function readServiceIdentity(session) {
  const answer = await session.call('server/diagnostics', {})
  const pid = answer?.process?.id
  if (typeof pid !== 'number') throw new DesktopDispatchError('bad-diagnostics', `server/diagnostics answered no process id: ${JSON.stringify(answer)}`)
  return { pid }
}

// The legacy workspace-write sandbox field can be silently mapped to read-only.
// Use the named profile on both calls and verify the effective policy before delivery.
export const WORKSPACE_PERMISSIONS = Object.freeze({
  permissions: ':workspace', approvalPolicy: 'on-request', approvalsReviewer: 'user',
})

/**
 * Create the session with the strict creation parameters the experiments validated: persistent
 * (`ephemeral: false`), model fallback disabled, read-only unless an explicit workspace delivery, the
 * explicit effort in config; then the user-facing name and a `thread/settings/update` that pins
 * model+effort again (create-time selection alone did not stick on the tested builds).
 */
export async function createDesktopThread({
  session,
  projectId,
  workspaceRoot,
  model,
  effort,
  modelProvider = null,
  name,
  workspaceDelivery = false,
}) {
  if (typeof projectId !== 'string' || projectId === '') throw new DesktopDispatchError('bad-target', 'projectId is required')
  if (typeof workspaceRoot !== 'string' || workspaceRoot === '') throw new DesktopDispatchError('bad-target', 'workspaceRoot is required')
  if (modelProvider !== null && (typeof modelProvider !== 'string' || modelProvider === '')) {
    throw new DesktopDispatchError('bad-target', 'modelProvider must be a non-empty string or null (null omits the field; the served config then answers the provider)')
  }
  if (typeof name !== 'string' || name.trim() === '' || name.length > 200) {
    throw new DesktopDispatchError('bad-target', 'name must be a non-empty string of at most 200 characters')
  }
  const started = await session.call('thread/start', {
    projectId,
    cwd: resolve(workspaceRoot),
    model,
    ...(modelProvider === null ? {} : { modelProvider }),
    ...(workspaceDelivery ? WORKSPACE_PERMISSIONS : { approvalPolicy: 'never', sandbox: 'read-only' }),
    ephemeral: false,
    allowProviderModelFallback: false,
    config: { model_reasoning_effort: effort },
  })
  const threadId = started?.thread?.id
  if (typeof threadId !== 'string' || threadId === '') {
    throw new DesktopDispatchError('bad-start', `thread/start answered no thread id: ${JSON.stringify(started)}`)
  }
  if (workspaceDelivery) {
    const policy = started.sandbox
    if (started.activePermissionProfile?.id !== WORKSPACE_PERMISSIONS.permissions ||
        started.approvalPolicy !== WORKSPACE_PERMISSIONS.approvalPolicy ||
        started.approvalsReviewer !== WORKSPACE_PERMISSIONS.approvalsReviewer ||
        policy?.type !== 'workspaceWrite' || policy.networkAccess !== false ||
        !Array.isArray(policy.writableRoots) || policy.writableRoots.some(path => !sameFilePath(path, workspaceRoot))) {
      throw new DesktopDispatchError('permission-mismatch', 'the host did not confirm the :workspace profile and user approvals for this chat. No turn will be sent')
    }
  }
  if (started?.model !== model) {
    throw new DesktopDispatchError('bad-start', `thread/start answered model ${JSON.stringify(started?.model ?? null)}, expected ${JSON.stringify(model)}`)
  }
  if (started?.thread?.projectId !== projectId) {
    throw new DesktopDispatchError('bad-start', `thread/start answered projectId ${JSON.stringify(started?.thread?.projectId ?? null)}, expected ${JSON.stringify(projectId)}`)
  }
  await session.call('thread/name/set', { threadId, name })
  // Pin the selection: on the tested builds, create-params alone did not survive a reload.
  await session.call('thread/settings/update', { threadId, model, effort })
  return { threadId, name }
}

/** Read one thread's state (turns included on demand). */
export async function readThreadState(session, threadId, { includeTurns = false } = {}) {
  const answer = await session.call('thread/read', includeTurns ? { threadId, includeTurns: true } : { threadId })
  const thread = answer?.thread
  if (thread === null || typeof thread !== 'object' || typeof thread.id !== 'string') {
    throw new DesktopDispatchError('bad-read', `thread/read answered no thread: ${JSON.stringify(answer)}`)
  }
  return thread
}

/**
 * The pre-send (and post-run) state check: idle, same project/cwd, the explicit model+effort and
 * name still in place, zero turns, zero queued items, no goal. Returns `{ ok, reason }` instead
 * of throwing — a refusal here is a gate decision, not a crash.
 */
export async function confirmIdle(session, threadId, expect = {}) {
  try {
    const thread = await readThreadState(session, threadId)
    if (thread.id !== threadId) return { ok: false, reason: `thread/read answered a different id (${thread.id})` }
    if (thread.status?.type !== 'idle') return { ok: false, reason: `thread status is ${JSON.stringify(thread.status?.type ?? null)}, expected idle` }
    if (expect.projectId !== undefined && thread.projectId !== expect.projectId) {
      return { ok: false, reason: `thread moved to project ${JSON.stringify(thread.projectId ?? null)}, expected ${JSON.stringify(expect.projectId)}` }
    }
    if (expect.cwd !== undefined && !sameFilePath(String(thread.cwd ?? ''), expect.cwd)) {
      return { ok: false, reason: `thread cwd is ${JSON.stringify(thread.cwd ?? null)}, expected ${JSON.stringify(resolve(expect.cwd))}` }
    }
    if (expect.model !== undefined && thread.model !== expect.model) {
      return { ok: false, reason: `thread model is ${JSON.stringify(thread.model ?? null)}, expected ${JSON.stringify(expect.model)}` }
    }
    if (expect.effort !== undefined && thread.reasoningEffort !== expect.effort) {
      return { ok: false, reason: `thread effort is ${JSON.stringify(thread.reasoningEffort ?? null)}, expected ${JSON.stringify(expect.effort)}` }
    }
    if (expect.name !== undefined && thread.name !== expect.name) {
      return { ok: false, reason: `thread name is ${JSON.stringify(thread.name ?? null)}, expected ${JSON.stringify(expect.name)}` }
    }
    const turns = await session.call('thread/turns/list', { threadId })
    if (Array.isArray(turns?.data) && turns.data.length > 0) {
      return { ok: false, reason: `thread already carries ${turns.data.length} turn(s); a dispatch target must be a fresh session` }
    }
    const queue = await session.call('thread/queue/list', { threadId })
    if (Array.isArray(queue?.data) && queue.data.length > 0) {
      return { ok: false, reason: `thread carries ${queue.data.length} queued item(s); queueing is not a dispatch path` }
    }
    const goal = await session.call('thread/goal/get', { threadId })
    if (goal?.goal !== null && goal?.goal !== undefined) {
      return { ok: false, reason: 'thread carries a goal; goal writes are not part of this protocol' }
    }
    return { ok: true, reason: 'idle, unchanged, zero turns, zero queued, no goal', thread }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/* ---------------------------------------------------------------- dispatch gate */

export const RECEIPT_UNKNOWN = 'receipt-unknown'
export const DISPATCH_REFUSED = 'refused'

/**
 * Send exactly one turn to an already-visible, unchanged, fresh session.
 *
 * The gate, in order: a shared connection (a standalone server is refused with the limitation
 * spelled out), an explicit `confirmVisible` async gate the host provides (this module never
 * fakes visibility — a service-side creation event is not a rendering proof), a `confirmIdle`
 * recheck (the target must not have changed since the confirmation), then the single
 * `turn/start`. The completion receipt is awaited by turn id; a lost receipt is returned as
 * `receipt-unknown` and is never retried or queued — reconcile read-only instead. A submission
 * that fails outright (timeout, app-server error, dropped connection before a turn id was
 * confirmed) is the same terminal: `receipt-unknown` with no turn id, nothing resent, the exit
 * guard (when armed by the caller) still armed — reconcile by threadId.
 *
 * @param {object} args
 * @param {import('./session.mjs').ReturnType<typeof import('./session.mjs').connectDesktopSession>} args.session
 * @param {string} args.threadId
 * @param {Array} args.input items from buildTurnInput
 * @param {{ model: string, effort: string }} args.expect model+effort asserted again on the wire
 * @param {() => Promise<boolean>} args.confirmVisible host-owned visibility gate
 * @param {{ markPending?: () => void, bind?: (turnId: string) => void, done?: () => void }} [args.guard] armed exit guard
 * @param {number} [args.turnTimeoutMs] receipt wait
 * @returns {Promise<{ status: string, threadId: string, turnId?: string, detail?: object }>}
 */
export async function dispatchOnce({
  session,
  threadId,
  input,
  expect,
  confirmVisible,
  guard,
  turnTimeoutMs = 60000,
}) {
  if (session.shared !== true) {
    return { status: DISPATCH_REFUSED, threadId, reason: 'no-shared-connection', detail: { notice: NO_SHARED_CONNECTION_NOTICE } }
  }
  if (typeof confirmVisible !== 'function') {
    return { status: DISPATCH_REFUSED, threadId, reason: 'visible-confirmation-required', detail: { notice: 'dispatch needs a host-owned confirmVisible gate; this module never treats a service-side event as proof that the user can see the session' } }
  }
  let visible = false
  try {
    visible = (await confirmVisible()) === true
  } catch (error) {
    return { status: DISPATCH_REFUSED, threadId, reason: 'visible-confirmation-missing', detail: { notice: error instanceof Error ? error.message : String(error) } }
  }
  if (!visible) {
    return { status: DISPATCH_REFUSED, threadId, reason: 'visible-confirmation-missing', detail: { notice: 'the visibility gate did not confirm; nothing was sent, no fallback, no queueing' } }
  }
  const idle = await confirmIdle(session, threadId, expect)
  if (!idle.ok) {
    return { status: DISPATCH_REFUSED, threadId, reason: 'target-changed', detail: { notice: idle.reason } }
  }
  const submissionId = session.nextRequestId()
  // The receipt window opens the instant `turn/start` hits the wire: mark the guard before the
  // await so its audit tells the truth if the connection dies before the id is ever confirmed.
  guard?.markPending?.()
  let started
  try {
    started = await session.call('turn/start', {
      threadId,
      input,
      model: expect.model,
      effort: expect.effort,
    }, { timeoutMs: Math.min(turnTimeoutMs, 30000) })
  } catch (error) {
    // The request itself failed (timed out, refused, or the connection dropped): it may still
    // have been processed server-side, so the same never-resend contract holds — return the
    // terminal state, leave the guard armed, reconcile read-only by threadId.
    return {
      status: RECEIPT_UNKNOWN,
      threadId,
      detail: {
        submissionId,
        notice: 'turn/start failed before a turn id was confirmed; nothing resent — reconcile by threadId via reconcileTurn',
        guardArmed: guard !== undefined && guard !== null,
        error: error instanceof Error ? error.message : String(error),
      },
    }
  }
  const turnId = started?.turn?.id
  if (typeof turnId !== 'string' || turnId === '') {
    return { status: RECEIPT_UNKNOWN, threadId, detail: { submissionId, notice: 'turn/start answered no turn id; nothing will be retried' } }
  }
  guard?.bind?.(turnId)
  try {
    const event = await session.waitEvent('turn/completed', {
      predicate: (params) => params?.turn?.id === turnId,
      timeoutMs: turnTimeoutMs,
    })
    const status = typeof event?.turn?.status === 'string' ? event.turn.status : 'unknown'
    guard?.done?.()
    return { status, threadId, turnId, detail: { submissionId, turn: event.turn } }
  } catch (error) {
    // Receipt lost (timeout, or the connection dropped). Never resend, never queue: the guard
    // stays armed so an orderly exit still stops this turn, and reconciliation is read-only.
    return {
      status: RECEIPT_UNKNOWN,
      threadId,
      turnId,
      detail: {
        submissionId,
        notice: 'the completion receipt did not arrive; nothing was resent or queued (reconcile with reconcileTurn)',
        guardArmed: guard !== undefined && guard !== null,
        error: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

/* ---------------------------------------------------------------- exit guard */

/**
 * Arm the protective stop for the turn this client is about to dispatch.
 *
 * Triggers fire exactly one interrupt for exactly this threadId+turnId — never another project's
 * thread:
 * - the dispatcher's own transport closing before a terminal receipt (a fresh same-service
 *   connection is opened once through `reconnect` when the primary is gone),
 * - any source added with `addTrigger(name, source)` (Promise or EventEmitter with
 *   `exit`/`close`), e.g. a watched desktop peer disconnecting,
 * - process exit hooks, only when `processExitGuard: true` is passed (a library must not attach
 *   global handlers by default): a synchronous best-effort interrupt write, no receipt wait.
 *
 * The interrupt is single-shot per arm: the first trigger wins, failures are recorded, nothing
 * is retried — the desktop-side stop path is the field validation. `done()` disarms after a
 * terminal receipt; `fired`/`attempts` are the audit trail. The dispatch path calls `markPending()`
 * the moment `turn/start` is written; a trigger landing in that window (id not yet confirmed) is
 * recorded as exactly that — never as a false "nothing dispatched".
 */
export function armDispatchGuard({ session, threadId, reconnect = null, processExitGuard = false } = {}) {
  if (session === null || typeof session !== 'object') throw new Error('armDispatchGuard: session is required')
  if (typeof threadId !== 'string' || threadId === '') throw new Error('armDispatchGuard: threadId is required')
  const state = {
    armed: true,
    fired: false,
    turnId: null,
    pendingSubmission: false,
    attempts: [],
  }
  const cleanupFns = []

  async function interruptViaLiveSession(reason) {
    state.attempts.push({ at: Date.now(), reason, via: 'primary-session' })
    try {
      await session.call('turn/interrupt', { threadId, turnId: state.turnId }, { timeoutMs: 3000 })
      return true
    } catch (error) {
      state.attempts[state.attempts.length - 1].error = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  async function interruptViaReconnect(reason) {
    state.attempts.push({ at: Date.now(), reason, via: 'reconnect' })
    if (typeof reconnect !== 'function') {
      state.attempts[state.attempts.length - 1].error = 'no reconnect provided; the single attempt is skipped, nothing retried'
      return false
    }
    let reconnected = null
    try {
      reconnected = await reconnect()
      await reconnected.call('turn/interrupt', { threadId, turnId: state.turnId }, { timeoutMs: 3000 })
      return true
    } catch (error) {
      state.attempts[state.attempts.length - 1].error = error instanceof Error ? error.message : String(error)
      return false
    } finally {
      try { reconnected?.close() } catch { /* already gone */ }
    }
  }

  /**
   * Process-exit path: Node can only run synchronous work during `exit`, so the single attempt
   * is a best-effort interrupt write (one line on the wire, no receipt expectation, no retry).
   */
  function fire(reason) {
    if (!state.armed || state.fired) return
    state.fired = true
    state.armed = false
    for (const cleanup of cleanupFns.splice(0)) {
      try { cleanup() } catch { /* hooks already gone */ }
    }
    if (typeof state.turnId !== 'string' || state.turnId === '') {
      state.attempts.push({
        at: Date.now(),
        reason,
        via: 'none',
        error: state.pendingSubmission
          ? 'turn/start sent, id unconfirmed: the interrupt needs the turn id, so reconcile by threadId (reconcileTurn) to check and stop the turn'
          : 'no turn had been dispatched yet; nothing to interrupt',
      })
      return
    }
    const wrote = session.interruptBestEffort(threadId, state.turnId)
    state.attempts.push({ at: Date.now(), reason, via: wrote ? 'best-effort-write' : 'best-effort-write-failed' })
  }

  /**
   * Event-trigger path: the session or a watched peer is gone while the process lives, so one
   * awaited attempt is possible — through the live session, or through exactly one fresh
   * same-service connection via `reconnect` when the primary is already closed. No retry after
   * a failure: the desktop-side stop path is the field validation.
   */
  function fireAsync(reason) {
    if (!state.armed || state.fired) return
    state.fired = true
    state.armed = false
    for (const cleanup of cleanupFns.splice(0)) {
      try { cleanup() } catch { /* hooks already gone */ }
    }
    if (typeof state.turnId !== 'string' || state.turnId === '') {
      state.attempts.push({
        at: Date.now(),
        reason,
        via: 'none',
        error: state.pendingSubmission
          ? 'turn/start sent, id unconfirmed: the interrupt needs the turn id, so reconcile by threadId (reconcileTurn) to check and stop the turn'
          : 'no turn had been dispatched yet; nothing to interrupt',
      })
      return
    }
    void (session.closed ? interruptViaReconnect(reason) : interruptViaLiveSession(reason))
  }

  // Built-in trigger: the dispatcher's own transport dying.
  const removeClose = session.transportRef?.onClose(() => fireAsync('dispatcher-connection-lost'))
  if (typeof removeClose === 'function') cleanupFns.push(removeClose)

  let exitHandler = null
  if (processExitGuard === true) {
    exitHandler = () => fire('dispatcher-process-exiting')
    process.on('exit', exitHandler)
    cleanupFns.push(() => process.off('exit', exitHandler))
  }

  return {
    get fired() {
      return state.fired
    },
    get armed() {
      return state.armed
    },
    get attempts() {
      return [...state.attempts]
    },
    /** The turn id to protect; call right after turn/start answers. */
    bind(turnId) {
      if (typeof turnId === 'string' && turnId !== '' && state.turnId === null) {
        state.turnId = turnId
        state.pendingSubmission = false
      }
    },
    /** The dispatch path calls this the instant `turn/start` is written, before any id can be
     * known; the audit then never claims "nothing dispatched" inside that receipt window. */
    markPending() {
      state.pendingSubmission = true
    },
    /** One extra trigger source: a Promise (fires on resolve) or an EventEmitter (exit/close). */
    addTrigger(name, source) {
      if (!state.armed || state.fired) return () => {}
      if (source !== null && typeof source === 'object' && typeof source.once === 'function') {
        const onExit = () => fireAsync(name)
        source.once('exit', onExit)
        source.once('close', onExit)
        const cleanup = () => {
          source.off('exit', onExit)
          source.off('close', onExit)
        }
        cleanupFns.push(cleanup)
        return () => cleanup()
      }
      if (typeof source?.then === 'function') {
        let settled = false
        const onSettled = () => {
          if (!settled) {
            settled = true
            fireAsync(name)
          }
        }
        source.then(onSettled, onSettled)
        const cleanup = () => { settled = true }
        cleanupFns.push(cleanup)
        return () => cleanup()
      }
      throw new Error('armDispatchGuard.addTrigger: source must be a Promise or an EventEmitter')
    },
    /** Disarm after a terminal receipt (or when giving up): hooks removed, nothing will fire. */
    done() {
      state.armed = false
      for (const cleanup of cleanupFns.splice(0)) {
        try { cleanup() } catch { /* hooks already gone */ }
      }
    },
    disarm() {
      this.done()
    },
  }
}

/* ---------------------------------------------------------------- reconciliation */

/**
 * Read-only reconciliation for a known turn: what the service says now about the turn this
 * client dispatched. Never sends a turn, never queues — the answer to a lost receipt is a
 * reading, not a resend.
 */
export async function reconcileTurn({ session, threadId, turnId }) {
  const thread = await readThreadState(session, threadId, { includeTurns: true })
  const turns = Array.isArray(thread.turns) ? thread.turns : []
  const turn = turns.find((item) => item?.id === turnId) ?? null
  const queue = await session.call('thread/queue/list', { threadId })
  return {
    found: turn !== null,
    turnStatus: turn?.status ?? 'unknown',
    threadStatus: thread.status?.type ?? 'unknown',
    turnCount: turns.length,
    queuedCount: Array.isArray(queue?.data) ? queue.data.length : null,
    turn,
  }
}

export { isInside }
