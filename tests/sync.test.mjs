import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, appendFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { REPO_ROOT, findMcpUpstream, findUpstream, upstreamCoreDir } from './helpers/upstream.mjs'

function runNode(scriptRel, args) {
  return runNodeIn(REPO_ROOT, scriptRel, args)
}

function runNodeIn(root, scriptRel, args) {
  return spawnSync(process.execPath, [join(root, scriptRel), ...args], {
    cwd: root,
    env: { ...process.env, SW_MCP_UPSTREAM_DIR: mcpUpstream },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
  })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function snapshot(dir) {
  const out = {}
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out[relative(dir, full).split(sep).join('/')] = sha256(readFileSync(full))
    }
  }
  walk(dir)
  return out
}

const upstream = findUpstream()
const mcpUpstream = findMcpUpstream()
const coreDir = upstreamCoreDir(upstream)

test('sync is deterministic, traced, verify catches missing/changed/extra, check detects drift', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-sync-test-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const target = join(base, 'generated plugin')
  const first = runNode('scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', target, '--json'])
  assert.equal(first.status, 0, first.stderr)
  const summary = JSON.parse(first.stdout)
  assert.equal(summary.ok, true)
  assert.equal(summary.language, 'zh')
  assert.equal(summary.upstream.package, 'superworker-core')
  assert.ok(summary.files > 150)
  const pkg = JSON.parse(readFileSync(join(coreDir, 'package.json'), 'utf8'))
  assert.equal(summary.upstream.version, pkg.version)
  const snap1 = snapshot(target)

  const second = runNode('scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', target, '--json'])
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(snapshot(target), snap1, 'repeated sync must be byte-identical')

  const manifest = JSON.parse(readFileSync(join(target, 'sync-manifest.json'), 'utf8'))
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.plugin, 'codex-superworker')
  assert.equal(manifest.language, 'zh')
  assert.equal(manifest.upstream.package, pkg.name)
  assert.equal(manifest.upstream.version, pkg.version)
  assert.equal(manifest.upstream.standaloneUiPath, 'lib/standalone-ui')
  assert.equal(manifest.mcpUpstream.package, 'antigravity-superworker')
  assert.equal(manifest.mcpUpstream.themePath, 'sidecars/superworker/ui-theme.mjs')
  assert.deepEqual(summary.mcpUpstream, manifest.mcpUpstream)
  assert.equal(manifest.files.length, summary.files)
  assert.deepEqual(manifest.skills.map((skill) => skill.method).sort(), [
    'sw-conduct', 'sw-instruct', 'sw-issue-discuss', 'sw-issue-repair', 'sw-issue-scan',
    'sw-review', 'sw-route', 'sw-split', 'sw-test-audit',
  ])
  const methods = new Set(manifest.skills.map((skill) => skill.method))
  for (const skill of manifest.skills) assert.equal(skill.lang, 'zh')
  assert.ok(methods.has('sw-route') && methods.has('sw-conduct'))

  const byPath = new Map(manifest.files.map((entry) => [entry.path, entry]))
  assert.equal(byPath.get('mcp/shared/server.mjs').kind, 'mcp')
  assert.equal(byPath.get('vendor/superworker-ui/superworker-ui.js').kind, 'ui')
  assert.equal(byPath.get('vendor/superworker-ui/superworker-ui.css').kind, 'ui')
  assert.equal(byPath.get('vendor/superworker-ui/ui-theme.mjs').kind, 'theme')
  for (const entry of manifest.files) {
    const mcp = entry.kind === 'mcp'
    const theme = entry.kind === 'theme'
    const source = mcp || theme ? mcpUpstream : upstream
    assert.match(entry.path, mcp
      ? /^mcp\/shared\//
      : theme
        ? /^vendor\/superworker-ui\/ui-theme\.mjs$/
        : /^(vendor\/superworker-core|vendor\/superworker-ui|skills)\//)
    const expectedOrigin = mcp
      ? 'mcp/shared/'
      : theme
        ? 'sidecars/superworker/'
        : entry.kind === 'ui'
          ? 'lib/standalone-ui/'
          : 'packages/superworker-core/'
    assert.ok(entry.origin.startsWith(expectedOrigin), `${entry.path} origin`)
    assert.equal(entry.bytes, existsSync(join(target, entry.path)) ? statSync(join(target, entry.path)).size : -1)
    assert.equal(entry.sha256, snap1[entry.path])
    assert.ok(existsSync(join(source, entry.origin)), `origin exists upstream: ${entry.origin}`)
    if (mcp || theme || entry.kind === 'vendored' || entry.kind === 'ui') {
      // Upstream-sourced bytes ride verbatim, except the theme bridge: like skill markdown it is
      // normalized to LF, which is exactly the upstream git blob's own form (the AG working tree
      // may hold CRLF that its eol=lf .gitattributes normalizes away).
      const originBytes = readFileSync(join(source, entry.origin))
      const faithful = theme
        ? Buffer.from(originBytes.toString('utf8').replace(/\r\n?/g, '\n'), 'utf8')
        : originBytes
      assert.equal(entry.sha256, sha256(faithful), `upstream-sourced file is faithful: ${entry.path}`)
      assert.equal(entry.adaptations, undefined)
    }
  }
  // Activation guides ride verbatim in the vendored plugin folders.
  for (const rel of [
    'plugins/code/docs/zh/code.md',
    'plugins/code/docs/zh/doc-sync.md',
    'plugins/pipeline/skills/zh/sw-conduct/docs/review-fix.md',
    'plugins/pipeline/skills/zh/sw-conduct/docs/git-and-worktree.md',
  ]) {
    const entry = byPath.get(`vendor/superworker-core/${rel}`)
    assert.ok(entry !== undefined, `activation guide present: ${rel}`)
    assert.equal(entry.sha256, sha256(readFileSync(join(coreDir, rel))))
  }
  // Upstream skills sync verbatim with no scripted adaptations or overlays.
  assert.equal(byPath.get('skills/sw-route/SKILL.md').adaptations, undefined)
  assert.equal(byPath.get('skills/sw-conduct/SKILL.md').adaptations, undefined)
  assert.equal(manifest.overlays, undefined)

  const cleanVerify = runNode('scripts/verify.mjs', ['--root', target, '--json'])
  assert.equal(cleanVerify.status, 0, cleanVerify.stderr)
  assert.equal(JSON.parse(cleanVerify.stdout).ok, true)
  const cleanCheck = runNode('scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', target, '--check', '--json'])
  assert.equal(cleanCheck.status, 0, cleanCheck.stderr)
  assert.equal(JSON.parse(cleanCheck.stdout).ok, true)

  const removed = 'skills/sw-conduct/docs/conduct-state.md'
  unlinkSync(join(target, removed))
  appendFileSync(join(target, 'skills/sw-route/anti-patterns.md'), '\nlocal tamper\n')
  writeFileSync(join(target, 'skills/sw-route/unmanaged-note.txt'), 'surprise')
  const brokenVerify = runNode('scripts/verify.mjs', ['--root', target, '--json'])
  assert.notEqual(brokenVerify.status, 0)
  const broken = JSON.parse(brokenVerify.stdout)
  assert.equal(broken.ok, false)
  assert.deepEqual(broken.missing, [removed])
  assert.deepEqual(broken.changed, ['skills/sw-route/anti-patterns.md'])
  assert.deepEqual(broken.extra, ['skills/sw-route/unmanaged-note.txt'])
  const driftCheck = runNode('scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', target, '--check', '--json'])
  assert.notEqual(driftCheck.status, 0)
  const drift = JSON.parse(driftCheck.stdout)
  assert.equal(drift.ok, false)
  assert.deepEqual(drift.missing, [removed])
  assert.deepEqual(drift.changed, ['skills/sw-route/anti-patterns.md'])
  assert.deepEqual(drift.extra, ['skills/sw-route/unmanaged-note.txt'])

  // A repair sync with an unowned file in the managed tree is refused, and the stranger is left
  // exactly as it stood: the sync clears only what it owns.
  const noteBefore = readFileSync(join(target, 'skills/sw-route/unmanaged-note.txt'), 'utf8')
  const refusedRepair = runNode('scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', target, '--json'])
  assert.notEqual(refusedRepair.status, 0, 'a repair sync must refuse while an unowned file sits in the managed tree')
  assert.match(refusedRepair.stderr, /does not own/)
  assert.match(refusedRepair.stderr, /unmanaged-note\.txt/)
  assert.equal(readFileSync(join(target, 'skills/sw-route/unmanaged-note.txt'), 'utf8'), noteBefore, 'the unowned file survives the refused sync byte for byte')
  assert.equal(existsSync(join(target, removed)), false, 'the refused sync also leaves the managed drift untouched')

  // With the stranger moved away, the same repair succeeds and restores identical managed output.
  unlinkSync(join(target, 'skills/sw-route/unmanaged-note.txt'))
  const repaired = runNode('scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', target, '--json'])
  assert.equal(repaired.status, 0, repaired.stderr)
  assert.deepEqual(snapshot(target), snap1, 're-sync restores identical managed output')
})

