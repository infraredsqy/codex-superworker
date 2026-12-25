/**
 * Full tier for the environment diagnostic (isolated real-Codex lab): the spec's对照矩阵 against
 * two independent real `codex app-server --listen` instances, each with its own throw-away
 * CODEX_HOME, offline-enforced env (dead proxy except 127.0.0.1), and no desktop process:
 *
 * - 真实连接: a correct record connects through the per-client proxy bridge and binds (home pin
 *   + server/diagnostics pid); the diagnosis neither starts a service nor creates a session and
 *   leaves both servers answering.
 * - 错误身份: a record pinning the wrong codexHome / wrong service pid is refused (identity).
 * - 升级漂移: a record whose version no longer matches the executable refuses (version drift).
 * - 旧连接: a record whose service has been stopped dials into a stale-launch answer.
 * - 原生能力受限: on a real shared connection the native-tools check stays limited (⑦ fail-closed).
 * - 宿主互不影响: diagnosing host A never changes host B's answers, records or processes.
 *
 *   SW_CODEX_EXE=<codex.exe> node --test --test-force-exit tests/diagnostics/diagnose-lab.test.mjs
 *
 * (The exe resolves like every desktop lab: SW_CODEX_EXE first, then PATH, then the desktop
 * install's versioned bin directory.) Everything is hidden-window; only this test's own
 * directories are written and removed.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { buildServiceChildEnv, probeExeVersion, resolveCodexExe } from '../../launcher/platforms/common.mjs'
import { applyPrivateAcl } from '../../launcher/platforms/win32.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { readServiceIdentity } from '../../mcp/desktop/dispatch.mjs'
import { createProxyTransport } from '../../mcp/desktop/transport.mjs'
import { POINTER_NAME, RECORD_NAME } from '../../launcher/desktop-launcher.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const DIAGNOSE_CLI = join(REPO_ROOT, 'diagnostics', 'diagnose.mjs')
const DEAD_PROXY = { HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' }
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function makeLabRoot(label) {
  // Product-shaped placement outside the system temp dir: the real service demands user-private
  // CODEX_HOME/socket paths, and the whole lab root inherits the single-user ACE (the same shape
  // launcher-lab proves). Short prefixes keep every socket path under the AF_UNIX dial bound.
  const base = join(process.env.LOCALAPPDATA ?? homedir(), 'superworker-desktop')
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, `diag-${label}-`))
  if (process.platform === 'win32') applyPrivateAcl(root)
  return root
}

function writeHome(codexHome, mockPort) {
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(join(codexHome, 'config.toml'), [
    'model = "gpt-6-luna"',
    'model_provider = "mock"',
    'model_reasoning_effort = "low"',
    '[analytics]',
    'enabled = false',
    '[model_providers.mock]',
    'name = "Local lab"',
    `base_url = "http://127.0.0.1:${mockPort}/v1"`,
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    'requires_openai_auth = false',
    '',
  ].join('\n'), 'utf8')
}

/** One launcher-independent real app-server on its own private socket and home (a "host"). */
async function startIsolatedService(root, label) {
  const dir = join(root, label)
  mkdirSync(dir, { recursive: true })
  if (process.platform === 'win32') applyPrivateAcl(dir)
  const codexHome = join(dir, 'home')
  writeHome(codexHome, 1)
  const sockPath = join(dir, 'rpc.sock')
  const exe = resolveCodexExe({})
  const env = buildServiceChildEnv({ codexHome, overrides: { ...DEAD_PROXY } })
  const child = spawn(exe, ['app-server', '--listen', `unix://${sockPath}`], {
    cwd: dir, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderrTail = ''
  child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-2000) })
  const startedAt = Date.now()
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`service ${label} exited during startup (code ${child.exitCode}): ${stderrTail.slice(-200)}`)
    }
    let probe = null
    try {
      const transport = await createProxyTransport({ exe, sock: sockPath, env, handshakeTimeoutMs: 2000 })
      probe = await connectDesktopSession({ transport, clientName: 'diag-lab-probe', expectedCodexHome: codexHome, timeoutMs: 3000 })
      const identity = await readServiceIdentity(probe)
      if (identity.pid === child.pid) {
        probe.close()
        return { label, child, pid: child.pid, codexHome, sockPath, exe, env, version: probeExeVersion(exe) }
      }
      probe.close()
    } catch {
      try { probe?.close() } catch { /* already gone */ }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`service ${label} exited during startup (code ${child.exitCode}): ${stderrTail.slice(-200)}`)
      }
    }
    if (Date.now() - startedAt > 20000) throw new Error(`service ${label} never became ready: ${stderrTail.slice(-200)}`)
    await sleep(300)
  }
}

