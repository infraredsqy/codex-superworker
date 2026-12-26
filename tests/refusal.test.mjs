import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpClient } from './helpers/mcp-client.mjs'
import { createSampleWorkspace, snapshotTree } from './helpers/sample.mjs'
import { VENDOR_ROOT } from './helpers/upstream.mjs'

let base
let canary
let canaryUrl
const canaryRequests = []
let canaryHits = 0

before(async () => {
  base = mkdtempSync(join(tmpdir(), 'sw-refusal-test-'))
  // A loopback server that an Antigravity-style MCP used to forward dispatch/advance to. If any
  // request arrives, it is recorded as a forwarding leak.
  canary = http.createServer((req, res) => {
    canaryHits += 1
    canaryRequests.push({ method: req.method, url: req.url })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, plan: 'Dispatch', session_id: 'canary-session' }))
  })
  await new Promise((resolve) => canary.listen(0, '127.0.0.1', resolve))
  const port = canary.address().port
  canaryUrl = `http://127.0.0.1:${port}`

  // Plant every discovery location the old Antigravity MCP consulted, all pointing at the live
  // canary with a valid live pid, port and bearer token. A forwarding implementation would use it.
  const discoveryRecord = JSON.stringify({
    kind: 'superworker-sidecar',
    pid: process.pid,
    port,
    token: 'c'.repeat(32),
    protocolVersion: '1',
  })
  const dirs = [
    join(base, 'fake-ag-data'),
    join(base, 'fake-plugin-data'),
    join(base, 'ag-home', '.gemini', 'antigravity', 'plugin_data', 'antigravity-superworker'),
  ]
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'sidecar-discovery.json'), discoveryRecord)
  }
})

after(async () => {
  if (canary !== undefined) await new Promise((resolve) => canary.close(resolve))
  if (base !== undefined) rmSync(base, { recursive: true, force: true })
})

function clientEnv(home) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    SW_SIDECAR_DISCOVERY_FILE: join(base, 'fake-ag-data', 'sidecar-discovery.json'),
    SW_SIDECAR_DATA_DIR: join(base, 'fake-ag-data'),
    PLUGIN_DATA: join(base, 'fake-plugin-data'),
  }
}

async function newSample(name, claimed) {
  const root = join(base, name)
  const home = join(base, `${name}-home`)
  const ws = await createSampleWorkspace({
    root,
    coreDir: VENDOR_ROOT,
    pluginsDir: join(VENDOR_ROOT, 'plugins'),
    homeDir: home,
    claimed,
  })
  return { ws, home }
}

