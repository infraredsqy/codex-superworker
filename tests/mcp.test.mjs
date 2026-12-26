import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeModel, fakeProject, fakeSkill } from './desktop/helpers/fake-app-server.mjs'
import { createSampleWorkspace } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

async function makeWorkspace(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-mcp-parity-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'repo')
  const homeDir = join(base, 'home')
  const codexHome = join(homeDir, '.codex')
  mkdirSync(join(root, '.git'), { recursive: true })
  const skillPath = join(base, 'SKILL.md')
  writeFileSync(skillPath, '---\nname: sw-conduct\n---\n\nfixture\n')
  const app = createFakeAppServer({
    codexHome,
    projects: [fakeProject({ id: 'p1', name: 'Repo', roots: [root] })],
    models: [fakeModel({ id: 'gpt-6-luna', efforts: ['low', 'high'] })],
    skillsByCwd: {
      [root]: [fakeSkill({ name: 'codex-superworker:sw-conduct', pluginId: 'codex-superworker@superworker-local', path: skillPath })],
    },
  })
  const handler = createMcpHandler({
    homeDir,
    language: 'en',
    desktop: {
      connect: () => connectDesktopSession({
        transport: app.createTransport({ kind: 'proxy', shared: true }),
        clientName: 'mcp-parity-test',
        expectedCodexHome: codexHome,
      }),
    },
  })
  const call = async (args) => {
    const res = await handler({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'superworker', arguments: args },
    })
    return res.result
  }
  return { root, homeDir, app, handler, call }
}

test('tools/list exposes a clean symmetric tool schema without authorize or delivery', async (t) => {
  const fx = await makeWorkspace(t)
  const listed = await fx.handler({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const tool = listed.result.tools[0]
  assert.equal(tool.name, 'superworker')
  assert.equal(tool.inputSchema.properties.authorize, undefined)
  assert.equal(tool.inputSchema.properties.delivery, undefined)
  assert.ok(tool.inputSchema.properties.word)
  assert.ok(tool.inputSchema.properties.cwd)
  assert.equal(tool.inputSchema.properties.docs, undefined)
})

test('EXP3: joined and split command names resolve node plugin settings and instructions identically', async (t) => {
  const { root: cwd, call } = await makeWorkspace(t)
  const run = async (word, args) => {
    const result = await call({ cwd, word, args })
    assert.ok(!result.isError, result.content[0].text)
    return result.content[0].text
  }
  await run('init', ['--no-own-repo'])
  const node = /[0-9a-f-]{36}/.exec(await run('dag', ['add', 'EXP3 node']))[0]
  const query = ['--node', node, 'code', 'test_tier', 'doc_sync']
  const description = await run('config', ['describe', ...query])
  for (const key of query.slice(2)) assert.ok(description.includes(key), description)
  assert.equal(await run('config describe', query), description)
  assert.equal(await run('instruction list', []), await run('instruction', ['list']))
})

test('MCP forwards full Core command surface with no allowlist, no authorize, and no implicit relay on settle', async (t) => {
  const fx = await makeWorkspace(t)
  // init
  let res = await fx.call({ cwd: fx.root, word: 'init', args: ['--no-own-repo'] })
  assert.ok(!res.isError, res.content[0].text)

  // dag add (two chained nodes, first with checkpoint)
  res = await fx.call({ cwd: fx.root, word: 'dag', args: ['add', 'First task', '--mode', 'checkpoint'] })
  assert.ok(!res.isError, res.content[0].text)
  const n1 = /([0-9a-f-]{36})/.exec(res.content[0].text)[1]

  res = await fx.call({ cwd: fx.root, word: 'dag', args: ['add', 'Second task', '--mode', 'auto'] })
  assert.ok(!res.isError, res.content[0].text)
  const n2 = /([0-9a-f-]{36})/.exec(res.content[0].text)[1]

  res = await fx.call({ cwd: fx.root, word: 'dag', args: ['depend', n2, '--on', n1] })
  assert.ok(!res.isError, res.content[0].text)

  // dag update & approve (previously blocked by allowlist!)
  res = await fx.call({ cwd: fx.root, word: 'dag', args: ['update', n1, '--title', 'First task updated'] })
  assert.ok(!res.isError, res.content[0].text)

  // cycle start, config set/unset, instruction add, issue list
  res = await fx.call({ cwd: fx.root, word: 'cycle', args: ['start', 'c1', '--nodes', `${n1},${n2}`] })
  assert.ok(!res.isError, res.content[0].text)

  res = await fx.call({ cwd: fx.root, word: 'config', args: ['set', 'parallel', '2', '--cycle', 'c1'] })
  assert.ok(!res.isError, res.content[0].text)
  res = await fx.call({ cwd: fx.root, word: 'config', args: ['unset', 'parallel', '--cycle', 'c1'] })
  assert.ok(!res.isError, res.content[0].text)

  res = await fx.call({ cwd: fx.root, word: 'instruction', args: ['add', '--text', 'Keep things simple'] })
  assert.ok(!res.isError, res.content[0].text)

  res = await fx.call({ cwd: fx.root, word: 'issue', args: ['list'] })
  assert.ok(!res.isError, res.content[0].text)

  // Dispatch first node with default model/effort (no authorize needed!)
  res = await fx.call({ cwd: fx.root, word: 'advance', args: ['--cycle', 'c1', '--json'] })
  assert.ok(!res.isError, res.content[0].text)
  assert.equal(fx.app.server.threads.size, 1)

  // Session note recorded in Core meta/sessions/<node>.json
  assert.equal(existsSync(join(fx.root, '.superworker', 'meta', 'sessions', `${n1}.json`)), true)
  assert.equal(existsSync(join(fx.root, '.superworker', 'meta', 'desktop-delivery')), false)

  // Worker handoff & settle (no delivery token needed!); settle does NOT implicitly dispatch n2!
  res = await fx.call({ cwd: fx.root, word: 'handoff', args: ['c1', n1, 'completed', '-s', 'done'] })
  assert.ok(!res.isError, res.content[0].text)
  res = await fx.call({ cwd: fx.root, word: 'settle', args: [n1, '--json'] })
  assert.ok(!res.isError, res.content[0].text)
  assert.equal(fx.app.server.threads.size, 1, 'settle must not implicitly relay n2')

  // cycle retry --drop works cleanly via MCP
  res = await fx.call({ cwd: fx.root, word: 'cycle', args: ['retry', 'c1', n1, '--drop'] })
  assert.ok(!res.isError, res.content[0].text)
})

test('MCP rejects removed authorize, delivery, and docs fields cleanly', async (t) => {
  const fx = await makeWorkspace(t)
  const r1 = await fx.call({ cwd: fx.root, word: 'plan', authorize: { cycle: 'c1' } })
  assert.equal(r1.isError, true)
  assert.match(r1.content[0].text, /unknown superworker argument/)
  const r2 = await fx.call({ cwd: fx.root, word: 'settle', delivery: { token: 'abc' } })
  assert.equal(r2.isError, true)
  assert.match(r2.content[0].text, /unknown superworker argument/)
  const r3 = await fx.call({ cwd: fx.root, word: 'node', args: ['docs'], docs: { a: { spec: 'x' } } })
  assert.equal(r3.isError, true)
  assert.match(r3.content[0].text, /unknown superworker argument/)
})
