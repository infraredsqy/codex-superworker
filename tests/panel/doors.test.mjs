import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHostExecutor } from '../../mcp/cycle-advance.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { panelDoor } from '../../mcp/panel/doors.mjs'
import { createFakeAppServer, fakeModel, fakeProject, fakeSkill } from '../desktop/helpers/fake-app-server.mjs'
import { saveChoice } from '../desktop/helpers/permission-state.mjs'
import { createSampleWorkspace, loadEngine, snapshotTree } from '../helpers/sample.mjs'
import { VENDOR_ROOT } from '../helpers/upstream.mjs'

const landed = { ok: true, text: '' }

async function fixture(t, { worktree = false, claimed = true, recordless = false, withSkills = true } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sw-panel-doors-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(base, 'main')
  const homeDir = join(base, 'home')
  const codexHome = join(homeDir, '.codex')
  const pluginsDir = join(VENDOR_ROOT, 'plugins')
  mkdirSync(root, { recursive: true })
  const sample = recordless ? null : await createSampleWorkspace({ root, homeDir, coreDir: VENDOR_ROOT, pluginsDir, claimed })
  const threadCwd = worktree ? join(base, 'picked worktree') : root
  if (worktree) {
    const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' })
    git('init')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'Fixture')
    git('worktree', 'add', '--detach', threadCwd, 'HEAD')
  }

  const skills = withSkills ? ['sw-route', 'sw-conduct'].map(skill => {
    const path = join(base, `${skill}.md`)
    writeFileSync(path, `Fixture ${skill}`)
    return fakeSkill({ name: `codex-superworker:${skill}`, path })
  }) : []
  const app = createFakeAppServer({
    codexHome,
    projects: [
      fakeProject({ id: 'project', roots: [root] }),
      ...(worktree ? [fakeProject({ id: 'checkout', roots: [threadCwd] })] : []),
    ],
    models: [fakeModel({ id: 'fixture-model', efforts: ['low', 'high'] })],
    skillsByCwd: { [threadCwd]: skills },
  })
  const desktop = {
    connect: ({ grants }) => connectDesktopSession({
      transport: app.createTransport({ kind: 'proxy', shared: true }),
      clientName: 'panel-doors-test',
      expectedCodexHome: codexHome,
      grants,
    }),
  }
  const engine = await loadEngine(VENDOR_ROOT)
  const executor = createHostExecutor({ engine, root, threadCwd, vendorRoot: VENDOR_ROOT, pluginsDir, homeDir, desktop })
  const io = { root, packageRoot: VENDOR_ROOT, pluginsDir, homeDir, drivingHost: 'codex', executor }
  return {
    ...sample, root, threadCwd, codexHome, app, engine,
    notes: engine.open(root, io).sessions,
    call: (action, ...args) => panelDoor({ engine, io, threadCwd, desktop, action, args }),
    core: async argv => {
      const answer = await engine.answer(argv, io)
      assert.equal(answer.code, 0, answer.stderr)
    },
    requests: method => app.server.received.filter(request => request.method === method).map(request => request.params),
  }
}

test('the node door opens one configured session in the selected worktree and notes it on the main ledger', async t => {
  const fx = await fixture(t, { worktree: true, claimed: false })
  const { cycleId, alphaId } = fx
  await fx.core(['config', 'set', 'model', 'fixture-model', '--host', 'codex', '--effort', 'high', '--node', alphaId])
  await fx.core(['hold', alphaId, '--cycle', cycleId])
  const open = () => fx.call('openNodeSession', cycleId, alphaId)
  assert.deepEqual(await Promise.all([open(), open()]), [landed, landed])
  assert.equal(fx.app.server.threads.size, 1)
  const [turn] = fx.requests('turn/start')
  assert.equal(turn.model, 'fixture-model')
  assert.equal(turn.effort, 'high')
  assert.match(turn.input[0].text, new RegExp(`/sw-conduct ${alphaId}`))
  assert.equal(fx.app.threadState(turn.threadId).cwd, fx.threadCwd)
  assert.equal(fx.requests('thread/start')[0].projectId, 'checkout')
  assert.equal(existsSync(join(fx.threadCwd, '.superworker')), false)
  const notes = await fx.notes.show(alphaId)
  assert.equal(notes.run[0].session, turn.threadId)
  assert.equal(notes.run[0].host, 'codex')
})

