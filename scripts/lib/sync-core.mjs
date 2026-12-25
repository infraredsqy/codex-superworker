/**
 * The deterministic sync core: read the chosen DSH superworker-core inputs (read-only), copy the
 * engine bundle and plugins, flatten the selected-language skills into Codex plugin `skills/`,
 * rewrite cross-skill links, apply the scripted Codex host adaptations, and return every managed
 * file with a provenance manifest. No timestamps or absolute upstream paths enter the output.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import {
  PHASE1_ACTION_DOCS,
  SUPPORTED_LANGS,
  bannerFor,
  insertAfterFrontmatter,
  patchesFor,
  qualifyPhase1ActionDocs,
  readReplacements,
} from '../host-adaptation.mjs'

export { SUPPORTED_LANGS }

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function byCodepoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function walkFiles(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodepoint(a.name, b.name))
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, base, out)
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join('/'))
  }
  return out
}

function upstreamCommit(upstreamRoot) {
  try {
    const result = spawnSync('git', ['-C', upstreamRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    })
    if (result.error !== undefined || result.status !== 0) return null
    const value = String(result.stdout ?? '').trim()
    return /^[0-9a-f]{7,64}$/i.test(value) ? value : null
  } catch {
    return null
  }
}

function collectChosenSkills(vendorFiles, lang) {
  const byMethod = new Map()
  for (const key of vendorFiles.keys()) {
    const match = /^plugins\/([^/]+)\/skills\/([^/]+)\/([^/]+)\/(.+)$/.exec(key)
    if (match === null) continue
    const [, plugin, skillLang, method, rest] = match
    if (!['en', 'zh'].includes(skillLang)) continue
    const prefix = `plugins/${plugin}/skills/${skillLang}/${method}/`
    if (!vendorFiles.has(`${prefix}SKILL.md`)) continue
    let list = byMethod.get(method)
    if (list === undefined) {
      list = []
      byMethod.set(method, list)
    }
    const conflict = list.find((item) => item.plugin !== plugin)
    if (conflict !== undefined) {
      throw new Error(`skill ${method} is declared by multiple plugins: ${conflict.plugin} and ${plugin}`)
    }
    list.push({ plugin, lang: skillLang, method, prefix })
  }
  const chosen = []
  for (const method of [...byMethod.keys()].sort(byCodepoint)) {
    const candidates = byMethod.get(method).slice().sort((a, b) => byCodepoint(`${a.plugin}/${a.lang}`, `${b.plugin}/${b.lang}`))
    const picked = candidates.find((c) => c.lang === lang) ?? candidates.find((c) => c.lang === 'en') ?? candidates[0]
    chosen.push(picked)
  }
  return chosen
}

const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g

function isExternalHref(href) {
  return /^(?:https?:|mailto:|data:|#|\/)/i.test(href)
}

function collectSkillTree(vendorFiles, chosen, lang) {
  const files = new Map()
  const originOf = new Map()
  for (const entry of chosen) {
    for (const [key, bytes] of vendorFiles) {
      if (!key.startsWith(entry.prefix)) continue
      const inside = key.slice(entry.prefix.length)
      const dest = `skills/${entry.method}/${inside}`
      // Skill markdown is normalized to LF so link rewriting and anchored host patches behave the
      // same on a CRLF Git worktree checkout. Vendored engine/plugin bytes stay verbatim.
      files.set(dest, dest.endsWith('.md') ? Buffer.from(bytes.toString('utf8').replace(/\r\n?/g, '\n'), 'utf8') : Buffer.from(bytes))
      originOf.set(dest, { origin: `packages/superworker-core/${key}`, kind: 'skill' })
    }
  }
  return { files, originOf }
}

function rewriteSkillLinks(vendorFiles, chosen, files, originOf) {
  const prefixes = chosen.map((entry) => ({ ...entry, prefixKey: entry.prefix }))
  const ownerOf = (targetKey) => prefixes.find((entry) => targetKey.startsWith(entry.prefixKey))
  // Only skill markdown is rewritten; vendored engine/plugin docs (activation guides included)
  // must remain byte-for-byte upstream copies.
  const queue = [...files.keys()].filter((key) => key.startsWith('skills/') && key.endsWith('.md'))
  const seen = new Set(queue)

  const addShared = (targetKey) => {
    let sharedRest
    const langMatch = /^plugins\/[^/]+\/shared\/(?:en|zh)\/(.+)$/.exec(targetKey)
    if (langMatch !== null) sharedRest = langMatch[1]
    else {
      const plain = /^plugins\/[^/]+\/shared\/(.+)$/.exec(targetKey)
      sharedRest = plain !== null ? plain[1] : targetKey.replace(/^plugins\//, '')
    }
    const dest = `skills/shared/${sharedRest}`
    if (!files.has(dest)) {
      const raw = vendorFiles.get(targetKey)
      files.set(dest, dest.endsWith('.md') ? Buffer.from(raw.toString('utf8').replace(/\r\n?/g, '\n'), 'utf8') : Buffer.from(raw))
      originOf.set(dest, { origin: `packages/superworker-core/${targetKey}`, kind: 'shared' })
    }
    if (dest.endsWith('.md') && !seen.has(dest)) {
      seen.add(dest)
      queue.push(dest)
    }
    return dest
  }

  while (queue.length > 0) {
    const destKey = queue.shift()
    const bytes = files.get(destKey)
    const originKey = originOf.get(destKey).origin.replace(/^packages\/superworker-core\//, '')
    const text = bytes.toString('utf8')
    const pending = []
    const rewritten = text.replace(MARKDOWN_LINK_RE, (fullMatch, label, rawHref) => {
      if (isExternalHref(rawHref)) return fullMatch
      const hashAt = rawHref.indexOf('#')
      const rawPath = hashAt === -1 ? rawHref : rawHref.slice(0, hashAt)
      const anchor = hashAt === -1 ? '' : rawHref.slice(hashAt)
      if (rawPath === '') return fullMatch
      const targetKey = posix.normalize(posix.join(posix.dirname(originKey), rawPath))
      if (targetKey.startsWith('../') || targetKey === '..') {
        throw new Error(`skill link escapes the upstream plugins tree: ${destKey} -> ${rawHref}`)
      }
      if (!vendorFiles.has(targetKey)) {
        throw new Error(`skill link target is missing from upstream: ${destKey} -> ${rawHref} (${targetKey})`)
      }
      let destTarget
      const owner = ownerOf(targetKey)
      if (owner !== undefined) {
        destTarget = `skills/${owner.method}/${targetKey.slice(owner.prefixKey.length)}`
        if (!files.has(destTarget)) throw new Error(`skill link target was not copied: ${destKey} -> ${rawHref}`)
      } else {
        destTarget = addShared(targetKey)
      }
      const newPath = posix.relative(posix.dirname(destKey), destTarget)
      const newHref = `${newPath}${anchor}`
      if (newHref === rawHref) return fullMatch
      pending.push(newHref)
      let newLabel = label
      if (label === rawHref) newLabel = newHref
      else if (label === `\`${rawHref}\``) newLabel = `\`${newHref}\``
      return `[${newLabel}](${newHref})`
    })
    if (pending.length > 0 || rewritten !== text) files.set(destKey, Buffer.from(rewritten, 'utf8'))
  }
}

function applyHostAdaptations({ repoRoot, lang, targetRoot, files, originOf }) {
  const adaptations = new Map()
  const note = (destKey, id) => {
    let list = adaptations.get(destKey)
    if (list === undefined) {
      list = []
      adaptations.set(destKey, list)
    }
    list.push(id)
  }

  // Wholly rewritten host-action documents.
  const replacements = readReplacements(lang, repoRoot)
  for (const [rel, replacement] of [...replacements.entries()].sort((a, b) => byCodepoint(a[0], b[0]))) {
    const destKey = `skills/${rel}`
    if (!files.has(destKey)) {
      throw new Error(`overlay replacement target is missing from upstream skills: ${destKey} (${replacement.relativeSource})`)
    }
    files.set(destKey, Buffer.from(replacement.bytes))
    note(destKey, `overlay:${replacement.relativeSource}`)
  }

  // Banner on every delivered skill's SKILL.md.
  const banner = bannerFor(lang)
  for (const destKey of [...files.keys()].filter((key) => /^skills\/[^/]+\/SKILL\.md$/.test(key)).sort(byCodepoint)) {
    const updated = insertAfterFrontmatter(files.get(destKey).toString('utf8'), banner, destKey)
    files.set(destKey, Buffer.from(updated, 'utf8'))
    note(destKey, 'banner:phase1-readonly')
  }

  // Anchored patches: each anchor must occur exactly once before patching.
  for (const patch of patchesFor(lang)) {
    const bytes = files.get(patch.file)
    if (bytes === undefined) throw new Error(`host adaptation ${patch.id}: target file missing: ${patch.file}`)
    const text = bytes.toString('utf8')
    const first = text.indexOf(patch.find)
    if (first < 0) throw new Error(`host adaptation ${patch.id}: anchor not found in ${patch.file} (upstream text changed?)`)
    if (text.indexOf(patch.find, first + patch.find.length) >= 0) {
      throw new Error(`host adaptation ${patch.id}: anchor occurs more than once in ${patch.file}`)
    }
    files.set(patch.file, Buffer.from(text.slice(0, first) + patch.replace + text.slice(first + patch.find.length), 'utf8'))
    note(patch.file, patch.id)
  }
  // In-place phase-1 qualification of the remaining actionable lines and companion action docs.
  qualifyPhase1ActionDocs(files, lang)
  for (const rel of PHASE1_ACTION_DOCS) note(rel, 'qualify:phase1-action-lines')
  return { adaptations, replacements }
}

/**
 * Build everything the sync owns for one target root. The returned Map has every expected managed
 * output path (relative to targetRoot) mapped to its bytes, including `sync-manifest.json`.
 */
