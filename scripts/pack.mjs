#!/usr/bin/env node
/**
 * Pack the runtime plugin artifact into a standalone directory: portable plugin.json, mcp.json,
 * local marketplace entry, the single-tool MCP server, vendored engine/plugins, synced skills and
 * the sync manifest. Development scripts, overlays and tests are intentionally excluded.
 *
 *   node scripts/pack.mjs [--out <directory>] [--json]
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { REPO_ROOT } from './host-adaptation.mjs'
import { verifyManifest } from './lib/sync-core.mjs'

const RUNTIME_FILES = ['plugin.json', 'mcp.json', '.agents/plugins/marketplace.json', 'sync-manifest.json', 'README.md']
const RUNTIME_DIRS = ['mcp', 'vendor/superworker-core', 'skills', 'docs']

function parseArgs(argv) {
  const out = { out: join(REPO_ROOT, 'dist', 'codex-superworker'), json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') out.json = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--out') {
      if (i + 1 >= argv.length) throw new Error('--out needs a value')
      out.out = argv[++i]
    } else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

function countFiles(dir) {
  let count = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFiles(join(dir, entry.name))
    else if (entry.isFile()) count += 1
  }
  return count
}

try {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('usage: node scripts/pack.mjs [--out <directory>] [--json]')
    process.exit(0)
  }
  const out = resolve(options.out)
  const root = resolve(REPO_ROOT)
  if (out === root || root.startsWith(`${out}\\`) || root.startsWith(`${out}/`)) {
    throw new Error(`refusing to pack into ${out}: it contains the plugin repository itself`)
  }
  const integrity = verifyManifest(root)
  if (!integrity.ok) {
    const details = [...integrity.missing.map((p) => `MISSING ${p}`), ...integrity.changed.map((p) => `CHANGED ${p}`), ...integrity.extra.map((p) => `EXTRA ${p}`)]
    throw new Error(`refusing to pack: sync output does not match sync-manifest.json (${integrity.error ?? details.join('; ')}). Run node scripts/sync.mjs first.`)
  }
  for (const rel of RUNTIME_FILES) {
    if (!existsSync(join(root, rel))) throw new Error(`required runtime file missing: ${rel}`)
  }
  for (const rel of RUNTIME_DIRS) {
    const full = join(root, rel)
    if (!existsSync(full)) {
      if (rel === 'docs') continue
      throw new Error(`required runtime directory missing: ${rel}`)
    }
  }
  if (existsSync(out)) rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  let copied = 0
  for (const rel of RUNTIME_FILES) {
    const dest = join(out, rel)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(join(root, rel), dest)
    copied += 1
  }
  for (const rel of RUNTIME_DIRS) {
    const src = join(root, rel)
    if (!existsSync(src) || !statSync(src).isDirectory()) continue
    const dest = join(out, rel)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(src, dest, { recursive: true })
    copied += countFiles(src)
  }
  const packedCheck = verifyManifest(out)
  if (!packedCheck.ok) throw new Error(`packed artifact failed its own manifest check: ${JSON.stringify({ missing: packedCheck.missing, changed: packedCheck.changed, extra: packedCheck.extra })}`)
  const summary = { ok: true, out, files: copied, manifestFiles: integrity.manifest.files.length }
  if (options.json) console.log(JSON.stringify(summary, null, 2))
  else console.log(`[pack] wrote ${copied} files to ${out} (${integrity.manifest.files.length} managed files verified)`)
} catch (error) {
  console.error(`[pack] ERROR: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
