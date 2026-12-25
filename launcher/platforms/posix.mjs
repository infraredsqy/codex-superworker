/**
 * Shared POSIX pieces for the macOS/Linux adapters. Coverage note (mirrored in the docs):
 * app location, launch-argument parsing and the direct private-endpoint shape are delivered
 * and unit-tested; service custody is a plain supervised child (no job-object equivalent is
 * delivered — a hard-killed launcher can leave the service running until the desktop drops
 * it, which is stated rather than papered over), and no native desktop has been through
 * field acceptance yet.
 */
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Private launch dir under a user-scoped root: user-only mode, no broad inheritance. */
export function createLaunchDir(base, launchId) {
  const dir = join(base, `l-${launchId.slice(0, 8)}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** Plain child kill: SIGTERM first, SIGKILL fallback after the grace window. */
export function killTree(child, { graceMs = 3000 } = {}) {
  if (child.exitCode !== null || child.signalCode !== null) return
  try { child.kill() } catch { /* already gone */ }
  const deadline = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
  }, graceMs)
  deadline.unref()
}

/**
 * Parse one freedesktop `.desktop` file into its Desktop Entry fields. Returns null for a
 * missing file or a file without a [Desktop Entry] section (never a guessed entry).
 */
export function parseDesktopEntryFile(path) {
  let text
  try {
    if (!statSync(path).isFile()) return null
    text = readFileSync(path, 'utf8')
  } catch { return null }
  const fields = new Map()
  let inSection = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('[')) { inSection = line === '[Desktop Entry]'; continue }
    if (!inSection) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!fields.has(key)) fields.set(key, line.slice(eq + 1).trim())
  }
  return fields.size > 0 ? Object.fromEntries(fields) : null
}

/**
 * Split an `Exec=` line into argv the way the spec prescribes: quoted arguments stay whole,
 * the reserved field codes (%f %F %u %U %d %D %n %N %i %c %k %v %m) are dropped — the
 * launcher never invents file or URL arguments for the desktop chain.
 */
export function parseDesktopExec(exec) {
  if (typeof exec !== 'string' || exec.trim() === '') throw new Error('parseDesktopExec: Exec must be a non-empty string')
  const argv = []
  let token = ''
  let quote = null
  const push = () => { if (token !== '' || quote !== null) { argv.push(token); token = ''; } }
  for (let i = 0; i < exec.length; i += 1) {
    const ch = exec[i]
    // A backslash escapes the next character outside single quotes (where the spec keeps
    // backslashes verbatim) — but inside double quotes the freedesktop Exec key escapes only
    // " ` $ \, so a backslash before any other character keeps BOTH characters verbatim:
    // `Exec=cmd "C:\temp\x"` must yield the intact path, not chew it down to `C:tempx`.
    // (One-char comparison: `'\\\\'` here would compare one char against a two-character
    // string and never match, leaving `\"` and `\\` unparsed.)
    if (ch === '\\' && i + 1 < exec.length && quote !== "'") {
      if (quote !== '"' || '"`$\\'.includes(exec[i + 1])) { token += exec[++i]; continue }
    }
    if (quote === null && (ch === '"' || ch === "'")) { quote = ch; continue }
    if (quote !== null && ch === quote) { quote = null; continue }
    if (quote === null && /\s/.test(ch)) { push(); continue }
    if (ch === '%' && i + 1 < exec.length && /^[fFuUdDnNiIcCkKvVmM]$/.test(exec[i + 1])) { i += 1; continue }
    if (ch === '%' && i + 1 < exec.length && exec[i + 1] === '%') { token += '%'; i += 1; continue }
    token += ch
  }
  push()
  if (quote !== null) throw new Error('parseDesktopExec: unterminated quote in Exec')
  if (argv.length === 0) throw new Error('parseDesktopExec: Exec carries no command')
  return argv
}

export function defaultStateRoot(env = process.env) {
  if (typeof env.XDG_RUNTIME_DIR === 'string' && env.XDG_RUNTIME_DIR.trim() !== '') return join(env.XDG_RUNTIME_DIR, 'superworker-desktop')
  if (process.platform === 'darwin') return join(env.HOME ?? homedir(), 'Library', 'Application Support', 'superworker-desktop')
  return join(env.HOME ?? homedir(), '.local', 'state', 'superworker-desktop')
}
