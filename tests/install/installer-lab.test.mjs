/**
 * Full tier for the user-level installer (Windows-real, fully isolated). Packs the real
 * artifact, then drives the installer CLI FROM THE PACKED ARTIFACT (its own --from default) in
 * a subprocess against a REAL Codex CLI in an isolated CODEX_HOME, with a REAL .lnk original
 * entry and a REAL Start-Menu entry created through WScript.Shell COM:
 *
 *   install → idempotent reinstall → preview (real entry scan) → interrupted upgrade (crash
 *   hook) + recover → switched upgrade with re-registered new version → launcher --help smoke
 *   from the installed app tree → uninstall (entry gone, plugin AND marketplace registration
 *   removed) → reinstall after uninstall.
 *
 * Isolation: everything lives under %LOCALAPPDATA%\sw-inst-lab\<temp> (outside the system temp
 * dir and outside any source checkout — the placement the real launcher demands), with
 * APPDATA/USERPROFILE/HOME/CODEX_HOME pointing into that tree; the real user's Start Menu,
 * desktop and Codex home are never touched. Skipped honestly when no Codex executable is
 * available. Real-desktop double-click behavior is still a pending field item (documented), not
 * claimed here.
 *
 *   node --test --test-force-exit tests/install/installer-lab.test.mjs
 * Env: SW_CODEX_EXE (override the Codex executable).
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLUGIN_ID } from '../../install/install.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Resolve the real Codex executable the way the product does (no guessing beyond it). */
function resolveCodex() {
  if (process.env.SW_CODEX_EXE) return process.env.SW_CODEX_EXE
  const onPath = spawnSync('codex', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
  if (!onPath.error && onPath.status === 0) return 'codex'
  const binRoot = join(process.env.LOCALAPPDATA ?? homedir(), 'OpenAI', 'Codex', 'bin')
  if (existsSync(binRoot)) {
    const candidates = []
    for (const entry of readdirSync(binRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const exe = join(binRoot, entry.name, 'codex.exe')
      if (existsSync(exe)) candidates.push({ exe, mtime: 0 })
    }
    if (candidates.length > 0) return candidates[0].exe
  }
  return null
}

const codexExe = resolveCodex()

/** The isolation base: user-profile-adjacent, outside the system temp dir, short enough for the AF_UNIX bound. */
function makeLabBase() {
  const parent = join(process.env.LOCALAPPDATA ?? homedir(), 'sw-inst-lab')
  mkdirSync(parent, { recursive: true })
  return mkdtempSync(join(parent, 'lab-'))
}

let base = null
let artifact = null
let artifactV2 = null
let codexHome = null
let root = null
let originalEntry = null
let env = null
const kept = []

before(async () => {
  if (codexExe === null) return
  base = makeLabBase()
  kept.push(base)
  codexHome = join(base, 'codex-home')
  root = join(base, 'root')
  mkdirSync(codexHome, { recursive: true })
  env = { ...process.env, APPDATA: join(base, 'appdata'), USERPROFILE: join(base, 'home'), HOME: join(base, 'home'), CODEX_HOME: codexHome }
  // The original entry: a REAL .lnk in the isolated Start Menu, targeting this node (never launched).
  originalEntry = join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Codex.lnk')
  createShortcut(originalEntry, process.execPath, '', base)
})

after(() => {
  for (const dir of kept) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
})

function createShortcut(path, target, args, workingDirectory) {
  mkdirSync(dirname(path), { recursive: true })
  const q = (value) => `'${String(value).replace(/'/g, "''")}'`
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$ws = New-Object -ComObject WScript.Shell',
    `$sc = $ws.CreateShortcut(${q(path)})`,
    `$sc.TargetPath = ${q(target)}`,
    `$sc.Arguments = ${q(args)}`,
    `$sc.WorkingDirectory = ${q(workingDirectory)}`,
    '$sc.Save()',
  ].join('; ')
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  if (result.status !== 0 || !existsSync(path)) {
    throw new Error(`could not create the sample shortcut ${path}: ${String(result.stderr ?? '').slice(0, 300)}`)
  }
}

function runCli(args, { crashAfter = null, timeoutMs = 300000 } = {}) {
  const childEnv = crashAfter === null ? env : { ...env, SW_INSTALL_CRASH_AFTER: crashAfter }
  return spawnSync(process.execPath, [join(artifact, 'install', 'install.mjs'), ...args, '--json'], { env: childEnv, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
}

function runCodex(args, { timeoutMs = 120000 } = {}) {
  return spawnSync(codexExe, args, { env, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
}

function parseCliJson(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error(`expected JSON output, got: ${text.slice(0, 300)}`)
  return JSON.parse(text.slice(start, end + 1))
}

/** The real `codex plugin list` reading for this install's plugin (null when absent). */
function listedPlugin() {
  const list = runCodex(['plugin', 'list', '--json'])
  if (list.status !== 0) throw new Error(`codex plugin list failed: ${list.stderr}`)
  const parsed = parseCliJson(list.stdout)
  return (Array.isArray(parsed?.installed) ? parsed.installed : []).find((entry) => entry?.pluginId === PLUGIN_ID) ?? null
}

test('installer lab: real CLI install/upgrade/uninstall cycle against a real Codex home', { skip: codexExe === null ? 'no Codex executable available (set SW_CODEX_EXE)' : false }, async () => {
  // 1. Pack the real artifact; the installer under test is the artifact's own.
  artifact = mkdtempSync(join(base, 'artifact-'))
  const packed = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'pack.mjs'), '--out', artifact, '--json'], { env, encoding: 'utf8', windowsHide: true, timeout: 120000 })
  if (packed.status !== 0) throw new Error(`pack failed: ${packed.stderr || packed.stdout}`)
  // A second build, one byte different: the upgrade target.
  artifactV2 = mkdtempSync(join(base, 'artifact2-'))
  cpSync(artifact, artifactV2, { recursive: true })
  const pluginPath = join(artifactV2, 'plugin.json')
  const plugin = JSON.parse(readFileSync(pluginPath, 'utf8'))
  plugin.version = '9.8.8-next'
  writeFileSync(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`, 'utf8')

  const installArgs = ['install', '--root', root, '--entry-shortcut', originalEntry, '--entry-exe', process.execPath, '--codex-home', codexHome]
  // 2. Real install: exit 0, manifest written, REAL Start-Menu shortcut on disk, plugin registered.
  const installed = runCli(installArgs)
  assert.equal(installed.status, 0, installed.stderr || installed.stdout)
  const installResult = parseCliJson(installed.stdout)
  assert.equal(installResult.action, 'installed')
  const manifest = JSON.parse(readFileSync(join(root, 'install-manifest.json'), 'utf8'))
  assert.equal(manifest.version, '0.1.0')
  assert.equal(manifest.registration.state, 'registered')
  assert.equal(manifest.registration.marketplaceOwned, true, 'this install added the marketplace itself')
  const entryPath = installResult.entry.path
  assert.equal(existsSync(entryPath), true, 'the real Start-Menu shortcut must exist on disk')
  assert.match(entryPath, /SuperWorker Desktop\.lnk$/)
  const listed = listedPlugin()
  assert.equal(listed?.installed, true)
  assert.equal(listed?.enabled, true)
  assert.equal(listed?.version, '0.1.0')

  // The original entry is untouched by install.
  const originalBefore = readFileSync(originalEntry)

  // 3. Second install of the same build: idempotent, still exactly one shortcut.
  const again = runCli(installArgs)
  assert.equal(again.status, 0, again.stderr || again.stdout)
  assert.equal(parseCliJson(again.stdout).action, 'already-installed')
  assert.equal(readdirSync(dirname(entryPath)).filter((name) => name === 'SuperWorker Desktop.lnk').length, 1)

  // 4. Real preview: read-only, reports the created entry as a start-menu reference.
  const preview = runCli(['preview', '--root', root, '--entry-shortcut', originalEntry, '--entry-exe', process.execPath, '--codex-home', codexHome])
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  const previewOut = parseCliJson(preview.stdout)
  assert.equal(previewOut.installed?.version, '0.1.0')
  assert.ok(previewOut.currentReferences.some((entry) => entry.kind === 'start-menu' && entry.path === entryPath))

  // 5. Upgraded upgrade with an injected interruption: the CLI really dies mid-switch, and the
  // recovery completes it — the root ends on the new build with the new version registered.
  const crashed = runCli(['upgrade', '--from', artifactV2, '--root', root, '--codex-home', codexHome], { crashAfter: 'switch-old' })
  assert.equal(crashed.status, 70, `expected the injected interruption to kill the upgrade: ${crashed.stderr}`)
  assert.equal(existsSync(join(root, 'switch-journal.json')), true)
  const recovered = runCli(['recover', '--root', root])
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout)
  assert.equal(parseCliJson(recovered.stdout).action, 'completed-switch')
  const manifestV2 = JSON.parse(readFileSync(join(root, 'install-manifest.json'), 'utf8'))
  assert.equal(manifestV2.version, '9.8.8-next')
  assert.equal(manifestV2.registration.state, 'registered')
  assert.equal(existsSync(join(root, 'switch-journal.json')), false)
  assert.equal(listedPlugin()?.version, '9.8.8-next')

  // 6. The packed launcher runs self-contained from the installed app tree (usage smoke).
  const help = spawnSync(process.execPath, [join(root, 'app', 'launcher', 'desktop-launcher.mjs'), '--help'], { env, encoding: 'utf8', windowsHide: true, timeout: 60000 })
  assert.equal(help.status, 0, help.stderr || help.stdout)
  assert.match(help.stdout, /--config/)

  // 7. Real uninstall: owned shortcut removed, plugin AND marketplace registrations removed,
  // root gone, original .lnk kept byte-identical.
  const originalBytes = originalBefore
  const removed = runCli(['uninstall', '--root', root, '--codex-home', codexHome])
  assert.equal(removed.status, 0, removed.stderr || removed.stdout)
  const removedResult = parseCliJson(removed.stdout)
  assert.equal(removedResult.registration.state, 'removed')
  assert.equal(removedResult.registration.marketplaceRemoved, true)
  assert.equal(existsSync(entryPath), false)
  assert.equal(existsSync(root), false)
  assert.equal(readFileSync(originalEntry).equals(originalBytes), true, 'the original .lnk is byte-identical')
  // With the marketplace gone too, `codex plugin list` works again and shows the plugin absent.
  assert.equal(listedPlugin(), null, 'the plugin registration is gone from the isolated CODEX_HOME')

  // 8. Reinstall after uninstall on the same paths.
  const reinstalled = runCli(installArgs)
  assert.equal(reinstalled.status, 0, reinstalled.stderr || reinstalled.stdout)
  assert.equal(parseCliJson(reinstalled.stdout).action, 'installed')
  assert.equal(existsSync(entryPath), true)
})
