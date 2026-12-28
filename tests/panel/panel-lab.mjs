/**
 * The real CLI panel lab (P10-B heavy tier, tests/panel/panel-lab.mjs): one runner that packs the
 * plugin artifact (`scripts/pack.mjs`), registers it in an isolated throw-away CODEX_HOME through
 * the real Codex CLI (`plugin marketplace add` + `plugin add`), starts the real shared App Server
 * (`tests/desktop/helpers/lab.mjs`), and answers the panel face over the service's own
 * `mcpServer/*` methods — the same path the desktop takes, with the real packed MCP and HTML.
 *
 * Isolation is the desktop lab's own: CODEX_HOME/HOME/APPDATA/LOCALAPPDATA point into the lab
 * directory, the network is pinned dead except localhost, nothing outside the lab directory is
 * written, and every Codex process runs windowless. The lab runs in `simulateLaunch` mode, so
 * the launcher's own pointer and launch record describe this lab's server — that is the state
 * the installer-written desktop binding names, and the panel's verified open path consumes it
 * unchanged. The EXP3 workspace is used read-only: the runner copies its `.superworker` ledger
 * into a lab workspace (临时副本) and digests the source before and after, so the read-only
 * reference can never be mutated. Panel tool and resource calls use ephemeral threads, with a
 * `:read-only` global thread. The dispatch test uses the lab's loopback mock model.
 *
 * As a module it hands the rig to `tests/panel/real-cli-lab.test.mjs`. As a main it runs the
 * `--bridge` server the Python renderer (`tests/panel/render-panel.py`) drives over stdin/stdout
 * JSON lines:
 *   → one setup line: { pluginId, server, bytes, sha256, document, scopes, titles, workspaces,
 *     emptyProjects, expectedNodeIds, ledgerDigest, timings, exp3Source, packed }
 *   ← {"action":"html","scope":...}            → {"document":...}
 *   ← {"action":"call","tool":...,"arguments":...,"scope":...} → {"result":{...raw mcp answer}}
 *   ← {"action":"digest"}                      → {"ledger":...,"source":...}
 *   ← {"action":"quit"}                        → clean exit (lab closed, report line on stderr)
 *
 * The lab needs the real Codex CLI (`SW_CODEX_EXE` or the desktop install's bin, the desktop
 * lab's own discovery). Without it the runner refuses by name — the heavy tier never fakes the
 * service with an in-process double.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { startDesktopLab, closeLabQuietly } from '../desktop/helpers/lab.mjs'
import { isInside } from '../../mcp/desktop/session.mjs'
import { REPO_ROOT } from '../helpers/upstream.mjs'

export const PLUGIN_ID = 'codex-superworker@superworker-local'
export const SERVER_NAME = 'superworker'
export const PANEL_URI = 'ui://codex-superworker/panel'
export const PANEL_MIME = 'text/html;profile=mcp-app'

/** The read-only EXP3 reference workspace: an explicit path, or the sibling checkout convention
 * (`tests/helpers/upstream.mjs` uses the same neighbor lookup for the upstream checkouts — from a
 * linked worktree the sibling sits four levels up, from a plain checkout one level up). */
export function defaultExp3Source() {
  if (process.env.SW_PANEL_EXP3_DIR) return resolve(process.env.SW_PANEL_EXP3_DIR)
  const candidates = [
    resolve(REPO_ROOT, '..', 'sw-cross-exp3-clean'),
    resolve(REPO_ROOT, '..', '..', '..', '..', 'sw-cross-exp3-clean'),
  ]
  const hit = candidates.find((candidate) => existsSync(join(candidate, '.superworker')))
  if (hit === undefined) {
    throw new Error(
      `cannot locate the read-only EXP3 workspace (looked in: ${candidates.join(', ')}). ` +
      'Set SW_PANEL_EXP3_DIR to the workspace that carries the exp3 ledger.',
    )
  }
  return hit
}

/** Every `.superworker` byte of one workspace root as one stable digest line. */
export function ledgerDigest(workspaceRoot) {
  const recordDir = join(workspaceRoot, '.superworker')
  const parts = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else parts.push(`${full}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`)
    }
  }
  if (existsSync(recordDir)) walk(recordDir)
  return parts.join('|')
}

/**
 * Pack the plugin artifact into a fresh temp directory. The pack runs from this checkout with its
 * own sync-manifest verification, so the lab always rides the real artifact — never a dev tree.
 */
