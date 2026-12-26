import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSampleWorkspace, loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'
import { createHostsProbe } from '../mcp/hosts-probe.mjs'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'
import { createAntigravityExecutor } from '../mcp/antigravity-dispatch.mjs'
import { createRelayExecutor } from '../mcp/relay-executor.mjs'
import { CycleAdvanceError } from '../mcp/cycle-advance.mjs'

const model = 'gemini-helium-high'
const token = 'local-fixture-private-credential'
const host = 'antigravity'

async function rig(t, mode = 'ok', capabilities = ['models']) {
  const home = mkdtempSync(join(tmpdir(), 'sw-ag-'))
  const root = join(home, 'sample 项目')
  const doors = join(home, 'doors')
  mkdirSync(doors)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await createSampleWorkspace({
    root, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home, claimed: true,
  })
  const node = JSON.parse(readFileSync(join(root, '.superworker', 'state.json'), 'utf8'))
    .cycles.find((cycle) => cycle.id === 'demo').holding[0].id
  const posts = []
  const publish = async (file) => {
    const server = createServer(async (req, res) => {
      assert.equal(req.headers.authorization, 'Bearer ' + token)
      const answer = (body) => res.end(JSON.stringify({ ok: true, protocolVersion: '1', ...body }))
      if (req.url === '/health') return answer({ pid: process.pid, host, capabilities })
      if (req.url === '/models') return answer({ host, complete: true, models: [{ id: model }] })
      let text = ''
      for await (const chunk of req) text += chunk
      const body = JSON.parse(text)
      posts.push({ path: req.url, body })
      if (req.url === '/projects/register') return answer({ project: { path: mode === 'wrong-project' ? home : body.path } })
      assert.equal(req.url, '/sessions/create')
      if (mode === 'lost') return res.destroy()
      if (mode === 'refused') return answer({ ok: false, error: 'project_not_registered' })
      if (mode === 'cli-failed') return answer({ ok: false, error: 'agentapi_no_conversation_id_in_output' })
      return answer({ session: { project: mode === 'mismatch' ? home : root, id: 'ag-session', lastPrompt: token } })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise((resolve) => server.close(resolve)))
    const record = { kind: 'superworker-door', protocolVersion: mode === 'v2' ? '2' : '1', host,
      address: '127.0.0.1', pid: process.pid, port: server.address().port, token }
    writeFileSync(join(doors, file), JSON.stringify(record))
  }
  await publish('one.json')
  if (mode === 'ambiguous') await publish('two.json')

  const env = { HOME: home, USERPROFILE: home, SW_DOORS_DIR: doors }
  const probe = createHostsProbe({ env, homeDir: home })
  const connect = () => createMcpHandler({ homeDir: home, language: 'zh', hostsProbe: probe })
  const handler = connect()
  const call = async (args, server = handler) => {
    const { result } = await server({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'superworker', arguments: { cwd: root, ...args } } })
    const text = result.content.map((item) => item.text).join('')
    assert.equal(text.includes(token), false)
    return { error: !!result.isError, text }
  }
  const set = async (...args) => {
    const result = await call({ word: 'config', args: ['set', ...args, '--node', node] })
    assert.equal(result.error, false, result.text)
  }
  await set('host', host)
  const select = (...args) => set('model', ...args, '--host', host)
  const line = { word: 'dispatch', args: ['demo'], authorize: { node } }
  const audit = () => readFileSync(join(root, '.superworker', 'meta', 'antigravity-dispatch-audit.jsonl'), 'utf8')
  const ag = createAntigravityExecutor({
    probe, workspaceRoot: root, auditFile: join(home, 'relay.jsonl'),
  })
  const relay = createRelayExecutor({ antigravity: ag })
  return { node, root, posts, call, line, connect, select, audit, relay, trail: ag.adapter.auditTrail }
}

