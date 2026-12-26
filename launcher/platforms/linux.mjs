/**
 * Linux adapter. Coverage (honest scope — no native desktop has been field-accepted; WSL
 * covers only the common layer and the service protocol, per the design's platform table):
 * - delivered + unit-tested: `.desktop` entry location/validation and Exec argv parsing,
 *   direct-child launch with the scrubbed per-launch WS URL, the direct private AF_UNIX
 *   endpoint URL, the launch dir mode, service spawn/kill and exit notification for a
 *   direct chain child.
 * - not delivered here: single-instance activation nuances of concrete desktop environments
 *   and a job-object custody equivalent (see posix.mjs for the stated limitation).
 */
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { createLaunchDir, defaultStateRoot, killTree, parseDesktopEntryFile, parseDesktopExec } from './posix.mjs'
import { directSocketUrl } from './common.mjs'
import { spawn } from 'node:child_process'

export const id = 'linux'

export { createLaunchDir, defaultStateRoot, killTree }

/**
 * Locate and validate the desktop entry from configuration. Two accepted shapes (mirroring the
 * Windows adapter so a custom launch chain is first-class on every platform):
 * - `config.entry.desktopFilePath` pointing at an existing `[Desktop Entry]` file with an Exec
 *   line; field codes are stripped by the parser, and the executable is the parsed argv[0].
 * - `config.entry.chainCommand` (a fully resolved bootstrap command) with the always-required
 *   `config.entry.executablePath` (the desktop executable the peer check validates against).
 * A missing file, missing section or empty Exec refuses.
 */
export function locateEntry(config) {
  const entry = config?.entry ?? {}
  const executablePath = typeof entry.executablePath === 'string' && entry.executablePath.trim() !== ''
    ? resolve(entry.executablePath)
    : null
  if (Array.isArray(entry.chainCommand) && entry.chainCommand.length > 0) {
    if (entry.chainCommand.some((part) => typeof part !== 'string' || part === '')) {
      return { ok: false, reason: 'entry.chainCommand must be an array of non-empty argument strings' }
    }
    if (executablePath === null || !isAbsolute(executablePath) || !existsSync(executablePath) || !statSync(executablePath).isFile()) {
      return { ok: false, reason: 'a custom launch chain must supply an existing executablePath for the desktop executable (used to validate the peer); refusing to guess' }
    }
    return { ok: true, executablePath, chainCommand: [...entry.chainCommand], workingDirectory: entry.workingDirectory ?? null }
  }
  const desktopFilePath = typeof entry.desktopFilePath === 'string' && entry.desktopFilePath.trim() !== ''
    ? resolve(entry.desktopFilePath)
    : null
  if (desktopFilePath === null || !isAbsolute(desktopFilePath)) {
    return { ok: false, reason: 'Linux entry configuration must supply an absolute desktopFilePath to a .desktop file; refusing to guess' }
  }
  const fields = parseDesktopEntryFile(desktopFilePath)
  if (fields === null) {
    return { ok: false, reason: `the configured desktop entry is missing or carries no [Desktop Entry] section: ${desktopFilePath}` }
  }
  const exec = typeof fields.Exec === 'string' ? fields.Exec.trim() : ''
  if (exec === '') {
    return { ok: false, reason: `the desktop entry carries no Exec line: ${desktopFilePath}` }
  }
  let argv
  try { argv = parseDesktopExec(exec) } catch (error) {
    return { ok: false, reason: `the desktop entry Exec is unusable (${error instanceof Error ? error.message : String(error)}): ${exec}` }
  }
  return {
    ok: true,
    executablePath: argv[0],
    chainCommand: argv,
    workingDirectory: typeof fields.Path === 'string' && fields.Path.trim() !== '' ? resolve(fields.Path) : null,
  }
}

/** The desktop chain command: the entry's own argv as a direct child (exit = child event). */
export function buildLaunchChain({ entry, env }) {
  return { command: entry.chainCommand, workingDirectory: entry.workingDirectory ?? null, env }
}

/** The desktop dials the launch's private AF_UNIX endpoint directly — no pipe bridge. */
export function desktopUrlFor({ sockPath }) {
  return directSocketUrl({ sockPath })
}

export async function openBridge({ sockPath }) {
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
