/**
 * Fast tier for the user-level installer: artifact identity, the preview's write-nothing
 * guarantee, fresh install, idempotent reinstall, verify-then-switch upgrade, uninstall
 * ownership (drift refusal, user-modified entries kept, live launcher refusal), registration
 * pending+repair and the per-platform entry shapes. Verification parity and recovery run in
 * parallel in installer-recovery.test.mjs. The real CLI and .lnk flow lives in installer-lab.test.mjs.
 *
 * Codex CLI and Windows COM are seam-injected (the same pattern as the launcher's fast tier):
 * `runCodex` is an in-process recorder and the win32 `shell` is a fake that models
 * WScript.Shell shortcuts as sidecar records — nothing here claims real CLI or GUI behavior.
 *
 * darwin/linux entry scenarios are sample-shape tests only (env-driven user homes): they prove
 * the path/entry layout and content round-trips, not native desktop behavior.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { once } from 'node:events'
import {
  APP_DIR, CONFIG_DIR, JOURNAL_NAME, LAUNCHER_CONFIG_NAME, MANIFEST_NAME, PLUGIN_ID,
  installProduct, previewInstall, readInstallManifest, recoverInstall, uninstallProduct, upgradeProduct,
  resolveInstallCodexHome,
  verifyArtifact,
} from '../../install/install.mjs'
import * as win32Platform from '../../install/platforms/win32.mjs'
import * as darwinPlatform from '../../install/platforms/darwin.mjs'
import { execLine } from '../../install/platforms/linux.mjs'
import { parseDesktopExec } from '../../launcher/platforms/posix.mjs'
import { POINTER_NAME } from '../../launcher/desktop-launcher.mjs'
import { cleanupKept, kept, makeFakeCodex, makeIso, packArtifact, sha256File, writeSampleDarwinBundle, writeSampleLinuxEntry } from './helpers/install-fixtures.mjs'

const pluginVersion = JSON.parse(readFileSync(new URL('../../plugin.json', import.meta.url), 'utf8')).version

function makeFakeWinShell() {
  const links = new Map()
  const quoted = (command) => [...command.matchAll(/'((?:[^']|'')*)'/g)].map((match) => match[1].replace(/''/g, "'"))
  const runner = (command) => {
    if (command.includes('$sc.IconLocation = $icon')) {
      const [path, target, args, workingDirectory, iconLocation, previousIcon] = quoted(command)
      const link = links.get(path.toLowerCase())
      if (!link || link.target !== target || link.arguments !== args || link.workingDirectory !== workingDirectory) {
        return { status: 0, stdout: '', stderr: '' }
      }
      if (link.iconLocation && link.iconLocation !== previousIcon && link.iconLocation !== iconLocation) {
        return { status: 0, stdout: '', stderr: '' }
      }
      link.iconLocation = iconLocation
      writeFileSync(path, JSON.stringify(link), 'utf8')
      return { status: 0, stdout: JSON.stringify({ iconLocation }), stderr: '' }
    }
    if (command.includes('$sc.Save()')) {
      const [entryPath, target, args, wd] = quoted(command)
      const link = { path: entryPath, target, arguments: args, workingDirectory: wd }
      links.set(entryPath.toLowerCase(), link)
      // The shortcut file itself exists on disk too, so existsSync/rm see what COM would show.
      mkdirSync(dirname(entryPath), { recursive: true })
      writeFileSync(entryPath, JSON.stringify(link), 'utf8')
      return { status: 0, stdout: JSON.stringify({ path: entryPath, target, arguments: args, workingDirectory: wd }), stderr: '' }
    }
    if (command.includes('Get-ChildItem')) {
      const dirs = quoted(command).map((dir) => `${dir.toLowerCase()}\\`)
      const found = []
      for (const link of links.values()) {
        if (dirs.some((dir) => link.path.toLowerCase().startsWith(dir))) found.push(link)
      }
      return { status: 0, stdout: JSON.stringify(found), stderr: '' }
    }
    if (command.includes('Test-Path -LiteralPath $p')) {
      const found = quoted(command).map((p) => links.get(p.toLowerCase())).filter(Boolean)
      return { status: 0, stdout: JSON.stringify(found), stderr: '' }
    }
    return { status: 1, stdout: '', stderr: 'fake win32 shell: unhandled command shape' }
  }
  return { runner, links }
}

// The clean, read-only pack and its verification result are shared across these tests.
let artifact = null
let artifactV2 = null
let verifiedArtifact = null
let artifactV2Digest = null

before(async () => {
  const good = packArtifact()
  artifact = good.artifact
  verifiedArtifact = verifyArtifact(artifact)
  assert.equal(verifiedArtifact.ok, true, verifiedArtifact.reason)
  // A second build: one byte different (the plugin version), so its digest must differ.
  artifactV2 = mkdtempSync(join(tmpdir(), 'sw-inst-artifact2-'))
  cpSync(artifact, artifactV2, { recursive: true })
  const pluginPath = join(artifactV2, 'plugin.json')
  const plugin = JSON.parse(readFileSync(pluginPath, 'utf8'))
  plugin.version = '9.8.8-next'
  writeFileSync(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`, 'utf8')
  const v2 = verifyArtifact(artifactV2)
  assert.equal(v2.ok, true, v2.reason)
  artifactV2Digest = v2.digest
  assert.notEqual(verifiedArtifact.digest, artifactV2Digest)
})

after(() => {
  cleanupKept()
  rmSync(artifact, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  rmSync(artifactV2, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
})

test('verifyArtifact: a clean artifact is accepted with its identity; non-artifacts refuse', async () => {
  const good = verifiedArtifact
  assert.equal(good.version, pluginVersion)
  assert.equal(typeof good.digest, 'string')
  assert.ok(good.files['LICENSE'])
  assert.ok(good.files['THIRD_PARTY_NOTICES.md'])
  assert.match(verifyArtifact(resolve(import.meta.dirname, '../..')).reason, /npm run pack.*dist\/codex-superworker/)
  assert.ok(good.files['launcher/desktop-launcher.mjs'])
  assert.ok(good.files['install/install.mjs'])
  assert.ok(good.files['mcp/shared/server.mjs'])
  assert.equal(existsSync(join(artifact, '.agents/skills/sync-codex')), false)
  assert.equal(good.managedFiles, JSON.parse(readFileSync(join(artifact, 'sync-manifest.json'), 'utf8')).files.length)

  // A directory that is not an artifact at all refuses with the missing entries named.
  const empty = mkdtempSync(join(tmpdir(), 'sw-inst-empty-'))
  kept.push(empty)
  const notArtifact = verifyArtifact(empty)
  assert.equal(notArtifact.ok, false)
  assert.match(notArtifact.reason, /missing required runtime entries/)
})

test('resolveInstallCodexHome: explicit > CODEX_HOME > existing .codex directory under the user profile', () => {
  const prof = mkdtempSync(join(tmpdir(), 'sw-inst-prof-'))
  const envHome = mkdtempSync(join(tmpdir(), 'sw-inst-envhome-'))
  kept.push(prof, envHome)
  const fallback = join(prof, '.codex')
  assert.equal(resolveInstallCodexHome({ env: { USERPROFILE: prof } }).ok, false)
  assert.equal(existsSync(fallback), false)
  writeFileSync(fallback, 'not a directory')
  assert.match(resolveInstallCodexHome({ env: { HOME: prof } }).reason, /not a directory/)
  rmSync(fallback)
  mkdirSync(fallback)
  for (const env of [{ USERPROFILE: prof }, { HOME: prof }]) {
    assert.deepEqual(resolveInstallCodexHome({ env }), { ok: true, codexHome: fallback })
  }
  assert.equal(resolveInstallCodexHome({ codexHome: fallback, env: { CODEX_HOME: envHome } }).codexHome, fallback)
  const fromEnv = resolveInstallCodexHome({ env: { USERPROFILE: prof, CODEX_HOME: envHome } })
  assert.equal(fromEnv.ok, true, fromEnv.reason)
  assert.equal(fromEnv.codexHome, resolve(envHome))
  const none = resolveInstallCodexHome({ env: {} })
  assert.equal(none.ok, false)
  assert.match(none.reason, /no --codex-home, no CODEX_HOME, no USERPROFILE\/HOME/)
})

test('preview writes nothing anywhere and names the concrete blocking reasons', async () => {
  const iso = makeIso('preview')
  const original = writeSampleLinuxEntry(iso)
  const before0 = sha256File(original)
  const preview = await previewInstall({
    from: artifact,
    root: iso.root,
    entryShortcut: original,
    codexHome: join(iso.base, 'missing-codex-home'),
    codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome },
    platform: 'linux',
  })
  assert.equal(preview.artifact.ok, true)
  assert.equal(preview.artifact.version, pluginVersion)
  assert.match(preview.permissions.join(' '), /\.codex-global-state\.sqlite \(read-only\).*Full Access/)
  assert.equal(preview.entryValidation.ok, true, preview.entryValidation.reason)
  const refusalText = preview.wouldRefuse.join('\n')
  assert.match(refusalText, /Codex home directory does not exist yet/)
  assert.match(preview.codex.codexHome, /does not exist yet/)
  assert.equal(preview.entryPlan.kind, 'applications')
  assert.match(preview.entryPlan.path, /superworker-desktop\.desktop$/)
  assert.deepEqual(preview.currentReferences, [])
  // Nothing was written: no root, no entry, no registration side effects.
  assert.equal(existsSync(iso.root), false)
  assert.equal(sha256File(original), before0)
  assert.deepEqual(readdirSync(dirname(original)), ['Codex.desktop'])

  // A referencing entry already present is found and classified (read-only).
  mkdirSync(iso.applications, { recursive: true })
  writeFileSync(join(iso.applications, 'user-desktop.desktop'), `[Desktop Entry]\nExec=/x/node ${iso.root}/app/launcher/desktop-launcher.mjs\n`, 'utf8')
  const withRef = await previewInstall({
    from: artifact,
    root: iso.root,
    entryShortcut: original,
    codexHome: iso.codexHome,
    codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome },
    platform: 'linux',
  })
  assert.equal(withRef.currentReferences.length, 1)
  assert.equal(withRef.currentReferences[0].kind, 'applications')
})

test('preview of an interrupted switch points to recover instead of misreporting staging/backup as foreign', async () => {
  const iso = makeIso('preview-journal')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env, platform: 'linux', runCodex: fake.runner,
  })
  // Fabricate the interrupted-switch state exactly as a killed upgrade leaves it (journal names
  // the staging/backup pair; the old build sits in the backup). The staging content is a tiny
  // marker only: the preview judges from the journal and the root listing, never verifies the
  // staged tree, so a full artifact copy would buy nothing here.
  const manifest = readInstallManifest(iso.root)
  const stagingName = 'staging-preview'
  const backupName = 'app-backup-preview'
  mkdirSync(join(iso.root, stagingName), { recursive: true })
  writeFileSync(join(iso.root, stagingName, 'staged.marker'), 'staged', 'utf8')
  renameSync(join(iso.root, APP_DIR), join(iso.root, backupName))
  writeFileSync(join(iso.root, JOURNAL_NAME), JSON.stringify({
    plugin: 'codex-superworker', staging: stagingName, backup: backupName, manifest: { ...manifest, version: '9.8.8-next', artifactDigest: artifactV2Digest }, previous: manifest,
  }), 'utf8')
  const preview = await previewInstall({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env, platform: 'linux',
  })
  // The journaled switch directories are recognized as this install's own, and the preview
  // points to `recover` — the old behavior called them foreign content and stopped there.
  assert.equal(preview.recoveryPending, true)
  assert.notEqual(preview.rootState.state, 'foreign')
  const refusalText = preview.wouldRefuse.join('\n')
  assert.match(refusalText, /run "recover" first/)
  assert.doesNotMatch(refusalText, /does not own/)
  // The preview stayed read-only: the interrupted state is exactly as it was.
  assert.equal(existsSync(join(iso.root, JOURNAL_NAME)), true)
  assert.equal(existsSync(join(iso.root, stagingName)), true)
  assert.equal(existsSync(join(iso.root, backupName)), true)
})

test('fresh install lays out the root, validates the original entry, records ownership and registers', async () => {
  const iso = makeIso('fresh')
  const original = writeSampleLinuxEntry(iso)
  const originalHash = sha256File(original)
  const fake = makeFakeCodex()
  const result = await installProduct({
    from: artifact,
    root: iso.root,
    entryShortcut: original,
    codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome },
    platform: 'linux',
    runCodex: fake.runner,
  })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'installed')

  const manifest = readInstallManifest(iso.root)
  assert.equal(manifest.version, pluginVersion)
  assert.equal(manifest.artifactDigest, verifiedArtifact.digest)
  assert.equal(manifest.codexHome, iso.codexHome)
  assert.equal(manifest.registration.state, 'registered')
  assert.equal(manifest.entries.length, 1)
  assert.equal(manifest.entries[0].kind, 'applications')

  // The app tree is the full packed artifact, the config pins codexHome + the validated entry.
  const installedFiles = JSON.parse(readFileSync(join(iso.root, MANIFEST_NAME), 'utf8')).files
  const binding = join(iso.root, APP_DIR, 'mcp', 'desktop-binding.json')
  assert.deepEqual(installedFiles, { ...verifiedArtifact.files, 'mcp/desktop-binding.json': sha256File(binding) })
  assert.deepEqual(JSON.parse(readFileSync(binding, 'utf8')), {
    stateRoot: join(iso.root, 'state'), codexHome: iso.codexHome, exe: resolve('fake-codex'),
  })
  assert.match(verifyArtifact(join(iso.root, APP_DIR)).reason, /cannot contain.*desktop-binding/)
  assert.equal(existsSync(join(artifact, 'mcp', 'desktop-binding.json')), false)
  const config = JSON.parse(readFileSync(join(iso.root, CONFIG_DIR, LAUNCHER_CONFIG_NAME), 'utf8'))
  assert.equal(config.platform, 'linux')
  assert.equal(config.codexHome, iso.codexHome)
  assert.deepEqual(config.service, { exe: resolve('fake-codex') })
  assert.equal(config.entry.desktopFilePath, original)
  // The launcher derives the executable from the Exec line; the located result is the record.
  assert.equal(manifest.entry.executablePath, '/usr/local/bin/codex-desktop')
  assert.deepEqual(manifest.entry.chainCommand, ['/usr/local/bin/codex-desktop'])
  assert.equal(existsSync(join(iso.root, APP_DIR, 'launcher', 'desktop-launcher.mjs')), true)
  assert.equal(existsSync(join(iso.root, 'state')), true)

  // The created entry quotes the packed launcher Exec and references only install-owned paths.
  const entryText = readFileSync(join(iso.applications, 'superworker-desktop.desktop'), 'utf8')
  // The strong shape check: the Exec line must parse back, through the launcher's own parser,
  // to exactly the argv the launcher will run (quoted paths included).
  const execArgv = parseDesktopExec((entryText.match(/^Exec=(.*)$/m) ?? [])[1] ?? '')
  assert.deepEqual(execArgv, [process.execPath, join(iso.root, APP_DIR, 'launcher', 'desktop-launcher.mjs'), '--config', join(iso.root, CONFIG_DIR, LAUNCHER_CONFIG_NAME), '--state-root', join(iso.root, 'state')])
  assert.match(entryText, /Terminal=false/)

  // Registration went through the seam to the isolated home with the app dir as marketplace.
  const market = fake.calls.find((call) => call.args[1] === 'marketplace')
  assert.equal(market.args[2], 'add')
  assert.equal(market.args[3], join(iso.root, APP_DIR))
  assert.equal(market.codexHome, iso.codexHome)
  const add = fake.calls.find((call) => call.args[1] === 'add')
  assert.equal(add.args[2], PLUGIN_ID)

  // The original entry is untouched by install and uninstall alike.
  const uninstalled = await uninstallProduct({ root: iso.root, codexExe: 'fake-codex', env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner })
  assert.equal(uninstalled.ok, true)
  assert.equal(sha256File(original), originalHash)
  assert.equal(existsSync(iso.root), false)
  assert.equal(existsSync(join(iso.applications, 'superworker-desktop.desktop')), false)
  const remove = fake.calls.find((call) => call.args[1] === 'remove')
  assert.equal(remove.args[2], PLUGIN_ID)
})

test('second install of the same build is idempotent: verified, no duplicates', async () => {
  const iso = makeIso('idem')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const options = {
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  }
  await installProduct(options)
  const manifestBefore = JSON.parse(readFileSync(join(iso.root, MANIFEST_NAME), 'utf8'))
  const wrong = { ...options, codexExe: process.execPath }
  assert.match((await previewInstall(wrong)).wouldRefuse.join(' '), /reinstall cannot change/)
  await assert.rejects(() => installProduct(wrong), /reinstall cannot change/)
  const again = await installProduct(options)
  assert.equal(again.ok, true)
  assert.equal(again.action, 'already-installed')
  const manifestAfter = JSON.parse(readFileSync(join(iso.root, MANIFEST_NAME), 'utf8'))
  assert.equal(manifestAfter.artifactDigest, manifestBefore.artifactDigest)
  assert.equal(manifestAfter.entries.length, 1)
  assert.equal(existsSync(join(iso.applications, 'superworker-desktop.desktop')), true)
  // The marketplace was already known to the (fake) CLI on the second pass.
  const adds = fake.calls.filter((call) => call.args[1] === 'marketplace' && call.args[2] === 'add')
  assert.equal(adds.length, 2)
  assert.ok(adds[1].args[3] === join(iso.root, APP_DIR))
})

test('a fresh install cannot overwrite a pre-existing entry, including its own original shortcut', async () => {
  const iso = makeIso('occupied')
  const env = { HOME: iso.home, XDG_DATA_HOME: iso.dataHome }
  const path = join(iso.applications, 'superworker-desktop.desktop')
  const original = writeSampleLinuxEntry(iso)
  cpSync(original, path)
  const options = { from: artifact, root: iso.root, entryShortcut: path, env, codexExe: process.execPath, platform: 'linux', runCodex: makeFakeCodex().runner }
  assert.match((await previewInstall(options)).wouldRefuse.join(' '), /already exists and is not owned/)
  await assert.rejects(() => installProduct(options), (error) => error.code === 'entry-conflict')
  assert.equal(existsSync(iso.root), false)
  assert.equal(sha256File(path), sha256File(original))
})

test('upgrade pins legacy service configuration and refuses a legacy registration at the profile root', async () => {
  const iso = makeIso('legacy')
  const env = { HOME: iso.home, XDG_DATA_HOME: iso.dataHome }
  const options = { root: iso.root, env, codexExe: process.execPath, platform: 'linux', runCodex: makeFakeCodex().runner }
  await installProduct({ ...options, from: artifact, entryShortcut: writeSampleLinuxEntry(iso) })
  const old = readInstallManifest(iso.root)
  const path = join(iso.root, MANIFEST_NAME)
  const config = JSON.parse(readFileSync(old.launcherConfigPath, 'utf8'))
  config.service = {}
  writeFileSync(old.launcherConfigPath, JSON.stringify(config))
  const local = 'mcp/desktop-binding.json'
  rmSync(join(iso.root, APP_DIR, local))
  delete old.files[local]
  writeFileSync(path, JSON.stringify({ ...old, codexHome: iso.home }))
  const upgrade = () => upgradeProduct({ ...options, from: artifactV2 })
  await assert.rejects(upgrade, (error) => error.code === 'binding-mismatch')
  writeFileSync(path, JSON.stringify(old))
  assert.equal((await upgrade()).action, 'upgraded')
  const pinned = JSON.parse(readFileSync(old.launcherConfigPath, 'utf8'))
  const binding = JSON.parse(readFileSync(join(iso.root, APP_DIR, local), 'utf8'))
  assert.equal(pinned.service.exe, process.execPath)
  assert.equal(binding.exe, pinned.service.exe)
  assert.equal(binding.codexHome, iso.codexHome)
})

test('installing a different build over an installed root refuses and names the upgrade path', async () => {
  const iso = makeIso('refuse-diff')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const options = {
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  }
  await installProduct(options)
  await assert.rejects(
    () => installProduct({ ...options, from: artifactV2 }),
    (error) => error.code === 'already-installed' && /must go through "upgrade"/.test(error.message),
  )
})

test('upgrade verifies first: a tampered artifact leaves the installed build byte-identical', async () => {
  const iso = makeIso('upg-verify')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const options = {
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  }
  await installProduct(options)
  const digestBefore = readInstallManifest(iso.root).artifactDigest
  const filesBefore = JSON.stringify(readInstallManifest(iso.root).files)

  const tampered = mkdtempSync(join(tmpdir(), 'sw-inst-upg-tamper-'))
  kept.push(tampered)
  cpSync(artifactV2, tampered, { recursive: true })
  const victim = join(tampered, 'vendor', 'superworker-core', 'dist', 'index.mjs')
  writeFileSync(victim, `${readFileSync(victim, 'utf8')}\n// injected\n`, 'utf8')
  await assert.rejects(
    () => upgradeProduct({ from: tampered, root: iso.root, codexExe: 'fake-codex', env: { HOME: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner }),
    (error) => error.code === 'artifact-invalid' && /managed output failed its sync-manifest check/.test(error.message),
  )
  assert.equal(readInstallManifest(iso.root).artifactDigest, digestBefore)
  assert.equal(JSON.stringify(readInstallManifest(iso.root).files), filesBefore)
  assert.equal(existsSync(join(iso.root, JOURNAL_NAME)), false)
  assert.equal(readdirSync(iso.root).filter((name) => name.startsWith('staging-')).length, 0)
})

test('upgrade switches after the staged copy verifies and re-registers the new build', async () => {
  const iso = makeIso('upg-switch')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const options = {
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  }
  await installProduct(options)
  const callsBefore = fake.calls.length
  const upgraded = await upgradeProduct({ from: artifactV2, root: iso.root, codexExe: 'fake-codex', env: { HOME: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner })
  assert.equal(upgraded.ok, true)
  assert.deepEqual([upgraded.from, upgraded.to], [pluginVersion, '9.8.8-next'])
  const manifest = readInstallManifest(iso.root)
  assert.equal(manifest.version, '9.8.8-next')
  assert.equal(manifest.artifactDigest, artifactV2Digest)
  const binding = join(iso.root, APP_DIR, 'mcp', 'desktop-binding.json')
  assert.equal(manifest.files['mcp/desktop-binding.json'], sha256File(binding))
  assert.equal(JSON.parse(readFileSync(binding, 'utf8')).exe, resolve('fake-codex'))
  const pluginJson = JSON.parse(readFileSync(join(iso.root, APP_DIR, 'plugin.json'), 'utf8'))
  assert.equal(pluginJson.version, '9.8.8-next')
  assert.equal(manifest.registration.state, 'registered')
  // The switch re-registered (marketplace add ran again after the switch) and cleaned up.
  const marketAfter = fake.calls.slice(callsBefore).filter((call) => call.args[1] === 'marketplace')
  assert.ok(marketAfter.length >= 1)
  assert.equal(existsSync(join(iso.root, JOURNAL_NAME)), false)
  assert.equal(readdirSync(iso.root).filter((name) => name.startsWith('app-backup-') || name.startsWith('staging-')).length, 0)
  // Upgrading to the same build again is a no-op.
  const again = await upgradeProduct({ from: artifactV2, root: iso.root, codexExe: 'fake-codex', env: { HOME: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner })
  assert.equal(again.action, 'already-current')
})

test('upgrade names user-modified app content before switching; --purge-drift consents to replacing it', async () => {
  const iso = makeIso('upg-drift')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env, platform: 'linux', runCodex: fake.runner,
  })
  // The user edited a program file inside the installed app tree: the switch must name it and
  // refuse first (the old behavior swapped the tree away and deleted the edit silently).
  const victim = join(iso.root, APP_DIR, 'mcp.json')
  writeFileSync(victim, '{ "user": true }\n', 'utf8')
  await assert.rejects(
    () => upgradeProduct({ from: artifactV2, root: iso.root, codexExe: 'fake-codex', env, platform: 'linux', runCodex: fake.runner }),
    (error) => error.code === 'app-drift' && /mcp\.json/.test(error.message) && /--purge-drift/.test(error.message),
  )
  // Nothing was switched: the old build is still active, no journal/staging/backup appeared.
  assert.equal(readInstallManifest(iso.root).version, pluginVersion)
  assert.equal(existsSync(join(iso.root, APP_DIR, 'plugin.json')), true)
  assert.equal(existsSync(join(iso.root, JOURNAL_NAME)), false)
  assert.equal(readdirSync(iso.root).filter((name) => name.startsWith('staging-') || name.startsWith('app-backup-')).length, 0)
  // Explicit consent: the new build replaces the drifted files, and the result names them.
  const done = await upgradeProduct({ from: artifactV2, root: iso.root, purgeDrift: true, codexExe: 'fake-codex', env, platform: 'linux', runCodex: fake.runner })
  assert.equal(done.ok, true)
  assert.equal(done.action, 'upgraded')
  assert.ok(done.purgedDrift.includes('mcp.json'))
  assert.equal(readInstallManifest(iso.root).version, '9.8.8-next')
})

test('uninstall removes only owned content: drift refuses until --purge-drift', async () => {
  const iso = makeIso('drift')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  })
  // User-modified app content: named, never silently deleted.
  const configPath = join(iso.root, APP_DIR, 'mcp.json')
  writeFileSync(configPath, '{ "modified": true }\n', 'utf8')
  const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
  await assert.rejects(
    () => uninstallProduct({ root: iso.root, env, platform: 'linux', runCodex: fake.runner }),
    (error) => error.code === 'app-drift' && /mcp\.json/.test(error.message) && /--purge-drift/.test(error.message),
  )
  assert.equal(existsSync(iso.root), true)
  // A stranger file at the root top level is protected the same way (checked after the app
  // content is restored, so the drift gate is out of the way).
  writeFileSync(configPath, readFileSync(join(artifact, 'mcp.json')))
  writeFileSync(join(iso.root, 'my-notes.txt'), 'user content', 'utf8')
  await assert.rejects(
    () => uninstallProduct({ root: iso.root, env, platform: 'linux', runCodex: fake.runner }),
    (error) => error.code === 'root-foreign' && /my-notes\.txt/.test(error.message),
  )
  // Explicit consent purges (app drift and the named stranger), and the registration is
  // removed with a verified absent list.
  writeFileSync(configPath, '{ "modified": true }\n', 'utf8')
  const listBefore = fake.state.installed[PLUGIN_ID]
  assert.notEqual(listBefore, undefined)
  const done = await uninstallProduct({ root: iso.root, purgeDrift: true, env, platform: 'linux', runCodex: fake.runner })
  assert.equal(done.ok, true)
  assert.ok(done.purgedDrift.includes('mcp.json'))
  assert.equal(done.registration.state, 'removed')
  assert.equal(fake.state.installed[PLUGIN_ID], undefined)
  // This install registered the marketplace itself, so uninstall removes it too.
  assert.equal(fake.state.marketRemoved, true)
  assert.equal(existsSync(iso.root), false)
})

test('a pre-existing marketplace registration is left untouched by uninstall', async () => {
  const iso = makeIso('pre-market')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex({ marketPreAdded: true })
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  })
  const manifest = readInstallManifest(iso.root)
  assert.equal(manifest.registration.alreadyAdded, true)
  assert.equal(manifest.registration.marketplaceOwned, false, 'a marketplace that pre-dated the install is not ours')
  // With a failing plugin remove the root is kept, and the manual command names the plugin only —
  // the marketplace that pre-dated the install is not ours to name for removal.
  const failRemove = (call) => {
    if (call.args[0] === 'plugin' && call.args[1] === 'remove' && call.args[2] === PLUGIN_ID) return { status: 1, stdout: '', stderr: 'simulated plugin remove failure' }
    return fake.runner(call)
  }
  await assert.rejects(
    () => uninstallProduct({ root: iso.root, codexExe: 'fake-codex', env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: failRemove }),
    (error) => error.code === 'registration-left' && error.registration.manualCommand === `codex plugin remove ${PLUGIN_ID}`,
  )
  assert.equal(existsSync(iso.root), true)
  const done = await uninstallProduct({
    root: iso.root, env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  })
  assert.equal(done.ok, true)
  assert.equal(done.registration.state, 'removed')
  assert.equal(fake.state.installed[PLUGIN_ID], undefined)
  assert.equal(fake.state.marketRemoved, false, 'the pre-existing marketplace registration stays')
  assert.equal(existsSync(iso.root), false)
})

test('uninstall keeps the root while the registration removal is unconfirmed and names both manual commands', async () => {
  const iso = makeIso('unreg-fail')
  const original = writeSampleLinuxEntry(iso)
  const healthy = makeFakeCodex()
  const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env, platform: 'linux', runCodex: healthy.runner,
  })
  // A CLI whose `plugin remove` fails: the old behavior deleted the whole root anyway and
  // reported ok:true, leaving plugin+marketplace registrations dangling at a deleted directory.
  // The wrappers route every non-failing call to the SAME fake that installed, so `plugin list`
  // really sees the installed plugin (a fresh fake would honestly report it absent and the
  // unregister path would be a verified no-op, not a failure).
  const failRemove = (call) => {
    if (call.args[0] === 'plugin' && call.args[1] === 'remove' && call.args[2] === PLUGIN_ID) return { status: 1, stdout: '', stderr: 'simulated plugin remove failure' }
    return healthy.runner(call)
  }
  await assert.rejects(
    () => uninstallProduct({ root: iso.root, codexExe: 'fake-codex', env, platform: 'linux', runCodex: failRemove }),
    (error) => error.code === 'registration-left'
      && error.registration.manualCommand === `codex plugin remove ${PLUGIN_ID} && codex plugin marketplace remove superworker-local`
      && /kept/i.test(error.message),
  )
  // The root is intact (no dangling registration) and a later uninstall still completes.
  assert.equal(existsSync(join(iso.root, APP_DIR, 'launcher', 'desktop-launcher.mjs')), true)
  // An unverifiable `plugin list` is the same gate; the owned marketplace stays in the command.
  const blind = (call) => (call.args[0] === 'plugin' && call.args[1] === 'list' ? { status: 1, stdout: '', stderr: 'simulated list failure' } : healthy.runner(call))
  await assert.rejects(
    () => uninstallProduct({ root: iso.root, codexExe: 'fake-codex', env, platform: 'linux', runCodex: blind }),
    (error) => error.code === 'registration-left' && error.registration.state === 'unverified'
      && error.registration.manualCommand.includes('codex plugin marketplace remove superworker-local'),
  )
  assert.equal(existsSync(iso.root), true)
  // Once the CLI is healthy again the same uninstall completes (re-run is idempotent).
  const done = await uninstallProduct({ root: iso.root, codexExe: 'fake-codex', env, platform: 'linux', runCodex: healthy.runner })
  assert.equal(done.ok, true)
  assert.equal(done.registration.state, 'removed')
  assert.equal(existsSync(iso.root), false)
  assert.equal(healthy.state.installed[PLUGIN_ID], undefined)
})

test('uninstall after upgrade keeps working and reinstall after uninstall succeeds', async () => {
  const iso = makeIso('reinstall')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
  const options = {
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env, platform: 'linux', runCodex: fake.runner,
  }
  await installProduct(options)
  await upgradeProduct({ from: artifactV2, root: iso.root, codexExe: 'fake-codex', env, platform: 'linux', runCodex: fake.runner })
  const removed = await uninstallProduct({ root: iso.root, env, platform: 'linux', runCodex: fake.runner })
  assert.equal(removed.ok, true)
  assert.equal(existsSync(iso.root), false)
  // Reinstall after uninstall: a fresh install of the same build works on the same paths.
  const again = await installProduct(options)
  assert.equal(again.ok, true)
  assert.equal(again.action, 'installed')
  assert.equal(readInstallManifest(iso.root).version, pluginVersion)
})

test('uninstall keeps a user-modified recorded entry and reports the remaining references', async () => {
  const iso = makeIso('keep-entry')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  })
  // The user rewired the created entry after install: uninstall must keep it and say so.
  const entryPath = join(iso.applications, 'superworker-desktop.desktop')
  // (Tweaked in place but still pointing into the install, like a user-edited launch wrapper.)
  writeFileSync(entryPath, `[Desktop Entry]\nType=Application\nName=My SuperWorker\nExec=${readFileSync(entryPath, 'utf8').match(/^Exec=(.*)$/m)[1]}\nTerminal=true\n`, 'utf8')
  const done = await uninstallProduct({
    root: iso.root, env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  })
  assert.equal(done.ok, true)
  assert.equal(done.keptEntries.length, 1)
  assert.match(done.keptEntries[0].reason, /modified after install/)
  assert.equal(existsSync(entryPath), true)
  assert.equal(done.remainingReferences.length, 1)
  assert.equal(done.remainingReferences[0].kind, 'applications')
  assert.equal(existsSync(iso.root), false)
})
test('uninstall refuses while the recorded launcher is alive, proceeds once it is gone', async () => {
  const iso = makeIso('running')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  })
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', windowsHide: true })
  try {
    mkdirSync(join(iso.root, 'state'), { recursive: true })
    writeFileSync(join(iso.root, 'state', POINTER_NAME), JSON.stringify({ launchId: 'deadbeef', dir: join(iso.root, 'state', 'l-x'), pid: child.pid }), 'utf8')
    await assert.rejects(
      () => uninstallProduct({ root: iso.root, env: { HOME: iso.home }, platform: 'linux', runCodex: fake.runner }),
      (error) => error.code === 'launcher-running' && error.pid === child.pid && /quit the desktop first/.test(error.message),
    )
    assert.equal(existsSync(iso.root), true)
    // Upgrades are blocked by the same gate.
    await assert.rejects(
      () => upgradeProduct({ from: artifactV2, root: iso.root, codexExe: 'fake-codex', env: { HOME: iso.home }, platform: 'linux', runCodex: fake.runner }),
      (error) => error.code === 'launcher-running',
    )
  } finally {
    child.kill()
    await once(child, 'exit')
  }
  // The same pointer with a dead pid is stale runtime data: uninstall proceeds and cleans it.
  const done = await uninstallProduct({ root: iso.root, env: { HOME: iso.home }, platform: 'linux', runCodex: fake.runner })
  assert.equal(done.ok, true)
  assert.equal(existsSync(iso.root), false)
})

test('a failed registration marks pending, keeps the product, and the next install repairs it', async () => {
  const iso = makeIso('pending')
  const original = writeSampleLinuxEntry(iso)
  const failing = makeFakeCodex({ failAddsOf: 1 })
  const options = {
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux',
  }
  await assert.rejects(
    () => installProduct({ ...options, runCodex: failing.runner }),
    (error) => error.code === 'registration-pending' && /re-run "install"/.test(error.message),
  )
  const pending = readInstallManifest(iso.root)
  assert.equal(pending.registration.state, 'pending')
  assert.match(pending.registration.reason, /simulated plugin add failure/)
  // The product itself is complete; only the registration is pending.
  assert.equal(existsSync(join(iso.root, APP_DIR, 'launcher', 'desktop-launcher.mjs')), true)
  // Repairing with a healthy CLI: same --from, same root.
  const fake = makeFakeCodex()
  const repaired = await installProduct({ ...options, runCodex: fake.runner })
  assert.equal(repaired.ok, true)
  assert.equal(repaired.action, 'already-installed')
  assert.equal(readInstallManifest(iso.root).registration.state, 'registered')
})

test('a local marketplace list timeout preserves ownership through repair and uninstall', async () => {
  for (const marketPreAdded of [false, true]) {
    const iso = makeIso('local-list')
    const cli = makeFakeCodex({ marketPreAdded })
    let timedOut = false
    const runCodex = (call) => {
      if (call.args[0] === 'plugin' && call.args[1] === 'list') {
        assert.deepEqual(call.args, ['plugin', 'list', '--marketplace', 'superworker-local', '--json'])
        if (!timedOut) {
          timedOut = true
          return { status: null, error: 'ETIMEDOUT' }
        }
      }
      return cli.runner(call)
    }
    const options = {
      from: artifact, root: iso.root, entryShortcut: writeSampleLinuxEntry(iso), codexHome: iso.codexHome,
      codexExe: 'fake-codex', platform: 'linux', runCodex,
      env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome },
    }
    await assert.rejects(() => installProduct(options), { code: 'registration-pending' })
    const pending = readInstallManifest(iso.root).registration
    assert.match(pending.reason, /ETIMEDOUT/)
    assert.equal(pending.marketplaceOwned, !marketPreAdded)
    const repaired = await installProduct(options)
    assert.equal(repaired.registration.state, 'registered')
    assert.equal(repaired.registration.reason, undefined)
    assert.equal(repaired.registration.marketplaceOwned, !marketPreAdded)
    await uninstallProduct(options)
    assert.equal(cli.state.marketRemoved, !marketPreAdded)
  }
})

test('entry refusals pass through verbatim from the launcher\u2019s own checks (never bypassed)', async () => {
  const iso = makeIso('entry-ref')
  const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
  const common = { from: artifact, root: iso.root, entryExe: process.execPath, codexExe: process.execPath, env, platform: 'linux' }
  const unsupported = await previewInstall({ ...common, entryChain: [process.execPath], desktopLoopbackProxy: true })
  assert.match(unsupported.wouldRefuse.join(' '), /requires a Windows desktop peer/)
  const unsafe = await previewInstall({ ...common, entryChain: [process.execPath, '--proxy-server=redacted.example'] })
  assert.match(unsafe.wouldRefuse.join(' '), /do not put proxy/)
  assert.doesNotMatch(JSON.stringify(unsafe), /redacted\.example/)
  assert.equal(existsSync(iso.root), false)
  // Linux: no standard entry given at all.
  await assert.rejects(
    () => installProduct({ from: artifact, root: iso.root, codexHome: iso.codexHome, codexExe: 'fake-codex', env, platform: 'linux', runCodex: makeFakeCodex().runner }),
    (error) => error.code === 'entry-refused' && /must supply an absolute desktopFilePath/.test(error.message),
  )
  // Linux: a .desktop file without an Exec line names the file.
  const empty = join(iso.base, 'empty.desktop')
  writeFileSync(empty, '[Desktop Entry]\nType=Application\nName=x\n', 'utf8')
  await assert.rejects(
    () => installProduct({ from: artifact, root: iso.root, entryShortcut: empty, codexHome: iso.codexHome, codexExe: 'fake-codex', env, platform: 'linux', runCodex: makeFakeCodex().runner }),
    (error) => error.code === 'entry-refused' && /carries no Exec line/.test(error.message),
  )
  // Custom chain without the desktop executable refuses (the pipe-peer check needs it).
  await assert.rejects(
    () => installProduct({ from: artifact, root: iso.root, entryChain: ['/usr/bin/codex'], codexHome: iso.codexHome, codexExe: 'fake-codex', env, platform: 'linux', runCodex: makeFakeCodex().runner }),
    (error) => error.code === 'entry-refused',
  )
  // A custom chain with the (existing) executable validates and installs (custom chains are
  // first-class on every platform).
  const fake = makeFakeCodex()
  const result = await installProduct({
    from: artifact, root: iso.root, entryChain: [process.execPath, '--started-from-launcher'], entryExe: process.execPath,
    codexHome: iso.codexHome, codexExe: 'fake-codex', env, platform: 'linux', runCodex: fake.runner,
  })
  assert.equal(result.ok, true)
  const config = JSON.parse(readFileSync(join(iso.root, CONFIG_DIR, LAUNCHER_CONFIG_NAME), 'utf8'))
  assert.deepEqual(config.entry.chainCommand, [process.execPath, '--started-from-launcher'])
  assert.equal(config.entry.executablePath, process.execPath)
})

test('a foreign product root refuses install and names the stranger; a corrupt manifest refuses too', async () => {
  const iso = makeIso('foreign')
  const original = writeSampleLinuxEntry(iso)
  mkdirSync(iso.root, { recursive: true })
  writeFileSync(join(iso.root, 'someone-elses.bin'), 'x', 'utf8')
  await assert.rejects(
    () => installProduct({
      from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
      env: { HOME: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: makeFakeCodex().runner,
    }),
    (error) => error.code === 'root-foreign' && /someone-elses\.bin/.test(error.message),
  )
  // A corrupt install manifest is refused with its reason, never silently reinstalled over.
  rmSync(join(iso.root, 'someone-elses.bin'))
  writeFileSync(join(iso.root, MANIFEST_NAME), '{ not json', 'utf8')
  const refused = await recoverInstall({ root: iso.root, env: {}, runCodex: makeFakeCodex().runner })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /install manifest is not valid JSON/)
  await assert.rejects(
    () => installProduct({
      from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
      env: { HOME: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: makeFakeCodex().runner,
    }),
    (error) => /install manifest is not valid JSON/.test(error.message),
  )
})

test('win32 entry shape (fake shell): create/read/match, user-modified kept, scan classification', async () => {
  const iso = makeIso('win32-shape')
  const fake = makeFakeWinShell()
  const fakeCodex = makeFakeCodex()
  const programs = join(iso.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  const taskbar = join(iso.appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar')
  mkdirSync(taskbar, { recursive: true })
  const env = { ...process.env, APPDATA: iso.appData, USERPROFILE: iso.home, LOCALAPPDATA: iso.base }
  const result = await installProduct({
    from: artifact, root: iso.root,
    entryChain: [process.execPath, '--something'], entryExe: process.execPath,
    codexHome: iso.codexHome, codexExe: 'fake-codex', env, platform: 'win32', shell: fake.runner, runCodex: fakeCodex.runner,
  })
  assert.equal(result.ok, true)
  const record = result.entry
  assert.equal(record.kind, 'start-menu')
  assert.match(record.path, /SuperWorker Desktop\.lnk$/)
  assert.equal(record.target.toLowerCase(), join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wscript.exe').toLowerCase())
  assert.match(record.arguments, /open-desktop\.vbs/)
  if (process.platform === 'win32') assert.equal(record.iconLocation, `${process.execPath},0`)
  assert.equal(fake.links.has(record.path.toLowerCase()), true)
  const wrapper = readFileSync(record.wrapper, 'utf8')
  assert.match(wrapper, /sh\.Run "".*desktop-launcher\.mjs.*--config.*--state-root/, 'wrapper must run the packed launcher hidden')

  // Read-back matches while untouched, stops matching after a user edit.
  const platform = win32Platform
  assert.equal(platform.readEntryRecord(record, { env, shell: fake.runner }).matches, true)
  const link = fake.links.get(record.path.toLowerCase())
  fake.links.set(record.path.toLowerCase(), { ...link, target: 'C:\\elsewhere\\x.exe' })
  const modified = platform.readEntryRecord(record, { env, shell: fake.runner })
  assert.equal(modified.exists, true)
  assert.equal(modified.matches, false)

  // Other users' shortcuts referencing this install are found and classified, non-referencing ignored.
  mkdirSync(programs, { recursive: true })
  fake.links.set(join(taskbar, 'SuperWorker Desktop.lnk').toLowerCase(), { path: join(taskbar, 'SuperWorker Desktop.lnk'), target: record.target, arguments: record.arguments, workingDirectory: record.workingDirectory })
  fake.links.set(join(iso.home, 'Desktop', 'my superworker.lnk').toLowerCase(), { path: join(iso.home, 'Desktop', 'my superworker.lnk'), target: record.target, arguments: record.arguments, workingDirectory: record.workingDirectory })
  fake.links.set(join(programs, 'unrelated.lnk').toLowerCase(), { path: join(programs, 'unrelated.lnk'), target: 'C:\\other\\app.exe', arguments: '', workingDirectory: '' })
  const found = platform.scanEntries({ env, root: iso.root, shell: fake.runner })
  const byKind = Object.fromEntries(found.map((entry) => [entry.kind, entry]))
  assert.equal(byKind['taskbar'].path, join(taskbar, 'SuperWorker Desktop.lnk'))
  assert.equal(byKind['user-created'].path, join(iso.home, 'Desktop', 'my superworker.lnk'))
  assert.equal(found.filter((entry) => entry.kind === 'start-menu').length, 1, 'the modified recorded entry still references the root and is reported')

  // Uninstall keeps the user-modified recorded entry, removes nothing of theirs.
  const done = await uninstallProduct({ root: iso.root, env, platform: 'win32', shell: fake.runner, runCodex: fakeCodex.runner })
  assert.equal(done.ok, true)
  assert.equal(done.keptEntries.length, 1)
  assert.equal(fake.links.has(record.path.toLowerCase()), true)
  // A matching recorded entry is removed; pins and desktop copies are left alone.
  const iso2 = makeIso('win32-clean')
  const env2 = { ...process.env, APPDATA: iso2.appData, USERPROFILE: iso2.home, LOCALAPPDATA: iso2.base }
  const fake2 = makeFakeWinShell()
  const fakeCodex2 = makeFakeCodex()
  const installed = await installProduct({
    from: artifact, root: iso2.root, entryChain: [process.execPath, '--x'], entryExe: process.execPath,
    codexHome: iso2.codexHome, codexExe: 'fake-codex', env: env2, platform: 'win32', shell: fake2.runner, runCodex: fakeCodex2.runner,
  })
  // An upgrade of an old shortcut can add its first icon. A subsequent user icon is kept.
  const manifestPath = join(iso2.root, MANIFEST_NAME)
  const legacy = readInstallManifest(iso2.root)
  const link2 = fake2.links.get(installed.entry.path.toLowerCase())
  delete legacy.entries[0].iconLocation
  delete link2.iconLocation
  writeFileSync(manifestPath, JSON.stringify(legacy), 'utf8')
  const upgradeOptions = { root: iso2.root, env: env2, platform: 'win32', shell: fake2.runner, runCodex: fakeCodex2.runner }
  await upgradeProduct({ ...upgradeOptions, from: artifactV2 })
  if (process.platform === 'win32') assert.equal(link2.iconLocation, `${process.execPath},0`)
  link2.iconLocation = 'C:\\custom\\user.ico,0'
  await upgradeProduct({ ...upgradeOptions, from: artifact })
  assert.equal(link2.iconLocation, 'C:\\custom\\user.ico,0')
  const removed = await uninstallProduct({ root: iso2.root, env: env2, platform: 'win32', shell: fake2.runner, runCodex: fakeCodex2.runner })
  assert.equal(removed.ok, true)
  assert.deepEqual(removed.removedEntries, [{ path: installed.entry.path, state: 'removed' }])
  assert.equal(existsSync(installed.entry.path), false, 'the owned shortcut file is gone with the install')
  assert.equal(existsSync(iso2.root), false)
})

test('darwin/linux entry samples: shapes created and removed under a fake user home (sample-shape only, no native desktop)', async () => {
  // macOS: an .app bundle entry with Info.plist and a launch script.
  const iso = makeIso('darwin')
  const bundle = writeSampleDarwinBundle(iso)
  const fake = makeFakeCodex()
  const env = { HOME: iso.home }
  const installed = await installProduct({
    from: artifact, root: iso.root, entryShortcut: bundle, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env, platform: 'darwin', runCodex: fake.runner,
  })
  assert.equal(installed.ok, true)
  const entryPath = installed.entry.path
  assert.equal(installed.entry.kind, 'app-bundle')
  assert.equal(entryPath, join(iso.home, 'Applications', 'SuperWorker Desktop.app'))
  const script = readFileSync(join(entryPath, 'Contents', 'MacOS', 'launch'), 'utf8')
  assert.match(script, /^#!\/bin\/sh/)
  assert.match(script, /desktop-launcher\.mjs" --config "/)
  assert.equal(darwinPlatform.readEntryRecord(installed.entry, { env }).matches, true)
  writeFileSync(join(entryPath, 'Contents', 'MacOS', 'launch'), '#!/bin/sh\nexec /other\n', 'utf8')
  assert.equal(darwinPlatform.readEntryRecord(installed.entry, { env }).matches, false)
  const done = await uninstallProduct({ root: iso.root, env, platform: 'darwin', runCodex: fake.runner })
  assert.equal(done.ok, true)
  assert.equal(done.keptEntries.length, 1, 'the modified recorded bundle is kept, not deleted')
  assert.equal(existsSync(entryPath), true)

  // Linux: the Exec quoting round-trips through the launcher's own parser, including spaces,
  // double quotes and Windows-style backslash paths (the ⑥ fix-2 invariant).
  for (const token of ['/bin/my node', 'C:\\temp\\x', 'a"b', 'plain']) {
    const argv = [token, '--config', 'some path with spaces/x.json']
    const parsed = parseDesktopExec(execLine(argv))
    assert.deepEqual(parsed, argv)
  }
})
