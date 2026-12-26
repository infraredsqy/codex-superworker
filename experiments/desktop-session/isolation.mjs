import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256, verifyManifest } from '../../scripts/lib/sync-core.mjs'

export const PLUGIN_ID = 'codex-superworker@superworker-local'
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const WORKTREES = dirname(REPO_ROOT)
const LEDGER = dirname(WORKTREES)
const MAIN_ROOT = basename(WORKTREES) === 'worktrees' && basename(LEDGER) === '.superworker'
  ? dirname(LEDGER)
  : REPO_ROOT
const PREFIX = 'codex-desktop-session-'
const PLAN_FILE = 'PLAN.json'
const GENERATOR = 'experiments/desktop-session/desktop-session.mjs --prepare'
const RUNTIME_FILES = [
  'plugin.json', 'mcp.json', '.agents/plugins/marketplace.json', 'sync-manifest.json', 'README.md',
  'mcp/superworker-mcp.mjs', 'vendor/superworker-core/package.json',
  'vendor/superworker-core/dist/index.mjs', 'skills/sw-route/SKILL.md', 'skills/sw-conduct/SKILL.md',
]
const PACKED_ENTRIES = new Set([
  '.agents', 'AGENTS.md', 'INSTALL.md', 'diagnostics', 'docs', 'mcp', 'skills', 'vendor',
  ...RUNTIME_FILES.filter((file) => !file.includes('/')),
])

