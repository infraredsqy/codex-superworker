// Sync compatibility on Windows: spaces in both paths and a linked Git worktree upstream.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { REPO_ROOT, CODEX_UI_MARKER } from '../scripts/lib/sync-core.mjs'

function runNode(scriptRel, args) {
  return spawnSync(process.execPath, [join(REPO_ROOT, scriptRel), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
  })
}

function runGit(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 })
}

test('sync accepts Windows paths with spaces and a linked Git worktree as upstream', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-sync spaces '))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const main = join(base, 'upstream main with spaces')
  const worktreeUpstream = join(base, 'linked worktree with spaces')
  const ag = join(base, 'AG source')
  const write = (root, rel, body) => {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
  }
  const skill = '---\nname: sw-route\n---\n'
  write(main, 'packages/superworker-core/package.json', '{"name":"superworker-core"}')
  write(main, 'packages/superworker-core/dist/index.mjs', 'export {}\n')
  write(main, 'packages/superworker-core/plugins/pipeline/skills/zh/sw-route/SKILL.md', skill)
  write(main, 'lib/standalone-ui/superworker-ui.js', `export const notice = "${CODEX_UI_MARKER}"\n`)
  write(main, 'lib/standalone-ui/superworker-ui.css', ':root {}\n')
  write(ag, 'plugin.json', '{"name":"antigravity-superworker"}')
  write(ag, 'mcp/shared/server.mjs', 'export {}\n')
  write(ag, 'sidecars/superworker/ui-theme.mjs', 'export const THEME_STYLESHEET = ""\n')
  assert.equal(runGit(main, ['init', '-q', '-b', 'main']).status, 0)
  assert.equal(runGit(main, ['add', '.']).status, 0)
  const commit = runGit(main, ['-c', 'user.email=sync-test@example.invalid', '-c', 'user.name=Sync Test', 'commit', '-q', '-m', 'chore: upstream snapshot'])
  assert.equal(commit.status, 0, commit.stderr)
  const addWorktree = runGit(main, ['worktree', 'add', '-q', worktreeUpstream, '-b', 'sync-probe'])
  assert.equal(addWorktree.status, 0, addWorktree.stderr)
  assert.equal(statSync(join(worktreeUpstream, '.git')).isFile(), true, 'linked worktree has a .git file, not a directory')
  const head = runGit(worktreeUpstream, ['rev-parse', 'HEAD'])
  assert.equal(head.status, 0)
  const target = join(base, 'generated plugin with spaces')
  const args = ['--upstream', worktreeUpstream, '--mcp-upstream', ag, '--lang', 'zh', '--root', target, '--json']
  const run = runNode('scripts/sync.mjs', args)
  assert.equal(run.status, 0, run.stderr)
  const summary = JSON.parse(run.stdout)
  assert.equal(summary.ok, true)
  assert.equal(summary.upstream.commit, head.stdout.trim())
  const manifest = JSON.parse(readFileSync(join(target, 'sync-manifest.json'), 'utf8'))
  assert.equal(manifest.upstream.commit, head.stdout.trim())
  // Vendored engine/plugin bytes are copied verbatim from the worktree checkout (which may have
  // CRLF conversion); skill markdown is normalized to LF so the generated skills stay coherent.
  assert.deepEqual(
    readFileSync(join(target, 'vendor/superworker-core/dist/index.mjs')),
    readFileSync(join(worktreeUpstream, 'packages/superworker-core/dist/index.mjs')),
  )
  assert.deepEqual(
    readFileSync(join(target, 'vendor/superworker-ui/superworker-ui.js')),
    readFileSync(join(worktreeUpstream, 'lib/standalone-ui/superworker-ui.js')),
  )
  assert.equal(readFileSync(join(target, 'skills/sw-route/SKILL.md'), 'utf8'), skill)
  assert.equal(manifest.upstream.standaloneUiPath, 'lib/standalone-ui')
  assert.equal(manifest.mcpUpstream.themePath, 'sidecars/superworker/ui-theme.mjs')
  assert.equal(runNode('scripts/verify.mjs', ['--root', target]).status, 0)
  const check = runNode('scripts/sync.mjs', [...args, '--check'])
  assert.equal(check.status, 0, check.stderr)
  assert.equal(JSON.parse(check.stdout).ok, true)
})
