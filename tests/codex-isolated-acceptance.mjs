#!/usr/bin/env node
/**
 * Isolated real-Codex acceptance entry (full tier, separate from `npm test`).
 *
 * Packs the plugin, installs it from an isolated path into a throw-away CODEX_HOME, starts the
 * real Codex app-server (no login needed for plugin/skill/MCP inventory and direct MCP tool calls)
 * and drives the one `superworker` tool solely through Codex. It also checks Codex's model-visible
 * prompt input renders a `codex-superworker:sw-route` catalogue entry from the isolated install
 * cache (parsed from the rendered skills section under a plain prompt with no skill token), the
 * planning surface (graph plan, host discovery with the local Codex model catalog, selection
 * preflight and the dispatch rehearsal compared with the packed shared engine), and that refused
 * side-effect calls leave the sample workspace byte-identical.
 *
 * The catalog readings are judged by their source, separately: the isolated CODEX_HOME is pinned
 * to a default model different from the account's (written into that home's config.toml and
 * confirmed against the host's own model/list), the plugin's probe must report that isolated
 * reading with `catalogSource: custom-home` naming the isolated home, the through-Codex plugin
 * answer is compared against the same-environment default user home it actually read (and its
 * `catalogSource` must say so, never the isolated home), and the real user's config.toml is
 * fingerprinted before and after to prove the acceptance wrote nothing there.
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
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHostsProbe } from '../mcp/hosts-probe.mjs'
import { createDshDoorDouble, doorRecord, writeDoorFile } from './dsh/helpers/door-double.mjs'
import { runDesktopDeliveryAcceptance } from './desktop/delivery-acceptance.mjs'
import { loadEngine } from './helpers/sample.mjs'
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

  // The isolation must never touch the real user configuration: fingerprint the real Codex
  // config.toml (when one exists) now and re-check the fingerprint after every call below.
  const realHome = process.env.USERPROFILE ?? process.env.HOME
  const realConfigPath = typeof realHome === 'string' && realHome !== '' ? join(realHome, '.codex', 'config.toml') : null
  const realConfigHash = () => (realConfigPath !== null && existsSync(realConfigPath) ? createHash('sha256').update(readFileSync(realConfigPath)).digest('hex') : null)
  const realConfigBefore = realConfigHash()
  evidence.checks.realConfigPath = realConfigPath
  evidence.checks.realConfigExistedBefore = realConfigBefore !== null

  const env = { ...process.env, CODEX_HOME: codexHome, HOME: userHome, USERPROFILE: userHome }
  // The hosts parity reading compares the plugin inside Codex with a reference probe built from
  // this env. Codex sanitizes the environment it hands plugin MCP processes, so every door-location
  // override the engine and probe honor must be dropped here too: left in, they leak the real
  // machine's doors (a live DSH door under DSH_HOME, say) into the reference reading only, and the
  // byte comparison fails whenever such a door happens to be alive.
  for (const key of [
    'SW_MCP_VENDOR_ROOT', 'SW_SIDECAR_DISCOVERY_FILE', 'SW_SIDECAR_DATA_DIR', 'PLUGIN_DATA', 'SW_SIDECAR_PORT', 'SW_SIDECAR_TOKEN',
    'DSH_HOME', 'SW_DSH_DOOR_FILE', 'SW_DSH_DOORS_DIR', 'SW_DOORS_DIR', 'SUPERWORKER_HOME_DIR',
  ]) delete env[key]

  // 1. Pack the published artifact into the isolated path and inspect the real codex version.
  const pack = runCli(process.execPath, [join(REPO_ROOT, 'scripts', 'pack.mjs'), '--out', packed, '--json'], { cwd: REPO_ROOT, env })
  if (pack.status !== 0) throw new Error(`pack failed: ${pack.stderr || pack.stdout}`)
  evidence.packed = JSON.parse(pack.stdout)
  const versionRun = runCli(exe, ['--version'], { cwd: workspace, env })
  if (versionRun.status !== 0) throw new Error(`codex --version failed: ${versionRun.stderr}`)
  evidence.codex = { exe, version: versionRun.stdout.trim() }

  // Give the isolated CODEX_HOME a configuration of its own: pin a visible non-catalog-default
  // model in that home's config.toml (`model = "..."`), a default model different from the
  // account's. On codex-cli 0.180.0-alpha.5.1 the `model/list` `isDefault` marker is a property of
  // the served catalog and does not follow the config key (probed: top-level `model`, a
  // `[profiles.default]` block and `default_model` all still answer the catalog default), so the
  // honest assertions below are: the isolated home is configured with a different default, the
  // plugin's probe reading of that home names it as a custom source, and the reading matches the
  // isolated host's own answer (slug set and default) rather than the account's. If a future
  // codex build lets the config drive the marker, this parity is the different-default assertion.
  const pinDefaultModel = async () => {
    const reader = new AppServer(exe, { cwd: workspace, env })
    try {
      await reader.request('initialize', { clientInfo: { name: 'sw-isolated-acceptance', title: 'SuperWorker acceptance', version: '1.0.0' } })
      reader.notify('initialized', {})
      return await reader.request('model/list', { includeHidden: true })
    } finally {
      await reader.close()
    }
  }
  const pinned = await (async () => {
    const data = (await pinDefaultModel()).data ?? []
    const current = data.find((entry) => entry.isDefault === true)?.id ?? null
    const target = data.find((entry) => entry.isDefault !== true && entry.hidden !== true && typeof entry.id === 'string' && entry.id !== current)
    if (target === undefined) throw new Error(`the isolated catalog offers no second visible model to pin as a different default (${data.length} entries, default ${JSON.stringify(current)})`)
    writeFileSync(join(codexHome, 'config.toml'), `model = "${target.id}"\n`, 'utf8')
    const answeredData = (await pinDefaultModel()).data ?? []
    return {
      pinnedModel: target.id,
      accountCatalogDefault: current,
      hostAnsweredDefault: answeredData.find((entry) => entry.isDefault === true)?.id ?? null,
      hostAnsweredSlugs: answeredData.map((entry) => entry.id).sort(),
      markerFollowsConfig: (answeredData.find((entry) => entry.isDefault === true)?.id ?? null) === target.id,
    }
  })()
  evidence.checks.isolatedDefaultModel = { ...pinned, config: join(codexHome, 'config.toml') }
  if (pinned.pinnedModel === pinned.accountCatalogDefault) {
    throw new Error('the pinned isolated default is not different from the account catalog default')
  }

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

  // The same-environment readers used for byte parity: the packed engine answering with the same
  // io the plugin's own process resolves, and a probe instance built from the same environment.
  const packedEngine = await loadEngine(join(packed, 'vendor', 'superworker-core'))
  const engineIo = {
    root: workspace,
    pluginsDir: join(packed, 'vendor', 'superworker-core', 'plugins'),
    packageRoot: join(packed, 'vendor', 'superworker-core'),
    drivingHost: 'codex',
    language: 'zh',
    homeDir: userHome,
    readInput: () => Promise.reject(new Error('no input stream in acceptance')),
  }
  const probeEnv = { ...env }
  delete probeEnv.SW_CODEX_EXE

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

  // Planning parity through Codex: the rehearsal answer must match the packed shared engine byte
  // for byte on the same claimed sample.
  const rehearsalArgs = { word: 'dispatch', args: ['demo', '--dry-run', '--json'], cwd: workspace }
  const rehearsal = await codexCall('rehearsal', rehearsalArgs)
  if (rehearsal.isError) throw new Error(`dispatch --dry-run via Codex failed: ${rehearsal.text.slice(0, 300)}`)
  if (!rehearsal.text.includes('"dry_run": true')) throw new Error(`rehearsal did not answer as a dry run: ${rehearsal.text.slice(0, 300)}`)
  const packedRehearsal = await packedEngine.answer(['dispatch', 'demo', '--dry-run', '--json'], engineIo)
  evidence.calls.rehearsalPackedEngine = { code: packedRehearsal.code, text: packedRehearsal.stdout }
  if (packedRehearsal.code !== 0 || rehearsal.text.trim() !== packedRehearsal.stdout.trim()) {
    throw new Error('the Codex rehearsal answer does not match the packed shared engine byte for byte')
  }

  // Host discovery through Codex: the driving host row plus the local Codex model catalog, both
  // compared with same-environment readings (the acceptance's own app-server and probe).
  const probe = createHostsProbe({ env: probeEnv })
  const hostsArgs = { word: 'hosts', cwd: workspace }
  const hostsAnswer = await codexCall('hosts', hostsArgs)
  if (hostsAnswer.isError) throw new Error(`hosts via Codex failed: ${hostsAnswer.text.slice(0, 300)}`)
  if (!hostsAnswer.text.includes('codex')) throw new Error(`hosts via Codex did not list the driving host: ${hostsAnswer.text.slice(0, 300)}`)
  const localHosts = await probe.discover(userHome)
  evidence.calls.hostsLocalProbe = { hosts: localHosts.map((entry) => entry.capability) }
  if (!localHosts.some((entry) => entry.capability.host === 'codex')) {
    throw new Error('the same-environment probe did not resolve the local codex executable')
  }
  const masked = (text) => text.replaceAll('\r\n', '\n').replace(/\(pid \d+, port 0\)/g, '(pid *, port 0)')
  const packedHosts = await packedEngine.answer(['hosts'], { ...engineIo, hostsProbe: probe, preflightHost: probe.preflight })
  evidence.calls.hostsPackedEngine = { code: packedHosts.code, text: masked(packedHosts.stdout) }
  if (packedHosts.code !== 0 || masked(hostsAnswer.text) !== masked(packedHosts.stdout)) {
    throw new Error('the Codex hosts answer does not match the same-environment probe reading (pid masked)')
  }

  const catalogArgs = { word: 'hosts', args: ['--models', 'codex', '--json'], cwd: workspace }
  const catalog = await codexCall('catalog', catalogArgs)
  if (catalog.isError) throw new Error(`hosts --models codex via Codex failed: ${catalog.text.slice(0, 300)}`)
  const jsonStart = catalog.text.indexOf('{')
  const codexCatalog = JSON.parse(catalog.text.slice(jsonStart, catalog.text.lastIndexOf('}') + 1)).models

  // The plugin's reading must equal a same-environment reading — slug set and default model. The
  // environment that matters is the plugin MCP child's own: Codex does not forward CODEX_HOME to
  // plugin MCP processes, so the catalog child the plugin spawns resolves Codex's default user
  // home, not this acceptance's isolated one. The reference below therefore reads that same
  // default home (no CODEX_HOME override), which keeps the comparison same-environment; the
  // isolated-home reading rides along in the evidence as the anonymous-catalog observation. The
  // catalog is a live backend list, so a mismatch is re-read a bounded number of times before it
  // is judged — a rollout can make two adjacent reads straddle old and new states.
  const answeredReading = {
    slugs: (codexCatalog.models ?? []).map((entry) => entry.id).sort(),
    default: codexCatalog.defaultModel?.id ?? null,
  }
  const sameReading = (left, right) => left.default === right.default && JSON.stringify(left.slugs) === JSON.stringify(right.slugs)
  const defaultHomeReading = async () => {
    const realEnv = { ...process.env }
    delete realEnv.CODEX_HOME
    const reader = new AppServer(exe, { cwd: workspace, env: realEnv })
    try {
      await reader.request('initialize', { clientInfo: { name: 'sw-isolated-acceptance', title: 'SuperWorker acceptance', version: '1.0.0' } })
      reader.notify('initialized', {})
      const models = await reader.request('model/list', { includeHidden: true })
      const data = models.data ?? []
      return {
        slugs: data.map((entry) => entry.id).sort(),
        default: data.find((entry) => entry.isDefault === true)?.id ?? null,
      }
    } finally {
      await reader.close()
    }
  }
  let reference = await defaultHomeReading()
  let referenceReads = 1
  while (!sameReading(answeredReading, reference) && referenceReads < 3) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 1500))
    reference = await defaultHomeReading()
    referenceReads += 1
  }
  evidence.calls.codexCatalog = {
    answeredCount: answeredReading.slugs.length,
    referenceCount: reference.slugs.length,
    slugsMatched: sameReading(answeredReading, reference),
    defaultModel: answeredReading.default,
    referenceDefault: reference.default,
    answeredSource: codexCatalog.catalogSource ?? null,
    answeredSelectable: Array.isArray(codexCatalog.selectableModels) ? codexCatalog.selectableModels.length : null,
    answeredHidden: Array.isArray(codexCatalog.hiddenModels) ? codexCatalog.hiddenModels : null,
    complete: codexCatalog.complete,
    referenceHome: 'codex-default-user-home',
    referenceReads,
  }
  if (codexCatalog.supported !== true || codexCatalog.complete !== true) throw new Error(`the local Codex catalog reading degraded: ${catalog.text.slice(0, 300)}`)
  // The through-Codex answer names the config home it actually read, and that home is the default
  // user home — never the isolated one, so an isolated acceptance cannot pass by reading the
  // account and an account reading cannot pass as an isolated one.
  const answeredSource = codexCatalog.catalogSource ?? null
  if (answeredSource === null || answeredSource.origin !== 'default-user-home' || typeof answeredSource.home !== 'string' || answeredSource.home === '') {
    throw new Error(`the plugin's catalog reading did not name the default user home as its source: ${JSON.stringify(answeredSource)}`)
  }
  if (isUnder(String(answeredSource.home), codexHome)) {
    throw new Error(`the plugin's catalog claims the isolated home as its source: ${JSON.stringify(answeredSource)}`)
  }
  if (!sameReading(answeredReading, reference)) {
    throw new Error(`the plugin catalog reading differs from the same-environment default-home model/list: ${JSON.stringify({ answered: answeredReading, reference })}`)
  }

  // The isolated configuration's own catalog, read through the plugin's probe with CODEX_HOME
  // aimed at the isolated home: the reading must name that custom source, carry the picker split
  // (selectable/hidden), and answer the different default model the home pins — the account's
  // default must not leak in here any more than the isolated home leaks into the account reading.
  const isolatedProbeEnv = { ...env, CODEX_HOME: codexHome }
  delete isolatedProbeEnv.SW_CODEX_EXE
  const isolatedProbe = createHostsProbe({ env: isolatedProbeEnv })
  const isolatedReading = await isolatedProbe.fetchModels({ probeSource: 'codex-local' })
  evidence.calls.isolatedCatalog = {
    supported: isolatedReading.supported === true,
    complete: isolatedReading.complete === true,
    count: Array.isArray(isolatedReading.models) ? isolatedReading.models.length : 0,
    default: isolatedReading.defaultModel?.id ?? null,
    catalogSource: isolatedReading.catalogSource ?? null,
    selectableCount: Array.isArray(isolatedReading.selectableModels) ? isolatedReading.selectableModels.length : null,
    hiddenModels: isolatedReading.hiddenModels ?? null,
  }
  if (isolatedReading.supported !== true || isolatedReading.complete !== true) {
    throw new Error(`the isolated home's catalog reading degraded: ${isolatedReading.detail ?? 'no detail'}`)
  }
  if (isolatedReading.catalogSource?.origin !== 'custom-home' || resolve(String(isolatedReading.catalogSource.home)) !== resolve(codexHome)) {
    throw new Error(`the isolated-config reading did not name the isolated home as its custom source: ${JSON.stringify(isolatedReading.catalogSource)}`)
  }
  // The isolated reading must answer the isolated home's own truth (slug set and default) — the
  // account's catalog may not stand in for it, and with a config-pinned default that differs from
  // the account's, a future codex build that lets the config drive the marker makes this parity
  // the different-default assertion.
  const isolatedAnswered = {
    slugs: (isolatedReading.models ?? []).map((entry) => entry.id).sort(),
    default: isolatedReading.defaultModel?.id ?? null,
  }
  const isolatedParity = isolatedAnswered.default === pinned.hostAnsweredDefault && JSON.stringify(isolatedAnswered.slugs) === JSON.stringify(pinned.hostAnsweredSlugs)
  evidence.calls.isolatedCatalog.isolatedParity = isolatedParity
  if (!isolatedParity) {
    throw new Error(`the isolated-config reading differs from the isolated home's own model/list: ${JSON.stringify({ answered: isolatedAnswered, host: { slugs: pinned.hostAnsweredSlugs, default: pinned.hostAnsweredDefault } })}`)
  }
  if (pinned.markerFollowsConfig && isolatedAnswered.default !== pinned.pinnedModel) {
    throw new Error(`this codex build lets the config drive the default marker, but the reading answered ${JSON.stringify(isolatedAnswered.default)} instead of the pinned ${JSON.stringify(pinned.pinnedModel)}`)
  }
  if (!Array.isArray(isolatedReading.selectableModels) || isolatedReading.selectableModels.length === 0) {
    throw new Error('the isolated-config reading presents no selectable list')
  }
  if (!isolatedReading.selectableModels.includes(pinned.pinnedModel)) {
    throw new Error(`the pinned default model is not in the isolated reading's selectable list: ${JSON.stringify(isolatedReading.selectableModels)}`)
  }

  // Selection preflight through Codex: the sample holds no explicit-model route on a reachable
  // door-less machine, so the driving-host catalog check must pass read-only.
  const preflight = await codexCall('preflight', { word: 'cycle', args: ['preflight', 'demo'], cwd: workspace })
  if (preflight.isError) throw new Error(`cycle preflight via Codex failed: ${preflight.text.slice(0, 400)}`)
  if (!preflight.text.includes('PREFLIGHT: demo [ok]') || !preflight.text.includes('driving-host-catalog')) {
    throw new Error(`cycle preflight via Codex did not answer a passing driving-host check: ${preflight.text.slice(0, 400)}`)
  }

  // Planning writes through Codex: the planning surface (line creation, batch node creation with
  // birth coloring, edge wiring, node documents, per-node selection) lands in the isolated
  // workspace through the one tool, and the packed engine reads back the very same ledger.
  const writeBatchDir = join(workspace, '.superworker', 'meta', 'batch')
  mkdirSync(writeBatchDir, { recursive: true })
  const writeBatchFile = join(writeBatchDir, 'acceptance-batch.json')
  writeFileSync(writeBatchFile, JSON.stringify([
    { ref: 'entry', title: 'Acceptance entry node', mode: 'checkpoint', config: { host: 'codex' } },
    { ref: 'mid', title: 'Acceptance mid node', depends_on: ['entry'] },
    { ref: 'tail', title: 'Acceptance tail node', depends_on: ['mid'] },
  ], null, 2))
  const lineCreate = await codexCall('write:cycleCreate', { word: 'cycle', args: ['create', 'acceptance', '--title', 'Acceptance planning line'], cwd: workspace })
  if (lineCreate.isError || !lineCreate.text.includes('CREATED: cycle "acceptance"')) {
    throw new Error(`cycle create via Codex failed: ${lineCreate.text.slice(0, 300)}`)
  }
  const batchAdd = await codexCall('write:batchAdd', { word: 'dag', args: ['add', '--from-file', writeBatchFile, '--cycle', 'acceptance'], cwd: workspace })
  if (batchAdd.isError) throw new Error(`dag add --from-file via Codex failed: ${batchAdd.text.slice(0, 300)}`)
  const freshIds = [...batchAdd.text.matchAll(/Node created: ([0-9a-f-]{36})/g)].map((match) => match[1])
  if (freshIds.length !== 3) throw new Error(`the batch did not report three fresh ids: ${batchAdd.text.slice(0, 300)}`)
  const depend = await codexCall('write:depend', { word: 'dag', args: ['depend', freshIds[2], '--on', freshIds[0]], cwd: workspace })
  if (depend.isError) throw new Error(`dag depend via Codex failed: ${depend.text.slice(0, 300)}`)
  const intentionText = '# 意图\n\n验收规划写面：目标与原则。\n'
  const specText = '# 规格\n\n落点唯一工具；完成判定：读回一致。\n'
  const nodeDocs = await codexCall('write:nodeDocs', {
    word: 'node', args: ['docs'], cwd: workspace,
    docs: { [freshIds[0]]: { intention: intentionText, spec: specText } },
  })
  if (nodeDocs.isError || !nodeDocs.text.includes('node docs: wrote 2 document')) {
    throw new Error(`node docs via Codex failed: ${nodeDocs.text.slice(0, 300)}`)
  }
  if (readFileSync(join(workspace, '.superworker', 'nodes', freshIds[0], 'intention.md'), 'utf8') !== intentionText
    || readFileSync(join(workspace, '.superworker', 'nodes', freshIds[0], 'spec.md'), 'utf8') !== specText) {
    throw new Error('the node documents did not land byte for byte')
  }
  const select = await codexCall('write:configSet', { word: 'config', args: ['set', 'model', 'codex/acceptance-model', '--node', freshIds[1], '--host', 'codex', '--effort', 'high'], cwd: workspace })
  if (select.isError) throw new Error(`config set --node via Codex failed: ${select.text.slice(0, 300)}`)
  const selectRead = await codexCall('read:configGet', { word: 'config', args: ['get', 'model', '--node', freshIds[1]], cwd: workspace })
  if (selectRead.isError || !selectRead.text.includes('codex/acceptance-model') || !selectRead.text.includes('high')) {
    throw new Error(`the node-layer selection did not read back: ${selectRead.text.slice(0, 300)}`)
  }
  // Read back topology and the readiness plan: the dependent line is not ready ahead of its entry.
  const writePlan = await codexCall('read:plan', { word: 'plan', args: ['--cycle', 'acceptance', '--json'], cwd: workspace })
  if (writePlan.isError) throw new Error(`plan via Codex failed: ${writePlan.text.slice(0, 300)}`)
  const writePlanJson = JSON.parse(writePlan.text.slice(writePlan.text.indexOf('{'), writePlan.text.lastIndexOf('}') + 1))
  if (writePlanJson.action !== 'open_node' || writePlanJson.node_id !== freshIds[0] || JSON.stringify(writePlanJson.nodes) !== JSON.stringify([freshIds[0]])) {
    throw new Error(`the readiness plan does not name only the entry node: ${JSON.stringify(writePlanJson)}`)
  }
  const writtenListing = await codexCall('read:dagList', { word: 'dag', args: ['list'], cwd: workspace })
  if (writtenListing.isError) throw new Error(`dag list via Codex failed: ${writtenListing.text.slice(0, 300)}`)
  const packedListing = await packedEngine.answer(['dag', 'list'], engineIo)
  evidence.calls.writtenDagListPackedEngine = { code: packedListing.code, text: packedListing.stdout }
  if (packedListing.code !== 0 || writtenListing.text.trim() !== packedListing.stdout.trim()) {
    throw new Error('the Codex graph reading after the planning writes does not match the packed shared engine byte for byte')
  }

  // The authorized single-node DSH dispatch, driven through the packed artifact's own entry: an
  // isolated door double takes the open, the acceptance receipt lands, the simulated execution
  // host settles on the same ledger, and the planning entry reads the result back without
  // settling anything itself. The door discovery is pinned to a temp doors directory, so no real
  // machine door can ever be reached from here.
  const dshDoorsDir = join(isoRoot, 'dsh-doors')
  const door = createDshDoorDouble({ profile: 'acceptance' })
  const doorPort = await door.listen()
  await writeDoorFile(dshDoorsDir, doorRecord({ spelling: 'legacy', pid: process.pid, port: doorPort, token: door.token, profile: 'acceptance' }))
  // The delivery target is the acceptance line's own entry node (the batch wrote host codex on
  // it): re-route that one node to dsh with an explicit model and effort, then claim and fire it.
  const routeHeld = async (argv) => {
    const outcome = await packedEngine.answer(argv, engineIo)
    if (outcome.code !== 0) throw new Error(`dispatch-fixture step failed (${outcome.code}): ${argv.join(' ')}\n${outcome.stdout}\n${outcome.stderr}`)
    return outcome.stdout
  }
  await routeHeld(['config', 'set', 'host', 'dsh', '--node', freshIds[0]])
  await routeHeld(['config', 'set', 'model', 'deepseek/deepseek-chat', '--host', 'dsh', '--effort', 'medium', '--node', freshIds[0]])
  const { createMcpHandler } = await import(pathToFileURL(join(packed, 'mcp', 'superworker-mcp.mjs')).href)
  const packedEntry = createMcpHandler({
    vendorRoot: join(packed, 'vendor', 'superworker-core'),
    homeDir: userHome,
    dshEnv: { SW_DSH_DOORS_DIR: dshDoorsDir },
    dshTimeouts: { healthTimeoutMs: 1000, modelsTimeoutMs: 1000, openTimeoutMs: 1500 },
    language: 'zh',
  })
  const entryCall = async (label, args) => {
    const response = await packedEntry({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'superworker', arguments: args } })
    const result = response?.result ?? {}
    const text = (result.content ?? []).map((item) => item.text ?? '').join('')
    evidence.calls[label] = { isError: result.isError === true, textLength: text.length, text: text.slice(0, 1200) }
    return { isError: result.isError === true, text }
  }
  const holdPacked = await entryCall('dsh:hold', { word: 'hold', args: [freshIds[0], '--cycle', 'acceptance'], cwd: workspace })
  if (holdPacked.isError || !holdPacked.text.includes('CURRENT_NODE')) throw new Error(`hold via the packed entry failed: ${holdPacked.text.slice(0, 300)}`)
  const dryRunPacked = await entryCall('dsh:dryRun', { word: 'dispatch', args: ['acceptance', '--dry-run', '--json'], cwd: workspace })
  if (dryRunPacked.isError || !dryRunPacked.text.includes('"dry_run": true')) throw new Error(`dry-run via the packed entry failed: ${dryRunPacked.text.slice(0, 300)}`)
  if (!dryRunPacked.text.includes('deepseek/deepseek-chat')) throw new Error(`the dry-run does not carry the selected model: ${dryRunPacked.text.slice(0, 400)}`)
  const unauthorizedPacked = await entryCall('dsh:unauthorized', { word: 'dispatch', args: ['acceptance'], cwd: workspace })
  if (!unauthorizedPacked.isError || !unauthorizedPacked.text.includes('authorize')) throw new Error(`the unauthorized dispatch was not refused: ${unauthorizedPacked.text.slice(0, 300)}`)
  const dispatchPacked = await entryCall('dsh:dispatch', { word: 'dispatch', args: ['acceptance'], cwd: workspace, authorize: { node: freshIds[0] } })
  if (dispatchPacked.isError || !dispatchPacked.text.includes('dispatch opened:') || !dispatchPacked.text.includes('session: session-')) {
    throw new Error(`the authorized dispatch via the packed entry failed: ${dispatchPacked.text.slice(0, 400)}`)
  }
  if (!dispatchPacked.text.includes('host: dsh') || !dispatchPacked.text.includes('acceptance only')) {
    throw new Error(`the dispatch receipt is not an acceptance receipt: ${dispatchPacked.text.slice(0, 400)}`)
  }
  if (door.state.mintedCount !== 1 || door.state.openCount !== 1) {
    throw new Error(`the door double received ${door.state.openCount} open(s), ${door.state.mintedCount} minted session(s); exactly one was expected`)
  }
  const open = door.state.opens[0]
  if (open.cwd !== workspace || open.model !== 'deepseek/deepseek-chat' || open.effort !== 'medium' || !open.prompt.includes(freshIds[0])) {
    throw new Error(`the door double received the wrong node command task: ${JSON.stringify({ cwd: open.cwd, model: open.model, effort: open.effort })}`)
  }
  const auditPath = join(workspace, '.superworker', 'meta', 'dsh-dispatch-audit.jsonl')
  const auditLine = JSON.parse(readFileSync(auditPath, 'utf8').trim())
  if (auditLine.outcome !== 'opened' || auditLine.request.node !== freshIds[0]) throw new Error(`the dispatch audit line is wrong: ${JSON.stringify(auditLine)}`)
  if (JSON.stringify(auditLine).includes(door.token)) throw new Error('the dispatch audit line carries the door token')
  // The execution host settles on the same ledger; the planning entry then reads the result back
  // and settles nothing itself, and a second settlement refuses.
  const settleHandle = await packedEngine.open(workspace, {
    pluginsDir: join(packed, 'vendor', 'superworker-core', 'plugins'),
    homeDir: userHome,
  })
  await settleHandle.conductor.handoff({ cycle: 'acceptance', node: freshIds[0], status: 'completed', summary: 'the DSH side delivered' })
  const settledReceipt = await settleHandle.conductor.settle({ cycle: 'acceptance', node: freshIds[0] })
  if (!settledReceipt.path.some((step) => step.node === freshIds[0] && step.result === 'completed')) {
    throw new Error('the simulated execution host did not settle the delivered node')
  }
  let doubleSettle = 'no refusal'
  try {
    await settleHandle.conductor.settle({ cycle: 'acceptance', node: freshIds[0] })
  } catch (error) {
    doubleSettle = error instanceof Error ? error.message : String(error)
  }
  if (!/nothing to settle|nothing_to_settle/i.test(doubleSettle)) throw new Error(`a second settlement did not refuse: ${doubleSettle}`)
  const readBack = await entryCall('dsh:readBack', { word: 'dag', args: ['info', freshIds[0]], cwd: workspace })
  if (readBack.isError || !readBack.text.includes('completed')) throw new Error(`the delivered node did not read back as completed: ${readBack.text.slice(0, 300)}`)
  if (door.state.openCount !== 1) throw new Error(`the read-back opened something (${door.state.openCount} opens total)`)
  evidence.checks.dshDispatch = {
    doorMinted: door.state.mintedCount,
    doorOpens: door.state.openCount,
    auditOutcome: auditLine.outcome,
    settledByExecutionHost: true,
    doubleSettleRefused: true,
    readBackCompleted: true,
  }
  await door.close()

  // The desktop delivery E2E through the packed artifact (isolated shared service, mock model,
  // desktop surrogate, executing chat closing out through its own plugin MCP process).
  await runDesktopDeliveryAcceptance({ exe, packed, pluginId: PLUGIN_ID, userHome, packedEngine, evidence })

  // The real-Codex entry proves the claim write and the authorization gate: hold is an open
  // planning write through Codex, the unauthorized real dispatch stays refused. No authorized
  // dispatch runs through the real Codex child here on purpose: its door discovery reads the
  // machine's own home, so a live developer DSH door could take a real dispatch.
  const holdCodex = await codexCall('write:hold', { word: 'hold', args: [ws.betaId, '--cycle', 'demo'], cwd: workspace })
  if (holdCodex.isError || !holdCodex.text.includes('CURRENT_NODE')) throw new Error(`hold via Codex failed: ${holdCodex.text.slice(0, 300)}`)
  evidence.checks.holdViaCodex = { pinned: ws.betaId }

  // The next planning-write checkpoint: refusals below are judged against this state.
  const workspaceBeforeRefusals = snapshotTree(workspace)

  const refusals = [
    ['dispatch', { word: 'dispatch', args: ['demo'], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['dispatch json without dry-run', { word: 'dispatch', args: ['demo', '--json'], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['advance', { word: 'advance', args: ['--cycle', 'demo', '--json'], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['settle', { word: 'settle', args: [ws.alphaId, '--json'], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['init', { word: 'init', cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['config set --global (home layer)', { word: 'config', args: ['set', 'parallel', '2', '--global'], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['config unset', { word: 'config', args: ['unset', 'code'], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['dag update', { word: 'dag', args: ['update', ws.alphaId, '--title', 'Hacked'], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['cycle add (coloring existing nodes)', { word: 'cycle', args: ['add', 'demo', ws.alphaId], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['node rm', { word: 'node', args: ['rm', ws.alphaId], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
    ['docs smuggled onto a read', { word: 'dag', args: ['list'], cwd: workspace, docs: { x: { intention: 'no' } } }, 'smuggled write'],
    ['grant payload smuggled onto a read', { word: 'plan', cwd: workspace, grant: { dispatcherId: 'codex-planning-entry', nodes: { x: { host: 'dsh', model: 'm' } }, maxConcurrent: 1 } }, 'smuggled whole-line authorization'],
    ['settle dry-run', { word: 'settle', args: [ws.alphaId, '--dry-run'], cwd: workspace }, 'Refused by the Codex SuperWorker planning entry'],
  ]
  for (const [label, args, expected] of refusals) {
    const refused = await codexCall(`refused:${label}`, args)
    if (!refused.isError || !refused.text.includes(expected)) {
      throw new Error(`Codex call ${label} was not refused: isError=${refused.isError} ${refused.text.slice(0, 300)}`)
    }
  }
  // The restricted whole-line faces through real Codex: the preview reads honestly (no grant on
  // this line yet) and writes nothing; the word's help answers the plugin-authored page.
  const advancePreviewCodex = await codexCall('advance:preview', { word: 'advance', args: ['--cycle', 'demo', '--preview'], cwd: workspace })
  if (advancePreviewCodex.isError || !advancePreviewCodex.text.includes('grant-missing')) {
    throw new Error(`advance --preview via Codex did not read back honestly: ${advancePreviewCodex.text.slice(0, 300)}`)
  }
  const advanceHelpCodex = await codexCall('advance:help', { word: 'advance', help: true, cwd: workspace })
  if (advanceHelpCodex.isError || !advanceHelpCodex.text.includes('usage: advance <cycle>')) {
    throw new Error(`advance help via Codex did not answer the plugin page: ${advanceHelpCodex.text.slice(0, 300)}`)
  }
  const workspaceAfter = snapshotTree(workspace)
  const unchanged = JSON.stringify(workspaceAfter) === JSON.stringify(workspaceBeforeRefusals)
  evidence.checks.workspaceUnchanged = unchanged
  if (!unchanged) throw new Error('a refused Codex tool call changed the isolated sample workspace')
  evidence.checks.workspaceFileCount = Object.keys(workspaceAfter).length
  evidence.checks.codexEventsObserved = server.events.length
  // The isolation promise, checked at the very end: the real user's config.toml is byte for byte
  // what it was before the acceptance ran.
  const realConfigAfter = realConfigHash()
  evidence.checks.realConfigUnchanged = realConfigAfter === realConfigBefore
  if (realConfigAfter !== realConfigBefore) {
    throw new Error(`the acceptance changed the real Codex config: ${realConfigPath}`)
  }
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

// Compact, faithful digest of one evidence.calls entry. Entries have per-check shapes (tool-call
// text, packed-engine code+stdout, probe host lists, catalog readings); a missing `text` must not
// crash the summary, so every field is kept: strings become length+excerpt, arrays keep their
// length, everything else is passed through verbatim.
function summarizeCall(value) {
  if (value === null || typeof value !== 'object') return { value }
  const digest = {}
  for (const [field, raw] of Object.entries(value)) {
    if (typeof raw === 'string') digest[field] = { length: raw.length, excerpt: raw.slice(0, 100) }
    else if (Array.isArray(raw)) digest[field] = { length: raw.length, items: raw.slice(0, 5) }
    else digest[field] = raw
  }
  return digest
}

const summary = {
  ok: evidence.ok === true,
  codex: evidence.codex,
  isolationRoot: evidence.isolationRoot,
  plugin: evidence.appServer?.pluginList,
  skills: evidence.appServer?.skills,
  promptInput: evidence.appServer?.promptInput,
  mcp: evidence.appServer?.mcp,
  calls: Object.fromEntries(Object.entries(evidence.calls).map(([key, value]) => [key, summarizeCall(value)])),
  checks: evidence.checks,
  failure: evidence.failure,
}
console.log(JSON.stringify(summary, null, 2))
process.exit(exitCode)
