#!/usr/bin/env node
/**
 * The user-level installer for the standalone packed artifact: install, upgrade, uninstall,
 * recovery and a read-only preview. It installs the plugin (Codex local marketplace/plugin
 * registration) and the shared desktop launcher (product root with the packed app tree, the
 * launcher config and one created desktop entry) from the standalone artifact into an isolated,
 * user-scoped location. It never depends on a development checkout or the DSH source repo: every
 * path it needs after install lives inside the product root, the user's CODEX_HOME or the user's
 * own machine facts recorded at install time.
 *
 * Ownership and reversibility (the design's hard rules, enforced here):
 * - Everything the install creates is recorded in `install-manifest.json` (the ownership
 *   record: per-file sha256 of the app tree, created entries with their exact shape, the
 *   registration state). Uninstall removes only what this manifest proves is ours.
 * - The original desktop entry is only read (validated through the launcher's own
 *   `locateEntry`), never written. Its refusals pass through verbatim — an original-entry check
 *   that refuses is never bypassed.
 * - A user-modified recorded entry or user content inside the product root is kept and named,
 *   never silently deleted; removal needs the explicit `--purge-drift` consent.
 * - A running launcher (live pid in the protected launch pointer) blocks upgrade/uninstall with
 *   its pid — nothing is ever force-killed.
 * - Upgrade stages and verifies the full new app tree (digest-verified copy) before the switch,
 *   and the switch is journaled so an interruption (injected with `SW_INSTALL_CRASH_AFTER` for
 *   tests, or a real crash) is recovered by the next install/upgrade/uninstall/recover call:
 *   complete the switch, or restore the previous build — never leave a half-swapped root.
 * - Reinstall with the same artifact digest is idempotent (verify + repair, no duplicates).
 *
 * Product root layout (all user-scoped, no admin rights):
 *   <root>/app/                 the packed artifact tree (marketplace source + launcher runtime)
 *   <root>/config/launcher.json the launcher config written at install (entry + codexHome)
 *   <root>/bin/                 entry helper files (platform-specific)
 *   <root>/state/               launcher state root (created by the launcher at first launch)
 *   <root>/install-manifest.json the ownership record
 *   <root>/switch-journal.json  transient, present only during an interrupted upgrade switch
 *
 * CLI:
 *   node install/install.mjs preview  [--from <artifact>] [--root <dir>] [entry options] [codex options] [--json]
 *   node install/install.mjs install  --from <artifact> ... entry options ... codex options ...
 *   node install/install.mjs upgrade  --from <artifact> [--root <dir>] [--purge-drift] [codex options]
 *   node install/install.mjs uninstall [--root <dir>] [--purge-drift] [codex options]
 *   node install/install.mjs recover  [--root <dir>]
 * Entry options: --entry-shortcut <path> | --entry-chain '<json array>' --entry-exe <desktopExe>
 *                [--entry-workdir <dir>]
 * Codex options: --codex-exe <path>  --codex-home <dir>
 *
 * Library: the `installProduct` / `upgradeProduct` / `uninstallProduct` / `previewInstall` /
 * `recoverInstall` exports take injectable `runCodex` (the codex CLI seam — fast tests inject a
 * recorder) and platform entry `shell` seams so the state machine runs without spawning pwsh or
 * codex; the real seams are exercised by installer-lab.test.mjs.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readLaunchPointer } from '../launcher/plugin-link.mjs'
import { probeExeVersion, resolveCodexExe } from '../launcher/platforms/common.mjs'

export const INSTALL_SCHEMA = 1
export const MANIFEST_NAME = 'install-manifest.json'
export const JOURNAL_NAME = 'switch-journal.json'
export const APP_DIR = 'app'
export const STATE_DIR = 'state'
export const CONFIG_DIR = 'config'
export const BIN_DIR = 'bin'
export const LAUNCHER_CONFIG_NAME = 'launcher.json'
const BINDING_FILE = 'mcp/desktop-binding.json'
export const MARKETPLACE = 'superworker-local'
export const PLUGIN_ID = `codex-superworker@${MARKETPLACE}`
/** The managed trees the sync manifest owns (mirrors scripts/lib/sync-core.mjs). */
const MANAGED_DIRS = ['vendor/superworker-core', 'vendor/superworker-ui', 'skills', 'mcp/shared']
/** Files/dirs a packed artifact must carry for this installer to accept it. */
const REQUIRED_ARTIFACT_FILES = ['plugin.json', 'mcp.json', 'sync-manifest.json', '.agents/plugins/marketplace.json', 'launcher/desktop-launcher.mjs', 'install/install.mjs']
const REQUIRED_ARTIFACT_DIRS = ['mcp', 'vendor/superworker-core', 'vendor/superworker-ui', 'skills', 'launcher', 'install']
/** The top-level names inside the product root this install creates or recovers. */
export const OWNED_TOP = new Set([APP_DIR, STATE_DIR, CONFIG_DIR, BIN_DIR, MANIFEST_NAME, JOURNAL_NAME])

function byCodepoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function isSamePath(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * Walk a real directory (symlinks refused: an artifact or app tree reached through a link must
 * not be trusted byte-for-byte) into sorted `{ rel, bytes, sha256 }` entries.
 */
function walkTree(dir, base = dir, out = []) {
  const real = realpathSync(dir)
  if (!isSamePath(real, dir)) {
    throw new Error(`refusing to walk ${dir}: it is a symlink or junction pointing at ${real}`)
  }
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodepoint(a.name, b.name))) {
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`refusing to walk ${full}: symlinked entries are not trusted in an artifact or installed tree`)
    if (entry.isDirectory()) walkTree(full, base, out)
    else if (entry.isFile()) {
      const bytes = readFileSync(full)
      out.push({ rel: relative(base, full).split(sep).join('/'), bytes: bytes.length, sha256: sha256Bytes(bytes) })
    }
  }
  return out
}

function treeDigest(entries) {
  return sha256Bytes(Buffer.from(entries.map((entry) => `${entry.rel}\n${entry.sha256}\n`).join(''), 'utf8'))
}

function treeToMap(entries) {
  return Object.fromEntries(entries.map((entry) => [entry.rel, entry.sha256]))
}

/** The artifact's own managed-tree check, mirroring scripts/lib/sync-core.mjs verifyManifest. */
export function verifyManagedOutput(dir) {
  const manifestPath = join(dir, 'sync-manifest.json')
  if (!existsSync(manifestPath)) return { ok: false, error: 'sync-manifest.json is missing', missing: [], changed: [], extra: [] }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { ok: false, error: `sync-manifest.json is unreadable: ${error.message}`, missing: [], changed: [], extra: [] }
  }
  if (manifest?.plugin !== 'codex-superworker' || !Array.isArray(manifest.files)) {
    return { ok: false, error: 'sync-manifest.json is not this plugin\'s manifest', missing: [], changed: [], extra: [] }
  }
  const missing = []
  const changed = []
  const expected = new Set()
  for (const entry of manifest.files) {
    expected.add(entry.path)
    const full = join(dir, ...entry.path.split('/'))
    if (!existsSync(full)) { missing.push(entry.path); continue }
    const bytes = readFileSync(full)
    if (bytes.length !== entry.bytes || sha256Bytes(bytes) !== entry.sha256) changed.push(entry.path)
  }
  const actual = []
  for (const dirName of MANAGED_DIRS) {
    const managed = join(dir, ...dirName.split('/'))
    if (existsSync(managed)) for (const entry of walkTree(managed)) actual.push(`${dirName}/${entry.rel}`)
  }
  const extra = actual.sort(byCodepoint).filter((rel) => !expected.has(rel))
  const ok = missing.length === 0 && changed.length === 0 && extra.length === 0
  return { ok, ...(ok ? {} : { error: 'managed output does not match sync-manifest.json' }), missing, changed, extra, manifestFiles: manifest.files.length }
}

/**
 * Verify a directory is a complete packed artifact of this plugin: required runtime files,
 * the managed sync output, and the launcher + installer trees. Returns the full-tree identity
 * (per-file sha256 map and one fold digest) on success — the digest is what install idempotency
 * and the upgrade switch compare.
 */
export function verifyArtifact(dir) {
  // Installation copies the entire input tree, including any checkout metadata.
  if (existsSync(join(dir, 'scripts', 'pack.mjs'))) {
    return { ok: false, reason: 'This is a source checkout. Run npm run pack, then use dist/codex-superworker as the release directory (--from).' }
  }
  return verifyBuild(dir)
}