/** Stop one lab service and wait for its exit event; a stopped service is a no-op. */
function stopService(service) {
  if (service === null || service.child.exitCode !== null || service.child.signalCode !== null) return Promise.resolve()
  const exited = new Promise((resolveExit) => service.child.once('exit', resolveExit))
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(service.child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 })
  } else {
    try { service.child.kill() } catch { /* already gone */ }
  }
  return exited
}

/** Build a launch record + pointer that names exactly the facts passed in (all absolute). */
function writeRecordAt({ stateRoot, name, sockPath, codexHome, exe, version, pid, state = 'open', launcherPid = process.pid, desktopPid = null }) {
  mkdirSync(stateRoot, { recursive: true })
  const launchId = `f0000000000000000000000000000${name.length.toString(16)}`
  const dir = join(stateRoot, `l-${name}`)
  mkdirSync(dir, { recursive: true })
  const record = {
    schema: 1,
    launchId,
    launcherPid,
    platform: process.platform,
    state,
    stateReason: null,
    codexHome: resolve(codexHome),
    endpoints: { sockPath: resolve(sockPath) },
    service: { exe: resolve(exe), version, pid, startedAt: new Date().toISOString() },
    desktop: { pid: desktopPid, exe: null, connectedAt: new Date().toISOString(), disconnectedAt: null },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  writeFileSync(join(dir, RECORD_NAME), JSON.stringify(record, null, 2), 'utf8')
  writeFileSync(join(stateRoot, POINTER_NAME), JSON.stringify({ launchId, dir, pid: launcherPid }), 'utf8')
  return record
}

async function runDiagnose(args) {
  const child = spawn(process.execPath, [DIAGNOSE_CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const [code] = await once(child, 'exit')
  return { code, stdout, stderr }
}

async function diagnoseTo(stateRoot, jsonPath, extraArgs = []) {
  const run = await runDiagnose(['--state-root', stateRoot, '--json', jsonPath, ...extraArgs])
  assert.equal(run.code, 0, run.stderr)
  return JSON.parse(readFileSync(jsonPath, 'utf8'))
}

/** Host B must still answer with its own pid: no diagnosis ever touched it. */
async function assertStillAnswers(service, what) {
  const transport = await createProxyTransport({ exe: service.exe, sock: service.sockPath, env: service.env, handshakeTimeoutMs: 3000 })
  try {
    const session = await connectDesktopSession({ transport, clientName: `diag-lab-check-${what}`, expectedCodexHome: service.codexHome, timeoutMs: 5000 })
    const identity = await readServiceIdentity(session)
    assert.equal(identity.pid, service.pid, `${service.label} still answers with its own pid after ${what}`)
    session.close()
  } catch (error) {
    try { transport.close() } catch { /* gone */ }
    throw error
  }
  transport.close()
}

test('diagnostic vs isolated real services: connect, wrong identity, drift, stale, native limit, host independence', { timeout: 120000 }, async () => {
  const root = makeLabRoot('lab')
  let hostA = null
  let hostB = null
  const jsons = []
  try {
    hostA = await startIsolatedService(root, 'a')
    hostB = await startIsolatedService(root, 'b')
    const stateRoot = join(root, 'records')
    const jsonPath = (name) => {
      const path = join(root, `${name}.json`)
      jsons.push(path)
      return path
    }

    // One state root holds ONE current launch (the pointer names it). Each scenario re-points it
    // at its own record right before its diagnosis — exactly the "record store as the launcher
    // left it" shape, with the test acting as the launcher of record.
    const facts = {
      good: () => writeRecordAt({ stateRoot, name: 'good', sockPath: hostA.sockPath, codexHome: hostA.codexHome, exe: hostA.exe, version: hostA.version, pid: hostA.pid, desktopPid: process.pid }),
      wrongHome: () => writeRecordAt({ stateRoot, name: 'wronghome', sockPath: hostA.sockPath, codexHome: hostB.codexHome, exe: hostA.exe, version: hostA.version, pid: hostA.pid }),
      wrongSock: () => writeRecordAt({ stateRoot, name: 'wrongsock', sockPath: hostB.sockPath, codexHome: hostA.codexHome, exe: hostA.exe, version: hostA.version, pid: hostB.pid }),
      drift: () => writeRecordAt({ stateRoot, name: 'drift', sockPath: hostA.sockPath, codexHome: hostA.codexHome, exe: hostA.exe, version: 'v0.0.0-not-the-real-one', pid: hostA.pid }),
      wrongPid: () => writeRecordAt({ stateRoot, name: 'wrongpid', sockPath: hostA.sockPath, codexHome: hostA.codexHome, exe: hostA.exe, version: hostA.version, pid: hostB.pid }),
    }

    // -- 真实连接: the correct record connects and binds; visibility stays unknown; native tools stay limited.
    facts.good()
    const good = await diagnoseTo(stateRoot, jsonPath('good-diagnosis'), ['--expect', 'shared'])
    assert.equal(good.overall.status, 'shared-service-available')
    assert.equal(good.checks.connection.status, 'shared-service-available')
    assert.equal(good.checks.connection.evidence.servicePid, hostA.pid, 'server/diagnostics answered the recorded service pid')
    assert.equal(good.coverage.realConnection, true, 'a real connection is claimed only here, where it happened')
    assert.equal(good.checks.visibility.status, 'unverified', 'chat visibility is never claimed by a probe')
    assert.equal(good.checks.nativeTools.status, 'native-tools-limited', '⑦ fail-closed holds on the real connection too')
    assert.equal(good.checks.nativeTools.evidence.layers.install.state, 'verified', 'the install layer is read-only evidence from this machine')
    assert.equal(good.checks.entry.status, 'shared-service-available')
    assert.equal(good.checks.entry.evidence.launcherAlive, true, 'this test process is the recorded launcher pid')
    // ⑦ criterion #3's advisory scan ran on the real connection and read the empty service
    // honestly: no running turn, nothing stranded — and no conversation content anywhere.
    assert.equal(good.checks.turns.status, 'shared-service-available')
    assert.equal(good.checks.turns.known, true)
    assert.match(good.checks.turns.detail, /no running turn visible/)
    const turnsText = JSON.stringify(good.checks.turns)
    assert.equal(turnsText.includes('preview'), false, 'no conversation preview in the turn reading')
    assert.equal(turnsText.includes('cwd'), false, 'no workspace paths in the turn reading')

    // No session was created anywhere: the diagnostic client never leaves a thread behind.
    {
      const transport = await createProxyTransport({ exe: hostA.exe, sock: hostA.sockPath, env: hostA.env, handshakeTimeoutMs: 3000 })
      const session = await connectDesktopSession({ transport, clientName: 'diag-lab-threadcheck', expectedCodexHome: hostA.codexHome, timeoutMs: 5000 })
      const threads = await session.call('thread/list', {})
      assert.equal(Array.isArray(threads?.data) ? threads.data.length : -1, 0, 'no thread was created by the diagnosis (turn scan included)')
      session.close()
      transport.close()
    }

    // The scan is read-only: the server it snapshotted still answers exactly as before.
    await assertStillAnswers(hostA, 'the turn-scan diagnosis')

    // Host independence, part 1: host B answers exactly as before host A was diagnosed.
    await assertStillAnswers(hostB, 'the first host-A diagnosis')

    // -- 错误身份 (wrong home pin): the handshake refuses and the check names identity mismatch.
    facts.wrongHome()
    const wrongHome = await diagnoseTo(stateRoot, jsonPath('wronghome-diagnosis'))
    assert.equal(wrongHome.overall.status, 'identity-mismatch')
    assert.equal(wrongHome.checks.connection.status, 'identity-mismatch')
    await assertStillAnswers(hostA, 'the wrong-home diagnosis')
    await assertStillAnswers(hostB, 'the wrong-home diagnosis')

    // -- 错误身份 (cross-host facts): a record pointing host A's identity at host B's socket.
    facts.wrongSock()
    const wrongSock = await diagnoseTo(stateRoot, jsonPath('wrongsock-diagnosis'))
    assert.equal(wrongSock.overall.status, 'identity-mismatch', 'a foreign host cannot be mistaken for the recorded launch')
    await assertStillAnswers(hostB, 'the cross-host diagnosis')

    // -- 升级漂移: the version no longer matches the executable → version drift, not identity.
    facts.drift()
    const drift = await diagnoseTo(stateRoot, jsonPath('drift-diagnosis'))
    assert.equal(drift.overall.status, 'version-drift')
    assert.equal(drift.checks.connection.status, 'version-drift', '⑥ binds version before identity pid')
    assert.match(drift.checks.version.detail, /version-drift|changed|drift|recorded/)

    // -- 错误身份 (service generation): the recorded pid names another server.
    facts.wrongPid()
    const wrongPid = await diagnoseTo(stateRoot, jsonPath('wrongpid-diagnosis'))
    assert.equal(wrongPid.overall.status, 'identity-mismatch')
    assert.equal(wrongPid.checks.connection.status, 'identity-mismatch')
    await assertStillAnswers(hostB, 'the wrong-pid diagnosis')

    // -- 旧连接: stop the recorded service; the record remains but the launch is over.
    facts.good()
    await stopService(hostA)
    hostA = null
    const stale = await diagnoseTo(stateRoot, jsonPath('stale-diagnosis'))
    assert.equal(stale.overall.status, 'stale-launch', 'a dead recorded endpoint is an old connection')
    assert.equal(stale.checks.connection.status, 'stale-launch')
    assert.equal(stale.checks.version.status, 'shared-service-available', 'the executable still versions fine; the *connection* is what ended')

    // Host independence, part 2: through every diagnosis above, host B never moved.
    await assertStillAnswers(hostB, 'every diagnosis in this suite')
    // The record store is untouched: every diagnosis read it, none wrote it.
    assert.equal(existsSync(join(stateRoot, 'l-good', RECORD_NAME)), true, 'the good record is still exactly where the diagnostic read it')

    // The machine-readable envelope of the real-connection run keeps the hygiene red lines.
    const report = JSON.parse(readFileSync(jsons[0], 'utf8'))
    const text = JSON.stringify(report)
    assert.equal(text.includes('HTTP_PROXY'), false)
    assert.equal(/"env"\s*:/.test(text), false, 'no environment object in the envelope')
    assert.equal(text.includes('preview'), false, 'no conversation preview anywhere in the envelope')
    assert.equal(typeof report.notes[0], 'string')
  } finally {
    try { await stopService(hostA) } catch { /* gone */ }
    try { await stopService(hostB) } catch { /* gone */ }
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 }); break } catch { await sleep(250) }
    }
  }
})