export function buildSyncPlan({ repoRoot, targetRoot, upstreamRoot, lang }) {
  if (!SUPPORTED_LANGS.includes(lang)) throw new Error(`unsupported language: ${lang} (expected ${SUPPORTED_LANGS.join(' or ')})`)
  const upstreamAbs = resolve(upstreamRoot)
  const coreDir = join(upstreamAbs, 'packages', 'superworker-core')
  if (!existsSync(coreDir) || !statSync(coreDir).isDirectory()) {
    throw new Error(`upstream is not a dsh-superworker checkout: missing packages/superworker-core under ${upstreamAbs}`)
  }
  const distIndex = join(coreDir, 'dist', 'index.mjs')
  const pluginsDir = join(coreDir, 'plugins')
  if (!existsSync(distIndex)) throw new Error(`upstream engine bundle missing: ${distIndex}`)
  if (!existsSync(pluginsDir) || !statSync(pluginsDir).isDirectory()) throw new Error(`upstream plugins directory missing: ${pluginsDir}`)
  const pkg = JSON.parse(readFileSync(join(coreDir, 'package.json'), 'utf8'))
  if (pkg?.name !== 'superworker-core') throw new Error(`unexpected upstream package: ${String(pkg?.name)}`)

  const vendorFiles = new Map()
  for (const rel of walkFiles(join(coreDir, 'dist'))) vendorFiles.set(`dist/${rel}`, readFileSync(join(coreDir, 'dist', rel)))
  for (const rel of walkFiles(pluginsDir)) vendorFiles.set(`plugins/${rel}`, readFileSync(join(pluginsDir, rel)))
  vendorFiles.set('package.json', readFileSync(join(coreDir, 'package.json')))

  const files = new Map()
  const originOf = new Map()
  for (const [rel, bytes] of vendorFiles) {
    const dest = `vendor/superworker-core/${rel}`
    files.set(dest, Buffer.from(bytes))
    originOf.set(dest, { origin: `packages/superworker-core/${rel}`, kind: 'vendored' })
  }

  const chosen = collectChosenSkills(vendorFiles, lang)
  if (chosen.length === 0) throw new Error(`no skills found in upstream plugins for language ${lang}`)
  const skillTree = collectSkillTree(vendorFiles, chosen, lang)
  for (const [key, bytes] of skillTree.files) {
    files.set(key, bytes)
    originOf.set(key, skillTree.originOf.get(key))
  }
  rewriteSkillLinks(vendorFiles, chosen, files, originOf)

  const { adaptations, replacements } = applyHostAdaptations({ repoRoot, lang, targetRoot, files, originOf })

  const entries = []
  for (const destKey of [...files.keys()].sort(byCodepoint)) {
    if (!destKey.startsWith('vendor/superworker-core/') && !destKey.startsWith('skills/')) continue
    const bytes = files.get(destKey)
    const source = originOf.get(destKey)
    const entry = { path: destKey, bytes: bytes.length, sha256: sha256(bytes), kind: source.kind, origin: source.origin }
    const notes = adaptations.get(destKey)
    if (notes !== undefined && notes.length > 0) entry.adaptations = notes
    entries.push(entry)
  }

  const manifest = {
    schemaVersion: 1,
    plugin: 'codex-superworker',
    language: lang,
    upstream: {
      package: pkg.name,
      version: typeof pkg.version === 'string' ? pkg.version : '',
      commit: upstreamCommit(upstreamAbs),
      corePath: 'packages/superworker-core',
    },
    overlays: {
      script: {
        path: 'scripts/host-adaptation.mjs',
        sha256: sha256(readFileSync(join(repoRoot, 'scripts', 'host-adaptation.mjs'))),
      },
      replacements: [...replacements.entries()].sort((a, b) => byCodepoint(a[0], b[0])).map(([rel, replacement]) => ({
        path: replacement.relativeSource,
        target: `skills/${rel}`,
        sha256: sha256(replacement.bytes),
      })),
    },
    skills: chosen.map((entry) => ({ method: entry.method, plugin: entry.plugin, lang: entry.lang })),
    files: entries,
  }
  files.set('sync-manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'))
  return { files, manifest, upstream: { root: upstreamAbs, coreDir, version: manifest.upstream.version, commit: manifest.upstream.commit }, chosen }
}

