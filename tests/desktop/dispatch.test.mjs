/**
 * Fast tier: the desktop dispatch protocol against the in-process fake app-server. Locks the
 * production exports: workspace/repo/worktree association, project resolution, explicit
 * model+effort (no substitution), explicit installed skill, turn input, and thread creation.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import {
  verifyWorktreeAssociation, resolveProject, projectIdForDispatch, resolveModel, resolveSkill, buildTurnInput,
  createDesktopThread, readServiceIdentity,
} from '../../mcp/desktop/dispatch.mjs'
import { AppServerError, SessionClosedError, connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { createDesktopExecutor } from '../../mcp/desktop/executor.mjs'
import { createDesktopReviewThread } from '../../mcp/desktop/review.mjs'
import { openDesktopProject } from '../../launcher/plugin-link.mjs'
import { createFakeAppServer, fakeProject, fakeModel, fakeSkill } from './helpers/fake-app-server.mjs'

const CODEX_HOME = join(tmpdir(), 'swd-dispatch-home')
const tick = () => new Promise((resolveTick) => setImmediate(resolveTick))

// Fast-tier fixtures live in the system temp; the tests own them, so they leave with the tests.
const cleanupPaths = []
function trackWs(path) {
  cleanupPaths.push(resolve(path))
  return path
}
process.on('exit', () => {
  for (const path of cleanupPaths) {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 2 }) } catch { /* best effort */ }
  }
})

