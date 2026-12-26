/**
 * Isolated tests for Windows one-shot after-exit upgrade and optional shared-entry reopen.
 *
 * Covers the three real-world timings (evidence read-only from field logs, never executed):
 * 1. Exit cleanup survives managed process-tree termination (real `Win32_Process.Create`
 *    detached hidden watcher + real `taskkill /T /F` of parent/substitute desktop tree).
 * 2. Early reopen during exit cleanup (normal-entry / shared-entry / cli-active): preserves the
 *    existing window, reports the current entry clearly, skips upgrade and never launches twice.
 * 3. Reopen-only after upgrade: opens the self-created shared entry exactly once and checks
 *    connection read-only (`shared-service-available` vs `check-desktop`).
 *
 * Plus all safety invariants: duplicate trigger lock, wait timeout, identity mismatch, post-preview
 * file change, unexited original process, stale launcher state, registration pending separation,
 * interrupted switch pointing to `recover`, non-Windows capability boundary, zero-write preview,
 * `--purge-drift` refusal and note sanitization.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  APP_DIR,
  CONFIG_DIR,
  JOURNAL_NAME,
  LAUNCHER_CONFIG_NAME,
  MANIFEST_NAME,
  installProduct,
  previewInstall,
  readInstallManifest,
  recoverInstall,
  verifyArtifact,
} from '../../install/install.mjs'
import {
  buildAfterExitPlan,
  isAfterExitSupported,
  runAfterExitWorker,
  sanitizeNote,
  sha256File,
  startAfterExitWatcher,
  win32SpawnDetachedWatcher,
} from '../../install/after-exit.mjs'
import { INSTALL_CLI, cleanupKept, kept, makeFakeCodex, makeIso, packArtifact, writeSampleLinuxEntry } from './helpers/install-fixtures.mjs'

let artifactV1 = null
let artifactV2 = null
let v1Digest = null
let v2Digest = null

function makeFakeWinShell() {
  const links = new Map()
  const quoted = (command) => [...command.matchAll(/'((?:[^']|'')*)'/g)].map((match) => match[1].replace(/''/g, "'"))
  const runner = (command) => {
    if (command.includes('$sc.Save()')) {
      const [entryPath, target, args, wd] = quoted(command)
      const link = { path: entryPath, target, arguments: args, workingDirectory: wd }
      links.set(entryPath.toLowerCase(), link)
      mkdirSync(join(entryPath, '..'), { recursive: true })
      writeFileSync(entryPath, JSON.stringify(link), 'utf8')
      return { status: 0, stdout: JSON.stringify(link), stderr: '' }
    }
    if (command.includes('Get-ChildItem')) {
      const dirs = quoted(command).map((dir) => `${dir.toLowerCase()}\\`)
      const found = [...links.values()].filter((link) => dirs.some((dir) => link.path.toLowerCase().startsWith(dir)))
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

/**
 * Create an isolated Windows-shaped v1 installation using `chainCommand` (no real COM or Codex).
 */
async function setupWinInstall(label, { artifact = artifactV1 } = {}) {
  const iso = makeIso(label)
  const fake = makeFakeCodex()
  const shell = makeFakeWinShell()
  const desktopExe = join(iso.base, 'fake-desktop.exe')
  writeFileSync(desktopExe, 'fake-desktop-exe', 'utf8')
  const env = {
    ...process.env,
    HOME: iso.home,
    USERPROFILE: iso.home,
    APPDATA: iso.appData,
    LOCALAPPDATA: join(iso.home, 'local'),
    CODEX_HOME: iso.codexHome,
  }
  const installed = await installProduct({
    from: artifact,
    root: iso.root,
    entryChain: [desktopExe],
    entryExe: desktopExe,
    codexHome: iso.codexHome,
    codexExe: 'fake-codex',
    env,
    platform: 'win32',
    shell: shell.runner,
    runCodex: fake.runner,
  })
  const stateDir = join(iso.base, 'after-exit-state')
  return { iso, fake, shell, desktopExe, env, installed, stateDir }
}

