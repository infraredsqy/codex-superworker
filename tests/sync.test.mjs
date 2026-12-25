import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync, appendFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { REPO_ROOT, findUpstream, upstreamCoreDir } from './helpers/upstream.mjs'

function runNode(scriptRel, args) {
  return spawnSync(process.execPath, [join(REPO_ROOT, scriptRel), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
  })
}

function runNodeIn(root, scriptRel, args) {
  return spawnSync(process.execPath, [join(root, scriptRel), ...args], {
    cwd: root,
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
  assert.equal(manifest.files.length, summary.files)
  assert.deepEqual(manifest.skills.map((skill) => skill.method).sort(), [
    'sw-conduct', 'sw-instruct', 'sw-issue-discuss', 'sw-issue-repair', 'sw-issue-scan',
    'sw-review', 'sw-route', 'sw-split', 'sw-test-audit',
  ])
  const methods = new Set(manifest.skills.map((skill) => skill.method))
  for (const skill of manifest.skills) assert.equal(skill.lang, 'zh')
  assert.ok(methods.has('sw-route') && methods.has('sw-conduct'))

  const byPath = new Map(manifest.files.map((entry) => [entry.path, entry]))
  for (const entry of manifest.files) {
    assert.match(entry.path.startsWith('vendor/superworker-core/') ? 'vendor' : entry.path.startsWith('skills/') ? 'skills' : 'other', /^(vendor|skills)$/)
    assert.equal(entry.origin.startsWith('packages/superworker-core/'), true, `${entry.path} origin`)
    assert.equal(entry.bytes, existsSync(join(target, entry.path)) ? statSync(join(target, entry.path)).size : -1)
    assert.equal(entry.sha256, snap1[entry.path])
    assert.ok(existsSync(join(upstream, entry.origin)), `origin exists upstream: ${entry.origin}`)
    if (entry.kind === 'vendored') {
      assert.equal(entry.sha256, sha256(readFileSync(join(upstream, entry.origin))), `vendored file is verbatim: ${entry.path}`)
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
  // Scripted adaptations are recorded against the files they touched.
  assert.deepEqual(byPath.get('skills/sw-route/SKILL.md').adaptations, [
    'banner:planning-entry',
    'zh-route-step5-no-launch',
    'zh-route-boundary-no-launch',
    'zh-route-flow-phase1',
    'zh-route-role-phase1',
    'zh-route-init-not-executed',
    'zh-route-crosshost-not-executed',
    'zh-route-config-write-not-executed',
    'zh-route-color-not-executed',
    'zh-route-choose-override',
    'zh-route-landing-override',
    'zh-route-edit-not-executed',
    'zh-route-query-phase1',
    'qualify:phase1-action-lines',
  ])
  assert.deepEqual(byPath.get('skills/sw-conduct/SKILL.md').adaptations, [
    'banner:planning-entry',
    'zh-conduct-redline-no-relay',
    'zh-conduct-duty-no-relay',
    'zh-conduct-mode-auto-no-relay',
    'zh-conduct-close-override',
    'zh-conduct-row6-not-executed',
    'zh-conduct-row9-not-executed',
    'zh-conduct-entry-override',
    'zh-conduct-init-not-executed',
    'zh-conduct-readall-override',
    'zh-conduct-exec-override',
    'zh-conduct-light-not-executed',
    'zh-conduct-attach-not-executed',
    'zh-conduct-report-override',
    'zh-conduct-row1-not-executed',
    'zh-conduct-row2-not-written',
    'zh-conduct-row3-not-executed',
    'zh-conduct-row4-readonly',
    'zh-conduct-row5-readonly',
    'zh-conduct-row7-not-executed',
    'zh-conduct-row8-not-executed',
    'zh-conduct-manual-not-executed',
    'zh-conduct-refs-phase1',
    'qualify:phase1-action-lines',
  ])
  assert.deepEqual(byPath.get('skills/sw-conduct/docs/conduct-state.md').adaptations, ['qualify:phase1-action-lines'])
  assert.equal(manifest.overlays.replacements.length, 6)
  assert.equal(manifest.overlays.script.path, 'scripts/host-adaptation.mjs')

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

test('sync supports the English overlay set as well as Chinese', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-sync-en-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const target = join(base, 'en plugin')
  const run = runNode('scripts/sync.mjs', ['--upstream', upstream, '--lang', 'en', '--root', target, '--json'])
  assert.equal(run.status, 0, run.stderr)
  const manifest = JSON.parse(readFileSync(join(target, 'sync-manifest.json'), 'utf8'))
  assert.equal(manifest.language, 'en')
  assert.equal(manifest.skills.length, 9)
  assert.ok(manifest.skills.every((skill) => skill.lang === 'en'))
  const route = readFileSync(join(target, 'skills/sw-route/SKILL.md'), 'utf8')
  const conduct = readFileSync(join(target, 'skills/sw-conduct/SKILL.md'), 'utf8')
  assert.match(route, /Codex planning-entry boundary/)
  assert.match(route, /never auto-launches \(phase-1 boundary\)/)
  assert.match(route, /The single-node delivery opens in phase 1 only on the user(?:\\u0027|')s explicit authorization/)
  assert.match(route, /two-step desktop delivery/)
  assert.match(conduct, /Not executed by the planning side/)
  assert.doesNotMatch(readFileSync(join(target, 'skills/sw-route/docs/cycle-launch.md'), 'utf8'), /```pwsh\n\s*advance --json/)
  assert.equal(runNode('scripts/verify.mjs', ['--root', target]).status, 0)
})

test('anchor guards refuse a missing or duplicated upstream anchor with the patch id and write nothing', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-anchor-guard-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  // A throw-away copy of the upstream core inputs, so the real upstream stays read-only.
  const fixture = join(base, 'fixture-upstream')
  const fixtureCore = join(fixture, 'packages', 'superworker-core')
  mkdirSync(join(fixtureCore, 'dist'), { recursive: true })
  writeFileSync(join(fixtureCore, 'dist', 'index.mjs'), '// guard fixture engine; never loaded\n')
  cpSync(join(coreDir, 'package.json'), join(fixtureCore, 'package.json'))
  cpSync(join(coreDir, 'plugins'), join(fixtureCore, 'plugins'), { recursive: true })

  const routePath = join(fixtureCore, 'plugins', 'pipeline', 'skills', 'zh', 'sw-route', 'SKILL.md')
  const original = readFileSync(routePath, 'utf8')
  const anchorBlock = [
    '先看是否立刻起跑（默认起跑，除非用户说明「先别跑」）：',
    '- **立刻起跑（默认）**：**读 [`docs/cycle-launch.md`](docs/cycle-launch.md)**，严格按「落线 → 提交 → `plan` / `preflight` 校验 → 起跑 / 交钥匙」执行。',
    '- **暂不起跑**：跳过落线与起跑，完成下方提交并回报拓扑与提交 SHA。',
  ].join('\n')
  assert.equal(original.split(anchorBlock).length - 1, 1, 'fixture starts from exactly one real upstream anchor')

  // Missing anchor: upstream reworded the first line of the anchored block.
  writeFileSync(routePath, original.replace('先看是否立刻起跑（默认起跑，除非用户说明「先别跑」）：', '先看是否立刻起跑（上游已改写的锚点）：'))
  const missingTarget = join(base, 'missing target')
  const missing = runNode('scripts/sync.mjs', ['--upstream', fixture, '--lang', 'zh', '--root', missingTarget, '--json'])
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /zh-route-step5-no-launch/)
  assert.match(missing.stderr, /anchor not found/)
  assert.equal(existsSync(missingTarget), false, 'missing anchor must not create the target root')

  // Duplicated anchor: the upstream block occurs twice, so the patch is ambiguous.
  writeFileSync(routePath, original.replace(anchorBlock, `${anchorBlock}\n${anchorBlock}`))
  const duplicateTarget = join(base, 'duplicate target')
  const duplicate = runNode('scripts/sync.mjs', ['--upstream', fixture, '--lang', 'zh', '--root', duplicateTarget, '--json'])
  assert.notEqual(duplicate.status, 0)
  assert.match(duplicate.stderr, /zh-route-step5-no-launch/)
  assert.match(duplicate.stderr, /anchor occurs more than once/)
  assert.equal(existsSync(duplicateTarget), false, 'duplicated anchor must not create the target root')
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
    'scripts/sync.mjs', 'scripts/verify.mjs', 'scripts/pack.mjs', 'scripts/host-adaptation.mjs', 'scripts/lib/sync-core.mjs',
    'overlays/zh/sw-route/docs/cycle-launch.md', 'overlays/en/sw-route/docs/cycle-launch.md',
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
