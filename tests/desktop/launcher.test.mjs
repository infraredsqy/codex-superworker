/**
 * Fast tier for the desktop launcher: the state machine, the single-instance lock, the
 * launch-record/plugin gate and the environment hygiene rules — in-process, with a fake
 * platform adapter and a fake identity connection. No Codex executable, no named pipe, no
 * window, milliseconds per case. The real end-to-end path (compiled Windows bridge, real
 * app-server identity, dispatch, recycle) is covered by launcher-lab.test.mjs.
 *
 * Isolation: launcher state roots are created under the product's own default root (outside
 * the system temp dir — the same placement the real service requires) and removed per test.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { DesktopLauncher, POINTER_NAME, RECORD_NAME, LOCK_NAME } from '../../launcher/desktop-launcher.mjs'
import {
  describeLaunch, dispatchAvailability, epochChanged, inspectInstalledLaunch, readDesktopBinding, readLaunchEpoch, readLaunchPointer,
  readLaunchRecord, verifySameLaunch,
} from '../../launcher/plugin-link.mjs'
import { acquireLock } from '../../launcher/lock.mjs'
import {
  buildLaunchChildEnv, buildServiceChildEnv, guardPrivatePath, initialLaunchRecord,
  newLaunchId, probeExeVersion, serializeRecord, serviceCommand,
} from '../../launcher/platforms/common.mjs'
import {
  resolveDesktopProcess, loopbackProxyEnv, createLaunchDir as win32CreateLaunchDir, locateEntry as win32LocateEntry,
  openBridge as win32OpenBridge, splitQuotedArgs, watchHelperReady as win32WatchHelperReady,
} from '../../launcher/platforms/win32.mjs'
import { parseDesktopEntryFile, parseDesktopExec } from '../../launcher/platforms/posix.mjs'
import { locateEntry as darwinLocate, buildLaunchChain as darwinChain } from '../../launcher/platforms/darwin.mjs'
import { locateEntry as linuxLocate } from '../../launcher/platforms/linux.mjs'

/** Product-shaped base outside the system temp dir (the placement the real service demands). */
function labBase() {
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? homedir(), 'superworker-desktop')
  return process.env.XDG_RUNTIME_DIR ?? join(homedir(), '.local', 'state', 'superworker-desktop')
}

function makeRoot(label) {
  // Short prefix so the guarded socket path stays under the probed 88-byte AF_UNIX bound.
  mkdirSync(labBase(), { recursive: true })
  const root = mkdtempSync(join(labBase(), `${label.slice(0, 4)}-`))
  return root
}

async function until(predicate, { timeoutMs = 4000, what = 'condition' } = {}) {
  const startedAt = Date.now()
  for (;;) {
    if (await predicate()) return
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolvePace) => setTimeout(resolvePace, 10))
  }
}

function makeShared() {
  return { bridge: null, chains: [], serviceChildren: [], serviceArgs: [], servicePid: null, chainEnv: null }
}

function makeFakePlatform(shared) {
  return {
    id: 'fake',
    chainIsDesktop: true,
    createLaunchDir: (base, launchId) => {
      const dir = join(base, `l-${launchId.slice(0, 8)}`)
      mkdirSync(dir, { recursive: true })
      return dir
    },
    locateEntry: (config) => ({ ok: true, executablePath: process.execPath, chainCommand: [...config.entry.chainCommand], workingDirectory: null }),
    buildLaunchChain: ({ entry, env }) => {
      shared.chainEnv = env
      return { command: entry.chainCommand, workingDirectory: null, env }
    },
    spawnChain: ({ command, env }) => {
      const child = spawn(command[0], command.slice(1), { stdio: 'ignore', windowsHide: true, env })
      shared.chains.push(child)
      return { child, stderrTail: () => '' }
    },
    openBridge: async ({ onEvent }) => {
      const bridge = {
        kind: 'fake',
        desktopUrl: 'ws+unix://fake/bridge:/rpc',
        child: { pid: null },
        commands: [],
        disposed: false,
        command(line) {
          bridge.commands.push(line)
          if (line === 'enable-backend') setImmediate(() => onEvent('connected 4242'))
        },
        dispose() { bridge.disposed = true },
        emit(line) { onEvent(line) },
      }
      shared.bridge = bridge
      return bridge
    },
    spawnService: ({ exe, args, env }) => {
      shared.serviceArgs.push({ exe, args, env })
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', windowsHide: true })
      shared.serviceChildren.push(child)
      shared.servicePid = child.pid
      return { child, stderrTail: () => '' }
    },
    killTree(child) { try { child.kill() } catch { /* already gone */ } },
  }
}

function makeFakeConnect(shared) {
  return {
    async createProxyTransport() { return { kind: 'fake', shared: false, close() {} } },
    async connectDesktopSession() {
      return {
        call: async (method) => (method === 'server/diagnostics' ? { process: { id: shared.servicePid } } : {}),
        close() {},
      }
    },
  }
}

const ALIVE_CHAIN = [process.execPath, '-e', 'setInterval(() => {}, 1 << 30)']
const EXITING_CHAIN = [process.execPath, '-e', 'process.exit(0)']

function makeLauncher(root, { shared = makeShared(), config = {}, chain = ALIVE_CHAIN } = {}) {
  mkdirSync(join(root, 'home'), { recursive: true })
  return new DesktopLauncher({
    stateRoot: root,
    doorsDir: join(root, 'doors'),
    config: {
      codexHome: join(root, 'home'),
      entry: { executablePath: process.execPath, chainCommand: chain },
      service: { exe: process.execPath },
      ...config,
    },
    platform: makeFakePlatform(shared),
    connect: makeFakeConnect(shared),
  })
}

