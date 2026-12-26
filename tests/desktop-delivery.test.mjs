import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDesktopExecutor } from '../mcp/desktop/executor.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeModel, fakeProject, fakeSkill } from './desktop/helpers/fake-app-server.mjs'

function makeFixture(t, { withSkill = true, shared = true, models = [fakeModel({ id: 'gpt-6-luna', efforts: ['low', 'high'] })] } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-desktop-exec-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'repo')
  const home = join(base, 'home')
  const codexHome = join(home, '.codex')
  const skillPath = join(base, 'SKILL.md')
  writeFileSync(skillPath, '---\nname: sw-conduct\n---\n\nfixture\n')
  const server = createFakeAppServer({
    codexHome,
    projects: [fakeProject({ id: 'proj-1', name: 'Repo', roots: [root] })],
    models,
    skillsByCwd: withSkill ? {
      [root]: [fakeSkill({ name: 'codex-superworker:sw-conduct', pluginId: 'codex-superworker@superworker-local', path: skillPath })],
    } : {},
  })
  const git = join(root, '.git')
  writeFileSync(join(base, 'dummy'), '')
  return {
    base, root, codexHome, server,
    async setupDirs() {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(git, { recursive: true })
    },
    connect: () => connectDesktopSession({
      transport: server.createTransport({ kind: shared ? 'proxy' : 'stdio', shared }),
      clientName: 'desktop-exec-test',
      expectedCodexHome: codexHome,
    }),
  }
}

test('desktop executor starts a turn with explicit model/effort, no delivery token, no shadow ledger, and no broadcast wait', async (t) => {
  const fx = makeFixture(t)
  await fx.setupDirs()
  const executor = createDesktopExecutor({ workspaceRoot: fx.root, connect: fx.connect })
  const receipt = await executor.dispatch({
    host: 'codex', cycle: 'c1', node: 'n1', prompt: '/sw-conduct n1 [pipeline]\n',
    model: 'gpt-6-luna', effort: 'high',
  })
  assert.equal(receipt.host, 'codex')
  assert.ok(receipt.sessionId)
  assert.equal(receipt.turnId, 'turn-1')
  assert.equal(existsSync(join(fx.root, '.superworker', 'meta', 'desktop-delivery')), false)
  const sent = fx.server.server.received.find((m) => m.method === 'turn/start')
  assert.equal(sent.params.model, 'gpt-6-luna')
  assert.equal(sent.params.effort, 'high')
  const text = JSON.stringify(sent.params.input)
  assert.doesNotMatch(text, /delivery token/)
  assert.doesNotMatch(text, /Never advance/)
  assert.match(text, /codex-superworker:sw-conduct/)
  // No post-create confirmIdle polling RPCs (thread/read, thread/turns/list, thread/queue/list, thread/goal/get).
  assert.equal(fx.server.server.received.some((m) => m.method === 'thread/queue/list'), false)
  assert.equal(fx.server.server.received.some((m) => m.method === 'thread/goal/get'), false)
})

test('desktop executor supports omitted model/effort (default inheritance), optional effort, and missing skill', async (t) => {
  const fx = makeFixture(t, { withSkill: false })
  await fx.setupDirs()
  const executor = createDesktopExecutor({ workspaceRoot: fx.root, connect: fx.connect })
  const r1 = await executor.dispatch({ host: 'codex', cycle: 'c1', node: 'n1', prompt: 'run n1\n' })
  assert.equal(r1.host, 'codex')
  const t1 = fx.server.server.received.find((m) => m.method === 'thread/start')
  assert.equal(t1.params.model, undefined)
  assert.equal(t1.params.config, undefined)
  assert.equal(fx.server.server.received.some((m) => m.method === 'thread/settings/update'), false)

  const r2 = await executor.dispatch({ host: 'codex', cycle: 'c1', node: 'n2', prompt: 'run n2\n', model: 'gpt-6-luna' })
  assert.equal(r2.host, 'codex')
  const t2 = fx.server.server.received.filter((m) => m.method === 'thread/start')[1]
  assert.equal(t2.params.model, 'gpt-6-luna')
  assert.equal(t2.params.config, undefined)
})

test('desktop executor refuses non-shared connections and orphan effort without creating a thread', async (t) => {
  const fx = makeFixture(t, { shared: false })
  await fx.setupDirs()
  const executor = createDesktopExecutor({ workspaceRoot: fx.root, connect: fx.connect })
  await assert.rejects(
    () => executor.dispatch({ host: 'codex', cycle: 'c1', node: 'n1', prompt: 'hello' }),
    /not-shared/,
  )
  await assert.rejects(
    () => executor.dispatch({ host: 'codex', cycle: 'c1', node: 'n1', prompt: 'hello', effort: 'high' }),
    /selection-invalid/,
  )
  assert.equal(fx.server.server.threads.size, 0)
})
