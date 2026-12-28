/**
 * Thin Codex desktop executor: connects to the running shared App Server, creates a thread in
 * the target directory, attaches the skill when available, and starts its first turn.
 * Core owns all pipeline state, claims, retries, and session notes.
 */
import { readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import {
  DesktopDispatchError,
  buildTurnInput,
  createDesktopThread,
  projectIdForDispatch,
  resolveModel,
  resolveSkill,
  verifyWorktreeAssociation,
} from './dispatch.mjs'
import { desktopThreadPermissions, PERMISSION_READS } from './permissions.mjs'
import { createDesktopReviewThread, REVIEW_METHODS } from './review.mjs'
import { openDesktopProject, openVerifiedDesktopClient, readDesktopBinding } from '../../launcher/plugin-link.mjs'

/** The host word this executor serves: the driving host — the current Codex desktop. */
export const DESKTOP_HOST_WORD = 'codex'

export class DesktopDeliveryError extends Error {
  constructor(kind, code, message) {
    super(`desktop-dispatch-${kind} ${code}: ${message}`)
    this.name = 'DesktopDeliveryError'
    this.kind = kind
    this.code = code
  }
}

const refused = (code, message) => new DesktopDeliveryError('refused', code, message)

/** The git main root of a checkout by its own on-disk layout (no git subprocess). */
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
  const at = gitdir.toLowerCase().indexOf(marker.toLowerCase())
  if (at < 0) return { ok: false, reason: `the worktree gitdir does not point into a main .git/worktrees directory: ${gitdir}` }
  return { ok: true, repoRoot: resolve(gitdir.slice(0, at)), association: 'worktree' }
}