function cleanupRoot(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
}

test('single-instance lock: atomic create, live duplicate refusal, stale takeover, foreign untouched', async () => {
  const root = makeRoot('lock')
  const lockPath = join(root, LOCK_NAME)
  try {
    const first = acquireLock(lockPath, { executablePath: process.execPath, launchId: 'a' })
    assert.equal(first.ok, true)
    assert.equal(first.state, 'created')
    const second = acquireLock(lockPath, { executablePath: process.execPath, launchId: 'b' })
    assert.equal(second.ok, false)
    assert.equal(second.code, 'duplicate')
    assert.equal(second.holderPid, process.pid)
    first.release()

    // Stale: a record whose pid provably exited is taken over atomically.
    const gone = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true })
    await once(gone, 'exit')
    writeFileSync(lockPath, JSON.stringify({ kind: 'superworker-desktop-launcher', pid: gone.pid, executablePath: process.execPath, launchId: 'dead' }), 'utf8')
    const takeover = acquireLock(lockPath, { executablePath: process.execPath, launchId: 'c' })
    assert.equal(takeover.ok, true)
    assert.equal(takeover.state, 'taken-over')
    takeover.release()

    // Foreign content under the lock name is never deleted or rewritten.
    writeFileSync(lockPath, 'not a launcher', 'utf8')
    const foreign = acquireLock(lockPath, { executablePath: process.execPath, launchId: 'd' })
    assert.equal(foreign.ok, false)
    assert.equal(foreign.code, 'foreign')
    assert.equal(readFileSync(lockPath, 'utf8'), 'not a launcher')
  } finally {
    cleanupRoot(root)
  }
})

test('single-instance lock: an empty lock file is the create->write race, never foreign', async () => {
  const root = makeRoot('lockwin')
  const lockPath = join(root, LOCK_NAME)
  try {
    // Zero bytes is exactly what a concurrent acquirer sees inside the winner's
    // open('wx')->writeSync window; it must read as contention, not as a foreign file.
    writeFileSync(lockPath, '', 'utf8')
    const empty = acquireLock(lockPath, { executablePath: process.execPath, launchId: 'empty' })
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'contended')
    assert.match(empty.reason, /empty/, 'the refusal names the lock as still being established')
    assert.equal(readFileSync(lockPath, 'utf8'), '', 'an empty lock file is never deleted or rewritten')

    // The same window resolving mid-acquisition is re-read as the holder's record. The record
    // carries the test process's own pid (interpolated here, still alive for the whole call),
    // so liveness classifies it as a duplicate — deterministic, unlike a filler's short life.
    const filler = spawn(process.execPath, ['-e', [
      "const fs = require('node:fs')",
      `const record = ${JSON.stringify(JSON.stringify({ kind: 'superworker-desktop-launcher', pid: process.pid, executablePath: process.execPath, launchId: 'race' }))}`,
      `const timer = setInterval(() => { fs.writeFileSync(${JSON.stringify(lockPath)}, record, 'utf8'); clearInterval(timer) }, 20)`,
    ].join('\n')], { stdio: 'ignore', windowsHide: true })
    try {
      const raced = acquireLock(lockPath, { executablePath: process.execPath, launchId: 'race', maxAttempts: 20 })
      assert.equal(raced.ok, false)
      assert.equal(raced.code, 'duplicate', 'the retry re-reads the established record instead of refusing')
      assert.equal(raced.holderPid, process.pid)
    } finally {
      if (filler.exitCode === null && filler.signalCode === null) { filler.kill(); await once(filler, 'exit') }
    }
  } finally {
    cleanupRoot(root)
  }
})

test('launch child environments: per-tree connection parameter only, global scope untouched', () => {
  const baseEnv = { ...process.env, SW_MARK: '1', CODEX_MARK: '1', OPENAI_MARK: '1', PLUGIN_MARK: '1', CHATGPT_MARK: '1', ELECTRON_MARK: '1', NODE_OPTIONS: '--x', HTTP_PROXY: 'http://127.0.0.1:9' }
  const chainEnv = buildLaunchChildEnv({ wsUrl: 'ws+unix://fake:/rpc', baseEnv })
  assert.equal(chainEnv.CODEX_APP_SERVER_WS_URL, 'ws+unix://fake:/rpc')
  assert.equal(chainEnv.HTTP_PROXY, 'http://127.0.0.1:9', 'proxy variables are inherited, never invented')
  for (const key of Object.keys(chainEnv)) {
    // CODEX_APP_SERVER_WS_URL is the one deliberate per-tree parameter; every other scrubbed
    // family must be gone.
    if (key === 'CODEX_APP_SERVER_WS_URL') continue
    assert.match(key, /^(?!SW_|DSH_|SUPERWORKER_|OPENAI_|CODEX_|PLUGIN_|CHATGPT_|ELECTRON_|NODE_OPTIONS$)/i, `chain env must not carry ${key}`)
  }
  const serviceEnv = buildServiceChildEnv({ codexHome: join('some', 'home'), baseEnv, overrides: { NO_PROXY: '127.0.0.1' } })
  assert.equal(resolve(serviceEnv.CODEX_HOME), resolve(join('some', 'home')))
  assert.equal(serviceEnv.NO_PROXY, '127.0.0.1', 'explicit configuration-supplied overrides land last')
  assert.equal('CODEX_MARK' in serviceEnv, false)
  assert.equal(process.env.CODEX_APP_SERVER_WS_URL, undefined, 'nothing is written to global scope')
})

