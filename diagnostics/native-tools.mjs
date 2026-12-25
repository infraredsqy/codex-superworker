/**
 * Native-tools (codex_app) evidence for the diagnostic, per ⑦'s conclusions
 * (experiments/native-compat/RESULTS.md — read-only; that directory is never modified).
 *
 * The three-state judgment core below is copied from ⑦'s pure verdict library
 * (experiments/native-compat/native-compat-lib.mjs: STATE / classifyInstall / classifyManifest /
 * classifyRegistrationActiveInSharedMode) so this directory packages without dragging the
 * experiments tree along. The wording and rules are ⑦'s; any change must follow the RESULTS.md
 * version retest trigger, not local taste.
 *
 * Two read-only evidence pieces are gathered here:
 * - install layer: scan the codex-app-tools plugin cache the way ⑦'s probe does (file reads
 *   only, newest version dir with server.mjs; manifest parsed for the desktop-channel facts).
 * - connection layer: judge a `mcpServerStatus/list` answer taken from the diagnostic's own
 *   read-only shared-service connection. The diagnostic never creates a thread; if the server
 *   insists on one, the layer answers unknown and ⑦'s fail-closed rule applies.
 *
 * No offline stdio listing probe runs here: launching the tool process is ⑦'s experiment
 * procedure, not something an install-troubleshooting command needs, and the diagnostic keeps
 * the "no child beyond the per-client bridge" discipline.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { TESTED_VERSIONS } from './diagnose-lib.mjs'

/* ---- copied from ⑦ native-compat-lib.mjs (three-state vocabulary and install/registration
        verdicts); source of truth: experiments/native-compat/RESULTS.md ---- */

const STATE = Object.freeze({ VERIFIED: 'verified', UNAVAILABLE: 'unavailable', UNKNOWN: 'unknown' })

export const NATIVE_LAYER_STATE = STATE

/** ⑦ install-layer verdict: dir probe facts → three states. */
export function classifyInstall({ dirFound, version, serverFileExists, manifestReadable, error = null }) {
  if (error !== null) return { state: STATE.UNKNOWN, reason: `install probe error: ${error}` }
  if (!dirFound) return { state: STATE.UNAVAILABLE, reason: 'no codex-app-tools plugin cache directory found' }
  if (!serverFileExists) return { state: STATE.UNKNOWN, reason: `cache ${version ?? ''} carries no server.mjs entry` }
  if (!manifestReadable) return { state: STATE.UNKNOWN, reason: `.mcp.json manifest unreadable in ${version ?? ''}` }
  return { state: STATE.VERIFIED, reason: `installed cache ${version} with server.mjs and a readable .mcp.json manifest` }
}

/** ⑦ registration-layer facts from the .mcp.json manifest (no desktop process inference). */
export function classifyManifest(manifest) {
  if (manifest === null || typeof manifest !== 'object') {
    return { state: STATE.UNKNOWN, reason: 'manifest is not an object' }
  }
  const server = manifest.mcpServers?.codex_app
  if (server === null || typeof server !== 'object') {
    return { state: STATE.UNKNOWN, reason: 'manifest carries no codex_app server entry' }
  }
  const envVars = Array.isArray(server.env_vars) ? server.env_vars.map(String) : []
  const tools = server.tools !== null && typeof server.tools === 'object' && !Array.isArray(server.tools) ? server.tools : {}
  const promptTools = Object.entries(tools).filter(([, conf]) => conf?.approval_mode === 'prompt').map(([name]) => name)
  return {
    state: STATE.VERIFIED,
    serverName: 'codex_app',
    enabledDefault: server.enabled === true,
    defaultApprovalMode: typeof server.default_tools_approval_mode === 'string' ? server.default_tools_approval_mode : null,
    promptTools,
    requiresDesktopPipeEnv: envVars.includes('CODEX_APP_TOOLS_PIPE_PATH'),
    requiresCallerHostId: envVars.includes('CODEX_APP_TOOLS_CALLER_HOST_ID'),
    parentBindingId: server.env?.CODEX_MCP_PARENT_BINDING_ID ?? null,
    reason: `manifest parsed: enabled=${server.enabled === true}, ${promptTools.length} prompt-approval tools, pipe env ${envVars.includes('CODEX_APP_TOOLS_PIPE_PATH') ? 'required' : 'absent'}`,
  }
}

/**
 * ⑦ shared-mode registration fact: `false` when manifest facts prove the registration cannot
 * activate in shared launch mode, `null` when only a live connection can decide. Offline facts
 * never yield `true` — the "a manifest alone never claims recovery" rule at this layer.
 */
export function classifyRegistrationActiveInSharedMode(registration) {
  if (registration?.state !== STATE.VERIFIED) return null
  if (registration.enabledDefault !== true) return false
  if (registration.requiresDesktopPipeEnv === true || registration.requiresCallerHostId === true) return false
  return null
}

/* ---- end of the copied ⑦ core ---- */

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
    manifestReadable: resolved.manifest !== null,
  })
  const registration = resolved.manifest !== null
    ? classifyManifest(readManifest(resolved.manifest))
    : { state: STATE.UNKNOWN, reason: resolved.found ? 'no readable .mcp.json manifest in the cache' : 'no codex-app-tools cache on this machine' }
  return {
    resolved: { root: resolved.root, version: resolved.version ?? null, entry: resolved.entry, manifest: resolved.manifest },
    verdict: { ...verdict, version: resolved.version ?? null },
    registration: { ...registration, registrationActiveInSharedMode: classifyRegistrationActiveInSharedMode(registration) },
    versionBand: { tested: TESTED_VERSIONS.appToolsCache, matches: resolved.version === TESTED_VERSIONS.appToolsCache },
  }
}

/**
 * Judge one `mcpServerStatus/list` answer (or its failure) for the connection layer.
 * `answer` is the parsed result on success, or `error` carrying the refusal text.
 */
export function judgeConnectionLayer({ answer = null, error = null }) {
  if (typeof error === 'string' && error.length > 0) {
    if (error.startsWith('skipped:')) {
      // runConnectionCheck prefixes every pre-connection short-circuit with `skipped:`:
      // the connection was never initiated, so the status surface was never asked.
      // The dispatch-thread speculation belongs to real call failures only.
      return {
        state: STATE.UNKNOWN,
        reason: `the connection was never initiated, so mcpServerStatus/list was not asked: ${error.slice(0, 200)}`,
      }
    }
    return {
      state: STATE.UNKNOWN,
      reason: `mcpServerStatus/list did not answer: ${error.slice(0, 200)} — the status surface may require a dispatch thread, which a read-only diagnostic never creates`,
    }
  }
  const entries = Array.isArray(answer?.data) ? answer.data : []
  return {
    state: STATE.VERIFIED,
    reason: `mcpServerStatus/list answered ${entries.length} entr(ies) on this connection`,
    entries: entries.map((entry) => ({
      name: entry?.name ?? null,
      pluginId: entry?.pluginId ?? null,
      runtimeStatus: entry?.runtimeStatus ?? null,
    })),
  }
}
