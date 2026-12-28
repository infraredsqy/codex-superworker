/**
 * Windows install platform adapter: the created desktop entry is one Start-Menu shortcut
 * (.lnk via WScript.Shell COM through pwsh) pointing at a hidden-launcher .vbs wrapper this
 * install owns. The original desktop entry is only read and validated (by the launcher's own
 * locateEntry in the installer core) — never written, never moved.
 *
 * Entry classification for preview/uninstall reporting: start-menu (the per-user Start Menu
 * tree), taskbar (the user-pinned TaskBar folder — pins are the user's own action and are
 * never deleted by uninstall), user-created (anything else, e.g. Desktop shortcuts, that
 * references this install). Only manifest-recorded entries that still match what install
 * created are ever removed.
 *
 * The `shell` option on every entry operation injects a fake pwsh runner for the fast tier;
 * the default runs a real hidden pwsh child (installer-lab covers the real .lnk shape).
 */
import { mkdirSync, realpathSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

export const id = 'win32'

const ENTRY_NAME = 'SuperWorker Desktop.lnk'
const VBS_REL = 'open-desktop.vbs'

export function defaultProductRoot(env = process.env) {
  const base = env.LOCALAPPDATA ?? env.USERPROFILE
  if (typeof base !== 'string' || base.trim() === '') throw new Error('could not resolve the default product root (no LOCALAPPDATA/USERPROFILE); pass --root')
  return join(base, 'SuperWorker')
}

export function startMenuDir(env = process.env) {
  return join(env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs')
}

export function taskbarPinDir(env = process.env) {
  return join(env.APPDATA ?? '', 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar')
}

export function desktopDir(env = process.env) {
  return join(env.USERPROFILE ?? '', 'Desktop')
}

export function planEntryPath(env = process.env, root) {
  return { kind: 'start-menu', path: join(startMenuDir(env), ENTRY_NAME), wrapper: join(root, 'bin', VBS_REL) }
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/** Default pwsh runner (hidden child, bounded); tests inject a fake with the same shape. */
export function defaultShell(command, { timeoutMs = 20000 } = {}) {
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs })
  return { status: result.status, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') }
}

function runShell(shell, command, what) {
  const runner = shell ?? defaultShell
  const result = runner(command)
  if (result.status !== 0) {
    throw new Error(`could not ${what} (pwsh exit ${result.status}): ${String(result.stderr ?? '').trim().slice(0, 300) || String(result.stdout ?? '').trim().slice(0, 300)}`)
  }
  return result
}

function parseShortcutJson(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim()
  if (text === '') return []
  const parsed = JSON.parse(text)
  return Array.isArray(parsed) ? parsed : [parsed]
}

function readShortcuts(paths, { env, shell }) {
  if (paths.length === 0) return []
  const list = paths.map(psQuote).join(',')
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$ws = New-Object -ComObject WScript.Shell',
    `$out = foreach ($p in @(${list})) {`,
    '  if (Test-Path -LiteralPath $p) {',
    '    $s = $ws.CreateShortcut($p)',
    '    [pscustomobject]@{ path = $p; target = $s.TargetPath; arguments = $s.Arguments; workingDirectory = $s.WorkingDirectory; iconLocation = $s.IconLocation }',
    '  }',
    '}',
    '@($out) | ConvertTo-Json -Compress -Depth 3',
  ].join('; ')
  return parseShortcutJson(runShell(shell, command, 'read the shortcuts').stdout)
}

function localIcon(file, index, env) {
  const expanded = file?.replace(/%([^%]+)%/g, (match, name) => {
    const key = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase())
    return env[key] ?? match
  })
  if (!expanded || !/^[a-z]:[\\/]/i.test(expanded) || !/\.(ico|exe|dll|icl|cpl|mun)$/i.test(expanded)) return null
  if (!Number.isInteger(index) || index < -2147483648 || index > 2147483647) return null
  if (/\.ico$/i.test(expanded) && index !== 0) return null
  try {
    // Ignore UNC paths, including when reached by a link from a drive-letter path.
    const actual = realpathSync.native(expanded)
    if (!/^[a-z]:[\\/]/i.test(actual) || !statSync(actual).isFile()) return null
  } catch {
    return null
  }
  return `${expanded},${index}`
}

function originalIcon(shortcutPath, { env, shell }) {
  if (!shortcutPath) return null
  try {
    const [shortcut] = readShortcuts([shortcutPath], { env, shell })
    const match = /^(.*),\s*([+-]?\d+)$/.exec(shortcut?.iconLocation?.trim() ?? '')
    if (match === null) return null
    return localIcon(match[1].trim().replace(/^"(.+)"$/, '$1'), Number(match[2]), env)
  } catch {
    return null
  }
}

export function refreshEntryIcon(record, { entry, env, shell, log }) {
  if (!entry) return
  const candidates = new Set([originalIcon(entry.shortcutPath, { env, shell }), localIcon(entry.executablePath, 0, env)])
  for (const icon of candidates) {
    if (icon === null) continue
    const command = [
      '$ErrorActionPreference = "Stop"',
      `$path = ${psQuote(record.path)}`,
      'if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return }',
      '$ws = New-Object -ComObject WScript.Shell',
      '$sc = $ws.CreateShortcut($path)',
      `if ($sc.TargetPath -ne ${psQuote(record.target)} -or $sc.Arguments -ne ${psQuote(record.arguments)} -or $sc.WorkingDirectory -ne ${psQuote(record.workingDirectory)}) { return }`,
      `$icon = ${psQuote(icon)}`,
      // An older installer never set an icon; preserve any custom icon on those entries too.
      record.iconLocation
        ? `if ($sc.IconLocation -ne $icon -and $sc.IconLocation -ne ${psQuote(record.iconLocation)}) { return }`
        : 'if ($sc.IconLocation -ne $icon -and $sc.IconLocation -notin @("", ",0")) { return }',
      '$before = $after = $null',
      'if ($sc.IconLocation -ne $icon) {',
      '  $file = $icon.Substring(0, $icon.LastIndexOf(","))',
      '  if ($file -like "*.ico") { [Drawing.Icon]::new($file).Dispose() }',
      '  $sc.IconLocation = $icon',
      '  if ($sc.IconLocation -ne $icon) { throw "shortcut icon was rejected" }',
      '  $before = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash',
      '  $sc.Save()',
      '  $after = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash',
      '}',
      '$readBack = $ws.CreateShortcut($path)',
      'if ($readBack.IconLocation -ne $icon) { throw "shortcut icon did not read back" }',
      'if ($readBack.TargetPath -ne $sc.TargetPath -or $readBack.Arguments -ne $sc.Arguments -or $readBack.WorkingDirectory -ne $sc.WorkingDirectory) { throw "shortcut launch settings changed" }',
      '[pscustomobject]@{ iconLocation = $readBack.IconLocation; before = $before; after = $after } | ConvertTo-Json -Compress',
    ].join('\n')
    try {
      const [written] = parseShortcutJson(runShell(shell, command, 'set the Start Menu shortcut icon').stdout)
      if (written) record.iconLocation = written.iconLocation
      if (written?.before && written.after) return { path: record.path, before: written.before, after: written.after }
      return
    } catch {
      log('[install] could not apply a shortcut icon')
    }
  }
}

/** The hidden-launcher wrapper this install owns: node runs the packed launcher with no console. */
export function wrapperContent({ nodeExe, launcherPath, configPath, stateDir }) {
  const inner = `"${nodeExe}" "${launcherPath}" --config "${configPath}" --state-root "${stateDir}"`
  return [
    `' Created by the SuperWorker installer: runs this install's shared desktop launcher`,
    `' (the packed launcher) with no console window. Removed together with the install.`,
    `Option Explicit`,
    `Dim sh`,
    `Set sh = CreateObject("WScript.Shell")`,
    `sh.Run "${inner.replace(/"/g, '""')}", 0, False`,
    '',
  ].join('\r\n')
}

export async function createEntry({ env = process.env, root, appDir, configPath, stateDir, nodeExe, entry, shell, log = () => {} }) {
  const plan = planEntryPath(env, root)
  const wscript = join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'wscript.exe')
  if (!existsSync(wscript)) {
    throw new Error(`wscript.exe was not found at ${wscript}; cannot create the desktop entry`)
  }
  mkdirSync(join(root, 'bin'), { recursive: true })
  mkdirSync(join(root, 'state'), { recursive: true })
  // The Start Menu tree exists for real profiles, but an isolated or pruned APPDATA must not
  // fail with a raw COM error: create the entry's parent before the shortcut.
  mkdirSync(dirname(plan.path), { recursive: true })
  const wrapperPath = join(root, 'bin', VBS_REL)
  writeFileSync(wrapperPath, wrapperContent({ nodeExe, launcherPath: join(appDir, 'launcher', 'desktop-launcher.mjs'), configPath, stateDir }), 'utf8')
  const command = [
    '$ErrorActionPreference = "Stop"',
    '$ws = New-Object -ComObject WScript.Shell',
    `$sc = $ws.CreateShortcut(${psQuote(plan.path)})`,
    `$sc.TargetPath = ${psQuote(wscript)}`,
    `$sc.Arguments = ${psQuote(`"${wrapperPath}"`)}`,
    `$sc.WorkingDirectory = ${psQuote(root)}`,
    '$sc.Save()',
    `$s2 = $ws.CreateShortcut(${psQuote(plan.path)})`,
    `[pscustomobject]@{ path = ${psQuote(plan.path)}; target = $s2.TargetPath; arguments = $s2.Arguments; workingDirectory = $s2.WorkingDirectory } | ConvertTo-Json -Compress`,
  ].join('; ')
  const [written] = parseShortcutJson(runShell(shell, command, 'create the Start Menu shortcut').stdout)
  // No false pass: the shortcut must read back exactly as it was written.
  if (written === undefined) throw new Error(`the shortcut did not read back after creation: ${plan.path}`)
  const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase()
  if (!same(written.target, wscript) || !same(written.arguments, `"${wrapperPath}"`) || !same(written.workingDirectory, root)) {
    throw new Error(`the created shortcut does not read back as written: ${JSON.stringify(written)}`)
  }
  log(`[install] entry created: ${plan.path} (start-menu)`)
  const record = {
    kind: 'start-menu',
    path: plan.path,
    target: wscript,
    arguments: `"${wrapperPath}"`,
    workingDirectory: root,
    wrapper: wrapperPath,
    nodeExe,
  }
  refreshEntryIcon(record, { entry, env, shell, log })
  return record
}

