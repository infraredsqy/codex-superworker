import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { isInside } from '../../mcp/desktop/session.mjs'
import { startDesktopLab } from './helpers/lab.mjs'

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

  const { thread } = await client.call('thread/read', { threadId, includeTurns: false })
  assert.ok(isInside(lab.codexHome, thread.path), 'only inspect the isolated turn record')
  const rollout = await readFile(thread.path, 'utf8')
  const context = rollout.trim().split('\n').map(JSON.parse)
    .findLast((entry) => entry.type === 'turn_context' && entry.payload.turn_id === turn.id)?.payload
  assert.equal(context?.active_permission_profile?.id, profile)
  assert.equal(context.approval_policy, approval)
  assert.equal(context.sandbox_policy?.type, turnSandbox)
}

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
