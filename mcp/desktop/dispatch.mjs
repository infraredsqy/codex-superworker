/**
 * The desktop session protocol: target verification (worktree association, project, model,
 * skill), service identity, turn input construction, and thread creation.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { sameFilePath } from './session.mjs'

export class DesktopDispatchError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DesktopDispatchError'
    this.code = code
  }
}

/* ---------------------------------------------------------------- verification pieces */

/**
 * Filesystem check that `workspaceRoot` is the repo root itself or a git worktree genuinely
 * linked to it (`.git` file pointing under `<repoRoot>/.git/worktrees/`). No git subprocess: the
 * association is judged by git's own on-disk layout, which is what "correctly associated"
 * means for a cross-repo mismatch check.
 */
export function verifyWorktreeAssociation({ workspaceRoot, repoRoot, requireBacklink = false }) {
  const isDir = (path) => {
    try { return statSync(path).isDirectory() } catch { return false }
  }
  if (typeof workspaceRoot !== 'string' || !isDir(workspaceRoot)) {
    return { ok: false, association: null, reason: `workspace root does not exist as a directory: ${workspaceRoot}` }
  }
  if (typeof repoRoot !== 'string' || !isDir(repoRoot)) {
    return { ok: false, association: null, reason: `repository root does not exist as a directory: ${repoRoot}` }
  }
  if (sameFilePath(workspaceRoot, repoRoot)) return { ok: true, association: 'root', reason: 'workspace is the repository root' }
  const repoGit = resolve(repoRoot, '.git')
  if (!existsSync(repoGit)) {
    return { ok: false, association: null, reason: `repository root carries no .git entry: ${repoRoot}` }
  }
  const workspaceGit = resolve(workspaceRoot, '.git')
  let gitStat = null
  try { gitStat = statSync(workspaceGit) } catch { gitStat = null }
  if (gitStat === null || !gitStat.isFile()) {
    return { ok: false, association: null, reason: `the workspace is not the repo root and its .git is not a worktree pointer file: ${workspaceGit}` }
  }
  let pointer = ''
  try { pointer = readFileSync(workspaceGit, 'utf8').trim() } catch { pointer = '' }
  const gitdirMatch = /^gitdir:\s*(.+)$/m.exec(pointer)
  if (gitdirMatch === null) {
    return { ok: false, association: null, reason: `the workspace .git file carries no gitdir pointer: ${workspaceGit}` }
  }
  const gitdir = resolve(workspaceRoot, gitdirMatch[1].trim())
  const worktreesBase = resolve(repoRoot, '.git', 'worktrees')
  if (!sameFilePath(dirname(gitdir), worktreesBase)) {
    return { ok: false, association: null, reason: `the workspace .git pointer targets ${gitdir}, which is outside ${worktreesBase}: this is another repository's worktree or an unrelated checkout` }
  }
  if (!isDir(gitdir)) {
    return { ok: false, association: null, reason: `the worktree pointer targets a gitdir that no longer exists (stale worktree): ${gitdir}` }
  }
  // Before an authorized dispatch, verify Git still registers this exact checkout.
  // A copied .git pointer alone can refer to another live checkout in the same repo.
  if (requireBacklink) {
    let registered = false
    try {
      const backlink = readFileSync(resolve(gitdir, 'gitdir'), 'utf8').trim()
      registered = sameFilePath(realpathSync(resolve(gitdir, backlink)), realpathSync(workspaceGit))
    } catch { /* missing registration or stale path */ }
    if (!registered) {
      return { ok: false, association: null, reason: `Git no longer registers this checkout at ${workspaceRoot}` }
    }
  }
  return { ok: true, association: 'worktree', reason: `workspace is a git worktree of the repo root (gitdir ${gitdir})` }
}

function projectRootsOf(project) {
  const roots = Array.isArray(project?.roots) ? project.roots : []
  const out = []
  for (const root of roots) {
    if (typeof root === 'string') out.push(root)
    else if (root !== null && typeof root === 'object' && typeof root.path === 'string') out.push(root.path)
  }
  return out
}