/**
 * Read a recorded entry back: `exists` + `matches` (still exactly what this install created)
 * + the current fields. A modified entry is reported, never repaired behind the user's back.
 */
export function readEntryRecord(record, { env = process.env, shell } = {}) {
  const [current] = readShortcuts([record.path], { env, shell })
  if (current === undefined) return { exists: false, matches: false, current: null }
  const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase()
  const matches = same(current.target, record.target) && same(current.arguments, record.arguments) && same(current.workingDirectory, record.workingDirectory)
  return { exists: true, matches, current: { target: current.target, arguments: current.arguments, workingDirectory: current.workingDirectory } }
}

/** Remove exactly the recorded shortcut file (owned, unchanged entries only — checked by the caller). */
export function removeEntryRecord(record, { env = process.env, shell } = {}) {
  if (!existsSync(record.path)) return { removed: false, reason: 'already absent' }
  rmSync(record.path, { force: true })
  return { removed: true }
}

function classify(fullPath, { startMenuLower, taskbarLower }) {
  const lowered = fullPath.toLowerCase()
  if (startMenuLower !== null && lowered.startsWith(startMenuLower)) return 'start-menu'
  if (taskbarLower !== null && lowered.startsWith(taskbarLower)) return 'taskbar'
  return 'user-created'
}

