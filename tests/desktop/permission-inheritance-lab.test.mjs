import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createDesktopExecutor } from '../../mcp/desktop/executor.mjs'
import { isInside } from '../../mcp/desktop/session.mjs'
import { startDesktopLab } from './helpers/lab.mjs'
import { account, saveChoice } from './helpers/permission-state.mjs'

async function setHostDefaults(host, configPath, profile, approvalPolicy) {
  await host.call('config/batchWrite', {
    edits: [
      { keyPath: 'default_permissions', value: profile, mergeStrategy: 'upsert' },
      { keyPath: 'approval_policy', value: approvalPolicy, mergeStrategy: 'upsert' },
    ],
    filePath: configPath,
    reloadUserConfig: true,
  })
}

async function startThread(client, cwd, { profile, approval, threadSandbox }) {
  const started = await client.call('thread/start', { cwd, ephemeral: false })
  assert.equal(started.activePermissionProfile?.id, profile)
  assert.equal(started.approvalPolicy, approval)
  assert.equal(started.sandbox?.type, threadSandbox)
  return started.thread.id
}

async function runTurn(client, lab, threadId, { profile, approval, turnSandbox }) {
  const { turn } = await client.call('turn/start', {
    threadId,
    input: [{ type: 'text', text: 'Reply OK.', text_elements: [] }],
  })
  const isTurn = (event) => event.threadId === threadId && event.turn?.id === turn.id
  const terminal = client.recentEvents().find((event) => event.method === 'turn/completed' && isTurn(event.params))?.params
    ?? await client.waitEvent('turn/completed', { predicate: isTurn, timeoutMs: 15000 })
  assert.equal(terminal.turn?.id, turn.id)
  assert.equal(terminal.turn?.status, 'completed')

  const context = await readContext(client, lab, threadId, turn.id)
  assert.equal(context?.active_permission_profile?.id, profile)
  assert.equal(context.approval_policy, approval)
  assert.equal(context.sandbox_policy?.type, turnSandbox)
}

async function readContext(client, lab, threadId, turnId) {
  const { thread } = await client.call('thread/read', { threadId, includeTurns: false })
  assert.ok(isInside(lab.codexHome, thread.path), 'only inspect the isolated turn record')
  const rollout = await readFile(thread.path, 'utf8')
  return rollout.trim().split('\n').map(JSON.parse)
    .findLast((entry) => entry.type === 'turn_context' && entry.payload.turn_id === turnId)?.payload
}