test('endpoint guards and service command: short private paths, absolute socket, one listener', () => {
  const root = makeRoot('guard')
  try {
    const dir = join(root, 'launch-x')
    mkdirSync(dir, { recursive: true })
    guardPrivatePath({ dir, sockPath: join(dir, 'rpc.sock') })
    assert.throws(() => guardPrivatePath({ dir, sockPath: `${join(dir, 'rpc.sock')}${'x'.repeat(120)}` }), /caps at 88/)
    assert.throws(() => guardPrivatePath({ dir: join(tmpdir(), 'swd-x'), sockPath: 's' }), /temporary directory/)
    const { exe, args } = serviceCommand({ exe: 'some-exe', sockPath: join(dir, 'rpc.sock') })
    assert.deepEqual(args, ['app-server', '--listen', `unix://${join(dir, 'rpc.sock')}`])
    assert.match(newLaunchId(), /^[0-9a-f]{32}$/, 'the launch identity is 32 hex chars (endpoint-name safe)')
    assert.notEqual(newLaunchId(), newLaunchId())
  } finally {
    cleanupRoot(root)
  }
})

test('launch record schema: identity and endpoints only, atomic state rewrites', () => {
  const root = makeRoot('record')
  try {
    const record = initialLaunchRecord({
      launchId: newLaunchId(), launcherPid: 1, platform: 'fake',
      codexHome: join(root, 'home'), sockPath: join(root, 's.sock'),
      service: { exe: process.execPath, version: probeExeVersion(process.execPath) },
    })
    assert.equal(record.state, 'starting')
    assert.deepEqual(Object.keys(record.service), ['exe', 'version', 'pid', 'startedAt'])
    assert.equal('env' in record, false, 'the record never carries environment values')
    assert.equal(JSON.stringify(record).includes('token'), false, 'the record never carries tokens')
    writeFileSync(join(root, RECORD_NAME), serializeRecord({ ...record, state: 'open' }), 'utf8')
    const reread = JSON.parse(readFileSync(join(root, RECORD_NAME), 'utf8'))
    assert.equal(reread.state, 'open')
    assert.equal(typeof reread.updatedAt, 'string')
  } finally {
    cleanupRoot(root)
  }
})

test('posix entry parsing (pure, runs everywhere): .desktop fields, Exec argv, field codes dropped', () => {
  const root = mkdtempSync(join(tmpdir(), 'swd-posix-'))
  try {
    const desktopPath = join(root, 'app.desktop')
    writeFileSync(desktopPath, [
      '[Desktop Entry]',
      'Name=Fake Desktop',
      `Exec=/opt/fake/bin/fake --flag "two words" %f %%literal`,
      'Path=/opt/fake',
      '[Other Section]',
      'Exec=not-this',
    ].join('\n'), 'utf8')
    const fields = parseDesktopEntryFile(desktopPath)
    assert.equal(fields.Name, 'Fake Desktop')
    const argv = parseDesktopExec(fields.Exec)
    assert.deepEqual(argv, ['/opt/fake/bin/fake', '--flag', 'two words', '%literal'])
    assert.equal(parseDesktopEntryFile(join(root, 'missing.desktop')), null)
    writeFileSync(join(root, 'bad.desktop'), '[Other]\nExec=x', 'utf8')
    assert.equal(parseDesktopEntryFile(join(root, 'bad.desktop')), null)
    assert.throws(() => parseDesktopExec('cmd "unterminated'), /unterminated quote/)
    assert.throws(() => parseDesktopExec('   '), /non-empty/)
  } finally {
    cleanupRoot(root)
  }
})

test('posix Exec escape invariants: double-quote escapable set, single-quote verbatim, unquoted escape', () => {
  assert.deepEqual(parseDesktopExec('cmd "a\\"b c"'), ['cmd', 'a"b c'], 'inside double quotes a backslashed quote is literal, not a closing one')
  assert.deepEqual(parseDesktopExec('cmd C:\\\\temp\\\\x'), ['cmd', 'C:\\temp\\x'], 'a doubled backslash folds to one literal backslash')
  assert.deepEqual(parseDesktopExec("cmd 'a\\b'"), ['cmd', 'a\\b'], 'inside single quotes backslashes stay verbatim')
  // freedesktop Exec: inside double quotes ONLY " ` $ \ are escapable — a backslash before
  // any other character keeps both, so backslash-style paths survive whole.
  assert.deepEqual(parseDesktopExec('cmd "C:\\temp\\x"'), ['cmd', 'C:\\temp\\x'], 'a backslash before a non-escapable character inside double quotes keeps both characters')
  assert.deepEqual(parseDesktopExec('cmd "a\\ b"'), ['cmd', 'a\\ b'], 'a backslash before a space inside double quotes keeps both characters')
  assert.deepEqual(parseDesktopExec('cmd "a\\$b"'), ['cmd', 'a$b'], 'inside double quotes \\$ folds to a literal dollar (dollar is in the escapable set)')
})

test('darwin entry location: bundle derivation, missing config refuses, detached launch refuses', () => {
  const root = mkdtempSync(join(tmpdir(), 'swd-darwin-'))
  try {
    const missing = darwinLocate({ entry: {} })
    assert.equal(missing.ok, false)
    const bundle = join(root, 'Fake.app')
    mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
    const exe = join(bundle, 'Contents', 'MacOS', 'Fake')
    writeFileSync(exe, '#!/bin/sh\n', 'utf8')
    const located = darwinLocate({ entry: { appPath: bundle } })
    assert.equal(located.ok, true)
    assert.equal(resolve(located.executablePath), resolve(exe))
    const chain = darwinChain({ entry: located, env: {} })
    assert.deepEqual(chain.command, [exe])
    const detached = darwinLocate({ entry: { appPath: bundle, launchMode: 'open' } })
    assert.equal(detached.ok, false)
    assert.match(detached.reason, /not delivered/)
  } finally {
    cleanupRoot(root)
  }
})

