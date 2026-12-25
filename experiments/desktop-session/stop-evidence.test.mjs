import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { collectStopEvidence } from './stop-evidence.mjs'

const options = {
  thread: '01234567-89ab-7cde-8f01-23456789abcd',
  marker: 'SW-B-0123456789abcdef',
  workspace: resolve('private-sample-workspace'),
  model: 'private-model-selection',
  effort: 'private-effort-selection',
  projectId: 'private-project',
  timeoutMs: 2_500,
  quietMs: 1_000,
}

async function observe(samples) {
  let elapsed = 0
  let index = -1
  let beforeNotices = 0
  const calls = []
  async function rpc(method, params) {
    calls.push(method)
    assert.equal(params.threadId, options.thread)
    if (method === 'thread/read') index += 1
    const sample = samples[Math.min(index, samples.length - 1)]
    const turnId = sample.turnId ?? 'private-turn-id'
    switch (method) {
      case 'thread/read':
        assert.equal(params.includeTurns, false)
        return { thread: {
          id: options.thread, cwd: options.workspace, name: `Trial ${options.marker}`,
          model: options.model, reasoningEffort: options.effort, projectId: options.projectId,
          status: { type: 'idle' }, preview: 'private preview', ...sample.thread,
        } }
      case 'thread/turns/list':
        assert.equal(params.itemsView, 'notLoaded')
        assert.equal(params.limit, 1)
        return { data: [{ id: turnId, status: sample.status,
          completedAt: sample.finished === false || sample.status === 'inProgress' ? null : 1798207437,
        }] }
      case 'thread/items/list':
        assert.equal(params.turnId, turnId)
        assert.equal(params.sortDirection, 'asc')
        return { data: [{ turnId, item: { type: 'userMessage', content: [
          { type: 'text', text: sample.message ?? `Private prompt [${options.marker}]` },
        ] } }], nextCursor: null }
      case 'thread/queue/list':
        if (sample.queueUnavailable) throw new Error('private host error')
        return sample.queue ?? { data: [], nextCursor: null }
      case 'thread/goal/get':
        return { goal: sample.goal ?? null }
      default:
        assert.fail(`Unexpected app-server request ${method}`)
    }
  }
  const result = await collectStopEvidence(rpc, options, {
    now: () => elapsed,
    pause: async ms => { elapsed += ms },
    onBefore: () => { beforeNotices += 1 },
  })
  return { result, calls, beforeNotices }
}

test('reports independent history before and after, with desktop conclusions still unresolved', async () => {
  const { result, beforeNotices } = await observe([{ status: 'inProgress' }, { status: 'interrupted' }])
  assert.equal(result.before.turn, 'inProgress')
  assert.equal(beforeNotices, 1)
  assert.equal(result.interrupted.turn, 'interrupted')
  assert.equal(result.interrupted.configuredModel, 'match')
  assert.equal(result.interrupted.configuredEffort, 'match')
  assert.equal(result.interrupted.queue, 'empty')
  assert.equal(result.interruption, 'observed')
  assert.equal(result.quietObservationMs, 1_000)
  assert.equal(result.laterTurn, 'not-observed-in-samples')
  assert.deepEqual(result.desktop, {
    sidebar: 'manual-confirmation', manualStop: 'manual-confirmation', idle: 'unknown', queue: 'unknown',
  })
  assert.equal(result.turnExecutionSelection, 'unknown')
  assert.equal(result.automaticAdvance, 'unknown')
  const serialized = JSON.stringify(result)
  for (const privateValue of [...Object.values(options), 'private-turn-id', 'private preview']) {
    if (typeof privateValue === 'string') assert.equal(serialized.includes(JSON.stringify(privateValue).slice(1, -1)), false)
  }
})

test('collects an existing interruption without manufacturing a before sample or consistent selection', async () => {
  const { result, beforeNotices } = await observe([{
    status: 'interrupted', thread: { model: 'other-model', reasoningEffort: null },
  }])
  assert.equal(result.before, null)
  assert.equal(beforeNotices, 0)
  assert.equal(result.interruption, 'observed')
  assert.equal(result.interrupted.configuredModel, 'mismatch')
  assert.equal(result.interrupted.configuredEffort, 'unknown')
})

test('a different thread identity or unmatched title stops the read before requesting turns', async () => {
  for (const thread of [{ id: 'different-id' }, { name: `Other ${options.marker}extra` },
    { cwd: resolve('other-workspace') }, { projectId: 'other-project' }]) {
    const { result, calls } = await observe([{ status: 'interrupted', thread }])
    assert.ok(calls.length > 0 && calls.every(method => method === 'thread/read'))
    assert.equal(result.interruption, 'unknown')
    assert.equal(result.interrupted, null)
  }
})