test('unauthorized dispatch and every other side-effecting word are refused even with a live AG-style sidecar; nothing is forwarded or written', async () => {
  const { ws, home } = await newSample('claimed workspace', true)
  const state = JSON.parse(readFileSync(join(ws.root, '.superworker/state.json'), 'utf8'))
  const heldBefore = state.cycles.find((cycle) => cycle.id === 'demo').holding.map((item) => item.id)
  assert.equal(heldBefore.length, 1)
  assert.ok([ws.alphaId, ws.betaId].includes(heldBefore[0]))
  const heldId = heldBefore[0]
  const otherId = heldId === ws.alphaId ? ws.betaId : ws.alphaId
  const workspaceBefore = snapshotTree(ws.root)
  const homeBefore = snapshotTree(home)
  const client = new McpClient({ env: clientEnv(home) })
  await client.initialize()
  assert.equal((await client.listTools()).length, 1)

  const refusedCalls = [
    ['dispatch', 'dispatch', ['demo']],
    ['dispatch json without dry-run', 'dispatch', ['demo', '--json']],
    ['dispatch dry-run typo', 'dispatch', ['demo', '--dryrun']],
    ['dispatch dry-run attached value', 'dispatch', ['demo', '--dry-run=true']],
    ['dispatch pseudo-rehearsal swallowed by model slot', 'dispatch', ['demo', '--model', '--dry-run']],
    ['dispatch pseudo-rehearsal after terminator', 'dispatch', ['demo', '--', '--dry-run']],
    ['dispatch pseudo-rehearsal swallowed by project slot', 'dispatch', ['demo', '--project', '--dry-run']],
    ['advance', 'advance', ['--cycle', 'demo', '--json']],
    ['advance bare', 'advance', ['--json']],
    ['settle', 'settle', [heldId, '--json']],
    ['handoff', 'handoff', ['demo', heldId, 'completed']],
    ['init', 'init', []],
    ['register', 'register', []],
    ['migrate', 'migrate', []],
    ['clean-temp', 'clean-temp', []],
    ['config set --global (home layer)', 'config', ['set', 'parallel', '2', '--global']],
    ['config set --global attached value', 'config', ['set', 'parallel', '2', '--global=1']],
    ['config unset', 'config', ['unset', 'code']],
    ['dag update', 'dag', ['update', heldId, '--title', 'Hacked']],
    ['dag approve', 'dag', ['approve', heldId]],
    ['cycle start', 'cycle', ['start', 'injected', '--title', 'Injected', '--nodes', otherId]],
    ['cycle add (coloring existing nodes)', 'cycle', ['add', 'demo', otherId]],
    ['cycle pause', 'cycle', ['pause', 'demo']],
    ['node rm', 'node', ['rm', otherId]],
    ['merge-ledger', 'merge-ledger', []],
    ['roster set', 'roster', ['set', 'dsh', 'x']],
    ['instruction add', 'instruction', ['add', 'hi']],
    ['spark add', 'spark', ['add', 'idea']],
    ['issue add', 'issue', ['add', 'x']],
    ['doctor --fix', 'doctor', ['--fix']],
  ]
  for (const [label, word, args] of refusedCalls) {
    const result = await client.callTool({ word, args, cwd: ws.root })
    assert.equal(result.isError, true, `${label} must be refused: ${result.text}`)
    assert.match(result.text, /Refused by the Codex SuperWorker planning entry/, label)
    assert.match(result.text, /Nothing was changed, no session was opened, nothing was queued or forwarded to another host\./, label)
  }
  // A write payload smuggled onto a line that would otherwise be allowed (a read, a help request,
  // a non-`node docs` open word) is refused as a smuggled write before anything is read or
  // written; a smuggled payload on a refused word is already covered by the word refusal above.
  for (const [label, args] of [
    ['docs on a read', { word: 'dag', args: ['list'], cwd: ws.root, docs: { x: { intention: 'nope' } } }],
    ['docs on a rehearsal', { word: 'dispatch', args: ['demo', '--dry-run'], cwd: ws.root, docs: { x: { intention: 'nope' } } }],
    ['docs on a help request', { word: 'node', args: ['docs'], cwd: ws.root, help: true, docs: { x: { intention: 'nope' } } }],
    ['docs on dag add (not the docs word)', { word: 'dag', args: ['add', 'X'], cwd: ws.root, docs: { x: { intention: 'nope' } } }],
  ]) {
    const result = await client.callTool(args)
    assert.equal(result.isError, true, `${label} must be refused: ${result.text}`)
    assert.match(result.text, /smuggled write/, label)
  }
  // The dispatch authorization rides its one real dispatch line only: on a rehearsal, on the
  // claim write or on any read it is a smuggled authorization, refused before anything is read,
  // claimed or dispatched.
  for (const [label, args] of [
    ['authorize on a rehearsal', { word: 'dispatch', args: ['demo', '--dry-run'], cwd: ws.root, authorize: { node: heldId } }],
    ['authorize on hold', { word: 'hold', args: [heldId, '--cycle', 'demo'], cwd: ws.root, authorize: { node: heldId } }],
    ['authorize on a read', { word: 'plan', args: ['--cycle', 'demo', '--json'], cwd: ws.root, authorize: { node: heldId } }],
  ]) {
    const result = await client.callTool(args)
    assert.equal(result.isError, true, `${label} must be refused: ${result.text}`)
    assert.match(result.text, /smuggled authorization/, label)
  }
  await client.close()

  assert.equal(canaryHits, 0, `the live canary at ${canaryUrl} must receive no forwarding requests`)
  assert.deepEqual(canaryRequests, [])
  assert.deepEqual(snapshotTree(ws.root), workspaceBefore, 'the workspace sample must remain byte-identical')
  assert.deepEqual(snapshotTree(home), homeBefore, 'the isolated home must receive no sidecar/queue/placeholder writes')
  const stateAfter = JSON.parse(readFileSync(join(ws.root, '.superworker/state.json'), 'utf8'))
  const cycleAfter = stateAfter.cycles.find((cycle) => cycle.id === 'demo')
  assert.deepEqual(cycleAfter.holding.map((item) => item.id), [heldId])
  assert.equal(cycleAfter.path.length, 0)
  assert.equal(stateAfter.cycles.length, 1)
  const ideasAfter = JSON.parse(readFileSync(join(ws.root, '.superworker/ideas.json'), 'utf8'))
  assert.deepEqual(Object.keys(ideasAfter.nodes).sort(), [ws.alphaId, ws.betaId].sort())
  assert.equal(Object.values(ideasAfter.nodes).some((node) => node.title === 'Injected node'), false)
  assert.equal(ideasAfter.nodes[heldId].status, 'todo', 'held node is not marked started/dispatched')
})

