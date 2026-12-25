#!/usr/bin/env node
import { verifyPlan } from './isolation.mjs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { openAppServer } from './app-server.mjs'

const usage = `node experiments/desktop-session/stop-evidence.mjs
  --thread UUID --marker SW-[ABC]-<16 hex digits> --workspace ABS_PATH
  --model MODEL --effort EFFORT --codex-home ABS_PATH [--project-id ID]
  [--source independent] [--timeout-ms 20000] [--quiet-ms 5000]

Only a verified lab CODEX_HOME and an authorized test thread are supported. Put the marker in both its title
and the first user message of the test turn. Reads through a separate app-server.
Run before the manual stop for a chance to collect a before sample. If run
afterwards, it can still collect the saved interruption record.
The desktop UI and running state must be verified separately.`

const fields = ['thread', 'marker', 'workspace', 'model', 'effort', 'codex-home',
  'project-id', 'source', 'timeout-ms', 'quiet-ms']
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const statuses = ['inProgress', 'interrupted', 'completed', 'failed']

function parseOptions(args) {
  const options = Object.fromEntries(fields.map(field => [field, { type: 'string' }]))
  options.help = { type: 'boolean', short: 'h' }
  const { values } = parseArgs({ args, options })
  if (values.help) return null
  const { thread, marker, workspace, model, effort, source = 'independent' } = values
  const codexHome = values['codex-home']
  const projectId = values['project-id']
  const timeoutMs = Number(values['timeout-ms'] ?? 20_000)
  const quietMs = Number(values['quiet-ms'] ?? 5_000)
  if (!uuid.test(thread) || !/^SW-[ABC]-[\da-fA-F]{16}$/.test(marker) ||
      !workspace || !isAbsolute(workspace) || !codexHome || !isAbsolute(codexHome) ||
      !model?.trim() || !effort?.trim() || projectId === '' || source !== 'independent' ||
      !Number.isInteger(timeoutMs) || timeoutMs > 120_000 ||
      !Number.isInteger(quietMs) || quietMs < 1_000 || quietMs > 30_000 || timeoutMs < quietMs + 1_000) {
    throw new Error('Invalid or missing options')
  }
  return { thread, marker, workspace, model, effort, codexHome, projectId, timeoutMs, quietMs }
}

