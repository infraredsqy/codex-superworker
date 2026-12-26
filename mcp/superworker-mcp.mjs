#!/usr/bin/env node
/**
 * The Codex SuperWorker plugin's only MCP server: one stdio tool named `superworker`.
 *
 * The shared MCP module comes from Antigravity. Codex owns workspace resolution,
 * its local host probe and the executor used by Core.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHostExecutor } from './cycle-advance.mjs'
import { gitMainRootOf } from './desktop/executor.mjs'
import { createHostsProbe } from './hosts-probe.mjs'
import { createToolHandler, engineResult, runStdio, toolError } from './shared/server.mjs'
export { argvOf, isHelpOnly, toolError, validateToolArguments } from './shared/server.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(MODULE_DIR, '..')
const DEFAULT_VENDOR_ROOT = join(PLUGIN_ROOT, 'vendor', 'superworker-core')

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

function readPluginMetadata() {
  let version = '0.1.5'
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
  const main = gitMainRootOf(cwd)
  if (main.ok && main.association === 'worktree' && existsSync(join(main.repoRoot, '.superworker'))) {
    return main.repoRoot
  }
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
  const pluginsDir = join(vendorRoot, 'plugins')
  const metadata = readPluginMetadata()
  const serverInfo = { name: 'codex-superworker', version: metadata.version }
  return createToolHandler({ serverInfo, vendorRoot, callTool })

  async function callTool({ engine, argv, cwd, noCwdNeeded }) {
    let threadCwd
    let root
    if (cwd !== undefined && cwd.trim() !== '') {
      const dir = validateAbsoluteDirectory(cwd)
      if (!dir.ok) return toolError(dir.error)
      threadCwd = dir.path
      root = resolveLedgerRoot(dir.path)
    } else if (!noCwdNeeded) {
      return toolError('cwd is required and must be an absolute path to the workspace root')
    } else {
      root = homeDir ?? homedir()
      threadCwd = root
    }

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
      language: language ?? metadata.language,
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
}

function isMainModule() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  const self = resolve(fileURLToPath(import.meta.url))
  const target = resolve(entry)
  return process.platform === 'win32' ? self.toLowerCase() === target.toLowerCase() : self === target
}

if (isMainModule()) {
  runStdio(createMcpHandler({ vendorRoot: process.env.SW_MCP_VENDOR_ROOT || DEFAULT_VENDOR_ROOT }))
}