/** The chat name shown in the sidebar. */
export function deliveryThreadName(nodeId, nodeTitle) {
  const short = String(nodeId).slice(0, 8)
  const title = typeof nodeTitle === 'string' && nodeTitle.trim() !== '' ? nodeTitle.trim() : short
  const base = title === short ? `SuperWorker - ${short}` : `SuperWorker - ${title} · ${short}`
  return base.replace(/[\r\n\t]+/g, ' ').slice(0, 200)
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * Create a Codex desktop executor that creates one thread and starts its first turn on the
 * running shared App Server, inheriting Codex's native permission and approval settings.
 */
export function createDesktopExecutor(options = {}) {
  const {
    workspaceRoot,
    threadCwd,
    modelProvider = null,
    skillName = 'codex-superworker:sw-conduct',
    skillPluginId = null,
    submissionTimeoutMs = 30000,
    handshakeTimeoutMs = 10000,
    compactionTimeoutMs = 60000,
    connect,
    installation,
    expectedLaunchId,
  } = options

  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') {
    throw new Error('createDesktopExecutor: options.workspaceRoot is required')
  }
  const root = resolve(workspaceRoot)
  const chatCwd = resolve(threadCwd ?? root)

  async function openClient(review) {
    const grants = review ? [...PERMISSION_READS, ...REVIEW_METHODS] : PERMISSION_READS
    if (connect) return { session: await connect({ grants }), openProject: options.openProject }
    const bound = installation ? { ok: true, binding: installation } : readDesktopBinding()
    if (!bound.ok) throw refused(bound.code, bound.reason)
    const client = await openVerifiedDesktopClient({
      installation: bound.binding,
      clientName: 'codex-superworker-desktop-delivery',
      grants,
      timeoutMs: handshakeTimeoutMs,
    })
    if (!client.ok) throw refused(client.code, client.reason)
    if (expectedLaunchId !== undefined && client.identity?.launchId !== expectedLaunchId) {
      client.session.close()
      throw refused('launch-changed', 'the shared desktop changed before delivery')
    }
    return { session: client.session, openProject: root => openDesktopProject(client, root), check: client.check }
  }

  function verifyTarget() {
    const association = verifyWorktreeAssociation({ workspaceRoot: chatCwd, repoRoot: root })
    if (!association.ok) {
      throw refused('workspace-association', `the chat directory ${chatCwd} is not the ledger root ${root} nor a git worktree linked to it (${association.reason})`)
    }
  }

  function findSkill(session, name) {
    return resolveSkill({ session, cwd: chatCwd, skillName: name, pluginId: skillPluginId })
  }

  async function openTurn({ name, prompt, model, effort, provider = null, getSkill, review }) {
    verifyTarget()
    let session = null
    let reviewThreadId
    try {
      const client = await openClient(review)
      session = client.session
      if (!session.shared) throw refused('not-shared', 'desktop delivery requires a shared connection')
      const selection = model === undefined
        ? { model: undefined, effort: undefined }
        : await resolveModel({ session, model, effort })
      const input = buildTurnInput({ text: prompt, skill: getSkill === undefined ? null : await getSkill(session) })
      const checkLaunch = () => {
        const current = client.check?.()
        if (current && !current.ok) throw refused(current.code, current.reason)
      }
      const threadOptions = {
        session, workspaceRoot: chatCwd, model: selection.model, effort: selection.effort, modelProvider: provider, name,
      }
      const created = review ? await createDesktopReviewThread({
        ...threadOptions, repoRoot: root, review, timeoutMs: compactionTimeoutMs, checkLaunch,
      }) : await createDesktopThread({
        ...threadOptions,
        projectId: await projectIdForDispatch({ session, workspaceRoot: chatCwd, repoRoot: root, openProject: client.openProject }),
        threadPermissions: await desktopThreadPermissions({ session, cwd: chatCwd, model: selection.model }),
      })
      if (review) {
        reviewThreadId = created.threadId
        checkLaunch()
      }
      const turnSelection = review ? created : selection
      const started = await session.call('turn/start', {
        threadId: created.threadId,
        input,
        ...(turnSelection.model === undefined ? {} : { model: turnSelection.model }),
        ...(turnSelection.effort === undefined ? {} : { effort: turnSelection.effort }),
      }, { timeoutMs: Math.min(submissionTimeoutMs, 30000) })
      const turnId = started?.turn?.id
      if (typeof turnId !== 'string' || turnId === '') {
        throw new Error('open-failed: turn/start answered no turn id')
      }
      return { sessionId: created.threadId, turnId, host: DESKTOP_HOST_WORD }
    } catch (error) {
      if (reviewThreadId !== undefined) {
        throw refused('review-turn', `review chat ${reviewThreadId} was created but its first task was not confirmed: ${error.message}`)
      }
      if (error instanceof DesktopDeliveryError) throw error
      const code = error instanceof DesktopDispatchError && typeof error.code === 'string' && error.code !== '' ? error.code : 'open-failed'
      throw refused(code, error instanceof Error ? error.message : String(error))
    } finally {
      try { session?.close() } catch { /* already gone */ }
    }
  }

  async function dispatch(request = {}) {
    const host = nonEmpty(request.host)
    if (host !== undefined && host !== DESKTOP_HOST_WORD) {
      throw refused('host-mismatch', `this executor delivers to "${DESKTOP_HOST_WORD}" only, got "${host}"`)
    }
    if (request.dryRun === true) return { drill: true, host: DESKTOP_HOST_WORD }
    const node = nonEmpty(request.node)
    const cycle = nonEmpty(request.cycle)
    if (node === undefined || cycle === undefined) {
      throw refused('bad-request', 'the dispatch request names no node or cycle')
    }
    const model = nonEmpty(request.model)
    const effort = nonEmpty(request.effort)
    if (effort !== undefined && model === undefined) {
      throw refused('selection-invalid', 'an effort requires an explicit model')
    }
    const review = request.inserted_by === 'review' ? request.review : undefined
    if (request.inserted_by === 'review' && (process.platform !== 'win32' || !nonEmpty(review?.threadId))) {
      throw refused('review-source', 'acceptance review requires a local Codex source on the Windows shared desktop')
    }
    return openTurn({
      name: deliveryThreadName(node, typeof request.nodeTitle === 'string' ? request.nodeTitle : review?.title),
      prompt: nonEmpty(request.prompt) === undefined ? `/sw-conduct ${node} [pipeline]\n` : request.prompt,
      model,
      effort,
      provider: modelProvider,
      getSkill: session => findSkill(session, skillName).catch(() => null),
      review,
    })
  }

  // The selected workspace's default model and native permissions apply to a new planning chat.
  function consult({ name, prompt, skillName: consultSkillName }) {
    return openTurn({
      name,
      prompt,
      getSkill: consultSkillName === undefined ? undefined : session => findSkill(session, consultSkillName),
    })
  }

  return {
    host: DESKTOP_HOST_WORD,
    workspaceRoot: root,
    threadCwd: chatCwd,
    dispatch,
    consult,
  }
}
