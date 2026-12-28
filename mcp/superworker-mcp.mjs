#!/usr/bin/env node
/**
 * The Codex SuperWorker plugin's only MCP server: one stdio tool named `superworker`.
 *
 * The shared MCP module comes from Antigravity. Codex owns workspace resolution,
 * its local host probe and the executor used by Core.
 *
 * The app-only tools serve the native panel over this same connection. Project operations use
 * the selector's workspace, which may differ from the chat workspace.
 */
import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHostExecutor } from './cycle-advance.mjs'
import { panelLedgerRoot, threadIdOf } from './panel/projects.mjs'
import { panelOperation, panelTools } from './panel/operations.mjs'
import { panelPrefs } from './panel/prefs.mjs'
import { createHostsProbe } from './hosts-probe.mjs'
import { openVerifiedDesktopClient, readDesktopBinding } from '../launcher/plugin-link.mjs'
import { sameFilePath } from './desktop/session.mjs'
import { createPanelReader, panelProjects, panelSnapshot, withPanelSession } from './panel/reading.mjs'
import { readPanelActivity, readPanelSessionIds } from './panel/activity.mjs'
import { renderPanelDocument } from './panel/view/assemble.mjs'
import { createToolHandler, engineResult, runStdio, toolError } from './shared/server.mjs'
export { argvOf, isHelpOnly, toolError, validateToolArguments } from './shared/server.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(MODULE_DIR, '..')
const DEFAULT_VENDOR_ROOT = join(PLUGIN_ROOT, 'vendor', 'superworker-core')

/* ---- the app-only panel face ---- */

/** The one self-contained page resource; listable and readable without any thread. */
export const PANEL_RESOURCE_URI = 'ui://codex-superworker/panel'

const PANEL_RESOURCE = {
  uri: PANEL_RESOURCE_URI,
  name: 'SuperWorker Panel',
  description: 'The SuperWorker panel for workspace records, settings and dispatch.',
  mimeType: 'text/html;profile=mcp-app',
}

const PANEL_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const EMPTY_OBJECT_SCHEMA = { type: 'object', properties: {}, additionalProperties: false }

/** The entry, shaped like the verified desktop sample: the resource link plus both entrypoints,
 * every part app-visible only — no model ever sees or calls it. */
const PANEL_ENTRY_TOOL = {
  name: 'panel',
  title: 'SuperWorker Panel',
  description: 'Open the SuperWorker panel. Accepts {} and serves the panel resource.',
  inputSchema: EMPTY_OBJECT_SCHEMA,
  annotations: PANEL_ANNOTATIONS,
  _meta: {
    ui: { resourceUri: PANEL_RESOURCE_URI, visibility: ['app'] },
    'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
  },
}

const PANEL_PROJECTS_TOOL = {
  name: 'panel_projects',
  title: 'SuperWorker Panel Projects',
  description: 'The panel workspace selector: one workspace choice per desktop project root plus the source chat\'s preselection. Accepts {}.',
  inputSchema: EMPTY_OBJECT_SCHEMA,
  annotations: PANEL_ANNOTATIONS,
  _meta: { ui: { visibility: ['app'] } },
}

const PANEL_SNAPSHOT_TOOL = {
  name: 'panel_snapshot',
  title: 'SuperWorker Panel Snapshot',
  description: 'Read a workspace ledger frame, its local Codex session links and activity, and the desktop project list.',
  inputSchema: {
    type: 'object',
    properties: { workspaceId: { type: 'string', description: 'A workspaceId exactly as a panel_projects item carried it.' } },
    required: ['workspaceId'],
    additionalProperties: false,
  },
  annotations: PANEL_ANNOTATIONS,
  _meta: { ui: { visibility: ['app'] } },
}

/** Panel tool arguments are payload data: one plain object, and only the keys each schema names. */
function panelArgumentsOf(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'panel tool arguments must be a JSON object' }
  return { ok: true, value: raw }
}

function refuseExtraKeys(value, allowed, toolName) {
  const extra = Object.keys(value).find((key) => !allowed.includes(key))
  if (extra !== undefined) return toolError(`unknown panel argument "${extra}" (${toolName} accepts only: ${allowed.join(', ') || 'nothing'})`)
  return null
}

/**
 * One verified shared-desktop session per panel request. The field path reads the installer's
 * binding file (written into the plugin copy at install time, never into the repository); a
 * refused or missing binding throws its reason, which the caller surfaces as the isError text.
 * Tests inject the same `desktop.connect` seam the desktop executor uses. `project/list` and
 * `thread/read` are on the client's default allowlist, so no extra grant is asked for.
 */
