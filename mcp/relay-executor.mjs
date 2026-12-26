/**
 * Host-routing executor for the desktop-lifecycle relay (node ⑥).
 *
 * The cycle-advance module hands its executor one dispatch request per node whose `host` word is
 * fixed by the grant. This router picks the route that word names — dsh, antigravity or the
 * desktop shared service (codex) — and refuses anything else. It adds no dispatch capability of
 * its own: every route is one of the packaged executors, prepared and released the way its own
 * entry uses it.
 *
 * Refusals are `CycleAdvanceError('refused', …)` so the cycle-advance module classifies them as
 * provably-not-sent (safe release, no pending-check) rather than send-phase unknowns.
 */
import { CycleAdvanceError } from './cycle-advance.mjs'

const ROUTED_HOSTS = Object.freeze(['dsh', 'antigravity', 'codex'])

/**
 * `routes` (all optional): `dsh` — an executor instance; `antigravity` — an executor instance,
 * prepared per request from the request's own model/effort (the antigravity executor requires
 * `prepare(preview)` before any dispatch); `codex` — a desktop executor instance, wrapped in the
 * per-request prepare → dispatch → release claim its entry uses (its `dispatch` is create-only
 * by construction; the relay never sends).
 */
export function createRelayExecutor({ dsh, antigravity, desktop } = {}) {
  const routes = { dsh, antigravity, codex: desktop }
  return {
    /** Router face: the only method the engine's executor contract names. */
    async dispatch(request = {}) {
      const host = typeof request.host === 'string' ? request.host.trim() : ''
      if (host === '') {
        throw new CycleAdvanceError('refused', 'unselected-host', 'the dispatch request names no host; the relay cannot choose a route — nothing was dispatched')
      }
      if (!ROUTED_HOSTS.includes(host)) {
        throw new CycleAdvanceError('refused', 'unselected-host', `the relay routes dsh, antigravity and codex only, and the request names "${host}" — nothing was dispatched`)
      }
      const route = routes[host]
      if (route === undefined || route === null) {
        throw new CycleAdvanceError('refused', 'unselected-host', `the relay has no route for host "${host}" on this launch — the node cannot be delivered here; nothing was dispatched`)
      }
      if (host === 'antigravity') {
        // The antigravity executor needs its prepare step; the request itself carries the
        // granted model (and the absence of effort — the grade rides in the model id).
        await route.prepare({ model: request.model, ...(request.effort === undefined ? {} : { effort: request.effort }) })
        return route.dispatch(request)
      }
      if (host === 'codex') {
        await route.prepare?.()
        try {
          return await route.dispatch(request)
        } finally {
          route.release?.()
        }
      }
      return route.dispatch(request)
    },
  }
}