test('an MCP-only upstream change is detected, copied and verified independently of the host entrypoint', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-dual-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const ag = join(base, 'AG source')
  const root = join(base, 'Codex target')
  const module = 'mcp/shared/server.mjs'
  cpSync(join(mcpUpstream, 'mcp/shared'), join(ag, 'mcp/shared'), { recursive: true })
  cpSync(join(mcpUpstream, 'plugin.json'), join(ag, 'plugin.json'))
  mkdirSync(join(ag, 'sidecars', 'superworker'), { recursive: true })
  cpSync(join(mcpUpstream, 'sidecars/superworker/ui-theme.mjs'), join(ag, 'sidecars/superworker/ui-theme.mjs'))
  const args = ['--upstream', upstream, '--mcp-upstream', ag, '--root', root, '--json']
  const sync = (...flags) => runNode('scripts/sync.mjs', [...args, ...flags])
  const first = sync()
  assert.equal(first.status, 0, first.stderr)
  const entry = join(root, 'mcp/superworker-mcp.mjs')
  writeFileSync(entry, 'local host')
  appendFileSync(join(ag, module), '\n// upstream edit\n')
  const drift = sync('--check')
  assert.equal(drift.status, 1)
  assert.deepEqual(JSON.parse(drift.stdout).changed, [module, 'sync-manifest.json'])
  assert.equal(runNode('scripts/verify.mjs', ['--root', root]).status, 0, 'the existing local snapshot is intact')
  assert.equal(sync().status, 0)
  assert.deepEqual(readFileSync(join(root, module)), readFileSync(join(ag, module)))
  assert.equal(readFileSync(entry, 'utf8'), 'local host')
  assert.equal(sync('--check').status, 0)
  appendFileSync(join(root, module), '// local drift')
  writeFileSync(join(root, 'mcp/shared/extra.mjs'), 'unmanaged')
  const result = runNode('scripts/verify.mjs', ['--root', root, '--json'])
  assert.equal(result.status, 1)
  assert.deepEqual(JSON.parse(result.stdout).changed, [module])
  assert.deepEqual(JSON.parse(result.stdout).extra, ['mcp/shared/extra.mjs'])
})

