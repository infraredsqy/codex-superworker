/**
 * Windows user-level, explicit opt-in one-shot upgrade-after-exit and optional shared-entry reopen.
 *
 * Reuses the installer's existing preview, artifact verification, upgrade, switch-journal recovery
 * and registration paths — never duplicates the upgrade state machine, never force-kills any
 * process, never elevates, never registers a daemon/startup item/scheduled task, never clears
 * user drift (`--purge-drift` is never passed), and never modifies the original desktop entry.
 *
 * Other platforms (`darwin` / `linux`) keep direct `upgrade` and zero-write `preview`; requesting
 * after-exit or reopen-only on them is refused cleanly with the platform boundary stated.
 *
 * Three field timings this design handles (and exposes separately):
 * 1. Exit cleanup survives caller/managed process-tree termination (on Windows, launched via
 *    `Win32_Process.Create` with `ShowWindow = 0`, parented by WmiPrvSE outside the caller's job
 *    object and process tree; one-shot — exits as soon as its single transition finishes).
 * 2. Early reopen / active desktop or CLI during exit cleanup: the existing window is preserved
 *    (never killed), current entry (`shared-entry` / `normal-entry` / `cli-active`) is reported
 *    clearly, and neither upgrade nor a second launch runs.
 * 3. Reopen-only (after an already completed upgrade): verifies the installed manifest, plugin
 *    registration and reviewed files, opens the self-created shared entry exactly once, waits for
 *    the launch record, and checks connection read-only via `diagnostics/diagnose.mjs`.
 *
 * Every status record separates four outcomes so callers never conflate them:
 *   outcomes.install       upgraded | already-current | skipped | failed | not-run
 *   outcomes.registration  registered | pending | skipped | failed | not-run
 *   outcomes.reopen        opened-once | already-running | skipped | failed | not-run
 *   outcomes.connection    shared-service-available | check-desktop | unverified | skipped | failed | not-run
 *
 * CLI (also invoked by `install/install.mjs` and the detached Windows watcher):
 *   node install/after-exit.mjs --worker --plan <plan.json>
 *   node install/after-exit.mjs --preflight --plan <plan.json>
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readLaunchPointer, readLaunchRecord } from '../launcher/plugin-link.mjs'
import {
  APP_DIR,
  CONFIG_DIR,
  JOURNAL_NAME,
  LAUNCHER_CONFIG_NAME,
  MANIFEST_NAME,
  MARKETPLACE,
  PLUGIN_ID,
  STATE_DIR,
  defaultRunCodex,
  previewInstall,
  readInstallManifest,
  upgradeProduct,
} from './install.mjs'

export const AFTER_EXIT_SCHEMA = 1
export const DEFAULT_WAIT_TIMEOUT_MS = 20 * 60 * 1000
export const DEFAULT_CLEANUP_TIMEOUT_MS = 30 * 1000
export const DEFAULT_CONNECT_TIMEOUT_MS = 120 * 1000
export const DEFAULT_POLL_INTERVAL_MS = 350

const UNSUPPORTED_MESSAGE = 'one-shot after-exit upgrade and shared-entry reopen are only implemented for Windows; quit the desktop manually and run direct "upgrade" on this platform'

const REVIEWED_PREVIEW_KEYS = [
  'root',
  'artifact',
  'installed',
  'entryValidation',
  'entryPlan',
  'codex',
  'permissions',
  'registrationPlan',
  'wouldRefuse',
  'currentReferences',
]

function isSamePath(left, right, platform = process.platform) {
  const a = resolve(left)
  const b = resolve(right)
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex').toUpperCase()
}

export function isAfterExitSupported(platform = process.platform) {
  return platform === 'win32'
}

export function assertAfterExitSupported(platform = process.platform) {
  if (!isAfterExitSupported(platform)) {
    throw Object.assign(new Error(UNSUPPORTED_MESSAGE), { code: 'after-exit-unsupported' })
  }
}

/** Redact obvious credential/proxy shapes from diagnostic or error lines before persisting. */
export function sanitizeNote(text) {
  return String(text ?? '')
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1<redacted>@')
    .replace(/((?:authorization|bearer|token|secret)\s*[:=]\s*)\S+/gi, '$1<redacted>')
    .replace(/((?:https?|all)_proxy\s*=\s*)\S+/gi, '$1<redacted>')
    .trim()
    .slice(0, 500)
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

function parseJsonStrict(text) {
  return JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''))
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function isInsideDir(candidate, dir, platform = process.platform) {
  const c = resolve(candidate)
  const d = resolve(dir)
  const norm = (value) => (platform === 'win32' ? value.toLowerCase() : value)
  const sep = platform === 'win32' ? '\\' : '/'
  const nc = norm(c)
  const nd = norm(d).replace(/[\\/]+$/, '')
  return nc === nd || nc.startsWith(`${nd}${sep}`)
}

function defaultStateDirFor(root, platform = process.platform) {
  const tag = randomBytes(4).toString('hex')
  const base = platform === 'win32'
    ? (process.env.LOCALAPPDATA ?? dirname(resolve(root)))
    : dirname(resolve(root))
  return join(base, 'SuperWorker-after-exit', tag)
}

function expectedUpgradeRefusal(preview) {
  const installedVersion = preview?.installed?.version
  if (typeof installedVersion !== 'string' || !preview?.artifact?.ok) return null
  return `this install already holds ${installedVersion}; a different build must go through "upgrade", not "install"`
}

/**
 * Validate that a read-only `previewInstall` result represents a clean upgrade candidate
 * (all blocking reasons absent except the expected "must go through upgrade" note when moving
 * to a different build digest).
 */