function scanManaged(root) {
  const out = []
  for (const dirName of ['vendor/superworker-core', 'skills']) {
    const dir = join(root, dirName)
    for (const rel of walkFiles(dir)) out.push(`${dirName}/${rel}`)
  }
  return out.sort(byCodepoint)
}

/** The managed output directories the sync owns (and the only ones it ever clears). */
const MANAGED_DIRS = ['vendor/superworker-core', 'skills']

/** Whether two paths name the same directory, case-insensitively where the platform does. */
function samePath(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * The file paths a prior sync-manifest at `targetRoot` accounts for, or `null` when the manifest is
 * absent or not one of this plugin's — the ownership evidence a re-sync may clear by.
 */
function manifestOwnedPathsOf(targetRoot) {
  const manifestPath = join(targetRoot, 'sync-manifest.json')
  if (!existsSync(manifestPath)) return null
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (parsed?.plugin !== 'codex-superworker' || !Array.isArray(parsed.files)) return null
    const owned = new Set()
    for (const entry of parsed.files) owned.add(entry.path)
    return owned
  } catch {
    return null
  }
}

/**
 * Whether the managed directories under `targetRoot` are safe to clear and rewrite, judged before
 * anything is touched. Each existing managed directory must be a real directory (not a symlink or
 * junction) whose every file is owned — enumerated by a prior sync-manifest of this plugin, or by
 * the very plan about to be written. Anything else is refused by name with the directory left
 * byte-for-byte as it stood, so a mistyped `--root` can never clear someone else's files.
 */