test('sync and pack refuse misaimed roots and unrelated content, preserving the original files', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-file-safety-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const checkout = join(base, 'plugin checkout')
  const excluded = new Set(['.git', 'dist', '.tmp', 'node_modules'])
  cpSync(REPO_ROOT, checkout, {
    recursive: true,
    filter: (source) => {
      const rel = relative(REPO_ROOT, source)
      return rel === '' || !excluded.has(rel.split(sep)[0])
    },
  })
  const victimRel = 'vendor/superworker-core/dist/index.mjs'
  const victimBytes = () => readFileSync(join(checkout, ...victimRel.split('/')))

  // (1) pack into a directory holding an unrelated file: refused, the stranger survives.
  const stranger = join(base, 'someone else folder')
  mkdirSync(stranger, { recursive: true })
  writeFileSync(join(stranger, 'precious.txt'), 'not mine\n')
  const packRefused = runNodeIn(checkout, 'scripts/pack.mjs', ['--out', stranger, '--json'])
  assert.notEqual(packRefused.status, 0, 'pack must refuse a directory it does not own')
  assert.match(packRefused.stderr, /does not carry this plugin's own sync-manifest\.json/)
  assert.equal(readFileSync(join(stranger, 'precious.txt'), 'utf8'), 'not mine\n', 'the unrelated file must survive the refused pack byte for byte')
  assert.equal(readdirSync(stranger).length, 1, 'the refused pack must not write anything into the stranger directory')

  // (2) pack into a prior output that gained an unrelated file: refused by name, stranger survives.
  const prior = join(base, 'prior pack output')
  const first = runNodeIn(checkout, 'scripts/pack.mjs', ['--out', prior, '--json'])
  assert.equal(first.status, 0, first.stderr)
  writeFileSync(join(prior, 'stowaway.txt'), 'left here\n')
  writeFileSync(join(prior, 'mcp', 'stowaway.mjs'), '// left here\n')
  const second = runNodeIn(checkout, 'scripts/pack.mjs', ['--out', prior, '--json'])
  assert.notEqual(second.status, 0, 'pack must refuse a prior output that gained unowned files')
  assert.match(second.stderr, /does not own/)
  assert.match(second.stderr, /stowaway\.txt/)
  assert.match(second.stderr, /stowaway\.mjs/)
  assert.equal(readFileSync(join(prior, 'stowaway.txt'), 'utf8'), 'left here\n', 'the stowaway file survives the refused pack')
  assert.equal(readFileSync(join(prior, 'mcp', 'stowaway.mjs'), 'utf8'), '// left here\n', 'the stowaway file inside an owned tree survives the refused pack')
  assert.equal(existsSync(join(prior, 'plugin.json')), true, 'the prior output itself is untouched by the refusal')

  // (3) with the strangers gone, re-packing the same output works and verifies clean.
  unlinkSync(join(prior, 'stowaway.txt'))
  unlinkSync(join(prior, 'mcp', 'stowaway.mjs'))
  const third = runNodeIn(checkout, 'scripts/pack.mjs', ['--out', prior, '--json'])
  assert.equal(third.status, 0, third.stderr)
  assert.equal(runNodeIn(checkout, 'scripts/verify.mjs', ['--root', prior]).status, 0, 'the regenerated output verifies clean')

  // (3b) a stranger EMPTY directory is judged by ownership too: it leaves no file for the file
  // check to catch, yet would ride every future pack output once it slips in. Refused by name,
  // the empty stranger survives untouched, and re-packing works once it is gone.
  mkdirSync(join(prior, 'extra-dir'), { recursive: true })
  const emptyDirRefused = runNodeIn(checkout, 'scripts/pack.mjs', ['--out', prior, '--json'])
  assert.notEqual(emptyDirRefused.status, 0, 'pack must refuse a prior output that gained an unowned directory')
  assert.match(emptyDirRefused.stderr, /does not own/)
  assert.match(emptyDirRefused.stderr, /extra-dir/)
  assert.equal(existsSync(join(prior, 'extra-dir')), true, 'the unowned empty directory survives the refused pack')
  assert.equal(existsSync(join(prior, 'plugin.json')), true, 'the prior output itself is untouched by the refusal')
  rmSync(join(prior, 'extra-dir'), { recursive: true, force: true })

  // (4) a symlinked output directory is refused; the link target keeps its content.
  const linkTarget = join(base, 'link target')
  mkdirSync(linkTarget, { recursive: true })
  writeFileSync(join(linkTarget, 'target-file.txt'), 'inside the link\n')
  const link = join(base, 'linked out')
  spawnSync(process.execPath, ['-e', `require('node:fs').symlinkSync(${JSON.stringify(linkTarget)}, ${JSON.stringify(link)}, 'junction')`], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  const packLink = runNodeIn(checkout, 'scripts/pack.mjs', ['--out', link, '--json'])
  assert.notEqual(packLink.status, 0, 'pack must refuse a symlinked output directory')
  assert.match(packLink.stderr, /symlink or junction/)
  assert.equal(readFileSync(join(linkTarget, 'target-file.txt'), 'utf8'), 'inside the link\n', 'the link target keeps its content')

  // (5) sync into a root whose managed tree holds an unowned file: refused, file preserved; and a
  // symlinked managed tree is refused the same way.
  const syncTarget = join(base, 'sync target with stranger')
  const firstSync = runNodeIn(checkout, 'scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', syncTarget, '--json'])
  assert.equal(firstSync.status, 0, firstSync.stderr)
  writeFileSync(join(syncTarget, 'skills', 'sw-route', 'someone-elses.md'), 'not mine\n')
  const syncRefused = runNodeIn(checkout, 'scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', syncTarget, '--json'])
  assert.notEqual(syncRefused.status, 0, 'sync must refuse a managed tree holding unowned files')
  assert.match(syncRefused.stderr, /does not own/)
  assert.match(syncRefused.stderr, /someone-elses\.md/)
  assert.equal(readFileSync(join(syncTarget, 'skills', 'sw-route', 'someone-elses.md'), 'utf8'), 'not mine\n', 'the unowned file survives the refused sync')
  assert.equal(existsSync(join(syncTarget, 'skills', 'sw-route', 'anti-patterns.md')), true, 'the refused sync leaves the managed tree as it stood')

  // With the stranger gone, the same root syncs cleanly again.
  unlinkSync(join(syncTarget, 'skills', 'sw-route', 'someone-elses.md'))
  const cleanReSync = runNodeIn(checkout, 'scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', syncTarget, '--json'])
  assert.equal(cleanReSync.status, 0, 'a clean re-sync of the same root works')
  assert.equal(runNodeIn(checkout, 'scripts/verify.mjs', ['--root', syncTarget]).status, 0)

  const syncRootFresh = join(base, 'sync fresh stranger')
  mkdirSync(join(syncRootFresh, 'skills'), { recursive: true })
  writeFileSync(join(syncRootFresh, 'skills', 'unmanaged.txt'), 'not mine\n')
  const freshRefused = runNodeIn(checkout, 'scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', syncRootFresh, '--json'])
  assert.notEqual(freshRefused.status, 0, 'sync must refuse a root whose skills tree it does not own')
  assert.match(freshRefused.stderr, /does not own/)
  assert.equal(readFileSync(join(syncRootFresh, 'skills', 'unmanaged.txt'), 'utf8'), 'not mine\n', 'the unowned file in a fresh root survives the refused sync')

  const syncLinkRoot = join(base, 'sync linked root')
  mkdirSync(syncLinkRoot, { recursive: true })
  const skillsLinkTarget = join(base, 'skills elsewhere')
  mkdirSync(skillsLinkTarget, { recursive: true })
  spawnSync(process.execPath, ['-e', `require('node:fs').symlinkSync(${JSON.stringify(skillsLinkTarget)}, ${JSON.stringify(join(syncLinkRoot, 'skills'))}, 'junction')`], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  const syncLink = runNodeIn(checkout, 'scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', syncLinkRoot, '--json'])
  assert.notEqual(syncLink.status, 0, 'sync must refuse a symlinked managed tree')
  assert.match(syncLink.stderr, /symlink or junction/)
  assert.equal(readdirSync(skillsLinkTarget).length, 0, 'the skills link target was never written into')

  // The whole time, the checkout's own managed files were never touched by any refusal.
  assert.equal(victimBytes().equals(readFileSync(join(REPO_ROOT, ...victimRel.split('/')))), true, 'the checkout under test stayed byte-identical through every refusal')
})

