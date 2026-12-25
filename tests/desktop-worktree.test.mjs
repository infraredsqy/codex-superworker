// Real linked Git checkouts sharing one ledger, with an in-memory desktop and no model calls.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { readDeliveryRecord } from '../mcp/desktop/executor.mjs'
import { createFakeAppServer, fakeModel, fakeProject, fakeSkill } from './desktop/helpers/fake-app-server.mjs'
import { createSampleWorkspace } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

test('desktop dispatch keeps the selected checkout separate from the main ledger across calls', async t => {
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
    skillsByCwd: { [first]: [fakeSkill({
      name: 'codex-superworker:sw-conduct', pluginId: 'codex-superworker@superworker-local', path: skill,
    })] },
  })
  const handler = createMcpHandler({
    homeDir, language: 'zh',
    desktop: { connect: async () => connectDesktopSession({
      transport: app.createTransport(), clientName: 'linked-checkout-test', expectedCodexHome: codexHome,
    }) },
  })
  const call = async (cwd, word, args, payload = {}, refusal) => {
    const response = await handler({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'superworker', arguments: { cwd, word, args, ...payload } },
    })
    const result = response.result
    const text = result.content[0].text
    assert.equal(result.isError === true, Boolean(refusal), text)
    if (refusal) assert.match(text, refusal)
    return text
  }
  await call(root, 'config', ['set', 'host', 'codex', '--node', node])
  await call(root, 'config', ['set', 'model', model, '--host', 'codex', '--effort', 'low', '--node', node])
  await call(root, 'hold', [node, '--cycle', 'demo'])
  const authorization = { authorize: { node } }
  const dispatch = (dir, visible = false, refusal) => call(dir, 'dispatch',
    ['demo', '--json', ...(visible ? ['--visible'] : [])], authorization, refusal)

  // A stale checkout with a registration pointing to its sibling must not claim the node.
  const gitFile = join(git('-C', first, 'rev-parse', '--absolute-git-dir').toString().trim(), 'gitdir')
  const own = readFileSync(gitFile)
  const sibling = join(second, '.git')
  writeFileSync(gitFile, sibling)
  await dispatch(first, false, /workspace-association/)
  writeFileSync(gitFile, own)
  // A failed request in the main checkout must not bind the next request to that cwd.
  await dispatch(root, false, /skill/)
  assert.equal(app.server.threads.size, 0)
  const { thread_id: id } = JSON.parse(await dispatch(first))
  assert.equal(app.threadState(id).cwd, first)
  const record = readDeliveryRecord(root, node)
  assert.equal(record.workspaceRoot, root)
  assert.equal(record.threadCwd, first)
  assert.equal(existsSync(join(first, '.superworker')), false)

  for (const dir of [root, second]) await dispatch(dir, true, /workspace-mismatch/)
  writeFileSync(gitFile, sibling)
  await dispatch(first, true, /workspace-association/)
  writeFileSync(gitFile, own)
  assert.equal(app.threadState(id).turns.length, 0)
  assert.equal(JSON.parse(await dispatch(first, true)).action, 'sent')
  const turns = app.threadState(id).turns
  assert.equal(turns.length, 1)
  const token = /delivery token: ([0-9a-f]{48})/.exec(JSON.stringify(turns[0].input))[1]
  const delivery = { delivery: { token } }
  await call(first, 'handoff', ['demo', node, 'completed', '-s', 'fixture done', '-o',
    '{"deliverable":"fixture","acceptance":"verified","touched":"fixture"}'], delivery)
  await call(first, 'settle', [node, '--json'], delivery)
  assert.equal(readDeliveryRecord(root, node).settled, true)
  assert.equal(existsSync(join(first, '.superworker')), false)
})
