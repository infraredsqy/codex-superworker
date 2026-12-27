/**
 * The isolated desktop lab: a throw-away CODEX_HOME with a mock model provider pinned to an
 * ephemeral localhost port, one real Codex app-server listening on its private per-user socket,
 * and clients — dispatcher and desktop surrogate — joined through the CLI's own per-client
 * proxy bridge.
 *
 * Isolation rules (hard): the environment handed to every Codex process is scrubbed of the
 * machine's SW_-, CODEX_-, OPENAI_-, PLUGIN_-, DSH_- and CHATGPT_-prefixed variables,
 * CODEX_HOME/HOME/USERPROFILE/APPDATA/LOCALAPPDATA point into the lab directory, and
 * HTTP(S)_PROXY aims at a dead localhost port with NO_PROXY only for 127.0.0.1/localhost —
 * the mock model is reachable, everything else on the network is not. Nothing outside the lab
 * directory is written; the real desktop, its processes and its configuration are never touched.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { createServer as createHttpServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { applyPrivateAcl } from '../../../launcher/platforms/win32.mjs'
import { initialLaunchRecord, newLaunchId, probeExeVersion, resolveCodexExe as resolveAbsoluteExe } from '../../../launcher/platforms/common.mjs'
import { connectDesktopSession } from '../../../mcp/desktop/session.mjs'
import { createProxyTransport, createStdioTransport } from '../../../mcp/desktop/transport.mjs'

const REPO_ROOT = resolve(join(import.meta.dirname, '..', '..', '..'))
const SERVER_CONNECT_WAIT_MS = 15000
const CLEANUP_RETRIES = 12

/**
 * Start the shared server: a direct hidden spawn of `<exe> app-server --listen unix://`, owned by
 * this process (one child, one tree, no intermediate launcher). Readiness is judged by
 * *connecting* — a proxy child handshake plus `initialize` — never by stat: on Windows the
 * listen endpoint's socket file is an AF_UNIX reparse point that Node's `existsSync` cannot see
 * (probe-verified: `existsSync` stays false while a client connects happily at ~700ms), so any
 * file-existence readiness check would false-negative forever.
 */
async function startSharedServer({ exe, env, codexHome, workspace, sockPath, explicit }) {
  const serverArgs = ['app-server', '--listen', explicit ? 'unix://' + sockPath : 'unix://', '-c', 'features.code_mode_host=true']
  const child = spawn(exe, serverArgs, { cwd: workspace, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderrTail = ''
  child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-4000) })
  const startedAt = Date.now()
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`the shared app-server exited during startup (code ${child.exitCode}): ${stderrTail.slice(-300)}`)
    }
    let probeSession = null
    try {
      const transport = await createProxyTransport({ exe, sock: sockPath, env, handshakeTimeoutMs: 2000 })
      probeSession = await connectDesktopSession({
        transport,
        clientName: 'swd-lab-ready-probe',
        expectedCodexHome: codexHome,
        timeoutMs: 3000,
      })
      const identity = await probeSession.call('server/diagnostics', {}, { timeoutMs: 3000 })
      const serverPid = identity?.process?.id
      probeSession.close()
      if (typeof serverPid === 'number') {
        return {
          launcher: child,
          serverPid,
          stderrTail: () => stderrTail,
          async stop() {
            if (child.exitCode === null && child.signalCode === null) {
              const exited = new Promise((resolveExit) => child.once('exit', resolveExit))
              // Tree-kill first: with a plugin registered in the lab home the app-server spawns
              // MCP server children; killing only the root would orphan them, and an orphaned
              // grandchild holding the inherited stderr pipe keeps this process alive forever and
              // locks the lab directory against cleanup.
              if (process.platform === 'win32' && typeof child.pid === 'number') {
                try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }) } catch { /* best effort */ }
              } else {
                try { child.kill() } catch { /* already gone */ }
              }
              await exited
            }
          },
        }
      }
    } catch (error) {
      try { probeSession?.close() } catch { /* already gone */ }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`the shared app-server exited during startup (code ${child.exitCode}): ${stderrTail.slice(-300)}`)
      }
    }
    if (Date.now() - startedAt > SERVER_CONNECT_WAIT_MS) {
      try { child.kill() } catch { /* already gone */ }
      throw new Error(`the shared app-server did not accept a proxy connection within ${SERVER_CONNECT_WAIT_MS}ms; stderr tail: ${stderrTail.slice(-300)}`)
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 300))
  }
}