test('requires the separate message marker before accepting interruption or querying queue', async () => {
  const { result, calls } = await observe([{ status: 'interrupted', message: 'Different message' }])
  assert.equal(result.last.message, 'mismatch')
  assert.equal(result.interruption, 'unknown')
  assert.ok(!calls.includes('thread/queue/list'))
})

test('cannot infer zero queue from absence, a read error, or an unfinished page', async () => {
  for (const sample of [{ queue: {} }, { queueUnavailable: true }, { queue: { data: [], nextCursor: 'more' } }]) {
    const { result } = await observe([{ ...sample, status: 'interrupted' }])
    assert.equal(result.interruption, 'observed')
    assert.equal(result.interrupted.queue, 'unknown')
    assert.equal(result.quietObservationMs, 0)
    assert.equal(result.laterTurn, 'unknown')
  }
})

test('surfaces a later turn even when it has a different marker', async () => {
  const { result } = await observe([
    { status: 'inProgress' }, { status: 'interrupted' },
    { status: 'completed', turnId: 'other-turn', message: 'Different message' },
  ])
  assert.equal(result.interruption, 'observed')
  assert.equal(result.laterTurn, 'observed')
})

test('retains observed queue or goal activity after the first interrupted sample', async () => {
  const { result } = await observe([
    { status: 'interrupted' },
    { status: 'interrupted', queue: { data: [{ input: 'private queued input' }] }, goal: { threadId: options.thread } },
    { status: 'interrupted' },
  ])
  assert.deepEqual(result.activityAfterInterruption, ['queued-submission', 'saved-goal'])
  assert.equal(result.last.queue, 'empty')
  assert.equal(JSON.stringify(result).includes('private queued input'), false)
})

test('ordinary completion cannot count as interruption', async () => {
  const { result } = await observe([{ status: 'inProgress' }, { status: 'completed' }])
  assert.equal(result.before.turn, 'inProgress')
  assert.equal(result.last.turn, 'completed')
  assert.equal(result.interruption, 'unknown')
  assert.equal(result.laterTurn, 'unknown')
})

test('a cold reader can see an unfinished interruption for the entire quiet window', async () => {
  const pending = { status: 'interrupted', finished: false }
  const { result } = await observe([pending, pending, pending, { status: 'completed' }])
  assert.equal(result.last.turn, 'completed')
  assert.equal(result.interruption, 'unknown')
  assert.equal(result.interrupted, null)
  assert.equal(result.quietObservationMs, 0)
})

test('a later terminal status for the same turn invalidates the interruption', async () => {
  for (const status of ['completed', 'failed']) {
    const { result } = await observe([{ status: 'interrupted' }, { status: 'interrupted' }, { status }])
    assert.equal(result.last.turn, status)
    assert.equal(result.interruption, 'unknown')
    assert.equal(result.interrupted, null)
    assert.equal(result.quietObservationMs, 0)
  }
})

test('CLI requires explicit scope and does not echo invalid private input', () => {
  const cli = fileURLToPath(new URL('./stop-evidence.mjs', import.meta.url))
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--codex-home ABS_PATH/)
  const bad = spawnSync(process.execPath, [cli, '--private-invalid-option'], { encoding: 'utf8' })
  assert.equal(bad.status, 2)
  assert.equal(bad.stderr.includes('private-invalid-option'), false)
})

test('CLI rejects an existing but unowned home before launching Codex', () => {
  const cli = fileURLToPath(new URL('./stop-evidence.mjs', import.meta.url))
  const run = spawnSync(process.execPath, [
    cli, '--thread', options.thread, '--marker', options.marker, '--workspace', tmpdir(),
    '--model', options.model, '--effort', options.effort, '--codex-home', tmpdir(),
  ], { cwd: tmpdir(), env: { ...process.env, PATH: '' }, encoding: 'utf8' })
  assert.equal(run.status, 0)
  assert.equal(JSON.parse(run.stdout).sourceStatus, 'codex-home-unavailable')
})

test('CLI accepts all comparison markers but leaves a missing Codex home uncreated', () => {
  const cli = fileURLToPath(new URL('./stop-evidence.mjs', import.meta.url))
  const missingHome = resolve(tmpdir(), `sw-stop-evidence-uncreated-${process.pid}-${Date.now()}`)
  assert.equal(existsSync(missingHome), false)
  for (const scenario of ['A', 'B', 'C']) {
    const run = spawnSync(process.execPath, [
      cli, '--thread', options.thread, '--marker', `SW-${scenario}-0123456789abcdef`,
      '--workspace', tmpdir(), '--model', options.model, '--effort', options.effort,
      '--codex-home', missingHome,
    ], { cwd: tmpdir(), env: { ...process.env, PATH: '' }, encoding: 'utf8' })
    assert.equal(run.status, 0)
    assert.equal(JSON.parse(run.stdout).sourceStatus, 'codex-home-unavailable')
    assert.equal(run.stdout.includes(missingHome), false)
    assert.equal(existsSync(missingHome), false)
  }
})
