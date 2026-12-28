/**
 * Windows full tier: the installed CLI launcher, a surrogate desktop, and a real App Server
 * loading the installed plugin itself. The test sends no socket/exe overrides to the MCP
 * server. A mock model sees exactly one turn per dispatched node. Core owns claims, session
 * notes, retries, and settlement — there is no shadow desktop-delivery ledger or token.
 *
 *   node --test --test-force-exit tests/desktop/installed-launcher-lab.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { PLUGIN_ID } from '../../install/install.mjs'
import { describeLaunch } from '../../launcher/plugin-link.mjs'
import { applyPrivateAcl } from '../../launcher/platforms/win32.mjs'
import { createDesktopThread } from '../../mcp/desktop/dispatch.mjs'
import { deliveryThreadName } from '../../mcp/desktop/executor.mjs'
import { connectDesktopSession, isInside } from '../../mcp/desktop/session.mjs'
import { createProxyTransport } from '../../mcp/desktop/transport.mjs'
import { resolveCodexExe } from '../../launcher/platforms/common.mjs'
import { makeLabEnv, startMockModel } from './helpers/lab.mjs'
import { controlCommand, readControlInfo, writeHome } from './helpers/launcher-control.mjs'
import { createDshDoorDouble, doorRecord, writeDoorFile } from '../dsh/helpers/door-double.mjs'

const repo = resolve(import.meta.dirname, '../..')
const surrogate = join(import.meta.dirname, 'helpers', 'launcher-electron.mjs')
const model = 'gpt-6-luna'
const effort = 'high'

function run(exe, args, { env, cwd }) {
  const child = spawnSync(exe, args, { env, cwd, windowsHide: true, encoding: 'utf8', timeout: 90000 })
  assert.equal(child.status, 0, String(child.error ?? (child.stderr || child.stdout)).slice(-600))
  return child.stdout
}

async function install(base, mock) {
  const workspace = join(base, 'workspace')
  const userHome = base
  const codexHome = join(userHome, '.codex')
  const root = join(base, 'L', 'app')
  const artifact = join(base, 'pack')
  const info = join(base, 'peer.txt')
  const env = makeLabEnv({ userHome, codexHome })
  env.LOCALAPPDATA = join(base, 'L')
  env.ALL_PROXY = env.HTTPS_PROXY
  for (const dir of [workspace, env.APPDATA, env.LOCALAPPDATA]) mkdirSync(dir, { recursive: true })
  writeHome(codexHome, await mock.ready())
  applyPrivateAcl(codexHome)
  const exe = resolveCodexExe()
  run(process.execPath, [join(repo, 'scripts', 'pack.mjs'), '--out', artifact], { cwd: base, env })
  const cli = (action, args = []) => JSON.parse(run(process.execPath, [
    join(artifact, 'install', 'install.mjs'), action, '--json', '--root', root,
    '--codex-home', codexHome, '--codex-exe', exe, ...args,
  ], { env, cwd: artifact }))
  const bootstrap = join(base, 'bootstrap.cjs')
  writeFileSync(bootstrap, `require('node:child_process').spawn(process.execPath,
    [...process.argv.slice(2), '--proxy-server=127.0.0.1:2'], { windowsHide: true, stdio: 'ignore' })`)
  const chain = [process.execPath, bootstrap, surrogate, join(root, 'app', 'mcp', 'desktop', 'wsclient.mjs'), codexHome, info]
  const entry = ['--entry-exe', process.execPath, '--entry-chain', JSON.stringify(chain), '--desktop-loopback-proxy']
  assert.deepEqual(cli('preview', entry).wouldRefuse, [])
  const installation = cli('install', entry)
  assert.equal(installation.action, 'installed')
  assert.equal(installation.registration.state, 'registered')
  const installedPath = installation.registration.installedPath
  assert.ok(existsSync(join(installedPath, 'mcp', 'desktop-binding.json')))

  run('git', ['init'], { env, cwd: workspace })
  const packageRoot = join(root, 'app', 'vendor', 'superworker-core')
  const engine = await import(pathToFileURL(join(packageRoot, 'dist', 'index.mjs')).href)
  const init = await engine.answer(['init', '--no-own-repo', '--preset', 'code'], {
    root: workspace, packageRoot, pluginsDir: join(packageRoot, 'plugins'),
    drivingHost: 'codex', language: 'zh', homeDir: userHome,
  })
  assert.equal(init.code, 0, init.stderr)
  return { root, workspace, codexHome, env, exe, info, cli, installedPath, engine, packageRoot }
}

async function waitState(stateRoot, expected) {
  const deadline = Date.now() + 5000
  for (;;) {
    const launch = describeLaunch({ stateRoot })
    if (launch.state === expected) return launch
    if (Date.now() > deadline) throw new Error('expected launcher state ' + expected + ', saw ' + (launch.state ?? launch.code))
    await sleep(50)
  }
}

async function withDesktop(lab, { registerProject }, exercise) {
  const { root, workspace, codexHome, env, exe, info } = lab
  const stateRoot = join(root, 'state')
  const child = spawn(process.execPath, [
    join(root, 'app', 'launcher', 'desktop-launcher.mjs'),
    '--config', join(root, 'config', 'launcher.json'), '--state-root', stateRoot,
  ], { env, cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log = (log + data).slice(-1200) })
  const exit = new Promise(resolveExit => child.once('exit', resolveExit))
  let peer, session
  try {
    peer = await readControlInfo(info, { timeoutMs: 30000 })
    const launch = await waitState(stateRoot, 'open')
    assert.equal(launch.service.pid, peer.readyPid)
    assert.equal(launch.desktop.exe, process.execPath)
    assert.ok(launch.desktop.peerPid > 0 && launch.desktop.pid > 0)
    assert.notEqual(launch.desktop.peerPid, launch.desktop.pid)
    assert.ok(!JSON.stringify(launch).includes('127.0.0.1:2'))
    const connect = async () => {
      const transport = await createProxyTransport({ exe, sock: launch.endpoints.sockPath, env })
      session = await connectDesktopSession({
        clientName: 'installed-lab', transport, expectedCodexHome: codexHome,
        grants: ['project/create', 'mcpServerStatus/list', 'mcpServer/tool/call', 'config/batchWrite'],
      })
      return session
    }
    await connect()
    const project = registerProject
      ? (await session.call('project/create', {
        name: 'Installed launcher lab', roots: [{ path: workspace }], idempotencyKey: randomUUID(),
      })).project
      : null
    const { threadId } = await createDesktopThread({
      session, projectId: project?.id, workspaceRoot: workspace, name: 'Controller',
      model, effort, modelProvider: 'mock',
    })
    const status = await session.call('mcpServerStatus/list', { threadId })
    const plugin = status.data.find(item => item.name === 'superworker')
    assert.equal(plugin?.pluginId, PLUGIN_ID)
    assert.equal(plugin.runtimeStatus, 'connected')
    const call = async (word, args, { from = threadId, refused = false } = {}) => {
      const result = await session.call('mcpServer/tool/call', {
        threadId: from, server: 'superworker', tool: 'superworker',
        arguments: { word, args, cwd: workspace },
      }, { timeoutMs: 30000 })
      const text = result.content.map(item => item.text ?? '').join('')
      assert.equal(result.isError === true, refused, word + ': ' + text.slice(0, 600))
      return text
    }
    const normalize = value => value.replaceAll('\\', '/').toLowerCase()
    const version = await call('version', [])
    assert.ok(normalize(version).includes(normalize(join(lab.installedPath, 'vendor', 'superworker-core'))))
    return await exercise({ lab, project, threadId, session, connect, call, peer, launcherPid: child.pid, stateRoot, launchId: launch.launchId, log: () => log })
  } catch (error) {
    error.message += '\n' + log
    throw error
  } finally {
    session?.close()
    try {
      if (peer) assert.equal(await controlCommand(peer.port, 'quit'), 'quitting')
      if (peer) assert.equal(await Promise.race([exit, sleep(15000, 'timeout', { ref: false })]), 0, log)
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 })
      }
    }
  }
}

async function prepare({ call }, cycle) {
  await call('cycle', ['create', cycle, '--title', cycle])
  const node = /Node created: ([0-9a-f-]{36})/.exec(await call('dag', ['add', 'Installed delivery ' + cycle]))?.[1]
  assert.ok(node)
  await call('config', ['set', 'host', 'codex', '--node', node])
  await call('config', ['set', 'model', model, '--host', 'codex', '--effort', effort, '--node', node])
  await call('hold', [node, '--cycle', cycle])
  return { cycle, node }
}

test('installed Codex delivers by cwd when the surrogate lacks --open-project, then advances to the next host',
  { skip: process.platform !== 'win32' && 'Windows installer and desktop surrogate' }, async () => {
    const base = mkdtempSync(join(process.env.LOCALAPPDATA, 'sw-'))
    const mock = startMockModel()
    const door = createDshDoorDouble()
    try {
      applyPrivateAcl(base)
      const lab = await install(base, mock)
      const { workspace, engine, packageRoot } = lab
      const cycle = 'installed-relay'
      lab.env.SW_DOORS_DIR = join(base, '.superworker', 'doors')
      const doors = join(base, '.dsh', 'superworker', 'doors')
      const port = await door.listen()
      await writeDoorFile(doors, doorRecord({ pid: process.pid, port, token: door.token }))
      lab.env.SW_DSH_DOORS_DIR = doors
      await withDesktop(lab, { registerProject: false }, async ({ session, connect, call, peer, log, launcherPid }) => {
        const waitFor = async (fn, label) => {
          const end = Date.now() + 15000
          while (!await fn()) {
            if (Date.now() > end) assert.fail('Timed out waiting for ' + label + '\n' + log())
            await sleep(40)
          }
        }
        await call('cycle', ['create', cycle, '--title', 'Installed relay'])
        const ids = []
        for (const selection of [
          { host: 'codex', model, effort },
          { host: 'dsh', model: 'deepseek/deepseek-chat' },
        ]) {
          const text = await call('dag', ['add', 'Relay ' + ids.length, '--cycle', cycle, '--mode', 'auto'])
          const id = /Node created: ([0-9a-f-]{36})/.exec(text)?.[1]
          assert.ok(id, text)
          if (ids.length) await call('dag', ['depend', id, '--on', ids.at(-1)])
          await call('config', ['set', 'host', selection.host, '--node', id])
          await call('config', ['set', 'model', selection.model, '--host', selection.host, '--node', id,
            ...(selection.effort ? ['--effort', selection.effort] : [])])
          ids.push(id)
        }
        const file = join(lab.env.SW_DOORS_DIR, 'codex-' + launcherPid + '.json')
        await waitFor(() => existsSync(file), 'Codex discovery')
        const discovery = JSON.parse(readFileSync(file, 'utf8'))
        const host = engine.open(workspace, {
          pluginsDir: join(packageRoot, 'plugins'), homeDir: base, drivingHost: 'dsh',
          executor: {
            async dispatch({ cycle, node, model, effort, prompt }) {
              const response = await fetch('http://127.0.0.1:' + discovery.port + '/open', {
                method: 'POST',
                headers: { authorization: 'Bearer ' + discovery.token, 'content-type': 'application/json' },
                body: JSON.stringify({ startTurn: true, cycle, node, model, effort, prompt, cwd: workspace }),
              })
              const body = await response.json()
              assert.equal(body.ok, true, JSON.stringify(body))
              assert.ok(body.sessionId)
              assert.ok(body.turnId)
              return { host: 'codex', sessionId: body.sessionId }
            },
          },
        })
        session.close()
        mock.setScript({ mode: 'hold' })
        const first = await host.conductor.advance({ cycle })
        assert.equal(first.dispatches.length, 1, JSON.stringify(first.failures))
        const node = ids[0]
        const threadId = first.dispatches[0].receipt.session.sessionId
        assert.equal(existsSync(join(workspace, '.superworker', 'meta', 'desktop-delivery')), false)
        const notePath = join(workspace, '.superworker', 'meta', 'sessions', `${node}.json`)
        assert.equal(JSON.parse(readFileSync(notePath, 'utf8')).run?.[0]?.session, threadId)
        assert.equal(await controlCommand(peer.port, 'saw ' + JSON.stringify({
          threadId, name: deliveryThreadName(node, 'Relay 0'),
        })), 'saw-yes')
        await mock.whenRequests(1)
        assert.equal(door.state.opens.length, 0)

        const returning = await connect()
        // A second dispatch refuses via Core's started marker.
        const repeated = await call('dispatch', [cycle, '--json'], { refused: true })
        assert.match(repeated, /already had its session started/i)
        const idle = returning.waitEvent('thread/status/changed', {
          predicate: p => p.threadId === threadId && p.status?.type === 'idle',
        })
        mock.releaseAll()
        await idle
        const projects = (await returning.call('project/list', {})).data
        // The surrogate executable is node.exe. It rejects --open-project, so no
        // service-only project should be left behind to collide with a future GUI add.
        assert.equal(projects.length, 0)
        const { thread } = await returning.call('thread/read', { threadId, includeTurns: true })
        assert.equal(thread.projectId, null)
        assert.equal(thread.cwd.toLowerCase(), workspace.toLowerCase())
        assert.deepEqual(thread.turns.map(turn => turn.status), ['completed'])
        const recent = await returning.call('thread/list', { sortKey: 'recency_at', useStateDbOnly: true })
        assert.ok(recent.data.some(t => t.id === threadId))
        assert.equal(JSON.stringify(mock.requests[0].input).includes('delivery token'), false)

        const source = { from: threadId }
        await call('handoff', [cycle, node, 'completed', '-s', 'Delivered', '-o',
          '{"deliverable":"OK","acceptance":"one relay turn","touched":"none"}'], source)
        assert.equal(door.state.opens.length, 0)
        const preview = await call('settle', [node, '--dry-run', '--json'], source)
        assert.match(preview, /"dry_run":\s*true/)
        assert.equal(door.state.opens.length, 0)
        // settle only records completion; it does not auto-relay behind the caller's back.
        await call('settle', [node, '--json'], source)
        assert.equal(door.state.opens.length, 0)
        // The worker explicitly invokes advance (sw-conduct Step 9).
        const advanced = await call('advance', ['--cycle', cycle, '--json'], source)
        assert.equal(door.state.opens.length, 1, advanced)
        assert.ok(door.state.opens[0].prompt.includes(ids[1]))
        assert.deepEqual(await host.conductor.startedHolding({ cycle }), [ids[1]])
        await host.conductor.handoff({ cycle, node: ids[1], status: 'completed', summary: 'isolated host done' })
        await host.conductor.settle({ cycle, node: ids[1] })
        for (const id of ids) assert.match(await call('cycle', ['show', cycle, id]), /completed/)
        assert.equal(mock.requests.length, 1)
        assert.equal(door.state.opens.length, 1)
      })
      assert.equal(lab.cli('uninstall').registration.state, 'removed')
    } finally {
      await door.close()
      await mock.close()
      rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
    }
  })

test('installed plugin dispatches once through the launcher and handles desktop drop/reconnect cleanly',
  { skip: process.platform !== 'win32' && 'Windows installer and desktop surrogate' }, async () => {
    const base = mkdtempSync(join(process.env.LOCALAPPDATA, 'sw-'))
    const mock = startMockModel()
    try {
      applyPrivateAcl(base)
      const lab = await install(base, mock)
      await withDesktop(lab, { registerProject: true }, async desktop => {
        const { session, call, launchId } = desktop
        assert.equal(await controlCommand(desktop.peer.port, 'drop'), 'dropped')
        await waitState(desktop.stateRoot, 'desktop-lost')
        assert.equal(await controlCommand(desktop.peer.port, 'reconnect'), 'reconnected')
        const rejoined = await waitState(desktop.stateRoot, 'open')
        assert.equal(rejoined.launchId, launchId, 'the original process rejoined this service')

        const current = await prepare(desktop, 'fresh')
        mock.setScript({ mode: 'hold' })
        const sent = JSON.parse(await call('dispatch', [current.cycle, '--json']))
        assert.equal(sent.action, 'dispatch')
        assert.equal(sent.node_id, current.node)
        const notePath = join(lab.workspace, '.superworker', 'meta', 'sessions', `${current.node}.json`)
        const threadId = JSON.parse(readFileSync(notePath, 'utf8')).run?.[0]?.session
        assert.ok(threadId)
        assert.equal(sent.spawned, threadId)
        await mock.whenRequests(1)
        const duplicate = await call('dispatch', [current.cycle, '--json'], { refused: true })
        assert.match(duplicate, /already had its session started/i)
        const idle = session.waitEvent('thread/status/changed', {
          predicate: params => params.threadId === threadId && params.status?.type === 'idle',
        })
        mock.releaseAll()
        await idle
        const { thread } = await session.call('thread/read', { threadId, includeTurns: true })
        assert.equal(thread.projectId, desktop.project.id)
        assert.equal(thread.turns.length, 1)
        assert.equal(thread.turns[0].status, 'completed')
        assert.equal(JSON.stringify(mock.requests[0].input).includes('delivery token'), false)
        const source = { from: threadId }
        await call('handoff', [current.cycle, current.node, 'completed', '-s', 'Delivered', '-o',
          '{"deliverable":"OK","acceptance":"single turn","touched":"none"}'], source)
        await call('settle', [current.node, '--json'], source)
        assert.equal(existsSync(join(lab.workspace, '.superworker', 'meta', 'desktop-delivery')), false)
        assert.match(await call('dag', ['info', current.node]), /completed/)
        assert.equal(mock.requests.length, 1)
      })
      assert.equal(lab.cli('uninstall').registration.state, 'removed')
      assert.equal(existsSync(lab.root), false)
    } finally {
      await mock.close()
      rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
    }
  })

test('installed Codex forks the planning chat, then compacts and delivers a second cycle review', {
  skip: process.platform !== 'win32' && 'Windows installer and desktop surrogate',
}, async () => {
  const base = mkdtempSync(join(process.env.LOCALAPPDATA, 'sw-'))
  const mock = startMockModel()
  try {
    applyPrivateAcl(base)
    const lab = await install(base, mock)
    await withDesktop(lab, { registerProject: true }, async ({ session, call, project, threadId }) => {
      const { workspace, engine, packageRoot } = lab
      const cycle = 'installed-review'
      const core = engine.open(workspace, { packageRoot, pluginsDir: join(packageRoot, 'plugins'), homeDir: base })
      const marker = 'The plan is to preserve this acceptance criterion.'
      const verdict = 'The first review requires a follow-up.'
      const summary = marker + ' ' + verdict
      const configPath = join(lab.codexHome, 'config.toml')
      const setDefaultProfile = async value => {
        await session.call('config/batchWrite', {
          edits: [{ keyPath: 'default_permissions', value, mergeStrategy: 'upsert' }],
          filePath: configPath, reloadUserConfig: true,
        })
        const config = readFileSync(configPath, 'utf8')
        assert.doesNotMatch(config, /trust_level\s*=\s*["']trusted/)
        return config
      }
      const completed = async (id, input) => {
        const deadline = Date.now() + 15000
        while (Date.now() < deadline) {
          const { data: [turn] } = await session.call('thread/turns/list', { threadId: id, itemsView: 'full', limit: 1 })
          const prompt = turn?.items.find(item => item.type === 'userMessage')
          if (prompt?.content.some(content => content.type === 'text' && content.text.includes(input)) &&
              turn.status !== 'inProgress') {
            assert.equal(turn.status, 'completed', JSON.stringify(turn.error))
            return
          }
          await sleep(40)
        }
        assert.fail(`chat ${id} did not complete the turn containing ${input}`)
      }
      const add = async title => {
        const text = await call('dag', ['add', title, '--cycle', cycle, '--mode', 'auto'])
        const node = /Node created: ([0-9a-f-]{36})/.exec(text)?.[1]
        assert.ok(node, text)
        return node
      }
      const advance = async () => {
        const answer = JSON.parse(await call('advance', ['--cycle', cycle, '--json']))
        assert.equal(answer.spawned.length, 1, JSON.stringify(answer))
        const [chat] = answer.spawned
        const row = (await core.sessions.list()).find(({ note }) => note.run.some(run => run.session === chat && run.host === 'codex'))
        assert.ok(row, `no Core session note for ${chat}`)
        await completed(chat, row.node)
        return { node: row.node, chat }
      }
      const finish = async ({ node, chat }) => {
        await call('handoff', [cycle, node, 'completed', '-s', 'Delivered', '-o',
          '{"deliverable":"OK","acceptance":"verified","touched":"none"}'], { from: chat })
        await call('settle', [node, '--json'], { from: chat })
      }
      const reply = text => [{ type: 'message', role: 'assistant', id: 'msg_lab_review',
        content: [{ type: 'output_text', text }] }]
      const input = 'text(await tools.mcp__superworker__superworker(' +
        JSON.stringify({ word: 'cycle', args: ['create', cycle], cwd: workspace }) + '))'
      mock.setScript({ mode: 'handler', handler: (_, n) => n === 1
        ? [{ type: 'custom_tool_call', id: 'ctc_create_cycle', name: 'exec', call_id: 'call_create_cycle', input }]
        : reply('Plan recorded') })
      await session.call('thread/settings/update', { threadId, permissions: ':danger-full-access', approvalPolicy: 'never' })
      await session.call('turn/start', { threadId, input: [{ type: 'text', text: marker, text_elements: [] }] })
      await completed(threadId, marker)
      const planner = await session.call('thread/turns/list', { threadId, itemsView: 'full', limit: 1 })
      const planningCall = planner.data[0]?.items.find(item => item.type === 'mcpToolCall' && item.tool === 'superworker')
      assert.equal(planningCall?.status, 'completed', JSON.stringify(planningCall?.error))
      assert.deepEqual(await core.sessions.route(cycle), { session: threadId, host: 'codex' })
      for (const [key, value] of [['review_auto', 'on'], ['max_review_rounds', '2'], ['node_review_rounds', '0']]) {
        await call('config', ['set', key, value, '--cycle', cycle])
      }
      await call('config', ['set', 'worktree_mode', 'off', '--project', workspace])
      await call('config', ['set', 'model', model, '--cycle', cycle, '--host', 'codex', '--effort', effort])
      await add('Ordinary work before acceptance')
      mock.setScript({ mode: 'reply', text: 'Work delivered' })
      await finish(await advance())

      const beforeFirstFork = await setDefaultProfile(':workspace')
      mock.setScript({ mode: 'reply', text: verdict })
      const first = await advance()
      const firstRequest = mock.requests.at(-1)
      assert.equal(firstRequest.reasoningEffort, effort)
      assert.ok(JSON.stringify(firstRequest.input).includes(marker))
      const { thread: firstChat } = await session.call('thread/read', { threadId: first.chat, includeTurns: false })
      assert.equal(firstChat.forkedFromId, threadId)
      assert.equal(firstChat.projectId, project.id)
      assert.ok(isInside(lab.codexHome, firstChat.path))
      const firstContext = readFileSync(firstChat.path, 'utf8').trim().split('\n').map(JSON.parse)
        .findLast(entry => entry.type === 'turn_context').payload
      assert.equal(firstContext.active_permission_profile.id, ':workspace')
      assert.equal(readFileSync(configPath, 'utf8'), beforeFirstFork, 'writable review dispatch must not trust the project')
      await setDefaultProfile(':read-only')
      const fix = await add('Fix the first review finding')
      await call('dag', ['depend', fix, '--on', first.node])
      writeFileSync(join(workspace, '.superworker', 'nodes', first.node, 'report.md'), verdict, 'utf8')
      await finish(first)
      mock.setScript({ mode: 'reply', text: 'Fix delivered' })
      const fixed = await advance()
      assert.equal(fixed.node, fix)
      await finish(fixed)

      const beforeSecondFork = readFileSync(configPath, 'utf8')
      const beforeSecond = mock.requests.length
      mock.setScript({ mode: 'handler', handler: (_, n) => reply(n === beforeSecond + 1 ? summary : 'Accepted') })
      const second = await advance()
      const { thread: secondChat } = await session.call('thread/read', { threadId: second.chat, includeTurns: false })
      assert.equal(secondChat.forkedFromId, first.chat)
      assert.equal(secondChat.projectId, project.id)
      assert.equal(mock.requests.length - beforeSecond, 2, 'only the compaction and its following review call the model')
      assert.ok(JSON.stringify(mock.requests.at(-1).input).includes(summary))
      assert.equal(readFileSync(configPath, 'utf8'), beforeSecondFork)
      await finish(second)
      assert.match(await call('cycle', ['list']), /installed-review[^\n]*archived/)
    })
    assert.equal(lab.cli('uninstall').registration.state, 'removed')
  } finally {
    await mock.close()
    rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  }
})