/**
 * Scan the known per-user entry locations (Start Menu tree, TaskBar pins, Desktop) for
 * shortcuts referencing this install's product root, classified per location. Read-only:
 * uninstall reports what it did not create and never deletes it.
 */
export function scanEntries({ env = process.env, root, shell } = {}) {
  const rootLower = resolve(root).toLowerCase()
  const startMenu = startMenuDir(env)
  const taskbar = taskbarPinDir(env)
  const desktop = desktopDir(env)
  const dirs = [
    { path: startMenu, kind: 'start-menu' },
    { path: taskbar, kind: 'taskbar' },
    { path: desktop, kind: 'user-created' },
  ].filter((dir) => typeof dir.path === 'string' && dir.path.trim() !== '')
  if (!dirs.some((dir) => existsSync(dir.path))) return []
  const list = dirs.map((dir) => psQuote(dir.path)).join(',')
  const command = [
    '$ErrorActionPreference = "Continue"',
    '$ws = New-Object -ComObject WScript.Shell',
    `$out = foreach ($d in @(${list})) {`,
    '  if (Test-Path -LiteralPath $d) {',
    '    Get-ChildItem -LiteralPath $d -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {',
    '      $s = $ws.CreateShortcut($_.FullName)',
    '      [pscustomobject]@{ path = $_.FullName; target = $s.TargetPath; arguments = $s.Arguments; workingDirectory = $s.WorkingDirectory }',
    '    }',
    '  }',
    '}',
    '@($out) | ConvertTo-Json -Compress -Depth 3',
  ].join('; ')
  const found = parseShortcutJson(runShell(shell, command, 'scan the entry locations').stdout)
  const results = []
  for (const entry of found) {
    const haystack = `${entry.target ?? ''}\n${entry.arguments ?? ''}\n${entry.workingDirectory ?? ''}`.toLowerCase()
    if (!haystack.includes(rootLower)) continue
    const kind = classify(entry.path, {
      startMenuLower: startMenu ? `${startMenu.toLowerCase()}\\` : null,
      taskbarLower: taskbar ? `${taskbar.toLowerCase()}\\` : null,
    })
    results.push({ path: entry.path, kind, target: entry.target ?? null, arguments: entry.arguments ?? null })
  }
  return results
}

export default {
  id,
  defaultProductRoot,
  planEntryPath,
  createEntry,
  refreshEntryIcon,
  readEntryRecord,
  removeEntryRecord,
  scanEntries,
}