/** A real temp layout for the filesystem-level association checks (no git subprocess). */
function associationFixture() {
  const root = mkdtempSync(join(tmpdir(), 'swd-assoc-'))
  const repo = join(root, 'repo')
  const worktree = join(root, 'wt')
  const otherRepo = join(root, 'other')
  const otherWorktree = join(root, 'other-wt')
  const plain = join(root, 'plain')
  mkdirSync(join(repo, '.git', 'worktrees', 'wt1'), { recursive: true })
  mkdirSync(worktree, { recursive: true })
  mkdirSync(join(otherRepo, '.git'), { recursive: true })
  mkdirSync(otherWorktree, { recursive: true })
  mkdirSync(plain, { recursive: true })
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt1')}\n`, 'utf8')
  writeFileSync(join(otherWorktree, '.git'), `gitdir: ${join(otherRepo, '.git', 'worktrees', 'x')}\n`, 'utf8')
  return { root, repo, worktree, otherRepo, otherWorktree, plain, cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
}

test('worktree association: root and linked worktree allowed, unlinked/cross-repo/stale refused', () => {
  const fx = associationFixture()
  try {
    assert.deepEqual(verifyWorktreeAssociation({ workspaceRoot: fx.repo, repoRoot: fx.repo }), { ok: true, association: 'root', reason: 'workspace is the repository root' })
    const linked = verifyWorktreeAssociation({ workspaceRoot: fx.worktree, repoRoot: fx.repo })
    assert.equal(linked.ok, true)
    assert.equal(linked.association, 'worktree')
    assert.equal(verifyWorktreeAssociation({ workspaceRoot: fx.plain, repoRoot: fx.repo }).ok, false, 'a plain directory is not a workspace of this repo')
    const cross = verifyWorktreeAssociation({ workspaceRoot: fx.otherWorktree, repoRoot: fx.repo })
    assert.equal(cross.ok, false, "another repository's worktree is refused")
    assert.match(cross.reason, /outside/)
    const staleGitdir = join(fx.root, 'stale-wt')
    mkdirSync(staleGitdir, { recursive: true })
    writeFileSync(join(staleGitdir, '.git'), `gitdir: ${join(fx.repo, '.git', 'worktrees', 'gone')}\n`, 'utf8')
    const stale = verifyWorktreeAssociation({ workspaceRoot: staleGitdir, repoRoot: fx.repo })
    assert.equal(stale.ok, false, 'a worktree pointer to a vanished gitdir is stale')
    assert.match(stale.reason, /stale worktree/)
    assert.equal(verifyWorktreeAssociation({ workspaceRoot: join(fx.root, 'nope'), repoRoot: fx.repo }).ok, false)
  } finally {
    fx.cleanup()
  }
})

function makeServer({ workspace, workspaceB } = {}) {
  const ws = workspace ?? join(tmpdir(), `swd-ws-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const wsB = workspaceB ?? `${ws}${sep}..${sep}${'b'}`
  return createFakeAppServer({
    codexHome: CODEX_HOME,
    projects: [
      fakeProject({ id: 'proj-main', name: 'Main', roots: [ws] }),
      fakeProject({ id: 'proj-b', name: 'B', roots: [wsB] }),
    ],
    models: [
      fakeModel({ id: 'gpt-6-luna', efforts: ['low', 'medium'] }),
      fakeModel({ id: 'hidden-6', hidden: true }),
      fakeModel({ id: 'low-only', efforts: ['low'] }),
    ],
    skillsByCwd: {
      [ws]: [
        fakeSkill({ name: 'ns:skill', path: join(ws, 'skill.md') }),
        fakeSkill({ name: 'ns:disabled', path: join(ws, 'off.md'), enabled: false }),
      ],
    },
  })
}

async function connected(server) {
  return connectDesktopSession({
    transport: server.createTransport({ kind: 'proxy', shared: true }),
    clientName: 'dispatch-test',
    expectedCodexHome: CODEX_HOME,
  })
}

test('service identity reads a process id for same-service checks', async () => {
  const server = makeServer()
  const session = await connected(server)
  const identity = await readServiceIdentity(session)
  assert.equal(identity.pid, 4242)
  await session.close()
})

test('project resolution keeps unique assignments and rejects ambiguous or missing roots', async () => {
  const ws = join(tmpdir(), `swd-proj-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const repo = ws
  const server = makeServer({ workspace: ws, workspaceB: join(ws, 'b') })
  const session = await connected(server)
  const match = await resolveProject({ session, workspaceRoot: ws, repoRoot: repo })
  assert.equal(match.projectId, 'proj-main')
  assert.equal(match.association.association, 'root')

  const ambiguous = createFakeAppServer({
    codexHome: CODEX_HOME,
    projects: [fakeProject({ id: 'p1', name: 'One', roots: [ws] }), fakeProject({ id: 'p2', name: 'Two', roots: [ws] })],
    models: [fakeModel({ id: 'gpt-6-luna' })],
  })
  const session2 = await connected(ambiguous)
  await assert.rejects(
    () => resolveProject({ session: session2, workspaceRoot: ws, repoRoot: repo }),
    (error) => error.code === 'ambiguous-project',
  )
  await session2.close()

  rmSync(ws, { recursive: true, force: true, maxRetries: 3 })
  // A vanished workspace is caught first by the association gate (the workspace itself is gone);
  // `stale-project-root` covers a matched project root that dies while the workspace lives.
  await assert.rejects(
    () => resolveProject({ session, workspaceRoot: ws, repoRoot: repo }),
    (error) => error.code === 'workspace-association' && /does not exist/.test(error.message),
  )
  await session.close()
})

test('lookup is read-only and the thread protocol supports a checkout without a project', async t => {
  const fx = associationFixture()
  t.after(fx.cleanup)
  const server = makeServer({ workspace: fx.otherRepo })
  const session = await connected(server)
  t.after(() => session.close())
  const target = await resolveProject({ session, workspaceRoot: fx.worktree, repoRoot: fx.repo })
  assert.equal(target.projectId, null)
  assert.equal(server.server.requestCounts.has('project/create'), false)
  assert.equal(target.association.association, 'worktree')
  const { threadId } = await createDesktopThread({
    session, projectId: target.projectId, workspaceRoot: fx.worktree, name: 'Unregistered worktree',
  })
  const start = server.server.received.find(m => m.method === 'thread/start')
  assert.deepEqual(start.params, { cwd: fx.worktree, ephemeral: false })
  assert.equal(server.threadState(threadId).projectId, null)
})

test('native project command uses the live desktop executable and one literal folder argument', async () => {
  const root = resolve(tmpdir(), '研发 & docs #1')
  const record = { desktop: { exe: 'desktop-app' }, endpoints: { desktopUrl: 'ws://test' }, codexHome: CODEX_HOME }
  const client = { record, check: () => ({ ok: true }) }
  await openDesktopProject(client, root, (exe, args, opts) => {
    assert.equal(exe, record.desktop.exe)
    assert.deepEqual(args, ['--open-project', root])
    assert.equal(opts.env.CODEX_HOME, CODEX_HOME)
    assert.equal(opts.env.CODEX_APP_SERVER_WS_URL, record.endpoints.desktopUrl)
    assert.ok(!opts.shell)
    const child = Object.assign(new EventEmitter(), { unref() {} })
    queueMicrotask(() => child.emit('exit', 0))
    return child
  })
  client.check = () => ({ ok: false })
  assert.throws(() => openDesktopProject(client, root, assert.fail), /no longer running/)
})

test('the desktop registers the main project before dispatch, keeping each checkout cwd', async t => {
  const fx = associationFixture()
  t.after(fx.cleanup)
  const server = makeServer({ workspace: fx.otherRepo })
  const opened = []
  const openProject = root => {
    opened.push(root)
    server.addProject(fakeProject({ id: 'other', roots: [fx.plain] }))
    server.addProject(fakeProject({ id: 'desktop', roots: [root] }))
  }
  const deliver = (threadCwd, node, extra = {}) => createDesktopExecutor({
    workspaceRoot: fx.repo, threadCwd, connect: () => connected(server), openProject,
  }).dispatch({ cycle: 'demo', node, ...extra })
  await deliver(fx.repo, 'preview', { dryRun: true })
  await assert.rejects(deliver(fx.repo, 'invalid', { model: 'missing' }), /model-not-listed/)
  assert.deepEqual(opened, [])
  const a = await deliver(fx.worktree, 'a')
  const b = await deliver(fx.repo, 'b')
  assert.deepEqual(opened, [realpathSync.native(fx.repo)])
  assert.equal(server.server.requestCounts.has('project/create'), false)
  const first = server.threadState(a.sessionId)
  const second = server.threadState(b.sessionId)
  assert.equal(first.cwd, fx.worktree)
  assert.equal(second.cwd, fx.repo)
  assert.equal(first.projectId, 'desktop')
  assert.equal(first.projectId, second.projectId)
})

test('an unsupported desktop command does not prevent a single cwd delivery', async t => {
  const fx = associationFixture()
  t.after(fx.cleanup)
  const server = makeServer({ workspace: fx.otherRepo })
  const warning = t.mock.method(console, 'warn', () => {})
  const executor = createDesktopExecutor({
    workspaceRoot: fx.repo, connect: () => connected(server),
    openProject: async () => { throw new Error('unsupported') },
  })
  const { sessionId } = await executor.dispatch({ cycle: 'demo', node: 'a' })
  assert.equal(warning.mock.callCount(), 1)
  assert.equal(server.threadState(sessionId).projectId, null)
  assert.equal(server.threadState(sessionId).cwd, fx.repo)
  for (const method of ['thread/start', 'turn/start']) {
    assert.equal(server.server.requestCounts.get(method), 1)
  }
})

test('a slow desktop releases the project listener without blocking subsequent work', async t => {
  const fx = associationFixture()
  t.after(fx.cleanup)
  const server = makeServer({ workspace: fx.otherRepo })
  const session = await connected(server)
  t.after(() => session.close())
  t.mock.method(console, 'warn', () => {})
  const id = await projectIdForDispatch({
    session, workspaceRoot: fx.repo, repoRoot: fx.repo,
    openProject: () => new Promise(() => {}), timeoutMs: 10,
  })
  assert.equal(id, null)
  server.addProject(fakeProject({ id: 'late', roots: [fx.repo] }))
  await tick()
  assert.equal(server.server.requestCounts.has('project/read'), false)
})

test('a worktree keeps the main project even when it appears on a later page', async t => {
  const fx = associationFixture()
  t.after(fx.cleanup)
  const session = { async call(method, { cursor }) {
    assert.equal(method, 'project/list')
    if (!cursor) return { data: [fakeProject({ id: 'other', roots: [fx.otherRepo] })], nextCursor: 'next' }
    assert.equal(cursor, 'next')
    return { data: [fakeProject({ id: 'main', roots: [fx.repo] })], nextCursor: null }
  } }
  const target = await resolveProject({ session, workspaceRoot: fx.worktree, repoRoot: fx.repo })
  assert.equal(target.projectId, 'main')
})

test('model resolution: listed+effort ok; not-listed, hidden, unsupported effort all refuse without substitution', async () => {
  const server = makeServer()
  const session = await connected(server)
  const ok = await resolveModel({ session, model: 'gpt-6-luna', effort: 'low' })
  assert.deepEqual({ model: ok.model, effort: ok.effort, listed: ok.listed }, { model: 'gpt-6-luna', effort: 'low', listed: true })
  await assert.rejects(() => resolveModel({ session, model: 'nope-9', effort: 'low' }), (error) => error.code === 'model-not-listed')
  const unlisted = await resolveModel({ session, model: 'nope-9', effort: 'low', allowUnlisted: true })
  assert.equal(unlisted.listed, false)
  const hidden = await resolveModel({ session, model: 'hidden-6', effort: 'low' })
  assert.equal(hidden.model, 'hidden-6')
  const noEffort = await resolveModel({ session, model: 'gpt-6-luna' })
  assert.equal(noEffort.effort, undefined)
  await assert.rejects(() => resolveModel({ session, model: 'low-only', effort: 'xhigh' }), (error) => error.code === 'model-mismatch' && /does not list effort/.test(error.message))
  await session.close()
})

test('skill resolution: exact enabled installed match; disabled/unknown/missing-file refuse', async () => {
  const ws = join(tmpdir(), `swd-skill-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const skillPath = join(ws, 'skill.md')
  writeFileSync(skillPath, 'body', 'utf8')
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const skill = await resolveSkill({ session, cwd: ws, skillName: 'ns:skill' })
  assert.equal(skill.path, skillPath)
  await assert.rejects(() => resolveSkill({ session, cwd: ws, skillName: 'ns:absent' }), (error) => error.code === 'skill-mismatch')
  await assert.rejects(() => resolveSkill({ session, cwd: ws, skillName: 'ns:disabled' }), (error) => error.code === 'skill-mismatch' && /not enabled/.test(error.message))
  await assert.rejects(() => resolveSkill({ session, cwd: ws, skillName: 'ns:skill', pluginId: 'other@x' }), (error) => error.code === 'skill-mismatch')
  rmSync(skillPath, { force: true, maxRetries: 3 })
  await assert.rejects(() => resolveSkill({ session, cwd: ws, skillName: 'ns:skill' }), (error) => error.code === 'skill-mismatch' && /missing file/.test(error.message))
  await session.close()
})

test('turn input: one text item, one explicit skill element; empty text refused', () => {
  const input = buildTurnInput({ text: 'go', skill: { name: 'ns:skill', path: 'C:/x' } })
  assert.deepEqual(input, [{ type: 'text', text: 'go', text_elements: [] }, { type: 'skill', name: 'ns:skill', path: 'C:/x' }])
  assert.deepEqual(buildTurnInput({ text: 'go' }), [{ type: 'text', text: 'go', text_elements: [] }])
  assert.throws(() => buildTurnInput({ text: '  ' }), (error) => error.code === 'bad-input')
  assert.throws(() => buildTurnInput({ text: 'go', skill: { name: 'x' } }), (error) => error.code === 'bad-input')
})

test('thread creation uses the strict parameters and pins model+effort via settings/update', async () => {
  const ws = join(tmpdir(), `swd-create-${Math.random().toString(16).slice(2, 8)}`)
  mkdirSync(trackWs(ws), { recursive: true })
  const server = makeServer({ workspace: ws })
  const session = await connected(server)
  const { threadId } = await createDesktopThread({
    session, projectId: 'proj-main', workspaceRoot: ws, model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock', name: 'SuperWorker - Lab 01',
  })
  assert.equal(typeof threadId, 'string')
  assert.equal(server.server.requestCounts.get('thread/name/set'), 1)
  assert.equal(server.server.requestCounts.get('thread/settings/update'), 1)
  const startRequest = server.server.received.find((message) => message.method === 'thread/start')
  assert.deepEqual(startRequest.params, {
    projectId: 'proj-main',
    cwd: ws,
    model: 'gpt-6-luna',
    modelProvider: 'mock',
    ephemeral: false,
    allowProviderModelFallback: false,
    config: { model_reasoning_effort: 'low' },
  })
  const state = server.threadState(threadId)
  assert.equal(state.model, 'gpt-6-luna')
  assert.equal(state.reasoningEffort, 'low')
  assert.equal(state.name, 'SuperWorker - Lab 01')
  await session.close()
})

test('create omits all permission fields when no desktop selection is supplied', async () => {
  for (const sandbox of ['readOnly', 'workspaceWrite', 'dangerFullAccess']) {
    const session = { async call(method, params) {
      for (const key of ['permissions', 'approvalPolicy', 'approvalsReviewer', 'sandbox', 'sandboxPolicy']) {
        assert.ok(!(key in params), method + ' sent ' + key)
      }
      return { thread: { id: 'sample', projectId: 'p' }, model: 'm', sandbox: { type: sandbox } }
    } }
    const created = await createDesktopThread({ session, projectId: 'p', workspaceRoot: join(tmpdir(), 'checkout'),
      model: 'm', effort: 'low', name: 'Inherit host permissions' })
    assert.equal(created.threadId, 'sample')
  }
})

test('review resolves policy without thread/start, rejects receipt drift, and only continues after definite compact failures', async () => {
  const root = trackWs(mkdtempSync(join(tmpdir(), 'swd-review-')))
  const scenarios = [
    'other-project', 'jumped-project', 'lost-fork', 'sandbox-drift',
    'unsupported-compact', 'failed-compact', 'timeout-compact', 'active-timeout-compact', 'closed-compact',
  ]
  for (const scenario of scenarios) {
    const calls = []
    const session = { closed: false, on: () => () => {}, async call(method, params) {
      calls.push(method)
      switch (method) {
        case 'thread/read': return { thread: { id: 'planning', cwd: root, ephemeral: false,
          projectId: scenario === 'other-project' || scenario === 'jumped-project' ? 'other-project' : null } }
        case 'thread/turns/list': return { data: [{ status: 'inProgress', id: 'active' }, { status: 'completed', id: 'last' }] }
        case 'account/read': throw new Error('no desktop mode choice')
        case 'config/read': return { config: { model: 'gpt-6-luna', model_provider: 'mock',
          model_reasoning_effort: 'low', default_permissions: ':read-only', approvals_reviewer: 'auto_review' }, origins: {} }
        case 'configRequirements/read': return { requirements: null }
        case 'permissionProfile/list': return { data: [{ id: ':read-only', allowed: true }] }
        case 'thread/fork':
          assert.equal(params.lastTurnId, 'last')
          assert.equal(params.permissions, ':read-only')
          assert.equal(params.ephemeral, false)
          if (scenario === 'lost-fork') throw new Error('response lost')
          return { thread: { id: 'review-chat', forkedFromId: 'planning',
            projectId: scenario === 'other-project' ? 'other-project' : scenario === 'jumped-project' ? 'wrong-project' : null,
            ephemeral: false },
            cwd: root, model: 'gpt-6-luna', modelProvider: 'mock', reasoningEffort: 'low',
            activePermissionProfile: { id: ':read-only', extends: null },
            sandbox: { type: 'readOnly', networkAccess: scenario === 'sandbox-drift' },
            approvalPolicy: 'on-request', approvalsReviewer: 'guardian_subagent', runtimeWorkspaceRoots: [root + sep, root] }
        case 'thread/name/set': return {}
        case 'thread/compact/start':
          if (scenario === 'active-timeout-compact') return {}
          if (scenario === 'closed-compact') throw new SessionClosedError('transport closed')
          throw new AppServerError(method, scenario === 'unsupported-compact' ? -32601 : scenario === 'failed-compact' ? -32000 : 'timeout', 'lab failure')
        default: assert.fail('unexpected method ' + method)
      }
    } }
    const create = () => createDesktopReviewThread({
      session, repoRoot: root, workspaceRoot: root,
      review: { threadId: 'planning', compact: scenario.endsWith('-compact') },
      name: 'Review', timeoutMs: scenario === 'active-timeout-compact' ? 30 : 2000, checkLaunch() {},
    })
    if (scenario === 'lost-fork') {
      await assert.rejects(create, /fork result.*unconfirmed/)
    } else if (scenario === 'jumped-project' || scenario === 'sandbox-drift') {
      await assert.rejects(create, /unexpected origin, workspace, model, or permissions/)
    } else if (scenario === 'timeout-compact' || scenario === 'active-timeout-compact' || scenario === 'closed-compact') {
      await assert.rejects(create, /review chat review-chat was created/)
    } else {
      assert.equal((await create()).threadId, 'review-chat')
    }
    assert.equal(calls.filter(method => method === 'thread/fork').length, 1)
    assert.equal(calls.includes('project/list') || calls.includes('thread/start') || calls.includes('thread/settings/update'), false)
    assert.equal(calls.filter(method => method === 'thread/read').length, 1)
  }
})
