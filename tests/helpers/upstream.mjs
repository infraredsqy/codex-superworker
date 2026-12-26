// Locate the read-only DSH and Antigravity checkouts used by sync/comparison tests.
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const VENDOR_ROOT = join(REPO_ROOT, 'vendor', 'superworker-core')

function looksLikeUpstream(dir) {
  return existsSync(join(dir, 'packages', 'superworker-core', 'dist', 'index.mjs'))
    && existsSync(join(dir, 'packages', 'superworker-core', 'plugins'))
}

function findCheckout(name, variable, matches) {
  const candidates = []
  if (process.env[variable]) candidates.push(resolve(process.env[variable]))
  candidates.push(resolve(REPO_ROOT, '..', name))
  // The execute worktree lives at <repo>/.superworker/worktrees/<id>; its main-tree sibling is four levels up.
  candidates.push(resolve(REPO_ROOT, '..', '..', '..', '..', name))
  for (const candidate of candidates) {
    if (matches(candidate)) return candidate
  }
  throw new Error(
    `cannot locate the read-only ${name} upstream (looked in: ${candidates.join(', ')}). Set ${variable}.`,
  )
}

export function findUpstream() {
  return findCheckout('dsh-superworker', 'SW_UPSTREAM_DIR', looksLikeUpstream)
}

export function findMcpUpstream() {
  return findCheckout('antigravity-superworker', 'SW_MCP_UPSTREAM_DIR', dir => existsSync(join(dir, 'mcp/shared/server.mjs')))
}

export function upstreamCoreDir(upstreamRoot = findUpstream()) {
  return join(upstreamRoot, 'packages', 'superworker-core')
}