test('linux entry location: Exec parsing from a .desktop file, refusals on missing or empty Exec', () => {
  const root = mkdtempSync(join(tmpdir(), 'swd-linux-'))
  try {
    const missing = linuxLocate({ entry: {} })
    assert.equal(missing.ok, false)
    const desktopPath = join(root, 'app.desktop')
    writeFileSync(desktopPath, '[Desktop Entry]\nName=x\n', 'utf8')
    const noExec = linuxLocate({ entry: { desktopFilePath: desktopPath } })
    assert.equal(noExec.ok, false)
    assert.match(noExec.reason, /no Exec/)
    writeFileSync(desktopPath, '[Desktop Entry]\nExec=/usr/bin/fake --ui %U\nPath=/opt/fake\n', 'utf8')
    const located = linuxLocate({ entry: { desktopFilePath: desktopPath } })
    assert.equal(located.ok, true)
    assert.deepEqual(located.chainCommand, ['/usr/bin/fake', '--ui'])
    assert.equal(located.workingDirectory, resolve('/opt/fake'))
  } finally {
    cleanupRoot(root)
  }
})

test('win32 splitQuotedArgs keeps quoted paths whole', () => {
  assert.deepEqual(splitQuotedArgs('"C:\\Program Files\\x\\a.vbs"'), ['C:\\Program Files\\x\\a.vbs'])
  assert.deepEqual(splitQuotedArgs('a b  "c d"'), ['a', 'b', 'c d'])
})

if (process.platform === 'win32') {
  test('win32 private launch dir: ACL locked to the current user without breaking creation', () => {
    const root = makeRoot('acl')
    try {
      const dir = win32CreateLaunchDir(root, 'acltest')
      assert.equal(existsSync(dir), true)
      const nested = join(dir, 'home')
      mkdirSync(nested, { recursive: true })
      assert.equal(existsSync(nested), true, 'subdirectories inherit the single user-only ACE')
    } finally {
      cleanupRoot(root)
    }
  })
}

if (process.platform === 'win32') {
  test('win32 bridge handshake: pipe+url coalesced into one read block still resolve; exit before ready rejects', async () => {
    const makeFakeHelper = () => {
      const child = new EventEmitter()
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.stdin = new PassThrough()
      child.pid = 4321
      child.kill = () => {}
      return child
    }
    const seen = []
    let helper = null
    const spawnFake = () => { helper = makeFakeHelper(); return helper }
    // The real helper prints `pipe …` and `url …` back to back while openBridge is still
    // awaiting its handshake — feed during the wait, in one write with no record boundary
    // (the old code registered the url watcher only after the pipe promise resolved, so a
    // coalesced url line was consumed unseen and openBridge hung forever).
    const pending = win32OpenBridge({
      sockPath: 'ignored', peerExe: 'ignored',
      onEvent: (line) => seen.push(line),
      spawnHelper: spawnFake,
    })
    helper.stdout.write('pipe swd-coalesced\nurl ws+unix://localhost//./pipe/swd-x:/rpc\n')
    const bridge = await pending
    assert.equal(bridge.pipeName, 'swd-coalesced')
    assert.equal(bridge.desktopUrl, 'ws+unix://localhost//./pipe/swd-x:/rpc')
    assert.deepEqual(seen, ['pipe swd-coalesced', 'url ws+unix://localhost//./pipe/swd-x:/rpc'])
    bridge.dispose()

    const dying = makeFakeHelper()
    process.nextTick(() => dying.emit('exit', 1, null))
    await assert.rejects(
      () => win32OpenBridge({ sockPath: 's', peerExe: 'p', onEvent: () => {}, spawnHelper: () => dying }),
      /exited before reporting pipe and url/,
      'a helper dying mid-handshake must reject openBridge, never hang it',
    )
  })

  test('win32 helper ready watcher: timeout names the missing piece and detaches its line handler', async () => {
    let feed = null
    let unsubscribed = false
    const ready = win32WatchHelperReady({
      subscribeLine: (handler) => { feed = handler; return () => { unsubscribed = true } },
      exited: () => () => {},
      timeoutMs: 60,
    })
    assert.notEqual(feed, null, 'the line watcher subscribes synchronously, before any await')
    feed('pipe swd-only')
    const outcome = await ready.then(() => 'resolved', (error) => error)
    assert.match(outcome.message, /did not report a desktop url/, 'a pipe without a url names the url as missing')
    assert.equal(unsubscribed, true, 'the watcher detaches after settling')
  })

  test('win32 shortcut entry: drift and hash mismatch refuse, match yields the chain command', () => {
    const root = makeRoot('lnk')
    try {
      const script = join(root, 'chain.ps1')
      writeFileSync(script, 'exit 0\r\n', 'utf8')
      const shortcutPath = join(root, 'entry.lnk')
      const quoted = (text) => `'${String(text).replace(/'/g, "''")}'`
      const created = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
        `$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${quoted(shortcutPath)}); ` +
        `$s.TargetPath = ${quoted(process.execPath)}; $s.Arguments = '"arg one" --flag'; ` +
        `$s.WorkingDirectory = ${quoted(root)}; $s.Save()`],
        { encoding: 'utf8', windowsHide: true, timeout: 20000 })
      assert.equal(created.status, 0, `the test shortcut could not be created: ${created.stderr}`)

      const hash = createHash('sha256').update(readFileSync(script)).digest('hex')
      const entry = { executablePath: process.execPath, shortcutPath }

      const match = win32LocateEntry({ entry: { ...entry, expected: { arguments: '"arg one" --flag', workingDirectory: root, fileHashes: { [script]: hash } } } })
      assert.equal(match.ok, true, match.reason)
      assert.deepEqual(match.chainCommand, [process.execPath, 'arg one', '--flag'], 'the shortcut arguments rejoin the target through splitQuotedArgs')
      assert.equal(match.workingDirectory, root)

      const drift = win32LocateEntry({ entry: { ...entry, expected: { targetPath: join(root, 'elsewhere.exe') } } })
      assert.equal(drift.ok, false)
      assert.match(drift.reason, /targetPath changed/)

      const hashMismatch = win32LocateEntry({ entry: { ...entry, expected: { fileHashes: { [script]: 'ab'.repeat(32) } } } })
      assert.equal(hashMismatch.ok, false)
      assert.match(hashMismatch.reason, /SHA-256/)
    } finally {
      cleanupRoot(root)
    }
  })
}

