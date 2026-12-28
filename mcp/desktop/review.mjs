import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { DesktopDispatchError, resolveProject, threadStartParams, verifyWorktreeAssociation } from './dispatch.mjs'
import { desktopThreadPermissions } from './permissions.mjs'
import { sameFilePath } from './session.mjs'

export const REVIEW_METHODS = ['thread/fork', 'thread/compact/start', 'thread/unsubscribe']

async function latestCompletedTurn(session, threadId) {
  const cursors = new Set()
  let cursor
  do {
    const page = await session.call('thread/turns/list', {
      threadId, sortDirection: 'desc', itemsView: 'notLoaded', limit: 50, ...(cursor ? { cursor } : {}),
    })
    const completed = page.data.find(turn => turn.status === 'completed')
    if (completed?.id) return completed.id
    cursor = page.nextCursor
    if (cursors.has(cursor)) break
    cursors.add(cursor)
  } while (cursor)
  throw new DesktopDispatchError('review-source', `planning or review chat ${threadId} has no completed turn to fork`)
}

const sandboxModes = { readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access' }

async function reviewSettings({ session, projectId, workspaceRoot, model, effort, modelProvider }) {
  const threadPermissions = await desktopThreadPermissions({ session, cwd: workspaceRoot, model })
  const params = threadStartParams({ projectId, workspaceRoot, threadPermissions, model, effort, modelProvider, ephemeral: true })
  // Ask Codex to resolve new-chat policy in the target checkout. Fork defaults come from the source
  // or global config, so omission cannot express target policy. The ephemeral chat runs no turn.
  const baseline = await session.call('thread/start', { ...params, config: { ...params.config, thread_unload_delay_secs: 0 } })
  if (!baseline?.thread?.id || baseline.thread.ephemeral !== true) {
    throw new DesktopDispatchError('review-policy', 'App Server could not confirm an ephemeral review settings check')
  }
  try {
    const { activePermissionProfile, sandbox, approvalPolicy, approvalsReviewer, runtimeWorkspaceRoots } = baseline
    const permissions = activePermissionProfile?.id
    const legacy = sandboxModes[sandbox?.type]
    if ((!permissions && !legacy) || !sandbox?.type || !approvalPolicy || !approvalsReviewer ||
        !Array.isArray(runtimeWorkspaceRoots) || !baseline.model || !baseline.modelProvider ||
        (model !== undefined && baseline.model !== model) ||
        (modelProvider != null && baseline.modelProvider !== modelProvider) ||
        (effort !== undefined && baseline.reasoningEffort !== effort) ||
        (baseline.thread.projectId ?? null) !== projectId ||
        typeof baseline.cwd !== 'string' || !sameFilePath(baseline.cwd, workspaceRoot)) {
      throw new DesktopDispatchError('review-policy', 'App Server could not resolve the target review settings')
    }
    return {
      baseline,
      params: {
        ...(permissions ? { permissions } : { sandbox: legacy }),
        approvalPolicy, approvalsReviewer, runtimeWorkspaceRoots,
        model: baseline.model, modelProvider: baseline.modelProvider,
        ...(baseline.reasoningEffort == null ? {} : { config: { model_reasoning_effort: baseline.reasoningEffort } }),
      },
    }
  } finally {
    await session.call('thread/unsubscribe', { threadId: baseline.thread.id }, { timeoutMs: 2000 }).catch(() => {})
  }
}

/** Compaction acknowledges admission immediately. Wait for the compacted item and its completed turn. */
async function compactReview({ session, threadId, timeoutMs }) {
  const compacted = Promise.withResolvers()
  const started = new Set()
  const items = new Set()
  const offStart = session.on('item/started', event => {
    if (event?.threadId === threadId && event.item?.type === 'contextCompaction') started.add(event.turnId)
  })
  const offItem = session.on('item/completed', event => {
    if (event?.threadId === threadId && event.item?.type === 'contextCompaction') items.add(event.turnId)
  })
  const offTurn = session.on('turn/completed', event => {
    if (event?.threadId !== threadId) return
    const { id, status } = event.turn ?? {}
    if (status === 'completed' && items.has(id)) compacted.resolve()
    else if (started.has(id)) compacted.reject(new Error(`compaction ended with ${status} without a confirmed result`))
  })
  const offClose = session.transportRef?.onClose?.(() => compacted.reject(new Error('connection closed during compaction')))
  const timer = setTimeout(() => compacted.reject(new Error('compaction completion was not confirmed')), timeoutMs)
  compacted.promise.catch(() => {})
  try {
    await session.call('thread/compact/start', { threadId })
    await compacted.promise
  } finally {
    clearTimeout(timer)
    offClose?.()
    offTurn()
    offItem()
    offStart()
  }
}

export async function createDesktopReviewThread({
  session, repoRoot, workspaceRoot, review, model, effort, modelProvider, name, timeoutMs, checkLaunch,
}) {
  const { threadId: sourceId, compact } = review
  const [{ thread: source }, { projectId }] = await Promise.all([
    session.call('thread/read', { threadId: sourceId, includeTurns: false }),
    resolveProject({ session, workspaceRoot, repoRoot }),
  ])
  if (source?.id !== sourceId || source.ephemeral !== false || !isAbsolute(source.cwd ?? '') ||
      !verifyWorktreeAssociation({ workspaceRoot: source.cwd, repoRoot, requireBacklink: true }).ok ||
      !verifyWorktreeAssociation({ workspaceRoot, repoRoot, requireBacklink: true }).ok ||
      (source.projectId ?? null) !== projectId) {
    throw new DesktopDispatchError('review-source', `source chat ${sourceId} is not a persistent chat in the target workspace and project`)
  }
  const lastTurnId = await latestCompletedTurn(session, sourceId)
  const settings = await reviewSettings({ session, projectId, workspaceRoot, model, effort, modelProvider })
  checkLaunch()
  let threadId
  try {
    const forked = await session.call('thread/fork', {
      ...settings.params, threadId: sourceId, lastTurnId, cwd: workspaceRoot, ephemeral: false, excludeTurns: true,
    })
    threadId = forked?.thread?.id
    const { baseline } = settings
    if (typeof threadId !== 'string' || threadId === '' || threadId === sourceId ||
        forked.thread.forkedFromId !== sourceId || forked.thread.ephemeral !== false ||
        (forked.thread.projectId ?? null) !== projectId ||
        typeof forked.cwd !== 'string' || !sameFilePath(forked.cwd, workspaceRoot) ||
        !sameFilePath(forked.thread.cwd ?? '', workspaceRoot) ||
        ['model', 'modelProvider', 'reasoningEffort', 'approvalPolicy', 'approvalsReviewer',
          'activePermissionProfile', 'sandbox', 'runtimeWorkspaceRoots']
          .some(key => !isDeepStrictEqual(forked[key], baseline[key]))) {
      throw new Error('App Server returned a fork with unexpected origin, workspace, model, or permissions')
    }
    await session.call('thread/name/set', { threadId, name })
    await session.call('thread/settings/update', {
      threadId, model: baseline.model,
      ...(baseline.reasoningEffort == null ? {} : { reasoningEffort: baseline.reasoningEffort }),
    })
    if (compact) {
      checkLaunch()
      await compactReview({ session, threadId, timeoutMs })
    }
    return { threadId, model: baseline.model, effort: baseline.reasoningEffort ?? undefined }
  } catch (error) {
    const detail = threadId && threadId !== sourceId
      ? `review chat ${threadId} was created`
      : `the fork result for source ${sourceId} is unconfirmed`
    throw new DesktopDispatchError('review-fork', `${detail}: ${error.message}. Check the chat history before retrying.`)
  }
}
