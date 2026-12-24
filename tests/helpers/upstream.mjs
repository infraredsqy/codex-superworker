// Locate the read-only dsh-superworker checkout used by sync/comparison tests.
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const VENDOR_ROOT = join(REPO_ROOT, 'vendor', 'superworker-core')

function looksLikeUpstream(dir) {
  return existsSync(join(dir, 'packages', 'superworker-core', 'dist', 'index.mjs'))
    && existsSync(join(dir, 'packages', 'superworker-core', 'plugins'))
}

export function findUpstream() {
  const candidates = []
  if (process.env.SW_UPSTREAM_DIR) candidates.push(resolve(process.env.SW_UPSTREAM_DIR))
  candidates.push(resolve(REPO_ROOT, '..', 'dsh-superworker'))
  // The execute worktree lives at <repo>/.superworker/worktrees/<id>; its main-tree sibling is four levels up.
  candidates.push(resolve(REPO_ROOT, '..', '..', '..', '..', 'dsh-superworker'))
  for (const candidate of candidates) {
    if (looksLikeUpstream(candidate)) return candidate
  }
  throw new Error(
    `cannot locate the read-only dsh-superworker upstream (looked in: ${candidates.join(', ')}). Set SW_UPSTREAM_DIR.`,
  )
}

export function upstreamCoreDir(upstreamRoot = findUpstream()) {
  return join(upstreamRoot, 'packages', 'superworker-core')
}
