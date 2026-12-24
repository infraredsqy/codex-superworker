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
    'banner:phase1-readonly',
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
    'banner:phase1-readonly',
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

  const repaired = runNode('scripts/sync.mjs', ['--upstream', upstream, '--lang', 'zh', '--root', target, '--json'])
  assert.equal(repaired.status, 0, repaired.stderr)
  assert.deepEqual(snapshot(target), snap1, 're-sync restores identical managed output')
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
  assert.match(route, /Codex phase-1 boundary/)
  assert.match(route, /In Codex phase 1 nothing launches/)
  assert.match(conduct, /Not executed in Codex phase 1/)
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
