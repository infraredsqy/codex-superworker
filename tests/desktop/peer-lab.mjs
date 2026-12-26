/**
 * Cross-repo peer handoff lab: exercises all 6 directed routes across DSH, Antigravity, and Codex
 * on one shared `.superworker/` ledger, plus the Core fast-settle race (a worker settling and
 * advancing its successor before its own opener's `turn/start` returns) with NO shadow ledger or
 * delivery tokens.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { findMcpUpstream, findUpstream } from '../helpers/upstream.mjs'

const dshRoot = findUpstream()
const agRoot = join(findMcpUpstream(), 'sidecars/superworker')
const core = join(dshRoot, 'packages', 'superworker-core')
const load = (...parts) => import(pathToFileURL(join(...parts)).href)
const agModel = 'gemini-helium-high'
const model = 'gpt-6-luna'
const effort = 'high'
const cycle = 'mixed'
const targets = ['dsh', 'antigravity', 'codex', 'antigravity', 'dsh', 'codex']

const lab = realpathSync(mkdtempSync(join(tmpdir(), 'sw-peers-')))
const homeDir = join(lab, 'home')
const root = join(lab, 'workspace')
const doorsDir = join(lab, 'doors')
const dshDir = join(homeDir, '.dsh', 'superworker', 'doors')
for (const key of Object.keys(process.env)) {
  if (/^(SW_|SUPERWORKER_|CODEX_|DSH_|ANTIGRAVITY_|OPENAI_)/i.test(key)) delete process.env[key]
}
Object.assign(process.env, {
  HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: join(homeDir, '.codex'), DSH_HOME: join(homeDir, '.dsh'),
  APPDATA: join(homeDir, 'A'), LOCALAPPDATA: join(homeDir, 'L'),
  SW_DOORS_DIR: doorsDir, SW_DSH_DOORS_DIR: dshDir, SUPERWORKER_HOME_DIR: homeDir,
  HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
})

async function createLine(engine, options) {
  const cmd = async (argv) => {
    const answer = await engine.answer(argv, { ...options, root, language: 'en' })
    assert.equal(answer.code, 0, answer.stderr)
    return answer.stdout
  }
  await cmd(['init', '--no-own-repo'])
  await cmd(['cycle', 'create', cycle, '--title', 'Peer handoff'])
  const ids = []
  const models = { codex: model, antigravity: agModel, dsh: 'deepseek/deepseek-chat' }
  for (const target of targets) {
    const add = await cmd(['dag', 'add', 'Peer ' + ids.length, '--cycle', cycle, '--mode', 'auto'])
    const node = /Node created: ([0-9a-f-]{36})/.exec(add)?.[1]
    assert.ok(node, add)
    await cmd(['config', 'set', 'host', target, '--node', node])
    const selection = ['config', 'set', 'model', models[target], '--host', target, '--node', node]
    if (target === 'codex') selection.push('--effort', effort)
    await cmd(selection)
    if (ids.length) await cmd(['dag', 'depend', node, '--on', ids.at(-1)])
    ids.push(node)
  }
  return { ids, cmd }
}

const posts = []
const token = 'antigravity-stand-in-credential-for-test'
const ag = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Bearer ' + token)
  const ok = (data) => res.end(JSON.stringify({
    ok: true, host: 'antigravity', protocolVersion: '1', pid: process.pid, ...data,
  }))
  if (req.url === '/health') return ok({ capabilities: ['models'] })
  if (req.url === '/models') return ok({ complete: true, models: [{ id: agModel }] })
  let raw = ''
  for await (const part of req) raw += part
  const body = JSON.parse(raw)
  if (req.url === '/projects/register') return ok({ project: { path: body.path } })
  assert.equal(req.url, '/sessions/create')
  assert.equal(body.model, agModel)
  posts.push(body)
  return ok({ session: { project: body.project, state: 'created', id: 'ag-' + posts.length } })
})

async function codexFixture(fastNode) {
  const { startCodexDoor } = await import('../../launcher/inbound-door.mjs')
  const { createDesktopExecutor } = await import('../../mcp/desktop/executor.mjs')
  const { createMcpHandler } = await import('../../mcp/superworker-mcp.mjs')
  const { createHostsProbe } = await import('../../mcp/hosts-probe.mjs')
  const { connectDesktopSession } = await import('../../mcp/desktop/session.mjs')
  const { createFakeAppServer, fakeModel, fakeProject, fakeSkill } = await import('./helpers/fake-app-server.mjs')
  const skillPath = join(lab, 'skill.md')
  writeFileSync(skillPath, '---\nname: sw-conduct\n---\n\nfixture\n')
  const desktop = createFakeAppServer({
    codexHome: homeDir,
    projects: [fakeProject({ id: 'project', name: 'Project', roots: [root] })],
    models: [fakeModel({ id: model, efforts: [effort] })],
    skillsByCwd: {
      [root]: [fakeSkill({
        name: 'codex-superworker:sw-conduct', pluginId: 'codex-superworker@superworker-local', path: skillPath,
      })],
    },
  })
  const connect = () => connectDesktopSession({
    clientName: 'peer-lab', expectedCodexHome: homeDir, transport: desktop.createTransport({ kind: 'proxy', shared: true }),
  })
  let fastCompleted = false
  const launchId = 'isolated-test'
  const door = await startCodexDoor({
    launchId, epoch: () => 'connected', homeDir, doorsDir,
    installation: { stateRoot: lab, codexHome: homeDir, exe: process.execPath },
    connect: async () => ({ ok: true, identity: { launchId }, check: () => ({ ok: true }), session: await connect() }),
    executorFor: (options) => createDesktopExecutor({
      ...options,
      connect: async () => {
        const session = await connect()
        return {
          ...session,
          async call(method, params, callOptions) {
            const receipt = await session.call(method, params, callOptions)
            // Hold back the first turn receipt until the delivered chat files its ticket,
            // settles, and advances its own successor (Step 9).
            if (method === 'turn/start' && !fastCompleted && JSON.stringify(params.input).includes(fastNode)) {
              fastCompleted = true
              assert.ok(existsSync(join(root, '.superworker', 'meta', 'launch', cycle, fastNode, 'dispatching')))
              await complete(fastNode)
            }
            return receipt
          },
        }
      },
    }),
  })
  async function call(word, args) {
    const client = createMcpHandler({
      homeDir, language: 'en', hostsProbe: createHostsProbe({ env: process.env, homeDir }),
      dshEnv: process.env, desktop: { connect },
    })
    const out = await client({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'superworker', arguments: { word, args, cwd: root } },
    })
    const text = out.result.content.map((c) => c.text).join('')
    assert.ok(!out.result.isError, text)
    return text
  }
  const turns = () => desktop.server.received.filter((m) => m.method === 'turn/start')
  async function complete(node) {
    const ticket = JSON.stringify({ deliverable: 'pass', acceptance: 'tested', touched: 'none' })
    await call('handoff', [cycle, node, 'completed', '-s', 'Test', '-o', ticket])
    await call('settle', [node, '--json'])
    return call('advance', ['--cycle', cycle, '--json'])
  }
  return { door, call, complete, turns }
}

let ac, ds, codex
try {
  mkdirSync(root)
  mkdirSync(homeDir)
  const engine = await load(core, 'dist', 'index.mjs')
  assert.equal(engine.globalDoorsDir(), doorsDir)
  const { trackedExecutorOf } = await load(dshRoot, 'src', 'host', 'relay.ts')
  const { createConductor } = await load(agRoot, 'conductor.mjs')
  const { createDshDoorDouble, doorRecord, writeDoorFile } = await import('../dsh/helpers/door-double.mjs')
  ds = createDshDoorDouble()
  await writeDoorFile(dshDir, doorRecord({ pid: process.pid, port: await ds.listen(), token: ds.token }))
  await new Promise((resolve) => ag.listen(0, '127.0.0.1', resolve))
  const discovery = engine.sidecarDiscoveryPaths(homeDir)[0]
  mkdirSync(dirname(discovery), { recursive: true })
  const fields = {
    pid: process.pid, port: ag.address().port, protocolVersion: '1',
    startedAt: new Date().toISOString().slice(0, 19) + 'Z', token,
  }
  writeFileSync(discovery, JSON.stringify({
    ...fields, host: '127.0.0.1', kind: 'superworker-sidecar', plugin: 'antigravity-superworker',
  }))
  await writeDoorFile(doorsDir, {
    ...fields, kind: 'superworker-door', host: 'antigravity', address: '127.0.0.1',
  }, 'ag.json')
  const dataDir = join(homeDir, 'ag-data')
  mkdirSync(dataDir)
  const vendorRoot = join(agRoot, 'vendor/superworker-core')
  ac = await createConductor({ dataDir, homeDir, env: process.env, vendorRoot, log: () => {} })
  const options = { pluginsDir: join(core, 'plugins'), packageRoot: core, drivingHost: 'dsh', homeDir }
  const { ids, cmd } = await createLine(engine, options)
  const fastNode = ids[targets.indexOf('codex')]
  codex = await codexFixture(fastNode)
  const host = engine.open(root, { ...options, executor: trackedExecutorOf({}, 'caller', root) })
  const agEngine = await load(vendorRoot, 'dist', 'index.mjs')
  const agOwner = agEngine.open(root, { pluginsDir: join(vendorRoot, 'plugins'), homeDir, drivingHost: 'antigravity' })

  let previous = 'codex'
  let last = await codex.call('advance', ['--cycle', cycle])
  for (const [i, target] of targets.entries()) {
    const node = ids[i]
    const { run } = await host.sessions.show(node)
    assert.deepEqual(run.map(entry => entry.host), [target], `${previous} => ${target} run note`)
    if (target === 'antigravity') assert.equal(run[0].session, 'ag-' + posts.length)
    if (node === fastNode) {
      assert.equal(existsSync(join(root, '.superworker', 'meta', 'launch', cycle, node, 'started')), false)
      assert.equal((await engine.readRelayFaults(root))[node], undefined)
      console.log(previous + ' => ' + target + '  settled and relayed before the turn receipt')
      previous = target
      continue
    }
    assert.deepEqual(await host.conductor.startedHolding({ cycle }), [node], last)
    console.log(previous + ' => ' + target + '  started once')
    if (target === 'codex') {
      last = await codex.complete(node)
    } else {
      const received = target === 'dsh' ? ds.state.opens.at(-1) : posts.at(-1)
      assert.ok(received.prompt.includes(node))
      const owner = target === 'dsh' ? host : agOwner
      await owner.conductor.handoff({ cycle, node, status: 'completed', summary: 'peer fixture done' })
      await owner.conductor.settle({ cycle, node })
      last = JSON.stringify(target === 'dsh' ? await host.conductor.advance({ cycle }) : await ac.advance({ root, cycle }))
    }
    previous = target
  }
  assert.deepEqual(await host.conductor.startedHolding({ cycle }), [])
  assert.equal(posts.length, 2)
  assert.equal(ds.state.opens.length, 2)
  assert.equal(codex.turns().length, 2)
  assert.equal(existsSync(join(root, '.superworker', 'meta', 'desktop-delivery')), false)
  for (const id of ids) assert.match(await cmd(['cycle', 'show', cycle, id]), /completed/)
  console.log('PASS. Six directed routes, six run notes and six settled nodes on one shared ledger.')
} finally {
  codex?.door.close()
  await ac?.dispose()
  await ds?.close()
  ag.closeAllConnections()
  if (ag.listening) await new Promise((resolve) => ag.close(resolve))
  rmSync(lab, { recursive: true, force: true, maxRetries: 3 })
}