test('production dispatch follows a desktop switch, preserves project policy and runs the real MCP tool', async () => {
  const lab = await startDesktopLab({ simulateLaunch: true })
  const { workspace, codexHome, mock } = lab
  let host
  try {
    execFileSync('git', ['init'], { cwd: workspace, env: lab.env, windowsHide: true, stdio: 'pipe' })
    const configPath = join(codexHome, 'config.toml')
    const original = await readFile(configPath, 'utf8')
    const server = resolve(import.meta.dirname, '../../mcp/superworker-mcp.mjs')
    await writeFile(configPath, [
      'sandbox_mode = "danger-full-access"', original,
      '[projects.' + JSON.stringify(workspace) + ']', 'trust_level = "trusted"',
      '[mcp_servers.superworker]', 'command = ' + JSON.stringify(process.execPath),
      'args = [' + JSON.stringify(server) + ']', 'enabled = true', '',
    ].join('\n'))
    host = await lab.connect('permission-lab-host', { grants: ['config/mcpServer/reload', 'project/create'] })
    await host.call('config/mcpServer/reload', {})
    await lab.createProject(host, 'Permissions', workspace)
    const executor = createDesktopExecutor({
      workspaceRoot: workspace,
      async connect(options) {
        const session = await lab.connect('permission-lab-dispatcher', options)
        // The offline lab has no signed-in account or interactive Windows setup.
        return { ...session, async call(method, ...args) {
          if (session.allows(method) && method === 'account/read') return account
          if (session.allows(method) && method === 'windowsSandbox/readiness') return { status: 'ready' }
          return session.call(method, ...args)
        } }
      },
    })
    async function dispatch(node, mode) {
      saveChoice(codexHome, { mode, legacy: mode })
      const { sessionId, turnId } = await executor.dispatch({
        cycle: 'demo', node, prompt: 'Reply OK.', model: 'gpt-6-luna', effort: 'high',
      })
      const idle = p => p.threadId === sessionId && p.status?.type === 'idle'
      if (!host.recentEvents().some(e => e.method === 'thread/status/changed' && idle(e.params))) {
        await host.waitEvent('thread/status/changed', { predicate: idle })
      }
      const context = await readContext(host, lab, sessionId, turnId)
      return { sessionId, context }
    }
    const input = 'text(await tools.mcp__superworker__superworker(' + JSON.stringify({ word: 'version', cwd: workspace }) + '))'
    mock.setScript({ mode: 'handler', handler: (_, n) => n === 1
      ? [{ type: 'custom_tool_call', id: 'ctc_version', name: 'exec', call_id: 'call_version', input }]
      : [{ type: 'message', role: 'assistant', id: 'msg_ok', content: [{ type: 'output_text', text: 'OK' }] }] })
    const full = await dispatch('a', 'full-access')
    assert.equal(full.context.approval_policy, 'never')
    assert.equal(full.context.active_permission_profile.id, ':danger-full-access')
    const { thread } = await host.call('thread/read', { threadId: full.sessionId, includeTurns: true })
    assert.equal(thread.turns.length, 1)
    const tool = thread.turns[0].items.find(item => item.type === 'mcpToolCall' && item.tool === 'superworker')
    assert.equal(tool?.status, 'completed')
    const normal = await dispatch('b', 'auto')
    assert.equal(normal.context.active_permission_profile.id, ':workspace')
    assert.equal(normal.context.approval_policy, 'on-request')
    await writeFile(join(workspace, '.codex', 'config.toml'), 'sandbox_mode = "read-only"\napproval_policy = "on-request"\n')
    const restricted = await dispatch('c', 'full-access')
    assert.equal(restricted.context.sandbox_policy.type, 'read-only')
    assert.equal(restricted.context.approval_policy, 'on-request')
  } finally {
    host?.close()
    await lab.close()
  }
})

test('shared app-server applies host defaults and keeps a thread permission change local to the thread', async () => {
  const lab = await startDesktopLab({ simulateLaunch: true })
  const sessions = []
  try {
    const host = await lab.connect('permission-lab-host-settings', { grants: ['config/batchWrite'] })
    sessions.push(host)
    const dispatcher = await lab.connect('permission-lab-dispatcher')
    sessions.push(dispatcher)

    const configPath = join(lab.codexHome, 'config.toml')
    const workspace = {
      profile: ':workspace', approval: 'on-request', threadSandbox: 'workspaceWrite', turnSandbox: 'workspace-write',
    }
    const readOnly = {
      profile: ':read-only', approval: 'never', threadSandbox: 'readOnly', turnSandbox: 'read-only',
    }

    await setHostDefaults(host, configPath, workspace.profile, workspace.approval)
    const original = await startThread(dispatcher, lab.workspace, workspace)
    await runTurn(dispatcher, lab, original, workspace)

    await host.call('thread/settings/update', {
      threadId: original, permissions: readOnly.profile, approvalPolicy: readOnly.approval,
    })
    await runTurn(dispatcher, lab, original, readOnly)

    const fresh = await startThread(dispatcher, lab.workspace, workspace)
    await runTurn(dispatcher, lab, fresh, workspace)

    await setHostDefaults(host, configPath, readOnly.profile, readOnly.approval)
    const afterReload = await startThread(dispatcher, lab.workspace, readOnly)
    await runTurn(dispatcher, lab, afterReload, readOnly)
    assert.equal(lab.mock.requests.length, 4)
  } finally {
    for (const session of sessions) session.close()
    await lab.close()
  }
})