export function verifyUpgradePreview(preview, { targetDigest = null, allowSameDigest = false } = {}) {
  if (!preview || typeof preview !== 'object') {
    return { ok: false, reason: 'preview result is missing or invalid' }
  }
  if (!preview.artifact?.ok) {
    return { ok: false, reason: preview.artifact?.reason ?? 'target artifact failed verification' }
  }
  if (targetDigest !== null && preview.artifact.digest !== targetDigest) {
    return { ok: false, reason: `target artifact digest changed (expected ${targetDigest.slice(0, 12)}…, got ${String(preview.artifact.digest).slice(0, 12)}…)` }
  }
  if (preview.recoveryPending) {
    return { ok: false, reason: 'an interrupted upgrade switch journal is present; run "recover" first' }
  }
  if (preview.rootState?.state !== 'owned') {
    return { ok: false, reason: preview.rootState?.reason ?? `product root is not an owned installation (state=${preview.rootState?.state ?? 'unknown'})` }
  }
  if (!preview.installed) {
    return { ok: false, reason: 'nothing is installed under the target root; run "install" first' }
  }
  const expectedNotice = expectedUpgradeRefusal(preview)
  const unexpected = (preview.wouldRefuse ?? []).filter((reason) => reason !== expectedNotice)
  if (unexpected.length > 0) {
    return { ok: false, reason: `preview reported blocking reason(s): ${unexpected.join('; ')}` }
  }
  if (!allowSameDigest && (preview.wouldRefuse ?? []).length === 0) {
    return { ok: false, reason: `already at artifact digest ${preview.artifact.digest.slice(0, 12)}…; use --reopen-only to reopen without upgrading` }
  }
  return { ok: true }
}

/**
 * Compare a fresh preview against the reviewed preview snapshot across every security-relevant
 * field. Any difference refuses cleanly before upgrade or reopen runs.
 */
export function compareReviewedPreviews(reviewed, fresh) {
  for (const key of REVIEWED_PREVIEW_KEYS) {
    if (JSON.stringify(reviewed?.[key] ?? null) !== JSON.stringify(fresh?.[key] ?? null)) {
      return { ok: false, field: key, reason: `preview changed since review: ${key}` }
    }
  }
  return { ok: true }
}

function collectReviewedFiles({ rootPath, entryShortcut, preview }) {
  const paths = new Set([
    join(rootPath, MANIFEST_NAME),
    join(rootPath, CONFIG_DIR, LAUNCHER_CONFIG_NAME),
  ])
  if (preview?.entryPlan?.path) paths.add(resolve(preview.entryPlan.path))
  if (preview?.entryPlan?.wrapper) paths.add(resolve(preview.entryPlan.wrapper))
  if (entryShortcut) paths.add(resolve(entryShortcut))
  const configPath = join(rootPath, CONFIG_DIR, LAUNCHER_CONFIG_NAME)
  if (existsSync(configPath)) {
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf8'))
      const fileHashes = config?.entry?.expected?.fileHashes
      if (fileHashes && typeof fileHashes === 'object') {
        for (const scriptPath of Object.keys(fileHashes)) paths.add(resolve(scriptPath))
      }
      if (config?.entry?.shortcutPath) paths.add(resolve(config.entry.shortcutPath))
    } catch {
      // Malformed config will be rejected by preview/manifest checks.
    }
  }
  const files = []
  for (const filePath of [...paths].sort()) {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      throw Object.assign(new Error(`reviewed file is missing: ${filePath}`), { code: 'reviewed-file-missing' })
    }
    files.push({ path: filePath, sha256: sha256File(filePath) })
  }
  return files
}

export function verifyReviewedFiles(reviewedFiles, { skipPaths = [], readHash = sha256File, exists = existsSync, platform = process.platform } = {}) {
  for (const item of reviewedFiles ?? []) {
    if (skipPaths.some((skip) => isSamePath(skip, item.path, platform))) continue
    if (!exists(item.path)) {
      return { ok: false, path: item.path, reason: `reviewed file disappeared: ${item.path}` }
    }
    const actual = readHash(item.path)
    if (String(actual).toUpperCase() !== String(item.sha256).toUpperCase()) {
      return { ok: false, path: item.path, reason: `reviewed file changed: ${item.path}` }
    }
  }
  return { ok: true }
}

/**
 * Build a validated one-shot plan without writing anything to disk (unless the caller writes
 * it explicitly). Validates platform support, desktop identity inputs, preview preconditions and
 * hashes all reviewed files.
 */
