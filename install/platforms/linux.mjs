/**
 * Linux install platform adapter (sample-shape delivery — path and entry shapes are unit-tested
 * with env-driven user homes, but no native Linux desktop has been field-accepted; the design's
 * platform table marks native-desktop acceptance as pending).
 *
 * The created entry is one freedesktop `.desktop` file in the user applications directory
 * (`$XDG_DATA_HOME/applications`, default `~/.local/share/applications`), whose Exec line runs
 * the packed launcher. The Exec quoting follows the freedesktop spec (double quotes around
 * arguments that need it, `" \` $ escaped inside them) and is asserted to round-trip through
 * the launcher's own `parseDesktopExec`.
 *
 * Classification: entries found in the applications directory carry the same `applications`
 * kind the created entry uses (one name for one directory); Desktop items are user-created.
 * Only manifest-recorded entries that still match this install's content are ever removed.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { parseDesktopExec } from '../../launcher/platforms/posix.mjs'

export const id = 'linux'

const ENTRY_NAME = 'superworker-desktop.desktop'

export function defaultProductRoot(env = process.env) {
  const dataHome = env.XDG_DATA_HOME ?? join(env.HOME ?? '', '.local', 'share')
  if (typeof dataHome !== 'string' || dataHome.trim() === '' || dataHome === join('', '.local', 'share')) {
    throw new Error('could not resolve the default product root (no XDG_DATA_HOME/HOME); pass --root')
  }
  return join(dataHome, 'superworker')
}

export function applicationsDir(env = process.env) {
  return join(env.XDG_DATA_HOME ?? join(env.HOME ?? '', '.local', 'share'), 'applications')
}

export function desktopDir(env = process.env) {
  return join(env.HOME ?? '', 'Desktop')
}

export function planEntryPath(env = process.env, root) {
  return { kind: 'applications', path: join(applicationsDir(env), ENTRY_NAME) }
}

/** Exec-side quoting per the freedesktop spec, asserted to round-trip parseDesktopExec. */
export function execLine(argv) {
  const quote = (token) => {
    if (!/[\s"`$\\"]/.test(token)) return token
    return `"${token.replace(/[\\`$"]/g, (ch) => `\\${ch}`)}"`
  }
  return argv.map(quote).join(' ')
}

function desktopFileContent({ nodeExe, launcherPath, configPath, stateDir }) {
  const exec = execLine([nodeExe, launcherPath, '--config', configPath, '--state-root', stateDir])
  // Self-check: the generated Exec must parse back to exactly the argv it was built from
  // through the launcher's own parser (the same parser the launcher uses at every start).
  const parsed = parseDesktopExec(exec)
  if (JSON.stringify(parsed) !== JSON.stringify([nodeExe, launcherPath, '--config', configPath, '--state-root', stateDir])) {
    throw new Error(`the generated Exec line does not round-trip through the launcher's Exec parser: ${exec}`)
  }
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=SuperWorker Desktop',
    'Comment=Open the shared SuperWorker desktop (packed launcher)',
    `Exec=${exec}`,
    'Terminal=false',
    'Categories=Development;',
    '',
  ].join('\n')
}

function hashContent(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

const createHashSha256 = hashContent

export async function createEntry({ env = process.env, root, appDir, configPath, stateDir, nodeExe, shell, log = () => {} }) {
  const plan = planEntryPath(env, root)
  mkdirSync(join(root, 'bin'), { recursive: true })
  mkdirSync(join(root, 'state'), { recursive: true })
  mkdirSync(dirname(plan.path), { recursive: true })
  const content = desktopFileContent({ nodeExe, launcherPath: join(appDir, 'launcher', 'desktop-launcher.mjs'), configPath, stateDir })
  writeFileSync(plan.path, content, 'utf8')
  try { chmodSync(plan.path, 0o644) } catch { /* filesystem without mode bits */ }
  log(`[install] entry created: ${plan.path} (applications)`)
  return {
    kind: 'applications',
    path: plan.path,
    contentSha256: hashContent(content),
  }
}

export function readEntryRecord(record, { env = process.env, shell } = {}) {
  if (!existsSync(record.path)) return { exists: false, matches: false, current: null }
  let text
  try {
    text = readFileSync(record.path, 'utf8')
  } catch {
    return { exists: true, matches: false, current: null }
  }
  return { exists: true, matches: createHashSha256(text) === record.contentSha256, current: { contentSha256: createHashSha256(text) } }
}

export function removeEntryRecord(record, { env = process.env, shell } = {}) {
  if (!existsSync(record.path)) return { removed: false, reason: 'already absent' }
  rmSync(record.path, { force: true })
  return { removed: true }
}

/**
 * Whether a .desktop file references this install. Quoted Exec lines escape backslashes and
 * quotes (a Windows-style path lands doubled), so the honest check parses the Exec line with
 * the launcher's own parser and judges the argv; the raw text stays the fallback for foreign
 * entries this parser rejects.
 */
function referencesRoot(text, rootLower) {
  if (text.toLowerCase().includes(rootLower)) return true
  const exec = (text.match(/^Exec=(.*)$/m) ?? [])[1]
  if (typeof exec !== 'string') return false
  try {
    return parseDesktopExec(exec).some((arg) => arg.toLowerCase().includes(rootLower))
  } catch {
    return false
  }
}

export function scanEntries({ env = process.env, root, shell } = {}) {
  const rootLower = resolve(root).toLowerCase()
  const results = []
  const locations = [
    { dir: applicationsDir(env), kind: 'applications' },
    { dir: desktopDir(env), kind: 'user-created' },
  ]
  for (const location of locations) {
    if (!existsSync(location.dir)) continue
    let names = []
    try {
      names = readdirSync(location.dir)
    } catch {
      continue
    }
    for (const name of names.filter((entry) => entry.endsWith('.desktop'))) {
      const full = join(location.dir, name)
      let text
      try {
        if (!statSync(full).isFile()) continue
        text = readFileSync(full, 'utf8')
      } catch {
        continue
      }
      if (!referencesRoot(text, rootLower)) continue
      results.push({ path: full, kind: location.kind, target: null, arguments: (text.match(/^Exec=(.*)$/m) ?? [])[1] ?? null })
    }
  }
  return results
}

export default {
  id,
  defaultProductRoot,
  planEntryPath,
  createEntry,
  readEntryRecord,
  removeEntryRecord,
  scanEntries,
}
