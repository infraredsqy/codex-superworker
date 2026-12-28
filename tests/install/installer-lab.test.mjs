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
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolveCodexExe } from '../../launcher/platforms/common.mjs'
import { makeLabEnv } from '../desktop/helpers/lab.mjs'
import { PLUGIN_ID } from '../../install/install.mjs'
import { defaultShell } from '../../install/platforms/win32.mjs'

const pluginVersion = JSON.parse(readFileSync(new URL('../../plugin.json', import.meta.url), 'utf8')).version

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Resolve the real Codex executable the way the product does (no guessing beyond it). */
function resolveCodex() {
  if (process.platform !== 'win32') return null
  try { return resolveCodexExe() } catch { return null }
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
let originalIconLocation = null
let env = null
const kept = []

before(async () => {
  if (codexExe === null) return
  base = makeLabBase()
  kept.push(base)
  codexHome = join(base, 'codex-home')
  root = join(base, 'root')
  mkdirSync(codexHome, { recursive: true })
  env = makeLabEnv({ userHome: join(base, 'home'), codexHome })
  env.SW_CODEX_EXE = codexExe
  env.ALL_PROXY = env.HTTPS_PROXY
  for (const dir of [env.HOME, env.LOCALAPPDATA]) mkdirSync(dir, { recursive: true })
  // The original entry: a REAL .lnk in the isolated Start Menu, targeting this node (never launched).
  originalEntry = join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Codex.lnk')
  const iconFile = join(base, "Codex's icon.ico")
  runPowerShell(`$file = [IO.File]::Create(${psQuote(iconFile)}); try { [Drawing.SystemIcons]::Information.Save($file) } finally { $file.Dispose() }`)
  originalIconLocation = `${iconFile},0`
  createShortcut(originalEntry, process.execPath, '', base, originalIconLocation)
})

after(() => {
  for (const dir of kept) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
})

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function runPowerShell(command) {
  const result = defaultShell(`$ErrorActionPreference = "Stop"; ${command}`)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout.trim()
}

function createShortcut(path, target, args, workingDirectory, iconLocation) {
  mkdirSync(dirname(path), { recursive: true })
  const command = [
    '$ws = New-Object -ComObject WScript.Shell',
    `$sc = $ws.CreateShortcut(${psQuote(path)})`,
    `$sc.TargetPath = ${psQuote(target)}`,
    `$sc.Arguments = ${psQuote(args)}`,
    `$sc.WorkingDirectory = ${psQuote(workingDirectory)}`,
    ...(iconLocation ? [`$sc.IconLocation = ${psQuote(iconLocation)}`] : []),
    '$sc.Save()',
  ].join('; ')
  runPowerShell(command)
  assert.equal(existsSync(path), true)
}

function readShortcutIcon(path) {
  return runPowerShell(`(New-Object -ComObject WScript.Shell).CreateShortcut(${psQuote(path)}).IconLocation`)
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

  const entryArgs = ['--root', root, '--entry-shortcut', originalEntry, '--entry-exe', process.execPath, '--codex-home', codexHome, '--desktop-loopback-proxy']
  const installArgs = ['install', ...entryArgs]
  const originalBefore = readFileSync(originalEntry)
  // Failure during a crash probe used to write the shortcut before discovering
  // the configured CLI did not exist. Check the menu and home in our own profile.
  const bad = runCli([...installArgs, '--codex-exe', join(base, 'absent.exe')], { crashAfter: 'switch-new' })
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr + bad.stdout, /could not verify the configured Codex CLI version/)
  assert.equal(existsSync(root), false)
  assert.deepEqual(readdirSync(dirname(originalEntry)), ['Codex.lnk'])
  // 2. Real install: exit 0, manifest written, REAL Start-Menu shortcut on disk, plugin registered.
  const installed = runCli(installArgs)
  assert.equal(installed.status, 0, installed.stderr || installed.stdout)
  const installResult = parseCliJson(installed.stdout)
  assert.equal(installResult.action, 'installed')
  const manifest = JSON.parse(readFileSync(join(root, 'install-manifest.json'), 'utf8'))
  assert.equal(manifest.version, pluginVersion)
  assert.equal(manifest.registration.state, 'registered')
  assert.equal(manifest.registration.marketplaceOwned, true, 'this install added the marketplace itself')
  const config = JSON.parse(readFileSync(installResult.launcherConfigPath, 'utf8'))
  assert.equal(config.service.desktopLoopbackProxy, true)
  assert.equal(config.service.exe, manifest.registration.codexExe)
  assert.equal(config.entry.expected.targetPath.toLowerCase(), process.execPath.toLowerCase())
  assert.match(config.entry.expected.argumentsSha256, /^[0-9a-f]{64}$/)
  assert.equal(config.entry.expected.arguments, undefined)
  assert.equal(manifest.entry.chainCommand, undefined)
  const checkCacheBinding = (record) => {
    const expected = { stateRoot: join(root, 'state'), codexHome, exe: config.service.exe }
    for (const plugin of [join(root, 'app'), record.registration.installedPath]) {
      assert.deepEqual(JSON.parse(readFileSync(join(plugin, 'mcp', 'desktop-binding.json'), 'utf8')), expected)
    }
  }
  checkCacheBinding(manifest)
  const entryPath = installResult.entry.path
  assert.equal(existsSync(entryPath), true, 'the real Start-Menu shortcut must exist on disk')
  assert.match(entryPath, /SuperWorker Desktop\.lnk$/)
  assert.equal(readShortcutIcon(entryPath), originalIconLocation, 'use the icon declared on the original shortcut')
  assert.equal(manifest.entries[0].iconLocation, originalIconLocation)
  const listed = listedPlugin()
  assert.equal(listed?.installed, true)
  assert.equal(listed?.enabled, true)
  assert.equal(listed?.version, pluginVersion)

  // The original entry is untouched by install.
  assert.deepEqual(readFileSync(originalEntry), originalBefore)

  // 3. Second install of the same build: idempotent, still exactly one shortcut.
  const again = runCli(installArgs)
  assert.equal(again.status, 0, again.stderr || again.stdout)
  assert.equal(parseCliJson(again.stdout).action, 'already-installed')
  assert.equal(readdirSync(dirname(entryPath)).filter((name) => name === 'SuperWorker Desktop.lnk').length, 1)

  // 4. Real preview: read-only, reports the created entry as a start-menu reference.
  const preview = runCli(['preview', ...entryArgs])
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  const previewOut = parseCliJson(preview.stdout)
  assert.equal(previewOut.installed?.version, pluginVersion)
  assert.match(previewOut.permissions.join(' '), /HTTP loopback/)
  assert.deepEqual(previewOut.wouldRefuse, [])
  const changedPolicy = runCli(['preview', ...entryArgs.slice(0, -1)])
  assert.match(parseCliJson(changedPolicy.stdout).wouldRefuse.join(' '), /--desktop-loopback-proxy setting/)
  assert.ok(previewOut.currentReferences.some((entry) => entry.kind === 'start-menu' && entry.path === entryPath))

  // 5. Upgraded upgrade with an injected interruption: the CLI really dies mid-switch, and the
  // recovery completes it — the root ends on the new build with the new version registered.
  createShortcut(originalEntry, process.execPath, '', base, `${join(base, 'missing.ico')},0`)
  const originalBytes = readFileSync(originalEntry)
  const crashed = runCli(['upgrade', '--from', artifactV2, '--root', root, '--codex-home', codexHome], { crashAfter: 'switch-old' })
  assert.equal(crashed.status, 70, `expected the injected interruption to kill the upgrade: ${crashed.stderr}`)
  assert.equal(existsSync(join(root, 'switch-journal.json')), true)
  const recovered = runCli(['recover', '--root', root])
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout)
  assert.equal(parseCliJson(recovered.stdout).action, 'completed-switch')
  const manifestV2 = JSON.parse(readFileSync(join(root, 'install-manifest.json'), 'utf8'))
  assert.equal(manifestV2.version, '9.8.8-next')
  assert.equal(manifestV2.registration.state, 'registered')
  assert.equal(readShortcutIcon(entryPath), `${process.execPath},0`, 'fall back to the desktop executable when the original icon is missing')
  assert.equal(manifestV2.entries[0].iconLocation, `${process.execPath},0`)
  checkCacheBinding(manifestV2)
  assert.equal(existsSync(join(root, 'switch-journal.json')), false)
  assert.equal(listedPlugin()?.version, '9.8.8-next')

  // 6. The packed launcher runs self-contained from the installed app tree (usage smoke).
  const help = spawnSync(process.execPath, [join(root, 'app', 'launcher', 'desktop-launcher.mjs'), '--help'], { env, encoding: 'utf8', windowsHide: true, timeout: 60000 })
  assert.equal(help.status, 0, help.stderr || help.stdout)
  assert.match(help.stdout, /--config/)

  // 7. Real uninstall: owned shortcut removed, plugin AND marketplace registrations removed,
  // root gone, original .lnk kept byte-identical.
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

  // A real icon change rewrites the .lnk during upgrade. Exercise the final file
  // check on the packed worker, substituting only the desktop and its connection.
  createShortcut(originalEntry, process.execPath, '', base, originalIconLocation)
  const { buildAfterExitPlan, runAfterExitWorker } = await import(pathToFileURL(join(artifactV2, 'install', 'after-exit.mjs')))
  const plan = await buildAfterExitPlan({
    from: artifactV2, root, entryShortcut: originalEntry, entryExe: process.execPath,
    desktopLoopbackProxy: true, codexExe, codexHome, env, stateDir: join(base, 'after-exit'),
    desktopPid: 4242, desktopStart: '134427312063573161', reopenShared: true,
  })
  const opened = []
  const result = await runAfterExitWorker(plan, { seams: {
    env,
    inspectDesktop: () => ({ ok: true, alive: true }),
    waitForExit: async () => ({ ok: true, exited: true }),
    inspectActive: () => ({ active: false }),
    openSharedEntry: path => opened.push(path),
    waitForLaunchRecord: async () => ({ ok: true, state: 'open' }),
    runDiagnostic: () => ({ ok: true, connection: 'shared-service-available' }),
  } })
  assert.equal(result.state, 'completed', result.note)
  assert.deepEqual(opened, [entryPath])
  assert.equal(readShortcutIcon(entryPath), originalIconLocation)

  // Edit only this lab's own shortcut. Both the launcher and reinstall must refuse a changed
  // argument before invoking the target or disclosing the new proxy in diagnostics.
  createShortcut(originalEntry, process.execPath, '--proxy-server=fake-secret.example', base)
  const { locateEntry } = await import('../../launcher/platforms/win32.mjs')
  const check = locateEntry(config)
  assert.equal(check.ok, false)
  assert.match(check.reason, /arguments changed/)
  const refused = runCli(installArgs)
  assert.equal(refused.status, 1)
  assert.equal(parseCliJson(refused.stdout).code, 'entry-refused')
  assert.doesNotMatch(refused.stdout + refused.stderr, /fake-secret/)
})
