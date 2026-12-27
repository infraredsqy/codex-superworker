import { createDesktopExecutor } from '../desktop/executor.mjs'

const consults = {
  consultMigration: { title: 'Migration', corePrompt: 'CONSULT_PROMPT', skill: 'sw-route' },
  consultRoute: { title: 'Plan', prompt: '/sw-route', skill: 'sw-route' },
  consultConduct: { title: 'Conduct', prompt: '/sw-conduct', skill: 'sw-conduct' },
  consultUnassigned: { title: 'Unassigned nodes', corePrompt: 'UNASSIGNED_PROMPT' },
  consultInit: { title: 'Initialize', prompt: '/sw-route', skill: 'sw-route' },
}

const landed = () => ({ ok: true, text: '' })

function refusal(code, error) {
  return { ok: false, code, detail: error instanceof Error ? error.message : String(error) }
}

/** The PanelPort doors share Core's pipeline state and the desktop's chat opener. */
export async function panelDoor({ engine, io, threadCwd, desktop, action, args }) {
  if (Object.hasOwn(consults, action)) {
    const { title, prompt, corePrompt, skill } = consults[action]
    try {
      const executor = createDesktopExecutor({ ...desktop, workspaceRoot: io.root, threadCwd })
      await executor.consult({
        name: `SuperWorker - ${title}`,
        prompt: prompt ?? engine[corePrompt],
        skillName: skill === undefined ? undefined : `codex-superworker:${skill}`,
      })
      return landed()
    } catch (error) {
      return refusal('open-failed', error)
    }
  }

  const [cycle, node] = args
  try {
    if (action === 'advanceCycle') {
      const handle = engine.open(io.root, io)
      const receipt = await handle.conductor.advance({ cycle })
      // The Core already records each failed cell. A partially opened wave can still proceed.
      if (receipt.dispatches.length === 0 && receipt.failures?.length) {
        return refusal('dispatch-refused', receipt.failures[0].error)
      }
      return landed()
    }
    if (action === 'openNodeSession' || action === 'retryNode') {
      const handle = engine.open(io.root, io)
      if (action === 'retryNode') await handle.ledger.cycles.retry(cycle, node, { drop: true })
      await handle.conductor.dispatch({ cycle, node })
      return landed()
    }
    return refusal('arg-not-allowed', action)
  } catch (error) {
    return refusal('dispatch-refused', error)
  }
}
