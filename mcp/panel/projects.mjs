/**
 * The shared desktop's project list as the Codex panel's workspace choices: one DSH
 * `WorkspaceChoice` (`{ workspaceId, title, path, sessionIds }`, the shape of the upstream
 * `seams/workspaces.ts` at a783d72) per desktop project root, the selected-root resolution a
 * source chat implies, and the read-only frame one picked workspace reads as. The module owns no
 * MCP surface of its own — the integration entry registers the tools and maps these answers:
 *
 * - `panel` (the global/thread entry) accepts `{}` and is wired by the integration node alone;
 *   nothing here builds UI or registers tools.
 * - `panel_projects` accepts `{}`. The source chat comes only from the request's `_meta`
 *   (`threadId`, as the desktop injects it on every tool call) — never from the MCP process cwd,
 *   never from tool arguments. `panelProjects` answers `{ ok: true, items, selectedRoot, source }`;
 *   the integration publishes `structuredContent` as exactly `{ items, selectedRoot }`. An empty
 *   desktop project list is a clean `{ ok: true, items: [], selectedRoot: null }` — not a
 *   failure — so 空项目, offline and read failures stay distinguishable on the wire.
 * - `panel_snapshot` accepts `{ workspaceId }` — a pick out of the selector's own list, validated
 *   against that list, never read off an unlisted path — and answers
 *   `{ ok: true, workspaceId, frame }` with `frame` in the upstream `SuperworkerFrame` shape
 *   (`{ workspaceRoot, at, reading, sessions }`). The frame reads at the workspace's *ledger*
 *   root: a linked git worktree reads the main repository's ledger, while its display path stays
 *   the worktree. Record keys ride the frame's canonical root, exactly as the upstream panel does.
 * - Every `{ ok: false, code, reason }` answer maps to an MCP `isError` response whose text is
 *   `reason`. Codes: `offline` (the shared service is unreachable or unusable), `paged-out`
 *   (project/list pagination never ends), `bad-request` (an argument no selector could have
 *   produced), `unknown-workspace` (a valid id that is not in the selector's list),
 *   `read-failed` (the ledger reader threw).
 *
 * Preselection follows the upstream seam's own rule: only a unique real source chat puts its one
 * real thread id into that item's `sessionIds` — every other item keeps `[]`. Global
 * `mcp_extension_host` host threads, vanished sources and ambiguous matches keep every list empty
 * and `selectedRoot` null: no id is ever invented, no MCP-process cwd ever masquerades as a
 * project. An explicit panel pick outranks any preselection; that precedence lives in the
 * upstream UI, which consumes only the shapes produced here.
 *
 * The desktop session comes from the caller (the verified shared-service client of
 * launcher/plugin-link.mjs; `project/list` and `thread/read` are on its default allowlist, so no
 * extra grant is needed). `withPanelSession` is the release guard: whatever `run` does — return,
 * throw, or the open itself failing late — the session closes exactly once and nothing stays
 * connected. The frame reader is injected the same way (the shared ledger reader the
 * Antigravity checkout maintains at mcp/shared/ledger-reading.mjs), so this module depends on
 * nothing beyond the desktop session library and the existing main-worktree resolution
 * (`gitMainRootOf` in mcp/desktop/executor.mjs).
 */
import { existsSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { gitMainRootOf } from '../desktop/executor.mjs'
import { sameFilePath } from '../desktop/session.mjs'

/** The desktop's global temporary host thread: never a project source, never a project. */
export const GLOBAL_THREAD_SOURCE = 'mcp_extension_host'

/** project/list pagination stops here; a service that keeps paging is a fault, not a longer list. */
const MAX_LIST_PAGES = 32

/** The ledger directory name, as the vendored engine lays it down; the mcp layer spells it literally. */
const RECORD_DIR_NAME = '.superworker'

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** The root paths one desktop project carries; entries are strings or `{ path }` objects. Shape
 * parity with the root reader in mcp/desktop/dispatch.mjs (its copy is private to that module). */
export function projectRootsOf(project) {
  const roots = Array.isArray(project?.roots) ? project.roots : []
  const out = []
  for (const root of roots) {
    if (typeof root === 'string') out.push(root)
    else if (root !== null && typeof root === 'object' && typeof root.path === 'string') out.push(root.path)
  }
  return out
}

/** The displayed title: the desktop project's own name when it has one, the root's basename otherwise. */
export function titleOfRoot(rootPath, projectName) {
  if (typeof projectName === 'string' && projectName.trim() !== '') return projectName.trim()
  return basename(resolve(rootPath))
}

/** One canonical list key for a root: separator-insensitive everywhere and case-insensitive where
 * the platform is — two spellings of one root are one root. */
export function panelRootKey(rootPath) {
  const resolved = resolve(rootPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * The ledger root a workspace's records are read at: a linked git worktree reads the main
 * repository's ledger when the main repository holds one, and reads as its own (recordless)
 * workspace otherwise — the same rule the plugin entry applies (`resolveLedgerRoot` in
 * mcp/superworker-mcp.mjs). Display paths never rewrite: the worktree stays the worktree, only
 * the read goes to the main repository.
 */
export function panelLedgerRoot(workspacePath) {
  const root = resolve(workspacePath)
  const main = gitMainRootOf(root)
  if (!main.ok) return { root, association: 'plain', reason: main.reason }
  if (main.association === 'root') return { root, association: 'root' }
  if (!existsSync(join(main.repoRoot, RECORD_DIR_NAME))) {
    return { root, association: 'plain', reason: `the main repository ${main.repoRoot} holds no ${RECORD_DIR_NAME} ledger; the worktree reads as its own workspace` }
  }
  return { root: main.repoRoot, association: 'worktree' }
}

/** The flat `{ path, title }` entries of one project/list page set, one entry per project root. */
export function rootEntriesOf(projects) {
  const entries = []
  for (const project of Array.isArray(projects) ? projects : []) {
    if (project === null || typeof project !== 'object') continue
    for (const path of projectRootsOf(project)) entries.push({ path, title: project?.name })
  }
  return entries
}

/**
 * The selector's choices out of a project listing: one item per distinct root — the first
 * spelling wins, junk (non-absolute) roots drop — sorted by title then path so the order does
 * not depend on page or project order. The shape is exactly the upstream `WorkspaceChoice`; no
 * extra field rides along, because the upstream seam consumes this list verbatim.
 */
export function buildWorkspaceItems(rootEntries) {
  const byKey = new Map()
  for (const entry of Array.isArray(rootEntries) ? rootEntries : []) {
    const path = typeof entry?.path === 'string' ? entry.path : null
    if (path === null || path.trim() === '' || !isAbsolute(path)) continue
    const display = resolve(path)
    const key = panelRootKey(display)
    if (byKey.has(key)) continue
    byKey.set(key, {
      workspaceId: display,
      title: titleOfRoot(display, entry?.title),
      path: display,
      sessionIds: [],
    })
  }
  return [...byKey.values()].sort((a, b) => (
    a.title < b.title ? -1 : a.title > b.title ? 1
      : panelRootKey(a.path) < panelRootKey(b.path) ? -1 : 1
  ))
}

/**
 * Which one item a source chat's actual cwd selects: exact root equality first, then the
 * worktree's main ledger root when the chat itself sits in an unlisted worktree (a dispatched
 * node's checkout). The answer stays unique by construction — a cwd that claims two items (a
 * duplicated list, or an exact and a ledger match on different items) selects nothing and the
 * selector keeps its empty state.
 */
export function matchSourceRoot({ items, cwd, ledgerRootOf = panelLedgerRoot }) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return { item: null, matchedBy: 'none', reason: 'the source thread answers no working directory' }
  }
  const exact = items.filter((item) => sameFilePath(item.path, cwd))
  if (exact.length > 1) {
    return { item: null, matchedBy: 'ambiguous', reason: `${exact.length} listed roots equal the source cwd; refusing an ambiguous preselection` }
  }
  if (exact.length === 1) return { item: exact[0], matchedBy: 'exact' }
  const ledger = ledgerRootOf(cwd)
  if (ledger === null || typeof ledger?.root !== 'string') {
    return { item: null, matchedBy: 'none', reason: 'the source cwd resolves to no ledger root' }
  }
  const mapped = items.filter((item) => sameFilePath(item.path, ledger.root))
  if (mapped.length > 1) {
    return { item: null, matchedBy: 'ambiguous', reason: `${mapped.length} listed roots equal the source ledger root; refusing an ambiguous preselection` }
  }
  if (mapped.length === 1) return { item: mapped[0], matchedBy: 'ledger' }
  return { item: null, matchedBy: 'none', reason: 'the source cwd matches no listed root' }
}

/** The source thread id, read from the request metadata and from nowhere else. */
function threadIdOf(meta) {
  const raw = meta !== null && typeof meta === 'object' ? (meta.threadId ?? meta.thread_id) : null
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null
}

/** Read the source thread read-only (`includeTurns: false`): its source word and actual cwd.
 * A thread that cannot be read is a vanished source, not a listing failure. */
async function readSourceThread({ session, meta }) {
  const threadId = threadIdOf(meta)
  if (threadId === null) return null
  let thread = null
  try {
    thread = (await session.call('thread/read', { threadId, includeTurns: false }))?.thread ?? null
  } catch (error) {
    return { threadId, threadSource: null, cwd: null, reason: `the source thread could not be read: ${messageOf(error)}` }
  }
  return {
    threadId,
    threadSource: typeof thread?.threadSource === 'string' ? thread.threadSource : null,
    cwd: typeof thread?.cwd === 'string' && thread.cwd.trim() !== '' ? thread.cwd : null,
  }
}

/** All projects across the paginated listing; `project/list` first with `{}`, then `{ cursor }`. */
async function listProjectPages(session) {
  const projects = []
  let cursor
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const answer = await session.call('project/list', cursor === undefined ? {} : { cursor })
    const data = Array.isArray(answer?.data) ? answer.data : []
    projects.push(...data.filter((entry) => entry !== null && typeof entry === 'object'))
    const next = answer?.nextCursor
    if (typeof next !== 'string' || next === '') return { ok: true, projects }
    cursor = next
  }
  return { ok: false, code: 'paged-out', reason: `project/list still pages after ${MAX_LIST_PAGES} pages; refusing a truncated list` }
}

