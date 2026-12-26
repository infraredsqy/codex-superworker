#!/usr/bin/env node
/**
 * The Codex SuperWorker plugin's only MCP server: one stdio tool named `superworker`.
 *
 * A thin shell mirroring `antigravity-superworker/mcp/superworker-mcp.mjs`: every Core word is
 * forwarded straight to `engine.answer(argv, io)` with Codex's unified host executor (`codex`,
 * `dsh`, `antigravity`). The only plugin-local helper word is `node docs`.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHostExecutor } from './cycle-advance.mjs'
import { gitMainRootOf } from './desktop/executor.mjs'
import { createHostsProbe } from './hosts-probe.mjs'
import { nodeHelpText, runNodeDocs } from './planning-writes.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(MODULE_DIR, '..')
const DEFAULT_VENDOR_ROOT = join(PLUGIN_ROOT, 'vendor', 'superworker-core')
const PROTOCOL_VERSION = '2025-03-26'
const TOOL_NAME = 'superworker'
const HELP_WORDS = new Set(['help', '--help', '-h'])
const CWD_FREE_WORDS = new Set(['hosts', 'roster', 'version', 'help'])

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    word: {
      type: 'string',
      description: 'The SuperWorker word to answer or run ("help" answers the index).',
    },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'The rest of the word line.',
    },
    help: {
      type: 'boolean',
      description: 'true: answer the index (no word), that word\'s own page (word only), or that exact call\'s page (word plus args), instead of running it.',
    },
    cwd: {
      type: 'string',
      description: 'Absolute path to the active workspace root (required for workspace-scoped commands).',
    },
    docs: {
      type: 'object',
      description: 'Optional helper payload for word:"node", args:["docs"]: node id -> { "intention"?, "spec"? }.',
      additionalProperties: { type: 'object' },
    },
  },
  additionalProperties: false,
}

function objectOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

export function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

export function validateToolArguments(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} }
  const value = objectOf(raw)
  if (value === null) return { ok: false, error: 'superworker arguments must be a JSON object' }
  for (const key of Object.keys(value)) {
    if (!['word', 'args', 'help', 'cwd', 'docs'].includes(key)) {
      return { ok: false, error: `unknown superworker argument "${key}" (allowed: word, args, help, cwd, docs)` }
    }
  }
  const out = {}
  if (value.word !== undefined) {
    if (typeof value.word !== 'string' || value.word.trim() === '') {
      return { ok: false, error: 'word must be a non-empty string' }
    }
    out.word = value.word
  }
  if (value.args !== undefined) {
    if (!Array.isArray(value.args) || value.args.some((item) => typeof item !== 'string')) {
      return { ok: false, error: 'args must be an array of strings' }
    }
    out.args = [...value.args]
  }
  if (value.help !== undefined) {
    if (typeof value.help !== 'boolean') return { ok: false, error: 'help must be true or false' }
    out.help = value.help
  }
  if (value.cwd !== undefined) {
    if (typeof value.cwd !== 'string') return { ok: false, error: 'cwd must be a string containing an absolute directory path' }
    out.cwd = value.cwd
  }
  if (out.args !== undefined && out.args.length > 0 && out.word === undefined) {
    return { ok: false, error: 'args were given without word' }
  }
  if (value.docs !== undefined) {
    const payload = objectOf(value.docs)
    if (payload === null) return { ok: false, error: 'docs must be a JSON object mapping node ids to { intention?, spec? }' }
    out.docs = payload
  }
  return { ok: true, value: out }
}

export function argvOf(args = {}) {
  const word = typeof args.word === 'string' && args.word !== '' ? args.word : undefined
  const rest = Array.isArray(args.args) ? args.args.filter((item) => typeof item === 'string') : []
  if (args.help === true) {
    if (word === undefined) return ['help']
    const last = rest[rest.length - 1]
    return last === '--help' || last === '-h' ? [word, ...rest] : [word, ...rest, '--help']
  }
  if (word === undefined) return ['help']
  return [word, ...rest]
}

export function isHelpOnly(args = {}, argv = []) {
  if (args.help === true) return true
  const word = argv[0]
  if (word === undefined || HELP_WORDS.has(word)) return true
  const last = argv[argv.length - 1]
  return last === '--help' || last === '-h'
}

export function hostGitRunner() {
  return {
    run(cwd, args) {
      return new Promise((resolveRun) => {
        let stdout = ''
        let stderr = ''
        let finished = false
        const finish = (result) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          resolveRun(result)
        }
        let child
        try {
          child = spawn('git', [...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        } catch (error) {
          resolveRun({ code: 127, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n` })
          return
        }
        const timer = setTimeout(() => {
          try { child.kill() } catch { /* already gone */ }
          finish({ code: 1, stdout, stderr: `${stderr}git timed out\n` })
        }, 5000)
        child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
        child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
        child.on('error', (error) => finish({ code: 127, stdout, stderr: `${stderr}${error.message}\n` }))
        child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }))
      })
    },
  }
}