export async function buildAfterExitPlan({
  from,
  root,
  entryShortcut,
  entryChain,
  entryExe,
  entryWorkdir,
  desktopLoopbackProxy = false,
  codexExe,
  codexHome,
  desktopPid,
  desktopStart,
  desktopExe,
  reopenShared = false,
  reopenOnly = false,
  stateDir,
  statusFile,
  traceFile,
  lockFile,
  diagOut,
  waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  cleanupTimeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  env = process.env,
  platform = process.platform,
  shell,
  reviewedPreview = null,
  reviewedFiles = null,
  previewFn = previewInstall,
} = {}) {
  assertAfterExitSupported(platform)
  const mode = reopenOnly ? 'reopen-only' : (reopenShared ? 'upgrade-and-reopen' : 'upgrade')
  const pid = Number(desktopPid)
  if (!Number.isInteger(pid) || pid <= 0) {
    throw Object.assign(new Error('--desktop-pid must be a positive integer'), { code: 'invalid-desktop-identity' })
  }
  if (typeof desktopStart !== 'string' || !/^\d{15,20}$/.test(desktopStart)) {
    throw Object.assign(new Error('--desktop-start must be the desktop process StartTime.ToFileTimeUtc() decimal string'), { code: 'invalid-desktop-identity' })
  }
  const rootPath = resolve(root)
  const fromPath = resolve(from)
  const resolvedDesktopExe = desktopExe ? resolve(desktopExe) : (entryExe ? resolve(entryExe) : null)
  if (!resolvedDesktopExe || !isAbsolute(resolvedDesktopExe)) {
    throw Object.assign(new Error('--desktop-exe (or --entry-exe) must be an absolute path to the desktop executable'), { code: 'invalid-desktop-identity' })
  }
  for (const [label, value] of [
    ['--wait-timeout-ms', waitTimeoutMs],
    ['--cleanup-timeout-ms', cleanupTimeoutMs],
    ['--connect-timeout-ms', connectTimeoutMs],
    ['--poll-interval-ms', pollIntervalMs],
  ]) {
    if (!Number.isInteger(value) || value <= 0) {
      throw Object.assign(new Error(`${label} must be a positive integer`), { code: 'invalid-timeout' })
    }
  }
  const preview = await previewFn({
    from: fromPath,
    root: rootPath,
    entryShortcut,
    entryChain,
    entryExe: entryExe ?? resolvedDesktopExe,
    entryWorkdir,
    desktopLoopbackProxy,
    codexExe,
    codexHome,
    env,
    platform,
    shell,
  })
  const check = verifyUpgradePreview(preview, {
    targetDigest: reviewedPreview?.artifact?.digest ?? null,
    allowSameDigest: reopenOnly,
  })
  if (!check.ok) {
    throw Object.assign(new Error(check.reason), { code: 'preview-refused' })
  }
  if (reviewedPreview !== null) {
    const compared = compareReviewedPreviews(reviewedPreview, preview)
    if (!compared.ok) {
      throw Object.assign(new Error(compared.reason), { code: 'preview-changed' })
    }
  }
  if (reopenOnly) {
    const manifest = readInstallManifest(rootPath)
    if (!manifest || manifest.artifactDigest !== preview.artifact.digest || manifest.registration?.state !== 'registered') {
      throw Object.assign(new Error('reopen-only requires an already upgraded and registered installation matching the reviewed artifact'), { code: 'reopen-precondition-failed' })
    }
    if (existsSync(join(rootPath, JOURNAL_NAME))) {
      throw Object.assign(new Error('an interrupted switch journal is present; run "recover" before reopening'), { code: 'recovery-pending' })
    }
  }
  const resolvedStateDir = resolve(stateDir ?? defaultStateDirFor(rootPath, platform))
  if (isInsideDir(resolvedStateDir, rootPath, platform)) {
    throw Object.assign(new Error(`--state-dir must be outside the product root (${rootPath}) so it never appears as foreign content`), { code: 'invalid-state-dir' })
  }
  const files = reviewedFiles ?? collectReviewedFiles({ rootPath, entryShortcut, preview })
  const plan = {
    schema: AFTER_EXIT_SCHEMA,
    mode,
    platform,
    root: rootPath,
    from: fromPath,
    targetDigest: preview.artifact.digest,
    targetVersion: preview.artifact.version,
    previousVersion: preview.installed.version,
    desktop: {
      pid,
      startTimeTicks: desktopStart,
      executablePath: resolvedDesktopExe,
    },
    entry: {
      shortcutPath: entryShortcut ? resolve(entryShortcut) : null,
      chain: entryChain ?? null,
      exe: resolvedDesktopExe,
      workdir: entryWorkdir ? resolve(entryWorkdir) : null,
      desktopLoopbackProxy: Boolean(desktopLoopbackProxy),
    },
    codex: {
      exe: preview.codex.exe,
      codexHome: preview.codex.codexHome,
    },
    sharedEntryPath: preview.entryPlan?.path ?? null,
    reopenShared: reopenShared || reopenOnly,
    reopenOnly,
    reviewedPreview: preview,
    reviewedFiles: files,
    paths: {
      stateDir: resolvedStateDir,
      planFile: join(resolvedStateDir, 'after-exit-plan.json'),
      statusFile: resolve(statusFile ?? join(resolvedStateDir, 'after-exit-status.json')),
      traceFile: resolve(traceFile ?? join(resolvedStateDir, 'after-exit-events.jsonl')),
      lockFile: resolve(lockFile ?? join(resolvedStateDir, 'after-exit.lock')),
      diagOut: resolve(diagOut ?? join(resolvedStateDir, 'after-exit-diag.json')),
    },
    timeouts: {
      waitTimeoutMs,
      cleanupTimeoutMs,
      connectTimeoutMs,
      pollIntervalMs,
    },
    createdAt: new Date().toISOString(),
  }
  return plan
}

/**
 * Check a Windows process identity without touching or killing it, and optionally wait on its
 * OS process handle until it exits or `timeoutMs` elapses. Holding the handle defeats PID reuse.
 */
export function win32InspectDesktop(desktop) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `$p = [Diagnostics.Process]::GetProcessById(${desktop.pid})`,
    '$null = $p.Handle',
    '$started = [string]$p.StartTime.ToFileTimeUtc()',
    '$exe = $p.MainModule.FileName',
    '$session = $p.SessionId',
    '[pscustomobject]@{ alive = !$p.HasExited; pid = $p.Id; startTimeTicks = $started; executablePath = $exe; sessionId = $session } | ConvertTo-Json -Compress',
  ].join('; ')
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  })
  if (result.status !== 0) {
    return { ok: false, alive: false, reason: sanitizeNote(result.stderr || result.stdout || `pwsh exit ${result.status}`) }
  }
  const info = parseJsonStrict(result.stdout)
  const sameExe = info.executablePath && isSamePath(info.executablePath, desktop.executablePath, 'win32')
  const matches = info.startTimeTicks === desktop.startTimeTicks && sameExe
  return { ok: matches, alive: Boolean(info.alive), info, reason: matches ? null : 'desktop identity changed (start time or executable path mismatch)' }
}

/**
 * Hold the Windows process handle for `desktop` and block until exit or `timeoutMs`.
 * Returns `{ ok, exited, reason }`.
 */
