/** Match Codex Desktop's saved local new-chat selection at thread creation.
 * Nothing here writes desktop state, answers an approval, or changes an existing chat. */
import { createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sameFilePath } from './session.mjs'

export const PERMISSION_READS = [
  'account/read', 'config/read', 'configRequirements/read', 'permissionProfile/list',
  ...(process.platform === 'win32' ? ['windowsSandbox/readiness'] : []),
]

const modes = {
  'full-access': { permissions: ':danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' },
  auto: { permissions: ':workspace', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  'guardian-approvals': { permissions: ':workspace', approvalPolicy: 'on-request', approvalsReviewer: 'guardian_subagent' },
  'read-only': { permissions: ':read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
}
const sandboxModes = { ':danger-full-access': 'danger-full-access', ':workspace': 'workspace-write', ':read-only': 'read-only' }
const sandboxTypes = { 'danger-full-access': 'dangerFullAccess', 'workspace-write': 'workspaceWrite', 'read-only': 'readOnly' }

export const reviewerKey = reviewer => reviewer === 'auto_review' ? 'guardian_subagent' : reviewer

// This is the only desktop-private format dependency. Desktop 26.1218 stores
// per-owner preferences separately from the active renderer owner. Read both
// in one snapshot, without looking at other accounts or using a previous turn.
function readSelection(home, { userId, workspaceRouting }) {
  const accountId = workspaceRouting?.chatgptAccountId
  if (!userId || !accountId) return
  const owner = createHash('sha256').update(JSON.stringify([userId, accountId])).digest('hex')
  const db = new DatabaseSync(join(home, '.codex-global-state.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare(`
      SELECT key, value FROM settings
      WHERE (scope = 'global' AND key = 'electron-renderer-content-owner')
         OR (scope = ? AND key IN ('permission-selection-by-host-id:local',
             'agent-mode-by-host-id', 'config-derived-agent-mode-by-host-id'))
    `).all('electron-owner-atoms:' + owner)
    const values = Object.fromEntries(rows.map(({ key, value }) => [key, JSON.parse(value)]))
    if (values['electron-renderer-content-owner'] !== owner) return
    const choice = values['permission-selection-by-host-id:local']
    const old = values['agent-mode-by-host-id']?.local
    const saved = old !== values['config-derived-agent-mode-by-host-id']?.local ? old : null
    if (choice != null) {
      if (choice.kind === 'agent-mode' && saved && choice.agentMode !== saved) return
      return choice
    }
    return saved ? { kind: 'agent-mode', agentMode: saved, legacy: true } : null
  } finally {
    db.close()
  }
}

function selectedSettings(choice, config) {
  // Both desktop menus map this explicit profile to the full preset. They
  // disagree on sandbox_mode alone, so never derive an approval policy from it.
  if (choice === null) {
    if (config.default_permissions === ':danger-full-access' &&
        (config.approval_policy ?? 'never') === 'never' && (config.approvals_reviewer ?? 'user') === 'user') {
      return modes['full-access']
    }
    return
  }
  if (choice.kind === 'profile' && typeof choice.profileId === 'string' && choice.profileId) {
    return { permissions: choice.profileId }
  }
  if (choice.legacy && config.default_permissions && !config.default_permissions.startsWith(':')) return
  if (choice.kind === 'agent-mode' && typeof choice.agentMode === 'string' && Object.hasOwn(modes, choice.agentMode)) {
    return modes[choice.agentMode]
  }
}

function allowsPreset(req, settings, model) {
  const required = req?.autoReview?.requiredOnModels
  if (required?.length && (!model || required.includes(model.replace(/^[\w-]+\//, '')))) return false
  const { permissions, sandbox, approvalPolicy, approvalsReviewer } = settings
  if (req?.allowedPermissionProfiles && req.allowedPermissionProfiles[permissions] !== true) return false
  if (approvalPolicy === undefined) return true // Named profiles keep their own policy.
  if (req?.allowedSandboxModes && !req.allowedSandboxModes.includes(sandboxModes[permissions] ?? sandbox)) return false
  if (req?.allowedApprovalPolicies && !req.allowedApprovalPolicies.includes(approvalPolicy)) return false
  const reviewers = req?.allowedApprovalsReviewers
  return !reviewers || reviewers.some(reviewer => reviewerKey(reviewer) === reviewerKey(approvalsReviewer))
}

async function profileAllowed(session, cwd, id) {
  const cursors = new Set()
  let cursor = null
  do {
    const page = await session.call('permissionProfile/list', { cwd, limit: 100, cursor })
    const profile = page.data.find(entry => entry.id === id)
    if (profile) return profile.allowed === true
    cursor = page.nextCursor
    if (cursors.has(cursor)) break
    cursors.add(cursor)
  } while (cursor)
  return false
}

/** Return only thread/start fields. Missing or incompatible desktop state
 * leaves the shared service in charge, without blocking or resending a node. */
export async function desktopThreadPermissions({ session, cwd, model, configuration, requirements }) {
  try {
    const account = await session.call('account/read', { refreshToken: false })
    const choice = readSelection(session.codexHome, account)
    if (choice === undefined) return
    const { config, origins } = configuration ?? await session.call('config/read', { cwd, includeLayers: true })
    // Passing a preset at thread/start would override an explicit project policy.
    const policy = /^(?:profiles\.[^.]+\.)?(?:default_permissions|sandbox_mode|sandbox_workspace_write|permissions|approval_policy|approvals_reviewer)(?:\.|$)/
    if (Object.entries(origins).some(([key, origin]) => policy.test(key) && origin.name.type === 'project')) return
    const settings = selectedSettings(choice, config)
    if (!settings) return
    const managed = requirements === undefined ? (await session.call('configRequirements/read', {})).requirements : requirements
    if (managed === undefined || !allowsPreset(managed, settings, model ?? config.model)) return
    if (process.platform === 'win32' && (await session.call('windowsSandbox/readiness', {})).status !== 'ready') return
    if (await profileAllowed(session, cwd, settings.permissions)) return settings
  } catch {
    // The desktop database and experimental read methods vary by host version.
    // Never include configuration or account data in the delivery receipt.
    return
  }
}

/** Resolve the target's local Windows fork policy with read-only calls and explicit overrides. */
export async function desktopReviewPermissions({ session, cwd, model, configuration }) {
  const { config } = configuration
  const { requirements } = await session.call('configRequirements/read', {})
  if (requirements === undefined) return
  const desktop = await desktopThreadPermissions({ session, cwd, model, configuration, requirements })
  let permissions = desktop?.permissions ?? config.default_permissions
  let sandbox = permissions == null ? config.sandbox_mode : undefined
  const isNamedProfile = desktop !== undefined && desktop.approvalPolicy === undefined
  const needsTrust = !isNamedProfile && (
    (permissions == null && sandbox == null) ||
    (desktop?.approvalPolicy === undefined && config.approval_policy === undefined)
  )
  let trust
  if (needsTrust) {
    const matchingTrust = new Set(Object.entries(config.projects ?? {})
      .filter(([path]) => isAbsolute(path) && sameFilePath(path, cwd))
      .map(([, project]) => project?.trust_level))
    if (matchingTrust.size > 1) return
    ;[trust] = matchingTrust
  }
  if (permissions == null && (sandbox == null || sandbox === 'workspace-write')) {
    const { status } = await session.call('windowsSandbox/readiness', {})
    if (status !== 'ready' && status !== 'notConfigured') return
    if (sandbox === 'workspace-write') {
      if (status !== 'ready') sandbox = 'read-only'
    } else {
      permissions = status === 'ready' && (trust === 'trusted' || trust === 'untrusted') ? ':workspace' : ':read-only'
    }
  }
  if (permissions == null && !Object.hasOwn(sandboxTypes, sandbox)) return
  // Named custom profiles keep their own approval policy and reviewer.
  const settings = isNamedProfile ? { permissions } : {
    ...(permissions == null ? { sandbox } : { permissions }),
    approvalPolicy: desktop?.approvalPolicy ?? config.approval_policy ?? (trust === 'untrusted' ? 'untrusted' : 'on-request'),
    approvalsReviewer: desktop?.approvalsReviewer ?? config.approvals_reviewer ?? 'user',
  }
  if (!allowsPreset(requirements, settings, model)) return
  if (permissions != null && !desktop && !await profileAllowed(session, cwd, permissions)) return

  const type = sandboxTypes[sandboxModes[permissions] ?? sandbox]
  // Named workspace permissions do not take the legacy sandbox_workspace_write extras.
  const extras = sandbox === 'workspace-write' ? config.sandbox_workspace_write : undefined
  const writableRoots = Array.isArray(extras?.writable_roots)
    ? extras.writable_roots.filter(root => typeof root === 'string' && isAbsolute(root))
    : []
  const expectedSandbox = type === 'workspaceWrite' ? {
    type, writableRoots, networkAccess: extras?.network_access ?? false,
    excludeTmpdirEnvVar: extras?.exclude_tmpdir_env_var ?? false, excludeSlashTmp: extras?.exclude_slash_tmp ?? false,
  } : type === 'readOnly' ? { type, networkAccess: false } : type ? { type } : null
  return { settings, expectedSandbox, runtimeWorkspaceRoots: [cwd, ...writableRoots] }
}
