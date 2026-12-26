/**
 * Codex as a Core caller. The common conductor owns the graph, scheduling,
 * pause state, concurrency, dispatch claims and settlement. This adapter
 * supplies only the local execution routes and protects uncertain receipts.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readDeliveryRecord } from './desktop/executor.mjs'

export function validCycleName(name) {
  return typeof name === 'string' && name.trim() === name && name.length > 0 &&
    !name.startsWith('-') && !/[\\/:*?"<>|\x00-\x1f]/.test(name) && !name.endsWith('.')
}

export function pendingDispatch(root, cycle, node, fault) {
  if (/-dispatch-unknown$|^codex-sending$|^pending-check$|^(?:codex-)?outcome[-_]unknown$/.test(fault?.code)
    || /dispatch-unknown|pending-check|outcome[-_]unknown|is out already, but the claim/.test(fault?.detail ?? '')) return true
  // Earlier development builds kept private claims. Never replay a request
  // whose outcome they could not establish, or treat an old grant as consent.
  if (!validCycleName(cycle) || !validCycleName(node)) return true
  try {
    const path = join(root, '.superworker', 'meta', 'cycle-advance', 'claims', cycle, node + '.json')
    const old = JSON.parse(readFileSync(path, 'utf8'))
    return old.status === 'in-flight' || old.status === 'pending-check'
  } catch (error) {
    return error.code !== 'ENOENT'
  }
}

// Core's advance observer records the driving host, which can be the sending
// peer. Only a Codex-specific creation fault can be resolved by this release.
function codexCreationFault(fault, cycle) {
  if (fault?.cycle !== cycle) return false
  if (fault.code === 'codex-outcome-unknown') return true
  if (fault.host === 'codex' && ['outcome_unknown', 'codex-sending'].includes(fault.code)) return true
  return fault.code === 'dispatch-failed' &&
    /^(?:codex-outcome-unknown:|pending-check: codex delivery outcome unknown|outcome_unknown: Check the Codex chat)/.test(fault.detail ?? '')
}

// Called under the delivery's send lock after verifying the exact untouched
// chat. An external retry --drop may already have withdrawn the start marker.
export async function reconcileUnsent({ engine, handle, root, cycle, node }) {
  const line = await handle.ledger.cycles.show(cycle)
  const standing = await handle.ledger.cycles.standing(cycle, node)
  if (!line.paused || standing.standing !== 'holding' || standing.signal !== null ||
      existsSync(join(root, '.superworker', 'meta', 'launch', cycle, node, 'dispatching'))) {
    throw new Error('pause this cycle and verify the node is held with no handoff or in-flight dispatch')
  }
  const fault = (await engine.readRelayFaults(root))[node]
  const uncertain = pendingDispatch(root, cycle, node, fault)
  if (uncertain && (!codexCreationFault(fault, cycle) || pendingDispatch(root, cycle, node))) {
    throw new Error('a separate uncertain dispatch needs reconciliation')
  }
  if ((await handle.conductor.startedHolding({ cycle })).includes(node)) {
    await handle.ledger.cycles.retry(cycle, node, { drop: true })
  }
  if (uncertain) await engine.clearRelayFault(root, node)
}

export async function advanceCore({ engine, root, cycle, preview, pluginsDir, vendorRoot, homeDir, probe, language, drill, routes }) {
  const opened = new Set()
  const pending = new Set()
  const markUncertain = async node => {
    pending.add(node)
    // Stop new work through the same shared state every host reads. Other
    // already running nodes can still settle. An open may have succeeded.
    try { await handle.ledger.cycles.pause(cycle) } catch { /* keep the per-node evidence */ }
  }
  const executor = {
    async dispatch(request) {
      const { host, node } = request
      if (request.cycle !== cycle || request.dryRun || preview || drill) throw new Error('dispatch refused outside the requested live cycle')
      const route = host === 'codex' ? routes.desktop : host === 'dsh' ? routes.dsh : host === 'antigravity' ? routes.antigravity : null
      if (!route || !request.model?.trim()) throw new Error('select a supported host and an explicit model for this node')
      if (pending.size) throw new Error('the line has a pending receipt, no further dispatch')
      const fault = (await engine.readRelayFaults(root))[node]
      if (pendingDispatch(root, cycle, node, fault) || readDeliveryRecord(root, node) !== null) {
        await markUncertain(node)
        throw new Error('pending-check: reconcile this node before opening any further session')
      }
      if (host === 'codex') await route.prepare()
      if (host === 'antigravity') await route.prepare(request)
      try {
        const assertDispatchAllowed = async () => {
          const [live, line] = await Promise.all([
            handle.conductor.dispatchPreview({ cycle, node }),
            handle.ledger.cycles.show(cycle),
          ]).catch(() => { throw new Error(host + '-dispatch-refused unable to revalidate the current Core claim') })
          if (!live.ready || line.paused || live.host !== host || live.model !== request.model ||
              live.effort !== request.effort || live.prompt_text !== request.prompt) {
            throw new Error(host + '-dispatch-refused selection or dispatch gate changed during preparation')
          }
        }
        await assertDispatchAllowed()
        // Core washes this node's existing fault slot only after its started
        // marker lands. A hard exit while crossing a door leaves evidence.
        await engine.recordRelayFault(root, { node, cycle, host, source: 'advance', code: 'codex-sending' })
        let receipt
        try {
          receipt = await route.dispatch({ ...request, pipeline: true, assertDispatchAllowed })
        } catch (error) {
          if (error?.kind !== 'refused' && !/^(?:dsh|antigravity|desktop)-dispatch-refused\b/.test(error.message)) {
            await markUncertain(node)
            throw new Error('pending-check: ' + host + ' delivery outcome unknown. Check the host and audit before resuming.')
          }
          throw error
        }
        opened.add(node)
        return receipt
      } finally {
        if (host === 'codex') route.release()
      }
    },
  }
  const handle = engine.open(root, {
    packageRoot: vendorRoot, pluginsDir, homeDir, language, drivingHost: 'codex',
    hostsProbe: probe, preflightHost: probe.preflight, ...(preview ? {} : { executor }),
  })
  if (preview) {
    return { action: 'preview', cycle, plan: await handle.conductor.next({ cycle }) }
  }
  if (drill) throw new Error('DSH_CONDUCT_SPAWN_DRY_RUN is enabled. No live wave was requested from Core.')
  const result = await handle.conductor.advance({ cycle })
  for (const failure of result.failures ?? []) {
    if (opened.has(failure.node_id)) await markUncertain(failure.node_id)
  }
  const dispatches = result.dispatches.filter(({ receipt }) => receipt.action !== 'already_open').map(({ node_id, receipt }) => ({
    node: node_id, action: receipt.action, host: receipt.session?.host,
    sessionId: receipt.session?.sessionId,
    ...(receipt.session?.delivery?.pendingVisible ? { pendingVisible: true } : {}),
  }))
  // Never return launch material, transport credentials or the full session.
  return {
    action: pending.size ? 'pending-check' : 'advance', cycle, pinned: result.pinned, dispatches,
    skipped: result.dispatches.filter(({ receipt }) => receipt.action === 'already_open').map(({ node_id }) => node_id),
    failures: result.failures ?? [], pendingCheck: [...pending], plan: result.plan,
  }
}
