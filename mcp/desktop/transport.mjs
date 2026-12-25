/**
 * Hidden-window transports to a local Codex app-server.
 *
 * Two ways to reach a server, both of them revocable by closing a child process this module owns:
 *
 * - `stdio` — spawn our own `<exe> app-server --stdio`. This is an isolated private server for
 *   labs and tests. It is never shared with the running desktop: a standalone connection cannot
 *   prove what the user sees, so the dispatch gate refuses it (see dispatch.mjs).
 * - `proxy` — spawn the CLI's own per-client bridge `<exe> app-server proxy --sock <sock>` and
 *   speak WebSocket to an already-running shared server through it. This is the connection shape
 *   the shared-service experiments validated: it joins an existing service instead of starting a
 *   second one, honors whatever launch chain created that service, never touches a desktop
 *   process, a shortcut or any global configuration, and disconnecting the bridge child revokes
 *   only this client's participation.
 *
 * No `spawn` here ever opens a window (`windowsHide: true` everywhere), and neither transport
 * starts, restarts or reconfigures a desktop.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Duplex } from 'node:stream'
import { WsChannel, wsHandshake } from './wsclient.mjs'

const STDERR_TAIL_BYTES = 8000
/** EOF first; a hard kill only if the child ignores it for this long. */
const CLOSE_GRACE_MS = 5000

/**
 * The transport interface both factories return:
 *   kind: 'stdio' | 'proxy'   shared: boolean   pid: number | null
 *   writeLine(text)           onLine(handler) -> off
 *   onClose(handler) -> off   close()         stderrTail()
 */
function makeTransport({ kind, shared, child, writeLine, close }) {
  let closed = false
  const lineHandlers = new Set()
  const closeHandlers = new Set()
  const emitClose = () => {
    for (const handler of [...closeHandlers]) handler()
  }
  const emitLine = (trimmed) => {
    for (const handler of [...lineHandlers]) handler(trimmed)
  }
  let stderrTail = ''
  child.stderr?.on('data', (chunk) => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-STDERR_TAIL_BYTES)
  })
  child.once('exit', () => {
    closed = true
    emitClose()
  })
  child.once('error', () => {
    if (!closed) {
      closed = true
      emitClose()
    }
  })
  child.stdin.on('error', () => { /* surfaced via exit/close handlers */ })
  return {
    kind,
    shared,
    pid: child.pid ?? null,
    writeLine(text) {
      if (closed) throw new Error(`${kind} transport is closed`)
      writeLine(text)
    },
    onLine(handler) {
      lineHandlers.add(handler)
      return () => lineHandlers.delete(handler)
    },
    onClose(handler) {
      closeHandlers.add(handler)
      return () => closeHandlers.delete(handler)
    },
    stderrTail() {
      return stderrTail
    },
    close() {
      if (closed) return
      try { close(emitClose) } catch { /* stream already gone */ }
      // EOF lets the process retire its own children; the hard kill is only the fallback.
      try { child.stdin.end() } catch { /* already gone */ }
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        const deadline = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill() } catch { /* already gone */ }
          }
        }, CLOSE_GRACE_MS)
        deadline.unref()
      }
    },
    // Internal: feed one framed line in (used by the WebSocket bridge and by the stdio readline).
    _emitLine: emitLine,
    _markClosed: () => {
      closed = true
    },
  }
}

/**
 * Our own isolated private app-server over stdio. `exe` is the resolved Codex executable; `env`
 * should already carry the isolated CODEX_HOME/HOME the caller wants (the lab helper builds it).
 */
export function createStdioTransport({ exe, cwd, env }) {
  if (typeof exe !== 'string' || exe.trim() === '') throw new Error('createStdioTransport: exe is required')
  const child = spawn(exe, ['app-server', '--stdio'], {
    cwd,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const transport = makeTransport({
    kind: 'stdio',
    shared: false,
    child,
    writeLine: (text) => { child.stdin.write(`${text}\n`) },
    close: () => { /* EOF via the shared close path is enough for stdio */ },
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed.length > 0) transport._emitLine(trimmed)
  })
  return transport
}

/**
 * Join an already-running shared server: the CLI's own per-client bridge child, then a WebSocket
 * handshake with no offered extensions over that byte pipe (path `/rpc`, as the desktop's own
 * `ws+unix://...:/rpc` URLs use). Fails loudly — and kills the bridge — when the socket does not
 * answer a clean upgrade, so a stale or foreign socket can never be mistaken for a connection.
 */
export async function createProxyTransport({ exe, sock, env, handshakeTimeoutMs = 6000 }) {
  if (typeof exe !== 'string' || exe.trim() === '') throw new Error('createProxyTransport: exe is required')
  if (typeof sock !== 'string' || sock.trim() === '') throw new Error('createProxyTransport: sock (socket path) is required')
  const child = spawn(exe, ['app-server', 'proxy', '--sock', sock], {
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let handshakeFailure = null
  const noteEarlyExit = (code) => {
    if (handshakeFailure === null) {
      handshakeFailure = new Error(`app-server proxy exited before the websocket handshake (code ${code})`)
    }
  }
  child.once('exit', noteEarlyExit)
  try {
    const duplex = Duplex.from({ readable: child.stdout, writable: child.stdin })
    const channel = await wsHandshake(duplex, { path: '/rpc', host: 'localhost', timeoutMs: handshakeTimeoutMs })
    child.off('exit', noteEarlyExit)
    if (handshakeFailure !== null) throw handshakeFailure
    const transport = makeTransport({
      kind: 'proxy',
      shared: true,
      child,
      writeLine: (text) => { channel.send(text) },
      close: () => {
        try { channel.close() } catch { /* gone */ }
      },
    })
    channel.onText = (text) => {
      const trimmed = text.trim()
      if (trimmed.length > 0) transport._emitLine(trimmed)
    }
    // The WebSocket closing is a close in its own right, even while the bridge child lingers.
    channel.onClose(() => {
      transport._markClosed()
      try { child.stdin.end() } catch { /* gone */ }
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        const deadline = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill() } catch { /* already gone */ }
          }
        }, CLOSE_GRACE_MS)
        deadline.unref()
      }
    })
    return transport
  } catch (error) {
    try { child.kill() } catch { /* already gone */ }
    const reason = handshakeFailure ?? error
    throw reason instanceof Error ? reason : new Error(String(reason))
  }
}
