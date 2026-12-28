import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { defaultDesktopModel, DesktopDispatchError, resolveProject, verifyWorktreeAssociation } from './dispatch.mjs'
import { desktopReviewPermissions, reviewerKey } from './permissions.mjs'
import { AppServerError, MethodRefusedError, sameFilePath } from './session.mjs'

export const REVIEW_METHODS = ['thread/fork', 'thread/compact/start']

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

async function reviewSettings({ session, workspaceRoot, model, effort, modelProvider }) {
  // thread/start may persist project trust even for an ephemeral chat. Read the target
  // settings and explicitly override the source chat's policy in the fork request.
  const configuration = await session.call('config/read', { cwd: workspaceRoot, includeLayers: true })
  const { config } = configuration
  const targetModel = model ?? config.model ?? await defaultDesktopModel(session)
  const provider = modelProvider ?? config.model_provider ?? 'openai'
  const reasoningEffort = effort ?? config.model_reasoning_effort ?? undefined
  if (!targetModel || !provider) throw new DesktopDispatchError('review-policy', 'App Server did not identify the target review model route')
  const policy = await desktopReviewPermissions({ session, cwd: workspaceRoot, model: targetModel, configuration })
  if (!policy) throw new DesktopDispatchError('review-policy', 'App Server could not resolve the target review settings from read-only configuration')
  return {
    policy, reasoningEffort,
    params: {
      ...policy.settings, runtimeWorkspaceRoots: policy.runtimeWorkspaceRoots,
      model: targetModel, modelProvider: provider,
      ...(reasoningEffort === undefined ? {} : { config: { model_reasoning_effort: reasoningEffort } }),
    },
  }
}

function samePathSet(actual, expected) {
  return Array.isArray(actual) &&
    actual.every(path => typeof path === 'string' && isAbsolute(path) && expected.some(item => sameFilePath(path, item))) &&
    expected.every(path => actual.some(item => sameFilePath(item, path)))
}

function sandboxMatches(actual, expected) {
  if (!actual?.type) return false
  if (expected === null) return true // App Server materializes a confirmed named profile.
  if (actual.type !== expected.type) return false
  if (expected.type === 'dangerFullAccess') return true
  if ((actual.networkAccess ?? false) !== expected.networkAccess) return false
  return expected.type !== 'workspaceWrite' ||
    (samePathSet(actual.writableRoots, expected.writableRoots) &&
      (actual.excludeTmpdirEnvVar ?? false) === expected.excludeTmpdirEnvVar &&
      (actual.excludeSlashTmp ?? false) === expected.excludeSlashTmp)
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
    if (status === 'completed' && items.has(id)) compacted.resolve(null)
    else if (started.has(id) || items.has(id)) compacted.resolve(`compaction ended with ${status} without a confirmed result`)
  })
  const offClose = session.transportRef?.onClose?.(() => compacted.reject(new Error('connection closed during compaction')))
  const timer = setTimeout(() => compacted.reject(new Error('compaction completion was not confirmed')), timeoutMs)
  compacted.promise.catch(() => {})
  let warning
  try {
    await session.call('thread/compact/start', { threadId })
    warning = await compacted.promise
  } catch (error) {
    if (!(error instanceof MethodRefusedError) &&
        !(error instanceof AppServerError && [-32601, -32602].includes(error.appServerCode))) throw error
    warning = error.message
  } finally {
    clearTimeout(timer)
    offClose?.()
    offTurn()
    offItem()
    offStart()
  }
  if (warning) {
    const { thread } = await session.call('thread/read', { threadId, includeTurns: false })
    if (thread?.id !== threadId || thread.status?.type !== 'idle') {
      throw new Error(`${warning}; review chat is not confirmed idle`)
    }
    console.warn('[superworker] review chat %s continues without confirmed compaction: %s', threadId, warning)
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
      (source.projectId ?? null) !== projectId) {
    throw new DesktopDispatchError('review-source', `source chat ${sourceId} is not a persistent chat in the target workspace and project`)
  }
  const lastTurnId = await latestCompletedTurn(session, sourceId)
  const settings = await reviewSettings({ session, workspaceRoot, model, effort, modelProvider })
  checkLaunch()
  let threadId
  try {
    const forked = await session.call('thread/fork', {
      ...settings.params, threadId: sourceId, lastTurnId, cwd: workspaceRoot, ephemeral: false, excludeTurns: true,
    })
    threadId = forked?.thread?.id
    const { policy, params, reasoningEffort } = settings
    if (typeof threadId !== 'string' || threadId === '' || threadId === sourceId ||
        forked.thread.forkedFromId !== sourceId || forked.thread.ephemeral !== false ||
        (forked.thread.projectId ?? null) !== projectId ||
        typeof forked.cwd !== 'string' || !sameFilePath(forked.cwd, workspaceRoot) ||
        forked.model !== params.model || forked.modelProvider !== params.modelProvider ||
        (reasoningEffort !== undefined && forked.reasoningEffort !== reasoningEffort) ||
        !isDeepStrictEqual(forked.approvalPolicy, params.approvalPolicy) ||
        reviewerKey(forked.approvalsReviewer) !== reviewerKey(params.approvalsReviewer) ||
        (params.permissions !== undefined && forked.activePermissionProfile?.id !== params.permissions) ||
        !sandboxMatches(forked.sandbox, policy.expectedSandbox) ||
        !samePathSet(forked.runtimeWorkspaceRoots, policy.runtimeWorkspaceRoots)) {
      throw new Error('App Server returned a fork with unexpected origin, workspace, model, or permissions')
    }
    await session.call('thread/name/set', { threadId, name })
    if (compact) {
      checkLaunch()
      await compactReview({ session, threadId, timeoutMs })
    }
    return { threadId, model: forked.model, effort: forked.reasoningEffort ?? undefined }
  } catch (error) {
    const detail = threadId && threadId !== sourceId
      ? `review chat ${threadId} was created`
      : `the fork result for source ${sourceId} is unconfirmed`
    throw new DesktopDispatchError('review-fork', `${detail}: ${error.message}. Check the chat history before retrying.`)
  }
}