export function win32WaitForDesktopExit(desktop, timeoutMs) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `try { $p = [Diagnostics.Process]::GetProcessById(${desktop.pid}) } catch { [Console]::Write('{\"ok\":true,\"exited\":true,\"alreadyGone\":true}'); exit 0 }`,
    'try { $null = $p.Handle } catch { if ($p.HasExited) { [Console]::Write(\'{\"ok\":true,\"exited\":true,\"alreadyGone\":true}\'); exit 0 } throw }',
    `if ([string]$p.StartTime.ToFileTimeUtc() -ne ${psQuote(desktop.startTimeTicks)}) { [Console]::Write('{\"ok\":false,\"exited\":false,\"reason\":\"desktop identity changed\"}'); exit 0 }`,
    'if ($p.HasExited) { [Console]::Write(\'{\"ok\":true,\"exited\":true,\"alreadyGone\":true}\'); exit 0 }',
    `$exe = try { $p.MainModule.FileName } catch { if ($p.HasExited) { [Console]::Write('{\"ok\":true,\"exited\":true,\"alreadyGone\":true}'); exit 0 } throw }`,
    `if (!$exe -and $p.HasExited) { [Console]::Write('{\"ok\":true,\"exited\":true,\"alreadyGone\":true}'); exit 0 }`,
    `if ($exe -ine ${psQuote(desktop.executablePath)}) { [Console]::Write('{\"ok\":false,\"exited\":false,\"reason\":\"desktop identity changed\"}'); exit 0 }`,
    `$done = $p.WaitForExit(${Math.max(1, Math.min(timeoutMs, 2147483000))})`,
    '[Console]::Write((@{ ok = $true; exited = [bool]$done } | ConvertTo-Json -Compress))',
  ].join('; ')
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs + 30000,
  })
  if (result.status !== 0) {
    return { ok: false, exited: false, reason: sanitizeNote(result.stderr || result.stdout || `pwsh exit ${result.status}`) }
  }
  try {
    return parseJsonStrict(result.stdout)
  } catch (error) {
    return { ok: false, exited: false, reason: sanitizeNote(`could not parse exit wait result: ${error.message}`) }
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Read-only inspection of whether any desktop, shared launcher, or Codex CLI process is active.
 * Distinguishes:
 *   - `shared-entry` (live launcher pointer under `<root>/state`)
 *   - `normal-entry` (desktop executable running without a live shared launcher)
 *   - `cli-active` (configured Codex CLI executable running without a desktop)
 *   - `stale-state` (launcher.lock or current-launch.json present with no live launcher pid)
 *   - `none` (cleanly closed)
 */
export function win32InspectActive({ root, desktop, codexExe }) {
  const stateRoot = join(root, STATE_DIR)
  const lockPath = join(stateRoot, 'launcher.lock')
  const pointerPath = join(stateRoot, 'current-launch.json')
  const hasLock = existsSync(lockPath)
  const hasPointer = existsSync(pointerPath)
  let sharedLauncherPid = null
  if (hasPointer) {
    const pointer = readLaunchPointer({ stateRoot })
    if (pointer.ok && processAlive(pointer.pointer?.pid)) {
      sharedLauncherPid = pointer.pointer.pid
    }
  }
  const exes = [desktop?.executablePath, codexExe].filter((p) => typeof p === 'string' && p.length > 0)
  let desktopPids = []
  let cliPids = []
  if (exes.length > 0) {
    const command = [
      "$ErrorActionPreference = 'Stop'",
      '$desktopExe = ' + psQuote(desktop?.executablePath ?? ''),
      '$codexExe = ' + psQuote(codexExe ?? ''),
      '$rows = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and (($desktopExe -and $_.ExecutablePath -ieq $desktopExe) -or ($codexExe -and $_.ExecutablePath -ieq $codexExe)) } | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; exe = $_.ExecutablePath; started = [string]$_.CreationDate.ToFileTimeUtc() } })',
      '@($rows) | ConvertTo-Json -Compress -Depth 3',
    ].join('; ')
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', command], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
    })
    if (result.status !== 0) {
      throw new Error(`could not inspect active processes: ${sanitizeNote(result.stderr || result.stdout || `pwsh exit ${result.status}`)}`)
    }
    const text = String(result.stdout ?? '').replace(/^\uFEFF/, '').trim()
    const parsed = text === '' ? [] : (() => { const v = JSON.parse(text); return Array.isArray(v) ? v : [v] })()
    for (const row of parsed) {
      if (desktop?.executablePath && isSamePath(row.exe, desktop.executablePath, 'win32')) desktopPids.push(row)
      else if (codexExe && isSamePath(row.exe, codexExe, 'win32')) cliPids.push(row)
    }
  }
  const originalStillAlive = desktopPids.some((row) => row.pid === desktop?.pid && row.started === desktop?.startTimeTicks)
  if (sharedLauncherPid !== null) {
    return {
      kind: 'shared-entry',
      active: true,
      originalStillAlive,
      sharedLauncherPid,
      desktopPids,
      cliPids,
      hasLock,
      hasPointer,
    }
  }
  if (desktopPids.length > 0) {
    return {
      kind: 'normal-entry',
      active: true,
      originalStillAlive,
      sharedLauncherPid: null,
      desktopPids,
      cliPids,
      hasLock,
      hasPointer,
    }
  }
  if (cliPids.length > 0) {
    return {
      kind: 'cli-active',
      active: true,
      originalStillAlive: false,
      sharedLauncherPid: null,
      desktopPids,
      cliPids,
      hasLock,
      hasPointer,
    }
  }
  if (hasLock || hasPointer) {
    return {
      kind: 'stale-state',
      active: true,
      originalStillAlive: false,
      sharedLauncherPid: null,
      desktopPids: [],
      cliPids: [],
      hasLock,
      hasPointer,
    }
  }
  return { kind: 'none', active: false, originalStillAlive: false, sharedLauncherPid: null, desktopPids: [], cliPids: [], hasLock: false, hasPointer: false }
}

/**
 * Open the self-created shared entry once (hidden window, no console flash).
 */
export function win32OpenSharedEntry(entryPath) {
  if (!existsSync(entryPath)) {
    throw new Error(`shared entry does not exist: ${entryPath}`)
  }
  const command = `$ErrorActionPreference = 'Stop'; Start-Process -FilePath ${psQuote(entryPath)} -WindowStyle Hidden`
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  })
  if (result.status !== 0) {
    throw new Error(`could not open shared entry (pwsh exit ${result.status}): ${sanitizeNote(result.stderr || result.stdout)}`)
  }
}

/**
 * Verify the newly installed plugin registration via `codex plugin list --marketplace ... --json`.
 */
export function defaultVerifyRegistration({ manifest, codexExe, runCodex = defaultRunCodex, env = process.env }) {
  const childEnv = { ...env, CODEX_HOME: manifest.codexHome }
  const listed = runCodex({ exe: codexExe, args: ['plugin', 'list', '--marketplace', MARKETPLACE, '--json'], env: childEnv })
  if (listed.status !== 0) {
    return { ok: false, reason: `codex plugin list failed (exit ${listed.status}): ${sanitizeNote(listed.stderr || listed.stdout || listed.error)}` }
  }
  let parsed
  try {
    const text = String(listed.stdout ?? '').replace(/^\uFEFF/, '')
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    parsed = JSON.parse(text.slice(start, end + 1))
  } catch {
    return { ok: false, reason: 'codex plugin list returned unreadable JSON' }
  }
  const hits = (parsed?.installed ?? []).filter((item) => item?.pluginId === PLUGIN_ID && item?.enabled === true && item?.installed === true && item?.version === manifest.version)
  if (hits.length !== 1) {
    return { ok: false, reason: `expected 1 enabled ${PLUGIN_ID} v${manifest.version} entry, found ${hits.length}` }
  }
  return { ok: true, version: manifest.version }
}

/**
 * Run the read-only diagnostic CLI against `<root>/state` with `--expect shared` and inspect
 * `checks.connection.status`.
 */