test('sync supports English as well as Chinese pure upstream skills', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-sync-en-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const target = join(base, 'en plugin')
  const run = runNode('scripts/sync.mjs', ['--upstream', upstream, '--lang', 'en', '--root', target, '--json'])
  assert.equal(run.status, 0, run.stderr)
  const manifest = JSON.parse(readFileSync(join(target, 'sync-manifest.json'), 'utf8'))
  assert.equal(manifest.language, 'en')
  assert.equal(manifest.skills.length, 9)
  assert.equal(manifest.overlays, undefined)
  assert.ok(manifest.skills.every((skill) => skill.lang === 'en'))
  const route = readFileSync(join(target, 'skills/sw-route/SKILL.md'), 'utf8')
  const conduct = readFileSync(join(target, 'skills/sw-conduct/SKILL.md'), 'utf8')
  assert.doesNotMatch(route + conduct, /Codex planning-entry boundary|delivery token|Never advance again/)
  assert.match(conduct, /advance --cycle/)
  assert.equal(runNode('scripts/verify.mjs', ['--root', target]).status, 0)
})

test('pack refuses a missing managed file or a tampered manifest without creating the output directory', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-pack-guard-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  // Never run pack against the real checkout here: copy it without its .git pointer, output or
  // dependencies so the refusal path cannot disturb the deliverable or Git metadata.
  const checkout = join(base, 'plugin checkout')
  const excluded = new Set(['.git', 'dist', '.tmp', 'node_modules'])
  cpSync(REPO_ROOT, checkout, {
    recursive: true,
    filter: (source) => {
      const rel = relative(REPO_ROOT, source)
      return rel === '' || !excluded.has(rel.split(sep)[0])
    },
  })

  // Break the manifest integrity in both ways at once (one missing managed file plus one forged
  // manifest hash) so a single refused pack must report both and still create no output directory.
  const victim = 'vendor/superworker-core/dist/index.mjs'
  unlinkSync(join(checkout, ...victim.split('/')))
  const manifestPath = join(checkout, 'sync-manifest.json')
  const originalManifest = readFileSync(manifestPath, 'utf8')
  const changedPath = 'skills/sw-route/SKILL.md'
  const entry = JSON.parse(originalManifest).files.find((item) => item.path === changedPath)
  assert.ok(entry !== undefined)
  const forged = originalManifest.replace(entry.sha256, '0'.repeat(64))
  assert.notEqual(forged, originalManifest)
  writeFileSync(manifestPath, forged)
  const refusedOut = join(base, 'out-refused')
  const refused = runNodeIn(checkout, 'scripts/pack.mjs', ['--out', refusedOut, '--json'])
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /refusing to pack/)
  assert.match(refused.stderr, new RegExp(`MISSING ${victim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(refused.stderr, new RegExp(`CHANGED ${changedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.equal(existsSync(refusedOut), false, 'refused pack must not create a half-packed output directory')
})

test('repository pins LF for managed text files and git ignores none of the deliverables', () => {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'sync-manifest.json'), 'utf8'))
  const deliverables = [
    ...manifest.files.map((entry) => entry.path),
    'README.md', 'package.json', 'plugin.json', 'mcp.json', 'sync-manifest.json',
    '.gitattributes', '.gitignore',
    'scripts/sync.mjs', 'scripts/verify.mjs', 'scripts/pack.mjs', 'scripts/lib/sync-core.mjs',
    'tests/sync.test.mjs', 'tests/helpers/upstream.mjs', 'docs/host-differences.md',
  ]
  const input = `${deliverables.join('\n')}\n`
  const ignored = spawnSync('git', ['-C', REPO_ROOT, 'check-ignore', '--no-index', '--stdin'], {
    input, encoding: 'utf8', windowsHide: true, timeout: 15000,
  })
  assert.equal(ignored.status, 1, `no deliverable may be ignored by .gitignore: ${ignored.stdout}${ignored.stderr}`)
  assert.equal(ignored.stdout.trim(), '')

  const attrs = spawnSync('git', ['-C', REPO_ROOT, 'check-attr', '--stdin', 'eol'], {
    input, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024,
  })
  assert.equal(attrs.status, 0, attrs.stderr)
  const lines = attrs.stdout.trim().split(/\r?\n/)
  assert.equal(lines.length, deliverables.length)
  const notLf = lines.filter((line) => !line.endsWith(': eol: lf'))
  assert.deepEqual(notLf, [], 'every deliverable must be pinned to LF by .gitattributes')
})