test('installation binding: refuse stale launches, changed desktops and path substitution before spawning a proxy', () => {
  const root = makeRoot('bind')
  try {
    const path = join(root, 'binding.json')
    const binding = { stateRoot: root, codexHome: root, exe: process.execPath }
    assert.equal(readDesktopBinding(path).ok, false)
    writeFileSync(path, JSON.stringify({ ...binding, exe: 'codex' }))
    assert.equal(readDesktopBinding(path).ok, false)
    writeFileSync(path, JSON.stringify(binding))
    assert.deepEqual(readDesktopBinding(path).binding, binding)
    assert.equal(inspectInstalledLaunch(binding).code, 'no-launcher')
    const launchId = newLaunchId()
    const dir = join(root, 'l-' + launchId.slice(0, 8))
    mkdirSync(dir)
    const pointer = { launchId, dir, pid: process.pid }
    writeFileSync(join(root, POINTER_NAME), JSON.stringify({ ...pointer, dir: root }))
    assert.equal(inspectInstalledLaunch(binding).code, 'bad-pointer')
    writeFileSync(join(root, POINTER_NAME), JSON.stringify(pointer))
    const record = initialLaunchRecord({
      launchId, launcherPid: process.pid, platform: process.platform, codexHome: root,
      sockPath: join(dir, 'rpc.sock'), service: { exe: process.execPath, version: 'v-test' },
    })
    record.state = 'open'
    record.service.pid = process.pid
    record.desktop = { pid: process.pid, peerPid: process.pid, connectionId: launchId }
    const publish = patch => writeFileSync(join(dir, RECORD_NAME), serializeRecord({ ...record, ...patch }))
    publish({})
    const current = inspectInstalledLaunch(binding)
    assert.equal(current.ok, true)
    for (const patch of [
      { endpoints: { sockPath: join(root, 'rpc.sock') } },
      { codexHome: dir }, { launcherPid: -1 },
      { desktop: { ...record.desktop, pid: -1 } },
      { desktop: { ...record.desktop, peerPid: -1 } },
      { service: { ...record.service, exe: join(root, 'unknown') } },
    ]) {
      publish(patch)
      assert.equal(inspectInstalledLaunch(binding).code, 'launch-mismatch')
    }
    publish({ desktop: { ...record.desktop, peerPid: process.ppid } })
    assert.equal(inspectInstalledLaunch(binding, current.identity).code, 'launch-changed')
    publish({ state: 'desktop-lost' })
    assert.equal(inspectInstalledLaunch(binding, current.identity).code, 'desktop-lost')
    publish({ desktop: { ...record.desktop, connectionId: newLaunchId() } })
    assert.equal(inspectInstalledLaunch(binding, current.identity).code, 'launch-changed')
    assert.equal(inspectInstalledLaunch(binding).ok, true)
  } finally { cleanupRoot(root) }
})

test('loopback proxy accepts a single HTTP local endpoint without credentials or path', () => {
  for (const endpoint of ['http://localhost:80', '127.0.0.1:7777']) {
    const env = loopbackProxyEnv(endpoint)
    assert.equal(env.ALL_PROXY, env.HTTP_PROXY)
    assert.equal(env.HTTPS_PROXY, env.HTTP_PROXY)
    assert.equal(env.NO_PROXY, '127.0.0.1,localhost,::1')
  }
  for (const endpoint of ['localhost:65536', 'localhost:0', 'local.test:80', '127.0.0.1:80/', 'http://user:secret@localhost:80', 'https://localhost:80']) {
    assert.throws(() => loopbackProxyEnv(endpoint), /expected one HTTP loopback/)
  }
})