// Release artifacts never carry a machine binding. Recovery alone can inspect an installed
// tree, by naming the exact binding hash recorded before the switch.
function verifyBuild(dir, bindingHash = null) {
  const artifact = resolve(dir)
  if (!existsSync(artifact) || !statSync(artifact).isDirectory()) {
    return { ok: false, reason: `the artifact is not a directory: ${artifact}` }
  }
  const missingRequired = [...REQUIRED_ARTIFACT_FILES, ...REQUIRED_ARTIFACT_DIRS].filter((rel) => !existsSync(join(artifact, ...rel.split('/'))))
  if (missingRequired.length > 0) {
    return { ok: false, reason: `the artifact is missing required runtime entries: ${missingRequired.join(', ')}` }
  }
  if (bindingHash === null && existsSync(join(artifact, BINDING_FILE))) {
    return { ok: false, reason: `a release artifact cannot contain the install-specific ${BINDING_FILE}; use the original release directory` }
  }
  const managed = verifyManagedOutput(artifact)
  if (!managed.ok) {
    return {
      ok: false,
      reason: `the artifact's managed output failed its sync-manifest check: ${managed.error ?? ''} `
        + `${managed.missing.length} missing, ${managed.changed.length} changed, ${managed.extra.length} extra`
        + (managed.missing.length > 0 ? `; missing e.g. ${managed.missing.slice(0, 3).join(', ')}` : '')
        + (managed.changed.length > 0 ? `; changed e.g. ${managed.changed.slice(0, 3).join(', ')}` : '')
        + (managed.extra.length > 0 ? `; extra e.g. ${managed.extra.slice(0, 3).join(', ')}` : ''),
      managed,
    }
  }
  let entries
  try {
    entries = walkTree(artifact)
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  if (bindingHash !== null) {
    const binding = entries.find((entry) => entry.rel === BINDING_FILE)
    if (!binding || binding.sha256 !== bindingHash) {
      return { ok: false, reason: `${BINDING_FILE} is missing or differs from this install's binding` }
    }
    entries = entries.filter((entry) => entry !== binding)
  }
  let version = null
  try {
    const plugin = JSON.parse(readFileSync(join(artifact, 'plugin.json'), 'utf8'))
    if (plugin?.name !== 'codex-superworker') return { ok: false, reason: `the artifact plugin.json is not codex-superworker: ${JSON.stringify(plugin?.name ?? null)}` }
    version = typeof plugin.version === 'string' ? plugin.version : null
  } catch (error) {
    return { ok: false, reason: `the artifact plugin.json is unreadable: ${error instanceof Error ? error.message : String(error)}` }
  }
  return { ok: true, artifact, version, digest: treeDigest(entries), files: treeToMap(entries), managedFiles: managed.manifestFiles }
}

// This file travels with Codex's cached copy of the plugin. Never persist launch-specific
// sockets, process ids, proxy settings or the calling shell's environment.
function bindApp(appDir, artifact, { stateRoot, codexHome, exe }) {
  if (![stateRoot, codexHome, exe].every(isAbsolute)) throw new Error('desktop binding needs absolute paths')
  const body = `${JSON.stringify({ stateRoot, codexHome, exe }, null, 2)}\n`
  writeFileSync(join(appDir, BINDING_FILE), body, { flag: 'wx', mode: 0o600 })
  return { ...artifact.files, [BINDING_FILE]: sha256Bytes(body) }
}

// ---------------------------------------------------------------------------
// The install manifest (ownership record) and the switch journal.
// ---------------------------------------------------------------------------

export function manifestPathOf(root) {
  return join(resolve(root), MANIFEST_NAME)
}

export function readInstallManifest(root) {
  const path = manifestPathOf(root)
  if (!existsSync(path)) return null
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`the install manifest is not valid JSON: ${path} (${error instanceof Error ? error.message : String(error)})`)
  }
  if (parsed?.plugin !== 'codex-superworker' || parsed?.schema !== INSTALL_SCHEMA || typeof parsed.files !== 'object' || !Array.isArray(parsed.entries)) {
    throw new Error(`the install manifest is not a codex-superworker install record: ${path}`)
  }
  return parsed
}

function writeAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, path)
}

function writeInstallManifest(root, manifest) {
  writeAtomic(manifestPathOf(root), `${JSON.stringify(manifest, null, 2)}\n`)
}

function journalPathOf(root) {
  return join(resolve(root), JOURNAL_NAME)
}

