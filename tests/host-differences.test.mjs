import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { posix, join, relative, resolve, sep } from 'node:path'
import { REPO_ROOT, VENDOR_ROOT, findUpstream, upstreamCoreDir } from './helpers/upstream.mjs'

const upstream = findUpstream()
const upstreamCore = upstreamCoreDir(upstream)
const upstreamPlugins = join(upstreamCore, 'plugins')
const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'sync-manifest.json'), 'utf8'))

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

test('every delivered skill matches the upstream same-language skill set and all markdown references resolve', () => {
  assert.equal(manifest.language, 'zh')
  assert.equal(manifest.files.length, 162)
  const skillEntries = manifest.files.filter((entry) => entry.kind === 'skill' && /^skills\/[^/]+\/SKILL\.md$/.test(entry.path))
  assert.equal(skillEntries.length, 9)
  for (const entry of skillEntries) {
    const method = entry.path.split('/')[1]
    const origin = entry.origin
    assert.ok(origin.endsWith(`/skills/zh/${method}/SKILL.md`), `${method} comes from the zh upstream skill`)
    assert.ok(existsSync(join(upstream, origin)), `${method} origin exists upstream`)
    const text = readFileSync(join(REPO_ROOT, entry.path), 'utf8')
    assert.ok(text.startsWith('---\nname: '), `${method} keeps frontmatter at the file start`)
    assert.match(text, /Codex 规划入口边界（本插件生产入口，优先于下文）/, `${method} carries the planning-entry banner`)
    assert.ok(entry.adaptations.includes('banner:planning-entry'))
  }
  assert.deepEqual(skillEntries.map((entry) => entry.path.slice('skills/'.length, -'/SKILL.md'.length)).sort(), [
    'sw-conduct', 'sw-instruct', 'sw-issue-discuss', 'sw-issue-repair', 'sw-issue-scan',
    'sw-review', 'sw-route', 'sw-split', 'sw-test-audit',
  ])

  // Every relative markdown link in every delivered skill document resolves inside the plugin.
  const markdown = walk(join(REPO_ROOT, 'skills')).filter((file) => file.endsWith('.md'))
  assert.ok(markdown.length >= 35)
  const skillsRoot = join(REPO_ROOT, 'skills')
  let linkCount = 0
  for (const file of markdown) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g)) {
      const href = match[2]
      if (/^(?:https?:|mailto:|data:|#|\/)/i.test(href)) continue
      const hashAt = href.indexOf('#')
      const rawPath = hashAt === -1 ? href : href.slice(0, hashAt)
      if (rawPath === '') continue
      linkCount += 1
      const target = resolve(posix.dirname(file.split(sep).join('/')), rawPath)
      assert.equal(existsSync(target), true, `link in ${relative(REPO_ROOT, file)} resolves: ${href}`)
      const relToSkills = relative(skillsRoot, target)
      assert.equal(!relToSkills.startsWith('..') && !/^[A-Za-z]:/.test(relToSkills), true, `link stays inside skills/: ${href}`)
      assert.equal(statSync(target).isDirectory(), false, `link targets a file: ${href}`)
    }
  }
  assert.ok(linkCount >= 70, `checked ${linkCount} relative links`)
  const pkg = JSON.parse(readFileSync(join(upstreamCore, 'package.json'), 'utf8'))
  assert.equal(manifest.upstream.version, pkg.version)
})

