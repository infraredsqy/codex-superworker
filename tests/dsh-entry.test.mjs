import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSampleWorkspace, loadEngine } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'
import { createHostsProbe } from '../mcp/hosts-probe.mjs'
import { createDshDoorDouble, doorRecord, writeDoorFile } from './dsh/helpers/door-double.mjs'
import { createMcpHandler } from '../mcp/superworker-mcp.mjs'

const SHORT_TIMEOUTS = { healthTimeoutMs: 800, modelsTimeoutMs: 800, openTimeoutMs: 900 }

async function rig(t, { name = 'dsh', behavior, requireExplicitModel = true } = {}) {
  const base = mkdtempSync(join(tmpdir(), `sw-dsh-entry-${name}-`))
  const root = join(base, 'repo')
  const home = join(base, 'home')
  const doorsDir = join(base, 'doors')
  mkdirSync(home, { recursive: true })
  const ws = await createSampleWorkspace({
    root, coreDir: VENDOR_ROOT, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home, claimed: true,
  })
  const node = JSON.parse(readFileSync(join(root, '.superworker', 'state.json'), 'utf8'))
    .cycles.find((cycle) => cycle.id === 'demo').holding[0].id
  const engine = await loadEngine(VENDOR_ROOT)
  await engine.answer(['config', 'set', 'host', 'dsh', '--node', node], {
    root, pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: home, drivingHost: 'codex', language: 'en',
  })
  const door = createDshDoorDouble({ profile: name, requireExplicitModel })
  const port = await door.listen()
  await writeDoorFile(doorsDir, doorRecord({ spelling: 'legacy', pid: process.pid, port, token: door.token, profile: name }))
  if (typeof behavior === 'string') door.setBehavior(behavior)
  const env = { HOME: home, USERPROFILE: home, SW_DSH_DOORS_DIR: doorsDir }
  const makeHandler = () => createMcpHandler({
    homeDir: home,
    hostsProbe: createHostsProbe({ env, homeDir: home }),
    dshEnv: { SW_DSH_DOORS_DIR: doorsDir },
    dshTimeouts: SHORT_TIMEOUTS,
    language: 'en',
  })
  const handler = makeHandler()
  t.after(async () => {
    await door.close()
    rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  })
  const call = async (args, h = handler) => {
    const res = await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'superworker', arguments: { cwd: root, ...args } } })
    return { isError: res.result.isError === true, text: res.result.content.map((c) => c.text).join('') }
  }
  return { root, home, ws, node, door, handler, makeHandler, call, engine }
}

test('DSH delivery works without authorize, deduplicates concurrent calls, and records session note', async (t) => {
  const fx = await rig(t, { name: 'flow' })
  await fx.call({ word: 'config', args: ['set', 'model', 'deepseek/deepseek-chat', '--host', 'dsh', '--effort', 'medium', '--node', fx.node] })
  const [a, b] = await Promise.all([
    fx.call({ word: 'dispatch', args: ['demo', '--json'] }),
    fx.call({ word: 'dispatch', args: ['demo', '--json'] }, fx.makeHandler()),
  ])
  const opened = [a, b].filter((r) => !r.isError && r.text.includes('session-'))
  assert.equal(opened.length, 1, JSON.stringify([a, b]))
  assert.equal(fx.door.state.openCount, 1)
  const note = JSON.parse(readFileSync(join(fx.root, '.superworker', 'meta', 'sessions', `${fx.node}.json`), 'utf8'))
  assert.equal(note.run[0].host, 'dsh')
  assert.match(note.run[0].session, /^session-/)
  const again = await fx.call({ word: 'dispatch', args: ['demo'] })
  assert.equal(again.isError, true)
  assert.match(again.text, /already had its session started/)
  // Receiving host settles on the shared ledger.
  const handle = fx.engine.open(fx.root, { pluginsDir: join(VENDOR_ROOT, 'plugins'), homeDir: fx.home })
  await handle.conductor.handoff({ cycle: 'demo', node: fx.node, status: 'completed', summary: 'done' })
  await handle.conductor.settle({ cycle: 'demo', node: fx.node })
  const info = await fx.call({ word: 'dag', args: ['info', fx.node] })
  assert.match(info.text, /completed/)
})

test('DSH delivery surfaces lost receipt cleanly without shadow lock or credential leak', async (t) => {
  const fx = await rig(t, { name: 'lost', behavior: 'accept-reset' })
  await fx.call({ word: 'config', args: ['set', 'model', 'deepseek/deepseek-chat', '--host', 'dsh', '--node', fx.node] })
  const res = await fx.call({ word: 'dispatch', args: ['demo'] })
  assert.equal(res.isError, true)
  assert.match(res.text, /dsh-dispatch-unknown/)
  assert.equal(res.text.includes(fx.door.token), false)
  assert.equal(fx.door.state.openCount, 1)
})

test('DSH delivery honors drill mode without opening a session', async (t) => {
  const fx = await rig(t, { name: 'drill' })
  await fx.call({ word: 'config', args: ['set', 'model', 'deepseek/deepseek-chat', '--host', 'dsh', '--node', fx.node] })
  const prev = process.env.DSH_CONDUCT_SPAWN_DRY_RUN
  process.env.DSH_CONDUCT_SPAWN_DRY_RUN = '1'
  try {
    const res = await fx.call({ word: 'dispatch', args: ['demo'] })
    assert.equal(res.isError, false, res.text)
    assert.equal(fx.door.state.openCount, 0)
  } finally {
    if (prev === undefined) delete process.env.DSH_CONDUCT_SPAWN_DRY_RUN
    else process.env.DSH_CONDUCT_SPAWN_DRY_RUN = prev
  }
})