test('Windows checks process identity before reading the single main-process proxy and never leaks arguments',
  { skip: process.platform !== 'win32' }, async () => {
    const valid = '--proxy-server=127.0.0.1:1'
    for (const args of [[valid], ['--proxy-server=local.test:42'], [valid, '--proxy-server=localhost:2'],
      ['--type=renderer', valid], ['--type=utility', '--utility-sub-type=network.mojom.NetworkService', valid],
      ['--type=utility', '--utility-sub-type=node.mojom.NodeService', valid]]) {
      const launchAfter = Date.now()
      const peer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 20000)', '--', ...args], { windowsHide: true, stdio: 'ignore' })
      try {
        await once(peer, 'spawn')
        const time = spawnSync('pwsh', ['-NoProfile', '-Command', `(Get-Process -Id ${peer.pid}).StartTime.ToFileTimeUtc()`],
          { encoding: 'utf8', windowsHide: true })
        assert.equal(time.status, 0)
        const spec = { peerPid: peer.pid, peerStart: time.stdout.trim(), executablePath: process.execPath, launchAfter, requireLoopback: true }
        const lookup = overrides => resolveDesktopProcess({ ...spec, ...overrides })
        if (args.length === 1 && args[0] === valid) {
          assert.equal(lookup().proxy.HTTP_PROXY, 'http://127.0.0.1:1')
          assert.equal(lookup({ requireLoopback: false }).proxy, null)
          for (const mismatch of [{ peerStart: String(BigInt(spec.peerStart) + 1n) },
            { executablePath: process.execPath + '.other' }, { launchAfter: Date.now() + 60000 }]) {
            assert.throws(() => lookup(mismatch), /cannot verify/)
          }
        } else {
          assert.throws(() => lookup(), error => /cannot verify/.test(error.message) && !/local.test|127\.0\.0\.1/.test(error.message))
        }
      } finally { peer.kill() }
    }
  })

test('plugin gate: pointer/record/epoch/availability refusals name the reason', () => {
  const root = makeRoot('gate')
  try {
    const none = readLaunchPointer({ stateRoot: root })
    assert.equal(none.ok, false)
    assert.equal(none.code, 'no-launcher')

    writeFileSync(join(root, POINTER_NAME), '{broken', 'utf8')
    assert.equal(readLaunchPointer({ stateRoot: root }).code, 'corrupt')

    const launchId = newLaunchId()
    const dir = join(root, `launch-${launchId}`)
    mkdirSync(join(dir, 'home'), { recursive: true })
    writeFileSync(join(root, POINTER_NAME), JSON.stringify({ launchId, dir, pid: process.pid }), 'utf8')
    const stale = readLaunchRecord({ stateRoot: root, pointer: JSON.parse(readFileSync(join(root, POINTER_NAME), 'utf8')) })
    assert.equal(stale.ok, false)
    assert.equal(stale.code, 'stale')

    const record = initialLaunchRecord({
      launchId, launcherPid: process.pid, platform: 'fake', codexHome: join(dir, 'home'),
      sockPath: join(dir, 'rpc.sock'), service: { exe: process.execPath, version: 'v-test' },
    })
    record.service.pid = 4321
    record.state = 'open'
    writeFileSync(join(dir, RECORD_NAME), serializeRecord(record), 'utf8')

    const pointer = readLaunchPointer({ stateRoot: root })
    assert.equal(pointer.ok, true)
    const loaded = readLaunchRecord({ stateRoot: root, pointer: pointer.pointer })
    assert.equal(loaded.ok, true)
    assert.equal(loaded.epoch, launchId)
    assert.deepEqual(dispatchAvailability(loaded.record), { allowed: true, code: 'open', reason: null })
    for (const [state, code] of [['starting', 'starting'], ['desktop-lost', 'desktop-lost'], ['faulted', 'faulted'], ['draining', 'draining'], ['mystery', 'unknown']]) {
      assert.equal(dispatchAvailability({ ...record, state }).code, code)
      assert.equal(dispatchAvailability({ ...record, state }).allowed, false)
    }
    const summary = describeLaunch({ stateRoot: root })
    assert.equal(summary.ok, true)
    assert.equal(summary.launchId, launchId)
    assert.equal(summary.availability.code, 'open')
    assert.equal(readLaunchEpoch({ stateRoot: root }).epoch, launchId)
    assert.equal(epochChanged(launchId, 'other'), true, 'a reopened desktop must invalidate old confirmations')

    // Pointer/record identity drift is a reopen, never a fallback.
    writeFileSync(join(root, POINTER_NAME), JSON.stringify({ launchId: 'other', dir, pid: process.pid }), 'utf8')
    const mismatch = readLaunchRecord({ stateRoot: root, pointer: { launchId: 'other', dir } })
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.code, 'stale')
  } finally {
    cleanupRoot(root)
  }
})

test('verifySameLaunch: exe, version and service generation drift all refuse', async () => {
  const root = makeRoot('bind')
  try {
    const record = initialLaunchRecord({
      launchId: newLaunchId(), launcherPid: process.pid, platform: 'fake',
      codexHome: join(root, 'home'), sockPath: join(root, 's.sock'),
      service: { exe: process.execPath, version: probeExeVersion(process.execPath) },
    })
    const session = { call: async () => ({ process: { id: 4321 } }) }

    record.service.pid = 4321
    assert.deepEqual(await verifySameLaunch({ session, record }), { ok: true, pid: 4321 })

    const moved = { ...record, service: { ...record.service, exe: join(root, 'gone.exe') } }
    assert.equal((await verifySameLaunch({ session, record: moved })).code, 'exe')

    const changedVersion = { ...record, service: { ...record.service, version: 'not-this-version' } }
    assert.equal((await verifySameLaunch({ session, record: changedVersion })).code, 'version')

    const probedNull = { ...record, service: { ...record.service, version: null } }
    assert.equal((await verifySameLaunch({ session, record: probedNull, verifyVersion: true })).code, 'version', 'an unprovable version refuses')
    assert.deepEqual(await verifySameLaunch({ session, record: probedNull, verifyVersion: false }), { ok: true, pid: 4321 })

    const otherGeneration = { ...record, service: { ...record.service, pid: 9999 } }
    const refused = await verifySameLaunch({ session, record: otherGeneration })
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'identity')
    assert.match(refused.reason, /different service generation/)

    const noPid = { ...record, service: { ...record.service, pid: null } }
    assert.equal((await verifySameLaunch({ session, record: noPid, verifyVersion: false })).code, 'identity')
  } finally {
    cleanupRoot(root)
  }
})