async function readPluginMetadata() {
  let version = '0.1.2'
  let language = 'zh'
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf8'))
    if (typeof manifest?.version === 'string' && manifest.version.length > 0) version = manifest.version
  } catch { /* keep packaged fallback */ }
  try {
    const syncManifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'sync-manifest.json'), 'utf8'))
    if (typeof syncManifest?.language === 'string' && syncManifest.language.length > 0) language = syncManifest.language
  } catch { /* keep packaged fallback */ }
  return { version, language }
}

function resolveLedgerRoot(cwd) {
  if (existsSync(join(cwd, '.superworker'))) return cwd
  const main = gitMainRootOf(cwd)
  if (main.ok && existsSync(join(main.repoRoot, '.superworker'))) return main.repoRoot
  return cwd
}

function validateAbsoluteDirectory(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: 'cwd is required and must be an absolute path to the workspace root' }
  }
  if (!isAbsolute(raw)) return { ok: false, error: `cwd must be an absolute path: ${JSON.stringify(raw)}` }
  let info
  try {
    info = statSync(raw)
  } catch (error) {
    return { ok: false, error: `cwd does not exist or cannot be read: ${raw} (${error?.code ?? 'error'})` }
  }
  if (!info.isDirectory()) return { ok: false, error: `cwd is not a directory: ${raw}` }
  return { ok: true, path: resolve(raw) }
}

function engineResult(outcome, engine, argv) {
  let stdout = outcome.stdout ?? ''
  if (typeof engine?.longResultPointerOf === 'function') {
    const wordKey = argv.length >= 2 ? `${argv[0]} ${argv[1]}` : (argv[0] ?? '')
    const pointer = engine.longResultPointerOf(stdout, wordKey)
    if (pointer !== null && pointer !== undefined) stdout = `${stdout}\n(${pointer})\n`
  }
  const stderr = outcome.stderr ?? ''
  const text = `${stdout}${stderr}${outcome.code === 0 ? '' : `\n(exit code ${outcome.code})`}`
  return {
    content: [{ type: 'text', text }],
    ...(outcome.code === 0 ? {} : { isError: true }),
  }
}