function createPanelSessionOpener({ desktop } = {}) {
  return async function openPanelSession() {
    if (typeof desktop?.connect === 'function') {
      return { session: await desktop.connect({ grants: [] }) }
    }
    const bound = readDesktopBinding()
    if (!bound.ok) throw new Error(bound.reason)
    const client = await openVerifiedDesktopClient({
      installation: bound.binding,
      clientName: 'codex-superworker-panel',
    })
    if (!client.ok) throw new Error(client.reason)
    return client
  }
}

function createPanelExtensions({ desktop, vendorRoot, homeDir, ioFor, prefs }) {
  const openPanelSession = createPanelSessionOpener({ desktop })
  let panelReader = null
  let panelDocument = null
  return {
    tools: [PANEL_ENTRY_TOOL, PANEL_PROJECTS_TOOL, PANEL_SNAPSHOT_TOOL, ...panelTools],
    async callTool({ name, arguments: rawArguments, meta }) {
      const parsed = panelArgumentsOf(rawArguments)
      if (!parsed.ok) return toolError(parsed.error)
      const value = parsed.value
      if (name === PANEL_ENTRY_TOOL.name) {
        const extra = Object.keys(value)[0]
        if (extra !== undefined) return toolError(`unknown panel argument "${extra}" (the panel entry accepts {} only)`)
        return {
          content: [{
            type: 'text',
            text: 'SuperWorker panel ready. Choose a project to read or update its records.',
          }],
        }
      }
      if (name === PANEL_PROJECTS_TOOL.name) {
        const refused = refuseExtraKeys(value, [], PANEL_PROJECTS_TOOL.name)
        if (refused !== null) return refused
        const answer = await withPanelSession({ open: openPanelSession }, (session) => panelProjects({ session, meta }))
        if (!answer.ok) return toolError(answer.reason)
        return { content: [], structuredContent: { items: answer.items, selectedRoot: answer.selectedRoot, prefs: prefs.read() } }
      }
      if (name === PANEL_SNAPSHOT_TOOL.name) {
        const refused = refuseExtraKeys(value, ['workspaceId'], PANEL_SNAPSHOT_TOOL.name)
        if (refused !== null) return refused
        const workspaceId = value.workspaceId
        if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
          return toolError('workspaceId must be an absolute workspace path the selector listed')
        }
        panelReader ??= createPanelReader({ vendorRoot })
        // The picker and validation share one project/list. Only the selected
        // ledger supplies candidate sessions.
        return withPanelSession({ open: openPanelSession }, async (session) => {
          const projects = await panelProjects({ session })
          if (!projects.ok) return toolError(projects.reason)
          const { items } = projects
          const answer = await panelSnapshot({ workspaceId, items, reader: panelReader })
          if (!answer.ok) return { ...toolError(answer.reason), structuredContent: { items } }
          const [activity, knownSessionIds] = await Promise.all([
            readPanelActivity(session, answer.frame),
            readPanelSessionIds(session, answer.frame),
          ])
          return { content: [], structuredContent: { workspaceId: answer.workspaceId, frame: answer.frame, items, activity, knownSessionIds } }
        })
      }
      if (name === 'panel_prefs') {
        const refused = refuseExtraKeys(value, ['patch'], name)
        if (refused) return refused
        return { content: [], structuredContent: { prefs: prefs.write(value.patch) } }
      }
      const refused = refuseExtraKeys(value, ['workspaceId', 'action', 'args'], name)
      if (refused) return refused
      const result = await panelOperation({ name, value, open: openPanelSession, vendorRoot, homeDir, desktop, ioFor })
      return { content: [], structuredContent: { value: result } }
    },
    resources: {
      list: async () => [PANEL_RESOURCE],
      read: async ({ uri }) => {
        if (uri !== PANEL_RESOURCE_URI) return null
        panelDocument ??= renderPanelDocument()
        return {
          contents: [{
            ...PANEL_RESOURCE,
            text: panelDocument,
            _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
          }],
        }
      },
    },
  }
}

