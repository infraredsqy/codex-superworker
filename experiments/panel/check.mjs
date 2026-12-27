// Real socket and local stdio MCP. --bridge serves only the test renderer over its parent pipe.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { startDesktopLab } from '../../tests/desktop/helpers/lab.mjs'
import { isInside } from '../../mcp/desktop/session.mjs'
import { build } from './build.mjs'

const server = 'sw_panel_lab', pluginId = 'sw-panel-lab@sw-panel-test'
const exp3 = process.argv[2]
if (!exp3) throw Error('Expected the path of an EXP3 workspace')
const digest = text => createHash('sha256').update(text).digest('hex')
let html, session
async function register(lab) {
  const stage = join(lab.root, 'panel')
  html = await build(stage, exp3)
  for (const dir of [lab.env.APPDATA, lab.env.LOCALAPPDATA]) mkdirSync(dir, { recursive:true })
  const cli = (...args) => JSON.parse(execFileSync(lab.exe, ['plugin', ...args, '--json'], {
    cwd:lab.workspace, env:lab.env, windowsHide:true, encoding:'utf8', timeout:30000,
  }))
  cli('marketplace', 'add', stage)
  const added = cli('add', pluginId)
  assert.ok(isInside(lab.codexHome, added.installedPath))
  assert.equal(added.version, '0.0.1')
}
const hot = process.argv.includes('--hot')
const lab = await startDesktopLab({ beforeStart:hot ? undefined : register })
try {
  session = await lab.connect('panel-lab', { grants:['mcpServerStatus/list',
    'mcpServer/resource/read', 'mcpServer/tool/call', 'project/create'] })
  const rpc = (method, params) => session.call(method, params, { timeoutMs:30000 })
  if (hot) {
    const initial = await rpc('mcpServerStatus/list', { detail:'toolsAndAuthOnly' })
    assert.ok(!initial.data.some(item => item.pluginId === pluginId))
    await register(lab)
  }
  const report = { pluginId, bytes:Buffer.byteLength(html), sha256:digest(html), scopes:[] }
  async function discover(scope) {
    const list = await rpc('mcpServerStatus/list', { ...scope, detail:'toolsAndAuthOnly' })
    const entry = list.data.find(item => item.name === server && item.pluginId === pluginId)
    assert.ok(entry, 'plugin not discovered ' + JSON.stringify(list.data.map(e => [e.name,e.pluginId,e.runtimeStatus])))
    const meta = entry.tools.panel._meta
    assert.deepEqual(meta['openai/ui'].entrypoints.map(e => e.type), ['global','thread'])
    for (const tool of ['panel', 'snapshot']) assert.deepEqual(entry.tools[tool]._meta.ui.visibility, ['app'])
    const uri = meta.ui.resourceUri
    const answer = await rpc('mcpServer/resource/read', { ...scope, server, uri })
    const doc = answer.contents.find(r => r.uri === uri && r.mimeType === 'text/html;profile=mcp-app')
    assert.equal(digest(doc.text), report.sha256)
    return doc.text
  }
  await discover({})
  report.beforeThread = true
  const call = async (threadId, tool, meta) => {
    const response = await rpc('mcpServer/tool/call', { threadId, server, tool, arguments:{}, _meta:meta })
    assert.ok(!response.isError, JSON.stringify(response.content))
    return response
  }
  const scopes = []
  for (const cwd of [null, lab.workspace, lab.workspaceB]) {
    const config = cwd
      ? { cwd, projectId:await lab.createProject(session, 'Test ' + scopes.length, cwd) }
      : { permissions:':read-only', threadSource:'mcp_extension_host' }
    const { thread } = await rpc('thread/start', { ephemeral:true, ...config })
    const threadId = thread.id
    assert.ok(thread.ephemeral)
    if (cwd) assert.equal(thread.cwd, cwd)
    const document = await discover({ threadId })
    await call(threadId, 'panel')
    const { structuredContent:sample } = await call(threadId, 'snapshot')
    assert.equal(Object.keys(sample.reading.nodes).length, 9)
    assert.equal(sample.scopeDigest, digest(threadId))
    const { thread:read } = await rpc('thread/read', { threadId, includeTurns:false })
    assert.equal(read.cwd, thread.cwd)
    if (!cwd) assert.equal(read.threadSource, 'mcp_extension_host')
    const { structuredContent:explicit } = await call(threadId, 'snapshot', { threadId, thread_id:threadId })
    report.scopes.push({ scope:cwd ? 'workspace-' + scopes.length : 'mcp_extension_host',
      cwdSample:sample.cwdSample, metaKeys:sample.metaKeys, explicitKeys:explicit.metaKeys,
      matched:true, source:read.threadSource, projectMatched: Boolean(cwd && read.projectId === config.projectId) })
    scopes.push({ threadId, document })
  }
  report.modelRequests = lab.mock.requests.length
  const { data } = await rpc('project/list', {})
  assert.ok([lab.workspace,lab.workspaceB].every(path => data.some(p => p.roots.some(r => r.path === path))))
  report.projects = data.length
  console.log(JSON.stringify(report))
  if (process.argv.includes('--bridge')) {
    for await (const line of createInterface({ input:process.stdin, crlfDelay:Infinity })) {
      const { action, scope } = JSON.parse(line)
      if (action === 'quit') break
      const { document, threadId } = scopes[scope]
      if (action === 'html') console.log(JSON.stringify({ document }))
      else if (action === 'snapshot') console.log(JSON.stringify(await call(threadId, 'snapshot')))
      else throw Error('unknown lab action')
    }
  }
  assert.equal(lab.mock.requests.length, 0)
} finally {
  session?.close()
  await lab.close()
}
