/**
 * The Codex panel's reading face: real SuperWorker ledger data for a request that already names its
 * workspace. This module owns no MCP surface of its own — the integration entry registers the
 * tools, adds preferences to the project list and attaches the separate desktop activity
 * from activity.mjs alongside the shared ledger frame:
 *
 * - `panel_projects` accepts `{}` and publishes exactly `{ items, selectedRoot }`: one upstream
 *   `WorkspaceChoice` (`{ workspaceId, title, path, sessionIds }`, the shape of
 *   `src/client/seams/workspaces.ts` at a783d72) per distinct desktop project root, and
 *   `selectedRoot` — the matched item's `path`, or `null`. Only a unique real source chat (from the
 *   request's `_meta`, never from tool arguments or the MCP process cwd) puts its one real thread
 *   id into that item's `sessionIds`; every other item keeps `[]`. Global host threads, vanished
 *   sources and ambiguous matches keep every list empty and the selection null: no id is invented,
 *   no other thread is enumerated.
 * - `panel_snapshot` accepts `{ workspaceId }` — a pick out of the selector's own list, validated
 *   against that list before anything is read, never an arbitrary path and never an empty-path
 *   guess — and publishes exactly `{ workspaceId, frame }`, with `frame` in the upstream
 *   `SuperworkerFrame` shape (`{ workspaceRoot, at, reading, sessions }`). The frame carries the
 *   five records (nodes, cycles, instructions, issues, sparks) and the session side (notes, claims,
 *   tickets, relay faults, node configs) the map, overview, node detail, pools and instruction
 *   ledger draw from. A linked git worktree stays the display path while the read goes to the main
 *   repository's ledger — the existing main-worktree resolution of mcp/panel/projects.mjs.
 *
 * The records themselves are read by the shared ledger reader (mcp/shared/ledger-reading.mjs, the
 * Antigravity-maintained module synced verbatim into this repository) over this plugin's vendored
 * engine (vendor/superworker-core) — the same five records, the same session side and the same
 * shape judgments the DSH host serves, so the three hosts see one business reality. On this host
 * there is no agent registry to ask which sessions are alive right now, so no `aliveOf` is wired:
 * `alive` rides every session side as `null`, which the panel reads as "unknown", never as "every
 * session is gone".
 *
 * Failures come back as `{ ok: false, code, reason }` — `offline` (the shared service did not
 * answer the listing), `paged-out` (the listing never stops paging), `bad-request` (an argument no
 * selector could have produced), `unknown-workspace` (a valid absolute path that is not in the
 * selector's list), `read-failed` (the ledger reader threw) — and the consumer maps each to an MCP
 * `isError` answer with `reason` as the text. An empty desktop project list is not one of them: it
 * is a clean `{ ok: true, items: [], selectedRoot: null }`, so an empty selector, an offline
 * service and a failed read stay distinguishable on the wire.
 *
 * Every call is a read: nothing here writes a record, claims a node, starts a process or keeps a
 * connection open beyond the request (`withPanelSession` is re-exported as the consumer's
 * open/run guard). One snapshot reads the frame's two halves exactly once — no fingerprint pass
 * rides along, so one refresh never walks the ledger twice; the reader's own cheap `version` face
 * stays reachable through {@link createPanelReader} for a consumer that later wires one.
 */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRecordReader } from '../shared/ledger-reading.mjs'
import {
  panelProjects as workspaceChoicesOf,
  panelSnapshot as workspaceFrameOf,
  withPanelSession,
} from './projects.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(MODULE_DIR, '..', '..')

/** The vendored engine this plugin's panel reads against; the same root the MCP entry defaults to. */
export const DEFAULT_VENDOR_ROOT = join(PLUGIN_ROOT, 'vendor', 'superworker-core')

/**
 * The real record reader of this installation: the shared reading face over the vendored engine,
 * with no `aliveOf` — this host cannot say which sessions are alive, and says so with `null`.
 * Exposed so a consumer can reach the reader's additional faces (the `version` fingerprint, the
 * plugin declarations) when the integration wires one.
 */
export function createPanelReader({ vendorRoot = DEFAULT_VENDOR_ROOT } = {}) {
  return createRecordReader({ vendorRoot })
}

/** One reader per process: the reader itself caches the engine import and the plugin declarations. */
let sharedReader = null

function readerOf(injected) {
  if (injected !== undefined) return injected
  sharedReader ??= createPanelReader()
  return sharedReader
}

/**
 * `panel_projects`: the selector answer for one request — exactly `{ ok, items, selectedRoot }`
 * on success, `{ ok, code, reason }` on failure. The source-match diagnostics the lower module
 * carries (`source`) stop here: the published shape is the upstream seam's own, verbatim.
 */
export async function panelProjects({ session, meta = null } = {}) {
  const answer = await workspaceChoicesOf({ session, meta })
  return answer.ok
    ? { ok: true, items: answer.items, selectedRoot: answer.selectedRoot }
    : { ok: false, code: answer.code, reason: answer.reason }
}

/**
 * `panel_snapshot`: the frame of one explicitly picked workspace — exactly
 * `{ ok, workspaceId, frame }` on success, `{ ok, code, reason }` on failure. The pick is
 * validated against the selector's own list (a live listing through `session`, or the items a
 * sibling `panel_projects` answer already holds) before any disk read; the reader defaults to this
 * installation's real one and is injectable for seams that must spell their own (tests, probes).
 */
export async function panelSnapshot({ workspaceId, session = null, items = null, reader } = {}) {
  const answer = await workspaceFrameOf({
    workspaceId,
    session,
    items,
    reader: readerOf(reader),
  })
  return answer.ok
    ? { ok: true, workspaceId: answer.workspaceId, frame: answer.frame }
    : { ok: false, code: answer.code, reason: answer.reason }
}

export { withPanelSession }