test('advance exposes a lost first-turn receipt, retry recovers through Core, and a parked advance stays quiet', async t => {
  const fx = await fixture(t, { claimed: false })
  fx.app.server.dropMethods.add('turn/start')
  const failed = await fx.call('advanceCycle', fx.cycleId)
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'dispatch-refused')
  assert.match(failed.detail, /desktop-dispatch-refused/)
  assert.equal(fx.requests('turn/start').length, 1)
  const faults = Object.values(await fx.engine.readRelayFaults(fx.root))
  assert.equal(faults.length, 1)
  assert.equal(faults[0].source, 'advance')
  assert.equal(faults[0].count, 1)

  const node = faults[0].node
  fx.app.server.dropMethods.delete('turn/start')
  assert.deepEqual(await fx.call('retryNode', fx.cycleId, node), landed)
  assert.deepEqual(await fx.call('advanceCycle', fx.cycleId), landed)
  assert.equal(fx.requests('turn/start').length, 2)
  assert.deepEqual(await fx.engine.readRelayFaults(fx.root), {})
  assert.equal((await fx.notes.show(node)).run[0].session, 'thread-2')

  const badRetry = await fx.call('retryNode', fx.cycleId, node === fx.alphaId ? fx.betaId : fx.alphaId)
  assert.equal(badRetry.ok, false)
  assert.match(badRetry.detail, /holding/)
  assert.equal(fx.requests('turn/start').length, 2)
})

test('explicit retry replaces a started claim while preserving the old session note', async t => {
  const fx = await fixture(t, { claimed: false })
  const { cycleId, alphaId } = fx
  await fx.core(['hold', alphaId, '--cycle', cycleId])
  assert.deepEqual(await fx.call('openNodeSession', cycleId, alphaId), landed)
  await fx.engine.recordRelayFault(fx.root, {
    node: alphaId, cycle: cycleId, code: 'dispatch-failed', detail: 'fixture failure', source: 'relay', host: 'codex',
  })

  assert.deepEqual(await fx.call('retryNode', cycleId, alphaId), landed)
  assert.deepEqual(new Set((await fx.notes.show(alphaId)).run.map(note => note.session)), new Set(['thread-1', 'thread-2']))
  assert.deepEqual(await fx.engine.readRelayFaults(fx.root), {})
  assert.equal(fx.requests('thread/read').length, 0)
  assert.equal(fx.requests('turn/interrupt').length, 0)
  assert.deepEqual(await fx.call('openNodeSession', cycleId, alphaId), landed)
  assert.equal(fx.requests('turn/start').length, 2)
})

test('consultations open a planning chat using the selected checkout, the native defaults, and the intended first turn', async t => {
  const fx = await fixture(t, { worktree: true })
  saveChoice(fx.codexHome, { mode: 'auto' })
  const before = snapshotTree(join(fx.root, '.superworker'))
  const consults = [
    ['consultMigration', fx.engine.CONSULT_PROMPT, 'sw-route'],
    ['consultRoute', '/sw-route', 'sw-route'],
    ['consultConduct', '/sw-conduct', 'sw-conduct'],
    ['consultUnassigned', fx.engine.UNASSIGNED_PROMPT],
    ['consultInit', '/sw-route', 'sw-route'],
  ]
  for (const [action] of consults) assert.deepEqual(await fx.call(action), landed)
  assert.deepEqual(snapshotTree(join(fx.root, '.superworker')), before)
  assert.equal(existsSync(join(fx.threadCwd, '.superworker')), false)

  const starts = fx.requests('thread/start')
  const turns = fx.requests('turn/start')
  assert.equal(starts.length, consults.length)
  assert.equal(turns.length, consults.length)
  for (const [index, [, prompt, skill]] of consults.entries()) {
    const thread = starts[index]
    assert.equal(thread.cwd, fx.threadCwd)
    assert.equal(thread.projectId, 'checkout')
    assert.equal(thread.permissions, ':workspace')
    assert.equal(thread.approvalPolicy, 'on-request')
    for (const key of ['model', 'modelProvider', 'config', 'allowProviderModelFallback']) {
      assert.equal(Object.hasOwn(thread, key), false, key)
    }
    const turn = turns[index]
    assert.equal(turn.input[0].text, prompt)
    assert.equal(turn.input.length, skill === undefined ? 1 : 2)
    assert.equal(turn.input[1]?.name, skill === undefined ? undefined : `codex-superworker:${skill}`)
    assert.equal(turn.model, undefined)
    assert.equal(turn.effort, undefined)
  }
  assert.equal(fx.requests('model/list').length, 0)
  assert.equal(fx.requests('thread/settings/update').length, 0)
})

test('init opens without a ledger, and a missing planning skill returns an actionable refusal', async t => {
  const init = await fixture(t, { recordless: true })
  assert.deepEqual(await init.call('consultInit'), landed)
  assert.equal(existsSync(join(init.root, '.superworker')), false)

  const unavailable = await fixture(t, { recordless: true, withSkills: false })
  const failed = await unavailable.call('consultInit')
  assert.equal(failed.code, 'open-failed')
  assert.match(failed.detail, /skill-mismatch.*codex-superworker:sw-route/)
  assert.equal(unavailable.requests('thread/start').length, 0)
})
