/**
 * macOS adapter. Coverage (honest scope — no native desktop has been field-accepted):
 * - delivered + unit-tested: app-bundle location/validation (`locateEntry`), direct-child
 *   launch with the scrubbed per-launch WS URL, the direct private AF_UNIX endpoint URL, the
 *   launch dir mode, service spawn/kill and exit notification for a *direct* chain child.
 * - not delivered here: a launchd/agent custody equivalent of the Windows job object (a
 *   hard-killed launcher can leave the service running; graceful shutdown always reclaims
 *   it), and `open -a` style detached launches — the launcher refuses a config that uses a
 *   detached launch mode because the desktop exit signal cannot be bound to it yet.
 */
import { existsSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { createLaunchDir, defaultStateRoot, killTree } from './posix.mjs'
import { directSocketUrl } from './common.mjs'

export const id = 'darwin'

export { createLaunchDir, defaultStateRoot, killTree }

/**
 * Locate and validate the desktop app bundle from configuration. Two accepted shapes (mirroring
 * the Windows adapter so a custom launch chain is first-class here too):
 * - `config.entry.appPath` naming the .app bundle (never a baked-in path); the executable is
 *   the bundle's `Contents/MacOS/<name>` unless an explicit `config.entry.executablePath` is
 *   given. Anything missing or outside the bundle refuses.
 * - `config.entry.chainCommand` (a fully resolved bootstrap command) with the always-required
 *   `config.entry.executablePath`.
 * The launcher never guesses an app.
 */
export function locateEntry(config) {
  const entry = config?.entry ?? {}
  const explicitExecutablePath = typeof entry.executablePath === 'string' && entry.executablePath.trim() !== ''
    ? resolve(entry.executablePath)
    : null
  if (Array.isArray(entry.chainCommand) && entry.chainCommand.length > 0) {
    if (entry.chainCommand.some((part) => typeof part !== 'string' || part === '')) {
      return { ok: false, reason: 'entry.chainCommand must be an array of non-empty argument strings' }
    }
    if (explicitExecutablePath === null || !existsSync(explicitExecutablePath) || !statSync(explicitExecutablePath).isFile()) {
      return { ok: false, reason: 'a custom launch chain must supply an existing executablePath for the desktop executable (used to validate the peer); refusing to guess' }
    }
    return { ok: true, executablePath: explicitExecutablePath, chainCommand: [...entry.chainCommand], workingDirectory: entry.workingDirectory ?? null, launchMode: 'direct' }
  }
  const appPath = typeof entry.appPath === 'string' && entry.appPath.trim() !== '' ? resolve(entry.appPath) : null
  if (appPath === null || !isAbsolute(appPath)) {
    return { ok: false, reason: 'macOS entry configuration must supply an absolute appPath to the .app bundle; refusing to guess' }
  }
  if (!existsSync(appPath) || !statSync(appPath).isDirectory() || !appPath.endsWith('.app')) {
    return { ok: false, reason: `the configured app bundle does not exist as a directory: ${appPath}` }
  }
  const executablePath = explicitExecutablePath ?? join(appPath, 'Contents', 'MacOS', basename(appPath, '.app'))
  if (!existsSync(executablePath) || !statSync(executablePath).isFile()) {
    return { ok: false, reason: `the desktop executable was not found inside the bundle: ${executablePath}` }
  }
  const launchMode = entry.launchMode ?? 'direct'
  if (launchMode !== 'direct') {
    return { ok: false, reason: `macOS launch mode ${JSON.stringify(launchMode)} is not delivered: the desktop exit signal requires a direct child (use launchMode "direct")` }
  }
  return { ok: true, executablePath, chainCommand: [executablePath], workingDirectory: entry.workingDirectory ?? null, launchMode }
}

/**
 * The desktop chain for this launch: the bundle executable as a direct child, so the exit
 * notification is the child `exit` event. A detached `open -a` launch is refused at
 * locateEntry time — the launcher cannot watch what the OS detaches.
 */
export function buildLaunchChain({ entry, env }) {
  return { command: entry.chainCommand, workingDirectory: entry.workingDirectory ?? null, env }
}

/** The desktop dials the launch's private AF_UNIX endpoint directly — no pipe bridge. */
export function desktopUrlFor({ sockPath }) {
  return directSocketUrl({ sockPath })
}

export async function openBridge({ sockPath }) {
  // POSIX has no named-pipe hop: the only bridge state is the endpoint path itself. Peer
  // identity is confirmed at the protocol layer instead (initialize codexHome pin +
  // server/diagnostics pid), which is what the plugin connection layer checks.
  return { kind: 'direct-socket', sockPath, desktopUrl: desktopUrlFor({ sockPath }), command() {}, dispose() {} }
}

export function spawnChain({ command, workingDirectory, env }) {
  if (!Array.isArray(command) || command.length === 0) throw new Error('spawnChain: command is required')
  const child = spawn(command[0], command.slice(1), { cwd: workingDirectory ?? undefined, env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderrTail = ''
  child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-4000) })
  return { child, stderrTail: () => stderrTail }
}

export function spawnService({ exe, args, cwd, env }) {
  const child = spawn(exe, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderrTail = ''
  child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-4000) })
  return { child, stderrTail: () => stderrTail }
}
