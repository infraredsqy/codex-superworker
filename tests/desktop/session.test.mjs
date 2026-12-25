/**
 * Fast tier: the desktop session client against an in-process fake app-server. No child
 * process, no network, no timers beyond explicit bounded timeouts. Locks: the codexHome pin,
 * the client-side method allowlist (red lines never sent, never grantable), one request per
 * call with no retry, event subscription semantics, bounded timeouts, and close semantics.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { MethodRefusedError, AppServerError, SessionClosedError, sameFilePath, isInside } from '../../mcp/desktop/session.mjs'
import { createFakeAppServer, fakeProject, fakeModel, fakeSkill } from './helpers/fake-app-server.mjs'

const CODEX_HOME = join(tmpdir(), 'swd-fake-home')

function makeServer(overrides = {}) {
  return createFakeAppServer({
    codexHome: CODEX_HOME,
    projects: [fakeProject({ id: 'proj-1', name: 'Lab', roots: [join(tmpdir(), 'swd-fake-ws')] })],
    models: [fakeModel({ id: 'gpt-6-luna', efforts: ['low', 'medium'] }), fakeModel({ id: 'hidden-6', hidden: true })],
    skillsByCwd: { [join(tmpdir(), 'swd-fake-ws')]: [fakeSkill({ name: 'ns:skill', path: join(tmpdir(), 'swd-fake-ws', 'SKILL.md') })] },
    ...overrides,
  })
}

async function connected(server, connectOptions = {}) {
  const session = await connectDesktopSession({
    transport: server.createTransport({ kind: 'proxy', shared: true }),
    clientName: 'desktop-session-test',
    expectedCodexHome: CODEX_HOME,
    ...connectOptions,
  })
  return session
}

test('handshake pins codexHome: a mismatched answer is disconnected before any other call', async () => {
  const server = makeServer({ codexHome: join(tmpdir(), 'swd-other-home') })
  await assert.rejects(
    () => connected(server),
    (error) => error instanceof AppServerError && error.appServerCode === 'codex-home-mismatch',
  )
  // The client disconnected its transport: a later call answers "closed", not "proceed".
  const transport = server.createTransport({ kind: 'proxy', shared: true })
  const session = await connectDesktopSession({
    transport,
    clientName: 'post-refusal',
    expectedCodexHome: join(tmpdir(), 'yet-another-home'),
  }).catch((error) => ({ __failed: error }))
  assert.ok(session.__failed !== undefined || session.closed === true)
})

test('a refused handshake closes the underlying transport too: nothing is left open', async () => {
  const server = makeServer({ codexHome: join(tmpdir(), 'swd-stranger-home') })
  const transport = server.createTransport({ kind: 'proxy', shared: true })
  await assert.rejects(
    () => connectDesktopSession({ transport, clientName: 'mismatch-closer', expectedCodexHome: CODEX_HOME }),
    (error) => error instanceof AppServerError && error.appServerCode === 'codex-home-mismatch',
  )
  // The caller never got a session object, so the refusal itself must tear the transport down
  // (a real proxy bridge child would otherwise outlive the refused connection): writing on it
  // now fails instead of reaching the server.
  assert.throws(
    () => transport.writeLine(JSON.stringify({ id: 99, method: 'initialized', params: {} })),
    /transport is closed/,
  )
  assert.equal(server.server.requestCounts.get('initialized'), undefined, 'the refused transport sent nothing further')
})

test('the allowlist refuses red-line and unknown methods before any byte is written, and grants cannot widen the red lines', async () => {
  const server = makeServer()
  const session = await connected(server)
  await assert.rejects(() => session.call('thread/queue/add', { threadId: 't' }), MethodRefusedError)
  await assert.rejects(() => session.call('thread/goal/set', { threadId: 't', goal: {} }), MethodRefusedError)
  await assert.rejects(() => session.call('thread/goal/clear', { threadId: 't' }), MethodRefusedError)
  await assert.rejects(() => session.call('plugin/list', {}), MethodRefusedError)
  await assert.rejects(() => session.call('mcpServer/tool/call', {}), MethodRefusedError)
  // Nothing reached the fake server: the refusals are client-side.
  for (const method of ['thread/queue/add', 'thread/goal/set', 'thread/goal/clear', 'plugin/list', 'mcpServer/tool/call']) {
    assert.equal(server.server.requestCounts.get(method), undefined, `${method} must never be sent`)
  }
  await assert.rejects(
    () => connected(server, { grants: ['thread/queue/add'] }),
    /hard-refused red line/,
  )
  await session.close()
})

test('a granted extra method is callable; an unanswered call times out exactly once with no automatic retry', async () => {
  const server = makeServer()
  server.server.ignoreMethods.add('thread/read')
  const session = await connected(server, { grants: ['project/create'] })
  assert.equal(session.allows('project/create'), true)
  await assert.rejects(
    () => session.call('thread/read', { threadId: 't' }, { timeoutMs: 150 }),
    (error) => error instanceof AppServerError && error.appServerCode === 'timeout',
  )
  assert.equal(server.server.requestCounts.get('thread/read'), 1, 'no automatic retry: one request, one timeout')
  await session.close()
})

test('app-server errors surface as AppServerError with the server code', async () => {
  const server = makeServer()
  server.server.errorMethods.set('thread/read', { code: -32600, message: 'thread not found' })
  const session = await connected(server)
  await assert.rejects(
    () => session.call('thread/read', { threadId: 'missing' }),
    (error) => error instanceof AppServerError && error.appServerCode === -32600 && error.message.includes('thread not found'),
  )
  await session.close()
})

test('a transport close rejects pending calls once and marks the session closed', async () => {
  const server = makeServer()
  server.server.ignoreMethods.add('thread/read')
  const session = await connected(server)
  const pending = session.call('thread/read', { threadId: 't' }, { timeoutMs: 5000 })
  const transport = session.transportRef
  transport.close()
  await assert.rejects(() => pending, (error) => error instanceof SessionClosedError)
  assert.equal(session.closed, true)
  await assert.rejects(() => session.call('server/diagnostics', {}), SessionClosedError)
  session.close()
})

test('events are subscribable with predicates and bounded waits; server-initiated requests are declined without hanging the feed', async () => {
  const server = makeServer()
  const session = await connected(server)
  const seen = session.waitEvent('thread/started', { timeoutMs: 2000 })
  server.emitEvent('thread/started', { thread: { id: 't1' } })
  const event = await seen
  assert.equal(event?.thread?.id, 't1')
  const filtered = session.waitEvent('thread/status/changed', { predicate: (params) => params?.status?.type === 'idle', timeoutMs: 300 })
  server.emitEvent('thread/status/changed', { status: { type: 'active' } })
  server.emitEvent('thread/status/changed', { status: { type: 'idle' } })
  const idle = await filtered
  assert.equal(idle?.status?.type, 'idle')
  // Destructured use must work exactly like a method call: waitEvent is closure-bound, never
  // `this`-bound (a destructure-and-call used to throw TypeError).
  const { waitEvent } = session
  const destructured = waitEvent('turn/started', { timeoutMs: 2000 })
  server.emitEvent('turn/started', { turn: { id: 'u1' } })
  assert.equal((await destructured)?.turn?.id, 'u1')
  await assert.rejects(() => session.waitEvent('thread/started', { timeoutMs: 120 }), (error) => error instanceof AppServerError && error.appServerCode === 'timeout')
  await session.close()
})

test('recentEvents keeps a bounded ring for diagnostics', async () => {
  const server = makeServer()
  const session = await connected(server)
  for (let i = 0; i < 150; i += 1) server.emitEvent('thread/started', { thread: { id: `t${i}` } })
  const recent = session.recentEvents()
  assert.ok(recent.length <= 100)
  assert.equal(recent[recent.length - 1].params.thread.id, 't149')
  await session.close()
})

test('interruptBestEffort writes one interrupt line synchronously and reports whether it was written', async () => {
  const server = makeServer()
  const session = await connected(server)
  const written = session.interruptBestEffort('thread-1', 'turn-9')
  assert.equal(written, true)
  assert.equal(server.server.requestCounts.get('turn/interrupt'), 1)
  session.close()
  assert.equal(session.interruptBestEffort('thread-1', 'turn-9'), false)
})

test('path helpers: case-insensitive equality on Windows and inside checks', () => {
  const base = join(tmpdir(), 'swd-paths')
  assert.equal(sameFilePath(join(base, 'WS'), join(base, 'ws')), process.platform === 'win32' ? true : false)
  assert.equal(sameFilePath(base, join(base, 'sub')), false)
  assert.equal(isInside(base, join(base, 'sub', 'deep')), true)
  assert.equal(isInside(base, join(base, 'sub2')), true)
  assert.equal(isInside(base, `${base}-sibling`), false)
})
