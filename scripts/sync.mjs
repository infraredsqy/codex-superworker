#!/usr/bin/env node
/**
 * Sync DSH Core, plugins and skills plus Antigravity's shared MCP into the Codex plugin.
 * Both upstreams are read-only. The same inputs produce byte-identical output.
 *
 *   node scripts/sync.mjs --upstream <dsh> --mcp-upstream <ag> [--lang zh|en] [--root <dir>]
 *   node scripts/sync.mjs --upstream ... --check      # report missing / changed / extra only
 */
import { resolve } from 'node:path'
import { REPO_ROOT, SUPPORTED_LANGS, buildSyncPlan, diffPlan, writePlan } from './lib/sync-core.mjs'

function parseArgs(argv) {
  const out = {
    upstream: process.env.SW_UPSTREAM_DIR,
    mcpUpstream: process.env.SW_MCP_UPSTREAM_DIR,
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
    else if (arg === '--mcp-upstream') out.mcpUpstream = take(i++, arg)
    else if (arg.startsWith('--mcp-upstream=')) out.mcpUpstream = arg.slice('--mcp-upstream='.length)
    else if (arg === '--lang') out.lang = take(i++, arg)
    else if (arg.startsWith('--lang=')) out.lang = arg.slice('--lang='.length)
    else if (arg === '--root') out.root = take(i++, arg)
    else if (arg.startsWith('--root=')) out.root = arg.slice('--root='.length)
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (typeof out.upstream !== 'string' || out.upstream.trim() === '') {
    out.upstream = resolve(REPO_ROOT, '..', 'dsh-superworker')
  }
  if (!out.mcpUpstream?.trim()) out.mcpUpstream = resolve(REPO_ROOT, '..', 'antigravity-superworker')
  if (!SUPPORTED_LANGS.includes(out.lang)) {
    throw new Error(`unsupported language: ${out.lang} (expected ${SUPPORTED_LANGS.join(' or ')})`)
  }
  return out
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('usage: node scripts/sync.mjs [--upstream <dsh>] [--mcp-upstream <ag>] [--lang zh|en] [--root <plugin root>] [--check] [--json]')
    console.log('defaults: --upstream <repo>/../dsh-superworker  --mcp-upstream <repo>/../antigravity-superworker  --lang zh  --root <repo>')
    return
  }
  const targetRoot = resolve(options.root)
  const plan = buildSyncPlan({ upstreamRoot: options.upstream, mcpUpstreamRoot: options.mcpUpstream, lang: options.lang })
  const managedCount = plan.manifest.files.length
  const { upstream, mcpUpstream } = plan.manifest
  const sources = `${upstream.package} ${upstream.version} + ${mcpUpstream.package} MCP ${mcpUpstream.version}`

  if (options.check) {
    const diff = diffPlan(plan.files, targetRoot)
    const summary = {
      ok: diff.ok,
      mode: 'check',
      target: targetRoot,
      language: options.lang,
      upstream, mcpUpstream,
      files: managedCount,
      missing: diff.missing,
      changed: diff.changed,
      extra: diff.extra,
    }
    if (options.json) console.log(JSON.stringify(summary, null, 2))
    else {
      console.log(`[sync] check ${diff.ok ? 'OK' : 'DRIFT'}: ${managedCount} managed files from ${sources} (lang=${options.lang})`)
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
    upstream, mcpUpstream,
    files: managedCount,
    skills: plan.chosen.map((entry) => entry.method),
  }
  if (options.json) console.log(JSON.stringify(summary, null, 2))
  else {
    console.log(`[sync] wrote ${managedCount} managed files (${sources}, ${plan.chosen.length} ${options.lang} skills) -> ${targetRoot}`)
  }
}

main().catch((error) => {
  console.error(`[sync] ERROR: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
