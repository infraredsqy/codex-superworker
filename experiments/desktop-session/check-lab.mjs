// Only for a fresh --prepare directory. A distinct marketplace and plugin ID
// keep the UI probe out of the original pack and the user's normal installation.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, isAbsolute } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { verifyPlan, snapshotTree } from './isolation.mjs'
import { labEnv, openAppServer, resolveCodexCli } from './app-server.mjs'

const name = 'superworker-lab', market = 'superworker-desktop-test'
const id = name + '@' + market, server = 'sw_draft_probe', tool = 'draft_probe'
const uri = 'ui://superworker-lab/draft-v1'
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
const digest = content => createHash('sha256').update(content).digest('hex')

function stage({ packed, iso }) {
  const root = join(iso, name)
  cpSync(packed, root, { recursive: true, force: false, errorOnExist: true })
  assert.deepEqual(snapshotTree(root), snapshotTree(packed))
  const manifest = join(root, 'plugin.json'), plugin = json(manifest)
  const listing = join(root, '.agents/plugins/marketplace.json'), catalog = json(listing)
  assert.equal(plugin.name, 'codex-superworker')
  assert.equal(catalog.plugins.length, 1)
  assert.equal(catalog.plugins[0].source.path, './')
  plugin.name = catalog.plugins[0].name = name
  catalog.name = market
  catalog.interface.displayName = 'SuperWorker Desktop Test'
  const ui = plugin.extensions['com.openai'].interface
  ui.displayName = 'SuperWorker Lab'
  ui.shortDescription = ui.longDescription = plugin.description = '隔离实验。检查桌面草稿能力，保留只读管线查询。'
  save(manifest, plugin)
  save(listing, catalog)
  const config = join(root, 'mcp.json'), mcp = json(config)
  assert.deepEqual(Object.keys(mcp.mcpServers), ['superworker'])
  mcp.mcpServers[server] = { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/lab/probe-server.mjs'] }
  for (const entry of Object.values(mcp.mcpServers)) {
    assert.equal(entry.command, 'node')
    entry.args.unshift('--require', '${PLUGIN_ROOT}/lab/parent-guard.cjs')
  }
  save(config, mcp)
  mkdirSync(join(root, 'lab'))
  for (const file of ['probe-server.mjs', 'probe.html', 'parent-guard.cjs']) {
    copyFileSync(new URL(file, import.meta.url), join(root, 'lab', file))
  }
  return root
}

function install(root, { workspace, codexHome }, env) {
  const binary = resolveCodexCli()
  if (!binary?.version) throw Error('Codex CLI unavailable')
  function cli(...args) {
    const cp = spawnSync(binary.exe, args, { cwd: workspace, env, timeout: 45000, windowsHide: true,
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    if (cp.error) throw cp.error
    if (cp.status !== 0) throw Error('codex ' + args.slice(0, 2).join(' ') + ' failed (' + cp.status + ')')
    return args.includes('--json') ? JSON.parse(cp.stdout) : cp.stdout.trim()
  }
  const version = binary.version
  const list = () => cli('plugin', 'list', '--json').installed.find(p => p.pluginId === id)
  assert.equal(list(), undefined)
  assert.equal(cli('plugin', 'marketplace', 'add', root, '--json').marketplaceName, market)
  const added = cli('plugin', 'add', id, '--json')
  assert.equal(added.pluginId, id)
  const rel = relative(realpathSync(codexHome), realpathSync(added.installedPath))
  assert.ok(rel && !isAbsolute(rel) && !rel.startsWith('..'), 'installation outside lab home')
  const entry = list()
  assert.ok(entry?.enabled && entry.installed, 'lab plugin not enabled')
  for (const file of ['plugin.json', 'mcp.json', 'mcp/superworker-mcp.mjs', 'lab/probe-server.mjs', 'lab/probe.html', 'lab/parent-guard.cjs']) {
    assert.ok(readFileSync(join(root, file)).equals(readFileSync(join(added.installedPath, file))), 'install mismatch: ' + file)
  }
  return version
}

function inspect(data, scope) {
  const entry = data.find(e => e.name === server && e.pluginId === id)
  const meta = entry?.tools?.[tool]?._meta
  return {
    scope, listed: Boolean(entry), status: entry?.runtimeStatus ?? null,
    resource: entry?.resources?.some(r => r.uri === uri) ?? false,
    tool: Boolean(entry?.tools?.[tool]), appOnly: meta?.ui?.visibility?.join(',') === 'app',
    linked: meta?.ui?.resourceUri === uri,
    entrypoints: meta?.['openai/ui']?.entrypoints?.map(e => e.type) ?? [],
  }
}

async function check(plan) {
  const { workspace, userHome, codexHome } = plan
  for (const dir of [userHome, codexHome]) assert.deepEqual(readdirSync(dir), [], 'use fresh --prepare directory')
  const env = labEnv(plan)
  const before = snapshotTree(workspace)
  const lab = stage(plan)
  const cli = install(lab, plan, env)
  const report = { cli, plugin: id, releaseSha256: plan.release.sha256, isolated: true,
    uiHandshake: 'not-tested', sidebar: 'not-tested', manualStop: 'not-tested', automaticDispatch: false }
  const client = openAppServer(plan, AbortSignal.timeout(45000), true)
  let temporaryThread
  try {
    const init = await client.rpc('initialize', {
      clientInfo: { name: 'superworker-desktop-test', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    })
    assert.equal(resolve(init.codexHome), codexHome)
    client.initialized()
    const marketplacePath = join(lab, '.agents', 'plugins', 'marketplace.json')
    const { plugin } = await client.rpc('plugin/read', { marketplacePath, pluginName: name })
    assert.equal(plugin.summary.id, id)
    assert.ok(plugin.summary.installed && plugin.summary.enabled)
    assert.equal(plugin.marketplaceName, market)
    report.details = 'codex://plugins/' + name + '?marketplacePath=' + encodeURIComponent(marketplacePath)
    const catalog = await client.rpc('mcpServerStatus/list', { serverName: server })
    report.global = inspect(catalog.data, 'no-thread')
    const expectedDigest = digest(readFileSync(join(lab, 'lab/probe.html')))
    async function readResource(scope) {
      const resource = await client.rpc('mcpServer/resource/read', { ...scope, server, uri })
      const html = resource.contents.find(c => c.uri === uri && c.mimeType === 'text/html;profile=mcp-app')
      assert.equal(typeof html?.text, 'string', 'missing UI resource')
      assert.equal(digest(html.text), expectedDigest)
      return expectedDigest
    }
    report.global.resourceSha256 = await readResource({})
    // This handle is in memory only, in an isolated home. No model turn is ever started.
    const { project } = await client.rpc('project/create', {
      name: 'SuperWorker Lab', roots: [{ path: workspace }], idempotencyKey: randomUUID(),
    })
    assert.equal(project.roots[0].path, workspace)
    assert.ok(project.id)
    const model = 'gpt-6-luna', effort = 'low'
    const started = await client.rpc('thread/start', {
      cwd: workspace, ephemeral: true, projectId: project.id, model,
      config: { model_reasoning_effort: effort }, allowProviderModelFallback: false,
    })
    const thread = started.thread
    assert.ok(thread?.id && thread.ephemeral === true, 'expected in-memory thread')
    const threadId = thread.id
    temporaryThread = threadId
    const { thread: read } = await client.rpc('thread/read', { threadId, includeTurns: false })
    assert.equal(read.id, threadId)
    const describe = t => ({
      model: t.model, effort: t.reasoningEffort, status: t.status.type,
      workspace: t.cwd === workspace,
      project: t.projectId === project.id ? 'match' : t.projectId == null ? 'missing' : 'mismatch',
    })
    const history = await client.rpc('thread/list', { includedThreadIds: [threadId], projectId: project.id })
    // thread/start always returns turns: []. Paginated history may be unavailable
    // for an in-memory thread. Never infer an empty history from either fact.
    const turns = await client.rpc('thread/turns/list', { threadId, itemsView: 'notLoaded', limit: 1 })
      .then(page => page.data.length ? 'present' : page.nextCursor === null ? 'empty' : 'unknown',
        error => error.code === -32600 ? 'unavailable' : Promise.reject(error))
    report.ephemeral = { start: describe(thread), read: describe(read), history: turns,
      listedInProject: history.data.some(t => t.id === threadId) }
    for (const t of [thread, read]) {
      assert.equal(t.model, model)
      assert.equal(t.reasoningEffort, effort)
      assert.equal(t.cwd, workspace)
      assert.equal(t.status.type, 'idle')
    }
    assert.notEqual(turns, 'present')
    const scoped = await client.rpc('mcpServerStatus/list', { threadId })
    report.beforeCall = inspect(scoped.data, 'ephemeral').status
    const original = scoped.data.find(e => e.name === 'superworker' && e.pluginId === id)
    assert.deepEqual(Object.keys(original?.tools ?? {}), ['superworker'])
    const response = await client.rpc('mcpServer/tool/call', { threadId, server, tool, arguments: {} })
    assert.equal(response.isError ?? false, false)
    assert.ok(response.content.some(c => c.text?.includes('未发送消息')))
    report.emptyCall = 'ok'
    const after = await client.rpc('mcpServerStatus/list', { threadId, serverName: server })
    report.scoped = inspect(after.data, 'ephemeral')
    report.scoped.resourceSha256 = await readResource({ threadId })
    assert.deepEqual(snapshotTree(workspace), before)
    verifyPlan(plan.iso)
    report.unchanged = true
    report.lab = lab
    report.entrypoint = 'codex://plugins/' + id + '/app/' + tool + '?path=%2F'
    for (const info of [report.global, report.scoped]) {
      assert.ok(info.listed && info.tool && info.resource && info.linked && info.appOnly)
      assert.deepEqual(info.entrypoints, ['global', 'thread'])
    }
    assert.equal(report.scoped.status, 'connected')
    console.log(JSON.stringify(report, null, 2))
  } catch (error) {
    console.error(JSON.stringify(report, null, 2))
    throw error
  } finally {
    if (temporaryThread) await client.rpc('thread/unsubscribe', { threadId: temporaryThread }).catch(() => {})
    client.close()
  }
}

if (process.argv.length !== 3) throw Error('usage: node check-lab.mjs <fresh --prepare directory>')
await check(verifyPlan(process.argv[2]))