export function createMcpHandler({
  vendorRoot = DEFAULT_VENDOR_ROOT,
  homeDir,
  language,
  gitRunner = hostGitRunner(),
  hostsProbe,
  dshDeps,
  dshEnv,
  dshTimeouts,
  desktop,
} = {}) {
  let enginePromise
  const getEngine = () => {
    if (enginePromise === undefined) {
      enginePromise = import(pathToFileURL(join(vendorRoot, 'dist', 'index.mjs')).href)
    }
    return enginePromise
  }
  const pluginsDir = join(vendorRoot, 'plugins')
  const metadataPromise = readPluginMetadata()

  async function callTool(rawArgs) {
    const parsed = validateToolArguments(rawArgs)
    if (!parsed.ok) return toolError(parsed.error)
    const args = parsed.value
    const argv = argvOf(args)
    const helpOnly = isHelpOnly(args, argv)
    const metadata = await metadataPromise
    const chosenLanguage = language ?? metadata.language

    if (argv[0] === 'node') {
      if (helpOnly) return { content: [{ type: 'text', text: nodeHelpText(chosenLanguage) }] }
      if (argv[1] !== 'docs') return toolError(`unknown node sub-verb "${argv[1] ?? ''}" (expected "node docs")`)
      const dir = validateAbsoluteDirectory(args.cwd)
      if (!dir.ok) return toolError(dir.error)
      const projectRoot = resolveLedgerRoot(dir.path)
      const written = runNodeDocs({ projectRoot, docs: args.docs })
      return written.ok ? { content: [{ type: 'text', text: written.text }] } : toolError(written.error)
    }

    if (args.docs !== undefined) return toolError('docs is only supported for word:"node", args:["docs"]')

    const noCwdNeeded = helpOnly || CWD_FREE_WORDS.has(argv[0])
    let threadCwd
    let root
    if (args.cwd !== undefined && args.cwd.trim() !== '') {
      const dir = validateAbsoluteDirectory(args.cwd)
      if (!dir.ok) return toolError(dir.error)
      threadCwd = dir.path
      root = resolveLedgerRoot(dir.path)
    } else if (!noCwdNeeded) {
      return toolError('cwd is required and must be an absolute path to the workspace root')
    } else {
      root = homeDir ?? homedir()
      threadCwd = root
    }

    const engine = await getEngine()
    const probe = hostsProbe ?? createHostsProbe({
      engine,
      vendorRoot,
      env: dshEnv ?? process.env,
      homeDir,
    })
    const executor = createHostExecutor({
      engine,
      root,
      threadCwd,
      vendorRoot,
      pluginsDir,
      homeDir,
      probe,
      dshDeps,
      dshEnv,
      dshTimeouts,
      desktop,
    })

    const outcome = await engine.answer(argv, {
      root,
      pluginsDir,
      packageRoot: vendorRoot,
      drivingHost: 'codex',
      language: chosenLanguage,
      executor,
      openerAvailable: true,
      hostsProbe: probe,
      preflightHost: probe.preflight,
      git: gitRunner,
      readInput: () => Promise.reject(new Error('an MCP tool call has no input stream')),
      ...(homeDir === undefined ? {} : { homeDir }),
    })
    return engineResult(outcome, engine, argv)
  }

  return async function handleMessage(message) {
    const object = objectOf(message)
    if (object === null) return jsonRpcError(null, -32600, 'Invalid Request')
    const hasId = Object.prototype.hasOwnProperty.call(object, 'id')
    const id = hasId ? object.id : null
    const method = object.method
    const params = objectOf(object.params) ?? {}
    if (!hasId) return null
    if (method === 'initialize') {
      const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0
        ? params.protocolVersion
        : PROTOCOL_VERSION
      const metadata = await metadataPromise
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'codex-superworker', version: metadata.version },
      })
    }
    if (method === 'ping') return jsonRpcResult(id, {})
    if (method === 'tools/list') {
      const engine = await getEngine()
      const index = engine.describe()
      const what = (index.shape.split('\n')[0] ?? 'superworker — the pipeline words').trim()
      return jsonRpcResult(id, {
        tools: [{
          name: TOOL_NAME,
          description: `${what}. Use cwd for the workspace. help:true gives the index or help for the supplied word and args. Omit help to run the word.`,
          inputSchema: INPUT_SCHEMA,
        }],
      })
    }
    if (method === 'tools/call') {
      if (params.name !== TOOL_NAME) {
        return jsonRpcResult(id, toolError(`Unknown tool: ${String(params.name ?? '')}`))
      }
      try {
        return jsonRpcResult(id, await callTool(params.arguments))
      } catch (error) {
        return jsonRpcResult(id, toolError(error instanceof Error ? error.message : String(error)))
      }
    }
    return jsonRpcError(id, -32601, `Method not found: ${String(method ?? '')}`)
  }
}

function isMainModule() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  const self = resolve(fileURLToPath(import.meta.url))
  const target = resolve(entry)
  return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
}

if (isMainModule()) {
  const vendorRoot = process.env.SW_MCP_VENDOR_ROOT || DEFAULT_VENDOR_ROOT
  const handle = createMcpHandler({ vendorRoot })
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let queue = Promise.resolve()
  const write = (payload) => {
    try { process.stdout.write(`${JSON.stringify(payload)}\n`) } catch { /* closed pipe */ }
  }
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    queue = queue.then(async () => {
      let message
      try {
        message = JSON.parse(trimmed)
      } catch {
        write(jsonRpcError(null, -32700, 'Parse error'))
        return
      }
      const response = await handle(message)
      if (response !== null) write(response)
    }).catch((error) => {
      process.stderr.write(`[codex-superworker-mcp] ${error instanceof Error ? error.stack || error.message : String(error)}\n`)
    })
  })
}