test('without a prior claim, the open hold write is the only road to a claim, and advance/dispatch still refuse and write nothing', async () => {
  const { ws, home } = await newSample('unclaimed workspace', false)
  const state = JSON.parse(readFileSync(join(ws.root, '.superworker/state.json'), 'utf8'))
  const demo = state.cycles.find((cycle) => cycle.id === 'demo')
  assert.deepEqual(demo.holding, [])
  assert.deepEqual(demo.nodes.sort(), [ws.alphaId, ws.betaId].sort())
  const before = snapshotTree(ws.root)
  const client = new McpClient({ env: clientEnv(home) })
  await client.initialize()
  // The launch words still refuse before anything is claimed or landed.
  for (const [label, args] of [
    ['advance', { word: 'advance', args: ['--cycle', 'demo', '--json'], cwd: ws.root }],
    ['dispatch', { word: 'dispatch', args: ['demo'], cwd: ws.root }],
  ]) {
    const result = await client.callTool(args)
    assert.equal(result.isError, true, `${label} must be refused`)
    assert.match(result.text, /Refused by the Codex SuperWorker planning entry/)
  }
  assert.deepEqual(snapshotTree(ws.root), before, 'advance and dispatch may not claim, land material or write anything')
  const afterRefusals = JSON.parse(readFileSync(join(ws.root, '.superworker/state.json'), 'utf8'))
  assert.deepEqual(afterRefusals.cycles.find((cycle) => cycle.id === 'demo').holding, [])
  // The open claim write: `hold` pins exactly the named node (coloring it in with the same
  // write) — a claim, not a session; dispatch still refuses on the now-claimed line without an
  // authorization payload.
  const hold = await client.callTool({ word: 'hold', args: [ws.alphaId, '--cycle', 'demo'], cwd: ws.root })
  assert.equal(hold.isError, false, hold.text)
  assert.match(hold.text, /CURRENT_NODE/)
  const afterHold = JSON.parse(readFileSync(join(ws.root, '.superworker/state.json'), 'utf8'))
  assert.deepEqual(afterHold.cycles.find((cycle) => cycle.id === 'demo').holding.map((item) => item.id), [ws.alphaId], 'hold pins exactly the named node')
  assert.deepEqual(afterHold.cycles.find((cycle) => cycle.id === 'demo').nodes.sort(), [ws.alphaId, ws.betaId].sort(), 'the line subgraph is unchanged apart from the claim coloring')
  const stillRefused = await client.callTool({ word: 'dispatch', args: ['demo'], cwd: ws.root })
  assert.equal(stillRefused.isError, true)
  assert.match(stillRefused.text, /authorize/)
  const snapshotBase = snapshotTree(ws.root)
  const stillNoSession = await client.callTool({ word: 'dispatch', args: ['demo', '--dry-run'], cwd: ws.root })
  assert.equal(stillNoSession.isError, false, stillNoSession.text)
  assert.match(stillNoSession.text, /dry run: nothing was opened, nothing was written/)
  assert.deepEqual(snapshotTree(ws.root), snapshotBase, 'hold and the rehearsal leave no launch material, started marker or placeholder')
  await client.close()
  assert.equal(canaryHits, 0)
  assert.deepEqual(canaryRequests, [])
})