function assertSafeManagedTarget(targetRoot, expected) {
  if (!existsSync(targetRoot)) return
  const rootReal = realpathSync(targetRoot)
  if (!samePath(rootReal, targetRoot)) {
    throw new Error(`refusing to sync into ${targetRoot}: it is a symlink or junction pointing at ${rootReal}; the sync would follow the link instead of writing where it was aimed`)
  }
  const owned = new Set(expected.keys())
  const manifestOwned = manifestOwnedPathsOf(targetRoot)
  if (manifestOwned !== null) for (const rel of manifestOwned) owned.add(rel)
  for (const dirName of MANAGED_DIRS) {
    const dir = join(targetRoot, ...dirName.split('/'))
    if (!existsSync(dir)) continue
    if (!statSync(dir).isDirectory()) {
      throw new Error(`refusing to sync into ${targetRoot}: ${dirName} exists and is not a directory`)
    }
    const real = realpathSync(dir)
    if (!samePath(real, dir)) {
      throw new Error(`refusing to sync into ${targetRoot}: ${dirName} is a symlink or junction pointing at ${real}; clearing it would aim at what the link names, not at this root`)
    }
    const actual = walkFiles(dir).map((rel) => `${dirName}/${rel}`)
    const unowned = actual.filter((rel) => !owned.has(rel))
    if (unowned.length > 0) {
      throw new Error(
        `refusing to sync into ${targetRoot}: ${dirName} holds ${unowned.length} file(s) this sync does not own ` +
          `(a prior codex-superworker manifest is ${manifestOwned === null ? 'absent' : 'present'}; move them away or pick a fresh root): ` +
          `${unowned.slice(0, 10).join(', ')}${unowned.length > 10 ? ` (+${unowned.length - 10} more)` : ''}`,
      )
    }
  }
}

