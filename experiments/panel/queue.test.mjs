import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runStdio } from '../../mcp/shared/server.mjs'

const CHILD = '--queue-probe-child'
const PANEL = 'panel_snapshot'
const NORMAL = 'superworker'
const snapshot = (revision) => ({ revision, frame: { count: revision } })
const toolResult = (id, body) => ({
  jsonrpc: '2.0', id,
  result: { content: [{ type: 'text', text: JSON.stringify(body) }] },
})

function serveProbe() {
  const change = Promise.withResolvers()
  let revision = 1
  let waiting = false
  let normalCalls = 0
  const report = (event) => process.stdout.write(`${JSON.stringify(event)}\n`)

  process.on('message', (message) => {
    assert.equal(message, 'publish synthetic change')
    revision += 1
    report({ event: 'changed', revision })
    change.resolve()
  })

  // Only the tool behaviors are synthetic. JSON-RPC still goes through the shared stdio queue.
  runStdio(async ({ id, method, params }) => {
    assert.equal(method, 'tools/call')
    const args = params.arguments
    if (params.name === PANEL) {
      if (args.hold && args.after === revision) {
        waiting = true
        report({ event: 'waiting', revision })
        await change.promise
        waiting = false
      }
      const body = args.after === revision ? { revision, unchanged: true } : snapshot(revision)
      return toolResult(id, body)
    }
    assert.equal(params.name, NORMAL)
    assert.equal(args.word, 'version')
    normalCalls += 1
    return toolResult(id, { version: 'synthetic' })
  })

  // Observe the complete input line outside the queue. The next event-loop turn lets any
  // runnable dispatch begin before we report whether the normal handler actually started.
  const monitor = createInterface({ input: process.stdin, crlfDelay: Infinity })
  monitor.on('line', (line) => {
    if (waiting && JSON.parse(line).params.name === NORMAL) {
      setImmediate(() => report({ event: 'normal-input-read', normalCalls }))
    }
  })
  monitor.on('close', () => process.disconnect())
}

function openProbe(t) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), CHILD], {
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true, env: {},
  })
  const exited = once(child, 'exit')
  t.after(() => child.kill())
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  return {
    call(id, name, args) {
      const request = { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }
      child.stdin.write(`${JSON.stringify(request)}\n`)
    },
    async expect(expected) {
      const line = await output.next()
      assert.equal(line.done, false, stderr || 'Probe exited before the expected event')
      assert.deepEqual(JSON.parse(line.value), expected)
    },
    change() {
      child.send('publish synthetic change')
    },
    async close() {
      child.stdin.end()
      assert.deepEqual(await exited, [0, null], stderr)
      assert.equal((await output.next()).done, true, 'Unexpected extra event from probe')
      assert.equal(stderr, '')
    },
  }
}

if (process.argv[2] === CHILD) {
  serveProbe()
} else {
  test('held panel refresh blocks a normal tool call already read from stdin', { timeout: 5000 }, async (t) => {
    const lab = openProbe(t)
    lab.call(1, PANEL, { after: 1, hold: true })
    await lab.expect({ event: 'waiting', revision: 1 })
    lab.call(2, NORMAL, { word: 'version' })
    await lab.expect({ event: 'normal-input-read', normalCalls: 0 })

    lab.change()
    await lab.expect({ event: 'changed', revision: 2 })
    await lab.expect(toolResult(1, snapshot(2)))
    await lab.expect(toolResult(2, { version: 'synthetic' }))
    await lab.close()
  })

  test('short panel reads return immediately when unchanged and pick up the next revision', { timeout: 5000 }, async (t) => {
    const lab = openProbe(t)
    lab.call(1, PANEL, {})
    await lab.expect(toolResult(1, snapshot(1)))

    lab.call(2, PANEL, { after: 1 })
    lab.call(3, NORMAL, { word: 'version' })
    await lab.expect(toolResult(2, { revision: 1, unchanged: true }))
    await lab.expect(toolResult(3, { version: 'synthetic' }))

    lab.change()
    await lab.expect({ event: 'changed', revision: 2 })
    lab.call(4, PANEL, { after: 1 })
    await lab.expect(toolResult(4, snapshot(2)))
    await lab.close()
  })
}
