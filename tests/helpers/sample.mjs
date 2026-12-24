// Build small isolated .superworker samples with the selected engine, never in real workspaces.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

let enginePromises = new Map()
export async function loadEngine(coreDir) {
  let promise = enginePromises.get(coreDir)
  if (promise === undefined) {
    promise = import(pathToFileURL(join(coreDir, 'dist', 'index.mjs')).href)
    enginePromises.set(coreDir, promise)
  }
  return promise
}

function parseNodeId(stdout, label) {
  const match = /Node created: ([0-9a-f-]{36})/.exec(stdout)
  if (match === null) throw new Error(`sample: ${label} did not report a node id: ${stdout}`)
  return match[1]
}

/**
 * Create a deterministic sample workspace at `root` (must be an isolated temp dir).
 * `claimed: true` starts cycle `demo` over alpha/beta (which pins/holds a node);
 * `claimed: false` only colors the cycle in, leaving holding empty so a claim is still needed.
 */
export async function createSampleWorkspace({ root, coreDir, pluginsDir, homeDir, claimed = true }) {
  mkdirSync(root, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  const engine = await loadEngine(coreDir)
  const io = {
    root,
    pluginsDir,
    homeDir,
    drivingHost: 'codex',
    language: 'zh',
    readInput: () => Promise.reject(new Error('no input stream in sample builder')),
  }
  const run = async (argv) => {
    const result = await engine.answer(argv, io)
    if (result.code !== 0) {
      throw new Error(`sample builder failed (${result.code}): ${argv.join(' ')}\n${result.stdout}\n${result.stderr}`)
    }
    return result.stdout
  }
  await run(['init', '--no-own-repo', '--preset', 'code'])
  const alphaId = parseNodeId(await run(['dag', 'add', 'Alpha sample node']), 'dag add alpha')
  const betaId = parseNodeId(await run(['dag', 'add', 'Beta sample node']), 'dag add beta')
  if (claimed) {
    await run(['cycle', 'start', 'demo', '--title', 'Sample read-only line', '--nodes', `${alphaId},${betaId}`])
  } else {
    await run(['cycle', 'create', 'demo', '--title', 'Sample unclaimed line'])
    await run(['cycle', 'add', 'demo', alphaId, betaId])
  }
  return { root, homeDir, alphaId, betaId, cycleId: 'demo' }
}

function walkEntries(dir, base, out) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    const full = join(dir, entry.name)
    const rel = relative(base, full).split(sep).join('/')
    if (entry.isDirectory()) {
      out[`${rel}/`] = 'dir'
      walkEntries(full, base, out)
    } else if (entry.isFile()) {
      out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex')
    }
  }
}

/** Content fingerprint of a directory tree (paths, directories and file hashes). */
export function snapshotTree(dir) {
  const out = {}
  if (statSync(dir).isDirectory()) walkEntries(dir, dir, out)
  return out
}
