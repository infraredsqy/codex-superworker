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

test('Codex host differences are scripted and keep the start/relay restrictions in both route and conduct', () => {
  const route = readFileSync(join(REPO_ROOT, 'skills/sw-route/SKILL.md'), 'utf8')
  const conduct = readFileSync(join(REPO_ROOT, 'skills/sw-conduct/SKILL.md'), 'utf8')
  assert.match(route, /Codex 本入口只做规划与授权派发，不自动起跑/)
  assert.match(route, /不得改用命令行、其他宿主或后台服务代跑/)
  assert.match(route, /`cycle start`、`cycle add` 与上游引擎自身的无限制 `advance` 都会被规划入口拒绝/)
  assert.match(route, /入口的 `advance` 只开放受限整线三面/)
  assert.match(route, /单节点交付在第一阶段由用户明确授权开放/)
  assert.match(route, /hosts --models antigravity/)
  assert.match(readFileSync(join(REPO_ROOT, 'skills/sw-route/docs/cross-host.md'), 'utf8'), /Antigravity 插件.*不另传 effort/)
  assert.match(route, /两步桌面交付：先建聊天并确认侧栏可见，再加 `--visible` 发送唯一一轮/)
  assert.match(route, /桌面派发节点的收尾（`handoff`\/`settle`）只在该聊天出示交付令牌时经工具放行/)
  assert.match(route, /`hold <node> --cycle <线名>` 认领选中的任务/)
  assert.match(route, /建线（`cycle create`）、建点与出生染线（`dag add --cycle`）/)
  assert.doesNotMatch(route, /严格按「落线 → 提交 → `plan` \/ `preflight` 校验 → 起跑 \/ 交钥匙」执行/)
  assert.match(conduct, /自动接力不开放；上游引擎自身的 `advance`（无授权推进）不可达/)
  assert.match(conduct, /入口的 `advance` 只开放受限整线三面/)
  assert.match(conduct, /`dispatch` 只在用户对单个已认领节点明确授权时经唯一工具派发/)
  assert.match(conduct, /`codex` 宿主=当前桌面两步交付/)
  assert.match(conduct, /Codex 第一阶段收尾覆盖规则/)
  assert.match(conduct, /Codex 第一阶段不执行[^\n]*\n?/, 'close-out steps are explicitly not executed')
  assert.match(conduct, /\| 6\. 关节点 \| \*\*规划端不执行\*\*/)
  assert.match(conduct, /\| 9\. 推进 \| \*\*Codex 第一阶段不执行\*\*/)

  // Role/mode lines keep their upstream read-only wording and carry an inline phase-1 marker:
  // auto-relay, dispatching the next baton and landing/launching are upstream semantics only.
  const phase1Mark = '上游语义；Codex 第一阶段不执行/不开放'
  const routeLines = route.split('\n')
  const conductLines = conduct.split('\n')
  assert.ok(
    routeLines.some((line) => line.startsWith('- **sw-route（你）**') && line.includes('落线与起跑触发') && line.includes('只开出 `/sw-conduct` 会话') && line.includes(phase1Mark)),
    'sw-route boundary role line marks landing/launch as upstream semantics not executed or exposed in phase 1',
  )
  assert.ok(
    conductLines.some((line) => line.startsWith('> 职责：') && line.includes('再决定派发下一棒或停手') && line.includes(phase1Mark)),
    'sw-conduct duty line marks dispatching the next baton as upstream semantics not executed or exposed in phase 1',
  )
  assert.ok(
    conductLines.some((line) => line.startsWith('| `auto` |') && line.includes('自动接力，交票即止') && line.includes(phase1Mark)),
    'sw-conduct auto mode row marks automatic relay as upstream semantics not executed or exposed in phase 1',
  )

  for (const rel of [
    'skills/sw-route/docs/cycle-launch.md',
    'skills/sw-route/docs/cross-host.md',
    'skills/sw-conduct/docs/startup.md',
    'skills/sw-conduct/docs/close-and-handoff.md',
    'skills/sw-conduct/docs/conduct-dsh-dispatch.md',
    'skills/sw-conduct/docs/conduct-dispatch-troubleshooting.md',
  ]) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    assert.doesNotMatch(text, /```pwsh/, `${rel} must not carry runnable action blocks`)
    assert.match(text, /只读/, `${rel} states the phase-1 read-only boundary`)
    const entry = manifest.files.find((item) => item.path === rel)
    assert.ok(entry.adaptations.some((id) => id.startsWith('overlay:')), `${rel} is a recorded overlay replacement`)
  }
  const cycleLaunch = readFileSync(join(REPO_ROOT, 'skills/sw-route/docs/cycle-launch.md'), 'utf8')
  assert.match(cycleLaunch, /自动起跑与接力不可在本阶段执行/)
  assert.match(cycleLaunch, /无授权自动起跑与自动接力未开放/)
  assert.match(cycleLaunch, /`authorize` 载荷/)
  assert.match(cycleLaunch, /一次授权只覆盖认领的那个任务/)
  assert.match(cycleLaunch, /两步桌面交付/)
  assert.match(cycleLaunch, /`--visible`/)
  assert.match(cycleLaunch, /delivery 交付令牌|交付令牌/)
  // The restricted whole-line faces are part of the documented open surface now.
  assert.match(cycleLaunch, /`cycle grant <cycle>`/)
  assert.match(cycleLaunch, /`advance <cycle> --preview`/)
  assert.match(cycleLaunch, /codex-planning-entry/)
  assert.match(cycleLaunch, /与单节点 `authorize` 授权严格分开命名与校验/)
  assert.match(cycleLaunch, /desktop-launcher-relay/)
  for (const lang of ['zh', 'en']) {
    const guide = readFileSync(join(REPO_ROOT, 'overlays', lang, 'sw-route/docs/cycle-launch.md'), 'utf8')
    assert.match(guide, /execute-only-v1/)
    assert.match(guide, /manual-handoff/)
    assert.match(guide, /supersedeRevoked/)
  }
  assert.match(cycleLaunch, /`advance <cycle> --stop`/)
  assert.match(readFileSync(join(REPO_ROOT, 'skills/sw-conduct/docs/startup.md'), 'utf8'), /不执行上游|均不可执行|本阶段只做只读查询/)
  assert.match(readFileSync(join(REPO_ROOT, 'skills/sw-conduct/docs/close-and-handoff.md'), 'utf8'), /在本阶段不可执行|本阶段只汇报只读结果/)
  const dshDispatchDoc = readFileSync(join(REPO_ROOT, 'skills/sw-conduct/docs/conduct-dsh-dispatch.md'), 'utf8')
  assert.match(dshDispatchDoc, /Codex 第一阶段启用的是唯一工具里的\*\*单节点授权派发\*\*与\*\*受限整线推进面\*\*/)
  assert.match(dshDispatchDoc, /两步桌面交付/)
  assert.match(dshDispatchDoc, /`cycle grant <cycle>`/)
  assert.match(dshDispatchDoc, /绑定 `codex-planning-entry` 的有效授权下每次调用推进一波/)
  assert.match(dshDispatchDoc, /直接调用 Sidecar 控制面、宿主接力、`DSH_CONDUCT_SPAWN_DRY_RUN` 演练、面板批量推进——一律不启用/)
  assert.match(dshDispatchDoc, /上游引擎的无授权 `advance` 被拒绝/)

  // The remaining actionable lines of the two skills and their directly referenced action docs
  // carry in-place phase-1 qualifiers instead of relying on the first-screen banner alone.
  // Planning-write lines (dag add/dag depend/cycle create/config set/node docs in sw-route) are
  // the open surface: they must NOT carry the refused marker, and their section is governed by
  // the planning-entry note; refused lines keep the upstream marker.
  const phase1Marker = '（上游语义；Codex 第一阶段不执行/不开放）'
  const hasRefusedLine = (file, needle, label) => {
    const line = readFileSync(join(REPO_ROOT, file), 'utf8').split('\n').find((text) => text.includes(needle))
    assert.ok(line !== undefined, `${label}: line containing ${needle} exists`)
    assert.ok(line.includes(phase1Marker) || line.includes('Codex 第一阶段只读限定'), `${label}: ${needle} is qualified in place`)
  }
  const hasPlanningLine = (file, needle, label) => {
    const lines = readFileSync(join(REPO_ROOT, file), 'utf8').split('\n')
    const line = lines.find((text) => text.includes(needle))
    assert.ok(line !== undefined, `${label}: line containing ${needle} exists`)
    assert.doesNotMatch(line, /上游语义；Codex 第一阶段不执行/, `${label}: ${needle} is an open planning action, not refused upstream semantics`)
    return line
  }
  hasRefusedLine('skills/sw-route/SKILL.md', '先执行 `init`', 'sw-route cold start')
  hasPlanningLine('skills/sw-route/SKILL.md', '执行 `dag add --from-file` 并写入节点文件', 'sw-route landing')
  hasPlanningLine('skills/sw-route/SKILL.md', '新增节点', 'sw-route landing heading')
  assert.ok(
    readFileSync(join(REPO_ROOT, 'skills/sw-route/SKILL.md'), 'utf8').includes('Codex 规划入口落地限定'),
    'the landing section carries the planning-entry override note',
  )
  hasRefusedLine('skills/sw-route/SKILL.md', '检查并发上限后派 subagent 执行', 'sw-route dispatch')
  hasRefusedLine('skills/sw-route/SKILL.md', '**提交**：仅提交', 'sw-route commit')
  hasRefusedLine('skills/sw-route/SKILL.md', '派 subagent，不进图', 'sw-route choose path')
  // The upstream coloring line names `cycle add` alongside `dag add`, so it stays a refused
  // upstream-semantics line; the batch-landing line is pure `dag add --from-file --cycle` and is
  // now an open planning action.
  hasRefusedLine('skills/sw-route/docs/node-spec.md', '`dag add <标题> --cycle <cycle>`', 'node-spec coloring (names cycle add too)')
  hasPlanningLine('skills/sw-route/docs/node-spec.md', '`dag add --from-file <子图.json> --cycle <线名>`', 'node-spec batch landing')
  assert.match(readFileSync(join(REPO_ROOT, 'skills/sw-route/docs/node-spec.md'), 'utf8'), /Codex 规划入口落地限定.*node docs/, 'node-spec landing note names the node docs helper')
  hasRefusedLine('skills/sw-route/docs/align.md', '`spark add', 'align spark parking')
  hasRefusedLine('skills/shared/subagents.md', '派发任务前', 'shared subagent concurrency')
  hasRefusedLine('skills/shared/talking.md', '派子 agent 查证', 'shared talking')
  hasRefusedLine('skills/sw-conduct/SKILL.md', '先执行一次 `init`', 'sw-conduct init')
  hasRefusedLine('skills/sw-conduct/SKILL.md', '派 Execute subagent（可读写', 'sw-conduct Execute dispatch')
  hasRefusedLine('skills/sw-conduct/SKILL.md', '可并行派多个 subagent', 'sw-conduct parallel dispatch')
  hasRefusedLine('skills/sw-conduct/SKILL.md', '`git rebase --abort`', 'sw-conduct sync')
  hasRefusedLine('skills/sw-conduct/docs/review-fix.md', '派**一个只读 subagent**', 'review-fix Review dispatch')
  hasRefusedLine('skills/sw-conduct/docs/review-fix.md', '派**新的** Fix subagent', 'review-fix Fix dispatch')
  hasRefusedLine('skills/sw-conduct/docs/git-and-worktree.md', '`git pull --rebase`', 'git-and-worktree pull')
  hasRefusedLine('skills/sw-conduct/docs/conduct-state.md', '`git commit` → `git push` → `advance`', 'conduct-state close order')
  hasRefusedLine('skills/sw-conduct/docs/conduct-node-tags.md', '`cycle add <line> <node…>`', 'conduct-node-tags coloring')
  hasRefusedLine('skills/sw-conduct/subagent-prompts/execute.md', '不执行 `git commit` 或 `git push`', 'execute prompt')
  hasRefusedLine('skills/sw-conduct/subagent-prompts/fix.md', '不执行 `git commit` 或 `git push`', 'fix prompt')
  hasRefusedLine('skills/sw-conduct/subagent-prompts/review.md', '不执行 `git commit`', 'review prompt')

  const conductText = readFileSync(join(REPO_ROOT, 'skills/sw-conduct/SKILL.md'), 'utf8')
  for (const row of [
    '| 1. 收尾前指南动作 |',
    '| 2. 写 `run.md` |',
    '| 3. 提交 / 合回 |',
    '| 4. 最终核验 |',
    '| 5. 自查 |',
    '| 6. 关节点 |',
    '| 7. 提交记录 |',
    '| 8. Push |',
    '| 9. 推进 |',
  ]) {
    const line = conductText.split('\n').find((text) => text.startsWith(row))
    assert.ok(line !== undefined, `close-out row exists: ${row}`)
    assert.match(line, /Codex 第一阶段(?:不执行|不写盘|仅只读核验|不产生交付物)/, `close-out row is qualified: ${row}`)
  }
  for (const heading of ['## 执行循环', '### 报告规范', '## 参照与反模式']) {
    const text = conductText.split('\n').find((line) => line.startsWith(heading))
    assert.ok(text !== undefined, `sw-conduct section exists: ${heading}`)
  }
  assert.match(conductText, /Codex 第一阶段执行循环限定/)
  assert.match(conductText, /不派 Execute\/Review\/Fix\/Doc-sync 等任何 subagent/)
  assert.match(conductText, /本阶段不提交、不合回、不写任何 git 记录/)
  assert.match(conductText, /本阶段不推送任何远端/)

  // The generic in-place qualifier covers exactly the directly referenced companion action docs;
  // each keeps its upstream facts with marker lines rather than being replaced or hand-edited.
  const qualifiedDocs = manifest.files
    .filter((entry) => (entry.adaptations ?? []).includes('qualify:phase1-action-lines'))
    .map((entry) => entry.path)
    .sort()
  assert.deepEqual(qualifiedDocs, [
    'skills/shared/subagents.md',
    'skills/shared/talking.md',
    'skills/sw-conduct/SKILL.md',
    'skills/sw-conduct/anti-patterns.md',
    'skills/sw-conduct/docs/conduct-node-tags.md',
    'skills/sw-conduct/docs/conduct-state.md',
    'skills/sw-conduct/docs/git-and-worktree.md',
    'skills/sw-conduct/docs/review-fix.md',
    'skills/sw-conduct/subagent-anti-patterns/execute.md',
    'skills/sw-conduct/subagent-anti-patterns/review.md',
    'skills/sw-conduct/subagent-prompts/execute.md',
    'skills/sw-conduct/subagent-prompts/fix.md',
    'skills/sw-conduct/subagent-prompts/review.md',
    'skills/sw-route/SKILL.md',
    'skills/sw-route/anti-patterns.md',
    'skills/sw-route/docs/align.md',
    'skills/sw-route/docs/node-spec.md',
  ])
  // This anti-pattern list only describes a review role's behaviour; its localized note is enough
  // because it has no remaining imperative action line to mark.
  const relsWithOnlyNote = new Set(['skills/sw-conduct/subagent-anti-patterns/review.md'])
  const routeNoteDocs = new Set([
    'skills/sw-route/docs/align.md',
    'skills/sw-route/docs/node-spec.md',
    'skills/sw-route/anti-patterns.md',
  ])
  for (const rel of qualifiedDocs) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
    if (/\/SKILL\.md$/.test(rel)) {
      assert.match(text, /规划入口边界（本插件生产入口，优先于下文）/)
    } else if (routeNoteDocs.has(rel)) {
      assert.match(text, /Codex 规划入口限定（就地适用）/, `${rel} carries its planning-entry note`)
    } else {
      assert.match(text, /Codex 第一阶段只读限定（就地适用）/, `${rel} carries its localized phase-1 note`)
    }
    if (!relsWithOnlyNote.has(rel)) assert.ok(text.includes(phase1Marker), `${rel} has marked action lines`)
  }
  // conduct-node-tags still flattens its two relative links to the same files.
  assert.ok(readFileSync(join(REPO_ROOT, 'skills/sw-conduct/docs/conduct-node-tags.md'), 'utf8').includes('[`conduct-state.md`](conduct-state.md)'))
  assert.ok(readFileSync(join(REPO_ROOT, 'skills/sw-conduct/docs/conduct-node-tags.md'), 'utf8').includes('[`conduct-dsh-dispatch.md`](conduct-dsh-dispatch.md)'))
  // The shell blocks of the git manual carry an in-block phase-1 comment so no command block is runnable.
  const gitManual = readFileSync(join(REPO_ROOT, 'skills/sw-conduct/docs/git-and-worktree.md'), 'utf8')
  const shellBlocks = [...gitManual.matchAll(/```pwsh\n([\s\S]*?)```/g)].map((match) => match[1])
  assert.ok(shellBlocks.length >= 4)
  for (const block of shellBlocks) {
    assert.ok(block.split('\n')[0].includes('上游语义；Codex 第一阶段不执行/不开放'), 'each pwsh block opens with a phase-1 reference comment')
  }

  const differences = readFileSync(join(REPO_ROOT, 'docs/host-differences.md'), 'utf8')
  for (const replacement of manifest.overlays.replacements) {
    assert.ok(differences.includes(replacement.target), `host-differences.md explains ${replacement.target}`)
  }
  const patchIds = new Set()
  for (const entry of manifest.files) {
    for (const id of entry.adaptations ?? []) {
      if (id !== 'banner:planning-entry' && !id.startsWith('overlay:')) patchIds.add(id)
    }
  }
  assert.deepEqual([...patchIds].sort(), [
    'qualify:phase1-action-lines',
    'zh-conduct-attach-not-executed',
    'zh-conduct-close-override',
    'zh-conduct-duty-no-relay',
    'zh-conduct-entry-override',
    'zh-conduct-exec-override',
    'zh-conduct-init-not-executed',
    'zh-conduct-light-not-executed',
    'zh-conduct-manual-not-executed',
    'zh-conduct-mode-auto-no-relay',
    'zh-conduct-readall-override',
    'zh-conduct-redline-no-relay',
    'zh-conduct-refs-phase1',
    'zh-conduct-report-override',
    'zh-conduct-row1-not-executed',
    'zh-conduct-row2-not-written',
    'zh-conduct-row3-not-executed',
    'zh-conduct-row4-readonly',
    'zh-conduct-row5-readonly',
    'zh-conduct-row6-not-executed',
    'zh-conduct-row7-not-executed',
    'zh-conduct-row8-not-executed',
    'zh-conduct-row9-not-executed',
    'zh-route-boundary-no-launch',
    'zh-route-choose-override',
    'zh-route-color-not-executed',
    'zh-route-config-write-not-executed',
    'zh-route-crosshost-not-executed',
    'zh-route-edit-not-executed',
    'zh-route-flow-phase1',
    'zh-route-init-not-executed',
    'zh-route-landing-override',
    'zh-route-nodespec-debt-limit',
    'zh-route-nodespec-landing-limit',
    'zh-route-query-phase1',
    'zh-route-role-phase1',
    'zh-route-step5-no-launch',
  ])
  for (const id of patchIds) assert.ok(differences.includes(id), `host-differences.md explains patch ${id}`)
  assert.match(differences, /sw-route/)
  assert.match(differences, /sw-conduct/)
  assert.match(differences, /只读/)
  assert.match(differences, /规划入口/)
  // The banner id changed with the planning surface; the manifest must record it on every
  // delivered (adapted) SKILL.md, not on the vendored upstream copies.
  for (const entry of manifest.files.filter((item) => /^skills\/[^/]+\/SKILL\.md$/.test(item.path))) {
    assert.ok((entry.adaptations ?? []).includes('banner:planning-entry'), `${entry.path} records banner:planning-entry`)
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

test('every action-rule line in the 17 qualified docs is qualified and every full-text note bans unmarked instructions too', () => {
  const phase1Marker = '上游语义；Codex 第一阶段不执行/不开放'
  const qualifiedDocs = manifest.files
    .filter((entry) => (entry.adaptations ?? []).includes('qualify:phase1-action-lines'))
    .map((entry) => entry.path)
    .sort()
  assert.equal(qualifiedDocs.length, 17)

  // Independent copy of the documented action rule (commands that write, dispatch, run the
  // execution loop, commit or push). It is deliberately not imported from the generator: if the
  // production rule is weakened without updating this invariant, the regenerated docs lose their
  // markers and this scan goes red.
  const actionPatterns = [
    // `hosts`, `cycle preflight` and `cycle create` are exposed planning queries/writes, and
    // `dag add`/`dag depend`/`config set` (workspace layers) are open planning writes, so lines
    // naming them are no longer marked as unexecutable upstream semantics (kept in lockstep with
    // scripts/host-adaptation.mjs).
    /\b(?:init|register|migrate|hold|settle|advance|dispatch|handoff|clean-temp|merge-ledger|roster)\b/i,
    /config\s+unset\b/,
    /config\s+set[^\n]*--global/,
    /\bdag\s+(?:update|rm|split|status|approve|revive|undepend)\b/,
    /\bcycle\s+(?:start|add|pause|resume|rename|close|retry|rm)\b/,
    /\b(?:spark|instruction|issue)\s+(?:add|update|promote|done|drop|resolve|reject|acknowledge|remove|mark|revive|rm)\b/,
    /\bdoctor\b[^\n]*--fix/,
    /\bgit(?: -C \S+)?\s+(?:add|commit|push|pull|rebase|merge|rm|worktree|branch|reset|checkout|clean|fetch|clone)\b/i,
    /\b(?:commit|push|pull|rebase|merge|squash|worktree)\b/i,
    /派/,
    /提交|推送|合回|合入|拉取|执行循环/,
    // Chinese execution-loop / dispatch imperatives that do not name a CLI verb. These are the
    // review-3 m2 omissions: light-node self execution, pre-execution preparation, merging tasks
    // into a subagent prompt, checking a subagent report, review/fix continuation and recording
    // decisions into run.md.
    /你亲自|亲自执行/,
    /完成前置检查|隔离准备|执行前准备/,
    /合并任务[^\n]*子\s*agent/,
    /核对四项|要求补交/,
    /按顺序执行以下/,
    /修完(?:回|不再)|不再回审/,
    /执行最后一轮 Fix|持续执行 Review/,
    /重跑一次复审/,
    /跑完循环与收尾/,
    /记入[^\n]*自主决策清单/,
    /记入[^\n]*已知未解决项/,
  ]
  const probeOf = (line) => line
    .replace(/\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/[\w./\\:-]+\.md\b/g, '')
    .replace(/派生态|派生/g, '')
  const findings = []
  const shellBlocks = []
  let scannedLines = 0
  let qualifiedMatches = 0
  for (const rel of qualifiedDocs) {
    const lines = readFileSync(join(REPO_ROOT, rel), 'utf8').split('\n')
    let inFrontmatter = lines[0] !== undefined && lines[0].trim() === '---'
    let inCode = false
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      const trimmed = line.trim()
      if (inFrontmatter) {
        if (index > 0 && trimmed === '---') inFrontmatter = false
        continue
      }
      if (trimmed.startsWith('```')) {
        if (!inCode) {
          inCode = true
          const language = trimmed.slice(3).trim().toLowerCase()
          if (['pwsh', 'powershell', 'sh', 'bash', 'console'].includes(language)) {
            shellBlocks.push({ rel, line: index + 1, first: lines[index + 1] ?? '' })
          }
        } else {
          inCode = false
        }
        continue
      }
      if (inCode || trimmed === '' || trimmed.startsWith('#')) continue
      scannedLines += 1
      const probe = probeOf(line)
      if (!actionPatterns.some((pattern) => pattern.test(probe))) continue
      // Inline qualification (the in-place marker or an explicit phase-1 sentence). A marker on
      // the line is accepted only when it is the phase-1 marker itself or explicitly says phase 1
      // / 第一阶段, never merely because the line talks about upstream semantics.
      if (line.includes(phase1Marker) || line.includes('第一阶段') || /phase[- ]?1/i.test(line)) {
        qualifiedMatches += 1
        continue
      }
      findings.push(`${rel}:${index + 1}: ${trimmed}`)
    }
  }
  assert.deepEqual(findings, [], `action-rule lines without an in-place phase-1 qualification:\n${findings.join('\n')}`)
  assert.ok(scannedLines > 500, `scan actually visited the qualified docs (${scannedLines} lines)`)
  assert.ok(qualifiedMatches > 150, `scan actually matched qualified action lines (${qualifiedMatches})`)

  // Explicit block-level coverage: every shell code fence opens with the in-block non-execution
  // reference comment (the commands inside are kept verbatim as upstream reference).
  assert.ok(shellBlocks.length >= 4, `shell code blocks scanned: ${shellBlocks.length}`)
  for (const block of shellBlocks) {
    assert.ok(block.first.includes(phase1Marker), `${block.rel}:${block.line} shell block must open with the in-block phase-1 reference comment`)
  }

  // The localized note of every non-SKILL qualified doc must ban the whole document's remaining
  // upstream write/dispatch/execution-loop/commit/push instructions regardless of whether a line
  // carries a marker, and must not contain the old "only lines marked ..." narrowing. The three
  // sw-route docs carry the planning-entry note (the open surface is named there); the other
  // twelve keep the read-only note.
  const nonSkillDocs = qualifiedDocs.filter((rel) => !/\/SKILL\.md$/.test(rel))
  assert.equal(nonSkillDocs.length, 15)
  const routeNoteDocs = new Set(['skills/sw-route/docs/align.md', 'skills/sw-route/docs/node-spec.md', 'skills/sw-route/anti-patterns.md'])
  for (const rel of nonSkillDocs) {
    const noteLine = readFileSync(join(REPO_ROOT, rel), 'utf8').split('\n')
      .find((line) => line.startsWith('> **Codex ') && line.includes('（就地适用）**'))
    assert.ok(noteLine !== undefined, `${rel} carries its localized note`)
    if (routeNoteDocs.has(rel)) {
      assert.match(noteLine, /Codex 规划入口限定（就地适用）/, `${rel} carries the planning-entry note`)
      assert.match(noteLine, /node docs/, `${rel} planning note names the node docs helper`)
    } else {
      assert.match(noteLine, /Codex 第一阶段只读限定（就地适用）/, `${rel} carries its read-only note`)
    }
    assert.match(noteLine, /无论是否带行尾标记/, `${rel} note does not make the ban depend on a trailing marker`)
    assert.doesNotMatch(noteLine, /凡标有/, `${rel} note must not limit the ban to marked lines`)
  }
  // User-facing docs state the same scope and do not claim every line was individually marked.
  const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
  assert.match(readme, /无论该行是否带标记/)
  assert.doesNotMatch(readme, /逐处就地标记为上游语义/)
  const differences = readFileSync(join(REPO_ROOT, 'docs/host-differences.md'), 'utf8')
  assert.match(differences, /无论该行是否带行尾标记/)
  assert.doesNotMatch(differences, /的每一行，都在行尾/)
})
