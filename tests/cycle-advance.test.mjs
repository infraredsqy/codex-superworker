import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostExecutor } from '../mcp/cycle-advance.mjs'
import { connectDesktopSession } from '../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeModel, fakeProject } from './desktop/helpers/fake-app-server.mjs'
import { createSampleWorkspace, loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

test('createHostExecutor routes codex dispatches cleanly and records meta/sessions/<node>.json', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-host-exec-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'repo')
  const homeDir = join(base, 'home')
  const codexHome = join(homeDir, '.codex')
  mkdirSync(join(root, '.git'), { recursive: true })
  const { alphaId: node } = await createSampleWorkspace({
    root, homeDir, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), claimed: true,
  })
  const engine = await loadEngine(VENDOR_ROOT)
  const app = createFakeAppServer({
    codexHome,
    projects: [fakeProject({ id: 'p1', name: 'Repo', roots: [root] })],
    models: [fakeModel({ id: 'gpt-6-luna', efforts: ['low', 'high'] })],
  })
  const executor = createHostExecutor({
    engine, root, threadCwd: root, vendorRoot: VENDOR_ROOT,
    pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir,
    desktop: {
      connect: () => connectDesktopSession({
        transport: app.createTransport({ kind: 'proxy', shared: true }),
        clientName: 'host-exec-test',
        expectedCodexHome: codexHome,
      }),
    },
  })
  const receipt = await executor.dispatch({ cycle: 'demo', node, prompt: 'run\n' })
  assert.equal(receipt.host, 'codex')
  assert.ok(receipt.sessionId)
  const note = JSON.parse(readFileSync(join(root, '.superworker', 'meta', 'sessions', `${node}.json`), 'utf8'))
  assert.equal(note.run[0].session, receipt.sessionId)
  assert.equal(note.run[0].host, 'codex')
})