function packArtifact() {
  const base = mkdtempSync(join(tmpdir(), 'sw-panel-lab-pack-'))
  const packed = join(base, 'packed')
  const started = Date.now()
  const answer = execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'pack.mjs'), '--out', packed, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const summary = JSON.parse(answer)
  assert.equal(summary.ok, true, 'the pack must answer ok')
  return { packed, packDir: base, ms: Date.now() - started }
}

/** The real Codex CLI behind `codex plugin …`, windowless, JSON answers. */
function cliOf({ exe, env, cwd }) {
  return (...args) => {
    const out = execFileSync(exe, ['plugin', ...args, '--json'], {
      cwd, env, windowsHide: true, encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return out.trim() === '' ? {} : JSON.parse(out)
  }
}

/**
 * Start the whole lab. `exp3Source` must be an existing workspace with a `.superworker` ledger;
 * its ledger is copied into the lab's first workspace (the temp replay copy) and the source is
 * digest-checked around the copy. The lab runs in `simulateLaunch` mode, so it also lays the
 * launcher's own launch pointer and record (`state` open, real service pid) beside the real
 * shared server; the runner then writes the installer's one install-time artifact —
 * `mcp/desktop-binding.json` naming this lab's state root, CODEX_HOME and executable — into the
 * freshly installed plugin copy inside the isolated CODEX_HOME, which is exactly the file
 * `install/install.mjs` writes into its own installation. Without it the panel tools' verified
 * field-open path refuses by design; with it, every panel call opens its verified session
 * through the record the launcher itself laid down. Answers a rig:
 *   { lab, session, packed, packDir, exp3Source, sourceLedgerBefore, sourceLedgerDigest,
 *     ledgerBefore, expectedNodeIds, emptyProjects, threads: {global, a, b}, plugin, bindingPath,
 *     titles, timings, callTool, readResource, listStatus, ledgerDigest, close }
 */
export async function startPanelLab({ exp3Source = defaultExp3Source() } = {}) {
  const source = resolve(exp3Source)
  assert.equal(existsSync(join(source, '.superworker')), true, `the EXP3 reference workspace must carry a ledger: ${source}`)

  const timings = {}
  const sourceLedgerBefore = ledgerDigest(source)
  const pack = packArtifact()
  timings.packMs = pack.ms

  let registered = null
  const lab = await startDesktopLab({
    simulateLaunch: true,
    beforeStart: async ({ root, exe, env, workspace, codexHome }) => {
      for (const dir of [env.APPDATA, env.LOCALAPPDATA]) mkdirSync(dir, { recursive: true })
      const started = Date.now()
      const cli = cliOf({ exe, env, cwd: workspace })
      cli('marketplace', 'add', pack.packed)
      const added = cli('add', PLUGIN_ID)
      const manifest = JSON.parse(readFileSync(join(pack.packed, 'plugin.json'), 'utf8'))
      assert.equal(added.version, manifest.version, 'the installed plugin reports the packed version')
      assert.equal(typeof added.installedPath, 'string', 'the install names its path')
      assert.equal(isInside(codexHome, added.installedPath), true, 'the install stays inside the isolated CODEX_HOME')
      registered = { ...added, ms: Date.now() - started, root, exe }
    },
  })
  timings.registerMs = registered.ms // the CLI registration inside beforeStart, server cold start included

  // The install-time binding artifact, written into the installed copy the way the installer
  // does for its own installation — here it names the lab's own launch state, never the machine's.
  const bindingPath = join(registered.installedPath, 'mcp', 'desktop-binding.json')
  writeFileSync(bindingPath, JSON.stringify({
    stateRoot: lab.root,
    codexHome: lab.codexHome,
    exe: lab.exe,
  }), 'utf8')

  const sessionStarted = Date.now()
  const session = await lab.connect('sw-panel-lab', {
    grants: ['mcpServerStatus/list', 'mcpServer/resource/read', 'mcpServer/tool/call', 'project/create'],
  })
  timings.connectMs = Date.now() - sessionStarted
  const rpc = (method, params) => session.call(method, params, { timeoutMs: 60000 })

  // The ledger replay copy goes into the lab's first workspace; the second stays bare.
  cpSync(join(source, '.superworker'), join(lab.workspace, '.superworker'), { recursive: true })
  assert.equal(ledgerDigest(source), sourceLedgerBefore, 'the read-only EXP3 reference is byte-identical after the copy')

  const ideas = JSON.parse(readFileSync(join(lab.workspace, '.superworker', 'ideas.json'), 'utf8'))
  const expectedNodeIds = Object.keys(ideas?.nodes ?? {})
  assert.equal(expectedNodeIds.length, 9, `the EXP3 copy carries the nine-node graph (got ${expectedNodeIds.length})`)

  // The global seat: an ephemeral read-only host thread, exactly the desktop global mode.
  const threadsStarted = Date.now()
  const { thread: globalThread } = await rpc('thread/start', {
    ephemeral: true, permissions: ':read-only', threadSource: 'mcp_extension_host',
  })
  assert.equal(globalThread.ephemeral, true)
  assert.equal(globalThread.threadSource, 'mcp_extension_host')

  const callTool = async (threadId, tool, args = {}) => {
    const answer = await rpc('mcpServer/tool/call', { threadId, server: SERVER_NAME, tool, arguments: args })
    assert.equal(typeof answer, 'object', `mcpServer/tool/call answers an object for ${tool}`)
    return answer
  }

  // 无项目: before any project exists the selector must answer a clean empty listing.
  const emptyAnswer = await callTool(globalThread.id, 'panel_projects', {})
  assert.notEqual(emptyAnswer.isError, true, `the empty listing is not an error: ${JSON.stringify(emptyAnswer.content)}`)
  const emptyProjects = emptyAnswer.structuredContent
  assert.deepEqual(emptyProjects, { items: [], selectedRoot: null, prefs: { disabledPlugins: [] } })

  // Two projects: the EXP3 copy root and a bare root, then one ephemeral chat thread per project.
  const projectIdA = await lab.createProject(session, 'Panel Exp3', lab.workspace)
  const projectIdB = await lab.createProject(session, 'Panel Bare', lab.workspaceB)
  const { thread: threadA } = await rpc('thread/start', { ephemeral: true, cwd: lab.workspace, projectId: projectIdA })
  const { thread: threadB } = await rpc('thread/start', { ephemeral: true, cwd: lab.workspaceB, projectId: projectIdB })
  assert.equal(threadA.cwd, lab.workspace)
  assert.equal(threadB.cwd, lab.workspaceB)
  timings.threadsMs = Date.now() - threadsStarted

  const ledgerBefore = ledgerDigest(lab.workspace)

  let closed = false
  return {
    lab,
    session,
    packed: pack.packed,
    packDir: pack.packDir,
    exp3Source: source,
    sourceLedgerBefore,
    sourceLedgerDigest: () => ledgerDigest(source),
    ledgerBefore,
    expectedNodeIds,
    emptyProjects,
    plugin: registered,
    bindingPath,
    threads: { global: globalThread.id, a: threadA.id, b: threadB.id },
    titles: { a: 'Panel Exp3', b: 'Panel Bare' },
    workspaces: { a: lab.workspace, b: lab.workspaceB },
    timings,
    callTool,
    readResource: async (scope = {}) => {
      const answer = await rpc('mcpServer/resource/read', { ...scope, server: SERVER_NAME, uri: PANEL_URI })
      const doc = (answer?.contents ?? []).find((item) => item.uri === PANEL_URI)
      assert.ok(doc, 'the panel resource read answers the panel uri')
      return doc
    },
    listStatus: async (scope = {}) => rpc('mcpServerStatus/list', { ...scope, detail: 'toolsAndAuthOnly' }),
    ledgerDigest: () => ledgerDigest(lab.workspace),
    async close() {
      if (closed) return
      closed = true
      try { session.close() } catch { /* already gone */ }
      await closeLabQuietly(lab)
      for (const dir of [pack.packDir]) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}

/** Prepare the bare project for a single click. Only the loopback provider can receive it. */
export async function preparePanelRun(rig) {
  const workspaceId = rig.workspaces.b
  const call = async (tool, args) => {
    const answer = await rig.callTool(rig.threads.b, tool, args)
    assert.notEqual(answer.isError, true, JSON.stringify(answer.content))
    return answer.structuredContent
  }
  const seed = (word, ...args) => call('superworker', { word, args, cwd: workspaceId })
  await seed('init', '--no-own-repo', '--preset', 'code')
  const title = 'P11 mock desktop dispatch'
  await seed('dag', 'add', title)
  const nodes = Object.keys((await call('panel_snapshot', { workspaceId })).frame.reading.nodes)
  assert.equal(nodes.length, 1)
  const [node] = nodes
  await seed('cycle', 'create', 'p11', '--title', 'Isolated dispatch')
  await seed('cycle', 'add', 'p11', node)
  const model = JSON.stringify({ codex: { model: 'gpt-6-luna', effort: 'high' } })
  for (const [key, setting] of [['host', 'codex'], ['model', model]]) {
    const { value } = await call('panel_action', { workspaceId, action: 'setNodeConfig', args: [node, key, setting] })
    assert.equal(value.ok, true, value.detail)
  }
  rig.lab.mock.setScript({ mode: 'hold' })
  return { node, title }
}

/* ---- the bridge main: one line in, one line out, the setup line first ---- */

function isMainModule() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  const self = resolve(fileURLToPath(import.meta.url))
  const target = resolve(entry)
  return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
}

if (isMainModule()) {
  const argv = process.argv.slice(2)
  const bridge = argv.includes('--bridge')
  const exp3Arg = argv.find((arg) => !arg.startsWith('--'))
  if (!bridge) {
    console.error('usage: node tests/panel/panel-lab.mjs <EXP3 workspace> --bridge')
    process.exit(2)
  }
  const rig = await startPanelLab(exp3Arg === undefined ? {} : { exp3Source: exp3Arg })
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const scopeThread = (scope) => {
    if (scope === 'global') return rig.threads.global
    if (scope === 'a') return rig.threads.a
    if (scope === 'b') return rig.threads.b
    throw new Error(`unknown lab scope ${JSON.stringify(scope)}`)
  }
  const document = (await rig.readResource()).text
  const digestOf = (text) => createHash('sha256').update(text).digest('hex')
  const setupDigest = rig.ledgerDigest()
  // One html build per process: every scope reads the same bytes (the service serves the packed page).
  console.log(JSON.stringify({
    pluginId: PLUGIN_ID,
    server: SERVER_NAME,
    bytes: Buffer.byteLength(document),
    sha256: digestOf(document),
    document,
    scopes: { global: rig.threads.global, a: rig.threads.a, b: rig.threads.b },
    titles: rig.titles,
    workspaces: rig.workspaces,
    emptyProjects: rig.emptyProjects,
    expectedNodeIds: rig.expectedNodeIds,
    ledgerDigest: setupDigest,
    sourceDigest: rig.sourceLedgerBefore,
    timings: rig.timings,
    exp3Source: rig.exp3Source,
    packed: rig.packed,
  }))
  lines.on('line', async (line) => {
    if (line.trim() === '') return
    let request
    try { request = JSON.parse(line) } catch { console.log(JSON.stringify({ error: 'bad line' })); return }
    try {
      if (request.action === 'quit') { lines.close(); console.log(JSON.stringify({ bye: true })); return }
      if (request.action === 'html') { console.log(JSON.stringify({ document })); return }
      if (request.action === 'digest') { console.log(JSON.stringify({ ledger: rig.ledgerDigest(), source: rig.sourceLedgerDigest() })); return }
      if (request.action === 'prepare-run') {
        console.log(JSON.stringify(await preparePanelRun(rig)))
        return
      }
      if (request.action === 'reply') {
        await rig.lab.mock.whenRequests(1)
        rig.lab.mock.releaseAll(request.text)
        console.log(JSON.stringify({ requests: rig.lab.mock.requests.length }))
        return
      }
      if (request.action === 'add-project') {
        const root = mkdtempSync(join(rig.lab.root, 'added-'))
        const title = 'Panel Added'
        await rig.lab.createProject(rig.session, title, root)
        console.log(JSON.stringify({ title, root }))
        return
      }
      if (request.action === 'call') {
        const result = await rig.callTool(scopeThread(request.scope), String(request.tool), request.arguments ?? {})
        console.log(JSON.stringify({ result }))
        return
      }
      console.log(JSON.stringify({ error: `unknown action ${String(request.action)}` }))
    } catch (error) {
      console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
  })
  // The primary wait is the stdin close event; the unref'd timer is only a dead-man switch so a
  // crashed renderer can never hold the lab open forever.
  const waitQuit = new Promise((resolveQuit) => { lines.on('close', () => resolveQuit()) })
  const deadMan = setTimeout(() => { console.error(JSON.stringify({ error: 'bridge stdin never closed' })); process.exitCode = 1 }, 600000)
  deadMan.unref?.()
  await waitQuit
  const report = { ledgerUnchanged: rig.ledgerDigest() === setupDigest, modelRequests: rig.lab.mock.requests.length }
  console.error(JSON.stringify(report))
  await rig.close()
  process.exit(0)
}
