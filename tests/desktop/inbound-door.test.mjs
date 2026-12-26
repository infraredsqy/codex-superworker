import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCodexDoor } from '../../launcher/inbound-door.mjs'
import { createDesktopExecutor } from '../../mcp/desktop/executor.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeModel, fakeProject } from './helpers/fake-app-server.mjs'
import { saveChoice } from './helpers/permission-state.mjs'
import { createSampleWorkspace } from '../helpers/sample.mjs'
import { VENDOR_ROOT } from '../helpers/upstream.mjs'

async function makeDoor(t, { requireExplicitModel = true } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-codex-door-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'repo')
  const homeDir = join(base, 'home')
  const doorsDir = join(base, 'doors')
  const codexHome = join(homeDir, '.codex')
  mkdirSync(join(root, '.git'), { recursive: true })
  const { alphaId: node } = await createSampleWorkspace({
    root, homeDir, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), claimed: false,
  })
  const desktop = createFakeAppServer({
    codexHome,
    projects: [fakeProject({ id: 'p1', name: 'Repo', roots: [root] })],
    models: [
      fakeModel({ id: 'gpt-6-luna', efforts: ['low', 'high'] }),
      fakeModel({ id: 'hidden-model', efforts: ['low'], hidden: true }),
    ],
  })
  const connect = ({ grants } = {}) => connectDesktopSession({
    grants,
    transport: desktop.createTransport({ kind: 'proxy', shared: true }),
    clientName: 'door-test',
    expectedCodexHome: codexHome,
  })
  const launchId = 'door-launch-1'
  const door = await startCodexDoor({
    installation: { stateRoot: base, codexHome, exe: process.execPath },
    launchId,
    epoch: () => 'live',
    homeDir,
    doorsDir,
    requireExplicitModel,
    connect: async () => ({ ok: true, identity: { launchId }, check: () => ({ ok: true }), session: await connect() }),
    executorFor: (opts) => createDesktopExecutor({ ...opts, connect }),
  })
  t.after(() => door.close())
  const recordFile = readdirSync(doorsDir).find((f) => f.startsWith('codex-'))
  const record = JSON.parse(readFileSync(join(doorsDir, recordFile), 'utf8'))
  const call = async (path, { method = 'GET', body, token = record.token } = {}) => {
    const res = await fetch(`http://127.0.0.1:${record.port}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, body: await res.json() }
  }
  return { root, homeDir, codexHome, node, record, desktop, call }
}

test('inbound requests cannot supply permissions and follow the current desktop choice', async t => {
  const fx = await makeDoor(t)
  saveChoice(fx.codexHome, { mode: 'auto', legacy: 'auto' })
  const body = {
    cwd: fx.root, cycle: 'demo', node: fx.node, prompt: 'Run', model: 'gpt-6-luna',
    permissions: ':danger-full-access', approvalPolicy: 'never', sandbox: 'danger-full-access',
  }
  const opened = await fx.call('/open', { method: 'POST', body })
  assert.equal(opened.body.ok, true, JSON.stringify(opened.body))
  const messages = fx.desktop.server.received
  const start = messages.find(m => m.method === 'thread/start').params
  assert.equal(start.permissions, ':workspace')
  assert.equal(start.approvalPolicy, 'on-request')
  assert.equal(start.sandbox, undefined)
  assert.equal(messages.filter(m => m.method === 'turn/start').length, 1)
  for (const msg of messages.filter(m => ['thread/settings/update', 'turn/start'].includes(m.method))) {
    assert.equal(msg.params.permissions, undefined)
    assert.equal(msg.params.approvalPolicy, undefined)
    assert.equal(msg.params.approvalsReviewer, undefined)
  }
})

test('inbound door serves auth-gated /health, /models (including hidden), and symmetric /open', async (t) => {
  const fx = await makeDoor(t, { requireExplicitModel: true })
  assert.equal((await fx.call('/health', { token: '' })).status, 401)
  const health = await fx.call('/health')
  assert.equal(health.body.ok, true)
  assert.equal(health.body.requireExplicitModel, true)
  assert.deepEqual(health.body.capabilities, ['models', 'auto-start'])

  const models = await fx.call('/models')
  assert.equal(models.body.ok, true)
  assert.equal(models.body.complete, true)
  assert.ok(models.body.models.some((m) => m.id === 'gpt-6-luna'))
  assert.ok(models.body.models.some((m) => m.id === 'hidden-model'))

  // Missing model refused when requireExplicitModel is true.
  const refused = await fx.call('/open', {
    method: 'POST',
    body: { cwd: fx.root, cycle: 'demo', node: fx.node, prompt: 'arbitrary prompt text' },
  })
  assert.equal(refused.body.ok, false)
  assert.equal(refused.body.code, 'model_required')

  // Valid request opens directly without Core dispatching inode peeking, prompt regex, or broadcast gate.
  const opened = await fx.call('/open', {
    method: 'POST',
    body: { cwd: fx.root, cycle: 'demo', node: fx.node, prompt: 'arbitrary prompt text', model: 'gpt-6-luna' },
  })
  assert.equal(opened.body.ok, true, JSON.stringify(opened.body))
  assert.ok(opened.body.sessionId)
  assert.equal(opened.body.turnId, 'turn-1')
  const note = JSON.parse(readFileSync(join(fx.root, '.superworker', 'meta', 'sessions', `${fx.node}.json`), 'utf8'))
  assert.equal(note.run[0].session, opened.body.sessionId)
  assert.equal(note.run[0].host, 'codex')
})

test('inbound door allows omitted model/effort when requireExplicitModel is false', async (t) => {
  const fx = await makeDoor(t, { requireExplicitModel: false })
  const health = await fx.call('/health')
  assert.equal(health.body.requireExplicitModel, false)
  const opened = await fx.call('/open', {
    method: 'POST',
    body: { cwd: fx.root, prompt: 'run with defaults' },
  })
  assert.equal(opened.body.ok, true, JSON.stringify(opened.body))
  assert.ok(opened.body.sessionId)
})

test('inbound door resolves a linked git worktree cwd to its main repo ledger', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-codex-door-wt-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const mainRoot = join(base, 'main')
  const wtRoot = join(base, 'wt')
  const homeDir = join(base, 'home')
  const doorsDir = join(base, 'doors')
  const codexHome = join(homeDir, '.codex')
  mkdirSync(join(mainRoot, '.git', 'worktrees', 'wt'), { recursive: true })
  mkdirSync(wtRoot, { recursive: true })
  writeFileSync(join(wtRoot, '.git'), `gitdir: ${join(mainRoot, '.git', 'worktrees', 'wt')}\n`)
  const { alphaId: node } = await createSampleWorkspace({
    root: mainRoot, homeDir, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), claimed: false,
  })
  const desktop = createFakeAppServer({
    codexHome,
    projects: [fakeProject({ id: 'p1', name: 'Main', roots: [mainRoot] })],
    models: [fakeModel({ id: 'gpt-6-luna', efforts: ['low'] })],
  })
  const connect = () => connectDesktopSession({
    transport: desktop.createTransport({ kind: 'proxy', shared: true }),
    clientName: 'door-wt-test',
    expectedCodexHome: codexHome,
  })
  const seen = []
  const launchId = 'door-wt-1'
  const door = await startCodexDoor({
    installation: { stateRoot: base, codexHome, exe: process.execPath },
    launchId,
    epoch: () => 'live',
    homeDir,
    doorsDir,
    requireExplicitModel: false,
    connect: async () => ({ ok: true, identity: { launchId }, check: () => ({ ok: true }), session: await connect() }),
    executorFor: (opts) => { seen.push({ workspaceRoot: opts.workspaceRoot, threadCwd: opts.threadCwd }); return createDesktopExecutor({ ...opts, connect }) },
  })
  t.after(() => door.close())
  const recordFile = readdirSync(doorsDir).find((f) => f.startsWith('codex-'))
  const record = JSON.parse(readFileSync(join(doorsDir, recordFile), 'utf8'))
  const res = await fetch(`http://127.0.0.1:${record.port}/open`, {
    method: 'POST',
    headers: { authorization: `Bearer ${record.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: wtRoot, cycle: 'demo', node, prompt: 'worktree task' }),
  })
  const body = await res.json()
  assert.equal(body.ok, true, JSON.stringify(body))
  assert.deepEqual(seen, [{ workspaceRoot: mainRoot, threadCwd: wtRoot }])
})