/**
 * Read-only lookup. A checkout can have its own project or share the main repository's.
 */
export async function resolveProject({ session, workspaceRoot, repoRoot }) {
  const association = verifyWorktreeAssociation({ workspaceRoot, repoRoot })
  if (!association.ok) throw new DesktopDispatchError('workspace-association', association.reason)
  const projectRoot = realpathSync.native(repoRoot)
  const allowRoots = [resolve(workspaceRoot), resolve(repoRoot), projectRoot]
  const candidates = []
  let cursor
  do {
    const page = await session.call('project/list', cursor ? { cursor } : {})
    for (const project of page.data) {
      const roots = projectRootsOf(project)
      const matchedRoot = allowRoots.find(allowed => roots.some(root => sameFilePath(root, allowed)))
      if (matchedRoot !== undefined) candidates.push({ project, matchedRoot })
    }
    cursor = page.nextCursor
  } while (cursor)
  // A worktree may also be listed as a desktop project in its own right.
  const exact = candidates.filter(({ matchedRoot }) => sameFilePath(matchedRoot, workspaceRoot))
  const matches = exact.length ? exact : candidates
  if (matches.length === 0) return { projectId: null, projectRoot, association }
  if (matches.length > 1) {
    throw new DesktopDispatchError(
      'ambiguous-project',
      `${matches.length} desktop projects match the workspace roots (${matches.map((match) => `${match.project.id ?? '?'} ${match.project.name ?? ''}`).join('; ')}); an ambiguous target is refused`,
    )
  }
  const { project, matchedRoot } = matches[0]
  if (typeof project?.id !== 'string' || project.id === '') {
    throw new DesktopDispatchError('bad-project', `the matched project carries no id: ${JSON.stringify(project)}`)
  }
  if (!isDirExists(matchedRoot)) {
    throw new DesktopDispatchError('stale-project-root', `the matched project's root no longer exists on disk: ${matchedRoot}`)
  }
  return { projectId: project.id, projectName: project.name ?? null, matchedRoot, association }
}

/** Ask the desktop to add its own sidebar entry. A direct project/create on the service
 * misses the desktop's local project list. Never delay the dispatch for a folder dialog. */
export async function projectIdForDispatch({ session, workspaceRoot, repoRoot, openProject, timeoutMs = 3000 }) {
  const { projectId, projectRoot: root } = await resolveProject({ session, workspaceRoot, repoRoot })
  if (projectId !== null || !openProject) return projectId

  // Subscribe before opening. Simultaneous requests can create unrelated projects too.
  const ready = Promise.withResolvers()
  const off = session.on('project/changed', async ({ changeType, projectId: id }) => {
    if (changeType !== 'created' || !id) return
    try {
      const { project } = await session.call('project/read', { projectId: id }, { timeoutMs })
      if (project?.id === id && projectRootsOf(project).some(path => sameFilePath(path, root))) ready.resolve(id)
    } catch { /* The desktop may have discarded an unrelated project already. */ }
  })
  const timer = setTimeout(() => ready.reject(new Error('no matching project notification')), timeoutMs)
  try {
    Promise.resolve(openProject(root)).catch(ready.reject)
    return await ready.promise
  } catch (error) {
    console.warn('[superworker] --open-project: %s. Opening the chat without a project.', error.message)
    return null
  } finally {
    clearTimeout(timer)
    off()
  }
}

