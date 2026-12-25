// Test-only desktop stand-in for the launcher lab: it joins the launch exactly the way the
// real desktop does — reads the one per-launch WS URL from its (scrubbed) environment,
// dials the endpoint, handshakes, pins the home, and stays alive — so the launcher sees a
// validated desktop peer. A tiny loopback control port (printed on stdout as
// `CONTROL <port>`) lets the test drive the lifecycle without touching the launcher:
//   drop      — destroy the connection while the process stays alive (window closed to tray)
//   reconnect — dial again as the same process (temporary disconnection and recovery)
//   crash     — exit non-zero without cleanup (abnormal desktop exit)
//   quit      — exit 0 (true desktop exit)
// Offline only: never sends a prompt, never touches a user server, works only against the
// endpoint the launcher handed it.
import { createServer, createConnection } from 'node:net'
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { isAbsolute, resolve } from 'node:path'

const [, , wsClientModule, codexHome, controlInfoPath] = process.argv
if (typeof wsClientModule !== 'string' || typeof codexHome !== 'string' || typeof controlInfoPath !== 'string') {
  console.error('usage: node launcher-surrogate.mjs <mcp/desktop/wsclient.mjs> <expected codexHome> <control-info-file>')
  process.exit(3)
}
const { wsHandshake, WsChannel } = await import(pathToFileURL(resolve(wsClientModule)).href)
const url = process.env.CODEX_APP_SERVER_WS_URL
if (typeof url !== 'string' || url === '') {
  console.error('CODEX_APP_SERVER_WS_URL was not provided to this process tree')
  process.exit(3)
}
const isWindowsPipe = /^ws\+unix:\/\/localhost\/\/\.\\pipe\\swd-[0-9a-f]{32}:\/rpc$/.test(url)
const isDirectSocket = /^ws\+unix:\/\/localhost\/\/.+\/rpc$/.test(url) && url.includes('/') && !url.includes('\\pipe\\')
if (!isWindowsPipe && !isDirectSocket) {
  console.error(`unexpected launch URL shape: ${url}`)
  appendInfo(`BAD-URL ${url}`)
  process.exit(3)
}

function socketTarget() {
  if (isWindowsPipe) return { pipeName: url.match(/pipe\\([^:]+):/)[1] }
  const path = url.match(/^ws\+unix:\/\/localhost\/\/(.+):\/rpc$/)[1]
  return { sockPath: path }
}

let channel = null
let socket = null
const seenEvents = []
const appendInfo = (line) => {
  try { appendFileSync(controlInfoPath, `${line}\n`, 'utf8') } catch { /* best effort diagnostics */ }
}

async function dial() {
  const target = socketTarget()
  socket = isWindowsPipe
    ? createConnection(`\\\\.\\pipe\\${target.pipeName}`)
    : createConnection({ path: target.sockPath })
  await new Promise((resolveConnect, rejectConnect) => {
    const onError = (error) => { socket.off('connect', onConnect); rejectConnect(error) }
    const onConnect = () => { socket.off('error', onError); resolveConnect() }
    socket.once('error', onError)
    socket.once('connect', onConnect)
  })
  const duplex = socket
  await wsHandshake(duplex, { path: '/rpc', host: 'localhost', timeoutMs: 12000 })
  channel = new WsChannel(duplex)
  let nextId = 0
  const pending = new Map()
  channel.onText = (text) => {
    let message
    try { message = JSON.parse(text) } catch { return }
    if (message?.method !== undefined) {
      seenEvents.push({ method: message.method, params: message.params ?? null, at: Date.now() })
      return
    }
    const entry = pending.get(message?.id)
    if (entry === undefined) return
    pending.delete(message.id)
    entry(message)
  }
  const call = (method, params = {}) => new Promise((resolveCall, rejectCall) => {
    const id = ++nextId
    pending.set(id, (message) => {
      if (message.error !== undefined && message.error !== null) rejectCall(new Error(`${method} failed (${message.error.code})`))
      else if (!Object.hasOwn(message, 'result')) rejectCall(new Error(`${method} answered neither result nor error`))
      else resolveCall(message.result)
    })
    channel.send(JSON.stringify({ id, method, params }))
  })
  const init = await call('initialize', { clientInfo: { name: 'sw-desktop-surrogate', version: '0.1.0' }, capabilities: { experimentalApi: true } })
  const answeredHome = String(init?.codexHome ?? '')
  if (resolve(answeredHome).toLowerCase() !== resolve(codexHome).toLowerCase()) {
    console.error(`the service answered from an unexpected codexHome: ${answeredHome}`)
    process.exit(3)
  }
  channel.send(JSON.stringify({ method: 'initialized', params: {} }))
  const identity = await call('server/diagnostics', {})
  console.log(`READY ${identity?.process?.id ?? '?'}`)
  appendInfo(`READY ${identity?.process?.id ?? '?'}`)
}

const control = createServer((client) => {
  const lines = createInterface({ input: client })
  lines.on('line', async (line) => {
    const command = line.trim()
    if (command === 'drop') {
      try { socket?.destroy() } catch { /* already gone */ }
      client.write('dropped\n')
    } else if (command === 'reconnect') {
      try { await dial() } catch (error) {
        client.write(`reconnect-failed ${error instanceof Error ? error.message : String(error)}\n`)
        return
      }
      client.write('reconnected\n')
    } else if (command.startsWith('saw ')) {
      let wanted = {}
      try { wanted = JSON.parse(command.slice('saw '.length)) } catch { wanted = {} }
      const hit = seenEvents.some((event) => {
        if (event.method === 'thread/started') return event.params?.thread?.id === wanted.threadId
        if (event.method === 'thread/name/updated') {
          return event.params?.threadId === wanted.threadId
            && (event.params?.threadName === wanted.name || event.params?.name === wanted.name)
        }
        return false
      })
      client.write(hit ? 'saw-yes\n' : 'saw-no\n')
    } else if (command === 'crash') {
      client.destroy()
      process.exit(70)
    } else if (command === 'quit') {
      client.end('quitting\n')
      try { socket?.destroy() } catch { /* already gone */ }
      setTimeout(() => process.exit(0), 50).unref()
    } else if (command === 'ping') {
      client.write('pong\n')
    }
  })
})
control.listen(0, '127.0.0.1', () => {
  console.log(`CONTROL ${control.address().port}`)
  appendInfo(`CONTROL ${control.address().port}`)
})

// Stay alive no matter what the (ignored) stdio does — the real desktop bootstrap behaves
// the same way: only its own exit or an explicit quit ends it.
setInterval(() => {}, 1 << 30)
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))

await dial().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`surrogate dial failed: ${message}`)
  appendInfo(`DIAL-FAILED ${message}`)
  process.exit(3)
})
