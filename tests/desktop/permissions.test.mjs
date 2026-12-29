import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { desktopReviewPermissions, desktopThreadPermissions, PERMISSION_READS } from '../../mcp/desktop/permissions.mjs'
import { account, saveChoice } from './helpers/permission-state.mjs'

const full = { permissions: ':danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' }
const normal = { permissions: ':workspace', approvalPolicy: 'on-request', approvalsReviewer: 'user' }

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'sw-permissions-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
  const cwd = join(home, 'checkout')
  const file = join(home, '.codex-global-state.sqlite')
  const calls = []
  const read = ({ identity = account, config = {}, origins = {}, requirements = null, disabled, status = 'ready', model = 'provider/luna' } = {}) =>
    desktopThreadPermissions({
      session: {
        codexHome: home,
        async call(method, params) {
          calls.push({ method, params })
          switch (method) {
            case 'account/read': return identity
            case 'config/read': return { config, origins }
            case 'configRequirements/read': return { requirements }
            case 'windowsSandbox/readiness': return { status }
            case 'permissionProfile/list': return params.cursor === null
              ? { data: [{ id: ':read-only', allowed: true }], nextCursor: 'next' }
              : { data: [':danger-full-access', ':workspace', 'docs'].map(id => ({ id, allowed: id !== disabled })) }
            default: throw new Error(method)
          }
        },
      },
      cwd, model,
    })
  return { read, save: opts => saveChoice(home, opts), home, file, cwd, calls }
}

test('reads the local selection again on every dispatch without writing or using prior chats', async t => {
  const { read, save, file, calls, cwd } = fixture(t)
  save({ mode: 'full-access', legacy: 'full-access' })
  const before = readFileSync(file)
  assert.deepEqual(await read(), full)
  assert.deepEqual(readFileSync(file), before)
  assert.deepEqual(calls[0], { method: 'account/read', params: { refreshToken: false } })
  assert.deepEqual(calls.filter(c => c.method === 'permissionProfile/list').map(c => c.params.cursor), [null, 'next'])
  for (const { method, params } of calls) {
    assert.ok(PERMISSION_READS.includes(method))
    if (['config/read', 'permissionProfile/list'].includes(method)) assert.equal(params.cwd, cwd)
  }
  save({ mode: 'auto' })
  assert.deepEqual(await read(), normal)
  save({ mode: 'guardian-approvals' })
  assert.deepEqual(await read(), { ...normal, approvalsReviewer: 'guardian_subagent' })
  save({ legacy: 'read-only' })
  assert.deepEqual(await read(), { ...normal, permissions: ':read-only' })
  save({ choice: { kind: 'profile', profileId: 'docs' } })
  assert.deepEqual(await read(), { permissions: 'docs' })
  assert.equal(await read({ disabled: 'docs' }), undefined)
})

test('missing, corrupt, mismatched and ambiguous preferences never select another account or infer from sandbox', async t => {
  const { read, save, file } = fixture(t)
  assert.equal(await read(), undefined)
  assert.equal(existsSync(file), false)
  const config = { sandbox_mode: 'danger-full-access' }
  save({ mode: 'full-access', owner: 'two' })
  assert.equal(await read({ config }), undefined)
  save({ mode: 'full-access', active: 'two' })
  assert.equal(await read({ config }), undefined)
  save({ mode: 'full-access', legacy: 'auto' })
  assert.equal(await read({ config }), undefined)
  save({ legacy: 'full-access', derived: 'full-access' })
  assert.equal(await read({ config }), undefined)
  save({ choice: { kind: 'custom' } })
  assert.equal(await read({ config }), undefined)
  save({ choice: { kind: 'agent-mode', agentMode: ['full-access'] } })
  assert.equal(await read({ config }), undefined)
  save({ mode: 'full-access' })
  assert.equal(await read({ identity: {} }), undefined)
  writeFileSync(file, 'not a database')
  assert.equal(await read(), undefined)
})