/**
 * Run the real `previewInstall`, filtering only the `fake-codex --version` refusal caused by the
 * test double not being an OS binary (all artifact, rootState, entry and drift checks stay real).
 */
async function fakePreviewInstall(opts) {
  const preview = await previewInstall(opts)
  if (String(opts.codexExe ?? '').endsWith('fake-codex')) {
    preview.wouldRefuse = preview.wouldRefuse.filter((r) => r !== 'could not verify the configured Codex CLI version; check --codex-exe')
    preview.codex.version = 'codex-cli 9.9.9-fake'
  }
  return preview
}

/** Clean seams returning a healthy desktop identity that exits cleanly. */
function makeBaseSeams(ctx, overrides = {}) {
  const noopSleep = async () => {}
  const previewFn = async (opts) => fakePreviewInstall({ ...opts, shell: ctx.shell.runner })
  return {
    platform: 'win32',
    env: ctx.env,
    shell: ctx.shell.runner,
    runCodex: ctx.fake.runner,
    previewInstall: previewFn,
    inspectDesktop: () => ({ ok: true, alive: true, info: { pid: 4242, startTimeTicks: '134427312063573161', executablePath: ctx.desktopExe } }),
    waitForExit: async () => ({ ok: true, exited: true }),
    inspectActive: () => ({ kind: 'none', active: false, originalStillAlive: false }),
    openSharedEntry: () => {},
    waitForLaunchRecord: async () => ({ ok: true, state: 'open' }),
    runDiagnostic: ({ diagOut }) => ({ ok: true, connection: 'shared-service-available', connectionStatus: 'shared-service-available', diagOut }),
    sleep: noopSleep,
    ...overrides,
  }
}

async function makePlan(ctx, overrides = {}) {
  return buildAfterExitPlan({
    from: artifactV2,
    root: ctx.iso.root,
    entryChain: [ctx.desktopExe],
    entryExe: ctx.desktopExe,
    codexExe: 'fake-codex',
    codexHome: ctx.iso.codexHome,
    desktopPid: 4242,
    desktopStart: '134427312063573161',
    desktopExe: ctx.desktopExe,
    stateDir: ctx.stateDir,
    waitTimeoutMs: 5000,
    cleanupTimeoutMs: 120,
    connectTimeoutMs: 500,
    pollIntervalMs: 15,
    env: ctx.env,
    platform: 'win32',
    shell: ctx.shell.runner,
    previewFn: fakePreviewInstall,
    ...overrides,
  })
}

before(() => {
  const packed = packArtifact()
  artifactV1 = packed.artifact
  v1Digest = verifyArtifact(artifactV1).digest
  artifactV2 = mkdtempSync(join(tmpdir(), 'sw-ae-art2-'))
  cpSync(artifactV1, artifactV2, { recursive: true })
  const pluginPath = join(artifactV2, 'plugin.json')
  const plugin = JSON.parse(readFileSync(pluginPath, 'utf8'))
  plugin.version = '9.8.9-after-exit'
  writeFileSync(pluginPath, `${JSON.stringify(plugin, null, 2)}\n`, 'utf8')
  v2Digest = verifyArtifact(artifactV2).digest
  assert.notEqual(v1Digest, v2Digest)
})

