/**
 * Separate local cache facts from the runtime of codex_app in an explicitly supplied thread.
 * The P12 probe (experiments/native-compat/P12.md) found that a threadless status list can run
 * discovery and its null runtimeStatus does not describe a chat. The diagnostic never runs
 * that query, starts a tool process, or calls a tool.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { TESTED_VERSIONS } from './diagnose-lib.mjs'

const STATE = Object.freeze({ VERIFIED: 'verified', UNAVAILABLE: 'unavailable', UNKNOWN: 'unknown' })
const STATUS_PAGE_LIMIT = 5
const RUNTIME_STATUSES = new Set(['notStarted', 'starting', 'connected', 'authenticationRequired', 'failed', 'cancelled', 'disabled'])

/** ⑦ install-layer verdict: dir probe facts → three states. */
export function classifyInstall({ dirFound, version, serverFileExists, manifestReadable, error = null }) {
  if (error !== null) return { state: STATE.UNKNOWN, reason: `install probe error: ${error}` }
  if (!dirFound) return { state: STATE.UNAVAILABLE, reason: 'no codex-app-tools plugin cache directory found' }
  if (!serverFileExists) return { state: STATE.UNKNOWN, reason: `cache ${version ?? ''} carries no server.mjs entry` }
  if (!manifestReadable) return { state: STATE.UNKNOWN, reason: `.mcp.json manifest unreadable in ${version ?? ''}` }
  return { state: STATE.VERIFIED, reason: `installed cache ${version} with server.mjs and a readable .mcp.json manifest` }
}

/** Locate the app-tools cache (explicit dir or the default user cache). Read-only. */
export function resolveAppToolsDir(explicit = null) {
  const root = typeof explicit === 'string' && explicit.trim() !== ''
    ? resolve(explicit)
    : join(homedir(), '.codex', 'plugins', 'cache', 'openai-bundled', 'codex-app-tools')
  if (!existsSync(root) || !statSync(root).isDirectory()) return { found: false, root, version: null, entry: null, manifest: null }
  let versions = []
  try {
    versions = readdirSync(root).filter((name) => existsSync(join(root, name, 'server.mjs'))).sort()
  } catch {
    return { found: true, root, version: null, entry: null, manifest: null }
  }
  if (versions.length === 0) return { found: true, root, version: null, entry: null, manifest: null }
  const version = versions.at(-1)
  const dir = join(root, version)
  const entry = join(dir, 'server.mjs')
  const manifest = join(dir, '.mcp.json')
  return { found: true, root, version, entry, manifest: existsSync(manifest) ? manifest : null }
}

function readManifest(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** ⑦ install-layer three-state verdict from the file facts. */
export function probeInstallLayer(explicit = null) {
  const resolved = resolveAppToolsDir(explicit)
  const verdict = classifyInstall({
    dirFound: resolved.found,
    version: resolved.version ?? null,
    serverFileExists: typeof resolved.entry === 'string' && existsSync(resolved.entry),
    manifestReadable: resolved.manifest !== null && readManifest(resolved.manifest) !== null,
  })
  return {
    resolved: { root: resolved.root, version: resolved.version ?? null, entry: resolved.entry, manifest: resolved.manifest },
    verdict: { ...verdict, version: resolved.version ?? null },
    versionBand: { tested: TESTED_VERSIONS.appToolsCache, matches: resolved.version === TESTED_VERSIONS.appToolsCache },
  }
}

/** Read only the supplied thread and server. A partial list cannot establish the verdict. */
export async function probeNativeConnection(session, { threadId, timeoutMs }) {
  if (typeof threadId !== 'string' || threadId.trim() === '') {
    return { state: STATE.UNKNOWN, reason: 'no existing chat ID supplied (--thread-id); native MCP status was not queried' }
  }
  const scope = { threadId, serverName: 'codex_app', detail: 'toolsAndAuthOnly' }
  const unknown = (reason) => ({ state: STATE.UNKNOWN, threadId, reason })
  const cursors = new Set()
  const entries = []
  let cursor
  try {
    for (let page = 0; page < STATUS_PAGE_LIMIT; page += 1) {
      const params = cursor === undefined ? scope : { ...scope, cursor }
      const answer = await session.call('mcpServerStatus/list', params, { timeoutMs })
      if (!Array.isArray(answer?.data)) return unknown('mcpServerStatus/list did not return a data array')
      for (const entry of answer.data) {
        if (entry?.name !== scope.serverName) continue
        const { tools, toolsError, runtimeStatus } = entry
        const hasCatalog = (toolsError === null || toolsError === undefined)
          && tools !== null && typeof tools === 'object' && !Array.isArray(tools)
        entries.push({
          name: entry.name,
          pluginId: typeof entry.pluginId === 'string' ? entry.pluginId : null,
          runtimeStatus: RUNTIME_STATUSES.has(runtimeStatus) ? runtimeStatus : null,
          toolCount: hasCatalog ? Object.keys(tools).length : null,
        })
      }
      cursor = answer.nextCursor
      if (cursor === null) {
        if (entries.length !== 1) return unknown('the scoped status reply did not identify exactly one codex_app entry')
        const [{ runtimeStatus }] = entries
        const facts = { threadId, entries }
        if (runtimeStatus === 'connected') return { ...facts, state: STATE.VERIFIED, reason: 'codex_app reports connected in the specified chat' }
        if (runtimeStatus === 'disabled' || runtimeStatus === 'failed') {
          return { ...facts, state: STATE.UNAVAILABLE, reason: `codex_app reports ${runtimeStatus} in the specified chat` }
        }
        return { ...facts, state: STATE.UNKNOWN, reason: `codex_app runtime is unverified in the specified chat (runtimeStatus=${runtimeStatus})` }
      }
      if (typeof cursor !== 'string' || cursor === '' || cursors.has(cursor)) {
        return unknown('mcpServerStatus/list returned an invalid or repeated pagination cursor')
      }
      cursors.add(cursor)
    }
    return unknown(`mcpServerStatus/list did not finish within ${STATUS_PAGE_LIMIT} pages`)
  } catch (error) {
    const code = error?.appServerCode
    const suffix = Number.isInteger(code) || code === 'timeout' ? ` (${code})` : ''
    return unknown(`the scoped mcpServerStatus/list request failed${suffix}`)
  }
}