export function resolveCodexExe() {
  if (process.env.SW_CODEX_EXE) return resolve(process.env.SW_CODEX_EXE)
  // Same discovery order as tests/codex-isolated-acceptance.mjs: PATH first, then the desktop
  // install's versioned bin directory.
  const probe = spawnSync('codex', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  if (!probe.error && probe.status === 0) return 'codex'
  const binRoot = join(process.env.LOCALAPPDATA ?? process.env.USERPROFILE ?? '', 'OpenAI', 'Codex', 'bin')
  if (existsSync(binRoot)) {
    const candidates = []
    try {
      for (const entry of readdirSync(binRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const exe = join(binRoot, entry.name, 'codex.exe')
        if (existsSync(exe)) candidates.push({ exe, mtime: statSync(exe).mtimeMs })
      }
    } catch { /* unreadable bin root */ }
    candidates.sort((a, b) => b.mtime - a.mtime)
    if (candidates.length > 0) return candidates[0].exe
  }
  throw new Error('SW_CODEX_EXE is not set and no codex executable was found; the desktop lab runs a real Codex app-server and needs the executable pinned (e.g. ...\\\\OpenAI\\\\Codex\\\\bin\\\\<id>\\\\codex.exe)')
}

/** The lab environment: scrubbed, redirected, offline-enforced. */
export function makeLabEnv({ codexHome, userHome }) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(SW_|DSH_|SUPERWORKER_|OPENAI_|CODEX_|PLUGIN_|CHATGPT_)/i.test(key)) continue
    env[key] = value
  }
  env.CODEX_HOME = codexHome
  env.HOME = userHome
  env.USERPROFILE = userHome
  env.APPDATA = join(userHome, 'APPDATA')
  env.LOCALAPPDATA = join(userHome, 'LOCALAPPDATA')
  // Offline enforcement: the mock model is on localhost; every other address dies at the proxy.
  env.HTTP_PROXY = 'http://127.0.0.1:1'
  env.HTTPS_PROXY = 'http://127.0.0.1:1'
  env.NO_PROXY = '127.0.0.1,localhost'
  return env
}

/**
 * The mock model provider: a Responses-API SSE endpoint on an ephemeral localhost port.
 * `setScript({ mode: 'reply', text })` answers every request with an assistant message;
 * `{ mode: 'hold' }` opens the stream and keeps it until `releaseAll()` (for interrupt tests);
 * `{ mode: 'handler', handler }` calls `handler(body, requestIndex)` per request and streams the
 * returned array of output items (messages or function calls) — the hook the delivery lab uses
 * to drive tool calls (fix files, then close out through the plugin's own MCP tool). Every
 * request body is recorded (model, reasoning effort, input items, served tools) for verification.
 */
export function startMockModel() {
  const state = {
    requests: [],
    script: { mode: 'reply', text: 'OK' },
    held: [],
    closed: false,
  }
  const requestWaiters = []
  const flushRequestWaiters = () => {
    for (let i = requestWaiters.length - 1; i >= 0; i -= 1) {
      if (state.requests.length >= requestWaiters[i].count) {
        clearTimeout(requestWaiters[i].timer)
        requestWaiters[i].resolve()
        requestWaiters.splice(i, 1)
      }
    }
  }
  const sse = (res, event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const messageItem = (text) => ({
    type: 'message',
    id: 'msg_lab_1',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  })
  const server = createHttpServer((req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', async () => {
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      state.requests.push({
        at: Date.now(),
        model: body.model ?? null,
        reasoningEffort: body.reasoning?.effort ?? null,
        input: body.input ?? null,
        stream: body.stream ?? null,
        tools: Array.isArray(body.tools) ? body.tools : null,
      })
      flushRequestWaiters()
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      const responseId = `resp_lab_${state.requests.length}`
      sse(res, 'response.created', { type: 'response.created', response: { id: responseId, status: 'in_progress' } })
      if (state.script.mode === 'hold') {
        state.held.push({
          release(text = 'OK') {
            const item = messageItem(text)
            sse(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })
            sse(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: 0, item })
            sse(res, 'response.completed', { type: 'response.completed', response: { id: responseId, status: 'completed', output: [item] } })
            res.end()
          },
        })
        return
      }
      let output
      if (state.script.mode === 'handler') {
        try {
          output = await state.script.handler(body, state.requests.length)
        } catch (error) {
          output = [messageItem(`mock handler failed: ${error instanceof Error ? error.message : String(error)}`)]
        }
      } else {
        output = [messageItem(state.script.text ?? 'OK')]
      }
      for (let index = 0; index < output.length; index += 1) {
        const item = output[index]
        sse(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: index, item: item.type === 'message' ? { ...item, content: [] } : item })
        sse(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: index, item })
      }
      sse(res, 'response.completed', { type: 'response.completed', response: { id: responseId, status: 'completed', output } })
      res.end()
    })
  })
  const listenPromise = new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  return {
    async ready() {
      await listenPromise
      return server.address().port
    },
    setScript(script) {
      state.script = script
    },
    get requests() {
      return state.requests
    },
    /** Resolves when the mock has received `count` requests (event-driven, no polling). */
    whenRequests(count, timeoutMs = 15000) {
      if (state.requests.length >= count) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`the mock model received ${state.requests.length} request(s), waited for ${count}`)), timeoutMs)
        requestWaiters.push({ count, resolve, timer })
      })
    },
    get heldCount() {
      return state.held.length
    },
    releaseAll(text = 'OK') {
      for (const held of state.held.splice(0)) held.release(text)
    },
    async close() {
      state.closed = true
      for (const held of state.held.splice(0)) held.release('lab closed')
      await new Promise((resolveClose) => server.close(resolveClose))
    },
  }
}

