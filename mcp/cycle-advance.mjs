/**
 * Codex's unified Core executor: routes each dispatch request to the node's chosen host
 * (`codex`, `dsh`, or `antigravity`) and records the opened session note on the shared ledger.
 */
import { createAntigravityExecutor } from './antigravity-dispatch.mjs'
import { DESKTOP_HOST_WORD, createDesktopExecutor } from './desktop/executor.mjs'
import { createDshExecutor, defaultDshDeps } from './dsh/dsh-dispatch.mjs'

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
  return {
    async dispatch(request = {}) {
      const targetHost = typeof request.host === 'string' && request.host.trim() !== '' ? request.host.trim() : DESKTOP_HOST_WORD
      if (request.dryRun === true) return { drill: true, host: targetHost }
      let receipt
      if (targetHost === DESKTOP_HOST_WORD) {
        const executor = createDesktopExecutor({
          workspaceRoot: root,
          threadCwd: threadCwd ?? root,
          ...desktop,
        })
        receipt = await executor.dispatch({ ...request, host: DESKTOP_HOST_WORD })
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
        await engine.open(root, {
          packageRoot: vendorRoot,
          pluginsDir,
          ...(homeDir === undefined ? {} : { homeDir }),
        }).sessions.note(request.node, 'run', receipt.sessionId, targetHost).catch(() => undefined)
      }
      return receipt
    },
  }
}
