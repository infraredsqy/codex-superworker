#!/usr/bin/env node
/**
 * Verify the committed sync output against sync-manifest.json: every recorded file must exist
 * with the recorded size and sha256, and no unrecorded file may sit in vendor/superworker-core
 * or skills. Needs no upstream checkout.
 *
 *   node scripts/verify.mjs [--root <plugin root>] [--json]
 */
import { resolve } from 'node:path'
import { REPO_ROOT } from './host-adaptation.mjs'
import { verifyManifest } from './lib/sync-core.mjs'

function parseArgs(argv) {
  const out = { root: REPO_ROOT, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') out.json = true
    else if (arg === '--root') out.root = argv[++i]
    else if (arg.startsWith('--root=')) out.root = arg.slice('--root='.length)
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (out.root === undefined) throw new Error('--root needs a value')
  return out
}

try {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('usage: node scripts/verify.mjs [--root <plugin root>] [--json]')
    process.exit(0)
  }
  const root = resolve(options.root)
  const result = verifyManifest(root)
  const summary = {
    ok: result.ok,
    root,
    files: result.manifest?.files?.length ?? 0,
    missing: result.missing,
    changed: result.changed,
    extra: result.extra,
    ...(result.error === undefined ? {} : { error: result.error }),
  }
  if (options.json) console.log(JSON.stringify(summary, null, 2))
  else if (result.ok) console.log(`[verify] OK: ${summary.files} managed files match sync-manifest.json under ${root}`)
  else {
    console.error(`[verify] FAILED: ${result.error ?? 'managed output does not match sync-manifest.json'}`)
    for (const p of result.missing) console.error(`  MISSING ${p}`)
    for (const p of result.changed) console.error(`  CHANGED ${p}`)
    for (const p of result.extra) console.error(`  EXTRA   ${p}`)
  }
  if (!result.ok) process.exitCode = 1
} catch (error) {
  console.error(`[verify] ERROR: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