test('the generated route and conduct guides describe peer relay and separate decision scopes', () => {
  const route = readFileSync(join(REPO_ROOT, 'skills/sw-route/SKILL.md'), 'utf8')
  const conduct = readFileSync(join(REPO_ROOT, 'skills/sw-conduct/SKILL.md'), 'utf8')
  assert.match(route, /用户是否同意运行整条管线/)
  assert.match(route, /advance <cycle> --preview/)
  assert.match(route, /授权后调用一次/)
  assert.match(route, /没有 `\.superworker\/` 时停止/)
  assert.match(route, /node docs/)
  assert.match(conduct, /结算后由工具调用一次 Core/)
  assert.match(conduct, /禁止重复调用 `advance`/)
  assert.match(conduct, /不自动推送/)
  assert.match(conduct, /没有交付令牌时只汇报/)
  assert.match(conduct, /你自己完成实施、核验/)
  assert.doesNotMatch(conduct, /先执行一次 `init`/)
  const state = readFileSync(join(REPO_ROOT, 'skills/sw-conduct/docs/conduct-state.md'), 'utf8')
  assert.match(state, /成功结算后由工具调用一次 Core/)
  assert.doesNotMatch(state, /git push.*→.*advance|cycle retry .*--drop/)
  const git = readFileSync(join(REPO_ROOT, 'skills/sw-conduct/docs/git-and-worktree.md'), 'utf8')
  assert.match(git, /先协调暂停该线/)
  assert.doesNotMatch(git, /执行 `advance --cycle/)
  assert.equal(manifest.overlays.replacements.length, 6)
  for (const lang of ['zh','en']) {
    for (const { target } of manifest.overlays.replacements) {
      const rel = target.replace(/^skills\//, '')
      const guide = readFileSync(join(REPO_ROOT, 'overlays', lang, rel), 'utf8')
      assert.doesNotMatch(guide, /execute-only-v1|cycle grant|desktop-launcher-relay|--stop|phase 1|第一阶段/)
      assert.doesNotMatch(guide, /```pwsh/)
      if (lang === manifest.language) {
        assert.equal(guide, readFileSync(join(REPO_ROOT, 'skills', rel), 'utf8'))
        const entry = manifest.files.find(item => item.path === 'skills/' + rel)
        assert.ok(entry.adaptations.some(id => id.startsWith('overlay:')))
      }
      if (rel.endsWith('cycle-launch.md')) {
        for (const word of ['advance <cycle> --preview','cycle pause','cycle resume','--visible','authorize','node','cycle']) {
          assert.ok(guide.includes(word), lang + ' launch guide needs ' + word)
        }
      }
    }
  }
})

test('complete activation guides ship verbatim with the vendored plugins and their declared paths exist', () => {
  const pluginDirs = readdirSync(join(VENDOR_ROOT, 'plugins'), { withFileTypes: true }).filter((entry) => entry.isDirectory())
  const manifestPaths = new Set(manifest.files.map((entry) => entry.path))
  let guideCount = 0
  for (const plugin of pluginDirs) {
    const declaration = JSON.parse(readFileSync(join(VENDOR_ROOT, 'plugins', plugin.name, 'plugin.json'), 'utf8'))
    for (const [guideName, guide] of Object.entries(declaration.guides ?? {})) {
      guideCount += 1
      const lang = manifest.language
      const guideRel = guide.path.replaceAll('{lang}', lang)
      const guideDisk = join(VENDOR_ROOT, 'plugins', plugin.name, guideRel)
      assert.equal(existsSync(guideDisk), true, `${plugin.name} guide ${guideName} exists: ${guideRel}`)
      const originDisk = join(upstreamCore, 'plugins', plugin.name, guideRel)
      assert.equal(readFileSync(guideDisk).equals(readFileSync(originDisk)), true, `${plugin.name} guide ${guideName} is verbatim upstream`)
    }
  }
  assert.ok(guideCount >= 4, `declared guides inspected: ${guideCount}`)
  for (const quoted of [
    'vendor/superworker-core/plugins/code/docs/zh/code.md',
    'vendor/superworker-core/plugins/code/docs/zh/doc-sync.md',
    'vendor/superworker-core/plugins/code/docs/en/code.md',
    'vendor/superworker-core/plugins/code/docs/en/doc-sync.md',
    'vendor/superworker-core/plugins/pipeline/skills/zh/sw-conduct/docs/review-fix.md',
    'vendor/superworker-core/plugins/pipeline/skills/zh/sw-conduct/docs/git-and-worktree.md',
  ]) {
    assert.ok(manifestPaths.has(quoted), `${quoted} is a managed vendored file`)
    assert.equal(readFileSync(join(REPO_ROOT, quoted)).equals(readFileSync(join(upstream, manifest.files.find((entry) => entry.path === quoted).origin))), true)
  }
})