test('state machine: cold start to open, duplicate refused with one service, drop/recover, true exit recycles', async () => {
  const root = makeRoot('life')
  const shared = makeShared()
  let launcher = null
  let second = null
  try {
    launcher = makeLauncher(root, { shared })
    const started = launcher.start()
    await until(() => launcher.state === 'starting', { what: 'starting state' })
    await until(() => shared.bridge !== null, { what: 'fake bridge' })
    shared.bridge.emit('peer 4242 node.exe')
    await started

    assert.equal(launcher.state, 'open')
    assert.equal(launcher.record.state, 'open')
    assert.equal(launcher.record.service.pid, shared.servicePid)
    assert.equal(launcher.record.desktop.pid, 4242)
    const doorPath = join(root, 'doors', `codex-${process.pid}.json`)
    const door = JSON.parse(readFileSync(doorPath, 'utf8'))
    const health = async () => (await fetch(`http://127.0.0.1:${door.port}/health`, {
      headers: { Authorization: 'Bearer ' + door.token },
    })).json()
    assert.equal((await health()).ok, true)
    assert.equal(JSON.stringify([launcher.record, launcher.events]).includes(door.token), false)
    assert.ok(shared.bridge.commands.includes('enable-backend'), 'the backend opens only after identity confirmation')
    assert.equal(shared.serviceArgs.length, 1)
    assert.match(shared.serviceArgs[0].args[2], /unix:\/\//)

    // Connection parameters live only in this tree; global scope stays clean.
    assert.equal(shared.chainEnv.CODEX_HOME, join(root, 'home'))
    assert.equal(shared.chainEnv.CODEX_HOME, shared.serviceArgs[0].env.CODEX_HOME)
    assert.match(shared.chainEnv.CODEX_APP_SERVER_WS_URL, /^ws\+unix:\/\//)
    for (const key of Object.keys(shared.chainEnv)) {
      if (key === 'CODEX_APP_SERVER_WS_URL' || key === 'CODEX_HOME') continue
      assert.match(key, /^(?!SW_|DSH_|SUPERWORKER_|OPENAI_|CODEX_|PLUGIN_|CHATGPT_|ELECTRON_|NODE_OPTIONS$)/i, `chain env must not carry ${key}`)
    }
    assert.equal(process.env.CODEX_APP_SERVER_WS_URL, undefined)

    // The protected record says the same thing to plugin readers.
    const pointer = readLaunchPointer({ stateRoot: root })
    assert.equal(pointer.ok, true)
    const loaded = readLaunchRecord({ stateRoot: root, pointer: pointer.pointer })
    assert.equal(loaded.ok, true)
    assert.equal(loaded.record.service.pid, shared.servicePid)
    assert.deepEqual(dispatchAvailability(loaded.record).code, 'open')

    // Double-click: a second launcher is refused and creates no second service.
    second = makeLauncher(root, { shared: makeShared() })
    await assert.rejects(() => second.start(), (error) => error.code === 'lock-duplicate')
    assert.equal(shared.serviceChildren.length, 1, 'no second service was spawned')
    assert.equal(launcher.state, 'open', 'the running launch is untouched by the refusal')

    // Window closed to tray: the connection drops, dispatch pauses, the same desktop reconnects.
    shared.bridge.emit('disconnected 4242')
    await launcher.waitUntilState('desktop-lost')
    assert.equal(dispatchAvailability(launcher.record).code, 'desktop-lost')
    assert.equal((await health()).code, 'desktop_unavailable')
    shared.bridge.emit('connected 4242')
    await launcher.waitUntilState('open')
    assert.deepEqual(dispatchAvailability(launcher.record).code, 'open')
    assert.equal((await health()).ok, true)

    assert.notEqual(readLaunchEpoch({ stateRoot: root }).epoch, loaded.epoch)
    // True desktop exit: recycle everything of this launch, release the lock.
    shared.bridge.emit('desktop-exited 4242')
    await launcher.waitUntilState('closed')
    assert.equal(existsSync(doorPath), false)
    assert.equal(existsSync(join(root, POINTER_NAME)), false)
    assert.equal(existsSync(join(root, LOCK_NAME)), false)
    assert.equal(existsSync(launcher.dir), false, 'the private launch dir is gone')
    // On Windows a killed child settles with signalCode (exitCode stays null).
    await until(() => shared.serviceChildren[0].exitCode !== null || shared.serviceChildren[0].signalCode !== null, { what: 'service child exit' })
    const reopened = acquireLock(join(root, LOCK_NAME), { executablePath: process.execPath, launchId: 'after' })
    assert.equal(reopened.ok, true, 'the next launch is allowed after the recycle')
    reopened.release()
  } finally {
    try { if (launcher && launcher.state !== 'closed') await launcher.shutdown() } catch { /* already closed */ }
    if (second !== null && second._lock?.ok) second._lock.release()
    cleanupRoot(root)
  }
})

test('state machine: abnormal service death faults without restart; the desktop exit then recycles', async () => {
  const root = makeRoot('fault-svc')
  const shared = makeShared()
  let launcher = null
  try {
    launcher = makeLauncher(root, { shared })
    const started = launcher.start()
    await until(() => shared.bridge !== null, { what: 'fake bridge' })
    shared.bridge.emit('peer 4242 node.exe')
    await started
    await launcher.waitUntilState('open')

    shared.serviceChildren[0].kill()
    await launcher.waitUntilState('faulted')
    assert.equal(existsSync(join(root, 'doors', `codex-${process.pid}.json`)), false)
    assert.match(launcher.stateReason, /service exited unexpectedly/)
    assert.equal(shared.serviceChildren.length, 1, 'no automatic restart')
    assert.equal(dispatchAvailability(launcher.record).code, 'faulted')

    // Faulted keeps the launch (pointer + dir) so diagnostics can answer why — until the
    // desktop itself exits, which recycles exactly this launch.
    assert.equal(existsSync(join(root, POINTER_NAME)), true)
    assert.equal(existsSync(launcher.dir), true)
    const refused = await import('../../launcher/plugin-link.mjs').then((m) => m.openVerifiedDesktopClient({ stateRoot: root, clientName: 'gate-probe', verifyVersion: false }))
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'faulted')
    assert.match(refused.reason, /reopen the desktop/)

    shared.bridge.emit('desktop-exited 4242')
    await launcher.waitUntilState('closed')
    assert.equal(existsSync(join(root, POINTER_NAME)), false)
    assert.equal(existsSync(launcher.dir), false)
    assert.equal(existsSync(join(root, LOCK_NAME)), false)
  } finally {
    try { if (launcher && launcher.state !== 'closed') await launcher.shutdown() } catch { /* already closed */ }
    cleanupRoot(root)
  }
})

test('state machine: dead launch before any peer recycles immediately; next start is not blocked', async () => {
  const root = makeRoot('dead-start')
  const shared = makeShared()
  try {
    const launcher = makeLauncher(root, { shared, chain: EXITING_CHAIN })
    await assert.rejects(() => launcher.start(), /faulted/)
    await launcher.waitUntilState('closed')
    assert.equal(existsSync(join(root, LOCK_NAME)), false, 'no dead launch holds the lock')
    assert.equal(existsSync(join(root, POINTER_NAME)), false)
    assert.equal(existsSync(launcher.dir), false)
    assert.equal(shared.serviceChildren.length, 0, 'no service was ever spawned')

    // The very next launch can start on the same root right away.
    const nextShared = makeShared()
    const next = makeLauncher(root, { shared: nextShared })
    const startedNext = next.start()
    await until(() => next.state === 'starting', { what: 'second launch starting' })
    await until(() => nextShared.bridge !== null, { what: 'second launch bridge' })
    nextShared.bridge.emit('peer 4242 node.exe')
    await startedNext
    assert.equal(next.state, 'open')
    await next.shutdown()
    await next.waitUntilState('closed')
  } finally {
    cleanupRoot(root)
  }
})

test('refusals: missing codexHome cleans up what it created and releases the lock', async () => {
  const root = makeRoot('nohome')
  const shared = makeShared()
  try {
    const launcher = new DesktopLauncher({
      stateRoot: root,
      config: { codexHome: join(root, 'missing-home'), entry: { executablePath: process.execPath, chainCommand: ALIVE_CHAIN } },
      platform: makeFakePlatform(shared),
      connect: makeFakeConnect(shared),
    })
    await assert.rejects(() => launcher.start(), (error) => error.code === 'codex-home-missing')
    assert.equal(existsSync(join(root, LOCK_NAME)), false)
    assert.equal(existsSync(join(root, POINTER_NAME)), false)
    assert.equal(shared.serviceChildren.length, 0)
    assert.equal(shared.bridge, null, 'no bridge was opened')
  } finally {
    cleanupRoot(root)
  }
})

test('bridge event payloads: connected/disconnected carry the full desktop pid', async () => {
  const root = makeRoot('pidpay')
  const shared = makeShared()
  let launcher = null
  try {
    launcher = makeLauncher(root, { shared })
    const started = launcher.start()
    await until(() => shared.bridge !== null, { what: 'fake bridge' })
    shared.bridge.emit('peer 4242 node.exe')
    await started

    const payloads = []
    const off = launcher.onEvent((event) => {
      if (event.type === 'desktop-linked' || event.type === 'desktop-disconnected') {
        payloads.push({ type: event.type, pid: event.payload.pid })
      }
    })
    shared.bridge.emit('connected 4242')
    shared.bridge.emit('disconnected 4242')
    shared.bridge.emit('connected 4242')
    await launcher.waitUntilState('open')
    assert.deepEqual(payloads, [
      { type: 'desktop-linked', pid: 4242 },
      { type: 'desktop-disconnected', pid: 4242 },
      { type: 'desktop-linked', pid: 4242 },
    ], 'a pid payload keeps every digit — slicing the remainder with the whole-line space index drops the last one')
    off()
  } finally {
    try { if (launcher && launcher.state !== 'closed') await launcher.shutdown() } catch { /* already closed */ }
    cleanupRoot(root)
  }
})

test('CLI entry answers --help without side effects', async () => {
  const entry = resolve(import.meta.dirname, '..', '..', 'launcher', 'desktop-launcher.mjs')
  const child = spawn(process.execPath, [entry, '--help'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const [code, stdout] = await Promise.all([once(child, 'exit'), new Promise((resolveOut) => {
    let text = ''
    child.stdout.on('data', (chunk) => { text += chunk })
    child.stdout.on('end', () => resolveOut(text))
  })])
  assert.equal(code[0], 0)
  assert.match(stdout, /--config/)
})