export function hostGitRunner() {
  return {
    run(cwd, args) {
      return new Promise((resolveRun) => {
        let stdout = ''
        let stderr = ''
        let finished = false
        const finish = (result) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          resolveRun(result)
        }
        let child
        try {
          child = spawn('git', [...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        } catch (error) {
          resolveRun({ code: 127, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n` })
          return
        }
        const timer = setTimeout(() => {
          try { child.kill() } catch { /* already gone */ }
          finish({ code: 1, stdout, stderr: `${stderr}git timed out\n` })
        }, 5000)
        child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
        child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
        child.on('error', (error) => finish({ code: 127, stdout, stderr: `${stderr}${error.message}\n` }))
        child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }))
      })
    },
  }
}

function readPluginMetadata() {
  let version = '0.0.0'
  let language = 'zh'
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf8'))
    if (typeof manifest?.version === 'string' && manifest.version.length > 0) version = manifest.version
  } catch { /* keep packaged fallback */ }
  try {
    const syncManifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'sync-manifest.json'), 'utf8'))
    if (typeof syncManifest?.language === 'string' && syncManifest.language.length > 0) language = syncManifest.language
  } catch { /* keep packaged fallback */ }
  return { version, language }
}

function validateAbsoluteDirectory(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: 'cwd is required and must be an absolute path to the workspace root' }
  }
  if (!isAbsolute(raw)) return { ok: false, error: `cwd must be an absolute path: ${JSON.stringify(raw)}` }
  let info
  try {
    info = statSync(raw)
  } catch (error) {
    return { ok: false, error: `cwd does not exist or cannot be read: ${raw} (${error?.code ?? 'error'})` }
  }
  if (!info.isDirectory()) return { ok: false, error: `cwd is not a directory: ${raw}` }
  return { ok: true, path: resolve(raw) }
}

export function createMcpHandler({
  vendorRoot = DEFAULT_VENDOR_ROOT,
  homeDir,
  language,
  gitRunner = hostGitRunner(),
  hostsProbe,
  dshDeps,
  dshEnv,
  dshTimeouts,
  desktop,
} = {}) {
  const pluginsDir = join(vendorRoot, 'plugins')
  const metadata = readPluginMetadata()
  const serverInfo = { name: 'codex-superworker', version: metadata.version }
  const prefs = panelPrefs(homeDir)
  const openRouteSession = createPanelSessionOpener({ desktop })
  const extensions = createPanelExtensions({ desktop, vendorRoot, homeDir, ioFor, prefs })
  return createToolHandler({ serverInfo, vendorRoot, callTool, extensions })

  async function callTool({ engine, argv, cwd, helpOnly, noCwdNeeded, meta }) {
    let threadCwd
    let root
    if (cwd !== undefined && cwd.trim() !== '') {
      const dir = validateAbsoluteDirectory(cwd)
      if (!dir.ok) return toolError(dir.error)
      threadCwd = dir.path
      root = panelLedgerRoot(dir.path).root
    } else if (!noCwdNeeded) {
      return toolError('cwd is required and must be an absolute path to the workspace root')
    } else {
      root = homeDir ?? homedir()
      threadCwd = root
    }

    const io = ioFor(engine, root, threadCwd)
    const bindsRoute = argv[0] === 'hold' || (argv[0] === 'cycle' && ['create', 'start', 'add'].includes(argv[1]))
    const threadId = !helpOnly && bindsRoute ? threadIdOf(meta) : null
    if (threadId !== null) {
      io.callerSession = async () =>
        io.executor.reviewFork && await matchesRouteWorkspace(threadId, root) ? threadId : undefined
      io.callerSessionHost = 'codex'
    }
    const outcome = await engine.answer(argv, io)
    return engineResult(outcome, engine, argv)
  }

  async function matchesRouteWorkspace(threadId, root) {
    try {
      return await withPanelSession({ open: openRouteSession }, async session => {
        if (!session.shared) return false
        const { thread } = await session.call('thread/read', { threadId, includeTurns: false }, { timeoutMs: 3000 })
        return thread?.id === threadId && thread.ephemeral === false && typeof thread.cwd === 'string' &&
          isAbsolute(thread.cwd) && sameFilePath(panelLedgerRoot(thread.cwd).root, root)
      })
    } catch {
      // Planning and record writes still work when the source chat cannot be verified.
      return false
    }
  }

  function ioFor(engine, root, threadCwd) {
    const probe = hostsProbe ?? createHostsProbe({
      engine,
      vendorRoot,
      env: dshEnv ?? process.env,
      homeDir,
    })
    const executor = createHostExecutor({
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
    })

    return {
      root,
      disabledPlugins: prefs.disabled(),
      pluginsDir,
      packageRoot: vendorRoot,
      drivingHost: 'codex',
      language: language ?? metadata.language,
      executor,
      openerAvailable: true,
      hostsProbe: probe,
      preflightHost: probe.preflight,
      git: gitRunner,
      readInput: () => Promise.reject(new Error('an MCP tool call has no input stream')),
      ...(homeDir === undefined ? {} : { homeDir }),
    }
  }
}

function isMainModule() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  const self = resolve(fileURLToPath(import.meta.url))
  const target = resolve(entry)
  return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
}

if (isMainModule()) {
  runStdio(createMcpHandler({ vendorRoot: process.env.SW_MCP_VENDOR_ROOT || DEFAULT_VENDOR_ROOT }))
}
