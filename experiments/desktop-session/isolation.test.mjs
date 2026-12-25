import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { sha256 } from '../../scripts/lib/sync-core.mjs'
import { snapshotTree } from '../../tests/helpers/sample.mjs'
import { inspectRelease, prepareIsolation, verifyPlan } from './isolation.mjs'

const cli = fileURLToPath(new URL('./desktop-session.mjs', import.meta.url))
const scratchParent = realpathSync.native(tmpdir())
let scratch
let release

function run(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, SW_ISOLATION_ROOT: undefined, ...env },
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  })
}

function write(root, path, contents) {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, contents)
}

function stubRelease(root) {
  const engine = [
    'let node = 0',
    'export async function answer(args) {',
    '  const isAdd = args[0] === "dag" && args[1] === "add"',
    '  const id = "00000000-0000-4000-8000-" + String(++node).padStart(12, "0")',
    '  return { code: 0, stdout: isAdd ? "Node created: " + id : "", stderr: "" }',
    '}',
  ].join('\n')
  const managed = {
    'vendor/superworker-core/dist/index.mjs': engine,
    'vendor/superworker-core/package.json': '{"name":"superworker-core"}',
    'skills/sw-route/SKILL.md': '# route',
    'skills/sw-conduct/SKILL.md': '# conduct',
  }
  for (const [path, contents] of Object.entries(managed)) write(root, path, contents)
  const manifest = {
    schemaVersion: 1,
    plugin: 'codex-superworker',
    files: Object.entries(managed).map(([path, contents]) => ({
      path, bytes: Buffer.byteLength(contents), sha256: sha256(contents),
    })),
  }
  write(root, 'sync-manifest.json', JSON.stringify(manifest))
  write(root, 'plugin.json', '{"name":"codex-superworker","version":"0.1.0"}')
  write(root, 'mcp.json', '{}')
  write(root, '.agents/plugins/marketplace.json', '{"name":"superworker-local","plugins":[{"name":"codex-superworker","source":{"source":"local","path":"./"}}]}')
  write(root, 'mcp/superworker-mcp.mjs', '// supplied copy only')
  write(root, 'README.md', '# Packed release fixture')
  write(root, 'docs/source-tag.txt', 'Unique to the supplied packed release.\r\n')
  mkdirSync(join(root, 'docs', 'empty'))
}

