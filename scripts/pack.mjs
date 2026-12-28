#!/usr/bin/env node
/**
 * Pack the runtime plugin artifact into a standalone directory: portable plugin.json, mcp.json,
 * local marketplace entry, the single-tool MCP server, vendored engine/plugins, synced skills,
 * the standalone panel bundle and theme bridge (vendor/superworker-ui), the sync manifest, the
 * shared desktop launcher, the user-level installer, the environment diagnostics CLI and the
 * agent-facing guides (AGENTS.md entry signpost, INSTALL.md install and recovery guide).
 * Development scripts and tests are intentionally excluded.
 *
 * The output directory is written safely: a fresh path is created, an empty one filled, and an
 * existing one accepted only when it is this plugin's own prior pack output (its sync-manifest.json
 * present, every file on disk owned) — anything else is refused by name with the original files
 * left standing, and only the owned top-level entries of a verified prior output are cleared.
 *
 *   node scripts/pack.mjs [--out <directory>] [--json]
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { REPO_ROOT, verifyManifest } from './lib/sync-core.mjs'

const RUNTIME_FILES = ['plugin.json', 'mcp.json', '.agents/plugins/marketplace.json', 'sync-manifest.json', 'README.md', 'AGENTS.md', 'INSTALL.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']
const RUNTIME_DIRS = ['mcp', 'vendor/superworker-core', 'vendor/superworker-ui', 'skills', 'docs', 'launcher', 'install', 'diagnostics']
/** The top-level entries a pack output owns (files and the roots of the copied trees). */
const OUTPUT_OWNED_TOP = [...RUNTIME_FILES.filter(name => !name.includes('/')), '.agents', ...RUNTIME_DIRS]
/** The top-level names those entries cover: their first path segment, directories included. */
const OUTPUT_OWNED_TOP_NAMES = new Set(OUTPUT_OWNED_TOP.map((name) => name.split('/')[0]))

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

/** Whether two paths name the same directory, case-insensitively where the platform does. */
function samePath(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Every file under `dir`, as forward-slash paths relative to `base`. */
function walkFiles(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, base, out)
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join('/'))
  }
  return out
}

/**
 * Whether an existing directory is safe to pack into, judged before anything is touched. A fresh
 * path is the pack's own to create; an existing one must be empty or a prior output of this very
 * plugin — recognizable by its `sync-manifest.json` naming `codex-superworker`, with every file
 * on disk accounted for by the manifest or by the trees the pack itself copies, and every
 * top-level directory one the output owns. Anything else (unrelated files or directories, a
 * tampered manifest, a symlink or junction) is refused by name and the directory is left
 * byte-for-byte as it stood, so a mistyped `--out` can never delete someone else's files.
 */
function assertSafeOutputDirectory(out, root) {
  if (!existsSync(out)) return { ownedTop: [] }
  if (!statSync(out).isDirectory()) throw new Error(`refusing to pack into ${out}: it exists and is not a directory`)
  const real = realpathSync(out)
  if (!samePath(real, out)) {
    throw new Error(`refusing to pack into ${out}: it is a symlink or junction pointing at ${real}; packing follows the link instead of writing where it was aimed`)
  }
  if (out === root || root.startsWith(`${out}${sep}`) || root.startsWith(`${out}/`)) {
    throw new Error(`refusing to pack into ${out}: it contains the plugin repository itself`)
  }
  const entries = readdirSync(out, { withFileTypes: true })
  if (entries.length === 0) return { ownedTop: OUTPUT_OWNED_TOP }
  const ownedFiles = new Set(RUNTIME_FILES)
  // The trees the pack copies wholesale are owned exactly by what this pack will write into them
  // (read from the checkout's own sources): a prior output may hold only those, the manifest's
  // managed files, and the runtime files — anything else inside is a stranger the pack refuses to
  // clear, naming it instead of deleting it.
  for (const dirName of ['mcp', 'docs', 'launcher', 'install', 'diagnostics']) {
    for (const rel of walkFiles(join(root, dirName))) ownedFiles.add(`${dirName}/${rel}`)
  }
  const manifestPath = join(out, 'sync-manifest.json')
  let manifest = null
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (parsed?.plugin === 'codex-superworker' && Array.isArray(parsed.files)) manifest = parsed
    } catch {
      manifest = null
    }
  }
  if (manifest === null) {
    throw new Error(
      `refusing to pack into ${out}: it is not empty and does not carry this plugin's own sync-manifest.json, ` +
      `so its contents are not a prior pack output; pick a fresh directory. Found: ${entries.map((entry) => entry.name).join(', ')}`,
    )
  }
  for (const entry of manifest.files) ownedFiles.add(entry.path)
  const unowned = walkFiles(out).filter((rel) => !ownedFiles.has(rel))
  if (unowned.length > 0) {
    throw new Error(
      `refusing to pack into ${out}: it holds ${unowned.length} file(s) this plugin's pack output does not own ` +
        `(delete them or pick a fresh directory): ${unowned.join(', ')}`,
    )
  }
  // Ownership judges directories too, not only files: a stranger directory — an empty one above
  // all — leaves no file for the check above to catch, yet would ride every future pack output
  // once it slips in. Refused by name like a stranger file, never deleted; only the owned
  // top-level entries are cleared below.
  const strangerDirs = entries
    .filter((entry) => entry.isDirectory() && !OUTPUT_OWNED_TOP_NAMES.has(entry.name))
    .map((entry) => entry.name)
  if (strangerDirs.length > 0) {
    throw new Error(
      `refusing to pack into ${out}: it holds ${strangerDirs.length} directory(ies) this plugin's pack output does not own ` +
        `(delete them or pick a fresh directory): ${strangerDirs.join(', ')}`,
    )
  }
  // A prior output whose manifest predates this pack may hold files the new pack no longer writes
  // (a tree that shrank upstream); those are owned and are cleared below, so the fresh output
  // verifies clean.
  return { ownedTop: OUTPUT_OWNED_TOP }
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
  // Ownership and canonical-path checks run before anything is removed: a directory that is not
  // empty, not this plugin's own prior output, or reached through a symlink is refused by name
  // with every original file left standing.
  const safety = assertSafeOutputDirectory(out, root)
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
  // Clear only the owned top-level entries of a verified prior output (never a wholesale
  // recursive delete of the directory itself), then write the complete new output.
  for (const name of safety.ownedTop) {
    const target = join(out, ...name.split('/'))
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  }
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
