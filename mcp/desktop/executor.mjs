/**
 * The desktop delivery executor: the executor face the pipeline entry hands the shared engine
 * when a node's route names the driving host (`codex`) — delivering that one node to a new chat
 * on the already-running desktop's shared app-server, through the mcp/desktop session library.
 *
 * The delivery is a two-step gate on one authorization:
 *
 * 1. **Create** (`dispatch`, called by the engine inside its claim): connect to the shared
 *    service, verify the workspace/repo/worktree association and the unique desktop project,
 *    resolve the explicit model+effort against the served catalog and the installed conductor
 *    skill, create and name the persistent chat, and land the delivery record. Nothing is sent
 *    yet: the first model request waits for the visibility gate.
 * 2. **Send** (`sendDelivery`, called by the entry after the user confirmed the chat is visible
 *    in the sidebar and the line carries `--visible`): re-verify the chat is untouched (idle,
 *    same project/cwd/model/effort/name, zero turns, zero queued, no goal), then start exactly
 *    one turn carrying the engine prompt, the delivery token and the explicit skill element.
 *    The confirmed turn id is the acceptance receipt; completion belongs to the executing chat.
 *
 * Lines that admit no exception (mirroring the DSH adapter):
 * - **One send, no resend.** A lost submission receipt is terminal: the delivery record keeps
 *   the checking clues and the entry records a relay fault; a second send is a fresh, explicit
 *   caller decision, never an automatic retry.
 * - **No guard, no kill.** The production path installs no disconnect-interrupt and no
 *   exit-kill: after the send, the desktop, the dispatching connection or this process may go
 *   away, and the host that accepted the task keeps running (the spec supersedes the early
 *   "disconnect stops the turn" design). The guard library remains lab/experiment capability.
 * - **Honest outcomes.** `created` names the thread; `sent` names the turn; everything before
 *   the thread existed is a provable refusal; everything after the thread existed but before a
 *   confirmed turn id is `unknown` — pending check, never disguised.
 * - **The delivery token gates the close-out.** The effective token is minted at send time and
 *   travels only inside the dispatched prompt; the record carries its SHA-256 (never the token),
 *   persisted before submission — so only the chat that received the prompt
 *   can present the token that closes this node out, in this process or after a restart.
 *
 * The installed plugin opens only the launcher-verified service. Tests supply an in-process session.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WORKSPACE_PERMISSIONS, DesktopDispatchError, buildTurnInput, confirmIdle, createDesktopThread, resolveModel, resolveProject, resolveSkill, verifyWorktreeAssociation } from './dispatch.mjs'
import { inspectInstalledLaunch, openVerifiedDesktopClient, readDesktopBinding } from '../../launcher/plugin-link.mjs'
import { sameFilePath } from './session.mjs'

/** The host word this executor serves: the driving host — the current Codex desktop. */
export const DESKTOP_HOST_WORD = 'codex'

/** The workspace-relative home of the per-node delivery records (no credential ever inside). */
export const DELIVERY_DIR = ['.superworker', 'meta', 'desktop-delivery']

export class DesktopDeliveryError extends Error {
  constructor(kind, code, message) {
    super(`desktop-dispatch-${kind} ${code}: ${message}`)
    this.name = 'DesktopDeliveryError'
    this.kind = kind
    this.code = code
  }
}

const refused = (code, message) => new DesktopDeliveryError('refused', code, message)
const unknownOut = (code, message) => new DesktopDeliveryError('unknown', code, message)

const isTerminal = (error) => error instanceof DesktopDeliveryError

/** A safe single path segment: a node id must never travel as a directory escape. */
function safeNodeSegment(node) {
  if (typeof node !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(node) || node.includes('..')) {
    throw new DesktopDeliveryError('refused', 'bad-node-id', `not a usable node id for a delivery record: ${JSON.stringify(node)}`)
  }
  return node
}

/** The delivery record path for one node inside one workspace (no I/O). */
export function deliveryRecordPathOf(projectRoot, node) {
  return join(resolve(projectRoot), ...DELIVERY_DIR, `${safeNodeSegment(node)}.json`)
}

