#!/usr/bin/env node
/**
 * Sync the DSH superworker-core engine bundle, plugins and selected-language skills into the
 * Codex plugin. Reads upstream only; never builds or writes it. Repeated syncs from the same
 * upstream are byte-identical (no timestamps, no absolute upstream path in managed files).
 *
 *   node scripts/sync.mjs --upstream C:/path/to/dsh-superworker [--lang zh|en] [--root <dir>]
 *   node scripts/sync.mjs --upstream ... --check      # report missing / changed / extra only
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { REPO_ROOT, SUPPORTED_LANGS, readReplacements } from './host-adaptation.mjs'
import { buildSyncPlan, diffPlan, writePlan } from './lib/sync-core.mjs'

function parseArgs(argv) {
  const out = {
    upstream: process.env.SW_UPSTREAM_DIR,
    lang: 'zh',
    root: REPO_ROOT,
    check: false,
    json: false,
    help: false,
  }
  const take = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`)
    return argv[i + 1]
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') out.check = true
    else if (arg === '--json') out.json = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--upstream') out.upstream = take(i++, arg)
    else if (arg.startsWith('--upstream=')) out.upstream = arg.slice('--upstream='.length)
    else if (arg === '--lang') out.lang = take(i++, arg)
    else if (arg.startsWith('--lang=')) out.lang = arg.slice('--lang='.length)
    else if (arg === '--root') out.root = take(i++, arg)
    else if (arg.startsWith('--root=')) out.root = arg.slice('--root='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (typeof out.upstream !== 'string' || out.upstream.trim() === '') {
    out.upstream = resolve(REPO_ROOT, '..', 'dsh-superworker')
  }
  if (!SUPPORTED_LANGS.includes(out.lang)) {
    throw new Error(`unsupported language: ${out.lang} (expected ${SUPPORTED_LANGS.join(' or ')})`)
  }
  return out
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('usage: node scripts/sync.mjs [--upstream <dsh-superworker root>] [--lang zh|en] [--root <plugin root>] [--check] [--json]')
    console.log('defaults: --upstream <repo>/../dsh-superworker  --lang zh  --root <repo>')
    return
  }
  // Validate the overlay source is present before touching anything.
  readReplacements(options.lang, REPO_ROOT)
  const targetRoot = resolve(options.root)
  const plan = buildSyncPlan({ repoRoot: REPO_ROOT, targetRoot, upstreamRoot: options.upstream, lang: options.lang })
  const managedCount = plan.manifest.files.length

  if (options.check) {
    const diff = diffPlan(plan.files, targetRoot)
    const summary = {
      ok: diff.ok,
      mode: 'check',
      target: targetRoot,
      language: options.lang,
      upstream: { package: plan.manifest.upstream.package, version: plan.upstream.version, commit: plan.upstream.commit },
      files: managedCount,
      missing: diff.missing,
      changed: diff.changed,
      extra: diff.extra,
    }
    if (options.json) console.log(JSON.stringify(summary, null, 2))
    else {
      console.log(`[sync] check ${diff.ok ? 'OK' : 'DRIFT'}: ${managedCount} managed files from ${plan.manifest.upstream.package} ${plan.upstream.version} (lang=${options.lang})`)
      for (const path of diff.missing) console.log(`  MISSING ${path}`)
      for (const path of diff.changed) console.log(`  CHANGED ${path}`)
      for (const path of diff.extra) console.log(`  EXTRA   ${path}`)
    }
    if (!diff.ok) process.exitCode = 1
    return
  }

  writePlan(plan.files, targetRoot)
  const summary = {
    ok: true,
    mode: 'write',
    target: targetRoot,
    language: options.lang,
    upstream: { package: plan.manifest.upstream.package, version: plan.upstream.version, commit: plan.upstream.commit },
    files: managedCount,
    skills: plan.chosen.map((entry) => entry.method),
  }
  if (options.json) console.log(JSON.stringify(summary, null, 2))
  else {
    console.log(`[sync] wrote ${managedCount} managed files (vendored superworker-core ${plan.upstream.version}, ${plan.chosen.length} ${options.lang} skills) -> ${targetRoot}`)
  }
}

main().catch((error) => {
  console.error(`[sync] ERROR: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