/** The desktop stand-in: a second same-service client that records the events a visible desktop
 * would react to. Its `confirmVisible` returns true only after it has seen the creation and
 * naming events for the thread — a *simulated* confirmation, standing in for the user's own
 * eyes, never proof of rendering. */
export class DesktopSurrogate {
  constructor(session) {
    this.session = session
    this.events = []
    this.offHandlers = [
      session.on('thread/started', (params) => this.events.push({ method: 'thread/started', at: Date.now(), params })),
      session.on('thread/name/updated', (params) => this.events.push({ method: 'thread/name/updated', at: Date.now(), params })),
      session.on('thread/status/changed', (params) => this.events.push({ method: 'thread/status/changed', at: Date.now(), params })),
      session.on('turn/started', (params) => this.events.push({ method: 'turn/started', at: Date.now(), params })),
      session.on('turn/completed', (params) => this.events.push({ method: 'turn/completed', at: Date.now(), params })),
    ]
    /** Resolves when the surrogate's connection is gone (the "desktop disconnected" trigger). */
    this.exited = new Promise((resolveExit) => {
      session.transportRef.onClose(() => resolveExit())
    })
  }

  static async attach(lab, name) {
    return new DesktopSurrogate(await lab.connect(name))
  }

  sawStarted(threadId) {
    return this.events.some((event) => event.method === 'thread/started' && event.params?.thread?.id === threadId)
  }

  sawNamed(threadId, name) {
    // The service pushes `thread/name/updated` with a `threadName` field (observed on
    // codex-cli 0.180.0-alpha.5.1); tolerate a plain `name` shape for other builds.
    return this.events.some((event) => event.method === 'thread/name/updated'
      && event.params?.threadId === threadId
      && (event.params?.threadName === name || event.params?.name === name))
  }

  startedParams(threadId) {
    return this.events.find((event) => event.method === 'thread/started' && event.params?.thread?.id === threadId)?.params ?? null
  }

  /**
   * The simulated visibility gate: confirm only what a desktop surrogate can honestly know —
   * the creation and naming events arrived on this same service for this exact thread. This is
   * a stand-in for the user's confirmation, recorded as simulated in every report.
   */
  async confirmVisible({ threadId, name }) {
    return this.sawStarted(threadId) && this.sawNamed(threadId, name)
  }

  /** Leave abruptly: the shared service loses this client (the desktop-disconnect trigger). */
  exit() {
    this.session.close()
  }

  dispose() {
    for (const off of this.offHandlers) off()
    if (!this.session.closed) this.session.close()
  }
}

function assertIsolated(root) {
  const forbidden = [
    REPO_ROOT,
    process.env.SW_UPSTREAM_DIR,
    join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.codex'),
    join(process.env.USERPROFILE ?? process.env.HOME ?? '', 'codex-superworker'),
  ].filter((item) => typeof item === 'string' && item.length > 0)
  const lowered = root.toLowerCase()
  for (const parent of forbidden) {
    const parentLower = parent.toLowerCase()
    if (lowered === parentLower || lowered.startsWith(`${parentLower}${sep.toLowerCase()}`) || lowered.startsWith(`${parentLower}/`)) {
      throw new Error(`the lab isolation directory must never live inside ${parent}`)
    }
  }
}

/**
 * Start the lab. Returns `{ root, codexHome, workspace, workspaceB, mock, serverPid, stderrTail,
 * connect, createProject, close }`. The socket path must stay under the Windows named-pipe name
 * limit (104 chars), so the temp prefix is kept short and checked.
 */