/** Read one delivery record; absent or unreadable reads as null (a plain absence, not an error). */
export function readDeliveryRecord(projectRoot, node) {
  let text = ''
  try {
    text = readFileSync(deliveryRecordPathOf(projectRoot, node), 'utf8')
  } catch {
    return null
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

/** Persist one delivery record (the hash of the delivery token, never the token itself). */
function writeDeliveryRecord(projectRoot, record) {
  const path = deliveryRecordPathOf(projectRoot, record.node)
  mkdirSync(resolve(path, '..'), { recursive: true })
  const temp = `${path}.${randomBytes(12).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, path)
  } finally {
    try { unlinkSync(temp) } catch { /* moved into place or left for inspection */ }
  }
  return path
}

// Serialize only a node's read/change/replace, never a network call. A crashed writer's
// lock is not a lease: its age alone cannot prove that another send is safe.
async function withDeliveryLock(projectRoot, node, change) {
  const lock = deliveryRecordPathOf(projectRoot, node) + '.lock'
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock)
      break
    } catch (error) {
      if (error.code === 'ENOENT') return null
      if (error.code !== 'EEXIST') throw error
      if (attempt >= 100) throw unknownOut('record-busy', `delivery record locked at ${lock}; check the original sender before proceeding`)
      await delay(10)
    }
  }
  try {
    const record = readDeliveryRecord(projectRoot, node)
    if (record === null || record.node !== node) return null
    return await change(record)
  } finally {
    rmdirSync(lock)
  }
}

async function updateDeliveryRecord(projectRoot, node, change) {
  return withDeliveryLock(projectRoot, node, record => {
    const patch = change(record)
    if (patch === null) return record
    const next = { ...record, ...patch }
    writeDeliveryRecord(projectRoot, next)
    return next
  })
}

/** Merge the executing chat's close-out with any concurrent turn receipt. */
export function patchDeliveryRecord(projectRoot, node, patch) {
  return updateDeliveryRecord(projectRoot, node, () => patch)
}

/** Constant-time comparison of a presented token against the record's stored hash. */
export function verifyDeliveryToken(record, token) {
  if (record === null || record.status === 'created-pending-visible' || record.phase === 'create') return false
  if (typeof record.tokenHash !== 'string' || typeof token !== 'string' || token.length === 0) return false
  const presented = createHash('sha256').update(token, 'utf8').digest()
  let stored
  try { stored = Buffer.from(record.tokenHash, 'hex') } catch { return false }
  if (stored.length !== presented.length) return false
  return timingSafeEqual(stored, presented)
}

/** The git main root of a checkout by its own on-disk layout: a `.git` directory means the root
 * itself is the repo; a `.git` file pointer is resolved one hop (worktrees point `gitdir:` into
 * the main repo's `.git/worktrees/`). No git subprocess, mirroring the association check. */
export function gitMainRootOf(checkoutRoot) {
  const root = resolve(checkoutRoot)
  const gitEntry = join(root, '.git')
  let info = null
  try { info = statSync(gitEntry) } catch { return { ok: false, reason: `the checkout carries no .git entry: ${root}` } }
  if (info.isDirectory()) return { ok: true, repoRoot: root, association: 'root' }
  if (!info.isFile()) return { ok: false, reason: `the .git entry is neither a directory nor a pointer file: ${gitEntry}` }
  let pointer = ''
  try { pointer = readFileSync(gitEntry, 'utf8').trim() } catch { return { ok: false, reason: `the .git pointer file is unreadable: ${gitEntry}` } }
  const match = /^gitdir:\s*(.+)$/m.exec(pointer)
  if (match === null) return { ok: false, reason: `the .git file carries no gitdir pointer: ${gitEntry}` }
  const raw = match[1].trim()
  const gitdir = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/') ? resolve(raw) : resolve(root, raw)
  const marker = join('.git', 'worktrees') + sep
  const at = gitdir.toLowerCase().indexOf(marker)
  if (at < 0) return { ok: false, reason: `the worktree gitdir does not point into a main .git/worktrees directory: ${gitdir}` }
  return { ok: true, repoRoot: resolve(gitdir.slice(0, at)), association: 'worktree' }
}

/** The chat name: what the user sees in the sidebar before confirming visibility. Without a
 * node title (the engine's dispatch request carries none) the short id stands in. */
export function deliveryThreadName(nodeId, nodeTitle) {
  const short = String(nodeId).slice(0, 8)
  const title = typeof nodeTitle === 'string' && nodeTitle.trim() !== '' ? nodeTitle.trim() : short
  const base = title === short ? `SuperWorker - ${short}` : `SuperWorker - ${title} · ${short}`
  return base.replace(/[\r\n\t]+/g, ' ').slice(0, 200)
}

/** The full turn text: the engine's launch prompt verbatim, then the delivery block (token included). */
export function buildDeliveryTurnText({ prompt, dispatchId, token, cycle, node, workspaceRoot }) {
  if (typeof token !== 'string' || token.length === 0) throw new Error('buildDeliveryTurnText: token is required')
  const body = `
[SuperWorker desktop delivery ${dispatchId} · host=${DESKTOP_HOST_WORD} · cycle=${cycle} · node=${node}]
delivery token: ${token}
Close this node out when the work is done, through this workspace's \`superworker\` tool only (cwd: ${resolve(workspaceRoot)}), in this order and nothing else:
1. handoff — { "word": "handoff", "args": ["${cycle}", "${node}", "completed", "-s", "<one-line summary>", "-o", "{...ticket readings...}"], "cwd": "${resolve(workspaceRoot)}", "delivery": { "token": "<the delivery token above>" } }
2. settle — { "word": "settle", "args": ["${node}", "--json"], "cwd": "${resolve(workspaceRoot)}", "delivery": { "token": "<the delivery token above>" } }
The token authorizes the close-out of exactly this node; a missing or wrong token is refused by the entry. The tool relays pipeline work after settlement. Never dispatch, never advance, never relay, never touch another node.
`
  return `${typeof prompt === 'string' ? prompt : ''}${body}`
}

/**
 * The desktop delivery executor.
 *
 * `options.workspaceRoot` is the ledger root the engine serves (the delivery record lives in its
 * record tree, so a fresh process — the executing chat's own entry — can verify the close-out).
 * `options.threadCwd` pins the chat's working directory: the root itself or a git worktree
 * genuinely linked to it (default: the root). `options.connect` replaces the whole connection
 * seam for tests. The installed plugin reads its own launcher binding for each request.
 */
export function createDesktopExecutor(options = {}) {
  const {
    workspaceRoot,
    threadCwd,
    modelProvider = null,
    skillName = 'codex-superworker:sw-conduct',
    skillPluginId = 'codex-superworker@superworker-local',
    broadcastTimeoutMs = 5000,
    submissionTimeoutMs = 30000,
    handshakeTimeoutMs = 10000,
    now = () => new Date().toISOString(),
    connect,
    // The launcher already knows its own private installation. The stdio
    // entry uses the installer's binding, never a caller-provided path.
    installation,
    expectedLaunchId,
  } = options

  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') {
    throw new Error('createDesktopExecutor: options.workspaceRoot (the ledger root this executor serves) is required')
  }
  const root = resolve(workspaceRoot)
  const chatCwd = resolve(threadCwd ?? root)

  // Hold the verified client only across this request's claim. A new stdio
  // invocation must verify the same launch again before it can submit a turn.
  let prepared = null
  const requireCurrent = result => {
    if (!result.ok) throw refused(result.code, result.reason)
    return result
  }
  function bindingFor(pending) {
    if (pending && !pending.launch) {
      throw refused('launch-changed', 'this pending chat predates verified launcher binding; reconcile it without sending')
    }
    return installation ?? requireCurrent(readDesktopBinding()).binding
  }
  function checkPending(pending) {
    if (!connect) requireCurrent(inspectInstalledLaunch(bindingFor(pending), pending.launch))
  }

  // Recovery shares the send lock. Once a send claims the record, even a lost
  // turn/start receipt permanently rules out releasing it as an untouched chat.
  function inspectPending(record, cycle, node) {
    if (record?.status !== 'created-pending-visible' || record.version !== 1 ||
        record.node !== node || record.cycle !== cycle || !sameFilePath(record.workspaceRoot, root) ||
        !sameFilePath(record.threadCwd, chatCwd) || !/^desktop-[a-z0-9]+-[a-f0-9]{8}$/.test(record.dispatchId) ||
        typeof record.threadId !== 'string' || !record.threadId.trim() || record.prompt !== null ||
        ['phase', 'unknownAt', 'turnId', 'sentAt', 'ticketFiledAt', 'settled', 'settledAt'].some(k => k in record) ||
        record.tokenHash !== createHash('sha256').update('pending:' + record.dispatchId).digest('hex')) {
      throw refused('not-unsent', 'only a verified, untouched pending chat in this checkout can be released')
    }
    let reason = 'broadcast-unconfirmed'
    if (record.broadcastObserved !== false) {
      if (record.broadcastObserved !== true || ![record.launch?.launchId, record.launch?.epoch].every(id => /^[a-f0-9]{32}$/.test(id))) {
        throw refused('unverified-launch', 'the pending chat has no verifiable launch identity')
      }
      const { identity } = requireCurrent(inspectInstalledLaunch(bindingFor(record)))
      if (record.launch.launchId === identity.launchId && record.launch.epoch === identity.epoch) {
        throw refused('still-current', 'the pending chat still belongs to the current desktop connection')
      }
      reason = 'launch-changed'
    }
    return { cycle, node, dispatchId: record.dispatchId, threadId: record.threadId, threadName: record.threadName, reason }
  }
  async function releasePending({ cycle, node, dispatchId, reconcile }) {
    verifyTarget()
    if (dispatchId === undefined) return inspectPending(readDeliveryRecord(root, node), cycle, node)
    const result = await withDeliveryLock(root, node, async record => {
      if (record.dispatchId !== dispatchId) throw refused('delivery-changed', 'preview this delivery again')
      const details = inspectPending(record, cycle, node)
      const dir = join(root, ...DELIVERY_DIR, 'released')
      const archive = join(dir, node + '.' + dispatchId + '.json')
      if (existsSync(archive)) throw refused('archive-exists', 'a release already exists for this delivery')
      mkdirSync(dir, { recursive: true })
      // Keep the active record in place if Core cannot drop the old claim.
      // A retry after a partial failure will see the same unsent delivery.
      await reconcile()
      renameSync(deliveryRecordPathOf(root, node), archive)
      return { ...details, archive }
    })
    if (!result) throw refused('delivery-changed', 'no pending chat remains for this node')
    return result
  }
  async function openClient(pending) {
    if (connect) return { session: await connect() }
    const binding = bindingFor(pending)
    const client = requireCurrent(await openVerifiedDesktopClient({
      installation: binding,
      expected: pending?.launch,
      clientName: 'codex-superworker-desktop-delivery',
      timeoutMs: handshakeTimeoutMs,
    }))
    if (expectedLaunchId !== undefined && client.identity?.launchId !== expectedLaunchId) {
      client.session.close()
      throw refused('launch-changed', 'the shared desktop changed before delivery. Check the current launch and reconcile the pending chat.')
    }
    return client
  }
  async function prepare() {
    if (!connect) prepared = await openClient()
  }
  function release() {
    try { prepared?.session.close() } finally { prepared = null }
  }
  function checkCurrent(client) {
    if (client.check) requireCurrent(client.check())
  }

  /** The workspace association gate the chat target must pass before anything is created. */
  function verifyTarget() {
    const association = verifyWorktreeAssociation({ workspaceRoot: chatCwd, repoRoot: root, requireBacklink: true })
    if (!association.ok) {
      throw refused('workspace-association', `the chat directory ${chatCwd} is not the ledger root ${root} nor a git worktree genuinely linked to it (${association.reason}) — nothing was created`)
    }
  }

  /**
   * Phase 1 — the engine-called create: one verified, named, persistent chat; the record landed.
   * No turn is started here and no effective token exists yet (it is minted at send time).
   */
  async function dispatch(request = {}) {
    const dispatchId = `desktop-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const at = now()
    let creationWritten = false
    try {
      const host = typeof request.host === 'string' ? request.host.trim() : ''
      if (host !== DESKTOP_HOST_WORD) {
        throw refused('host-mismatch', `this executor delivers the selected node to the driving host "${DESKTOP_HOST_WORD}" only (a new chat on the running desktop), and the request names ${host === '' ? 'no host' : `"${host}"`} — re-targeting is refused`)
      }
      if (request.dryRun === true) return { drill: true, host: DESKTOP_HOST_WORD }
      const node = typeof request.node === 'string' && request.node.trim() !== '' ? request.node.trim() : ''
      const cycle = typeof request.cycle === 'string' && request.cycle.trim() !== '' ? request.cycle.trim() : ''
      const model = typeof request.model === 'string' && request.model.trim() !== '' ? request.model.trim() : ''
      const effort = typeof request.effort === 'string' && request.effort.trim() !== '' ? request.effort.trim() : ''
      if (node === '' || cycle === '') throw refused('bad-request', 'the dispatch request names no node or cycle; nothing was created')
      if (model === '' || effort === '') {
        throw refused('selection-required', `the desktop delivery needs an explicit model and thinking effort bound to the node (got ${model === '' ? 'no model' : `"${model}"`}, ${effort === '' ? 'no effort' : `"${effort}"`}) — name the selection first (config set model <provider/model> --host ${DESKTOP_HOST_WORD} --effort <effort> --node ${node}); nothing was created`)
      }
      if (readDeliveryRecord(root, node) !== null) {
        throw refused('delivery-record-exists', `node ${node} already carries a desktop delivery record in this workspace; one node carries one delivery — read the record before dispatching a second one`)
      }

      verifyTarget()
      let session = null
      try {
        const client = prepared ?? await openClient()
        prepared = null
        session = client.session
        checkCurrent(client)
        // The service-level visibility precondition is observed on our own same-service
        // connection: subscribe BEFORE the creation calls, because the broadcast arrives while
        // they run. A user's eyes stay the field gate — this only proves the service pushed what
        // a desktop needs in order to show the chat.
        let startedEvent = null
        let namedEvent = null
        const startedSeen = session.waitEvent('thread/started', { timeoutMs: broadcastTimeoutMs }).then((params) => { startedEvent = params; return true }, () => false)
        const namedSeen = session.waitEvent('thread/name/updated', { timeoutMs: broadcastTimeoutMs }).then((params) => { namedEvent = params; return true }, () => false)
        const target = await resolveProject({ session, workspaceRoot: chatCwd, repoRoot: root })
        const selection = await resolveModel({ session, model, effort })
        const skill = await resolveSkill({ session, cwd: chatCwd, skillName, pluginId: skillPluginId })
        const name = deliveryThreadName(node, typeof request.nodeTitle === 'string' ? request.nodeTitle : '')
        // The engine's launch material rides verbatim at send time; store it with the record so
        // a restarted entry re-sends the very same bytes.
        const launchPrompt = typeof request.prompt === 'string' && request.prompt !== '' ? request.prompt : `/sw-conduct ${node} [pipeline]\n`
        // From here on the create may have reached the service: an unknown, not a refusal.
        await request.assertDispatchAllowed?.()
        checkCurrent(client)
        // A host may lose the create receipt. Record the uncertainty before
        // the write and never overwrite a concurrent or unreadable delivery.
        const path = deliveryRecordPathOf(root, node)
        mkdirSync(resolve(path, '..'), { recursive: true })
        writeFileSync(path, JSON.stringify({
          version: 1, dispatchId, at, node, cycle, workspaceRoot: root, threadCwd: chatCwd,
          status: 'unknown', unknownAt: at, phase: 'create',
        }), { flag: 'wx', mode: 0o600, flush: true })
        creationWritten = true
        const { threadId } = await createDesktopThread({
          session,
          projectId: target.projectId,
          workspaceRoot: chatCwd,
          model: selection.model,
          effort: selection.effort,
          modelProvider,
          name,
          workspaceDelivery: true,
        })
        const placeholderHash = createHash('sha256').update(`pending:${dispatchId}`, 'utf8').digest('hex')
        const record = {
          version: 1,
          ...(client.identity ? { launch: client.identity } : {}),
          dispatchId,
          at,
          node,
          cycle,
          workspaceRoot: root,
          threadCwd: chatCwd,
          pipeline: request.pipeline === true,
          projectId: target.projectId,
          projectName: target.projectName,
          threadId,
          threadName: name,
          model: selection.model,
          effort: selection.effort,
          skill: { name: skill.name, pluginId: skill.pluginId, path: skill.path },
          ...WORKSPACE_PERMISSIONS,
          modelProvider,
          tokenHash: placeholderHash,
          prompt: null,
          promptText: launchPrompt,
          status: 'created-pending-visible',
          broadcastObserved: false,
          broadcastSeen: { started: false, named: false },
        }
        // Preserve the thread id even if the launcher exits during the
        // broadcast wait. Only the final observation is eligible for release.
        writeDeliveryRecord(root, { ...record, status: 'unknown', phase: 'create', unknownAt: at })
        record.broadcastSeen.started = (await startedSeen) && startedEvent?.thread?.id === threadId
        record.broadcastSeen.named = (await namedSeen) && namedEvent?.threadId === threadId
          && (namedEvent?.threadName === name || namedEvent?.name === name)
        record.broadcastObserved = record.broadcastSeen.started && record.broadcastSeen.named
        if (record.broadcastObserved) record.broadcastAt = now()
        writeDeliveryRecord(root, record)
        if (!record.broadcastObserved) {
          throw unknownOut('broadcast-unconfirmed', 'the desktop did not confirm both broadcasts. Inspect the untouched chat with release-pending before retrying.')
        }
        return {
          sessionId: threadId,
          host: DESKTOP_HOST_WORD,
          delivery: {
            dispatchId,
            record: deliveryRecordPathOf(root, node),
            status: record.status,
            broadcastObserved: record.broadcastObserved,
            pendingVisible: true,
          },
        }
      } finally {
        try { session?.close() } catch { /* already gone */ }
      }
    } catch (error) {
      if (isTerminal(error) || (!creationWritten && error?.kind === 'refused')) throw error
      if (creationWritten) {
        throw unknownOut('create-failed', `the desktop chat for node ${JSON.stringify(request.node ?? '')} may or may not have been created before the failure (${error instanceof Error ? error.message : String(error)}) — check the sidebar and the delivery record before any second dispatch; nothing was sent either way`)
      }
      // Pre-creation failures are provable nothings; the verification errors carry their own
      // codes (no-project, ambiguous-project, model-not-listed, skill-mismatch…), preserved here.
      const code = error instanceof DesktopDispatchError && typeof error.code === 'string' && error.code !== '' ? error.code : 'create-failed'
      throw refused(code, `the desktop chat for node ${JSON.stringify(request.node ?? '')} could not be created (${error instanceof Error ? error.message : String(error)}) — nothing was created, nothing was sent`)
    }
  }

  /**
   * Phase 2 — the entry-called send, after the user confirmed the chat is visible and the line
   * carries `--visible`: re-verify the untouched fresh target, mint the effective delivery
   * token, then start exactly one turn. Claim the pending delivery on disk before turn/start
   * so a crash or missing reply leaves a verifiable credential and no permission to resend.
   */
  async function sendDelivery({ node, cycle, visible = false } = {}) {
    const record = readDeliveryRecord(root, typeof node === 'string' ? node : '')
    let claimed = false
    try {
      if (record === null) {
        throw refused('no-delivery-record', `no desktop delivery record for node ${JSON.stringify(node ?? '')} in this workspace — nothing was sent`)
      }
      if (cycle !== undefined && cycle !== record.cycle) {
        throw refused('cycle-mismatch', `the delivery record names cycle ${JSON.stringify(record.cycle)}, not ${JSON.stringify(cycle)} — nothing was sent`)
      }
      if (record.status === 'sent') {
        return { alreadySent: true, threadId: record.threadId, turnId: record.turnId ?? null, dispatchId: record.dispatchId }
      }
      if (record.status !== 'created-pending-visible') {
        throw unknownOut('record-state', `the delivery record for node ${record.node} is in status ${JSON.stringify(record.status)} — the doubt stays pending check; reconcile read-only instead of sending again`)
      }
      if (visible !== true) {
        throw refused('visible-confirmation-required', 'the first send needs the visible confirmation: the user must confirm the new chat is visible in the desktop sidebar, and the dispatch line must carry --visible; nothing was sent')
      }
      if (record.broadcastObserved !== true) {
        throw refused('broadcast-unconfirmed', 'the shared service never confirmed broadcasting the chat (creation/naming events unseen), so the sidebar cannot be trusted to show it — reconcile read-only; nothing was sent')
      }
      if (Object.entries(WORKSPACE_PERMISSIONS).some(([key, value]) => record[key] !== value)) {
        throw refused('permission-mismatch', 'this pending chat has no verified workspace permission profile. Do not send to it')
      }
      if (typeof record.skill?.path !== 'string' || !existsSync(record.skill.path)) {
        throw refused('skill-mismatch', `the selected installed skill file no longer exists: ${JSON.stringify(record.skill?.path ?? null)} — nothing was sent`)
      }

      const sendToken = randomBytes(24).toString('hex')
      const sendTokenHash = createHash('sha256').update(sendToken, 'utf8').digest('hex')
      let session = null
      try {
        const client = await openClient(record)
        session = client.session
        const idle = await confirmIdle(session, record.threadId, {
          projectId: record.projectId,
          cwd: record.threadCwd,
          model: record.model,
          effort: record.effort,
          name: record.threadName,
        })
        if (!idle.ok) {
          throw refused('target-changed', `the chat is no longer the fresh, untouched dispatch target (${idle.reason}) — read-only reconciliation decides ownership; nothing was sent`)
        }
        const turnText = buildDeliveryTurnText({
          prompt: typeof record.promptText === 'string' && record.promptText !== '' ? record.promptText : `/sw-conduct ${record.node} [pipeline]\n`,
          dispatchId: record.dispatchId,
          token: sendToken,
          cycle: record.cycle,
          node: record.node,
          workspaceRoot: root,
        })
        const input = buildTurnInput({ text: turnText, skill: { name: record.skill.name, path: record.skill.path } })
        const prompt = { bytes: Buffer.byteLength(turnText, 'utf8'), sha256: createHash('sha256').update(turnText, 'utf8').digest('hex') }
        // Two clients can both have seen an idle thread. Only the winner of this
        // pending -> unknown transition may put the request on the wire.
        const claim = await updateDeliveryRecord(root, node, current => {
          if (current.dispatchId !== record.dispatchId || current.threadId !== record.threadId) {
            throw refused('delivery-changed', 'the pending delivery changed during confirmation; nothing was sent by this client')
          }
          if (current.status === 'sent') return null
          if (current.status !== 'created-pending-visible') {
            throw refused('send-claimed', 'another sender claimed this delivery; reconcile the original request without resending')
          }
          if (client.identity && Object.keys(client.identity).some(k => current.launch?.[k] !== client.identity[k])) {
            throw refused('launch-changed', 'the delivery launch changed during confirmation; nothing was sent')
          }
          checkCurrent(client)
          return { status: 'unknown', unknownAt: now(), tokenHash: sendTokenHash, prompt }
        })
        if (!claim) throw refused('delivery-changed', 'the pending delivery disappeared during confirmation')
        if (claim.status === 'sent') {
          return { alreadySent: true, threadId: claim.threadId, turnId: claim.turnId, dispatchId: claim.dispatchId }
        }
        claimed = true
        const started = await session.call('turn/start', {
          threadId: record.threadId,
          input,
          model: record.model,
          effort: record.effort,
          ...WORKSPACE_PERMISSIONS,
        }, { timeoutMs: Math.min(submissionTimeoutMs, 30000) })
        const turnId = started?.turn?.id
        if (typeof turnId !== 'string' || turnId === '') {
          throw unknownOut('submission-lost', 'turn/start was written but answered no turn id — whether the turn is out is unknown; nothing will be resent (reconcile read-only by threadId)')
        }
        const confirmed = await updateDeliveryRecord(root, node, current => {
          if (current.dispatchId !== record.dispatchId || current.tokenHash !== sendTokenHash) {
            throw unknownOut('delivery-changed', 'the receipt no longer matches this delivery; reconcile without resending')
          }
          return { status: 'sent', turnId, sentAt: now(), unknownAt: undefined }
        })
        if (!confirmed) throw unknownOut('record-missing', 'turn receipt could not be saved; reconcile without resending')
        return { alreadySent: false, threadId: record.threadId, turnId, dispatchId: record.dispatchId }
      } finally {
        try { session?.close() } catch { /* already gone */ }
      }
    } catch (error) {
      if (isTerminal(error)) throw error
      if (claimed) {
        // No second write is needed to survive a dropped reply or a failed receipt write.
        throw unknownOut('submission-lost', 'the single turn/start has no durable receipt; reconcile without resending')
      }
      throw refused('send-failed', `the send could not begin (${error instanceof Error ? error.message : String(error)}) — provably nothing was written to the chat; a retry after fixing the reason is a fresh decision`)
    }
  }

  return {
    host: DESKTOP_HOST_WORD,
    workspaceRoot: root,
    threadCwd: chatCwd,
    prepare,
    release,
    releasePending,
    checkPending,
    dispatch,
    sendDelivery,
    deliveryRecordOf: (node) => readDeliveryRecord(root, node),
  }
}
