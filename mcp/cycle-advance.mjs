/**
 * Codex's unified Core executor: routes each dispatch request to the node's chosen host
 * (`codex`, `dsh`, or `antigravity`) and records the opened session note on the shared ledger.
 */
import { createAntigravityExecutor } from './antigravity-dispatch.mjs'
import { DESKTOP_HOST_WORD, createDesktopExecutor } from './desktop/executor.mjs'
import { createDshExecutor, defaultDshDeps } from './dsh/dsh-dispatch.mjs'
import { inspectInstalledLaunch, readDesktopBinding } from '../launcher/plugin-link.mjs'
import { reviewRoundOf } from '../vendor/superworker-core/plugins/review/tools/round.mjs'

function canForkLocally(desktop) {
  if (process.platform !== 'win32') return false
  if (typeof desktop?.connect === 'function') return true
  try {
    const bound = desktop?.installation ? { ok: true, binding: desktop.installation } : readDesktopBinding()
    return bound.ok && inspectInstalledLaunch(bound.binding).ok
  } catch {
    return false
  }
}

async function reviewSourceOf(core, { cycle, node }) {
  const [route, line, nodes] = await Promise.all([
    core.sessions.route(cycle), core.ledger.cycles.show(cycle), core.ledger.dag.snapshot(),
  ])
  if (route?.host !== DESKTOP_HOST_WORD || !line.nodes?.includes(node) || nodes[node]?.inserted_by !== 'review') {
    throw new Error('this acceptance review has no local Codex planning session for its line')
  }
  const title = nodes[node].title
  const { previous } = reviewRoundOf(line.nodes, nodes, 'review', node)
  if (previous === null) return { threadId: route.session, compact: false, title }
  const { run } = await core.sessions.show(previous)
  const latest = run.at(-1)
  if (latest?.host !== DESKTOP_HOST_WORD) throw new Error(`previous review ${previous} has no local Codex run session`)
  return { threadId: latest.session, compact: true, title }
}

export function createHostExecutor({
  engine,
  root,
  threadCwd,
  vendorRoot,
  pluginsDir,
  homeDir,
  probe,
  dshDeps,
  dshEnv,
  dshTimeouts,
  desktop,
}) {
  const openCore = () => engine.open(root, { packageRoot: vendorRoot, pluginsDir, homeDir })
  return {
    get reviewFork() { return canForkLocally(desktop) },
    async dispatch(request = {}) {
      const targetHost = typeof request.host === 'string' && request.host.trim() !== '' ? request.host.trim() : DESKTOP_HOST_WORD
      if (request.dryRun === true) return { drill: true, host: targetHost }
      let receipt
      if (targetHost === DESKTOP_HOST_WORD) {
        const review = request.inserted_by === 'review' ? await reviewSourceOf(openCore(), request) : undefined
        const executor = createDesktopExecutor({
          workspaceRoot: root,
          threadCwd: threadCwd ?? root,
          ...desktop,
          ...(review ? { threadCwd: root } : {}),
        })
        receipt = await executor.dispatch({ ...request, host: DESKTOP_HOST_WORD, review })
      } else if (targetHost === 'dsh') {
        const executor = createDshExecutor(dshDeps ?? defaultDshDeps(), {
          workspaceRoot: root,
          env: dshEnv,
          ...dshTimeouts,
          ...(homeDir === undefined ? {} : { homeDir }),
        })
        receipt = await executor.dispatch({ ...request, host: 'dsh' })
      } else if (targetHost === 'antigravity') {
        const executor = createAntigravityExecutor({ probe, workspaceRoot: root })
        await executor.prepare({ model: request.model, effort: request.effort })
        receipt = await executor.dispatch({ ...request, host: 'antigravity' })
      } else {
        throw new Error(`unsupported dispatch host "${targetHost}" (choose "codex", "dsh", or "antigravity")`)
      }
      if (typeof receipt?.sessionId === 'string' && receipt.sessionId.length > 0 && typeof request.node === 'string' && request.node.length > 0) {
        await openCore().sessions.note(request.node, 'run', receipt.sessionId, targetHost).catch(() => undefined)
      }
      return receipt
    },
  }
}
