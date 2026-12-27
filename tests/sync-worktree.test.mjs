// Sync compatibility on Windows: spaces in both paths and a linked Git worktree upstream.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPO_ROOT, findMcpUpstream, findUpstream, upstreamCoreDir } from './helpers/upstream.mjs'

const upstream = findUpstream()
const coreDir = upstreamCoreDir(upstream)

function runNode(scriptRel, args) {
  return spawnSync(process.execPath, [join(REPO_ROOT, scriptRel), ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, SW_MCP_UPSTREAM_DIR: findMcpUpstream() },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 32 * 1024 * 1024,
  })
}

function runGit(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

test('sync accepts Windows paths with spaces and a linked Git worktree as upstream', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-sync spaces '))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const main = join(base, 'upstream main with spaces')
  const worktreeUpstream = join(base, 'linked worktree with spaces')
  cpSync(join(coreDir, 'dist'), join(main, 'packages', 'superworker-core', 'dist'), { recursive: true })
  cpSync(join(coreDir, 'plugins'), join(main, 'packages', 'superworker-core', 'plugins'), { recursive: true })
  cpSync(join(coreDir, 'package.json'), join(main, 'packages', 'superworker-core', 'package.json'))
  cpSync(join(upstream, 'lib/standalone-ui'), join(main, 'lib', 'standalone-ui'), { recursive: true })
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
  const run = runNode('scripts/sync.mjs', ['--upstream', worktreeUpstream, '--lang', 'zh', '--root', target, '--json'])
  assert.equal(run.status, 0, run.stderr)
  const summary = JSON.parse(run.stdout)
  assert.equal(summary.ok, true)
  assert.equal(summary.upstream.commit, head.stdout.trim())
  assert.ok(summary.files > 150)
  const manifest = JSON.parse(readFileSync(join(target, 'sync-manifest.json'), 'utf8'))
  assert.equal(manifest.upstream.commit, head.stdout.trim())
  // Vendored engine/plugin bytes are copied verbatim from the worktree checkout (which may have
  // CRLF conversion); skill markdown is normalized to LF so the generated skills stay coherent.
  assert.equal(
    sha256(readFileSync(join(target, 'vendor/superworker-core/dist/index.mjs'))),
    sha256(readFileSync(join(worktreeUpstream, 'packages/superworker-core/dist/index.mjs'))),
  )
  assert.equal(
    sha256(readFileSync(join(target, 'vendor/superworker-ui/superworker-ui.js'))),
    sha256(readFileSync(join(worktreeUpstream, 'lib/standalone-ui/superworker-ui.js'))),
  )
  assert.equal(manifest.upstream.standaloneUiPath, 'lib/standalone-ui')
  assert.equal(manifest.mcpUpstream.themePath, 'sidecars/superworker/ui-theme.mjs')
  assert.equal(runNode('scripts/verify.mjs', ['--root', target]).status, 0)
  const check = runNode('scripts/sync.mjs', ['--upstream', worktreeUpstream, '--lang', 'zh', '--root', target, '--check', '--json'])
  assert.equal(check.status, 0, check.stderr)
  assert.equal(JSON.parse(check.stdout).ok, true)
})