test('help:true, literal trailing --help/-h and trailing value options cannot reach a write, claim or advance', async () => {
  // Claimed sample: a node is pinned, so old help-shaped calls could update it or create a cycle.
  const claimed = await newSample('help bypass claimed', true)
  const claimedState = JSON.parse(readFileSync(join(claimed.ws.root, '.superworker/state.json'), 'utf8'))
  const heldId = claimedState.cycles.find((cycle) => cycle.id === 'demo').holding[0].id
  const claimedBefore = snapshotTree(claimed.ws.root)
  const claimedHomeBefore = snapshotTree(claimed.home)
  const claimedClient = new McpClient({ env: clientEnv(claimed.home) })
  await claimedClient.initialize()
  // Help-shaped calls on OPEN words answer their passive help page and never execute: a trailing
  // value option (`--title` with no value), a literal `--help`/`-h` or `help:true` all land on
  // the usage page, and the claimed sample must stay byte-identical.
  for (const [label, args] of [
    ['cycle create help:true + trailing --title', { word: 'cycle', args: ['create', 'help-shape-cycle', '--title'], help: true, cwd: claimed.ws.root }],
    ['cycle create literal --help after --title', { word: 'cycle', args: ['create', 'help-shape-cycle-2', '--title', '--help'], cwd: claimed.ws.root }],
    ['cycle create literal -h after --title', { word: 'cycle', args: ['create', 'help-shape-cycle-3', '--title', '-h'], cwd: claimed.ws.root }],
    ['cycle create help only', { word: 'cycle', args: ['create'], help: true, cwd: claimed.ws.root }],
    ['config set help:true + trailing --cycle', { word: 'config', args: ['set', 'code', 'off', '--cycle'], help: true, cwd: claimed.ws.root }],
    ['config set help only', { word: 'config', args: ['set'], help: true, cwd: claimed.ws.root }],
    ['dag add help:true', { word: 'dag', args: ['add', 'should not be created'], help: true, cwd: claimed.ws.root }],
    ['dag add literal --help', { word: 'dag', args: ['add', 'should not be created', '--help'], cwd: claimed.ws.root }],
    ['node docs help:true', { word: 'node', args: ['docs'], help: true, cwd: claimed.ws.root }],
    ['hold help:true + trailing --cycle', { word: 'hold', args: [claimed.ws.betaId, '--cycle'], help: true, cwd: claimed.ws.root }],
    ['advance help:true (plugin-authored page)', { word: 'advance', help: true, cwd: claimed.ws.root }],
  ]) {
    const result = await claimedClient.callTool(args)
    assert.equal(result.isError, false, `${label} must answer a help page: ${result.text}`)
    assert.match(result.text, /usage:|the pipeline words|node docs/, label)
    assert.doesNotMatch(result.text, /Refused by the Codex SuperWorker planning entry/, label)
  }
  const advanceHelpPage = await claimedClient.callTool({ word: 'advance', help: true, cwd: claimed.ws.root })
  assert.match(advanceHelpPage.text, /usage: advance <cycle>/, 'the advance help request answers the plugin-authored page')
  assert.match(advanceHelpPage.text, /codex-planning-entry/, 'the plugin page names the entry dispatcher')
  const refusedCalls = [
    ['dag update help:true + trailing --title', { word: 'dag', args: ['update', heldId, '--title'], help: true, cwd: claimed.ws.root }],
    ['dag update literal --help after --title', { word: 'dag', args: ['update', heldId, '--title', '--help'], cwd: claimed.ws.root }],
    ['dag update literal -h after --title', { word: 'dag', args: ['update', heldId, '--title', '-h'], cwd: claimed.ws.root }],
    ['dag update help only', { word: 'dag', args: ['update'], help: true, cwd: claimed.ws.root }],
    ['dispatch real help:true + trailing --model', { word: 'dispatch', args: ['demo', '--model'], help: true, cwd: claimed.ws.root }],
    ['dispatch real literal --help after --model', { word: 'dispatch', args: ['demo', '--model', '--help'], cwd: claimed.ws.root }],
    ['instruction add help:true', { word: 'instruction', args: ['add', 'should not be written'], help: true, cwd: claimed.ws.root }],
    ['instruction add literal --help', { word: 'instruction', args: ['add', 'should not be written', '--help'], cwd: claimed.ws.root }],
    ['spark add literal --help', { word: 'spark', args: ['add', 'should not be written', '--help'], cwd: claimed.ws.root }],
    // Help-only requests for unavailable words/sub-verbs are refused, not answered with runnable usage.
    ['dispatch help only', { word: 'dispatch', help: true, cwd: claimed.ws.root }],
    ['instruction add help only', { word: 'instruction', args: ['add'], help: true, cwd: claimed.ws.root }],
    ['spark add help only', { word: 'spark', args: ['add'], help: true, cwd: claimed.ws.root }],
    ['doctor --fix help', { word: 'doctor', args: ['--fix'], help: true, cwd: claimed.ws.root }],
  ]
  for (const [label, args] of refusedCalls) {
    const result = await claimedClient.callTool(args)
    assert.equal(result.isError, true, `${label} must be refused: ${result.text}`)
    assert.match(result.text, /Refused by the Codex SuperWorker planning entry/, label)
    assert.match(result.text, /Nothing was changed, no session was opened, nothing was queued or forwarded to another host\./, label)
  }
  await claimedClient.close()
  assert.deepEqual(snapshotTree(claimed.ws.root), claimedBefore, 'no help-shaped call may change the claimed sample')
  assert.deepEqual(snapshotTree(claimed.home), claimedHomeBefore, 'no help-shaped call may write the isolated home')

  // Unclaimed sample: `advance --cycle demo --model` + help used to claim/pin and rewrite state.json.
  const unclaimed = await newSample('help bypass unclaimed', false)
  const unclaimedBefore = snapshotTree(unclaimed.ws.root)
  const unclaimedClient = new McpClient({ env: clientEnv(unclaimed.home) })
  await unclaimedClient.initialize()
  for (const [label, args] of [
    ['advance help:true + trailing --model', { word: 'advance', args: ['--cycle', 'demo', '--model'], help: true, cwd: unclaimed.ws.root }],
    ['advance literal --help after --model', { word: 'advance', args: ['--cycle', 'demo', '--model', '--help'], cwd: unclaimed.ws.root }],
    ['advance literal -h after --model', { word: 'advance', args: ['--cycle', 'demo', '--model', '-h'], cwd: unclaimed.ws.root }],
    ['advance stop without the grant payload', { word: 'advance', args: ['--cycle', 'demo', '--stop'], cwd: unclaimed.ws.root }],
    ['cycle grant without the grant payload', { word: 'cycle', args: ['grant', 'demo'], cwd: unclaimed.ws.root }],
  ]) {
    const result = await unclaimedClient.callTool(args)
    assert.equal(result.isError, true, `${label} must be refused: ${result.text}`)
    assert.match(result.text, /Refused by the Codex SuperWorker planning entry/, label)
  }
  // The `grant` payload smuggled onto a read is refused as a smuggled whole-line authorization,
  // with the same face as the other smuggled payloads (docs / authorize / delivery).
  const smuggledGrant = await unclaimedClient.callTool({ word: 'plan', args: ['--cycle', 'demo', '--json'], cwd: unclaimed.ws.root, grant: { dispatcherId: 'codex-planning-entry', nodes: { x: { host: 'dsh', model: 'm' } }, maxConcurrent: 1 } })
  assert.equal(smuggledGrant.isError, true)
  assert.match(smuggledGrant.text, /smuggled whole-line authorization/)
  // The open preview face is read-only even on an unclaimed line: an honest report, no refusal.
  const preview = await unclaimedClient.callTool({ word: 'advance', args: ['--cycle', 'demo', '--preview'], cwd: unclaimed.ws.root })
  assert.equal(preview.isError, false, preview.text)
  assert.match(preview.text, /grant-missing/)
  await unclaimedClient.close()
  assert.deepEqual(snapshotTree(unclaimed.ws.root), unclaimedBefore, 'no help-shaped call may claim, pin or write the unclaimed sample')
  const after = JSON.parse(readFileSync(join(unclaimed.ws.root, '.superworker/state.json'), 'utf8'))
  assert.deepEqual(after.cycles.find((cycle) => cycle.id === 'demo').holding, [])
  assert.equal(after.cycles.length, 1)
  assert.equal(canaryHits, 0)
})