export async function startDesktopLab({ simulateLaunch = false, beforeStart } = {}) {
  const exe = simulateLaunch ? resolveAbsoluteExe() : resolveCodexExe()
  const base = simulateLaunch && process.platform === 'win32' ? process.env.LOCALAPPDATA
    : process.env.SW_DESKTOP_ISOLATION_ROOT ?? realpathTmp()
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, 'swd-'))
  assertIsolated(root)
  if (simulateLaunch && process.platform === 'win32') applyPrivateAcl(root)
  const codexHome = join(root, 'home')
  const userHome = join(root, 'user')
  const workspace = join(root, 'ws-a')
  const workspaceB = join(root, 'ws-b')
  mkdirSync(codexHome)
  mkdirSync(userHome)
  mkdirSync(workspace)
  mkdirSync(workspaceB)
  // One installed workspace skill per workspace: the dispatch gate requires an explicitly
  // selected installed skill, so the lab installs two honestly named ones.
  const skillName = 'lab-dispatch-skill'
  const skillDir = join(workspace, '.codex', 'skills', skillName)
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: lab-dispatch-skill\ndescription: the desktop lab dispatch skill\n---\n\nlab-skill-body\n', 'utf8')
  const skillDirB = join(workspaceB, '.codex', 'skills', skillName)
  mkdirSync(skillDirB, { recursive: true })
  writeFileSync(join(skillDirB, 'SKILL.md'), '---\nname: lab-dispatch-skill\ndescription: the desktop lab dispatch skill (project B)\n---\n\nlab-skill-body-b\n', 'utf8')

  const mock = startMockModel()
  const port = await mock.ready()
  writeFileSync(join(codexHome, 'config.toml'), [
    'model = "gpt-6-luna"',
    'model_provider = "mock"',
    'model_reasoning_effort = "low"',
    '[analytics]',
    'enabled = false',
    '[model_providers.mock]',
    'name = "Local lab"',
    `base_url = "http://127.0.0.1:${port}/v1"`,
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    'requires_openai_auth = false',
    '',
  ].join('\n'), 'utf8')

  const env = makeLabEnv({ codexHome, userHome })
  const launchId = newLaunchId()
  const dir = join(root, 'l-' + launchId.slice(0, 8))
  if (simulateLaunch) {
    mkdirSync(dir, { mode: 0o700 })
    if (process.platform === 'win32') applyPrivateAcl(dir)
  }
  const sockPath = simulateLaunch ? join(dir, 'rpc.sock') : join(codexHome, 'app-server-control', 'app-server-control.sock')
  if (sockPath.length >= 104) {
    throw new Error(`the lab socket path is ${sockPath.length} chars; Windows named pipes cap at 104 — shorten the isolation root (set SW_DESKTOP_ISOLATION_ROOT to a short path)`)
  }
  let server
  try {
    // Let cold-start probes install their fixture in the isolated home before discovery.
    await beforeStart?.({ root, exe, env, workspace, codexHome })
    server = await startSharedServer({ exe, env, codexHome, workspace, sockPath, explicit: simulateLaunch })
  } catch (error) {
    await mock.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    throw error
  }
  // This lab owns the surrogate in-process. The separate installed-launcher lab
  // uses the actual installer, pointer writer, desktop peer and cached MCP.
  if (simulateLaunch) {
    const record = initialLaunchRecord({
      launchId, launcherPid: process.pid, platform: process.platform, codexHome, sockPath,
      service: { exe, version: probeExeVersion(exe, { env }) },
    })
    record.state = 'open'
    record.service.pid = server.serverPid
    record.desktop = { pid: process.pid, peerPid: process.pid, connectionId: launchId }
    writeFileSync(join(dir, 'launch-record.json'), JSON.stringify(record))
    writeFileSync(join(root, 'current-launch.json'), JSON.stringify({ launchId, dir, pid: process.pid }))
  }
  const lab = {
    root,
    codexHome,
    workspace,
    workspaceB,
    mock,
    env,
    exe,
    sockPath,
    serverPid: server.serverPid,
    stderrTail: () => server.stderrTail(),
    get serverRunning() {
      return server.launcher.exitCode === null && server.launcher.signalCode === null
    },
    async connect(clientName, { grants = [], kind = 'proxy' } = {}) {
      const transport = kind === 'proxy'
        ? await createProxyTransport({ exe, sock: sockPath, env })
        : createStdioTransport({ exe, cwd: workspace, env })
      return connectDesktopSession({
        transport,
        clientName,
        expectedCodexHome: codexHome,
        grants,
      })
    },
    async createProject(session, name, rootPath) {
      const answer = await session.call('project/create', { name, roots: [{ path: resolve(rootPath) }], idempotencyKey: randomUUID() })
      const projectId = answer?.project?.id
      if (typeof projectId !== 'string' || projectId === '') {
        throw new Error(`project/create answered no id: ${JSON.stringify(answer)}`)
      }
      return projectId
    },
    async close() {
      await mock.close()
      await server.stop()
      for (let attempt = 0; attempt < CLEANUP_RETRIES; attempt += 1) {
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
          return
        } catch (error) {
          if (attempt === CLEANUP_RETRIES - 1) throw error
          await new Promise((resolveWait) => setTimeout(resolveWait, 250))
        }
      }
    },
  }
  return lab
}

function realpathTmp() {
  return tmpdir()
}

/** Standard per-test finalization: close sessions, then the lab, surfacing nothing. */
export async function closeLabQuietly(lab) {
  try { await lab.close() } catch { /* a locked temp dir must not fail the suite */ }
}