export function defaultRunDiagnostic({ root, diagOut, env = process.env }) {
  const diagScript = join(root, APP_DIR, 'diagnostics', 'diagnose.mjs')
  if (!existsSync(diagScript)) {
    return { ok: false, connection: 'unverified', reason: `diagnostic script missing: ${diagScript}` }
  }
  mkdirSync(dirname(diagOut), { recursive: true })
  const stateRoot = join(root, STATE_DIR)
  const result = spawnSync(process.execPath, [diagScript, '--state-root', stateRoot, '--expect', 'shared', '--json', diagOut], {
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  })
  if (result.status !== 0) {
    return { ok: false, connection: 'failed', reason: `read-only diagnostic exited ${result.status}: ${sanitizeNote(result.stderr || result.stdout)}` }
  }
  try {
    const report = parseJsonStrict(readFileSync(diagOut, 'utf8'))
    const connectionStatus = report?.checks?.connection?.status ?? 'unverified'
    return {
      ok: true,
      connection: connectionStatus === 'shared-service-available' ? 'shared-service-available' : 'check-desktop',
      connectionStatus,
      overallStatus: report?.overall?.status ?? 'unverified',
      entryStatus: report?.checks?.entry?.status ?? 'unverified',
      diagOut,
    }
  } catch (error) {
    return { ok: false, connection: 'failed', reason: sanitizeNote(`could not read diagnostic output: ${error.message}`) }
  }
}

function defaultWaitForLaunchRecord({ root, timeoutMs, pollIntervalMs, sleep }) {
  const stateRoot = join(root, STATE_DIR)
  const deadline = Date.now() + timeoutMs
  let sawStart = false
  return (async () => {
    while (Date.now() < deadline) {
      const pointer = readLaunchPointer({ stateRoot })
      if (pointer.ok) {
        sawStart = true
        const rec = readLaunchRecord({ stateRoot, pointer: pointer.pointer })
        if (rec.ok && ['open', 'faulted', 'draining'].includes(rec.record.state)) {
          return { ok: true, state: rec.record.state }
        }
      } else if (sawStart) {
        return { ok: true, state: 'gone' }
      }
      await sleep(pollIntervalMs)
    }
    return { ok: false, state: 'timeout' }
  })()
}

function defaultSleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function makeRecorder({ plan, writeStatus, appendTrace }) {
  const events = []
  const record = (state, { note = '', outcomes, currentEntry = 'unknown', recovery = null } = {}) => {
    const event = {
      time: new Date().toISOString(),
      state,
      watcher: process.pid,
      desktopPid: plan.desktop.pid,
      mode: plan.mode,
      note: sanitizeNote(note),
      outcomes: { ...outcomes },
      currentEntry,
      ...(recovery ? { recovery: sanitizeNote(recovery) } : {}),
    }
    events.push(event)
    if (writeStatus) writeAtomic(plan.paths.statusFile, `${JSON.stringify(event, null, 2)}\n`)
    if (appendTrace) {
      mkdirSync(dirname(plan.paths.traceFile), { recursive: true })
      appendFileSync(plan.paths.traceFile, `${JSON.stringify(event)}\n`, 'utf8')
    }
    return event
  }
  return { events, record }
}

/**
 * Acquire a single-use exclusive lock file. Duplicate triggers are refused rather than
 * overwriting or removing an existing lock file.
 */
function acquireSingleUseLock(lockFile) {
  mkdirSync(dirname(lockFile), { recursive: true })
  try {
    const fd = openSync(lockFile, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n', 'utf8')
    return fd
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw Object.assign(new Error(`after-exit lock already exists (${lockFile}); duplicate trigger refused so upgrade/reopen runs at most once`), { code: 'duplicate-trigger' })
    }
    throw error
  }
}

/**
 * Check if cached plugin files match the installed app copy (best-effort when `installedPath` is
 * recorded and exists).
 */
function verifyCachedBinding(rootPath, manifest) {
  const installedPath = manifest?.registration?.installedPath
  if (typeof installedPath !== 'string' || !existsSync(installedPath)) return { ok: true, skipped: true }
  const appBinding = join(rootPath, APP_DIR, 'mcp', 'desktop-binding.json')
  const cachedBinding = join(installedPath, 'mcp', 'desktop-binding.json')
  if (!existsSync(appBinding) || !existsSync(cachedBinding)) {
    return { ok: false, reason: 'desktop-binding.json missing from installed app or cached plugin copy' }
  }
  if (sha256File(appBinding) !== sha256File(cachedBinding)) {
    return { ok: false, reason: 'cached plugin desktop-binding.json does not match installed app copy' }
  }
  return { ok: true }
}

/**
 * Execute the one-shot after-exit state machine.
 * All OS interactions are injectable via `seams` so isolated tests can replay all three real
 * field timings and every safety refusal without touching the real desktop, CLI or explorer.
 */