test('an explicit full default profile differs from sandbox_mode alone and respects an explicit policy', async t => {
  const { read, save } = fixture(t)
  save({})
  const config = { default_permissions: ':danger-full-access' }
  assert.deepEqual(await read({ config }), full)
  assert.equal(await read({ config: { ...config, approval_policy: 'on-request' } }), undefined)
  assert.equal(await read({ config: { ...config, approvals_reviewer: 'auto_review' } }), undefined)
  assert.equal(await read({ config: { sandbox_mode: 'danger-full-access' } }), undefined)
  save({ legacy: 'full-access' })
  assert.equal(await read({ config: { default_permissions: 'docs' } }), undefined)
})

test('project policies, unavailable presets and managed requirements remain with the server', async t => {
  const { read, save } = fixture(t)
  save({ mode: 'full-access' })
  const project = { name: { type: 'project' } }
  for (const key of ['sandbox_mode', 'permissions.docs', 'profiles.dev.approval_policy', 'default_permissions']) {
    assert.equal(await read({ origins: { [key]: project } }), undefined)
  }
  assert.deepEqual(await read({ origins: { model: project } }), full)
  assert.equal(await read({ disabled: full.permissions }), undefined)
  for (const requirements of [
    { allowedApprovalPolicies: ['on-request'] }, { allowedSandboxModes: ['read-only'] },
    { allowedApprovalsReviewers: ['auto_review'] }, { allowedPermissionProfiles: { ':workspace': true } },
    { autoReview: { requiredOnModels: ['luna'] } },
  ]) assert.equal(await read({ requirements }), undefined)
  if (process.platform === 'win32') assert.equal(await read({ status: 'notConfigured' }), undefined)
})

test('read-only review resolution handles named profiles, full-access fallback, legacy extra roots and Windows trust defaults', async t => {
  const { cwd, home, save } = fixture(t)
  const extras = { writable_roots: [join(home, 'scratch')], network_access: true }
  async function policy(config, status = 'ready', requirements = null, identity = {}) {
    const session = { codexHome: home, async call(method) {
      switch (method) {
        case 'account/read': return identity
        case 'configRequirements/read': return { requirements }
        case 'windowsSandbox/readiness': return { status }
        case 'permissionProfile/list': return { data: [':danger-full-access', ':workspace', ':read-only', 'docs'].map(id => ({ id, allowed: true })) }
        default: assert.fail(`unexpected review settings call: ${method}`)
      }
    } }
    return desktopReviewPermissions({ session, cwd, model: 'luna', configuration: { config, origins: {} } })
  }
  const named = await policy({ default_permissions: ':workspace', sandbox_workspace_write: extras })
  assert.deepEqual(named.settings, normal)
  assert.deepEqual(named.runtimeWorkspaceRoots, [cwd])
  assert.equal(named.expectedSandbox.networkAccess, false)
  const legacy = await policy({ sandbox_mode: 'workspace-write', sandbox_workspace_write: extras })
  assert.equal(legacy.settings.sandbox, 'workspace-write')
  assert.deepEqual(legacy.runtimeWorkspaceRoots, [cwd, ...extras.writable_roots])
  assert.equal(legacy.expectedSandbox.networkAccess, true)
  assert.deepEqual((await policy({ default_permissions: ':danger-full-access' })).settings,
    { ...full, approvalPolicy: 'on-request' })
  const duplicateTrust = {
    default_permissions: ':workspace',
    approval_policy: 'on-request',
    projects: { [cwd]: { trust_level: 'trusted' }, [cwd + '\\']: { trust_level: 'untrusted' } },
  }
  assert.deepEqual((await policy(duplicateTrust)).settings, normal)
  save({ choice: { kind: 'profile', profileId: 'docs' } })
  assert.deepEqual((await policy({}, 'ready', { allowedApprovalPolicies: ['never'] }, account)).settings, { permissions: 'docs' })
  save({})
  const trusted = { projects: { [cwd]: { trust_level: 'trusted' } } }
  assert.deepEqual((await policy(trusted)).settings, normal)
  assert.equal((await policy(trusted, 'notConfigured')).settings.permissions, ':read-only')
  assert.equal(await policy(trusted, 'setupRequired'), undefined)
  assert.equal(await policy(trusted, 'ready', { allowedApprovalPolicies: ['never'] }), undefined)
})