test('Antigravity delivery requires a single authorization and an exact listed grade, and survives concurrent calls', async (t) => {
  const { node, root, call, line, posts, connect, select, audit } = await rig(t)
  assert.match((await call(line)).text, /model-required/)
  await select('absent')
  assert.match((await call(line)).text, /model-unconfirmed/)
  await select(model, '--effort', 'high')
  assert.match((await call(line)).text, /effort-unsupported/)
  await select('Google/' + model)
  assert.equal((await call({ word: 'dispatch', args: ['demo', '--dry-run'] })).error, false)
  assert.equal((await call({ word: 'dispatch', args: ['demo'] })).error, true)
  assert.equal((await call({ ...line, args: ['demo', '--visible'] })).error, true)
  assert.equal(posts.length, 0)
  const answers = await Promise.all([call(line), call(line, connect())])
  assert.ok(answers.every((result) => !result.error), JSON.stringify(answers))
  assert.equal(answers.filter((result) => result.text.includes('ag-session')).length, 1)
  assert.match((await call(line, connect())).text, /already has its session out/)
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[0], { path: '/projects/register', body: { path: root } })
  assert.equal(posts[1].body.model, model)
  assert.equal(posts[1].body.project, root)
  assert.equal('executionMode' in posts[1].body, false)
  assert.ok(posts[1].body.prompt.includes(node))
  assert.equal(JSON.parse(audit()).sessionId, 'ag-session')
  assert.ok(!audit().includes(token) && !audit().includes(posts[1].body.prompt))
})

test('Antigravity stops before registration when the door cannot leave scheduling to Codex', async (t) => {
  const { relay, posts, trail } = await rig(t)
  await assert.rejects(relay.dispatch({ host, model, prompt: 'test node' }), { kind: 'refused', code: 'manual-handoff' })
  assert.deepEqual(posts, [])
  assert.equal(trail()[0].outcome, 'refused')
})

test('Antigravity checks each write and creates only in the advertised execute-only mode', async (t) => {
  const { relay, posts, trail } = await rig(t, 'ok', ['models', 'execute-only-v1'])
  const request = { host, model, prompt: 'test node' }
  const stopped = new CycleAdvanceError('refused', 'dispatch-stopped', 'stop')
  for (const after of [0, 1]) {
    await assert.rejects(relay.dispatch({
      ...request,
      assertDispatchAllowed() { if (posts.length === after) throw stopped },
    }), error => error === stopped)
    assert.equal(posts.length, after)
  }
  assert.equal(posts[0].path, '/projects/register')
  await relay.dispatch(request)
  assert.deepEqual(posts.map(post => post.path), ['/projects/register', '/projects/register', '/sessions/create'])
  assert.equal(posts[2].body.executionMode, 'execute-only-v1')
  assert.deepEqual(trail().map(entry => entry.outcome), ['refused', 'refused', 'opened'])
})

for (const mode of ['v2', 'ambiguous', 'wrong-project', 'refused']) {
  test('Antigravity refuses safely before opening: ' + mode, async (t) => {
    const { select, line, call, posts } = await rig(t, mode)
    await select(model)
    const result = await call(line)
    assert.match(result.text, /antigravity-dispatch-refused/)
    assert.equal(posts.length, mode === 'refused' ? 2 : mode === 'wrong-project' ? 1 : 0)
  })
}

for (const mode of ['lost', 'cli-failed', 'mismatch']) {
  test('Antigravity leaves an uncertain create pending check across restarts: ' + mode, async (t) => {
    const { node, root, select, line, call, posts, audit, connect } = await rig(t, mode)
    await select(model)
    const result = await call(line)
    assert.match(result.text, /antigravity-dispatch-unknown/)
    assert.equal(JSON.parse(audit()).outcome, 'unknown')
    const engine = await loadEngine(VENDOR_ROOT)
    assert.equal((await engine.readRelayFaults(root))[node].host, host)
    assert.match((await call(line, connect())).text, /pending check/)
    assert.equal(posts.length, 2)
  })
}
