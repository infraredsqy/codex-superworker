/**
 * Fast tier, recovery half: artifact verification parity with scripts/verify.mjs, injected
 * interruptions through the real CLI crash hook, the constructed interrupted-switch states and
 * their in-process recovery, restore of the previous build and the unexplainable-journal
 * refusal. Split from installer.test.mjs so the two files run in parallel; the install/upgrade/
 * uninstall flows themselves live there.
 *
 * The interruption subprocess uses the real installer CLI with SW_INSTALL_CRASH_AFTER (a
 * documented injection hook): the process really dies mid-switch at a known point, and recovery
 * must finish or restore — never leave a half-swapped root.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APP_DIR, JOURNAL_NAME, installProduct, readInstallManifest, recoverInstall, upgradeProduct,
  verifyArtifact,
} from '../../install/install.mjs'
import { INSTALL_CLI, REPO_ROOT, cleanupKept, kept, makeFakeCodex, makeIso, packArtifact, sha256File, writeSampleLinuxEntry } from './helpers/install-fixtures.mjs'

let artifact = null
let artifactV2 = null
let artifactDigest = null
let artifactV2Digest = null
let artifactV2Files = null

before(async () => {
  const good = packArtifact()
  artifact = good.artifact
  const verified = verifyArtifact(artifact)
  assert.equal(verified.ok, true, verified.reason)
  artifactDigest = verified.digest
  // A second build: one byte different (the plugin version), so its digest must differ.
  artifactV2 = mkdtempSync(join(tmpdir(), 'sw-inst-rec-art2-'))
  cpSync(artifact, artifactV2, { recursive: true })
  const pluginPath = join(artifactV2, 'plugin.json')
  const plugin = JSON.parse(readFileSync(pluginPath, 'utf8'))
  plugin.version = '9.8.8-next'
  writeFileSync(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`, 'utf8')
  const v2 = verifyArtifact(artifactV2)
  assert.equal(v2.ok, true, v2.reason)
  artifactV2Digest = v2.digest
  artifactV2Files = v2.files
  assert.notEqual(artifactDigest, artifactV2Digest)
})

after(() => {
  cleanupKept()
  rmSync(artifact, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  rmSync(artifactV2, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
})

test('verifyArtifact: managed tampering and extra files named, in parity with scripts/verify.mjs', async () => {
  // Tampered managed file AND an extra managed file on the same copy: both named by the
  // installer, and the repo's own verifier agrees on both lists.
  const tampered = mkdtempSync(join(tmpdir(), 'sw-inst-tamper-'))
  kept.push(tampered)
  cpSync(artifact, tampered, { recursive: true })
  const victim = join(tampered, 'vendor', 'superworker-core', 'dist', 'index.mjs')
  writeFileSync(victim, `${readFileSync(victim, 'utf8')}\n// tampered\n`, 'utf8')
  writeFileSync(join(tampered, 'skills', 'sw-route', 'STRANGER.md'), 'x', 'utf8')
  const tamperedResult = verifyArtifact(tampered)
  assert.equal(tamperedResult.ok, false)
  assert.match(tamperedResult.reason, /vendor\/superworker-core\/dist\/index\.mjs/)
  assert.match(tamperedResult.reason, /skills\/sw-route\/STRANGER\.md/)
  const parity = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'verify.mjs'), '--root', tampered, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  const parityOut = JSON.parse(parity.stdout)
  assert.equal(parityOut.ok, false)
  assert.deepEqual(parityOut.changed, tamperedResult.managed.changed)
  assert.deepEqual(parityOut.extra, tamperedResult.managed.extra)

  // A directory that is not an artifact at all refuses with the missing entries named.
  const empty = mkdtempSync(join(tmpdir(), 'sw-inst-empty-'))
  kept.push(empty)
  const notArtifact = verifyArtifact(empty)
  assert.equal(notArtifact.ok, false)
  assert.match(notArtifact.reason, /missing required runtime entries/)
})

test('injected interruptions recover: orphan staging cleaned, mid-switch completed, post-switch finalized', async () => {
  // One real subprocess interruption through the CLI crash hook: the journal-written state a
  // killed upgrade leaves behind (the richest one — recovery must complete the switch, refresh
  // the registration, retire the backup it created and clear the journal).
  {
    const step = 'journal'
    const iso = makeIso(`crash-${step}`)
    const original = writeSampleLinuxEntry(iso)
    const fake = makeFakeCodex()
    const env = {
      ...process.env, HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome,
      APPDATA: iso.appData, LOCALAPPDATA: join(iso.home, 'local'), CODEX_HOME: iso.codexHome,
      SW_INSTALL_CRASH_AFTER: step,
    }
    await installProduct({
      from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
      env, platform: 'linux', runCodex: fake.runner,
    })
    // The upgrade subprocess crashes at the injected step (exit 70; no partial success reported).
    const crashed = spawnSync(process.execPath, [INSTALL_CLI, 'upgrade', '--from', artifactV2, '--root', iso.root, '--codex-exe', 'fake-codex', '--json'], { env, encoding: 'utf8', windowsHide: true, timeout: 60000 })
    assert.equal(crashed.status, 70, `expected the injected interruption at ${step} to kill the upgrade process`)
    // The next upgrade recovers to a fully switched v2 root — never a half-swapped one.
    const done = await upgradeProduct({ from: artifactV2, root: iso.root, codexExe: 'fake-codex', env, platform: 'linux', runCodex: fake.runner })
    assert.equal(done.ok, true, JSON.stringify({ step, done }))
    const manifest = readInstallManifest(iso.root)
    assert.equal(manifest.version, '9.8.8-next')
    assert.equal(manifest.artifactDigest, artifactV2Digest)
    assert.equal(manifest.registration.state, 'registered')
    assert.equal(manifest.files['mcp/desktop-binding.json'], sha256File(join(iso.root, APP_DIR, 'mcp', 'desktop-binding.json')))
    assert.equal(existsSync(join(iso.root, JOURNAL_NAME)), false)
    assert.equal(readdirSync(iso.root).filter((name) => name.startsWith('staging-') || name.startsWith('app-backup-')).length, 0, `leftover switch directories after step ${step}`)
    assert.equal(existsSync(join(iso.root, APP_DIR, 'launcher', 'desktop-launcher.mjs')), true)
  }
  // The remaining interrupted switch states are constructed exactly as their crashes leave them
  // (same journal and directory combinations) and recovered in-process:
  // - stage: killed before the journal existed (an orphan staged copy — a complete build of
  //   this plugin, whose content proves it is our staging and is cleaned);
  // - switch-old: interrupted between the two renames (old app moved aside, staging waiting);
  // - switch-new: interrupted after the swap (new build active, backup awaiting cleanup).
  for (const variant of ['stage', 'switch-old', 'switch-new']) {
    const iso = makeIso(`built-${variant}`)
    const original = writeSampleLinuxEntry(iso)
    const fake = makeFakeCodex()
    const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
    await installProduct({
      from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
      env, platform: 'linux', runCodex: fake.runner,
    })
    const previous = readInstallManifest(iso.root)
    if (variant === 'stage') {
      cpSync(artifactV2, join(iso.root, 'staging-orphan'), { recursive: true })
      const recovered = await recoverInstall({ root: iso.root, env, runCodex: fake.runner })
      assert.equal(recovered.ok, true, recovered.reason)
      assert.equal(recovered.action, 'clean')
      assert.deepEqual(recovered.removedStaging, ['staging-orphan'])
      assert.equal(recovered.keptUnowned, undefined)
      assert.equal(readInstallManifest(iso.root).artifactDigest, artifactDigest, 'the installed build is untouched')
      continue
    }
    const stagingName = 'staging-built'
    const backupName = 'app-backup-built'
    cpSync(artifactV2, join(iso.root, stagingName), { recursive: true })
    const local = 'mcp/desktop-binding.json'
    cpSync(join(iso.root, APP_DIR, local), join(iso.root, stagingName, local))
    const target = { ...previous, version: '9.8.8-next', artifactDigest: artifactV2Digest, files: { ...artifactV2Files, [local]: previous.files[local] } }
    renameSync(join(iso.root, APP_DIR), join(iso.root, backupName))
    if (variant === 'switch-new') renameSync(join(iso.root, stagingName), join(iso.root, APP_DIR))
    writeFileSync(join(iso.root, JOURNAL_NAME), JSON.stringify({ plugin: 'codex-superworker', staging: stagingName, backup: backupName, manifest: target, previous }, null, 2), 'utf8')
    if (variant === 'switch-old') {
      const staged = join(iso.root, stagingName, local)
      writeFileSync(staged, '{}')
      const blocked = await recoverInstall({ root: iso.root, env, runCodex: fake.runner })
      assert.equal(blocked.action, 'refused')
      assert.match(blocked.reason, /desktop-binding\.json/)
      assert.equal(existsSync(join(iso.root, APP_DIR)), false)
      cpSync(join(iso.root, backupName, local), staged)
    }
    const recovered = await recoverInstall({ root: iso.root, env, runCodex: fake.runner })
    assert.equal(recovered.ok, true, recovered.reason)
    assert.equal(recovered.action, variant === 'switch-old' ? 'completed-switch' : 'completed-cleanup')
    const manifest = readInstallManifest(iso.root)
    assert.equal(manifest.version, '9.8.8-next')
    assert.equal(manifest.artifactDigest, artifactV2Digest)
    assert.equal(manifest.files[local], sha256File(join(iso.root, APP_DIR, local)))
    assert.equal(existsSync(join(iso.root, JOURNAL_NAME)), false)
    assert.equal(readdirSync(iso.root).filter((name) => name.startsWith('staging-') || name.startsWith('app-backup-')).length, 0, `leftover switch directories after ${variant}`)
    assert.equal(existsSync(join(iso.root, APP_DIR, 'launcher', 'desktop-launcher.mjs')), true)
  }
})

test('recovery restores the previous build when the active tree does not match the journal', async () => {
  const iso = makeIso('restore')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env: { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }, platform: 'linux', runCodex: fake.runner,
  })
  const manifest = readInstallManifest(iso.root)
  // Fabricate a post-switch state where the active app is NOT the journaled build: the only
  // safe reading is restore-from-backup, which must put the recorded previous build back.
  const backupName = 'app-backup-x1'
  cpSync(join(iso.root, APP_DIR), join(iso.root, backupName), { recursive: true })
  writeFileSync(join(iso.root, JOURNAL_NAME), JSON.stringify({
    plugin: 'codex-superworker',
    staging: 'staging-x1',
    backup: backupName,
    manifest: { ...manifest, artifactDigest: 'deadbeef'.repeat(8) },
    previous: manifest,
  }, null, 2), 'utf8')
  const recovered = await recoverInstall({ root: iso.root, env: {}, runCodex: fake.runner })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.action, 'restored-previous')
  const after = readInstallManifest(iso.root)
  assert.equal(after.artifactDigest, manifest.artifactDigest)
  assert.equal(after.version, manifest.version)
  assert.equal(existsSync(join(iso.root, JOURNAL_NAME)), false)
  assert.equal(existsSync(join(iso.root, backupName)), false)
  assert.equal(existsSync(join(iso.root, APP_DIR, 'launcher', 'desktop-launcher.mjs')), true)
})

test('an unexplainable journal state refuses by name instead of guessing', async () => {
  const iso = makeIso('refuse-rec')
  mkdirSync(iso.root, { recursive: true })
  writeFileSync(join(iso.root, JOURNAL_NAME), JSON.stringify({
    plugin: 'codex-superworker', staging: 'staging-q', backup: 'app-backup-q',
    manifest: { artifactDigest: 'x', files: {} }, previous: {},
  }), 'utf8')
  const recovered = await recoverInstall({ root: iso.root, env: {}, runCodex: makeFakeCodex().runner })
  assert.equal(recovered.ok, false)
  assert.match(recovered.reason, /matches no recoverable switch state/)
  // The journal is left for the operator; nothing was guessed away.
  assert.equal(existsSync(join(iso.root, JOURNAL_NAME)), true)
})

test('the CLI --json contract on recover: stdout alone parses as JSON, progress lines go to stderr', async () => {
  // A fabricated interrupted-switch state (journal + backup, no app/staging) recovered through
  // the real CLI: stdout must parse as JSON on its own — the [recover] progress line belongs
  // on stderr, or the packaged guide's "check ok/action in the --json output" contract breaks.
  const iso = makeIso('cli-json')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env, platform: 'linux', runCodex: fake.runner,
  })
  const manifest = readInstallManifest(iso.root)
  const backupName = 'app-backup-json'
  cpSync(join(iso.root, APP_DIR), join(iso.root, backupName), { recursive: true })
  rmSync(join(iso.root, APP_DIR), { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  writeFileSync(join(iso.root, JOURNAL_NAME), JSON.stringify({
    plugin: 'codex-superworker', staging: 'staging-json', backup: backupName, manifest, previous: manifest,
  }), 'utf8')
  const recovered = spawnSync(process.execPath, [INSTALL_CLI, 'recover', '--root', iso.root, '--json'], { env, encoding: 'utf8', windowsHide: true, timeout: 60000 })
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout)
  const parsed = JSON.parse(recovered.stdout) // strict: the old stdout mixed the [recover] line in front
  assert.equal(parsed.ok, true)
  assert.equal(parsed.action, 'restored-previous')
  assert.match(recovered.stderr, /\[recover\] journal found: app=false staging=false backup=true/)
  const after = readInstallManifest(iso.root)
  assert.equal(after.artifactDigest, manifest.artifactDigest)
  assert.equal(existsSync(join(iso.root, JOURNAL_NAME)), false)
  assert.equal(existsSync(join(iso.root, backupName)), false)
  assert.equal(existsSync(join(iso.root, APP_DIR, 'launcher', 'desktop-launcher.mjs')), true)
})

test('recover without a journal deletes a staging-* name only when its content proves it is our staged build', async () => {
  const iso = makeIso('stranger-staging')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
  await installProduct({
    from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex',
    env, platform: 'linux', runCodex: fake.runner,
  })
  // User content that merely carries the switch-name pattern is NOT proven ownership: the old
  // behavior silently deleted any staging-* directory before the stranger gate could name it.
  mkdirSync(join(iso.root, 'staging-user'), { recursive: true })
  writeFileSync(join(iso.root, 'staging-user', 'notes.txt'), 'user content', 'utf8')
  const recovered = await recoverInstall({ root: iso.root, env, runCodex: fake.runner })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.action, 'clean')
  assert.equal(recovered.removedStaging, undefined)
  assert.deepEqual(recovered.keptUnowned, ['staging-user'])
  assert.match(recovered.warning, /staging-user/)
  assert.equal(existsSync(join(iso.root, 'staging-user', 'notes.txt')), true)
  // It is then named by the stranger gate instead of being deleted behind the user's back.
  await assert.rejects(
    () => installProduct({ from: artifact, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex', env, platform: 'linux', runCodex: fake.runner }),
    (error) => error.code === 'root-foreign' && /staging-user/.test(error.message),
  )
  assert.equal(existsSync(join(iso.root, 'staging-user', 'notes.txt')), true)
})
