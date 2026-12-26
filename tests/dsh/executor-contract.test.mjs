// The executor face the pipeline consumes, plus the packaging-independence proof: the drill
// receipt, the host guard, the three outcome words (opened / refused / unknown) and the audit clue
// an unknown outcome must keep — and the module tree importing Node builtins and its own relative
// files only, so the packaged adapter carries no repo dependency outside its own directory.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDshDispatch, createDshExecutor, defaultDshDeps } from '../../mcp/dsh/dsh-dispatch.mjs'
import { createRelayExecutor } from '../../mcp/relay-executor.mjs'
import { CycleAdvanceError } from '../../mcp/cycle-advance.mjs'
import { createDshDoorDouble, doorRecord, writeDoorFile } from './helpers/door-double.mjs'

const MODULE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'mcp', 'dsh')

async function rig(t, { audit = true, capabilities } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sw-dsh-executor-'))
  const workspace = join(root, 'ws')
  mkdirSync(join(workspace, '.superworker'), { recursive: true })
  const legacy = join(root, 'legacy')
  const door = createDshDoorDouble({ capabilities })
  const port = await door.listen()
  await writeDoorFile(legacy, doorRecord({ spelling: 'legacy', pid: process.pid, port, token: door.token }))
  const auditFile = join(root, 'audit.jsonl')
  const deps = defaultDshDeps()
  const options = { env: { SW_DSH_DOORS_DIR: legacy }, homeDir: root, healthTimeoutMs: 1000, modelsTimeoutMs: 1000, openTimeoutMs: 500, ...(audit ? { auditFile } : {}) }
  const executor = createDshExecutor(deps, { ...options, workspaceRoot: workspace })
  const bare = createDshExecutor(deps, options)
  t.after(() => {
    door.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, workspace, door, executor, bare, auditFile, options }
}

test('the drill answers without opening: dryRun in, a receipt that names the drill, no session, no request', async (t) => {
  const { door, executor } = await rig(t)
  const receipt = await executor.dispatch({ cycle: 'demo', node: 'alpha', role: 'execute', prompt: 'plan only', dryRun: true, model: 'deepseek/deepseek-chat' })
  assert.deepEqual(receipt, { drill: true, host: 'dsh' })
  assert.equal(door.state.healthCount, 0, 'the drill never probes')
  assert.equal(door.state.openCount, 0, 'the drill never opens')
})

test('the host guard: a request naming another host is refused here, never re-targeted', async (t) => {
  const { door, executor } = await rig(t)
  await assert.rejects(
    () => executor.dispatch({ prompt: 'x', host: 'antigravity' }),
    (error) => {
      assert.match(error.message, /dsh-dispatch-refused host-mismatch/)
      assert.match(error.message, /antigravity/)
      return true
    },
  )
  assert.equal(door.state.healthCount, 0)
  assert.equal(door.state.openCount, 0)
})

test('a successful dispatch answers the engine contract receipt: the one session and the dsh host word', async (t) => {
  const { door, executor, workspace } = await rig(t)
  const receipt = await executor.dispatch({ cycle: 'demo', node: 'alpha', role: 'execute', prompt: 'the full pipeline task', model: 'deepseek/deepseek-chat', effort: 'medium' })
  assert.equal(receipt.host, 'dsh')
  assert.match(receipt.sessionId, /^session-/)
  assert.equal(door.state.mintedCount, 1)
  assert.equal(door.state.opens[0].cwd, workspace, 'the executor serves its pinned workspace root')
  assert.equal(door.state.opens[0].prompt, 'the full pipeline task')
  assert.equal('executionMode' in door.state.opens[0], false)
})

test('DSH refuses a cycle wave at a legacy door before POST but keeps native single-node dispatch', async (t) => {
  const { door, executor } = await rig(t)
  const router = createRelayExecutor({ dsh: executor })
  const request = { host: 'dsh', model: 'deepseek/deepseek-chat', prompt: 'test node' }
  await assert.rejects(router.dispatch(request), { kind: 'refused', code: 'manual-handoff' })
  assert.equal(door.state.openCount, 0)
  assert.equal(executor.adapter.auditTrail()[0].code, 'manual-handoff')
  await executor.dispatch(request)
  assert.equal(door.state.openCount, 1)
  assert.equal('executionMode' in door.state.opens[0], false)
})

test('DSH checks the grant after catalog lookup and sends execute-only only on a live grant', async (t) => {
  const { door, executor } = await rig(t, { capabilities: ['models', 'execute-only-v1'] })
  const router = createRelayExecutor({ dsh: executor })
  const request = { host: 'dsh', model: 'deepseek/deepseek-chat', prompt: 'test node' }
  const stopped = new CycleAdvanceError('refused', 'grant-revoked', 'stop')
  await assert.rejects(router.dispatch({
    ...request,
    assertDispatchAllowed() {
      assert.equal(door.state.modelsCount, 1)
      throw stopped
    },
  }), error => error === stopped)
  assert.equal(door.state.openCount, 0)
  assert.equal(executor.adapter.auditTrail()[0].outcome, 'not-dispatched')
  assert.equal(executor.adapter.auditTrail()[0].code, 'grant-revoked')
  await router.dispatch(request)
  assert.equal(door.state.openCount, 1)
  assert.equal(door.state.opens[0].executionMode, 'execute-only-v1')
})

test('a refused dispatch throws dsh-dispatch-refused with the door word — the engine reads a throw as nothing opened, and nothing was', async (t) => {
  const { door, executor } = await rig(t)
  door.setBehavior('refuse-envelope', 'open_failed')
  await assert.rejects(
    () => executor.dispatch({ prompt: 'x', model: 'deepseek/deepseek-chat' }),
    (error) => {
      assert.match(error.message, /dsh-dispatch-refused door-refused/)
      assert.match(error.message, /open_failed/)
      return true
    },
  )
})

test('a selection the door requires throws model-required before anything is sent', async (t) => {
  const { door, executor } = await rig(t)
  await assert.rejects(
    () => executor.dispatch({ prompt: 'x' }),
    (error) => {
      assert.match(error.message, /dsh-dispatch-refused model-required/)
      return true
    },
  )
  assert.equal(door.state.openCount, 0)
  assert.equal(door.state.mintedCount, 0)
})

test('an unknown outcome throws dsh-dispatch-unknown naming the dispatch id and the audit file, minting once and never again', async (t) => {
  const { door, executor, workspace, auditFile } = await rig(t)
  door.setBehavior('accept-hang')
  await assert.rejects(
    () => executor.dispatch({ cycle: 'demo', node: 'alpha', prompt: 'the task', model: 'deepseek/deepseek-chat' }),
    (error) => {
      assert.match(error.message, /dsh-dispatch-unknown/)
      assert.match(error.message, /do not re-dispatch/i)
      assert.ok(error.message.includes(auditFile), 'the error names the audit file the clue lives in')
      assert.ok(!error.message.includes(door.token), 'no credential in the error')
      return true
    },
  )
  assert.equal(door.state.mintedCount, 1, 'one minted session behind the lost receipt')
  assert.equal(door.state.openCount, 1, 'the adapter never sent a second open')
  const line = JSON.parse(readFileSync(auditFile, 'utf8').trim())
  assert.equal(line.outcome, 'unknown')
  assert.equal(line.request.node, 'alpha')
  assert.equal(line.door.port, door.state.port)
  assert.ok(!JSON.stringify(line).includes(door.token))
})

test('an executor without a pinned workspace root refuses its own construction contract', async (t) => {
  const { bare } = await rig(t, { audit: false })
  await assert.rejects(
    () => bare.dispatch({ prompt: 'x' }),
    (error) => {
      assert.match(error.message, /dsh-dispatch-refused workspace-root-missing/)
      return true
    },
  )
})

test('the adapter face rides beside the executor face: probe, preflight and the in-memory trail answer through it', async (t) => {
  const { executor, workspace, door } = await rig(t)
  const probe = await executor.adapter.probe()
  assert.equal(probe.ok, true)
  const pre = await executor.adapter.preflight({ cwd: workspace, model: 'deepseek/deepseek-chat' })
  assert.equal(pre.wouldOpen, true)
  const opened = await executor.dispatch({ prompt: 'x', model: 'deepseek/deepseek-chat' })
  assert.equal(opened.host, 'dsh')
  const trail = executor.adapter.auditTrail()
  assert.equal(trail.length, 1)
  assert.equal(trail[0].outcome, 'opened')
  assert.equal(door.state.mintedCount, 1)
})

test('packaging independence: the mcp/dsh module tree imports Node builtins and its own relative files only', () => {
  const files = readdirSync(MODULE_DIR).filter((name) => name.endsWith('.mjs'))
  assert.ok(files.includes('dsh-dispatch.mjs') && files.includes('door-record.mjs') && files.includes('loopback-door.mjs'))
  for (const name of files) {
    const text = readFileSync(join(MODULE_DIR, name), 'utf8')
    const specifiers = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
    assert.ok(specifiers.length > 0, `${name} carries imports`)
    for (const specifier of specifiers) {
      const insideDshDir = specifier.startsWith('./') && !specifier.includes('..')
      assert.ok(specifier.startsWith('node:') || insideDshDir, `${name} imports only node: builtins or files inside mcp/dsh, not ${specifier}`)
    }
    assert.ok(!text.includes('child_process'), `${name} never spawns a child process`)
    assert.ok(!/[A-Za-z]:\\|node_modules|vendor|scripts\//.test(text), `${name} names no outside repo location`)
  }
})

test('runtime isolation: with the environment pinned to temp, the full probe-open path runs on no repo path', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sw-dsh-runtime-iso-'))
  const workspace = join(root, 'ws')
  mkdirSync(join(workspace, '.superworker'), { recursive: true })
  const door = createDshDoorDouble({})
  const port = await door.listen()
  await writeDoorFile(join(root, 'unified'), doorRecord({ spelling: 'unified', pid: process.pid, port, token: door.token }))
  const adapter = createDshDispatch(defaultDshDeps(), {
    env: { SW_DOORS_DIR: join(root, 'unified'), SW_DSH_DOORS_DIR: join(root, 'empty-legacy') },
    homeDir: root,
    auditFile: join(root, 'audit.jsonl'),
  })
  t.after(() => {
    door.close()
    rmSync(root, { recursive: true, force: true })
  })
  const verdict = await adapter.dispatch({ cwd: workspace, prompt: 'isolated task', model: 'deepseek/deepseek-chat', effort: 'low' })
  assert.equal(verdict.outcome, 'opened')
  assert.equal(door.state.mintedCount, 1)
  assert.equal(verdict.receipt.settled, false)
})
