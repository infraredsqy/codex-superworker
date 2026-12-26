/**
 * Isolated contract tests for mcp/cycle-advance.mjs (no real hosts, no real desktop, no real
 * models, hidden-window forked child processes against temp ledgers and in-process doubles).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { advanceCore } from '../mcp/cycle-advance.mjs'
import { loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

const DSH_MODEL = 'deepseek/deepseek-chat'

if (process.argv[2] === '--worker') {
  const [, , , root, cycle, mode, logFile] = process.argv
  const engine = await loadEngine(VENDOR_ROOT)
  const executor = {
    async dispatch(request) {
      appendFileSync(logFile, JSON.stringify({ pid: process.pid, node: request.node, host: request.host, model: request.model, at: Date.now() }) + '\n')
      if (mode === 'crash-after-send') {
        process.exit(43)
      }
      // Small delay so overlapping processes truly contend across the executor boundary.
      await new Promise((r) => setTimeout(r, 40))
      return { host: request.host, sessionId: `sess-${process.pid}-${request.node.slice(0, 8)}` }
    },
  }
  const ready = once(process, 'message')
  process.send('ready')
  await ready
  const outcome = await advanceCore({
    engine, root, cycle, routes:{ dsh:executor }, probe:{},
    vendorRoot: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'),
    homeDir: join(root, '.home'), language:'zh',
  })
  await new Promise(resolve => process.send(outcome, resolve))
  process.exit(0)
}

function makeWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'sw-cyc-adv-'))
  const homeDir = join(root, '.home')
  mkdirSync(homeDir, { recursive: true })
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* best effort */ }
  })
  return { root, homeDir }
}

async function runEngine(engine, argv, root, homeDir) {
  const result = await engine.answer(argv, {
    root,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    packageRoot: VENDOR_ROOT,
    homeDir,
    drivingHost: 'codex',
    language: 'zh',
    readInput: () => Promise.reject(new Error('no stdin in test')),
  })
  assert.equal(result.code, 0, `engine failed (${result.code}): ${argv.join(' ')}\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

function parseNodeId(stdout) {
  const match = /Node created: ([0-9a-f-]{36})/.exec(stdout)
  assert.notEqual(match, null, `expected node id in stdout: ${stdout}`)
  return match[1]
}

async function initCycle(engine, root, homeDir, { cycle = 'demo-cycle', parallel = 2, whenShelved = 'stop', specs = [] } = {}) {
  await runEngine(engine, ['init', '--no-own-repo'], root, homeDir)
  await runEngine(engine, ['cycle', 'create', cycle, '--title', 'Demo Cycle'], root, homeDir)
  await runEngine(engine, ['config', 'set', 'parallel', String(parallel), '--cycle', cycle], root, homeDir)
  await runEngine(engine, ['config', 'set', 'when_shelved', whenShelved, '--cycle', cycle], root, homeDir)
  const ids = {}
  for (const spec of specs) {
    const argv = ['dag', 'add', spec.title, '--cycle', cycle, '--mode', spec.mode ?? 'auto']
    const id = parseNodeId(await runEngine(engine, argv, root, homeDir))
    ids[spec.key] = id
    if (spec.host) {
      await runEngine(engine, ['config', 'set', 'host', spec.host, '--node', id], root, homeDir)
    }
    if (spec.model) {
      const mArgs = ['config', 'set', 'model', spec.model, '--host', spec.host ?? 'dsh']
      if (spec.effort) mArgs.push('--effort', spec.effort)
      mArgs.push('--node', id)
      await runEngine(engine, mArgs, root, homeDir)
    }
  }
  for (const spec of specs) {
    if (!spec.deps?.length) continue
    for (const dep of spec.deps) {
      await runEngine(engine, ['dag', 'depend', ids[spec.key], '--on', ids[dep]], root, homeDir)
    }
  }
  return ids
}

async function setup(t) {
  const engine = await loadEngine(VENDOR_ROOT)
  const { root, homeDir } = makeWorkspace(t)
  const ids = await initCycle(engine, root, homeDir, {
    specs: [{ key: 'a', title: 'One task', host: 'dsh', model: DSH_MODEL }],
  })
  const log = join(homeDir, 'opens.jsonl')
  async function spawnWorker(mode = 'normal') {
    const child = fork(import.meta.filename, ['--worker', root, 'demo-cycle', mode, log], {
      windowsHide:true, execArgv:[], env:{...process.env, NODE_TEST_CONTEXT:undefined},
    })
    const done = once(child, 'exit')
    t.after(() => { if (child.exitCode === null) child.kill() })
    assert.equal((await Promise.race([once(child, 'message'), done]))[0], 'ready')
    let result
    child.on('message', value => { result = value })
    return async () => {
      child.send('go')
      const [code] = await done
      assert.equal(code, mode === 'normal' ? 0 : 43)
      return result
    }
  }
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(s => JSON.parse(s).node)
  return { calls, spawnWorker, ids, engine, root }
}

test('two real entry processes use Core claims and deliver the node once', async t => {
  const { spawnWorker, ids, calls } = await setup(t)
  const [first, second] = await Promise.all([spawnWorker(), spawnWorker()])
  const results = await Promise.all([first(), second()])
  assert.deepEqual(calls(), [ids.a])
  assert.equal(results.flatMap(step => step.dispatches).length, 1)
})

test('a process exit while handing work to a host cannot cause an automatic resend', async t => {
  const { spawnWorker, ids, calls, engine, root } = await setup(t)
  await (await spawnWorker('crash-after-send'))()
  assert.equal((await engine.readRelayFaults(root))[ids.a].code, 'codex-sending')
  const result = await (await spawnWorker())()
  assert.deepEqual(result.dispatches, [])
  assert.deepEqual(calls(), [ids.a])
})