function pathKey(path) {
  const normalized = resolve(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function selection(actual, expected) {
  if (typeof actual !== 'string' || actual.length === 0) return 'unknown'
  return actual === expected ? 'match' : 'mismatch'
}

function hasMarker(value, marker) {
  if (typeof value !== 'string') return 'unknown'
  return value.match(/[A-Za-z0-9_-]+/g)?.includes(marker) ? 'match' : 'mismatch'
}

async function sample(rpc, expected, atMs) {
  const threadId = expected.thread
  const { thread } = await rpc('thread/read', { threadId, includeTurns: false })
  const result = {
    atMs,
    thread: selection(thread?.id?.toLowerCase(), threadId.toLowerCase()),
    title: hasMarker(thread?.name, expected.marker),
    workspace: typeof thread?.cwd === 'string' && isAbsolute(thread.cwd)
      ? selection(pathKey(thread.cwd), pathKey(expected.workspace)) : 'unknown',
    configuredModel: selection(thread?.model, expected.model),
    configuredEffort: selection(thread?.reasoningEffort, expected.effort),
    project: expected.projectId ? selection(thread?.projectId, expected.projectId) : 'unspecified',
    message: 'unknown', turn: 'unknown', queue: 'unknown', goal: 'unknown',
  }
  const identity = [result.thread, result.title, result.workspace, result.project]
  if (identity.some(check => check === 'mismatch' || check === 'unknown')) return { result }

  const { data } = await rpc('thread/turns/list', {
    threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
  }).catch(() => ({}))
  const latest = data?.[0]
  if (typeof latest?.id !== 'string' || !latest.id) return { result }
  const items = await rpc('thread/items/list', { threadId, turnId: latest.id, limit: 8, sortDirection: 'asc' })
    .catch(() => null)
  const firstMessage = items?.data?.find(entry => entry?.turnId === latest.id && entry?.item?.type === 'userMessage')
  const content = firstMessage?.item.content
  if (Array.isArray(content)) {
    const texts = content.filter(input => input?.type === 'text').map(input => input.text)
    result.message = hasMarker(texts.join(' '), expected.marker)
  }
  if (result.message !== 'match') return { result, latestId: latest.id }
  // A separate app-server can report "interrupted" while the desktop is still running.
  if (statuses.includes(latest.status) &&
      (latest.status !== 'interrupted' || (Number.isSafeInteger(latest.completedAt) && latest.completedAt > 0))) {
    result.turn = latest.status
  }

  const [queue, goal] = await Promise.all([
    rpc('thread/queue/list', { threadId, limit: 1 }).catch(() => null),
    rpc('thread/goal/get', { threadId }).catch(() => null),
  ])
  if (Array.isArray(queue?.data)) {
    if (queue.data.length > 0) result.queue = 'nonempty'
    else if (queue.nextCursor === null) result.queue = 'empty'
  }
  if (goal?.goal === null) result.goal = 'absent'
  else if (goal?.goal?.threadId === threadId) result.goal = 'present'
  return { result, latestId: latest.id }
}

function emptyReport() {
  return {
    source: 'independent-app-server',
    before: null, interrupted: null, last: null, interruption: 'unknown',
    quietObservationMs: 0, laterTurn: 'unknown',
    activityAfterInterruption: [],
    desktop: { sidebar: 'manual-confirmation', manualStop: 'manual-confirmation', idle: 'unknown', queue: 'unknown' },
    turnExecutionSelection: 'unknown', automaticAdvance: 'unknown',
  }
}

export async function collectStopEvidence(rpc, expected, {
  now = () => performance.now(), pause = delay, signal, onBefore = () => {},
} = {}) {
  const start = now()
  const report = emptyReport()
  let targetId
  let quietSince
  while (!signal?.aborted && now() - start < expected.timeoutMs) {
    const { result, latestId } = await sample(rpc, expected, Math.round(now() - start))
      .catch(() => ({}))
    report.last = result ?? null
    if (targetId && latestId && targetId !== latestId) {
      report.laterTurn = 'observed'
      break
    }
    if (result?.message === 'match') {
      targetId = latestId
      if (result.turn === 'inProgress' && report.before === null && report.interrupted === null) {
        report.before = result
        onBefore()
      }
      if (result.turn === 'completed' || result.turn === 'failed') {
        report.interruption = 'unknown'
        report.interrupted = null
        report.quietObservationMs = 0
        break
      }
      if (result.turn === 'interrupted') {
        report.interruption = 'observed'
        report.interrupted ??= result
      }
    }
    if (report.interrupted && result) {
      const activity = [
        [result.turn === 'inProgress', 'in-progress-record'],
        [result.queue === 'nonempty', 'queued-submission'],
        [result.goal === 'present', 'saved-goal'],
      ]
      for (const [observed, label] of activity) {
        if (observed && !report.activityAfterInterruption.includes(label)) {
          report.activityAfterInterruption.push(label)
        }
      }
      if (result.turn === 'inProgress') {
        report.interruption = 'unknown'
        report.interrupted = null
      }
    }
    if (result?.turn === 'interrupted' && result.queue === 'empty' && result.goal === 'absent') {
      quietSince ??= now()
      report.quietObservationMs = Math.round(now() - quietSince)
      if (report.quietObservationMs >= expected.quietMs) {
        report.laterTurn = 'not-observed-in-samples'
        break
      }
    } else {
      quietSince = undefined
      report.quietObservationMs = 0
    }
    await pause(500, undefined, { signal }).catch(() => {})
  }
  return report
}

async function main(args) {
  let options
  try { options = parseOptions(args) } catch {
    console.error(`Invalid or missing options.\n${usage}`)
    process.exitCode = 2
    return
  }
  if (!options) {
    console.log(usage)
    return
  }
  const signal = AbortSignal.timeout(options.timeoutMs)
  let client
  let report
  try {
    let plan
    try {
      plan = verifyPlan(dirname(resolve(options.codexHome)))
      if (pathKey(plan.codexHome) !== pathKey(options.codexHome)) throw Error('wrong scope')
    } catch {
      throw Object.assign(Error('invalid lab'), { code: 'invalid-codex-home' })
    }
    // Use the lab workspace as process cwd, even for a desktop project elsewhere.
    client = openAppServer(plan, signal)
    const { codexHome } = await client.rpc('initialize', {
      clientInfo: { name: 'superworker-stop-evidence', title: null, version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    if (typeof codexHome !== 'string' || !isAbsolute(codexHome) ||
        pathKey(codexHome) !== pathKey(options.codexHome)) throw new Error('Read source scope unknown')
    client.initialized()
    report = await collectStopEvidence(client.rpc, options, {
      signal,
      onBefore: () => console.error('Independent read found the marked turn in progress.'),
    })
  } catch (error) {
    report = { ...emptyReport(), sourceStatus: 'unavailable' }
    if (error?.code === 'invalid-codex-home') report.sourceStatus = 'codex-home-unavailable'
  } finally {
    client?.close()
  }
  console.log(JSON.stringify(report, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2))
}