/**
 * `panel_projects`: the whole selector answer for one request. Whatever goes wrong with the
 * source — absent metadata, a vanished thread, a global host thread, an ambiguous match —
 * degrades to "no preselection" while the list itself still answers; only the listing's own
 * failure refuses. `source` rides along for diagnostics; the integration drops it.
 */
export async function panelProjects({ session, meta = null }) {
  if (session === null || typeof session !== 'object' || typeof session.call !== 'function') {
    throw new Error('panelProjects: a desktop session with call() is required')
  }
  let listing
  try {
    listing = await listProjectPages(session)
  } catch (error) {
    return { ok: false, code: 'offline', reason: `the shared service did not answer project/list: ${messageOf(error)}` }
  }
  if (!listing.ok) return { ok: false, code: listing.code, reason: listing.reason }
  const items = buildWorkspaceItems(rootEntriesOf(listing.projects))
  const source = await readSourceThread({ session, meta })
  if (source === null || source.threadSource === GLOBAL_THREAD_SOURCE) {
    return { ok: true, items, selectedRoot: null, source: null }
  }
  const match = matchSourceRoot({ items, cwd: source.cwd })
  if (match.item === null) {
    return { ok: true, items, selectedRoot: null, source: { ...source, matchedBy: match.matchedBy, reason: match.reason ?? null } }
  }
  for (const item of items) item.sessionIds = item === match.item ? [source.threadId] : []
  return { ok: true, items, selectedRoot: match.item.path, source: { ...source, matchedBy: match.matchedBy } }
}

/**
 * `panel_snapshot`: the frame of one explicitly picked workspace, validated against the
 * selector's own list — through a live listing (`session`) or the items a sibling
 * `panel_projects` answer already holds. The snapshot never reads an unlisted path and never
 * guesses a directory from an empty pick: without a valid workspaceId there is no frame.
 */
export async function panelSnapshot({ workspaceId, reader, session = null, items = null }) {
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '' || !isAbsolute(workspaceId)) {
    return { ok: false, code: 'bad-request', reason: `workspaceId must be an absolute workspace path the selector listed: ${JSON.stringify(workspaceId ?? null)}` }
  }
  if (reader === null || typeof reader !== 'object' || typeof reader.reading !== 'function' || typeof reader.sessions !== 'function') {
    throw new Error('panelSnapshot: a ledger reader with reading() and sessions() is required')
  }
  if (!Array.isArray(items) && (session === null || typeof session.call !== 'function')) {
    throw new Error('panelSnapshot: pass the selector items or a desktop session, to validate the pick against the selector list')
  }
  let listed = items
  if (listed === null) {
    try {
      const listing = await listProjectPages(session)
      if (!listing.ok) return { ok: false, code: listing.code, reason: listing.reason }
      listed = buildWorkspaceItems(rootEntriesOf(listing.projects))
    } catch (error) {
      return { ok: false, code: 'offline', reason: `the shared service did not answer project/list: ${messageOf(error)}` }
    }
  }
  const item = listed.find((entry) => sameFilePath(entry.path, workspaceId))
  if (item === undefined) {
    return { ok: false, code: 'unknown-workspace', reason: `workspaceId is not in the selector's list: ${JSON.stringify(workspaceId)}` }
  }
  const ledger = panelLedgerRoot(item.path)
  let reading
  let sessions
  try {
    reading = await reader.reading(ledger.root)
    sessions = await reader.sessions(ledger.root)
  } catch (error) {
    return { ok: false, code: 'read-failed', reason: `the ledger read failed at ${ledger.root}: ${messageOf(error)}` }
  }
  return { ok: true, workspaceId: item.workspaceId, frame: { workspaceRoot: ledger.root, at: Date.now(), reading, sessions } }
}

/**
 * The release guard over one panel request's connection: `open` hands back the verified client
 * (or the session itself — the same contract the desktop executor's `openClient` follows),
 * `run` works against the session, and the session closes exactly once — on the value path and
 * on the throw path alike. A request that ends keeps no shared-service connection behind.
 */
export async function withPanelSession({ open }, run) {
  if (typeof open !== 'function' || typeof run !== 'function') {
    throw new Error('withPanelSession: open() and run(session) are required')
  }
  const client = await open()
  const session = client?.session ?? client
  if (session === null || typeof session !== 'object' || typeof session.call !== 'function') {
    throw new Error('withPanelSession: open() must hand back a verified desktop client or session; a refused open stays refused')
  }
  try {
    return await run(session)
  } finally {
    try { session.close() } catch { /* already gone */ }
  }
}
