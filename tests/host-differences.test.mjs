import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { posix, join, relative, resolve, sep } from 'node:path'
import { sha256 } from '../scripts/lib/sync-core.mjs'
import { REPO_ROOT, VENDOR_ROOT } from './helpers/upstream.mjs'

const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'sync-manifest.json'), 'utf8'))
const byPath = new Map(manifest.files.map((entry) => [entry.path, entry]))

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

test('delivered skills trace to the vendored Chinese sources and all markdown references resolve', () => {
  assert.equal(manifest.language, 'zh')
  const skillEntries = manifest.files.filter((entry) => entry.kind === 'skill' && /^skills\/[^/]+\/SKILL\.md$/.test(entry.path))
  for (const entry of skillEntries) {
    const method = entry.path.split('/')[1]
    const skill = manifest.skills.find((item) => item.method === method)
    assert.equal(skill?.lang, manifest.language, `${method} language`)
    const source = `plugins/${skill.plugin}/skills/${skill.lang}/${method}/SKILL.md`
    assert.equal(entry.origin, `${manifest.upstream.corePath}/${source}`)
    assert.ok(existsSync(join(VENDOR_ROOT, source)), `${method} has a vendored source`)
    const text = readFileSync(join(REPO_ROOT, entry.path), 'utf8')
    assert.equal(sha256(text), entry.sha256, entry.path)
    assert.ok(text.startsWith('---\nname: '), `${method} keeps frontmatter at the file start`)
    assert.doesNotMatch(text, /Codex 规划入口边界/, `${method} ships pure upstream without defensive banner`)
    assert.equal(entry.adaptations, undefined)
  }
  assert.deepEqual(skillEntries.map((entry) => entry.path.slice('skills/'.length, -'/SKILL.md'.length)).sort(), [
    'sw-conduct', 'sw-instruct', 'sw-issue-discuss', 'sw-issue-repair', 'sw-issue-scan',
    'sw-review', 'sw-route', 'sw-split', 'sw-test-audit',
  ])

  // Every relative markdown link in every delivered skill document resolves inside the plugin.
  const markdown = walk(join(REPO_ROOT, 'skills')).filter((file) => file.endsWith('.md'))
  const skillsRoot = join(REPO_ROOT, 'skills')
  for (const file of markdown) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)) {
      const href = match[2]
      if (/^(?:https?:|mailto:|data:|#|\/)/i.test(href)) continue
      const hashAt = href.indexOf('#')
      const rawPath = hashAt === -1 ? href : href.slice(0, hashAt)
      if (rawPath === '') continue
      const target = resolve(posix.dirname(file.split(sep).join('/')), rawPath)
      assert.equal(existsSync(target), true, `link in ${relative(REPO_ROOT, file)} resolves: ${href}`)
      const relToSkills = relative(skillsRoot, target)
      assert.equal(!relToSkills.startsWith('..') && !/^[A-Za-z]:/.test(relToSkills), true, `link stays inside skills/: ${href}`)
      assert.equal(statSync(target).isDirectory(), false, `link targets a file: ${href}`)
    }
  }
  const pkg = JSON.parse(readFileSync(join(VENDOR_ROOT, 'package.json'), 'utf8'))
  assert.equal(manifest.upstream.version, pkg.version)
})

test('conduct documents cycle advance and retry without host overlays', () => {
  const conduct = readFileSync(join(REPO_ROOT, 'skills/sw-conduct/SKILL.md'), 'utf8')
  assert.doesNotMatch(conduct, /禁止重复调用 `advance`/)
  assert.doesNotMatch(conduct, /没有交付令牌/)
  assert.match(conduct, /advance --cycle/)
  const state = readFileSync(join(REPO_ROOT, 'skills/sw-conduct/docs/conduct-state.md'), 'utf8')
  assert.match(state, /cycle retry/)
  assert.equal(manifest.overlays, undefined)
})

test('declared activation guides are vendored and match the local sync manifest', () => {
  const pluginDirs = readdirSync(join(VENDOR_ROOT, 'plugins'), { withFileTypes: true }).filter((entry) => entry.isDirectory())
  const declared = new Set()
  for (const plugin of pluginDirs) {
    const declaration = JSON.parse(readFileSync(join(VENDOR_ROOT, 'plugins', plugin.name, 'plugin.json'), 'utf8'))
    for (const guide of Object.values(declaration.guides ?? {})) {
      const guideRel = guide.path.replaceAll('{lang}', manifest.language)
      declared.add(`vendor/superworker-core/plugins/${plugin.name}/${guideRel}`)
    }
  }
  for (const quoted of [
    'vendor/superworker-core/plugins/code/docs/zh/code.md',
    'vendor/superworker-core/plugins/code/docs/zh/doc-sync.md',
    'vendor/superworker-core/plugins/pipeline/skills/zh/sw-conduct/docs/review-fix.md',
    'vendor/superworker-core/plugins/pipeline/skills/zh/sw-conduct/docs/git-and-worktree.md',
  ]) {
    assert.ok(declared.has(quoted), `${quoted} is declared by its plugin`)
  }
  for (const path of [
    ...declared,
    'vendor/superworker-core/plugins/code/docs/en/code.md',
    'vendor/superworker-core/plugins/code/docs/en/doc-sync.md',
  ]) {
    const entry = byPath.get(path)
    assert.equal(entry?.kind, 'vendored', path)
    assert.equal(sha256(readFileSync(join(REPO_ROOT, path))), entry.sha256, path)
  }
})
