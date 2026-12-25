import { spawn, spawnSync } from 'node:child_process'
import { statSync, existsSync, readdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'

export function resolveCodexCli() {
  if (process.env.SW_CODEX_EXE) return probeVersion(process.env.SW_CODEX_EXE)
  const probe = spawnSync('codex', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  if (!probe.error && probe.status === 0) return { exe: 'codex', version: String(probe.stdout ?? '').trim() }
  const binRoot = join(process.env.LOCALAPPDATA ?? process.env.USERPROFILE ?? '', 'OpenAI', 'Codex', 'bin')
  if (existsSync(binRoot)) {
    try {
      for (const entry of readdirEntries(binRoot)) {
        const exe = join(binRoot, entry, 'codex.exe')
        if (existsSync(exe)) return probeVersion(exe)
      }
    } catch { /* unreadable bin root */ }
  }
  return null
}

function probeVersion(exe) {
  const probe = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  return { exe, version: !probe.error && probe.status === 0 ? String(probe.stdout ?? '').trim() : null }
}

function readdirEntries(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
}

function failure(method, code) {
  return Object.assign(new Error(`App server request failed (${code})`), { method, code })
}

function existingHome(path) {
  try {
    return isAbsolute(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}

export function labEnv({ codexHome, userHome }) {
  const env = { ...process.env, CODEX_HOME: codexHome, HOME: userHome, USERPROFILE: userHome }
  for (const k of Object.keys(env)) {
    if (/^(SW_|DSH_|SUPERWORKER_|OPENAI_|CODEX_(?!HOME$)|PLUGIN_)/i.test(k)) delete env[k]
  }
  return env
}

const reads = new Set(['initialize', 'thread/read', 'thread/turns/list', 'thread/items/list',
  'thread/queue/list', 'thread/goal/get'])
const inventory = new Set(['plugin/read', 'mcpServerStatus/list', 'mcpServer/resource/read'])

export function permitted(method, params, lab) {
  if (reads.has(method)) return true
  if (!lab) return false
  if (inventory.has(method) || method === 'project/create') return true
  if (method === 'thread/unsubscribe') return Boolean(params.threadId)
  if (method === 'thread/list') return Boolean(params.projectId) && params.includedThreadIds?.length === 1
  if (method === 'thread/start') return params.ephemeral === true && params.allowProviderModelFallback === false
  return method === 'mcpServer/tool/call' && params.server === 'sw_draft_probe'
    && params.tool === 'draft_probe' && JSON.stringify(params.arguments) === '{}'
}

export function openAppServer(expected, signal, lab = false) {
  if (!existingHome(expected.codexHome)) throw failure('initialize', 'invalid-codex-home')
  if (signal?.aborted) throw failure('initialize', 'aborted')
  const cli = resolveCodexCli()
  if (!cli?.version) throw failure('initialize', 'codex-unavailable')
  const child = spawn(cli.exe, ['app-server', '--stdio'], {
    cwd: expected.workspace,
    env: labEnv(expected),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  let nextId = 0
  let closed = false
  function close() {
    if (closed) return
    closed = true
    signal?.removeEventListener('abort', close)
    // EOF lets app-server shut down the MCP processes it owns. A hard kill
    // first can strand their stdio handles on Windows.
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const deadline = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        child.stdout.destroy()
      }, 5000)
      deadline.unref()
      child.once('exit', () => {
        clearTimeout(deadline)
        child.stdout.destroy()
      })
    }
    lines.close()
    child.stdout.resume()
    for (const { method, reject } of pending.values()) {
      reject(failure(method, signal?.aborted ? 'aborted' : 'transport-unavailable'))
    }
    pending.clear()
  }
  signal?.addEventListener('abort', close, { once: true })
  child.once('error', close)
  child.once('close', close)
  child.stdin.on('error', close)
  child.stdout.on('error', close)
  lines.on('line', line => {
    let message
    try { message = JSON.parse(line) } catch { return }
    const request = pending.get(message?.id)
    if (!request || message?.method) return
    pending.delete(message.id)
    if (message.error || !Object.hasOwn(message, 'result')) {
      const code = Number.isSafeInteger(message.error?.code) ? message.error.code : 'invalid-response'
      request.reject(failure(request.method, code))
    } else {
      request.resolve(message.result)
    }
  })
  return {
    close,
    rpc(method, params) {
      if (!permitted(method, params, lab)) return Promise.reject(failure(method, 'forbidden'))
      if (closed) return Promise.reject(failure(method, 'transport-unavailable'))
      const id = ++nextId
      let request
      try { request = JSON.stringify({ id, method, params }) } catch {
        return Promise.reject(failure(method, 'invalid-request'))
      }
      return new Promise((resolve, reject) => {
        pending.set(id, { method, resolve, reject })
        child.stdin.write(`${request}\n`)
      })
    },
    initialized() {
      if (!closed) child.stdin.write('{"method":"initialized"}\n')
    },
  }
}