after(() => {
  cleanupKept()
  rmSync(artifactV1, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  rmSync(artifactV2, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
})

test('timing 1 (real Windows detached watcher): survives managed process-tree kill and finishes upgrade', { skip: process.platform !== 'win32' }, async () => {
  const ctx = await setupWinInstall('ae-detached')
  // Spawn a managed parent process that spawns a substitute desktop child process.
  const parentReady = join(ctx.iso.base, 'parent-ready.json')
  const parentScript = join(ctx.iso.base, 'managed-parent.mjs')
  const fakeDesktopScript = join(ctx.iso.base, 'fake-desktop.mjs')
  writeFileSync(fakeDesktopScript, 'setTimeout(() => {}, 60000);\n', 'utf8')
  writeFileSync(parentScript, [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    `const child = spawn(process.execPath, [${JSON.stringify(fakeDesktopScript)}], { windowsHide: true, stdio: 'ignore' })`,
    `writeFileSync(${JSON.stringify(parentReady)}, JSON.stringify({ parentPid: process.pid, desktopPid: child.pid }), 'utf8')`,
    'setTimeout(() => {}, 60000)',
  ].join('\n'), 'utf8')
  const parent = spawn(process.execPath, [parentScript], { windowsHide: true, stdio: 'ignore' })

  let watcherPid = null
  let parentPid = null
  try {
    // Wait briefly for substitute desktop to start and read its real StartTime.ToFileTimeUtc().
    const readyDeadline = Date.now() + 8000
    while (!existsSync(parentReady) && Date.now() < readyDeadline) await new Promise((r) => setTimeout(r, 50))
    assert.equal(existsSync(parentReady), true, 'managed parent did not report substitute desktop pid')
    const ready = JSON.parse(readFileSync(parentReady, 'utf8'))
    parentPid = ready.parentPid
    const desktopPid = ready.desktopPid
    const startRes = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', `$p = [Diagnostics.Process]::GetProcessById(${desktopPid}); [Console]::Write([string]$p.StartTime.ToFileTimeUtc())`], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    assert.equal(startRes.status, 0, startRes.stderr)
    const startTicks = startRes.stdout.trim()

    // Prepare an isolated watcher driver script (invoked via REAL win32SpawnDetachedWatcher) that
    // runs the REAL runAfterExitWorker + REAL win32WaitForDesktopExit + REAL upgradeProduct while
    // substituting only Codex CLI and the COM shortcut check.
    const plan = await makePlan(ctx, {
      desktopPid,
      desktopStart: startTicks,
      desktopExe: process.execPath,
      entryExe: process.execPath,
      entryChain: [process.execPath],
      waitTimeoutMs: 15000,
      cleanupTimeoutMs: 5000,
    })
    mkdirSync(ctx.stateDir, { recursive: true })
    writeFileSync(plan.paths.planFile, JSON.stringify(plan, null, 2), 'utf8')
    const afterExitUrl = pathToFileURL(join(process.cwd(), 'install', 'after-exit.mjs')).href
    const fixturesUrl = pathToFileURL(join(process.cwd(), 'tests', 'install', 'helpers', 'install-fixtures.mjs')).href
    const installUrl = pathToFileURL(join(process.cwd(), 'install', 'install.mjs')).href
    const driverPath = join(ctx.iso.base, 'detached-driver.mjs')
    writeFileSync(driverPath, [
      "import { readFileSync } from 'node:fs'",
      `import { runAfterExitWorker } from ${JSON.stringify(afterExitUrl)}`,
      `import { makeFakeCodex } from ${JSON.stringify(fixturesUrl)}`,
      `import { previewInstall } from ${JSON.stringify(installUrl)}`,
      'const plan = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--plan") + 1], "utf8"))',
      'const fake = makeFakeCodex()',
      `const links = ${JSON.stringify([...ctx.shell.links.values()])}`,
      'const shell = (cmd) => cmd.includes("Get-ChildItem") ? { status: 0, stdout: JSON.stringify(links), stderr: "" } : { status: 0, stdout: "[]", stderr: "" }',
      'const previewFn = async (o) => {',
      '  const p = await previewInstall({ ...o, shell })',
      '  if (String(o.codexExe ?? "").endsWith("fake-codex")) {',
      '    p.wouldRefuse = p.wouldRefuse.filter((r) => r !== "could not verify the configured Codex CLI version; check --codex-exe")',
      '    p.codex.version = "codex-cli 9.9.9-fake"',
      '  }',
      '  return p',
      '}',
      'const res = await runAfterExitWorker(plan, { seams: {',
      '  platform: "win32",',
      `  env: { ...process.env, HOME: ${JSON.stringify(ctx.iso.home)}, USERPROFILE: ${JSON.stringify(ctx.iso.home)}, APPDATA: ${JSON.stringify(ctx.iso.appData)}, LOCALAPPDATA: ${JSON.stringify(join(ctx.iso.home, 'local'))}, CODEX_HOME: ${JSON.stringify(ctx.iso.codexHome)} },`,
      '  shell,',
      '  runCodex: fake.runner,',
      '  previewInstall: previewFn,',
      '  inspectActive: () => ({ kind: "none", active: false, originalStillAlive: false }),',
      '  verifyRegistration: () => ({ ok: true, version: plan.targetVersion }),',
      '} })',
      'process.exitCode = res.state === "completed" ? 0 : 1',
    ].join('\n'), 'utf8')

    const launched = win32SpawnDetachedWatcher({ scriptPath: driverPath, planFile: plan.paths.planFile, cwd: ctx.stateDir })
    watcherPid = launched.pid
    assert.ok(watcherPid > 0)
    assert.equal(launched.mechanism, 'Win32_Process.Create')

    // Wait for watcher to acquire lock and enter waiting-for-exit.
    const waitLock = Date.now() + 10000
    while (!existsSync(plan.paths.statusFile) && Date.now() < waitLock) await new Promise((r) => setTimeout(r, 80))
    assert.equal(existsSync(plan.paths.statusFile), true, 'detached watcher did not write waiting status')
    const initialStatus = JSON.parse(readFileSync(plan.paths.statusFile, 'utf8'))
    assert.equal(initialStatus.state, 'waiting-for-exit', JSON.stringify(initialStatus))

    // Kill the entire managed parent + substitute desktop process tree!
    const kill = spawnSync('taskkill', ['/PID', String(parentPid), '/T', '/F'], { windowsHide: true, timeout: 10000 })
    assert.equal(kill.status, 0, 'failed to terminate substitute managed tree')

    // Verify detached watcher SURVIVED and completed the upgrade v1 -> v2!
    const doneDeadline = Date.now() + 25000
    let status = null
    while (Date.now() < doneDeadline) {
      try {
        status = JSON.parse(readFileSync(plan.paths.statusFile, 'utf8'))
        if (['completed', 'stopped', 'expired', 'already-running'].includes(status.state)) break
      } catch { /* transient read during rename */ }
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.equal(status?.state, 'completed', JSON.stringify(status))
    assert.equal(status.outcomes.install, 'upgraded')
    assert.equal(status.outcomes.registration, 'registered')
    assert.equal(status.outcomes.reopen, 'skipped')
    const manifest = readInstallManifest(ctx.iso.root)
    assert.equal(manifest.version, '9.8.9-after-exit')
    assert.equal(manifest.artifactDigest, v2Digest)
  } finally {
    if (parentPid) { try { spawnSync('taskkill', ['/PID', String(parentPid), '/T', '/F'], { windowsHide: true, timeout: 5000 }) } catch { /* already gone */ } }
    try { parent.kill() } catch { /* already gone */ }
  }
})

test('timing 2 (early reopen during exit cleanup): preserves window, reports current entry, skips upgrade', async () => {
  for (const kind of ['normal-entry', 'shared-entry', 'cli-active']) {
    const ctx = await setupWinInstall(`ae-${kind}`)
    const plan = await makePlan(ctx, { reopenShared: true })
    let openCount = 0
    let upgradeCount = 0
    const res = await runAfterExitWorker(plan, {
      seams: makeBaseSeams(ctx, {
        inspectActive: () => ({ kind, active: true, originalStillAlive: false }),
        openSharedEntry: () => { openCount += 1 },
        upgradeProduct: async () => { upgradeCount += 1; return { ok: true } },
      }),
    })
    assert.equal(res.state, 'already-running', kind)
    assert.equal(res.currentEntry, kind)
    assert.equal(res.outcomes.install, 'skipped')
    assert.equal(res.outcomes.reopen, 'already-running')
    assert.equal(res.outcomes.connection, 'skipped')
    assert.equal(openCount, 0, `must not reopen when ${kind} is active`)
    assert.equal(upgradeCount, 0, `must not upgrade when ${kind} is active`)
    assert.equal(readInstallManifest(ctx.iso.root).artifactDigest, v1Digest)
  }
})

test('timing 3 (reopen-only after upgrade): opens shared entry once and verifies connection read-only', async () => {
  const ctx = await setupWinInstall('ae-reopen-only', { artifact: artifactV2 })
  const plan = await makePlan(ctx, { reopenOnly: true, reopenShared: true })
  let openCount = 0
  const res = await runAfterExitWorker(plan, {
    seams: makeBaseSeams(ctx, {
      openSharedEntry: (entryPath) => {
        openCount += 1
        assert.equal(entryPath, plan.sharedEntryPath)
      },
    }),
  })
  assert.equal(res.state, 'shared-connected')
  assert.equal(res.outcomes.install, 'already-current')
  assert.equal(res.outcomes.registration, 'registered')
  assert.equal(res.outcomes.reopen, 'opened-once')
  assert.equal(res.outcomes.connection, 'shared-service-available')
  assert.equal(openCount, 1)

  // When diagnostic does NOT confirm shared-service-available, report check-desktop and never retry opening.
  const ctx2 = await setupWinInstall('ae-reopen-check', { artifact: artifactV2 })
  const plan2 = await makePlan(ctx2, { reopenOnly: true, reopenShared: true })
  let openCount2 = 0
  const res2 = await runAfterExitWorker(plan2, {
    seams: makeBaseSeams(ctx2, {
      openSharedEntry: () => { openCount2 += 1 },
      runDiagnostic: ({ diagOut }) => ({ ok: true, connection: 'check-desktop', connectionStatus: 'desktop-not-open', diagOut }),
    }),
  })
  assert.equal(res2.state, 'check-desktop')
  assert.equal(res2.outcomes.reopen, 'opened-once')
  assert.equal(res2.outcomes.connection, 'check-desktop')
  assert.equal(openCount2, 1, 'must open shared entry only once even when check fails')
})

test('upgrade-and-reopen happy path separates install, registration, reopen and connection outcomes', async () => {
  const ctx = await setupWinInstall('ae-full-reopen')
  const plan = await makePlan(ctx, { reopenShared: true })
  let openCount = 0
  const res = await runAfterExitWorker(plan, {
    seams: makeBaseSeams(ctx, {
      openSharedEntry: () => { openCount += 1 },
      verifyRegistration: () => ({ ok: true, version: '9.8.9-after-exit' }),
    }),
  })
  assert.equal(res.state, 'completed', res.note)
  assert.deepEqual(res.outcomes, {
    install: 'upgraded',
    registration: 'registered',
    reopen: 'opened-once',
    connection: 'shared-service-available',
  })
  assert.equal(openCount, 1)
  const states = res.events.map((e) => e.state)
  assert.deepEqual(states, ['waiting-for-exit', 'waiting-for-processes', 'upgrading', 'opening-shared-entry', 'verifying-connection', 'completed'])
  assert.equal(readInstallManifest(ctx.iso.root).artifactDigest, v2Digest)
})

test('duplicate trigger refuses cleanly and switches at most once', async () => {
  const ctx = await setupWinInstall('ae-dup')
  const plan = await makePlan(ctx)
  const seams = makeBaseSeams(ctx, { verifyRegistration: () => ({ ok: true, version: '9.8.9-after-exit' }) })
  const first = await runAfterExitWorker(plan, { seams })
  assert.equal(first.state, 'completed')
  assert.equal(existsSync(plan.paths.lockFile), true)

  // Second run sees existing lock file and refuses without touching lock or re-running upgrade.
  const lockBefore = readFileSync(plan.paths.lockFile, 'utf8')
  const second = await runAfterExitWorker(plan, { seams })
  assert.equal(second.state, 'stopped')
  assert.match(second.note, /duplicate trigger/i)
  assert.equal(readFileSync(plan.paths.lockFile, 'utf8'), lockBefore)

  await assert.rejects(
    () => startAfterExitWatcher(plan, { spawnWatcher: () => { throw new Error('must not spawn') }, seams }),
    (err) => err.code === 'duplicate-trigger',
  )
})

test('safety refusals: timeout, identity change, file change after preview, unexited desktop, stale state', async () => {
  // Timeout -> expired
  {
    const ctx = await setupWinInstall('ae-timeout')
    const plan = await makePlan(ctx, { reopenShared: true })
    const res = await runAfterExitWorker(plan, { seams: makeBaseSeams(ctx, { waitForExit: async () => ({ ok: true, exited: false }) }) })
    assert.equal(res.state, 'expired')
    assert.equal(readInstallManifest(ctx.iso.root).artifactDigest, v1Digest)
  }
  // Identity change -> stopped
  {
    const ctx = await setupWinInstall('ae-identity')
    const plan = await makePlan(ctx)
    const res = await runAfterExitWorker(plan, { seams: makeBaseSeams(ctx, { inspectDesktop: () => ({ ok: false, reason: 'desktop identity changed' }) }) })
    assert.equal(res.state, 'stopped')
    assert.match(res.note, /identity changed/i)
    assert.equal(readInstallManifest(ctx.iso.root).artifactDigest, v1Digest)
  }
  // Reviewed file changed after preview -> stopped
  {
    const ctx = await setupWinInstall('ae-file-drift')
    const plan = await makePlan(ctx)
    const cfgPath = join(ctx.iso.root, CONFIG_DIR, LAUNCHER_CONFIG_NAME)
    writeFileSync(cfgPath, `${readFileSync(cfgPath, 'utf8')}\n`, 'utf8')
    const res = await runAfterExitWorker(plan, { seams: makeBaseSeams(ctx) })
    assert.equal(res.state, 'stopped')
    assert.match(res.note, /reviewed file changed/i)
    assert.equal(readInstallManifest(ctx.iso.root).artifactDigest, v1Digest)
  }
  // Original desktop did not finish exiting -> stopped (not misclassified as already-running)
  {
    const ctx = await setupWinInstall('ae-not-exited')
    const plan = await makePlan(ctx)
    const res = await runAfterExitWorker(plan, { seams: makeBaseSeams(ctx, { inspectActive: () => ({ kind: 'normal-entry', active: true, originalStillAlive: true }) }) })
    assert.equal(res.state, 'stopped')
    assert.match(res.note, /did not finish exiting/i)
  }
  // Stale lock/pointer with no live launcher -> stopped (never deletes state files)
  {
    const ctx = await setupWinInstall('ae-stale')
    const plan = await makePlan(ctx)
    const res = await runAfterExitWorker(plan, { seams: makeBaseSeams(ctx, { inspectActive: () => ({ kind: 'stale-state', active: true, originalStillAlive: false, hasLock: true }) }) })
    assert.equal(res.state, 'stopped')
    assert.match(res.note, /launcher lock or launch pointer remained/i)
  }
})

test('registration failure and switch interruption stay separable and point to recovery', async () => {
  // Registration pending: install succeeded, registration pending, reopen skipped.
  {
    const ctx = await setupWinInstall('ae-reg-pending')
    const plan = await makePlan(ctx, { reopenShared: true })
    let openCount = 0
    const res = await runAfterExitWorker(plan, {
      seams: makeBaseSeams(ctx, {
        runCodex: ({ args }) => {
          if (args[0] === '--version') return { status: 0, stdout: 'codex-cli 9.9.9-fake', stderr: '' }
          if (args[0] === 'plugin' && args[1] === 'add') return { status: 1, stdout: '', stderr: 'simulated add failure' }
          return ctx.fake.runner({ exe: 'fake-codex', args, env: ctx.env })
        },
        openSharedEntry: () => { openCount += 1 },
      }),
    })
    assert.equal(res.state, 'stopped')
    assert.equal(res.outcomes.install, 'upgraded')
    assert.equal(res.outcomes.registration, 'pending')
    assert.equal(res.outcomes.reopen, 'skipped')
    assert.equal(res.outcomes.connection, 'skipped')
    assert.equal(openCount, 0)
    assert.match(res.recovery, /install/)
  }
  // Interrupted switch (journal left behind): stops and points to `recover`, which completes it.
  {
    const ctx = await setupWinInstall('ae-interrupted')
    const plan = await makePlan(ctx, { reopenShared: true })
    const res = await runAfterExitWorker(plan, {
      seams: makeBaseSeams(ctx, {
        upgradeProduct: async () => {
          const manifest = readInstallManifest(ctx.iso.root)
          cpSync(artifactV2, join(ctx.iso.root, 'staging-ae'), { recursive: true })
          const local = 'mcp/desktop-binding.json'
          cpSync(join(ctx.iso.root, APP_DIR, local), join(ctx.iso.root, 'staging-ae', local))
          const v2 = verifyArtifact(artifactV2)
          const target = { ...manifest, version: v2.version, artifactDigest: v2.digest, files: { ...v2.files, [local]: sha256File(join(ctx.iso.root, APP_DIR, local)).toLowerCase() } }
          writeFileSync(join(ctx.iso.root, JOURNAL_NAME), JSON.stringify({ plugin: 'codex-superworker', staging: 'staging-ae', backup: 'app-backup-ae', manifest: target, previous: manifest }, null, 2), 'utf8')
          throw new Error('simulated crash mid-switch')
        },
      }),
    })
    assert.equal(res.state, 'stopped')
    assert.equal(res.outcomes.install, 'failed')
    assert.equal(res.outcomes.reopen, 'skipped')
    assert.match(res.recovery, /recover/)
    const recovered = await recoverInstall({ root: ctx.iso.root, env: ctx.env, runCodex: ctx.fake.runner })
    assert.equal(recovered.ok, true)
    assert.equal(recovered.action, 'completed-switch')
    assert.equal(readInstallManifest(ctx.iso.root).artifactDigest, v2Digest)
  }
})

test('platform boundary, CLI guardrails and secret redaction', async () => {
  assert.equal(isAfterExitSupported('win32'), true)
  assert.equal(isAfterExitSupported('darwin'), false)
  assert.equal(isAfterExitSupported('linux'), false)

  const iso = makeIso('ae-boundary')
  const original = writeSampleLinuxEntry(iso)
  const fake = makeFakeCodex()
  const env = { HOME: iso.home, USERPROFILE: iso.home, XDG_DATA_HOME: iso.dataHome }
  await installProduct({ from: artifactV1, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex', env, platform: 'linux', runCodex: fake.runner })
  await assert.rejects(
    () => buildAfterExitPlan({ from: artifactV2, root: iso.root, entryShortcut: original, codexHome: iso.codexHome, codexExe: 'fake-codex', desktopPid: 1, desktopStart: '134427312063573161', desktopExe: '/bin/fake', env, platform: 'linux' }),
    (err) => err.code === 'after-exit-unsupported' && /Windows/i.test(err.message),
  )

  // CLI rejects --purge-drift with --after-exit and --reopen-shared without --after-exit.
  const purge = spawnSync(process.execPath, [INSTALL_CLI, 'upgrade', '--after-exit', '--purge-drift'], { encoding: 'utf8', windowsHide: true })
  assert.equal(purge.status, 2)
  assert.match(purge.stderr, /--purge-drift cannot be combined/)

  const orphan = spawnSync(process.execPath, [INSTALL_CLI, 'upgrade', '--reopen-shared'], { encoding: 'utf8', windowsHide: true })
  assert.equal(orphan.status, 2)
  assert.match(orphan.stderr, /require --after-exit/)

  // Sanitization strips credentials and proxy URLs.
  const cleaned = sanitizeNote('failed with https://user:secretpass@127.0.0.1:8080 token=abc123 HTTPS_PROXY=http://127.0.0.1:7890')
  assert.equal(cleaned.includes('secretpass'), false)
  assert.equal(cleaned.includes('abc123'), false)
  assert.equal(cleaned.includes('7890'), false)
})