function lstatIfPresent(path) {
  try {
    return lstatSync(path, { bigint: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

function plainDirectory(path, allowMissing = false) {
  const full = resolve(path)
  const parent = dirname(full)
  const canonicalParent = parent === full ? parent : plainDirectory(parent, allowMissing)
  const info = lstatIfPresent(full)
  if (info === null && allowMissing) return join(canonicalParent, basename(full))
  if (!info?.isDirectory() || info.isSymbolicLink()) {
    throw new Error('expected a real directory, without symlinks or junctions: ' + full)
  }
  return realpathSync.native(full)
}

function potentialRealPath(path) {
  const parent = dirname(path)
  try {
    return realpathSync.native(path)
  } catch (error) {
    if (error.code !== 'ENOENT' || parent === path) throw error
    return join(potentialRealPath(parent), basename(path))
  }
}

function within(path, parent) {
  const rel = relative(parent, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function overlaps(first, second) {
  return within(first, second) || within(second, first)
}

export function guardIsolationPath(path, { allowMissing = false, releaseSource = null } = {}) {
  const target = plainDirectory(path, allowMissing)
  if (releaseSource && within(target, releaseSource)) throw new Error('isolation path is inside the packed release: ' + target)
  const settings = [
    REPO_ROOT, MAIN_ROOT, resolve(MAIN_ROOT, '..', 'dsh-superworker'),
    resolve(MAIN_ROOT, '..', 'antigravity-superworker'), process.env.SW_UPSTREAM_DIR, process.env.CODEX_HOME,
    ...[homedir(), process.env.HOME, process.env.USERPROFILE].filter(Boolean).map((home) => join(home, '.codex')),
    process.env.APPDATA && join(process.env.APPDATA, 'Codex'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex'),
  ]
  for (const root of new Set(settings.filter(Boolean).map((value) => resolve(value)))) {
    if (overlaps(target, root) || overlaps(target, potentialRealPath(root))) {
      throw new Error('isolation path overlaps a protected repository or configuration root: ' + root)
    }
  }
  for (let dir = target; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) throw new Error('isolation path is inside a Git checkout: ' + dir)
    if (dirname(dir) === dir) break
  }
  return target
}

function readRegularFile(path) {
  const info = lstatIfPresent(path)
  if (!info?.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw new Error('expected a regular file with no other links: ' + path)
  return readFileSync(path)
}

export function snapshotTree(root) {
  return hashTree(plainDirectory(root))
}

function hashTree(root, dir = root, entries = new Map()) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name)
    const rel = relative(root, full).split(sep).join('/')
    const info = lstatIfPresent(full)
    if (info?.isDirectory() && !info.isSymbolicLink()) {
      entries.set(rel, { type: 'directory' })
      hashTree(root, full, entries)
    } else if (info?.isFile() && !info.isSymbolicLink() && info.nlink === 1n) {
      entries.set(rel, { type: 'file', sha256: sha256(readRegularFile(full)) })
    } else {
      throw new Error('tree contains a link or non-regular entry: ' + rel)
    }
  }
  return entries
}

export function inspectRelease(path) {
  const source = plainDirectory(path)
  for (const name of readdirSync(source)) {
    if (!PACKED_ENTRIES.has(name)) throw new Error('expected a packed release directory; unexpected entry: ' + name)
  }
  const entries = hashTree(source)
  for (const file of RUNTIME_FILES) {
    if (entries.get(file)?.type !== 'file') throw new Error('packed release is missing a runtime file: ' + file)
  }
  const manifest = JSON.parse(readRegularFile(join(source, 'sync-manifest.json')))
  if (manifest?.schemaVersion !== 1 || manifest.plugin !== 'codex-superworker' || !Array.isArray(manifest.files)) {
    throw new Error('invalid packed release sync-manifest.json')
  }
  const managed = new Set()
  for (const entry of manifest.files) {
    const path = entry?.path
    if (typeof path !== 'string' || !/^(vendor\/superworker-core|skills)\//.test(path)
      || entries.get(path)?.type !== 'file' || managed.has(path)) {
      throw new Error('invalid or missing managed release file in sync-manifest.json: ' + path)
    }
    managed.add(path)
  }
  const integrity = verifyManifest(source)
  if (!integrity.ok) {
    const problems = [...integrity.missing, ...integrity.changed, ...integrity.extra]
    throw new Error('packed release failed sync-manifest integrity: ' + problems.join(', '))
  }
  return {
    source,
    sha256: sha256(JSON.stringify([...entries])),
    manifestSha256: entries.get('sync-manifest.json').sha256,
    files: [...entries.values()].filter(({ type }) => type === 'file').length,
    manifestFiles: managed.size,
  }
}

function pathsFor(iso) {
  return {
    iso, packed: join(iso, 'artifact', 'codex-superworker'),
    workspace: join(iso, 'workspace'), codexHome: join(iso, 'codex-home'), userHome: join(iso, 'home'),
  }
}

function ownershipFile(iso) {
  return join(dirname(iso), '.' + basename(iso) + '.ownership.json')
}

function identityOf(path) {
  const info = lstatIfPresent(path)
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error('cannot identify isolation directory: ' + path)
  return [info.dev, info.ino, info.birthtimeNs].map(String).join(':')
}

function assertIdentity(iso, identity) {
  if (guardIsolationPath(iso) !== iso || identityOf(iso) !== identity) {
    throw new Error('isolation directory identity changed: ' + iso)
  }
}

function readOwnedPlan(dir) {
  const iso = guardIsolationPath(dir)
  if (!/^codex-desktop-session-[a-z0-9]{6}$/i.test(basename(iso))) {
    throw new Error('expected the dedicated directory created by --prepare: ' + iso)
  }
  const planFile = join(iso, PLAN_FILE)
  const markerFile = ownershipFile(iso)
  try {
    const identity = identityOf(iso)
    // The independent record binds the PLAN bytes to the particular directory created by mkdtemp.
    const marker = JSON.parse(readRegularFile(markerFile))
    const bytes = readRegularFile(planFile)
    const plan = JSON.parse(bytes)
    if (marker.generator !== GENERATOR || marker.identity !== identity || marker.planSha256 !== sha256(bytes)
      || plan.generator !== GENERATOR || plan.pluginId !== PLUGIN_ID
      || Object.entries(pathsFor(iso)).some(([name, value]) => plan[name] !== value)) {
      throw new Error('directory identity or PLAN.json does not match the ownership record')
    }
    return { plan, identity, markerFile }
  } catch (error) {
    throw new Error('refusing isolation directory with invalid ownership: ' + iso + ' (' + error.message + ')')
  }
}

function assertReleaseCopy(path, release, message) {
  const copy = inspectRelease(path)
  if (copy.sha256 !== release.sha256 || copy.manifestSha256 !== release.manifestSha256) {
    throw new Error(message)
  }
}

export function verifyPlan(dir) {
  const { plan, identity } = readOwnedPlan(dir)
  for (const path of [plan.workspace, plan.codexHome, plan.userHome]) plainDirectory(path)
  assertReleaseCopy(plan.packed, plan.release, 'isolated copy does not match the release recorded in PLAN.json: ' + plan.packed)
  assertIdentity(plan.iso, identity)
  return plan
}

function pwshQuote(value) {
  return "'" + value.replaceAll("'", "''") + "'"
}

export async function prepareIsolation(base, release, createSampleWorkspace) {
  base = guardIsolationPath(base, { allowMissing: true, releaseSource: release.source })
  mkdirSync(base, { recursive: true })
  base = guardIsolationPath(base, { releaseSource: release.source })
  const iso = mkdtempSync(join(base, PREFIX))
  const identity = identityOf(iso)
  try {
    assertIdentity(iso, identity)
    const paths = pathsFor(iso)
    const { packed, workspace, codexHome, userHome } = paths
    if (overlaps(iso, release.source)) throw new Error('isolation directory overlaps the packed release: ' + iso)
    mkdirSync(dirname(packed))
    cpSync(release.source, packed, { recursive: true, force: false, errorOnExist: true })
    assertReleaseCopy(packed, release, 'packed release changed between inspection and copying: ' + release.source)
    mkdirSync(codexHome)
    mkdirSync(userHome)
    const coreDir = join(packed, 'vendor', 'superworker-core')
    await createSampleWorkspace({
      root: workspace, coreDir, pluginsDir: join(coreDir, 'plugins'), homeDir: userHome, claimed: false,
    })
    assertIdentity(iso, identity)
    assertReleaseCopy(packed, release, 'isolated release changed during sample creation: ' + packed)
    const plan = {
      generator: GENERATOR,
      createdAt: new Date().toISOString(),
      ...paths,
      release,
      pluginId: PLUGIN_ID,
      cliSteps: ['node experiments/desktop-session/check-lab.mjs ' + pwshQuote(iso)],
      desktopSteps: 'LOCKED · 需用户在场，按 runbook.md 手动执行',
    }
    const planBytes = JSON.stringify(plan, null, 2) + '\n'
    writeFileSync(join(iso, PLAN_FILE), planBytes, { flag: 'wx', mode: 0o600 })
    const marker = { generator: GENERATOR, identity, planSha256: sha256(planBytes) }
    writeFileSync(ownershipFile(iso), JSON.stringify(marker) + '\n', { flag: 'wx', mode: 0o600 })
    return plan
  } catch (error) {
    try {
      assertIdentity(iso, identity)
      rmSync(iso, { recursive: true })
    } catch (cleanupError) {
      throw new Error(error.message + '; failed to roll back ' + iso + ': ' + cleanupError.message)
    }
    throw error
  }
}

export function teardownIsolation(dir) {
  const { plan, identity, markerFile } = readOwnedPlan(dir)
  assertIdentity(plan.iso, identity)
  // A locked child (e.g. open SQLite on Windows) must leave the proof intact
  // so the same verified cleanup can be retried after closing the process.
  for (const entry of readdirSync(plan.iso)) {
    if (entry !== PLAN_FILE) rmSync(join(plan.iso, entry), { recursive: true })
  }
  assertIdentity(plan.iso, identity)
  rmSync(plan.iso, { recursive: true })
  unlinkSync(markerFile)
  return plan.iso
}