function prepareAt(base, packed = release) {
  const result = run(['--prepare', '--json', '--packed', packed, '--isolation-root', base])
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

function fail(args, pattern, env) {
  const result = run(args, env)
  assert.equal(result.status, 1, result.stderr || result.stdout)
  assert.match(result.stderr || result.stdout, pattern)
}

before(() => {
  scratch = mkdtempSync(join(scratchParent, 'sw-desktop-isolation-test-'))
  release = join(scratch, 'source-release')
  stubRelease(release)
})

after(() => {
  if (!scratch) return
  assert.equal(dirname(scratch), scratchParent)
  assert.match(basename(scratch), /^sw-desktop-isolation-test-[a-z0-9]{6}$/i)
  assert.equal(realpathSync.native(scratch), scratch)
  rmSync(scratch, { recursive: true })
})

test('copies the supplied release exactly and returns one durable JSON plan', () => {
  const snapshot = snapshotTree(release)
  const base = join(scratch, 'isolations')
  const dry = run(['--json', '--packed', release, '--isolation-root', base])
  assert.equal(dry.status, 0, dry.stderr)
  assert.equal(existsSync(base), false)
  const plan = prepareAt(base)
  assert.equal(dirname(plan.iso), base)
  assert.equal(plan.release.source, release)
  assert.deepEqual(plan.release, JSON.parse(dry.stdout).release)
  assert.deepEqual(plan, JSON.parse(readFileSync(join(plan.iso, 'PLAN.json'))))
  assert.deepEqual(plan, verifyPlan(plan.iso))
  for (const path of [plan.iso, plan.packed, plan.workspace, plan.codexHome, plan.userHome]) {
    assert.equal(realpathSync.native(path), path)
  }
  assert.deepEqual(snapshotTree(plan.packed), snapshot)
  write(plan.packed, 'docs/source-tag.txt', 'changed copy')
  assert.throws(() => verifyPlan(plan.iso), /does not match the release/)
  const cleanup = run(['--teardown', plan.iso, '--json'])
  assert.equal(cleanup.status, 0, cleanup.stderr)
  assert.deepEqual(JSON.parse(cleanup.stdout), { ok: true, removed: plan.iso })
  assert.deepEqual(readdirSync(base), [])
  assert.deepEqual(snapshotTree(release), snapshot)
})

test('requires an explicit packed directory and rejects malformed arguments', () => {
  fail(['--prepare', '--json'], /supply the upstream packed release/)
  for (const flag of ['--packed', '--isolation-root', '--teardown']) {
    fail([flag], /needs a path/)
    fail([flag, '--json'], /needs a path/)
    fail([flag + '='], /needs a path/)
  }
  fail(['--prepare', '--teardown', scratch], /cannot be combined/)
  fail(['--prepare', '--packed', resolve(dirname(cli), '..', '..')], /expected a packed release directory/)
})

test('rejects protected roots and ancestors before creating an isolation', () => {
  const protectedRoot = join(scratch, 'protected', 'configuration')
  mkdirSync(protectedRoot, { recursive: true })
  const env = { CODEX_HOME: protectedRoot }
  for (const base of [protectedRoot, dirname(protectedRoot), join(protectedRoot, 'uncreated')]) {
    fail(['--prepare', '--packed', release, '--isolation-root', base], /overlaps a protected/, env)
  }
  assert.deepEqual(readdirSync(protectedRoot), [])
  fail(['--prepare', '--packed', release, '--isolation-root', join(release, 'uncreated')], /inside the packed release/)

  const checkout = resolve(dirname(cli), '..', '..')
  fail(['--packed', release, '--isolation-root', checkout], /overlaps a protected/)
  fail(['--packed', release, '--isolation-root', dirname(checkout)], /overlaps a protected/)
  if (basename(dirname(dirname(checkout))) === '.superworker') {
    const main = dirname(dirname(dirname(checkout)))
    fail(['--packed', release, '--isolation-root', main], /overlaps a protected/)
    fail(['--packed', release, '--isolation-root', dirname(main)], /overlaps a protected/)
  }
})

test('rejects junctions and descendants of junctions in release and isolation paths', () => {
  const target = join(scratch, 'link-target')
  mkdirSync(target)
  write(target, 'do-not-touch.txt', 'untouched')
  const link = join(scratch, 'link')
  symlinkSync(target, link, 'junction')
  fail(['--prepare', '--packed', release, '--isolation-root', join(link, 'uncreated')], /without symlinks or junctions/)
  fail(['--teardown', link], /without symlinks or junctions/)

  const linkedRelease = join(scratch, 'linked-release')
  symlinkSync(release, linkedRelease, 'junction')
  fail(['--prepare', '--packed', linkedRelease], /without symlinks or junctions/)
  const withLink = join(scratch, 'release-with-link')
  cpSync(release, withLink, { recursive: true })
  symlinkSync(target, join(withLink, 'docs', 'junction'), 'junction')
  fail(['--prepare', '--packed', withLink], /contains a link/)
  assert.deepEqual(readdirSync(target), ['do-not-touch.txt'])
})

test('rejects an unlisted or corrupted managed file before preparing', () => {
  const invalid = join(scratch, 'invalid-release')
  cpSync(release, invalid, { recursive: true })
  write(invalid, 'skills/sw-route/SKILL.md', '# replaced')
  const base = join(scratch, 'never-created')
  fail(['--prepare', '--packed', invalid, '--isolation-root', base], /failed sync-manifest integrity/)
  assert.equal(existsSync(base), false)
  const manifest = JSON.parse(readFileSync(join(invalid, 'sync-manifest.json')))
  manifest.files.push({ path: 'skills/../../protected.txt' })
  write(invalid, 'sync-manifest.json', JSON.stringify(manifest))
  fail(['--prepare', '--packed', invalid, '--isolation-root', base], /invalid or missing managed/)
  assert.equal(existsSync(base), false)
})

test('refuses fake plans, copied ownership records and replacement directories', () => {
  const base = join(scratch, 'teardown')
  const plan = prepareAt(base)
  const fake = join(base, 'codex-desktop-session-fake01')
  const marker = (iso) => join(dirname(iso), '.' + basename(iso) + '.ownership.json')
  const rebased = (iso) => Object.fromEntries(Object.entries(plan).map(([key, value]) => [
    key, typeof value === 'string' && value.startsWith(plan.iso) ? iso + value.slice(plan.iso.length) : value,
  ]))

  write(fake, 'PLAN.json', JSON.stringify(rebased(fake)))
  write(fake, 'unowned.txt', 'preserve')
  fail(['--teardown', fake], /invalid ownership/)
  write(base, basename(marker(fake)), readFileSync(marker(plan.iso)))
  fail(['--teardown', fake], /directory identity or PLAN.json/)
  assert.equal(readFileSync(join(fake, 'unowned.txt'), 'utf8'), 'preserve')

  const moved = join(base, 'moved-original')
  renameSync(plan.iso, moved)
  write(plan.iso, 'PLAN.json', readFileSync(join(moved, 'PLAN.json')))
  write(plan.iso, 'unowned.txt', 'replacement')
  fail(['--teardown', plan.iso], /directory identity or PLAN.json/)
  assert.equal(readFileSync(join(plan.iso, 'unowned.txt'), 'utf8'), 'replacement')
})

test('teardown preserves the target of a junction inside an owned isolation', () => {
  const external = join(scratch, 'outside-owned-isolation')
  write(external, 'preserve.txt', 'untouched')
  const plan = prepareAt(join(scratch, 'teardown-with-link'))
  symlinkSync(external, join(plan.workspace, 'junction'), 'junction')
  const cleanup = run(['--teardown', plan.iso])
  assert.equal(cleanup.status, 0, cleanup.stderr)
  assert.equal(existsSync(plan.iso), false)
  assert.equal(readFileSync(join(external, 'preserve.txt'), 'utf8'), 'untouched')
})

test('rolls back an unsuccessful prepare without removing neighboring data', async () => {
  const base = join(scratch, 'rollback')
  write(base, 'neighbor.txt', 'preserve')
  await assert.rejects(
    prepareIsolation(base, inspectRelease(release), async () => { throw new Error('fixture builder failure') }),
    /fixture builder failure/,
  )
  assert.deepEqual(readdirSync(base), ['neighbor.txt'])
})
