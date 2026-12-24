#!/usr/bin/env node
/**
 * Isolated real-Codex acceptance entry (full tier, separate from `npm test`).
 *
 * Packs the plugin, installs it from an isolated path into a throw-away CODEX_HOME, starts the
 * real Codex app-server (no login needed for plugin/skill/MCP inventory and direct MCP tool calls)
 * and drives the one `superworker` tool solely through Codex. It also checks Codex's model-visible
 * prompt input renders a `codex-superworker:sw-route` catalogue entry from the isolated install
 * cache (parsed from the rendered skills section under a plain prompt with no skill token), and
 * that refused side-effect calls leave the sample workspace byte-identical.
 *
 *   node tests/codex-isolated-acceptance.mjs [--evidence <file>] [--keep]
 * Env: SW_CODEX_EXE (override executable), SW_ISOLATION_ROOT (parent for the temp isolation dir).
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parsePromptInputCatalogue } from './helpers/prompt-input.mjs'
import { createSampleWorkspace, snapshotTree } from './helpers/sample.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_VERSION = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8')).version
const MARKETPLACE = 'superworker-local'
const PLUGIN_ID = `codex-superworker@${MARKETPLACE}`
const EXPECTED_SKILLS = [
  'sw-conduct', 'sw-instruct', 'sw-issue-discuss', 'sw-issue-repair', 'sw-issue-scan',
  'sw-review', 'sw-route', 'sw-split', 'sw-test-audit',
].map((method) => `codex-superworker:${method}`).sort()

const argv = process.argv.slice(2)
let evidencePath = null
let keep = false
let isolationRootArg = null
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--evidence') evidencePath = resolve(argv[++i])
  else if (argv[i] === '--keep') keep = true
  else if (argv[i] === '--isolation-root') isolationRootArg = resolve(argv[++i])
  else if (argv[i] === '--help' || argv[i] === '-h') {
    console.log('usage: node tests/codex-isolated-acceptance.mjs [--evidence <file>] [--keep] [--isolation-root <dir>]')
    process.exit(0)
  } else throw new Error(`unknown argument: ${argv[i]}`)
}

function resolveCodex() {
  if (process.env.SW_CODEX_EXE) return process.env.SW_CODEX_EXE
  const onPath = spawnSync('codex', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  if (!onPath.error && onPath.status === 0) return 'codex'
  const binRoot = join(process.env.LOCALAPPDATA ?? process.env.USERPROFILE ?? '', 'OpenAI', 'Codex', 'bin')
  if (existsSync(binRoot)) {
    const candidates = []
    for (const entry of readdirSync(binRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const exe = join(binRoot, entry.name, 'codex.exe')
      if (existsSync(exe)) candidates.push({ exe, mtime: statSync(exe).mtimeMs })
    }
    candidates.sort((a, b) => b.mtime - a.mtime)
    if (candidates.length > 0) return candidates[0].exe
  }
  throw new Error('Codex executable not found; set SW_CODEX_EXE to the codex/codex.exe path')
}

function parseJsonOutput(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error(`expected JSON output, got: ${text.slice(0, 400)}`)
  return JSON.parse(text.slice(start, end + 1))
}

function runCli(exe, args, { cwd, env, timeoutMs = 60000 }) {
  const result = spawnSync(exe, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
  if (result.error !== undefined) throw result.error
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function isUnder(child, parent) {
  const c = resolve(child).toLowerCase()
  const p = resolve(parent).toLowerCase()
  return c === p || c.startsWith(`${p}${sep}`) || c.startsWith(`${p}/`)
}

function assertNotInSourceRepos(iso) {
  const forbidden = [
    REPO_ROOT,
    resolve(REPO_ROOT, '..', 'dsh-superworker'),
    resolve(REPO_ROOT, '..', '..', '..', '..', 'dsh-superworker'),
    resolve(REPO_ROOT, '..', '..', '..', '..', 'antigravity-superworker'),
    resolve(REPO_ROOT, '..', 'antigravity-superworker'),
    process.env.SW_UPSTREAM_DIR,
    join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.codex'),
  ].filter((item) => typeof item === 'string' && item.length > 0)
  for (const parent of forbidden) {
    if (isUnder(iso, parent)) throw new Error(`isolation directory ${iso} must not be inside source/config path ${parent}`)
  }
}

class AppServer {
  constructor(exe, { cwd, env }) {
    this.child = spawn(exe, ['app-server'], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.stderr = ''
    this.events = []
    this.pending = new Map()
    this.nextId = 0
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk.toString() })
    this.lines = createInterface({ input: this.child.stdout })
    this.lines.on('line', (line) => {
      if (line.trim() === '') return
      let message
      try { message = JSON.parse(line) } catch { this.events.push({ nonJson: line.slice(0, 200) }); return }
      if (message.id !== undefined && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id)
        this.pending.delete(message.id)
        clearTimeout(entry.timer)
        if (message.error !== undefined) entry.reject(new Error(`app-server ${entry.method}: ${JSON.stringify(message.error)}`))
        else entry.resolve(message.result)
      } else {
        this.events.push({ method: message.method, id: message.id })
      }
    })
  }

  request(method, params, timeoutMs = 20000) {
    const id = ++this.nextId
    return new Promise((resolveReq, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`app-server timeout: ${method}`)) }, timeoutMs)
      this.pending.set(id, { resolve: resolveReq, reject, timer, method })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  async close() {
    try { this.child.stdin.end() } catch { /* already closed */ }
    await new Promise((resolveExit) => {
      if (this.child.exitCode !== null) return resolveExit()
      let killed = false
      const timer = setTimeout(() => {
        killed = true
        try { this.child.kill() } catch { /* gone */ }
      }, 2000)
      const hardStop = setTimeout(() => { clearTimeout(timer); resolveExit() }, 4000)
      this.child.once('exit', () => { clearTimeout(timer); clearTimeout(hardStop); resolveExit() })
    })
  }
}