function isDirExists(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

/**
 * Resolve the explicit model and effort against the served catalog. The model must be listed,
 * visible, and support the effort; nothing is ever substituted (no fallback model, no default
 * effort). `allowUnlisted` only relaxes *listing* for provider-local models a build may omit
 * from model/list — the effort check still applies and the caller still names the provider
 * explicitly.
 */
export async function resolveModel({ session, model, effort, allowUnlisted = false }) {
  if (typeof model !== 'string' || model.trim() === '') throw new DesktopDispatchError('model-mismatch', 'model must be a non-empty string')
  const trimmedEffort = typeof effort === 'string' && effort.trim() !== '' ? effort.trim() : undefined
  let cursor = undefined
  let entry = null
  for (let page = 0; page < 32; page += 1) {
    const answer = await session.call('model/list', cursor === undefined ? { limit: 200, includeHidden: true } : { limit: 200, includeHidden: true, cursor })
    const data = Array.isArray(answer?.data) ? answer.data : []
    entry = data.find((item) => item !== null && typeof item === 'object' && item.id === model) ?? null
    if (entry !== null) break
    if (typeof answer?.nextCursor !== 'string' || answer.nextCursor === '') break
    cursor = answer.nextCursor
  }
  if (entry === null) {
    if (allowUnlisted) return { model, ...(trimmedEffort === undefined ? {} : { effort: trimmedEffort }), listed: false, entry: null }
    throw new DesktopDispatchError('model-not-listed', `model ${JSON.stringify(model)} is not in the served catalog; refusing without substitution`)
  }
  if (trimmedEffort !== undefined) {
    const efforts = Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts.map((item) => item?.reasoningEffort) : []
    if (!efforts.includes(trimmedEffort)) {
      throw new DesktopDispatchError('model-mismatch', `model ${JSON.stringify(model)} does not list effort ${JSON.stringify(trimmedEffort)} (supported: ${JSON.stringify(efforts)}); refusing without substitution`)
    }
  }
  return { model, ...(trimmedEffort === undefined ? {} : { effort: trimmedEffort }), listed: true, entry }
}

/**
 * Resolve one explicitly selected skill from the installed catalog. The exact name must exist,
 * be enabled, belong to the expected plugin when one is given, and its file must exist — a
 * selection mismatch refuses the dispatch instead of silently dropping the skill.
 */
export async function resolveSkill({ session, cwd, skillName, pluginId = null }) {
  if (typeof skillName !== 'string' || skillName.trim() === '') throw new DesktopDispatchError('skill-mismatch', 'skillName must be a non-empty string')
  const answer = await session.call('skills/list', { cwds: [cwd], forceReload: true })
  const entries = Array.isArray(answer?.data) ? answer.data : []
  const entry = entries.find((item) => item !== null && typeof item === 'object' && sameFilePath(item.cwd ?? '', cwd))
  const skills = Array.isArray(entry?.skills) ? entry.skills : []
  const skill = skills.find((item) => item !== null && typeof item === 'object' && item.name === skillName) ?? null
  if (skill === null) {
    throw new DesktopDispatchError('skill-mismatch', `skill ${JSON.stringify(skillName)} is not in the installed catalog for ${cwd}; refusing instead of sending a bare text that would skip the skill body`)
  }
  if (skill.enabled !== true) {
    throw new DesktopDispatchError('skill-mismatch', `skill ${JSON.stringify(skillName)} is not enabled; refusing`)
  }
  if (pluginId !== null && skill.pluginId !== pluginId) {
    throw new DesktopDispatchError('skill-mismatch', `skill ${JSON.stringify(skillName)} belongs to plugin ${JSON.stringify(skill.pluginId)}, expected ${JSON.stringify(pluginId)}; refusing`)
  }
  if (typeof skill.path !== 'string' || !isFileExists(skill.path)) {
    throw new DesktopDispatchError('skill-mismatch', `skill ${JSON.stringify(skillName)} resolves to a missing file: ${JSON.stringify(skill.path ?? null)}; refusing`)
  }
  return { name: skill.name, path: skill.path, pluginId: skill.pluginId ?? null }
}

function isFileExists(path) {
  try { return statSync(path).isFile() } catch { return false }
}

/** The turn input the protocol speaks: one text item, plus one explicit skill element when a
 * skill was resolved. No bare slash text — the experiments showed it carries no skill body. */
export function buildTurnInput({ text, skill = null }) {
  if (typeof text !== 'string' || text.trim() === '') throw new DesktopDispatchError('bad-input', 'the turn text must be a non-empty string')
  const input = [{ type: 'text', text, text_elements: [] }]
  if (skill !== null) {
    if (typeof skill?.name !== 'string' || typeof skill?.path !== 'string') {
      throw new DesktopDispatchError('bad-input', 'the skill element needs explicit name and path strings from resolveSkill')
    }
    input.push({ type: 'skill', name: skill.name, path: skill.path })
  }
  return input
}

/* ---------------------------------------------------------------- session lifecycle */

/** Read the service identity (same-service checks compare process ids). */
export async function readServiceIdentity(session) {
  const answer = await session.call('server/diagnostics', {})
  const pid = answer?.process?.id
  if (typeof pid !== 'number') throw new DesktopDispatchError('bad-diagnostics', `server/diagnostics answered no process id: ${JSON.stringify(answer)}`)
  return { pid }
}

export function threadStartParams({ projectId, workspaceRoot, threadPermissions, model, effort, modelProvider, ephemeral = false }) {
  return {
    ...threadPermissions,
    ...(projectId == null ? {} : { projectId }),
    cwd: resolve(workspaceRoot),
    ephemeral,
    ...(model === undefined ? {} : { model, allowProviderModelFallback: false }),
    ...(modelProvider == null ? {} : { modelProvider }),
    ...(effort === undefined ? {} : { config: { model_reasoning_effort: effort } }),
  }
}

/**
 * Create the session with the strict creation parameters the experiments validated: persistent
 * (`ephemeral: false`), model fallback disabled, inherit host permissions and approval settings, the
 * explicit effort in config; then the user-facing name and a `thread/settings/update` that pins
 * model+effort again (create-time selection alone did not stick on the tested builds).
 */
export async function createDesktopThread({
  session,
  projectId = null,
  threadPermissions,
  workspaceRoot,
  model,
  effort,
  modelProvider = null,
  name,
}) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot === '') throw new DesktopDispatchError('bad-target', 'workspaceRoot is required')
  if (modelProvider !== null && (typeof modelProvider !== 'string' || modelProvider === '')) {
    throw new DesktopDispatchError('bad-target', 'modelProvider must be a non-empty string or null (null omits the field; the served config then answers the provider)')
  }
  if (typeof name !== 'string' || name.trim() === '' || name.length > 200) {
    throw new DesktopDispatchError('bad-target', 'name must be a non-empty string of at most 200 characters')
  }
  const selectedModel = typeof model === 'string' && model.trim() !== '' ? model.trim() : undefined
  const selectedEffort = typeof effort === 'string' && effort.trim() !== '' ? effort.trim() : undefined
  const started = await session.call('thread/start', threadStartParams({
    projectId, workspaceRoot, threadPermissions, model: selectedModel, effort: selectedEffort, modelProvider,
  }))
  const threadId = started?.thread?.id
  if (typeof threadId !== 'string' || threadId === '') {
    throw new DesktopDispatchError('bad-start', `thread/start answered no thread id: ${JSON.stringify(started)}`)
  }
  if (selectedModel !== undefined && started?.model !== selectedModel) {
    throw new DesktopDispatchError('bad-start', `thread/start answered model ${JSON.stringify(started?.model ?? null)}, expected ${JSON.stringify(selectedModel)}`)
  }
  if (projectId !== null && started?.thread?.projectId !== projectId) {
    throw new DesktopDispatchError('bad-start', `thread/start answered projectId ${JSON.stringify(started?.thread?.projectId ?? null)}, expected ${JSON.stringify(projectId)}`)
  }
  await session.call('thread/name/set', { threadId, name })
  // Pin explicit selections: on the tested builds, create-params alone did not survive a reload.
  if (selectedModel !== undefined || selectedEffort !== undefined) {
    await session.call('thread/settings/update', {
      threadId,
      ...(selectedModel === undefined ? {} : { model: selectedModel }),
      ...(selectedEffort === undefined ? {} : { effort: selectedEffort }),
    })
  }
  return { threadId, name }
}