/** Compare expected output with what is on disk under targetRoot, without writing anything. */
export function diffPlan(expected, targetRoot) {
  const missing = []
  const changed = []
  for (const [rel, bytes] of [...expected.entries()].sort((a, b) => byCodepoint(a[0], b[0]))) {
    const full = join(targetRoot, ...rel.split('/'))
    if (!existsSync(full)) {
      missing.push(rel)
      continue
    }
    const actual = readFileSync(full)
    if (actual.length !== bytes.length || sha256(actual) !== sha256(bytes)) changed.push(rel)
  }
  const expectedManaged = new Set([...expected.keys()].filter((rel) => rel.startsWith('vendor/superworker-core/') || rel.startsWith('skills/')))
  const actualManaged = scanManaged(targetRoot)
  const extra = actualManaged.filter((rel) => !expectedManaged.has(rel))
  return { ok: missing.length === 0 && changed.length === 0 && extra.length === 0, missing, changed, extra }
}

/** Remove only the sync-owned output directories, after their ownership is verified, and write the complete expected set. */
export function writePlan(expected, targetRoot) {
  assertSafeManagedTarget(targetRoot, expected)
  for (const dirName of MANAGED_DIRS) {
    const dir = join(targetRoot, dirName)
    if (existsSync(dir)) rmRecursive(dir)
  }
  for (const [rel, bytes] of [...expected.entries()].sort((a, b) => byCodepoint(a[0], b[0]))) {
    const full = join(targetRoot, ...rel.split('/'))
    ensureDir(dirname(full))
    writeAll(full, bytes)
  }
}

function rmRecursive(dir) {
  rmSync(dir, { recursive: true, force: true })
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

function writeAll(file, bytes) {
  writeFileSync(file, bytes)
}

/** Integrity check against the committed `sync-manifest.json` alone (no upstream needed). */
export function verifyManifest(targetRoot) {
  const manifestPath = join(targetRoot, 'sync-manifest.json')
  if (!existsSync(manifestPath)) {
    return { ok: false, error: 'sync-manifest.json is missing', missing: [], changed: [], extra: [], unhashed: [] }
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const missing = []
  const changed = []
  const unhashed = []
  const expectedPaths = new Set()
  for (const entry of manifest.files ?? []) {
    expectedPaths.add(entry.path)
    const full = join(targetRoot, ...entry.path.split('/'))
    if (!existsSync(full)) {
      missing.push(entry.path)
      continue
    }
    const bytes = readFileSync(full)
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) changed.push(entry.path)
  }
  const extra = scanManaged(targetRoot).filter((rel) => !expectedPaths.has(rel))
  return { ok: missing.length === 0 && changed.length === 0 && extra.length === 0, manifest, missing, changed, extra, unhashed }
}