export async function runAfterExitWorker(plan, {
  dryRun = false,
  seams = {},
} = {}) {
  const platform = seams.platform ?? plan.platform ?? process.platform
  const outcomes = {
    install: plan.reopenOnly ? 'already-current' : 'not-run',
    registration: 'not-run',
    reopen: plan.reopenShared ? 'not-run' : 'skipped',
    connection: plan.reopenShared ? 'not-run' : 'skipped',
  }
  const { record, events } = makeRecorder({
    plan,
    writeStatus: !dryRun,
    appendTrace: !dryRun,
  })
  const inspectDesktop = seams.inspectDesktop ?? win32InspectDesktop
  const waitForExit = seams.waitForExit ?? win32WaitForDesktopExit
  const inspectActive = seams.inspectActive ?? win32InspectActive
  const previewFn = seams.previewInstall ?? previewInstall
  const upgradeFn = seams.upgradeProduct ?? upgradeProduct
  const readManifestFn = seams.readInstallManifest ?? readInstallManifest
  const verifyRegFn = seams.verifyRegistration ?? defaultVerifyRegistration
  const openSharedEntry = seams.openSharedEntry ?? win32OpenSharedEntry
  const waitForLaunchRecord = seams.waitForLaunchRecord ?? defaultWaitForLaunchRecord
  const runDiagnostic = seams.runDiagnostic ?? defaultRunDiagnostic
  const verifyFilesFn = seams.verifyReviewedFiles ?? verifyReviewedFiles
  const sleep = seams.sleep ?? defaultSleep
  const env = seams.env ?? process.env
  const shell = seams.shell
  const runCodex = seams.runCodex ?? defaultRunCodex

  let lockFd = null
  const finish = (state, opts = {}) => {
    const finalEvent = record(state, { outcomes, ...opts })
    return { ...finalEvent, events }
  }

  try {
    assertAfterExitSupported(platform)

    // Fail fast on duplicate trigger before inspecting files/manifest (a concurrent or finished
    // run may already be modifying or have updated install-manifest.json). The atomic `wx` create
    // below still guards against races between check and lock acquisition.
    if (!dryRun && existsSync(plan.paths.lockFile)) {
      throw Object.assign(new Error(`after-exit lock already exists (${plan.paths.lockFile}); duplicate trigger refused so upgrade/reopen runs at most once`), { code: 'duplicate-trigger' })
    }

    let reviewedFiles = plan.reviewedFiles
    const confirmFiles = ({ skipManifest = false } = {}) => {
      const skipPaths = skipManifest ? [join(plan.root, MANIFEST_NAME)] : []
      const res = verifyFilesFn(reviewedFiles, { skipPaths, platform })
      if (!res.ok) throw Object.assign(new Error(res.reason), { code: 'reviewed-file-changed' })
    }

    const confirmPlan = async () => {
      confirmFiles({ skipManifest: false })
      const fresh = await previewFn({
        from: plan.from,
        root: plan.root,
        entryShortcut: plan.entry.shortcutPath ?? undefined,
        entryChain: plan.entry.chain ?? undefined,
        entryExe: plan.entry.exe,
        entryWorkdir: plan.entry.workdir ?? undefined,
        desktopLoopbackProxy: plan.entry.desktopLoopbackProxy,
        codexExe: plan.codex.exe,
        codexHome: plan.codex.codexHome,
        env,
        platform,
        shell,
      })
      const verified = verifyUpgradePreview(fresh, {
        targetDigest: plan.targetDigest,
        allowSameDigest: plan.reopenOnly,
      })
      if (!verified.ok) throw Object.assign(new Error(verified.reason), { code: 'preview-refused' })
      const compared = compareReviewedPreviews(plan.reviewedPreview, fresh)
      if (!compared.ok) throw Object.assign(new Error(compared.reason), { code: 'preview-changed' })
      if (plan.reopenOnly) {
        const manifest = readManifestFn(plan.root)
        if (!manifest || manifest.artifactDigest !== plan.targetDigest || manifest.registration?.state !== 'registered') {
          throw Object.assign(new Error('installed manifest no longer matches the reviewed upgraded build'), { code: 'install-changed' })
        }
        outcomes.registration = 'registered'
      }
      return fresh
    }

    // 1. Pre-wait identity & plan verification.
    const identity = inspectDesktop(plan.desktop)
    if (!identity.ok) {
      throw Object.assign(new Error(identity.reason ?? 'desktop identity check failed'), { code: 'identity-mismatch' })
    }
    await confirmPlan()

    if (dryRun) {
      return finish('preflight-passed', {
        note: 'preflight verified desktop identity, reviewed plan and files; nothing written or launched',
      })
    }

    // 2. Single-use exclusive lock (never deletes or overwrites an existing lock).
    lockFd = acquireSingleUseLock(plan.paths.lockFile)

    const deadlineIso = new Date(Date.now() + plan.timeouts.waitTimeoutMs).toISOString()
    record('waiting-for-exit', {
      note: `waiting until ${deadlineIso} for desktop pid ${plan.desktop.pid} to exit`,
      outcomes,
    })

    // 3. Wait for the original desktop process handle to exit.
    const waitResult = await waitForExit(plan.desktop, plan.timeouts.waitTimeoutMs)
    if (!waitResult.ok) {
      throw Object.assign(new Error(waitResult.reason ?? 'failed while waiting for desktop exit'), { code: 'wait-failed' })
    }
    if (!waitResult.exited) {
      return finish('expired', {
        note: `desktop pid ${plan.desktop.pid} did not exit within ${plan.timeouts.waitTimeoutMs}ms; nothing changed`,
        recovery: 're-run preview and start a new one-shot waiter when ready to quit the desktop',
      })
    }

    // 4. Exit cleanup wait (never kills any process).
    record('waiting-for-processes', {
      note: `waiting up to ${plan.timeouts.cleanupTimeoutMs}ms for related processes and launcher state to clear`,
      outcomes,
    })
    const cleanupDeadline = Date.now() + plan.timeouts.cleanupTimeoutMs
    let active = inspectActive({ root: plan.root, desktop: plan.desktop, codexExe: plan.codex.exe })
    while (active.active && Date.now() < cleanupDeadline) {
      await sleep(plan.timeouts.pollIntervalMs)
      active = inspectActive({ root: plan.root, desktop: plan.desktop, codexExe: plan.codex.exe })
    }

    if (active.active) {
      if (active.originalStillAlive) {
        return finish('stopped', {
          note: 'original desktop process did not finish exiting within the cleanup window; no process was stopped',
          currentEntry: active.kind === 'shared-entry' ? 'shared-entry' : 'normal-entry',
          recovery: 'fully quit the desktop before retrying upgrade',
        })
      }
      if (active.kind === 'shared-entry' || active.kind === 'normal-entry' || active.kind === 'cli-active') {
        outcomes.install = plan.reopenOnly ? 'already-current' : 'skipped'
        outcomes.reopen = 'already-running'
        outcomes.connection = 'skipped'
        const label = active.kind === 'shared-entry'
          ? 'shared entry'
          : (active.kind === 'normal-entry' ? 'normal entry' : 'Codex CLI')
        return finish('already-running', {
          note: `${label} is already active; existing window was preserved, no process was stopped, and neither upgrade nor another launch ran`,
          currentEntry: active.kind,
          recovery: active.kind === 'shared-entry'
            ? 'quit the shared desktop completely before retrying upgrade if an upgrade is still needed'
            : 'keep working in the existing window, or quit it completely and re-run the one-shot waiter',
        })
      }
      return finish('stopped', {
        note: 'launcher lock or launch pointer remained after exit cleanup with no live launcher process; refusing to delete or guess',
        currentEntry: 'unknown',
        recovery: `inspect ${join(plan.root, STATE_DIR)} and run diagnostics before retrying`,
      })
    }

    // 5. Re-verify reviewed plan and files right before touching anything.
    await confirmPlan()

    // Check active state one last time right before switching.
    active = inspectActive({ root: plan.root, desktop: plan.desktop, codexExe: plan.codex.exe })
    if (active.active) {
      outcomes.install = plan.reopenOnly ? 'already-current' : 'skipped'
      outcomes.reopen = active.kind === 'cli-active' ? 'skipped' : 'already-running'
      outcomes.connection = 'skipped'
      return finish('already-running', {
        note: `${active.kind} appeared before upgrade; existing window was preserved and nothing was stopped`,
        currentEntry: active.kind,
        recovery: 'quit the active desktop/CLI completely before retrying',
      })
    }

    // 6. Upgrade (unless reopen-only mode).
    let manifest = readManifestFn(plan.root)
    if (!plan.reopenOnly) {
      record('upgrading', {
        note: `upgrading ${plan.previousVersion} -> ${plan.targetVersion}`,
        outcomes,
      })
      let result
      try {
        result = await upgradeFn({
          from: plan.from,
          root: plan.root,
          purgeDrift: false, // hard rule: never auto-clear user drift
          shell,
          codexExe: plan.codex.exe,
          codexHome: plan.codex.codexHome,
          env,
          platform,
          runCodex,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        outcomes.install = 'failed'
        outcomes.registration = 'not-run'
        if (plan.reopenShared) {
          outcomes.reopen = 'skipped'
          outcomes.connection = 'skipped'
        }
        const hasJournal = existsSync(join(plan.root, JOURNAL_NAME))
        return finish('stopped', {
          note: `upgrade failed: ${message}`,
          currentEntry: 'none',
          recovery: hasJournal
            ? `switch journal detected; run: node install/install.mjs recover --root "${plan.root}" --json`
            : `review the error and root state before retrying; do not pass --purge-drift without user approval`,
        })
      }
      if (!result?.ok) {
        outcomes.install = 'failed'
        if (plan.reopenShared) {
          outcomes.reopen = 'skipped'
          outcomes.connection = 'skipped'
        }
        return finish('stopped', {
          note: `upgrade did not succeed: ${JSON.stringify(result)}`,
          currentEntry: 'none',
          recovery: `run: node install/install.mjs recover --root "${plan.root}" --json`,
        })
      }
      outcomes.install = result.action === 'already-current' ? 'already-current' : 'upgraded'
      // The installer can update the shared .lnk icon. Match both sides of that
      // specific write so unrelated changes still stop the one-shot reopen.
      const change = result.iconChange
      if (change && plan.sharedEntryPath && isSamePath(change.path, plan.sharedEntryPath, platform)) {
        reviewedFiles = reviewedFiles.map(file =>
          isSamePath(file.path, change.path, platform) && file.sha256 === change.before
            ? { ...file, sha256: change.after } : file)
      }
      manifest = readManifestFn(plan.root)
      if (!manifest || manifest.artifactDigest !== plan.targetDigest) {
        outcomes.install = 'failed'
        outcomes.reopen = plan.reopenShared ? 'skipped' : 'skipped'
        outcomes.connection = plan.reopenShared ? 'skipped' : 'skipped'
        return finish('stopped', {
          note: 'installed manifest digest does not match target artifact after upgrade',
          currentEntry: 'none',
          recovery: `inspect ${join(plan.root, MANIFEST_NAME)} and run recover if a switch journal exists`,
        })
      }
      if (manifest.registration?.state !== 'registered') {
        outcomes.registration = manifest.registration?.state === 'pending' ? 'pending' : 'failed'
        if (plan.reopenShared) {
          outcomes.reopen = 'skipped'
          outcomes.connection = 'skipped'
        }
        return finish('stopped', {
          note: `app tree switched (${outcomes.install}) but plugin registration is ${outcomes.registration}: ${manifest.registration?.reason ?? 'unverified'}`,
          currentEntry: 'none',
          recovery: `fix the Codex CLI issue and re-run "install" with the same --from "${plan.from}" and original options (including --desktop-loopback-proxy if used) to repair registration`,
        })
      }
      const regCheck = verifyRegFn({ manifest, codexExe: plan.codex.exe, runCodex, env })
      if (!regCheck.ok) {
        outcomes.registration = 'failed'
        if (plan.reopenShared) {
          outcomes.reopen = 'skipped'
          outcomes.connection = 'skipped'
        }
        return finish('stopped', {
          note: `app tree switched (${outcomes.install}) but plugin registration verification failed: ${regCheck.reason}`,
          currentEntry: 'none',
          recovery: `verify with "codex plugin list --marketplace ${MARKETPLACE} --json" and re-run "install" with the same --from if needed`,
        })
      }
      const bindingCheck = verifyCachedBinding(plan.root, manifest)
      if (!bindingCheck.ok) {
        outcomes.registration = 'failed'
        if (plan.reopenShared) {
          outcomes.reopen = 'skipped'
          outcomes.connection = 'skipped'
        }
        return finish('stopped', {
          note: `app tree switched (${outcomes.install}) but cached plugin binding mismatch: ${bindingCheck.reason}`,
          currentEntry: 'none',
          recovery: `re-run "install" with the same --from "${plan.from}" and original options to refresh the cached plugin copy`,
        })
      }
      outcomes.registration = 'registered'
    }

    if (!plan.reopenShared) {
      return finish('completed', {
        note: `upgrade completed (${plan.previousVersion} -> ${plan.targetVersion}); reopen was not requested`,
        currentEntry: 'none',
      })
    }

    // 7. Optional shared-entry reopen (at most ONCE).
    confirmFiles({ skipManifest: !plan.reopenOnly })
    active = inspectActive({ root: plan.root, desktop: plan.desktop, codexExe: plan.codex.exe })
    if (active.active) {
      outcomes.reopen = 'already-running'
      outcomes.connection = 'skipped'
      return finish('already-running', {
        note: `${active.kind} became active before reopening the shared entry; existing window was preserved and no duplicate launch was attempted`,
        currentEntry: active.kind,
        recovery: active.kind === 'shared-entry'
          ? 'shared desktop is already open; run read-only diagnostics to verify connection'
          : 'quit the normal desktop before opening the shared entry',
      })
    }
    if (!plan.sharedEntryPath) {
      outcomes.reopen = 'failed'
      outcomes.connection = 'skipped'
      return finish('stopped', {
        note: 'shared entry path is missing from the reviewed plan',
        currentEntry: 'none',
      })
    }

    record('opening-shared-entry', {
      note: 'opening the self-created shared entry once',
      outcomes,
    })
    openSharedEntry(plan.sharedEntryPath)
    outcomes.reopen = 'opened-once'

    // 8. Read-only connection verification.
    record('verifying-connection', {
      note: 'waiting for shared launch record and running read-only diagnostic',
      outcomes,
    })
    await waitForLaunchRecord({
      root: plan.root,
      timeoutMs: plan.timeouts.connectTimeoutMs,
      pollIntervalMs: plan.timeouts.pollIntervalMs,
      sleep,
    })
    const diag = runDiagnostic({ root: plan.root, diagOut: plan.paths.diagOut, env })
    outcomes.connection = diag.connection ?? 'unverified'
    if (diag.ok && diag.connection === 'shared-service-available') {
      return finish(plan.reopenOnly ? 'shared-connected' : 'completed', {
        note: 'shared entry opened once and read-only diagnostic confirmed shared-service-available (chat visibility still requires on-site confirmation)',
        currentEntry: 'shared-entry',
      })
    }
    return finish('check-desktop', {
      note: `shared entry was opened only once, but connection check reported ${diag.connectionStatus ?? diag.connection}${diag.reason ? ` (${diag.reason})` : ''}; inspect ${plan.paths.diagOut}`,
      currentEntry: 'unknown',
      recovery: `do not launch again blindly; inspect ${plan.paths.diagOut} or re-run diagnostics with --state-root "${join(plan.root, STATE_DIR)}" --expect shared`,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error?.code
    if (plan.reopenShared && outcomes.reopen === 'not-run') outcomes.reopen = 'skipped'
    if (plan.reopenShared && outcomes.connection === 'not-run') outcomes.connection = 'skipped'
    if (!plan.reopenOnly && outcomes.install === 'not-run') outcomes.install = 'skipped'
    return finish('stopped', {
      note: message,
      currentEntry: 'unknown',
      recovery: code === 'duplicate-trigger'
        ? `verify no waiter is running before reviewing ${plan.paths.lockFile}`
        : code === 'reviewed-file-changed' || code === 'preview-changed' || code === 'identity-mismatch'
          ? 're-run preview and confirm the current environment before starting a new waiter'
          : undefined,
    })
  } finally {
    if (lockFd !== null) {
      try { closeSync(lockFd) } catch { /* ignore */ }
    }
  }
}

/**
 * Launch the detached one-shot Windows watcher outside the caller's managed process tree and
 * job object using `Win32_Process.Create` with `ShowWindow = 0` (no console window, no daemon,
 * no startup item, no scheduled task, no elevation).
 */
export function win32SpawnDetachedWatcher({ nodeExe = process.execPath, scriptPath = fileURLToPath(import.meta.url), planFile, cwd }) {
  const cmdLine = `"${nodeExe}" "${scriptPath}" --worker --plan "${planFile}"`
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(cmdLine)}; CurrentDirectory = ${psQuote(cwd)}; ProcessStartupInformation = $si }`,
    'if ($r.ReturnValue -ne 0) { throw ("Win32_Process.Create failed with ReturnValue=" + $r.ReturnValue) }',
    '[Console]::Write((@{ pid = [int]$r.ProcessId; returnValue = [int]$r.ReturnValue } | ConvertTo-Json -Compress))',
  ].join('; ')
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  })
  if (result.status !== 0) {
    throw new Error(`could not launch detached after-exit watcher (pwsh exit ${result.status}): ${sanitizeNote(result.stderr || result.stdout)}`)
  }
  const parsed = parseJsonStrict(result.stdout)
  if (!Number.isInteger(parsed?.pid) || parsed.pid <= 0) {
    throw new Error('Win32_Process.Create returned no valid watcher pid')
  }
  return { pid: parsed.pid, mechanism: 'Win32_Process.Create' }
}

/**
 * Persist the reviewed plan under `plan.paths.stateDir` (outside `<root>`), check preflight, and
 * spawn the detached one-shot watcher. If a lock already exists, refuse without touching it.
 */
export async function startAfterExitWatcher(plan, { spawnWatcher = win32SpawnDetachedWatcher, seams = {} } = {}) {
  assertAfterExitSupported(plan.platform)
  if (existsSync(plan.paths.lockFile)) {
    throw Object.assign(new Error(`after-exit lock already exists (${plan.paths.lockFile}); duplicate trigger refused so upgrade/reopen runs at most once`), { code: 'duplicate-trigger' })
  }
  const preflight = await runAfterExitWorker(plan, { dryRun: true, seams })
  if (preflight.state !== 'preflight-passed') {
    throw Object.assign(new Error(preflight.note || 'after-exit preflight failed'), { code: 'preflight-failed', preflight })
  }
  mkdirSync(dirname(plan.paths.planFile), { recursive: true })
  writeAtomic(plan.paths.planFile, `${JSON.stringify(plan, null, 2)}\n`)
  const launched = spawnWatcher({ planFile: plan.paths.planFile, cwd: dirname(plan.paths.planFile) })
  return {
    ok: true,
    action: 'after-exit-scheduled',
    mode: plan.mode,
    watcherPid: launched.pid,
    mechanism: launched.mechanism ?? 'custom',
    planFile: plan.paths.planFile,
    statusFile: plan.paths.statusFile,
    traceFile: plan.paths.traceFile,
    lockFile: plan.paths.lockFile,
    diagOut: plan.paths.diagOut,
    outcomes: preflight.outcomes,
  }
}

function parseWorkerArgs(argv) {
  const out = { worker: false, preflight: false, plan: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--worker') out.worker = true
    else if (arg === '--preflight') out.preflight = true
    else if (arg === '--plan') {
      if (i + 1 >= argv.length) throw new Error('--plan needs a value')
      out.plan = resolve(argv[++i])
    } else if (arg.startsWith('--plan=')) out.plan = resolve(arg.slice('--plan='.length))
    else throw new Error(`unknown option: ${arg}`)
  }
  if (!out.plan) throw new Error('--plan <plan.json> is required')
  if (out.worker === out.preflight) throw new Error('pass exactly one of --worker or --preflight')
  return out
}

async function runCli(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseWorkerArgs(argv)
  } catch (error) {
    console.error(`[after-exit] ${error.message}`)
    return 2
  }
  let plan
  try {
    plan = parseJsonStrict(readFileSync(options.plan, 'utf8'))
  } catch (error) {
    console.error(`[after-exit] could not read plan: ${error.message}`)
    return 1
  }
  const result = await runAfterExitWorker(plan, { dryRun: options.preflight })
  console.log(JSON.stringify(result, null, 2))
  return ['preflight-passed', 'completed', 'shared-connected', 'already-running', 'expired', 'check-desktop'].includes(result.state) ? 0 : 1
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code }).catch((error) => {
    console.error(`[after-exit] ERROR: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
