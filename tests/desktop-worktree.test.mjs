// Real linked Git checkouts sharing one ledger, with an in-memory desktop and no model calls.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeModel, fakeProject, fakeSkill } from './desktop/helpers/fake-app-server.mjs'
import { createSampleWorkspace } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

test('desktop dispatch keeps the selected checkout separate from the main ledger across calls', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-linked-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'main')
  const homeDir = join(base, 'home')
  const first = join(base, 'first checkout')
  const second = join(base, 'second')
  const { alphaId: node } = await createSampleWorkspace({
    root, homeDir, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), claimed: false,
  })
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' })
  git('init')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture')
  for (const dir of [first, second]) git('worktree', 'add', '--detach', dir, 'HEAD')

  const skill = join(base, 'SKILL.md')
  writeFileSync(skill, 'Fixture conductor')
  const model = 'gpt-fixture'
  const codexHome = join(homeDir, '.codex')
  const app = createFakeAppServer({
    codexHome,
    projects: [fakeProject({ id: 'repo', name: 'Main project', roots: [root] })],
    models: [fakeModel({ id: model })],
    skillsByCwd: {
      [first]: [fakeSkill({
        name: 'codex-superworker:sw-conduct', pluginId: 'codex-superworker@superworker-local', path: skill,
      })],
    },
  })
  const handler = createMcpHandler({
    homeDir, language: 'zh',
    desktop: {
      connect: async () => connectDesktopSession({
        transport: app.createTransport({ kind: 'proxy', shared: true }),
        clientName: 'linked-checkout-test',
        expectedCodexHome: codexHome,
      }),
    },
  })
  const call = async (cwd, word, args, shouldFail = false) => {
    const response = await handler({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'superworker', arguments: { cwd, word, args } },
    })
    const result = response.result
    const text = result.content[0].text
    assert.equal(result.isError === true, shouldFail, text)
    return text
  }
  await call(root, 'config', ['set', 'host', 'codex', '--node', node])
  await call(root, 'config', ['set', 'model', model, '--host', 'codex', '--effort', 'low', '--node', node])
  await call(root, 'hold', [node, '--cycle', 'demo'])

  const opened = JSON.parse(await call(first, 'dispatch', ['demo', '--json']))
  const id = opened.spawned
  assert.equal(app.threadState(id).cwd, first)
  assert.equal(existsSync(join(first, '.superworker')), false)
  assert.equal(existsSync(join(root, '.superworker', 'meta', 'desktop-delivery')), false)

  // Calling dispatch again from any checkout is refused via Core's started marker.
  for (const dir of [root, second, first]) {
    const again = await call(dir, 'dispatch', ['demo', '--json'], true)
    assert.match(again, /already had its session started/)
  }
  assert.equal(app.server.threads.size, 1)

  await call(first, 'handoff', ['demo', node, 'completed', '-s', 'fixture done', '-o',
    '{"deliverable":"fixture","acceptance":"verified","touched":"fixture"}'])
  await call(first, 'settle', [node, '--json'])
  assert.equal(existsSync(join(first, '.superworker')), false)
})
