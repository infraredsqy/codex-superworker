import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { permitted } from './app-server.mjs'
import { externalDraft } from './draft-link.mjs'

const html = readFileSync(new URL('./probe.html', import.meta.url), 'utf8')
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1]
const caps = { message: { text: {} }, experimental: { 'openai/message': {} } }
const host = { hostCapabilities: caps, hostInfo: { name: 'stub', version: '0.1' }, protocolVersion: '2026-01-26' }

// Exercise the actual script with synthetic DOM events, without a live window or navigation.
function render({ standalone = false } = {}) {
  let timeout
  const log = []
  const element = () => ({ addEventListener(name, fn) { this[name] = fn } })
  const window = element()
  const nodes = Object.fromEntries([...html.matchAll(/id="(\w+)"/g)].map(m => [m[1], element()]))
  nodes.draft.disabled = nodes.confirm.disabled = true
  const parent = standalone ? window : { postMessage(data, origin) { log.push({ ...structuredClone(data), origin }) } }
  runInNewContext(script, {
    crypto, window, parent, document: { getElementById: id => nodes[id] },
    setTimeout: fn => { timeout = fn }, clearTimeout: () => { timeout = undefined },
  })
  const origin = 'https://test.invalid'
  const reply = (result, id = log[0].id, options = {}) => {
    window.message({ source: parent, origin, data: { jsonrpc: '2.0', id, result }, ...options })
  }
  const click = (checked = true, isTrusted = true) => {
    nodes.confirm.checked = checked
    nodes.confirm.change()
    nodes.draft.click({ isTrusted })
  }
  return { log, nodes, click, reply, origin, expire: () => timeout?.() }
}

test('transport permits only a memory-only test and the empty probe, never inference or queue writes', () => {
  const probe = { server: 'sw_draft_probe', tool: 'draft_probe', arguments: {} }
  const ephemeral = { ephemeral: true, allowProviderModelFallback: false }
  for (const lab of [false, true]) {
    for (const method of ['turn/start', 'thread/queue/add', 'thread/queue/start', 'thread/fork', 'thread/resume', 'ui/message']) {
      assert.equal(permitted(method, {}, lab), false)
    }
    assert.equal(permitted('thread/start', {}, lab), false)
    assert.equal(permitted('thread/start', { ephemeral: true }, lab), false)
    assert.equal(permitted('mcpServer/tool/call', { ...probe, arguments: { send: true } }, lab), false)
    assert.equal(permitted('mcpServer/tool/call', { ...probe, server: 'other' }, lab), false)
    assert.equal(permitted('mcpServer/tool/call', probe, lab), lab)
    assert.equal(permitted('thread/start', ephemeral, lab), lab)
    assert.equal(permitted('thread/read', {}, lab), true)
  }
})