function readJournal(root) {
  const path = journalPathOf(root)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed?.plugin !== 'codex-superworker' || typeof parsed.staging !== 'string' || typeof parsed.backup !== 'string' || typeof parsed.manifest !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Installed-app drift: which app-tree files were changed, added or removed after the install
 * recorded them. Missing manifest files and stranger files both count — they are exactly what
 * uninstall must name instead of silently deleting.
 */
export function appDriftOf(root, manifest) {
  const appDir = join(resolve(root), APP_DIR)
  const drift = { changed: [], extra: [], missing: [] }
  if (!existsSync(appDir)) {
    drift.missing.push(APP_DIR)
    return drift
  }
  const entries = walkTree(appDir)
  const current = treeToMap(entries)
  for (const [rel, sha] of Object.entries(manifest.files)) {
    const full = join(appDir, ...rel.split('/'))
    if (!existsSync(full)) drift.missing.push(rel)
    else if (current[rel] !== sha) drift.changed.push(rel)
  }
  const recorded = new Set(Object.keys(manifest.files))
  for (const entry of entries) {
    if (!recorded.has(entry.rel)) drift.extra.push(entry.rel)
  }
  return drift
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
 * Whether this install's own launcher is still running: the protected launch pointer under the
 * installed state root names the launcher pid, and only a live pid counts. A stale pointer is
 * reported as leftover runtime data (removed with the root by uninstall), never as a running
 * process — nothing is force-killed here.
 */
export function findRunningLauncher(manifest) {
  const stateRoot = manifest?.stateRoot
  if (typeof stateRoot !== 'string' || stateRoot === '') return { running: false }
  const pointer = readLaunchPointer({ stateRoot })
  if (!pointer.ok) return { running: false }
  const pid = pointer.pointer?.pid
  if (processAlive(pid)) return { running: true, pid, stateRoot, reason: `the shared desktop launcher of this install is still running (pid ${pid}); quit the desktop first — running processes are never killed by the installer` }
  return { running: false, stalePointer: true, pid, stateRoot }
}

function assertNotRunning(root) {
  const manifest = readInstallManifest(root)
  const running = findRunningLauncher(manifest)
  if (running.running) {
    throw Object.assign(new Error(running.reason), { code: 'launcher-running', pid: running.pid })
  }
  return { manifest, stalePointer: running.stalePointer === true }
}

/**
 * The codex home this install registers into and pins into the launcher config: explicit
 * option, then CODEX_HOME, then .codex under the user profile. It must already exist — the launcher refuses a
 * missing codexHome, so creating user config directories is not this installer's job; a
 * missing home is a named block reason instead.
 */
export function resolveInstallCodexHome({ codexHome, env = process.env } = {}) {
  const profile = env.USERPROFILE || env.HOME
  const home = codexHome ?? env.CODEX_HOME ?? (profile ? join(profile, '.codex') : undefined)
  if (typeof home !== 'string' || home.trim() === '') {
    return { ok: false, reason: 'could not resolve the Codex home directory (no --codex-home, no CODEX_HOME, no USERPROFILE/HOME); pass --codex-home explicitly' }
  }
  const resolved = resolve(home)
  if (!existsSync(resolved)) {
    return { ok: false, reason: `the Codex home directory does not exist yet: ${resolved} — run Codex once first (or pass --codex-home); the installer does not create user config directories` }
  }
  if (!statSync(resolved).isDirectory()) return { ok: false, reason: `the Codex home is not a directory: ${resolved}` }
  return { ok: true, codexHome: resolved }
}

// ---------------------------------------------------------------------------
// Codex plugin registration (the real CLI seam; fast tests inject `runCodex`).
// ---------------------------------------------------------------------------

export function defaultRunCodex({ exe, args, env, timeoutMs = 180000 }) {
  const result = spawnSync(exe, args, { env, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
  return {
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    ...(result.error ? { error: String(result.error.message ?? result.error) } : {}),
  }
}

function parseCliJson(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

function registrationEnv(env, codexHome) {
  return { ...env, CODEX_HOME: codexHome }
}

function excerpt(text) {
  return String(text ?? '').trim().replace(/\s+/g, ' ').slice(-300)
}

/**
 * Register the packed app tree as a Codex local marketplace and install the plugin from it,
 * then verify with `plugin list` that it is installed and enabled. Every step reports its
 * failure reason — a registration that cannot be verified is reported, never assumed.
 */
export function registerPlugin({ exe, appDir, codexHome, env = process.env, runCodex = defaultRunCodex, log = () => {} }) {
  const childEnv = registrationEnv(env, codexHome)
  const market = runCodex({ exe, args: ['plugin', 'marketplace', 'add', appDir, '--json'], env: childEnv })
  if (market.status !== 0) {
    return { ok: false, step: 'marketplace-add', reason: `codex plugin marketplace add failed (exit ${market.status}): ${excerpt(market.stderr || market.stdout || market.error)}` }
  }
  const marketParsed = parseCliJson(market.stdout)
  if (marketParsed?.marketplaceName !== MARKETPLACE) {
    return { ok: false, step: 'marketplace-add', reason: `the marketplace registered under an unexpected name: ${JSON.stringify(marketParsed?.marketplaceName ?? null)} (expected ${MARKETPLACE})` }
  }
  // Retain the CLI's ownership evidence even if plugin add or verification fails.
  // A retry will see an existing marketplace regardless of who originally added it.
  const marketplaceOwned = marketParsed.alreadyAdded === false
  const install = runCodex({ exe, args: ['plugin', 'add', PLUGIN_ID, '--json'], env: childEnv })
  if (install.status !== 0) {
    return { ok: false, marketplaceOwned, step: 'plugin-add', reason: `codex plugin add failed (exit ${install.status}): ${excerpt(install.stderr || install.stdout || install.error)}` }
  }
  const installParsed = parseCliJson(install.stdout)
  if (installParsed?.pluginId !== PLUGIN_ID) {
    return { ok: false, marketplaceOwned, step: 'plugin-add', reason: `codex plugin add returned an unexpected plugin id: ${JSON.stringify(installParsed?.pluginId ?? null)} (expected ${PLUGIN_ID})` }
  }
  const listed = listRegistered({ exe, codexHome, env, runCodex })
  if (!listed.ok || !listed.installed || !listed.enabled) {
    return { ok: false, marketplaceOwned, step: 'plugin-list', reason: listed.reason ?? `the plugin is not installed+enabled in codex plugin list: ${JSON.stringify(listed)}` }
  }
  log(`[install] plugin registered: ${PLUGIN_ID} v${listed.version ?? installParsed?.version ?? '?'} (marketplace alreadyAdded=${marketParsed.alreadyAdded === true})`)
  return {
    ok: true,
    state: 'registered',
    marketplaceOwned,
    marketplaceName: marketParsed.marketplaceName,
    alreadyAdded: marketParsed.alreadyAdded === true,
    pluginId: installParsed.pluginId,
    version: listed.version ?? installParsed?.version ?? null,
    installedPath: typeof installParsed.installedPath === 'string' ? installParsed.installedPath : null,
  }
}

/**
 * Remove this install's plugin registration (and Codex's local plugin cache) via
 * `codex plugin remove`, then — when this install is the one that registered the marketplace
 * (`removeMarketplace`, recorded at install time as marketplaceOwned) — remove the marketplace
 * registration too, so no dangling marketplace points at the deleted install dir. Absent
 * registrations are already-clean, not failures; every unremovable leftover is reported with
 * the manual command instead of pretending the registration is gone.
 *
 * Every unconfirmed-removal report names the FULL manual sequence: when this install owns the
 * marketplace registration, naming only the plugin step would leave the marketplace dangling
 * at a soon-deleted install dir and break every future `codex plugin list`.
 */
export function unregisterPlugin({ exe, codexHome, env = process.env, runCodex = defaultRunCodex, log = () => {}, removeMarketplace = false }) {
  const childEnv = registrationEnv(env, codexHome)
  const listed = listRegistered({ exe, codexHome, env, runCodex })
  const manualCommand = () => (removeMarketplace === true
    ? `codex plugin remove ${PLUGIN_ID} && codex plugin marketplace remove ${MARKETPLACE}`
    : `codex plugin remove ${PLUGIN_ID}`)
  if (!listed.ok) return { ok: false, state: 'unverified', reason: listed.reason, manualCommand: manualCommand() }
  if (!listed.installed) {
    log('[uninstall] plugin registration already absent')
    if (!removeMarketplace) return { ok: true, state: 'absent' }
  } else {
    const remove = runCodex({ exe, args: ['plugin', 'remove', PLUGIN_ID, '--json'], env: childEnv })
    if (remove.status !== 0) {
      return { ok: false, state: 'left', reason: `codex plugin remove failed (exit ${remove.status}): ${excerpt(remove.stderr || remove.stdout || remove.error)}`, manualCommand: manualCommand() }
    }
    const after = listRegistered({ exe, codexHome, env, runCodex })
    if (after.ok && after.installed) {
      return { ok: false, state: 'left', reason: 'the plugin is still listed after codex plugin remove', manualCommand: manualCommand() }
    }
    log('[uninstall] plugin registration removed from the isolated CODEX_HOME')
  }
  if (!removeMarketplace) return { ok: true, state: 'removed' }
  // The plugin is gone; the marketplace this install registered must go too, or every future
  // `codex plugin list` errors on a source that no longer exists.
  const removeMarket = runCodex({ exe, args: ['plugin', 'marketplace', 'remove', MARKETPLACE], env: childEnv })
  if (removeMarket.status !== 0) {
    return { ok: false, state: 'left', reason: `codex plugin marketplace remove failed (exit ${removeMarket.status}): ${excerpt(removeMarket.stderr || removeMarket.stdout || removeMarket.error)}`, manualCommand: `codex plugin marketplace remove ${MARKETPLACE}` }
  }
  const finalList = listRegistered({ exe, codexHome, env, runCodex })
  if (!finalList.ok) {
    return { ok: false, state: 'left', reason: `the registration list still fails after removing plugin and marketplace: ${finalList.reason}`, manualCommand: `codex plugin marketplace remove ${MARKETPLACE}` }
  }
  log('[uninstall] marketplace registration removed from the isolated CODEX_HOME')
  return { ok: true, state: 'removed', marketplaceRemoved: true }
}

function listRegistered({ exe, codexHome, env = process.env, runCodex = defaultRunCodex }) {
  // An unfiltered list waits for unrelated remote marketplaces, even for a local install.
  const list = runCodex({ exe, args: ['plugin', 'list', '--marketplace', MARKETPLACE, '--json'], env: registrationEnv(env, codexHome) })
  if (list.status !== 0) return { ok: false, reason: `codex plugin list failed (exit ${list.status}): ${excerpt(list.stderr || list.stdout || list.error)}` }
  const parsed = parseCliJson(list.stdout)
  if (!Array.isArray(parsed?.installed)) return { ok: false, reason: 'codex plugin list returned no installed array' }
  const listed = parsed.installed.find((entry) => entry?.pluginId === PLUGIN_ID)
  return { ok: true, installed: listed?.installed === true, enabled: listed?.enabled === true, version: listed?.version ?? null }
}

// ---------------------------------------------------------------------------
// Recovery of an interrupted upgrade switch.
// ---------------------------------------------------------------------------

function newToken() {
  return randomBytes(4).toString('hex')
}

function maybeCrash(step) {
  if (process.env.SW_INSTALL_CRASH_AFTER === step) {
    process.stderr.write(`[install] injected interruption after ${step}\n`)
    process.exit(70)
  }
}

async function loadEntryPlatform(platform = process.platform) {
  const module = await import(`./platforms/${platform}.mjs`)
  return module.default ?? module
}

async function loadEntryValidator(platform = process.platform) {
  const module = await import(`../launcher/platforms/${platform}.mjs`)
  return module.default ?? module
}

async function refreshRegistration({ manifest, root, env, runCodex, log }) {
  const registration = manifest.registration ?? {}
  if (registration.state === 'skipped') return registration
  let exe = registration.codexExe ?? null
  try {
    exe = resolveCodexExe({ codexExe: exe, env })
  } catch (error) {
    return { ...registration, state: 'pending', reason: `could not resolve the codex executable for registration: ${error.message}` }
  }
  const result = registerPlugin({ exe, appDir: join(root, APP_DIR), codexHome: manifest.codexHome, env, runCodex, log })
  const marketplaceOwned = registration.marketplaceOwned ?? result.marketplaceOwned
  if (!result.ok) {
    return { ...registration, codexExe: exe, marketplaceOwned, state: 'pending', reason: result.reason }
  }
  return { codexExe: exe, state: result.state, marketplaceOwned, marketplaceName: result.marketplaceName, alreadyAdded: result.alreadyAdded, pluginId: result.pluginId, version: result.version, installedPath: result.installedPath }
}

// Older installs had neither the service executable nor shortcut expectations in launcher.json.
// Apply only the reviewed pin fields after switching. Replaying a journal is idempotent.
function pinLegacyConfig(root, pins) {
  if (!pins) return
  const path = join(root, CONFIG_DIR, LAUNCHER_CONFIG_NAME)
  const config = JSON.parse(readFileSync(path, 'utf8'))
  config.service = { ...config.service, exe: pins.exe }
  if (pins.expected) config.entry.expected = pins.expected
  writeAtomic(path, `${JSON.stringify(config, null, 2)}\n`)
}

async function finishUpgrade({ root, manifest, pins, env, shell, runCodex, log }) {
  pinLegacyConfig(root, pins)
  manifest.registration = await refreshRegistration({ manifest, root, env, runCodex, log })
  let iconChange
  try {
    const config = JSON.parse(readFileSync(join(root, CONFIG_DIR, LAUNCHER_CONFIG_NAME), 'utf8'))
    if (config.platform === 'win32') {
      const entryPlatform = await loadEntryPlatform('win32')
      for (const record of manifest.entries) {
        iconChange = entryPlatform.refreshEntryIcon(record, { entry: config.entry, env, shell, log }) ?? iconChange
      }
    }
  } catch {
    log('[install] could not refresh the shortcut icon')
  }
  writeInstallManifest(root, manifest)
  return iconChange
}

/**
 * Finish or undo an interrupted upgrade switch, judged from the filesystem (the journal only
 * marks that a switch was in flight). The three reachable interrupted states are completed or
 * restored; anything unexplainable refuses by name instead of guessing.
 */
export async function recoverInstall({ root, env = process.env, shell, runCodex = defaultRunCodex, log = () => {} } = {}) {
  const rootPath = resolve(root)
  if (!existsSync(rootPath)) return { ok: true, action: 'clean' }
  const journal = readJournal(rootPath)
  if (journal === null) {
    // Without a journal no switch was in flight. Transient staging leftovers are cleaned only
    // in a root this install owns (its manifest is present — our name pattern, inside our
    // root, never the active app). A root without our manifest is not ours to touch: the
    // stranger check in install refuses it instead, and backups are always only named.
    let owned
    try {
      owned = readInstallManifest(rootPath)
      if (owned === null) return { ok: true, action: 'clean' }
    } catch (error) {
      return { ok: false, action: 'refused', reason: error.message }
    }
    const orphans = []
    const keptUnowned = []
    for (const entry of readdirSync(rootPath, { withFileTypes: true })) {
      if (entry.name.startsWith('staging-')) {
        // The name alone proves nothing: only a staging directory whose content verifies as a
        // complete packed build of this plugin (what an interrupted pre-journal switch leaves
        // inside a root this manifest already proves is ours) is removed. Anything else named
        // staging-* is user content — left untouched and named, exactly like backups, so the
        // stranger gate in install/upgrade/uninstall reports it instead of a silent deletion.
        const stagedDir = join(rootPath, entry.name)
        const staged = verifyBuild(stagedDir, existsSync(join(stagedDir, BINDING_FILE)) ? owned.files[BINDING_FILE] : null)
        if (staged.ok) { orphans.push(entry.name); rmSync(join(rootPath, entry.name), { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }) }
        else keptUnowned.push(entry.name)
      }
      else if (entry.name.startsWith('app-backup-')) keptUnowned.push(entry.name)
    }
    return {
      ok: true,
      action: 'clean',
      ...(orphans.length > 0 ? { removedStaging: orphans } : {}),
      ...(keptUnowned.length > 0 ? { keptUnowned, warning: `switch-named entries exist without a switch journal and their content does not prove this install owns them: ${keptUnowned.join(', ')}; left untouched — review by hand (or remove them yourself once checked)` } : {}),
    }
  }
  const app = join(rootPath, APP_DIR)
  const staging = join(rootPath, journal.staging)
  const backup = join(rootPath, journal.backup)
  const appExists = existsSync(app)
  const stagingExists = existsSync(staging)
  const backupExists = existsSync(backup)
  const bindingHash = journal.manifest.files?.[BINDING_FILE] ?? null
  log(`[recover] journal found: app=${appExists} staging=${stagingExists} backup=${backupExists}`)
  if (stagingExists) {
    const candidate = verifyBuild(staging, bindingHash)
    if (!candidate.ok || candidate.digest !== journal.manifest.artifactDigest) {
      return { ok: false, action: 'refused', reason: `staged app no longer matches its journal: ${candidate.reason ?? 'artifact digest mismatch'}; kept for review` }
    }
  }
  const finalize = async () => {
    const manifest = { ...journal.manifest, updatedAt: new Date().toISOString() }
    await finishUpgrade({ root: rootPath, manifest, pins: journal.pins, env, shell, runCodex, log })
    maybeCrash('manifest')
    // Existence is judged now, not at entry: the (staging present, no backup yet) branch creates
    // the backup by renaming the old app away during this very recovery.
    if (existsSync(backup)) rmSync(backup, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    maybeCrash('cleanup')
    rmSync(journalPathOf(rootPath), { force: true })
    return manifest
  }
  const restore = async () => {
    if (appExists) rmSync(app, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    renameSync(backup, app)
    writeInstallManifest(rootPath, { ...journal.previous, updatedAt: new Date().toISOString() })
    rmSync(journalPathOf(rootPath), { force: true })
  }
  if (!appExists && stagingExists) {
    // Interrupted between the two renames: the staged build is verified, complete the switch.
    renameSync(staging, app)
    maybeCrash('switch-new')
    await finalize()
    return { ok: true, action: 'completed-switch' }
  }
  if (appExists && stagingExists && !backupExists) {
    // Interrupted after staging but before the first rename: perform the switch now.
    renameSync(app, backup)
    maybeCrash('switch-old')
    renameSync(staging, app)
    maybeCrash('switch-new')
    await finalize()
    return { ok: true, action: 'completed-switch' }
  }
  if (appExists && !stagingExists && backupExists) {
    // Interrupted after the switch, before cleanup: verify the active build really is the
    // journaled one, then clean up — otherwise restore the previous build.
    const active = verifyBuild(app, bindingHash)
    if (active.ok && active.digest === journal.manifest.artifactDigest) {
      await finalize()
      return { ok: true, action: 'completed-cleanup' }
    }
    log(`[recover] active app digest does not match the journal (${active.ok ? `${active.digest.slice(0, 12)}… vs ${journal.manifest.artifactDigest.slice(0, 12)}…` : active.reason}); restoring the previous build`)
    await restore()
    return { ok: true, action: 'restored-previous' }
  }
  if (!appExists && !stagingExists && backupExists) {
    // The new build vanished mid-switch: restore the previous build.
    await restore()
    return { ok: true, action: 'restored-previous' }
  }
  return {
    ok: false,
    action: 'refused',
    reason: `the switch journal at ${journalPathOf(rootPath)} names staging ${JSON.stringify(journal.staging)} and backup ${JSON.stringify(journal.backup)}, but the filesystem state (app=${appExists}, staging=${stagingExists}, backup=${backupExists}) matches no recoverable switch state; resolve manually (or remove the journal once you have checked the directories by hand)`,
  }
}

// ---------------------------------------------------------------------------
// Install / upgrade / uninstall / preview.
// ---------------------------------------------------------------------------

function rootStateOf(rootPath, { ignore = [] } = {}) {
  if (!existsSync(rootPath)) return { state: 'absent' }
  if (!statSync(rootPath).isDirectory()) return { state: 'invalid', reason: `the product root exists and is not a directory: ${rootPath}` }
  const entries = readdirSync(rootPath, { withFileTypes: true })
  if (entries.length === 0) return { state: 'empty' }
  const ignored = new Set(ignore)
  const strangers = entries.map((entry) => entry.name).filter((name) => !OWNED_TOP.has(name) && !ignored.has(name))
  if (strangers.length > 0) return { state: 'foreign', strangers, reason: `the product root holds entries this install does not own: ${strangers.join(', ')}` }
  return { state: 'owned', entries: entries.map((entry) => entry.name) }
}

/**
 * The standard-entry option maps to the platform's own standard entry shape: a shortcut (.lnk)
 * on Windows, an .app bundle on macOS, a .desktop file on Linux. The custom chain
 * (--entry-chain JSON array with --entry-exe) is accepted identically on every platform. The
 * desktop executable is always required — it is what the launcher validates the pipe peer
 * against, so an entry without it refuses (never guessed).
 */
const STANDARD_ENTRY_FIELD = { win32: 'shortcutPath', darwin: 'appPath', linux: 'desktopFilePath' }

function normalizeEntryConfig({ platform = process.platform, entryShortcut, entryChain, entryExe, entryWorkdir, desktopLoopbackProxy }) {
  const entry = {}
  const standardField = STANDARD_ENTRY_FIELD[platform]
  if (standardField === undefined) {
    return { ok: false, reason: `unsupported platform for entry configuration: ${platform}` }
  }
  if (desktopLoopbackProxy && platform !== 'win32') return { ok: false, reason: '--desktop-loopback-proxy requires a Windows desktop peer' }
  if (entryShortcut != null && entryChain != null) {
    return { ok: false, reason: 'choose only one original entry: --entry-shortcut or --entry-chain' }
  }
  if (entryShortcut !== undefined && entryShortcut !== null) entry[standardField] = resolve(entryShortcut)
  if (entryExe !== undefined && entryExe !== null && entryExe !== '') entry.executablePath = resolve(entryExe)
  if (entryChain !== undefined && entryChain !== null) {
    let chain = entryChain
    if (typeof chain === 'string') {
      try {
        chain = JSON.parse(chain)
      } catch (error) {
        return { ok: false, reason: `--entry-chain is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    if (!Array.isArray(chain) || chain.length === 0 || chain.some((part) => typeof part !== 'string' || part === '')) {
      return { ok: false, reason: 'the entry chain must be a non-empty JSON array of non-empty argument strings' }
    }
    if (chain.some((arg) => /--proxy-server\b|(?:https?|all|no)_proxy\s*=|:\/\/[^/\s]+@/i.test(arg))) {
      return { ok: false, reason: 'do not put proxy settings or credentials in --entry-chain; use the original script or shortcut instead' }
    }
    entry.chainCommand = chain
  }
  if (entryWorkdir !== undefined && entryWorkdir !== null && entryWorkdir !== '') entry.workingDirectory = resolve(entryWorkdir)
  return { ok: true, entry }
}

function entryCollision(plan) {
  return existsSync(plan.path) ? `the planned launcher entry already exists and is not owned by this installation: ${plan.path}; review before installing` : null
}

// The launcher rechecks these fields before every start. Store a digest of arguments, never
// the raw shortcut command line, which can contain machine-specific proxy settings.
async function validateEntry(platform, entry, rootPath, requested, legacyEntry) {
  const validator = await loadEntryValidator(platform)
  const path = join(rootPath, CONFIG_DIR, LAUNCHER_CONFIG_NAME)
  const installed = existsSync(path) && existsSync(manifestPathOf(rootPath)) ? JSON.parse(readFileSync(path, 'utf8')) : null
  if (requested && installed) {
    if ((installed.service?.desktopLoopbackProxy === true) !== requested.desktopLoopbackProxy ||
        (requested.codexHome && !isSamePath(requested.codexHome, installed.codexHome)) ||
        (requested.exe && installed.service?.exe && !isSamePath(requested.exe, installed.service.exe))) {
      return { ok: false, reason: 'this installation uses a different Codex home, CLI or --desktop-loopback-proxy setting; reinstall cannot change these settings in place' }
    }
  }
  if (platform !== 'win32' || !entry.shortcutPath) return validator.locateEntry({ entry })
  const prior = installed?.entry
  if (prior?.expected && prior.shortcutPath && isSamePath(prior.shortcutPath, entry.shortcutPath)) {
    entry.expected = prior.expected
  } else if (existsSync(entry.shortcutPath) && statSync(entry.shortcutPath).isFile()) {
    const link = validator.readShortcut(entry.shortcutPath)
    entry.expected = {
      targetPath: link.targetPath, workingDirectory: link.workingDirectory,
      argumentsSha256: sha256Bytes(link.arguments), fileHashes: {},
    }
  }
  const located = validator.locateEntry({ entry })
  if (!located.ok) return located
  if (legacyEntry && (JSON.stringify(legacyEntry.chainCommand) !== JSON.stringify(located.chainCommand) ||
      legacyEntry.workingDirectory !== located.workingDirectory)) {
    return { ok: false, reason: 'the original shortcut changed since installation; review before upgrading' }
  }
  if (entry.expected !== prior?.expected) {
    for (const part of located.chainCommand) {
      if (!/\.(vbs|ps1|cmd|bat|js|cjs|mjs|wsf)$/i.test(part)) continue
      const script = resolve(located.workingDirectory || dirname(entry.shortcutPath), part)
      if (existsSync(script) && statSync(script).isFile()) entry.expected.fileHashes[script] = sha256Bytes(readFileSync(script))
    }
  }
  const { chainCommand, ...summary } = located
  return { ...summary, targetPath: entry.expected.targetPath }
}

/**
 * Everything install would do, and every reason it would refuse — without writing anything.
 * The preview is the "可预览变更" surface: files, entries, registration, permission notes,
 * the current referencing entries (classified) and the concrete block reasons.
 */
export async function previewInstall({
  from,
  root,
  entryShortcut,
  entryChain,
  entryExe,
  entryWorkdir,
  desktopLoopbackProxy = false,
  codexHome,
  codexExe,
  env = process.env,
  platform = process.platform,
  shell,
  log = () => {},
} = {}) {
  const rootPath = resolve(root ?? (await loadEntryPlatform(platform)).defaultProductRoot(env))
  // Read-only recovery look-ahead: an interrupted switch (journal present) must be reported as
  // recoverable, never misreported as foreign content — the preview writes nothing, so it points
  // to `recover` instead of running it, and the journaled staging/backup names are excluded from
  // the stranger judgment (any OTHER stranger is still named).
  const journal = readJournal(rootPath)
  const preview = {
    root: rootPath,
    platform,
    artifact: null,
    rootState: rootStateOf(rootPath, { ignore: journal !== null ? [journal.staging, journal.backup] : [] }),
    recoveryPending: journal !== null,
    entryValidation: { provided: entryShortcut !== undefined || entryChain !== undefined || entryExe !== undefined },
    codex: {},
    entryPlan: null,
    registrationPlan: { marketplace: MARKETPLACE, pluginId: PLUGIN_ID },
    currentReferences: [],
    permissions: [],
    wouldRefuse: [],
  }
  if (from !== undefined && from !== null) {
    const artifact = verifyArtifact(from)
    // The preview keeps the identity (version + digest), not the whole per-file map.
    preview.artifact = artifact.ok
      ? { ok: true, artifact: artifact.artifact, version: artifact.version, digest: artifact.digest, managedFiles: artifact.managedFiles }
      : artifact
    if (!preview.artifact.ok) preview.wouldRefuse.push(preview.artifact.reason)
  } else {
    preview.wouldRefuse.push('no artifact given (--from <packed artifact directory>)')
  }
  const home = resolveInstallCodexHome({ codexHome, env })
  // The original entry is validated through the launcher's own locateEntry — its refusals
  // surface verbatim, never bypassed.
  const normalized = normalizeEntryConfig({ platform, entryShortcut, entryChain, entryExe, entryWorkdir, desktopLoopbackProxy })
  if (!normalized.ok) {
    preview.entryValidation.reason = normalized.reason
    preview.wouldRefuse.push(normalized.reason)
  } else if (Object.keys(normalized.entry).length > 0) {
    try {
      const located = await validateEntry(platform, normalized.entry, rootPath, { desktopLoopbackProxy, codexHome: home.codexHome, exe: codexExe })
      preview.entryValidation = { ...preview.entryValidation, ...located }
      if (!located.ok) preview.wouldRefuse.push(located.reason)
    } catch (error) {
      const reason = `could not load the ${platform} entry validator: ${error.message}`
      preview.entryValidation.reason = reason
      preview.wouldRefuse.push(reason)
    }
  } else {
    preview.wouldRefuse.push('no original entry given: pass --entry-shortcut <path> (standard entry) or --entry-chain <json array> with --entry-exe <desktop exe> (custom chain)')
  }
  preview.codex.codexHome = home.ok ? home.codexHome : home.reason
  if (!home.ok) preview.wouldRefuse.push(home.reason)
  let exe = null
  try {
    exe = resolveCodexExe({ codexExe, env })
    preview.codex.exe = exe
    preview.codex.version = probeExeVersion(exe, { env })
    if (!preview.codex.version) preview.wouldRefuse.push('could not verify the configured Codex CLI version; check --codex-exe')
  } catch (error) {
    preview.codex.exe = null
    preview.codex.reason = error.message
    preview.wouldRefuse.push(error.message)
  }
  const entryPlatform = await loadEntryPlatform(platform)
  preview.entryPlan = entryPlatform.planEntryPath(env, rootPath)
  preview.registrationPlan.appDir = join(rootPath, APP_DIR)
  preview.permissions.push(
    `the product root ${rootPath} is created under the user profile (user-scoped; no admin rights)`,
    `the launcher locks the private state dir ${join(rootPath, STATE_DIR)} to the current user at first launch (platform ACL)`,
    `one desktop entry is created: ${preview.entryPlan.path} (${preview.entryPlan.kind})`,
    home.ok ? `the Codex plugin is registered into ${home.codexHome} (marketplace ${MARKETPLACE} + plugin ${PLUGIN_ID})` : 'the Codex plugin registration is blocked (see wouldRefuse)',
    'At dispatch, SuperWorker reads the current account’s saved Codex desktop preferences from .codex-global-state.sqlite (read-only). New chats can inherit Full Access, subject to project and host policies.',
  )
  if (desktopLoopbackProxy) {
    preview.permissions.push('the service will use only the verified Windows desktop main process’s single HTTP loopback --proxy-server value; missing or ambiguous values block startup. No proxy value is saved.')
  }
  try {
    preview.currentReferences = entryPlatform.scanEntries({ env, root: rootPath, shell })
  } catch (error) {
    preview.currentReferences = []
    preview.wouldRefuse.push(`could not scan existing entries: ${error.message}`)
  }
  if (preview.rootState.state === 'invalid' || preview.rootState.state === 'foreign') preview.wouldRefuse.push(preview.rootState.reason)
  if (journal !== null) {
    preview.wouldRefuse.push(`an interrupted upgrade switch is recorded in ${join(rootPath, JOURNAL_NAME)} (staging ${JSON.stringify(journal.staging)}, backup ${JSON.stringify(journal.backup)}); run "recover" first — those directories belong to this install's own switch and are not foreign content`)
  }
  const existing = (() => {
    try {
      return readInstallManifest(rootPath)
    } catch (error) {
      preview.wouldRefuse.push(error.message)
      return null
    }
  })()
  if (existing !== null) {
    preview.installed = { version: existing.version, artifactDigest: `${existing.artifactDigest.slice(0, 12)}…`, installedAt: existing.installedAt }
    if (preview.artifact?.ok && preview.artifact.digest !== existing.artifactDigest) {
      preview.wouldRefuse.push(`this install already holds ${existing.version}; a different build must go through "upgrade", not "install"`)
    }
  } else {
    const collision = entryCollision(preview.entryPlan)
    if (collision) preview.wouldRefuse.push(collision)
  }
  return preview
}

async function ensureEntryShaped({ rootPath, manifest, entryPlatform, env, shell, log }) {
  const created = []
  const kept = []
  const configPath = join(rootPath, CONFIG_DIR, LAUNCHER_CONFIG_NAME)
  for (const record of manifest.entries) {
    const current = entryPlatform.readEntryRecord(record, { env, shell })
    if (current.exists && current.matches) continue
    if (current.exists && !current.matches) {
      kept.push({ path: record.path, reason: 'the entry exists but its target no longer matches what this install created; kept untouched (user-modified entries are protected)' })
      continue
    }
    const entry = entryPlatform.id === 'win32' && existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')).entry : undefined
    const recreated = await entryPlatform.createEntry({ env, root: rootPath, appDir: join(rootPath, APP_DIR), configPath, stateDir: join(rootPath, STATE_DIR), nodeExe: record.nodeExe, entry, shell, log })
    Object.assign(record, recreated)
    created.push(record.path)
  }
  return { created, kept }
}

/**
 * Fresh install or idempotent reinstall. Fresh: verify the artifact, validate the original
 * entry through the launcher's own check, write the launcher config, create the entry, register
 * the plugin and record ownership. Reinstall (same digest): verify the app tree, repair missing
 * install-owned entries, re-verify the registration — nothing is duplicated.
 */
export async function installProduct({
  from,
  root,
  entryShortcut,
  entryChain,
  entryExe,
  entryWorkdir,
  desktopLoopbackProxy = false,
  codexHome,
  codexExe,
  env = process.env,
  platform = process.platform,
  shell,
  runCodex = defaultRunCodex,
  log = () => {},
} = {}) {
  const rootPath = resolve(root ?? (await loadEntryPlatform(platform)).defaultProductRoot(env))
  const artifact = verifyArtifact(from)
  if (!artifact.ok) throw Object.assign(new Error(artifact.reason), { code: 'artifact-invalid' })
  maybeCrash('verify-artifact')
  // Recovery runs before the root is judged, so transient switch leftovers never look foreign.
  const recovered = await recoverInstall({ root: rootPath, env, shell, runCodex, log })
  if (!recovered.ok) throw Object.assign(new Error(recovered.reason), { code: 'recover-refused' })
  const state = rootStateOf(rootPath)
  if (state.state === 'invalid' || state.state === 'foreign') throw Object.assign(new Error(state.reason), { code: 'root-foreign' })
  const home = resolveInstallCodexHome({ codexHome, env })
  if (!home.ok) throw Object.assign(new Error(home.reason), { code: 'codex-home' })
  let resolvedCodexExe
  try {
    resolvedCodexExe = resolveCodexExe({ codexExe, env })
    const version = runCodex({ exe: resolvedCodexExe, args: ['--version'], env: registrationEnv(env, home.codexHome), timeoutMs: 8000 })
    if (version.status !== 0 || !version.stdout?.trim()) {
      throw new Error('could not verify the configured Codex CLI version; check --codex-exe')
    }
  } catch (error) {
    throw Object.assign(new Error(error.message), { code: 'codex-exe' })
  }
  const normalized = normalizeEntryConfig({ platform, entryShortcut, entryChain, entryExe, entryWorkdir, desktopLoopbackProxy })
  if (!normalized.ok) throw Object.assign(new Error(normalized.reason), { code: 'entry-config' })
  const located = await validateEntry(platform, normalized.entry, rootPath, { desktopLoopbackProxy, codexHome: home.codexHome, exe: codexExe })
  if (!located.ok) throw Object.assign(new Error(located.reason), { code: 'entry-refused' })
  const entryPlatform = await loadEntryPlatform(platform)

  const existing = readInstallManifest(rootPath)
  if (existing !== null) {
    if (existing.artifactDigest === artifact.digest) {
      // Idempotent reinstall: verify, repair entries, re-verify registration. Never duplicate.
      const drift = appDriftOf(rootPath, existing)
      const drifted = [...drift.changed, ...drift.extra, ...drift.missing]
      if (drifted.length > 0) {
        throw Object.assign(
          new Error(`the installed app tree drifted from the install record (${drifted.length} file(s)); reinstall refused, user-modified content is protected — run "uninstall --purge-drift" first if you really want it replaced: ${drifted.slice(0, 5).join(', ')}${drifted.length > 5 ? ` (+${drifted.length - 5} more)` : ''}`),
          { code: 'app-drift', drift },
        )
      }
      const entryResult = await ensureEntryShaped({ rootPath, manifest: existing, entryPlatform, env, shell, log })
      existing.registration = await refreshRegistration({ manifest: existing, root: rootPath, env, runCodex, log })
      existing.updatedAt = new Date().toISOString()
      writeInstallManifest(rootPath, existing)
      log(`[install] already installed (${existing.version}); verified, ${entryResult.created.length} entry(ies) recreated, registration ${existing.registration.state}`)
      return { ok: true, action: 'already-installed', version: existing.version, ...entryResult, registration: existing.registration }
    }
    throw Object.assign(
      new Error(`this root already holds install ${existing.version} (digest ${existing.artifactDigest.slice(0, 12)}…); installing a different build (digest ${artifact.digest.slice(0, 12)}…) must go through "upgrade", not "install"`),
      { code: 'already-installed' },
    )
  }

  // Fresh install: everything below is created, nothing pre-existing is touched.
  const collision = entryCollision(entryPlatform.planEntryPath(env, rootPath))
  if (collision) throw Object.assign(new Error(collision), { code: 'entry-conflict' })
  const launcherConfig = {
    platform,
    codexHome: home.codexHome,
    entry: normalized.entry,
    service: { exe: resolvedCodexExe, ...(desktopLoopbackProxy ? { desktopLoopbackProxy: true } : {}) },
  }
  for (const dir of [APP_DIR, CONFIG_DIR, BIN_DIR]) mkdirSync(join(rootPath, dir), { recursive: true })
  // The app tree is the artifact itself, copied whole: after install nothing references the
  // artifact location (or any development checkout) — the product root is self-contained.
  cpSync(artifact.artifact, join(rootPath, APP_DIR), { recursive: true })
  const files = bindApp(join(rootPath, APP_DIR), artifact, {
    stateRoot: join(rootPath, STATE_DIR), codexHome: home.codexHome, exe: resolvedCodexExe,
  })
  maybeCrash('app-copy')
  const configPath = join(rootPath, CONFIG_DIR, LAUNCHER_CONFIG_NAME)
  writeAtomic(configPath, `${JSON.stringify(launcherConfig, null, 2)}\n`)
  const entryRecord = await entryPlatform.createEntry({ env, root: rootPath, appDir: join(rootPath, APP_DIR), configPath, stateDir: join(rootPath, STATE_DIR), nodeExe: process.execPath, entry: launcherConfig.entry, shell, log })
  maybeCrash('entry')
  const registration = registerPlugin({ exe: resolvedCodexExe, appDir: join(rootPath, APP_DIR), codexHome: home.codexHome, env, runCodex, log })
  maybeCrash('register')
  const manifest = {
    schema: INSTALL_SCHEMA,
    plugin: 'codex-superworker',
    installedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    version: artifact.version,
    artifactDigest: artifact.digest,
    artifactSource: artifact.artifact,
    files,
    managedFiles: artifact.managedFiles,
    codexHome: home.codexHome,
    stateRoot: join(rootPath, STATE_DIR),
    launcherConfigPath: configPath,
    entry: located,
    entries: [entryRecord],
    registration: registration.ok
      ? { codexExe: resolvedCodexExe, state: registration.state, marketplaceOwned: registration.marketplaceOwned, marketplaceName: registration.marketplaceName, alreadyAdded: registration.alreadyAdded, pluginId: registration.pluginId, version: registration.version, installedPath: registration.installedPath }
      : { codexExe: resolvedCodexExe, marketplaceOwned: registration.marketplaceOwned, state: 'pending', reason: registration.reason },
  }
  writeInstallManifest(rootPath, manifest)
  if (!registration.ok) {
    throw Object.assign(
      new Error(`the product was installed but the Codex plugin registration could not be verified and is marked pending: ${registration.reason} — re-run "install" with the same --from to repair (the app tree is complete; only the registration is pending)`),
      { code: 'registration-pending' },
    )
  }
  log(`[install] installed ${artifact.version} into ${rootPath}`)
  return {
    ok: true,
    action: 'installed',
    version: artifact.version,
    root: rootPath,
    entry: entryRecord,
    registration: manifest.registration,
    launcherConfigPath: configPath,
  }
}

/**
 * Upgrade = verify the new artifact fully, stage and digest-verify the staged copy, journal the
 * switch, then rename old→backup and staging→app, refresh the registration and clean up. Any
 * interruption between those steps is recovered by `recoverInstall` (complete or restore). A
 * running launcher refuses the upgrade before anything is staged.
 */
export async function upgradeProduct({
  from,
  root,
  purgeDrift = false,
  codexExe,
  codexHome,
  env = process.env,
  platform = process.platform,
  shell,
  runCodex = defaultRunCodex,
  log = () => {},
} = {}) {
  const rootPath = resolve(root ?? (await loadEntryPlatform(platform)).defaultProductRoot(env))
  const artifact = verifyArtifact(from)
  if (!artifact.ok) throw Object.assign(new Error(artifact.reason), { code: 'artifact-invalid' })
  const recovered = await recoverInstall({ root: rootPath, env, shell, runCodex, log })
  if (!recovered.ok) throw Object.assign(new Error(recovered.reason), { code: 'recover-refused' })
  const manifest = readInstallManifest(rootPath)
  if (manifest === null) throw Object.assign(new Error(`nothing is installed under ${rootPath}; install first`), { code: 'not-installed' })
  if (artifact.digest === manifest.artifactDigest) {
    log(`[upgrade] already at this build (${manifest.version}); nothing to switch`)
    return { ok: true, action: 'already-current', version: manifest.version }
  }
  const running = findRunningLauncher(manifest)
  if (running.running) throw Object.assign(new Error(running.reason), { code: 'launcher-running', pid: running.pid })
  // Upgrading replaces program files wholesale, but user-modified content inside the old app
  // tree is named first — the same consent gate as install and uninstall: detected, named,
  // and switched away only with the explicit --purge-drift consent.
  const drift = appDriftOf(rootPath, manifest)
  const drifted = [...new Set([...drift.changed, ...drift.extra, ...drift.missing])]
  if (drifted.length > 0 && purgeDrift !== true) {
    throw Object.assign(
      new Error(`the installed app tree drifted from the install record (${drifted.length} file(s)); upgrade refuses to silently discard user-modified content — review the files, then re-run with --purge-drift if the new build should replace them: ${drifted.slice(0, 5).join(', ')}${drifted.length > 5 ? ` (+${drifted.length - 5} more)` : ''}`),
      { code: 'app-drift', drift },
    )
  }
  // Keep the launcher's service identity on upgrade. Legacy installs did not pin their CLI,
  // and could register into the profile itself; the latter needs explicit human repair.
  const configPath = join(rootPath, CONFIG_DIR, LAUNCHER_CONFIG_NAME)
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const legacy = !manifest.files[BINDING_FILE]
  const profile = env.USERPROFILE || env.HOME
  if ((legacy && profile && isSamePath(manifest.codexHome, profile)) ||
      !isSamePath(config.codexHome, manifest.codexHome) ||
      (codexHome && !isSamePath(codexHome, manifest.codexHome)) ||
      !isSamePath(manifest.stateRoot, join(rootPath, STATE_DIR))) {
    throw Object.assign(new Error('the installed Codex home or state directory needs review; upgrade cannot retarget this installation'), { code: 'binding-mismatch' })
  }
  const recordedExe = manifest.registration.codexExe
  const exe = resolveCodexExe({ codexExe: (recordedExe === 'codex' ? null : recordedExe) ?? codexExe, env })
  if ((config.service?.exe && !isSamePath(exe, config.service.exe)) || (codexExe && !isSamePath(exe, codexExe))) {
    throw Object.assign(new Error('the installed launcher uses a different CLI; upgrade cannot retarget this installation'), { code: 'binding-mismatch' })
  }
  const pins = legacy ? { exe } : null
  let entry = manifest.entry
  if (config.platform === 'win32' && config.entry.shortcutPath) {
    entry = await validateEntry(config.platform, config.entry, rootPath, null, legacy ? manifest.entry : null)
    if (!entry.ok) throw Object.assign(new Error(entry.reason), { code: 'entry-refused' })
    if (legacy) pins.expected = config.entry.expected
  }
  // The staged copy must be digest-identical to the verified artifact before anything is swapped.
  const stagingName = `staging-${newToken()}`
  const backupName = `app-backup-${newToken()}`
  const staging = join(rootPath, stagingName)
  const backup = join(rootPath, backupName)
  const app = join(rootPath, APP_DIR)
  cpSync(artifact.artifact, staging, { recursive: true })
  maybeCrash('stage')
  const staged = verifyArtifact(staging)
  if (!staged.ok || staged.digest !== artifact.digest) {
    rmSync(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    throw Object.assign(new Error(`the staged copy of the new build failed verification and was removed; the installed ${manifest.version} is untouched: ${staged.ok ? 'digest mismatch' : staged.reason}`), { code: 'stage-verify-failed' })
  }
  maybeCrash('verify-staged')
  const files = bindApp(staging, artifact, { stateRoot: manifest.stateRoot, codexHome: manifest.codexHome, exe })
  const newManifest = {
    ...manifest,
    entry,
    version: artifact.version,
    artifactDigest: artifact.digest,
    artifactSource: artifact.artifact,
    files,
    registration: { ...manifest.registration, codexExe: exe },
    managedFiles: artifact.managedFiles,
    updatedAt: new Date().toISOString(),
  }
  writeAtomic(journalPathOf(rootPath), `${JSON.stringify({
    plugin: 'codex-superworker',
    staging: stagingName,
    backup: backupName,
    pins,
    manifest: newManifest,
    // The full previous manifest: a restore must write back a complete, valid record.
    previous: manifest,
  }, null, 2)}\n`)
  maybeCrash('journal')
  renameSync(app, backup)
  maybeCrash('switch-old')
  renameSync(staging, app)
  maybeCrash('switch-new')
  const iconChange = await finishUpgrade({ root: rootPath, manifest: newManifest, pins, env, shell, runCodex, log })
  maybeCrash('manifest')
  rmSync(backup, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  maybeCrash('cleanup')
  rmSync(journalPathOf(rootPath), { force: true })
  log(`[upgrade] switched ${manifest.version} -> ${artifact.version}`)
  return { ok: true, action: 'upgraded', from: manifest.version, to: artifact.version, registration: newManifest.registration, iconChange, purgedDrift: purgeDrift === true && drifted.length > 0 ? drifted : [] }
}

/**
 * Uninstall: refuse while the launcher runs, name (and with --purge-drift only then remove)
 * user-modified content, remove install-owned entries only when they still match the record,
 * remove the plugin registration, then remove the product root. Remaining shortcuts elsewhere
 * (taskbar pins, user-created copies) are reported classified and left untouched.
 */
export async function uninstallProduct({
  root,
  purgeDrift = false,
  codexExe,
  env = process.env,
  platform = process.platform,
  shell,
  runCodex = defaultRunCodex,
  log = () => {},
} = {}) {
  const rootPath = resolve(root ?? (await loadEntryPlatform(platform)).defaultProductRoot(env))
  const recovered = await recoverInstall({ root: rootPath, env, shell, runCodex, log })
  if (!recovered.ok) throw Object.assign(new Error(recovered.reason), { code: 'recover-refused' })
  const { manifest, stalePointer } = assertNotRunning(rootPath)
  if (manifest === null) throw Object.assign(new Error(`nothing is installed under ${rootPath}`), { code: 'not-installed' })

  const drift = appDriftOf(rootPath, manifest)
  const drifted = [...new Set([...drift.changed, ...drift.extra, ...drift.missing])]
  if (drifted.length > 0 && purgeDrift !== true) {
    throw Object.assign(
      new Error(`the installed content was modified after install (${drifted.length} file(s)); uninstall refuses to delete user-modified content — review the files, then re-run with --purge-drift: ${drifted.slice(0, 5).join(', ')}${drifted.length > 5 ? ` (+${drifted.length - 5} more)` : ''}`),
      { code: 'app-drift', drift },
    )
  }
  const strangers = rootStateOf(rootPath).strangers ?? []
  if (strangers.length > 0 && purgeDrift !== true) {
    throw Object.assign(
      new Error(`the product root holds entries this install does not own (${strangers.join(', ')}); uninstall refuses to delete them — review, then re-run with --purge-drift if they really must go with the install`),
      { code: 'root-foreign' },
    )
  }

  const entryPlatform = await loadEntryPlatform(platform)
  const removedEntries = []
  const keptEntries = []
  for (const record of manifest.entries) {
    const current = entryPlatform.readEntryRecord(record, { env, shell })
    if (!current.exists) { removedEntries.push({ path: record.path, state: 'already-absent' }); continue }
    if (!current.matches) {
      keptEntries.push({ path: record.path, reason: 'the entry was modified after install; kept untouched' })
      continue
    }
    entryPlatform.removeEntryRecord(record, { env, shell })
    removedEntries.push({ path: record.path, state: 'removed' })
  }
  const remaining = entryPlatform.scanEntries({ env, root: rootPath, shell })
  if (remaining.length > 0) log(`[uninstall] ${remaining.length} other shortcut(s) still reference this install; left untouched: ${remaining.map((entry) => `${entry.kind}:${entry.path}`).join(', ')}`)

  const registration = manifest.registration ?? {}
  let registrationResult
  if (registration.state === 'skipped') {
    registrationResult = { ok: true, state: 'skipped' }
  } else {
    let exe = codexExe ?? registration.codexExe ?? null
    try {
      exe = resolveCodexExe({ codexExe: exe, env })
      // The marketplace registration goes only when THIS install added it (recorded at install
      // time); a marketplace that pre-dated the install stays untouched with its own source.
      registrationResult = unregisterPlugin({ exe, codexHome: manifest.codexHome, env, runCodex, log, removeMarketplace: registration.marketplaceOwned === true })
    } catch (error) {
      registrationResult = {
        ok: false,
        state: 'left',
        reason: `could not resolve the codex executable to unregister: ${error.message}`,
        manualCommand: registration.marketplaceOwned === true
          ? `codex plugin remove ${PLUGIN_ID} && codex plugin marketplace remove ${MARKETPLACE}`
          : `codex plugin remove ${PLUGIN_ID}`,
      }
    }
  }

  // The root is removed only once the registration removal is CONFIRMED: deleting the app tree
  // while the plugin/marketplace still points into it would resurrect exactly the dangling
  // registration this installer exists to avoid — so a partial failure keeps the root (a later
  // uninstall re-run is idempotent) and the overall result reports the failure honestly.
  if (registrationResult.ok !== true) {
    log(`[uninstall] registration removal is not confirmed (${registrationResult.state}); the product root is kept so no registration dangles at a deleted directory`)
    throw Object.assign(
      new Error(`uninstall is incomplete: the plugin registration could not be removed (${registrationResult.state}: ${registrationResult.reason}); the product root ${rootPath} was KEPT so no registration dangles at a deleted directory — run \`${registrationResult.manualCommand}\`, then re-run "uninstall"`),
      { code: 'registration-left', registration: registrationResult },
    )
  }
  rmSync(rootPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  log(`[uninstall] removed ${rootPath}${stalePointer ? ' (a stale launch pointer was cleaned with the state dir)' : ''}`)
  return {
    ok: true,
    action: 'uninstalled',
    version: manifest.version,
    removedEntries,
    keptEntries,
    remainingReferences: remaining,
    registration: registrationResult,
    purgedDrift: purgeDrift === true && drifted.length > 0 ? drifted : [],
  }
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { command: null, from: undefined, root: undefined, purgeDrift: false, json: false, help: false }
  const entry = {}
  const codex = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const take = (name) => {
      if (i + 1 >= argv.length) throw new Error(`${name} needs a value`)
      return argv[++i]
    }
    if (arg === '--json') out.json = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--purge-drift') out.purgeDrift = true
    else if (arg === '--from') out.from = take('--from')
    else if (arg.startsWith('--from=')) out.from = arg.slice('--from='.length)
    else if (arg === '--root') out.root = take('--root')
    else if (arg.startsWith('--root=')) out.root = arg.slice('--root='.length)
    else if (arg === '--entry-shortcut') entry.entryShortcut = take('--entry-shortcut')
    else if (arg === '--entry-chain') entry.entryChain = take('--entry-chain')
    else if (arg === '--entry-exe') entry.entryExe = take('--entry-exe')
    else if (arg === '--entry-workdir') entry.entryWorkdir = take('--entry-workdir')
    else if (arg === '--desktop-loopback-proxy') entry.desktopLoopbackProxy = true
    else if (arg === '--after-exit') out.afterExit = true
    else if (arg === '--reopen-shared') out.reopenShared = true
    else if (arg === '--reopen-only') out.reopenOnly = true
    else if (arg === '--preflight-only') out.preflightOnly = true
    else if (arg === '--plan') out.plan = take('--plan')
    else if (arg.startsWith('--plan=')) out.plan = arg.slice('--plan='.length)
    else if (arg === '--desktop-pid') out.desktopPid = take('--desktop-pid')
    else if (arg.startsWith('--desktop-pid=')) out.desktopPid = arg.slice('--desktop-pid='.length)
    else if (arg === '--desktop-start') out.desktopStart = take('--desktop-start')
    else if (arg.startsWith('--desktop-start=')) out.desktopStart = arg.slice('--desktop-start='.length)
    else if (arg === '--desktop-exe') out.desktopExe = take('--desktop-exe')
    else if (arg.startsWith('--desktop-exe=')) out.desktopExe = arg.slice('--desktop-exe='.length)
    else if (arg === '--state-dir') out.stateDir = take('--state-dir')
    else if (arg.startsWith('--state-dir=')) out.stateDir = arg.slice('--state-dir='.length)
    else if (arg === '--status-file') out.statusFile = take('--status-file')
    else if (arg.startsWith('--status-file=')) out.statusFile = arg.slice('--status-file='.length)
    else if (arg === '--trace-file') out.traceFile = take('--trace-file')
    else if (arg.startsWith('--trace-file=')) out.traceFile = arg.slice('--trace-file='.length)
    else if (arg === '--lock-file') out.lockFile = take('--lock-file')
    else if (arg.startsWith('--lock-file=')) out.lockFile = arg.slice('--lock-file='.length)
    else if (arg === '--diag-out') out.diagOut = take('--diag-out')
    else if (arg.startsWith('--diag-out=')) out.diagOut = arg.slice('--diag-out='.length)
    else if (arg === '--wait-timeout-ms') out.waitTimeoutMs = Number(take('--wait-timeout-ms'))
    else if (arg.startsWith('--wait-timeout-ms=')) out.waitTimeoutMs = Number(arg.slice('--wait-timeout-ms='.length))
    else if (arg === '--cleanup-timeout-ms') out.cleanupTimeoutMs = Number(take('--cleanup-timeout-ms'))
    else if (arg.startsWith('--cleanup-timeout-ms=')) out.cleanupTimeoutMs = Number(arg.slice('--cleanup-timeout-ms='.length))
    else if (arg === '--connect-timeout-ms') out.connectTimeoutMs = Number(take('--connect-timeout-ms'))
    else if (arg.startsWith('--connect-timeout-ms=')) out.connectTimeoutMs = Number(arg.slice('--connect-timeout-ms='.length))
    else if (arg === '--codex-exe') codex.codexExe = take('--codex-exe')
    else if (arg === '--codex-home') codex.codexHome = take('--codex-home')
    else if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}`)
    else positional.push(arg)
  }
  if (positional.length !== 1 && !out.help) throw new Error('exactly one command is required: preview | install | upgrade | uninstall | recover')
  out.command = positional[0] ?? null
  if (out.command !== null && !['preview', 'install', 'upgrade', 'uninstall', 'recover'].includes(out.command)) throw new Error(`unknown command: ${out.command} (expected preview | install | upgrade | uninstall | recover)`)
  if (out.command === 'upgrade' && !out.afterExit && (out.reopenShared || out.reopenOnly)) {
    throw new Error('--reopen-shared and --reopen-only require --after-exit')
  }
  if (out.command !== 'preview' && out.command !== 'upgrade' && (out.afterExit || out.reopenShared || out.reopenOnly)) {
    throw new Error('--after-exit, --reopen-shared and --reopen-only are only valid with "preview" or "upgrade"')
  }
  if (out.command === 'upgrade' && out.afterExit && out.purgeDrift) {
    throw new Error('--purge-drift cannot be combined with --after-exit; review drift explicitly and run direct upgrade after approval')
  }
  return { ...out, ...entry, ...codex }
}

const USAGE = `usage: node install/install.mjs <preview|install|upgrade|uninstall|recover> [options]

commands:
  preview    report what install would do and every reason it would refuse; writes nothing
  install    install the artifact (fresh or idempotent reinstall of the same build)
  upgrade    verify-then-switch to a different build; interrupted switches recover automatically;
             user-modified app-tree content must be named and consented (--purge-drift)
  uninstall  remove this install only (kept entries and user content are named, not deleted)
  recover    finish or undo an interrupted upgrade switch

common options:
  --root <dir>               product root (default: the platform default under the user profile)
  --json                     machine-readable summary
install / preview:
  --from <artifact>          packed artifact directory (default: the artifact this installer runs from)
  --entry-shortcut <path>    original desktop entry (.lnk, .app or .desktop)
  --entry-chain <json>       original entry as a custom chain (JSON array of command parts)
  --entry-exe <path>         the desktop executable (always required; validates the pipe peer)
  --entry-workdir <dir>      working directory for the launch chain
  --desktop-loopback-proxy   Windows only: require a single HTTP loopback proxy on the verified desktop main process
  --codex-exe <path>         codex executable (default: resolved from PATH / the Codex install)
  --codex-home <dir>         existing Codex home (default: CODEX_HOME or .codex under the user profile)
uninstall:
  --purge-drift              explicit consent to remove user-modified content inside the root
                             (uninstall: delete it; upgrade: let the new build replace it)
after-exit (Windows only, explicit opt-in with preview/upgrade):
  --after-exit               wait for the verified desktop process to exit, then run one-shot upgrade
  --reopen-shared            open the self-created shared entry once after upgrade and verify connection
  --reopen-only              skip upgrade (requires already-upgraded build), reopen once and verify connection
  --preflight-only           verify preconditions and desktop identity without writing or spawning
  --plan <file>              reviewed preview JSON file to guard against post-preview changes
  --desktop-pid <pid>        running desktop main process PID
  --desktop-start <ticks>    desktop StartTime.ToFileTimeUtc() decimal string
  --desktop-exe <path>       desktop executable path (defaults to --entry-exe)
  --state-dir <dir>          transient dir outside --root for plan/status/trace/lock/diag files
  --status-file <path>       override status JSON output path
  --trace-file <path>        override event trace JSONL output path
  --lock-file <path>         override single-use exclusive lock file path
  --diag-out <path>          override read-only diagnostic JSON output path
  --wait-timeout-ms <ms>     max wait for desktop exit (default: 1200000)
  --cleanup-timeout-ms <ms>  max wait for exit cleanup (default: 30000)
  --connect-timeout-ms <ms>  max wait for shared launch record (default: 120000)

The installed launcher runs the original entry through the shared launcher; the original entry
is only read and validated, never modified. SW_INSTALL_CRASH_AFTER=<step> injects an interruption
for tests (verify-artifact, entry, register, stage, verify-staged, journal, switch-old,
switch-new, manifest, cleanup).`

async function runCli(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`[install] ${error.message}`)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  // --json keeps stdout machine-parseable: progress lines are stderr noise, JSON alone on stdout.
  const log = options.json ? (line) => console.error(line) : (line) => console.log(line)
  const selfArtifact = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const from = options.from ?? selfArtifact
  try {
    let result
    switch (options.command) {
      case 'preview':
        result = await previewInstall({ ...options, from, log })
        if (options.afterExit || options.reopenShared || options.reopenOnly) {
          const ae = await import('./after-exit.mjs')
          const supported = ae.isAfterExitSupported(process.platform)
          const mode = options.reopenOnly ? 'reopen-only' : (options.reopenShared ? 'upgrade-and-reopen' : 'upgrade')
          const afterExit = { supported, mode, desktopPid: options.desktopPid ?? null, desktopStart: options.desktopStart ?? null, boundary: supported ? 'Windows one-shot detached waiter via Win32_Process.Create (hidden, no daemon/startup item/elevation)' : 'unsupported on this platform; quit the desktop manually and run direct upgrade' }
          if (!supported) result.wouldRefuse.push('one-shot after-exit upgrade and shared-entry reopen are only implemented for Windows; quit the desktop manually and run direct "upgrade" on this platform')
          result.afterExit = afterExit
        }
        break
      case 'install':
        result = await installProduct({ ...options, from, log })
        break
      case 'upgrade':
        if (options.afterExit) {
          const ae = await import('./after-exit.mjs')
          const reviewedPreview = options.plan ? JSON.parse(readFileSync(resolve(options.plan), 'utf8').replace(/^\uFEFF/, '')) : null
          const plan = await ae.buildAfterExitPlan({ ...options, from, reviewedPreview })
          result = options.preflightOnly
            ? await ae.runAfterExitWorker(plan, { dryRun: true })
            : await ae.startAfterExitWatcher(plan)
        } else {
          result = await upgradeProduct({ ...options, from, log })
        }
        break
      case 'uninstall':
        result = await uninstallProduct({ ...options, log })
        break
      case 'recover':
        result = await recoverInstall({ root: options.root, log })
        break
      default:
        throw new Error(`unhandled command: ${options.command}`)
    }
    if (options.json) console.log(JSON.stringify(result, null, 2))
    else if (options.command === 'preview') {
      console.log(`[preview] root: ${result.root}`)
      for (const line of result.permissions) console.log(`[preview] would affect: ${line}`)
      if (result.artifact !== null) console.log(`[preview] artifact: ${result.artifact.ok ? `v${result.artifact.version} (digest ${result.artifact.digest.slice(0, 12)}…)` : result.artifact.reason}`)
      for (const reference of result.currentReferences) console.log(`[preview] existing entry referencing this install: ${reference.kind} ${reference.path}`)
      for (const reason of result.wouldRefuse) console.log(`[preview] would refuse: ${reason}`)
      if (result.wouldRefuse.length === 0) console.log('[preview] no blocking reasons; install would proceed')
    }
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[install] ERROR: ${message}`)
    if (options.json) console.log(JSON.stringify({ ok: false, error: message, ...(error.code !== undefined ? { code: error.code } : {}) }, null, 2))
    return 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code }).catch((error) => {
    console.error(`[install] ERROR: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