function toolCallText(result) {
  return (result?.content ?? []).map((item) => item.text ?? '').join('')
}

const evidence = {
  startedAt: new Date().toISOString(),
  isolationRoot: null,
  codex: null,
  packed: null,
  cli: {},
  appServer: {},
  checks: {},
  calls: {},
  failure: null,
}

let isoRoot = null
let server = null
let exitCode = 0
try {
  const exe = resolveCodex()
  const baseParent = isolationRootArg ?? process.env.SW_ISOLATION_ROOT ?? tmpdir()
  mkdirSync(baseParent, { recursive: true })
  isoRoot = mkdtempSync(join(baseParent, 'sw-codex-accept-'))
  assertNotInSourceRepos(isoRoot)
  evidence.isolationRoot = isoRoot
  const packed = join(isoRoot, 'artifact', 'codex-superworker')
  const codexHome = join(isoRoot, 'codex-home')
  const userHome = join(isoRoot, 'home')
  const workspace = join(isoRoot, 'workspace')
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(userHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const env = { ...process.env, CODEX_HOME: codexHome, HOME: userHome, USERPROFILE: userHome }
  for (const key of ['SW_MCP_VENDOR_ROOT', 'SW_SIDECAR_DISCOVERY_FILE', 'SW_SIDECAR_DATA_DIR', 'PLUGIN_DATA', 'SW_SIDECAR_PORT', 'SW_SIDECAR_TOKEN']) delete env[key]

  // 1. Pack the published artifact into the isolated path and inspect the real codex version.
  const pack = runCli(process.execPath, [join(REPO_ROOT, 'scripts', 'pack.mjs'), '--out', packed, '--json'], { cwd: REPO_ROOT, env })
  if (pack.status !== 0) throw new Error(`pack failed: ${pack.stderr || pack.stdout}`)
  evidence.packed = JSON.parse(pack.stdout)
  const versionRun = runCli(exe, ['--version'], { cwd: workspace, env })
  if (versionRun.status !== 0) throw new Error(`codex --version failed: ${versionRun.stderr}`)
  evidence.codex = { exe, version: versionRun.stdout.trim() }

  // 2. Install through Codex's real local-marketplace/plugin commands into the isolated home.
  const addMarket = runCli(exe, ['plugin', 'marketplace', 'add', packed, '--json'], { cwd: workspace, env })
  if (addMarket.status !== 0) throw new Error(`codex plugin marketplace add failed: ${addMarket.stderr}`)
  const marketResult = parseJsonOutput(addMarket.stdout)
  evidence.cli.marketplaceAdd = { status: addMarket.status, marketplaceName: marketResult.marketplaceName, alreadyAdded: marketResult.alreadyAdded }
  const install = runCli(exe, ['plugin', 'add', PLUGIN_ID, '--json'], { cwd: workspace, env })
  if (install.status !== 0) throw new Error(`codex plugin add failed: ${install.stderr}`)
  const installResult = parseJsonOutput(install.stdout)
  evidence.cli.pluginAdd = { status: install.status, pluginId: installResult.pluginId, version: installResult.version, installedPath: installResult.installedPath }
  if (marketResult.marketplaceName !== MARKETPLACE) throw new Error(`unexpected marketplace name: ${marketResult.marketplaceName}`)
  if (installResult.pluginId !== PLUGIN_ID) throw new Error(`unexpected installed plugin id: ${installResult.pluginId}`)
  if (!isUnder(installResult.installedPath, codexHome)) throw new Error('installed plugin path is not inside the isolated CODEX_HOME')
  const list = runCli(exe, ['plugin', 'list', '--json'], { cwd: workspace, env })
  if (list.status !== 0) throw new Error(`codex plugin list failed: ${list.stderr}`)
  const listResult = parseJsonOutput(list.stdout)
  const listed = (listResult.installed ?? []).find((entry) => entry.pluginId === PLUGIN_ID)
  evidence.cli.pluginList = { installed: listed?.installed, enabled: listed?.enabled, version: listed?.version }
  if (listed?.installed !== true || listed?.enabled !== true) throw new Error(`plugin not installed/enabled in plugin list: ${JSON.stringify(listed)}`)
  if (!existsSync(join(userHome, 'skills')) && !existsSync(codexHome)) throw new Error('isolated homes missing')
  const installedRoute = join(installResult.installedPath, 'skills', 'sw-route', 'SKILL.md')
  const installedMcp = join(installResult.installedPath, 'mcp', 'superworker-mcp.mjs')
  const installedVendor = join(installResult.installedPath, 'vendor', 'superworker-core', 'dist', 'index.mjs')
  for (const file of [installedRoute, installedMcp, installedVendor]) {
    if (!existsSync(file)) throw new Error(`installed plugin cache file missing: ${file}`)
  }

  // 3. Build the read-only sample with the *packed* vendor engine, outside every source repo.
  const ws = await createSampleWorkspace({
    root: workspace,
    coreDir: join(packed, 'vendor', 'superworker-core'),
    pluginsDir: join(packed, 'vendor', 'superworker-core', 'plugins'),
    homeDir: userHome,
    claimed: true,
  })
  const workspaceBefore = snapshotTree(workspace)

  // 4. Drive the real Codex app-server: plugin inventory, skills, thread, MCP status and tool calls.
  server = new AppServer(exe, { cwd: workspace, env })
  const init = await server.request('initialize', { clientInfo: { name: 'sw-isolated-acceptance', title: 'SuperWorker acceptance', version: '1.0.0' } })
  server.notify('initialized', {})
  evidence.appServer.initialize = { userAgent: init.userAgent, codexHome: init.codexHome }
  if (resolve(init.codexHome) !== resolve(codexHome)) throw new Error(`app-server did not use the isolated CODEX_HOME: ${init.codexHome}`)

  const pluginList = await server.request('plugin/list', { cwds: [workspace] })
  const market = (pluginList.marketplaces ?? []).find((entry) => entry.name === MARKETPLACE)
  const plugin = market?.plugins?.find((entry) => entry.id === PLUGIN_ID)
  evidence.appServer.pluginList = {
    marketplace: market?.name,
    path: plugin?.source?.path,
    installed: plugin?.installed,
    enabled: plugin?.enabled,
    availability: plugin?.availability,
  }
  if (plugin === undefined || plugin.installed !== true || plugin.enabled !== true) throw new Error(`plugin/list did not show the installed plugin enabled: ${JSON.stringify(evidence.appServer.pluginList)}`)
  if (resolve(plugin.source.path) !== resolve(packed)) throw new Error(`plugin/list loaded the plugin from unexpected path: ${plugin.source.path}`)

  const skillsResult = await server.request('skills/list', { cwds: [workspace], forceReload: true })
  const entry = (skillsResult.data ?? []).find((item) => resolve(item.cwd) === resolve(workspace))
  if (entry === undefined) throw new Error('skills/list returned no entry for the isolated workspace')
  if ((entry.errors ?? []).length > 0) throw new Error(`skills/list reported errors: ${JSON.stringify(entry.errors)}`)
  const pluginSkills = (entry.skills ?? []).filter((skill) => skill.pluginId === PLUGIN_ID)
  const pluginSkillNames = pluginSkills.map((skill) => skill.name).sort()
  evidence.appServer.skills = {
    totalListed: (entry.skills ?? []).length,
    pluginSkillCount: pluginSkills.length,
    pluginSkillNames,
    allEnabled: pluginSkills.every((skill) => skill.enabled === true),
    allUnderInstalledCache: pluginSkills.every((skill) => isUnder(skill.path, installResult.installedPath)),
  }
  if (JSON.stringify(pluginSkillNames) !== JSON.stringify(EXPECTED_SKILLS)) {
    throw new Error(`Codex recognized unexpected plugin skills: ${JSON.stringify(pluginSkillNames)}`)
  }
  if (!pluginSkills.every((skill) => skill.enabled === true && isUnder(skill.path, installResult.installedPath))) {
    throw new Error('Codex plugin skills are not all enabled from the isolated installed cache')
  }

  // Model-visible prompt input must render the namespaced skills from the installed cache. Run a
  // plain prompt with no skill name in it, then parse only the rendered <skills_instructions>
  // section: a token in the user's own words can never satisfy a missing catalogue entry.
  const plainPrompt = 'hello only'
  const plainRun = runCli(exe, ['debug', 'prompt-input', plainPrompt], { cwd: workspace, env })
  if (plainRun.status !== 0) throw new Error(`codex debug prompt-input failed: ${plainRun.stderr}`)
  const plainCatalogue = parsePromptInputCatalogue(plainRun.stdout)
  const plainUserTexts = plainCatalogue.userTexts
  if (!plainUserTexts.includes(plainPrompt)) throw new Error('plain prompt was not preserved as the user input text')
  if (plainUserTexts.some((text) => /codex-superworker:sw-[a-z-]+/.test(text))) {
    throw new Error('plain prompt user text unexpectedly contains a namespaced skill token')
  }
  const renderedPluginEntries = [...plainCatalogue.skills.values()]
    .filter((entry) => entry.name.startsWith('codex-superworker:'))
    .sort((a, b) => a.name.localeCompare(b.name))
  const renderedPluginNames = renderedPluginEntries.map((entry) => entry.name)
  if (JSON.stringify(renderedPluginNames) !== JSON.stringify(EXPECTED_SKILLS)) {
    throw new Error(`rendered skills section listed unexpected plugin skills: ${JSON.stringify(renderedPluginNames)}`)
  }
  for (const entry of renderedPluginEntries) {
    const method = entry.name.slice('codex-superworker:'.length)
    if (resolve(entry.path) !== resolve(join(installResult.installedPath, 'skills', method, 'SKILL.md'))) {
      throw new Error(`rendered skill ${entry.name} does not resolve to the isolated install cache: ${entry.ref} -> ${entry.path}`)
    }
    if (!isUnder(entry.path, installResult.installedPath) || !existsSync(entry.path)) {
      throw new Error(`rendered skill ${entry.name} is not a file under the isolated install cache: ${entry.path}`)
    }
  }
  const renderedSwRoute = plainCatalogue.skills.get('codex-superworker:sw-route')
  if (renderedSwRoute === undefined) throw new Error('rendered skills section does not list codex-superworker:sw-route')

  // Separately, a user may type the explicit-reference token from the README. Assert that literal
  // user text is preserved, and re-parse the rendered list on its own so the two claims cannot
  // mask each other.
  const explicitPrompt = '$codex-superworker:sw-route 查看当前依赖图（只读）'
  const explicitRun = runCli(exe, ['debug', 'prompt-input', explicitPrompt], { cwd: workspace, env })
  if (explicitRun.status !== 0) throw new Error(`codex debug prompt-input (explicit token) failed: ${explicitRun.stderr}`)
  const explicitCatalogue = parsePromptInputCatalogue(explicitRun.stdout)
  if (!explicitCatalogue.userTexts.includes(explicitPrompt)) {
    throw new Error('explicit-reference prompt was not preserved verbatim in the user message')
  }
  const explicitRenderedNames = [...explicitCatalogue.skills.keys()]
    .filter((name) => name.startsWith('codex-superworker:'))
    .sort((a, b) => a.localeCompare(b))
  if (JSON.stringify(explicitRenderedNames) !== JSON.stringify(EXPECTED_SKILLS)) {
    throw new Error(`rendered skills section with explicit user token listed unexpected plugin skills: ${JSON.stringify(explicitRenderedNames)}`)
  }
  evidence.appServer.promptInput = {
    plainPrompt,
    plainUserTextsCarrySkillToken: false,
    renderedSkillCount: plainCatalogue.skills.size,
    renderedPluginSkillNames: renderedPluginNames,
    swRouteRenderedItem: {
      name: renderedSwRoute.name,
      ref: renderedSwRoute.ref,
      rootPath: renderedSwRoute.rootPath,
      resolvedPath: renderedSwRoute.path,
      underInstalledCache: true,
    },
    explicitUserTextPreserved: true,
    explicitRenderedPluginSkillNames: explicitRenderedNames,
  }

  const threadStart = await server.request('thread/start', { cwd: workspace, ephemeral: true })
  const threadId = threadStart.thread?.id
  if (typeof threadId !== 'string' || threadId.length === 0) throw new Error('thread/start returned no thread id')
  evidence.appServer.thread = { threadId, cwd: threadStart.cwd, disabledPluginIds: threadStart.disabledPluginIds }

  const mcpStatus = await server.request('mcpServerStatus/list', { threadId })
  const serverEntry = (mcpStatus.data ?? []).find((item) => item.name === 'superworker')
  if (serverEntry === undefined) throw new Error(`Codex did not connect the plugin's superworker MCP server: ${JSON.stringify((mcpStatus.data ?? []).map((item) => item.name))}`)
  evidence.appServer.mcp = {
    name: serverEntry.name,
    pluginId: serverEntry.pluginId,
    environmentId: serverEntry.environmentId,
    runtimeStatus: serverEntry.runtimeStatus,
    serverInfo: serverEntry.serverInfo,
    toolNames: Object.keys(serverEntry.tools ?? {}),
    toolsError: serverEntry.toolsError,
  }
  if (serverEntry.pluginId !== PLUGIN_ID) throw new Error(`MCP server belongs to unexpected plugin: ${serverEntry.pluginId}`)
  if (serverEntry.runtimeStatus !== 'connected') throw new Error(`MCP server status is ${serverEntry.runtimeStatus}`)
  if (serverEntry.pluginId !== PLUGIN_ID) throw new Error('MCP server plugin id mismatch')
  if (JSON.stringify(Object.keys(serverEntry.tools ?? {})) !== JSON.stringify(['superworker'])) {
    throw new Error(`expected exactly one superworker tool through Codex, got: ${JSON.stringify(Object.keys(serverEntry.tools ?? {}))}`)
  }
  if (serverEntry.serverInfo?.name !== 'codex-superworker' || serverEntry.serverInfo?.version !== PLUGIN_VERSION) {
    throw new Error(`unexpected MCP serverInfo: ${JSON.stringify(serverEntry.serverInfo)}`)
  }

  async function codexCall(label, args) {
    const result = await server.request('mcpServer/tool/call', { threadId, server: 'superworker', tool: 'superworker', arguments: args })
    const text = toolCallText(result)
    evidence.calls[label] = { isError: result.isError === true, textLength: text.length, text }
    return { isError: result.isError === true, text }
  }

  const help = await codexCall('help', { help: true })
  if (help.isError || !help.text.includes('superworker -- the agent pipeline\'s own words') || !help.text.includes('verbs:')) throw new Error(`Codex help call failed: ${help.text.slice(0, 300)}`)
  const versionCall = await codexCall('version', { word: 'version' })
  if (versionCall.isError || !versionCall.text.includes(join(installResult.installedPath, 'vendor', 'superworker-core')) && !versionCall.text.replaceAll('\\', '/').toLowerCase().includes(join(installResult.installedPath, 'vendor', 'superworker-core').replaceAll('\\', '/').toLowerCase())) {
    throw new Error(`version call did not use the installed vendored engine: ${versionCall.text}`)
  }
  const workspaceQuery = await codexCall('workspaceQuery', { word: 'dag', args: ['list'], cwd: workspace })
  if (workspaceQuery.isError || !workspaceQuery.text.includes('Alpha sample node') || !workspaceQuery.text.includes('Beta sample node') || !workspaceQuery.text.includes('in flight')) {
    throw new Error(`workspace query via Codex failed: ${workspaceQuery.text.slice(0, 400)}`)
  }
  const plan = await codexCall('plan', { word: 'plan', cwd: workspace })
  if (plan.isError || !plan.text.includes('action: dispatch')) throw new Error(`plan via Codex failed: ${plan.text.slice(0, 300)}`)
  const missingCwd = await codexCall('missingCwd', { word: 'dag', args: ['list'] })
  if (!missingCwd.isError || !missingCwd.text.includes('cwd is required')) throw new Error(`missing cwd was not an explicit error: ${missingCwd.text}`)

  const refusals = [
    ['dispatch', { word: 'dispatch', args: ['demo'], cwd: workspace }],
    ['advance', { word: 'advance', args: ['--cycle', 'demo', '--json'], cwd: workspace }],
    ['hold', { word: 'hold', args: [ws.betaId, '--cycle', 'demo'], cwd: workspace }],
    ['settle', { word: 'settle', args: [ws.alphaId, '--json'], cwd: workspace }],
    ['init', { word: 'init', cwd: workspace }],
    ['configSet', { word: 'config', args: ['set', 'code', 'off'], cwd: workspace }],
    ['dagAdd', { word: 'dag', args: ['add', 'Should not exist'], cwd: workspace }],
    ['hosts', { word: 'hosts', cwd: workspace }],
  ]
  for (const [label, args] of refusals) {
    const refused = await codexCall(`refused:${label}`, args)
    if (!refused.isError || !refused.text.includes('Refused by the Codex SuperWorker read-only phase-1 entry')) {
      throw new Error(`Codex call ${label} was not refused: isError=${refused.isError} ${refused.text.slice(0, 300)}`)
    }
  }
  const workspaceAfter = snapshotTree(workspace)
  const unchanged = JSON.stringify(workspaceAfter) === JSON.stringify(workspaceBefore)
  evidence.checks.workspaceUnchanged = unchanged
  if (!unchanged) throw new Error('a Codex tool call changed the isolated sample workspace')
  evidence.checks.workspaceFileCount = Object.keys(workspaceAfter).length
  evidence.checks.codexEventsObserved = server.events.length
  evidence.ok = true
} catch (error) {
  evidence.ok = false
  evidence.failure = error instanceof Error ? error.stack ?? error.message : String(error)
  if (server !== null) evidence.appServerStderrTail = server.stderr.slice(-2000)
  exitCode = 1
} finally {
  if (server !== null) await server.close()
  if (evidencePath !== null) {
    mkdirSync(dirname(evidencePath), { recursive: true })
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
  }
  if (isoRoot !== null && !keep) {
    // Codex closes its SQLite handles and child helpers asynchronously on Windows; retry the
    // isolated temp cleanup briefly and record a warning instead of turning a passed run into a
    // cleanup failure.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        rmSync(isoRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        break
      } catch (error) {
        if (attempt === 11) evidence.cleanupWarning = error instanceof Error ? error.message : String(error)
        else await new Promise((resolveWait) => setTimeout(resolveWait, 200))
      }
    }
  }
}

const summary = {
  ok: evidence.ok === true,
  codex: evidence.codex,
  isolationRoot: evidence.isolationRoot,
  plugin: evidence.appServer?.pluginList,
  skills: evidence.appServer?.skills,
  promptInput: evidence.appServer?.promptInput,
  mcp: evidence.appServer?.mcp,
  calls: Object.fromEntries(Object.entries(evidence.calls).map(([key, value]) => [key, { isError: value.isError, excerpt: value.text.slice(0, 100), textLength: value.textLength }])),
  checks: evidence.checks,
  failure: evidence.failure,
}
console.log(JSON.stringify(summary, null, 2))
process.exit(exitCode)