test('on Windows the lab guard exits when a parent disappears even if the event loop stays busy',
  { skip: process.platform !== 'win32' }, async () => {
    const guard = fileURLToPath(new URL('parent-guard.cjs', import.meta.url))
    // The fixture has its own seven-second limit, even if the guard is broken.
    const launcher = `
      const child = require('node:child_process').spawn(process.execPath,
        ['--require', process.argv[1], '-e', 'setTimeout(() => process.exit(1), 7000); process.send("ready")'],
        { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
      child.once('message', () => {
        console.log(child.pid)
        child.disconnect()
        child.unref()
      })
    `
    const run = spawnSync(process.execPath, ['-e', launcher, guard],
      { encoding: 'utf8', windowsHide: true, timeout: 4000 })
    assert.equal(run.status, 0, run.stderr)
    const pid = Number(run.stdout.trim())
    assert.ok(pid > 0)
    for (let i = 0; i < 30; i++) {
      try { process.kill(pid, 0) } catch (e) {
        assert.equal(e.code, 'ESRCH')
        return
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail('guard did not release the fixture after parent exit')
  })

test('standalone, missing or malformed host capabilities never request drafts', () => {
  assert.deepEqual(render({ standalone: true }).log, [])
  for (const result of [null, {}, { ...host, protocolVersion: 'unknown' },
    ...[{}, { message: caps.message }, { experimental: caps.experimental }, { ...caps, message: { text: null } },
      { ...caps, experimental: { 'openai/message': true } }].map(hostCapabilities => ({ ...host, hostCapabilities }))]) {
    const ui = render()
    ui.reply(result)
    ui.reply(host)
    ui.click()
    assert.ok(ui.nodes.draft.disabled)
    assert.ok(!ui.log.some(m => m.method === 'ui/message'))
  }
})

test('foreign source, wrong ID, or late response cannot enable the action', () => {
  const ui = render()
  ui.reply(host, undefined, { source: {} })
  ui.reply(host, 'wrong-id')
  ui.click()
  ui.expire()
  ui.reply(host)
  ui.click()
  assert.deepEqual(ui.log.map(m => m.method), ['ui/initialize'])
})

test('exactly one inert new-draft request per view, gated by checkbox and trusted click', () => {
  const ui = render()
  ui.reply(host)
  ui.click(false)
  ui.click(true, false)
  assert.deepEqual(ui.log.map(m => m.method), ['ui/initialize', 'ui/notifications/initialized'])
  ui.click()
  const draft = ui.log[2]
  assert.equal(draft.origin, ui.origin)
  assert.equal(draft.method, 'ui/message')
  assert.match(ui.nodes.marker.textContent, /^SW-B-[0-9a-f]{16}$/)
  assert.deepEqual(draft.params, {
    role: 'user', content: [{ type: 'text', text: ui.nodes.marker.textContent }],
    _meta: { 'openai/message': { target: 'new', send: false } },
  })
  ui.click()
  ui.reply({}, draft.id, { origin: 'https://other.invalid' })
  assert.match(ui.nodes.state.textContent, /等待/)
  ui.reply({}, draft.id)
  assert.match(ui.nodes.state.textContent, /核对/)
  ui.click()
  assert.equal(ui.log.length, 3)
})

test('timeout, negative or ambiguous receipts stay closed with no resend', () => {
  for (const value of [undefined, null, { isError: true }, { unknown: 'unsupported' }]) {
    const ui = render()
    ui.reply(host)
    ui.click()
    if (value === undefined) ui.expire()
    else ui.reply(value, ui.log[2].id)
    ui.reply({}, ui.log[2].id)
    ui.click()
    assert.match(ui.nodes.state.textContent, /不重试/)
    assert.equal(ui.log.length, 3)
  }
})

test('lab server accepts empty entrypoint calls only and reads only its static HTML', () => {
  const calls = [
    ['initialize'], ['tools/list'], ['tools/call', { name: 'draft_probe', arguments: {} }],
    ['tools/call', { name: 'draft_probe', arguments: { send: true } }],
    ['resources/read', { uri: 'file:///foreign' }], ['resources/read', { uri: 'ui://superworker-lab/draft-v1' }],
    ['turn/start'], ['ui/message'],
  ]
  const cp = spawnSync(process.execPath, [fileURLToPath(new URL('probe-server.mjs', import.meta.url))], {
    input: calls.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n') + '\n',
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  })
  assert.equal(cp.status, 0)
  const result = cp.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(result[1].result.tools.length, 1)
  assert.deepEqual(result[1].result.tools[0]._meta.ui.visibility, ['app'])
  assert.match(result[2].result.content[0].text, /未发送/)
  assert.equal(result[5].result.contents[0].text, html)
  for (const index of [3, 4, 6, 7]) assert.ok(result[index].error)
})

test('plugin deep link carries a marker only, never auto-opens or replaces a confirmed draft', () => {
  const link = externalDraft(process.cwd())
  const route = new URL(link.panel).searchParams.get('path')
  assert.equal(route, '/draft/' + link.panelMarker)
  const init = url => ({ ...host, hostContext: { 'openai/deepLink': { url } } })
  const ui = render()
  ui.reply(init(route))
  assert.equal(ui.nodes.marker.textContent, link.panelMarker)
  assert.equal(ui.log.length, 2)
  ui.click()
  assert.equal(ui.log[2].params.content[0].text, link.panelMarker)
  for (const url of [route + '?send=true', '/draft/do-something', [route], 'https://invalid.example']) {
    const blocked = render()
    blocked.reply(init(url))
    blocked.click()
    assert.ok(!blocked.log.some(m => m.method === 'ui/message'))
  }
  const armed = render()
  armed.reply(init(route))
  armed.reply(null, null, { data: {
    jsonrpc: '2.0', method: 'openai/notifications/navigate', params: { url: '/draft/SW-B-1122334455667788' },
  } })
  armed.click()
  assert.equal(armed.log.length, 2)
})

test('external control uses a fresh marker and the absolute workspace only', () => {
  const first = externalDraft(process.cwd())
  const link = new URL(first.url)
  assert.equal(link.protocol, 'codex:')
  assert.equal(link.hostname, 'new')
  assert.deepEqual([...link.searchParams], [['path', first.workspace], ['prompt', first.marker]])
  assert.match(first.marker, /^SW-C-[0-9a-f]{16}$/)
  assert.notEqual(first.marker, externalDraft(process.cwd()).marker)
  assert.throws(() => externalDraft('.'))
})
