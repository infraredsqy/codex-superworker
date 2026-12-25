import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WORKSPACE_PERMISSIONS } from '../mcp/desktop/dispatch.mjs'
import {
  createDesktopExecutor, deliveryRecordPathOf, patchDeliveryRecord, readDeliveryRecord, verifyDeliveryToken,
} from '../mcp/desktop/executor.mjs'

const request = { node: 'sample', cycle: 'demo', visible: true }

function pending(t) {
  const root = mkdtempSync(join(tmpdir(), 'sw-send-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const path = deliveryRecordPathOf(root, request.node)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify({
    node: request.node, cycle: request.cycle, status: 'created-pending-visible', broadcastObserved: true,
    workspaceRoot: root, threadCwd: root, projectId: 'project', dispatchId: 'dispatch', threadId: 'chat',
    threadName: 'fixture', model: 'model', effort: 'low', skill: { name: 'fixture', path: import.meta.filename },
    ...WORKSPACE_PERMISSIONS,
  }))
  return root
}

// Every caller sees a fresh thread. Only the durable delivery claim can distinguish them.
function sender(root, beforeClaim, afterStart) {
  const connect = async () => ({
    close() {},
    async call(method, params) {
      switch (method) {
        case 'thread/read':
          return { thread: { id: 'chat', status: { type: 'idle' }, cwd: root, projectId: 'project',
            model: 'model', reasoningEffort: 'low', name: 'fixture' } }
        case 'thread/turns/list':
        case 'thread/queue/list':
          return { data: [] }
        case 'thread/goal/get':
          await beforeClaim?.()
          return { goal: null }
        case 'turn/start': {
          appendFileSync(join(root, 'starts'), 'start\n')
          const token = /delivery token: ([a-f0-9]{48})/.exec(params.input[0].text)[1]
          const record = readDeliveryRecord(root, request.node)
          assert.equal(record.status, 'unknown')
          assert.equal(verifyDeliveryToken(record, token), true)
          assert.ok(record.prompt.sha256)
          assert.equal(JSON.stringify(record).includes(token), false)
          await afterStart?.()
          return { turn: { id: 'turn-1' } }
        }
        default: assert.fail(method)
      }
    },
  })
  return createDesktopExecutor({ workspaceRoot: root, connect })
}

if (process.argv[2] === '--sender') {
  const [, , , root, mode] = process.argv
  const client = sender(root, async () => {
    const release = once(process, 'message')
    process.send('idle')
    await release
  }, () => {
    if (mode === 'crash') process.exit(43)
  })
  try {
    await client.sendDelivery(request)
  } catch (error) {
    assert.equal(error.code, 'send-claimed')
  }
  process.exit(0)
}

async function race(root, mode) {
  const children = Array.from({ length: 2 }, () => fork(import.meta.filename, ['--sender', root, mode], {
    windowsHide: true, timeout: 10000, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  }))
  const exits = children.map(child => once(child, 'exit').then(([code]) => code))
  try {
    await Promise.all(children.map((child, index) => Promise.race([
      once(child, 'message'), exits[index].then(() => assert.fail('sender exited before the idle barrier')),
    ])))
    for (const child of children) child.send('release')
    return (await Promise.all(exits)).sort()
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill()
    await Promise.allSettled(exits)
  }
}

test('two processes confirming the same idle delivery issue exactly one turn/start', async t => {
  const root = pending(t)
  assert.deepEqual(await race(root, 'reply'), [0, 0])
  assert.equal((await sender(root).sendDelivery(request)).alreadySent, true)
  assert.equal(readDeliveryRecord(root, request.node).turnId, 'turn-1')
  assert.equal(readFileSync(join(root, 'starts'), 'utf8'), 'start\n')
})

test('loss of the submitting process leaves the claim and prevents another send after restart', async t => {
  const root = pending(t)
  assert.deepEqual(await race(root, 'crash'), [0, 43])
  assert.equal(readDeliveryRecord(root, request.node).status, 'unknown')
  await assert.rejects(sender(root).sendDelivery(request), { kind: 'unknown' })
  assert.equal(readFileSync(join(root, 'starts'), 'utf8'), 'start\n')
})

test('a late receipt merges with close-out that already used the in-flight credential', async t => {
  const root = pending(t)
  const client = sender(root, null, () => patchDeliveryRecord(root, request.node, { settled: true }))
  await client.sendDelivery(request)
  const record = readDeliveryRecord(root, request.node)
  assert.equal(record.status, 'sent')
  assert.equal(record.settled, true)
})
