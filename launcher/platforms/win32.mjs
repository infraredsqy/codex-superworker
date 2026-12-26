/**
 * Windows platform adapter (reference implementation, real-desktop coverage marked per piece):
 *
 * Delivered and probe/experiment-verified on Windows:
 * - private launch dir ACL: non-inherited, current-user-only (icacls; the real CLI refuses a
 *   socket/CODEX_HOME whose directory ACL is not locked to the current user)
 * - desktop endpoint: current-user named pipe (client PID + executable validated by the
 *   compiled helper) relayed to the launch's private AF_UNIX endpoint — Node cannot create or
 *   dial AF_UNIX path sockets on Windows (probed), so the relay is the compiled C# helper,
 *   adapted from the experiments' proven LocalDesktopLink.cs
 * - service custody: kill-on-close job object held by the helper; launcher or helper death
 *   (including a hard kill) retires the service; tree kill via taskkill for the clean path
 * - desktop exit: process-handle wait in the helper — window close, tray and dropped
 *   connections are not exits
 *
 * Pending real-desktop field validation (never claimed by tests): the actual shortcut chain,
 * Electron single-instance behaviour, tray visibility, Start-menu/taskbar entries.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const HELPER_SOURCE = join(dirname(fileURLToPath(import.meta.url)), 'win32', 'DesktopLink.cs')
const HELPER_READY_MS = 30000

let cachedSid = null

/** Current-user SID for the private-dir ACL; `whoami /user` first, pwsh fallback. */
export function currentUserSid() {
  if (cachedSid !== null) return cachedSid
  const whoami = spawnSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
  if (whoami.status === 0) {
    const match = /S-1-\d+(?:-\d+)+/.exec(String(whoami.stdout ?? ''))
    if (match) { cachedSid = match[0]; return cachedSid }
  }
  const pwsh = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
    '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  const match = /S-1-\d+(?:-\d+)+/.exec(String(pwsh.stdout ?? ''))
  if (!match) throw new Error('could not resolve the current user SID for the private directory ACL')
  cachedSid = match[0]
  return cachedSid
}

/**
 * Lock an existing directory to the current user: non-inherited ACL, one FullControl ACE.
 * The exact shape the prototype validated and the real service demands ("path is not private
 * to the current user" otherwise) — it covers the socket path and the CODEX_HOME the service
 * is given. Subdirectories created afterwards inherit the single ACE.
 */
export function applyPrivateAcl(dir) {
  // A newly created directory can belong to the Administrators group even
  // with a user-only DACL. Only call this on a directory we just created.
  const owner = spawnSync('icacls', [dir, '/setowner', '*' + currentUserSid()],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  if (owner.status !== 0) throw new Error('could not set the private launch directory owner to the current user')
  const acl = spawnSync('icacls', [dir, '/inheritance:r', '/grant:r', `*${currentUserSid()}:(OI)(CI)F`],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  if (acl.status !== 0) {
    throw new Error(`could not lock the private dir to the current user (icacls exit ${acl.status}): ${String(acl.stderr ?? '').trim().slice(0, 200)}`)
  }
}

/**
 * The private launch dir: created non-inherited and current-user-only — the exact ACL shape
 * the prototype validated and the real service demands. Subdirectories inherit the single ACE.
 */
export function createLaunchDir(base, launchId) {
  // Short dir name: the socket path under it must fit the 104-char endpoint URL limit even
  // under the default state root; the full launchId lives in the record, not the path.
  const dir = join(base, `l-${launchId.slice(0, 8)}`)
  mkdirSync(dir)
  applyPrivateAcl(dir)
  return dir
}

const HELPER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -Path $env:SW_LINK_SOURCE',
  '$link = [SwDesktopLink]::new($env:SW_LINK_SOCKET, $env:SW_LINK_PEER_EXE)',
  '$link.Start()',
  '$job = [SwServiceJob]::new()',
  "[Console]::WriteLine('pipe ' + $link.Name)",
  "[Console]::WriteLine('url ' + $link.DesktopUrl)",
  'try {',
  '  while ($true) {',
  '    $line = [Console]::In.ReadLine()',
  '    if ($null -eq $line) { break }',
  "    $parts = $line.Split(' ', 2)",
  '    switch ($parts[0]) {',
  "      'enable-backend' { $link.EnableBackend() }",
  "      'watch-service' { $job.Watch([int]$parts[1]); [Console]::WriteLine('service-watched ' + $parts[1]) }",
  "      'watch-desktop' { $identity = $parts[1].Split(' '); [SwProcessWatch]::Watch([int]$identity[0], [long]$identity[1], 'desktop') }",
  "      'quit' { break }",
  '    }',
  '  }',
  '} finally {',
  '  $link.Dispose()',
  '  $job.Dispose()',
  '}',
].join('\n')

function spawnHelperProcess({ sockPath, peerExe }) {
  return spawn('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', HELPER_SCRIPT], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SW_LINK_SOURCE: HELPER_SOURCE,
      SW_LINK_SOCKET: sockPath,
      SW_LINK_PEER_EXE: peerExe,
    },
  })
}

/**
 * Watch the helper's stdout for the ready handshake (`pipe <name>` then `url <endpoint>`).
 * Both watchers attach before any await: a named pipe preserves no write boundaries and the
 * helper writes the two lines back to back, so when they land in one read block readline
 * fires both `line` events inside the same synchronous callback — before an `await` between
 * the two watchers could resume and register the second one. One shared ready timeout, one
 * helper-exit rejection; the wiring returns `{ pipeName, desktopUrl }` once both are seen.
 */
export function watchHelperReady({ subscribeLine, exited, timeoutMs = HELPER_READY_MS, stderrTail = () => '' }) {
  return new Promise((resolveReady, rejectReady) => {
    const seen = {}
    let settled = false
    let unsubscribe = () => {}
    let offExit = () => {}
    const settle = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      offExit()
      if (error !== null) rejectReady(error)
      else resolveReady(value)
    }
    const timer = setTimeout(() => {
      settle(new Error(`the bridge helper did not report ${seen.pipe === undefined ? 'a pipe' : 'a desktop url'} within ${timeoutMs}ms; stderr: ${stderrTail().slice(-300)}`), null)
    }, timeoutMs)
    offExit = exited(() => settle(new Error(`the bridge helper exited before reporting pipe and url; stderr: ${stderrTail().slice(-300)}`), null))
    unsubscribe = subscribeLine((line) => {
      if (seen.pipe === undefined && line.startsWith('pipe ')) seen.pipe = line.slice('pipe '.length)
      if (seen.url === undefined && line.startsWith('url ')) seen.url = line.slice('url '.length)
      if (seen.pipe !== undefined && seen.url !== undefined) settle(null, { pipeName: seen.pipe, desktopUrl: seen.url })
    })
  })
}

/**
 * Open the desktop bridge: a hidden pwsh child hosting the compiled helper. stdin carries
 * commands, stdout carries events; EOF on our side (launcher death) retires the helper, and
 * the helper's kill-on-close job then retires the service. Tests inject `spawnHelper` to
 * feed a fake helper stream (the real pwsh path is the launcher lab's).
 */
export async function openBridge({ sockPath, peerExe, onEvent, spawnHelper = spawnHelperProcess, readyTimeoutMs = HELPER_READY_MS }) {
  if (typeof onEvent !== 'function') throw new Error('openBridge: onEvent is required')
  const child = spawnHelper({ sockPath, peerExe })
  let stderrTail = ''
  child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-4000) })
  const eventHandlers = new Set()
  const emit = (line) => {
    onEvent(line)
    for (const handler of [...eventHandlers]) handler(line)
  }
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => { const trimmed = line.trim(); if (trimmed !== '') emit(trimmed) })
  const closedWait = once(child, 'exit')
  child.once('exit', () => emit('helper-exit'))
  const { pipeName, desktopUrl } = await watchHelperReady({
    subscribeLine: (handler) => { eventHandlers.add(handler); return () => eventHandlers.delete(handler) },
    exited: (onExit) => { void closedWait.then(onExit); return () => {} },
    timeoutMs: readyTimeoutMs,
    stderrTail: () => stderrTail,
  })
  return {
    kind: 'named-pipe',
    pipeName,
    desktopUrl,
    child,
    stderrTail: () => stderrTail,
    onLine(handler) {
      eventHandlers.add(handler)
      return () => eventHandlers.delete(handler)
    },
    command(text) {
      try { child.stdin.write(`${text}\n`) } catch { /* helper gone; its exit event follows */ }
    },
    dispose() {
      try { child.stdin.end() } catch { /* already gone */ }
      const deadline = setTimeout(() => { try { child.kill() } catch { /* already gone */ } }, 4000)
      deadline.unref()
    },
  }
}

/** Spawn this launch's original chain (the desktop bootstrap): hidden, stderr captured. */
export function spawnChain({ command, workingDirectory, env }) {
  if (!Array.isArray(command) || command.length === 0) throw new Error('spawnChain: command is required')
  const child = spawn(command[0], command.slice(1), {
    cwd: workingDirectory ?? undefined,
    env,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderrTail = ''
  child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-4000) })
  return { child, stderrTail: () => stderrTail }
}

/** Spawn this launch's service child: hidden window, private listener args, stderr captured. */
export function spawnService({ exe, args, cwd, env }) {
  const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderrTail = ''
  child.stderr.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-4000) })
  return { child, stderrTail: () => stderrTail }
}

/** Clean-path tree kill (the lab-proven shape: the service owns MCP children of its own). */
export function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (typeof child.pid !== 'number') return
  const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 })
  if (result.status !== 0) { try { child.kill() } catch { /* already gone */ } }
}

export function defaultStateRoot() {
  return join(process.env.LOCALAPPDATA ?? homedir(), 'superworker-desktop')
}

/**
 * Split a Windows command tail the way Explorer does: double quotes group, backslashes are
 * literal (the shortcut arguments this launcher targets are plain quoted paths).
 */
export function splitQuotedArgs(tail) {
  const argv = []
  let token = ''
  let inQuotes = false
  for (let i = 0; i < tail.length; i += 1) {
    const ch = tail[i]
    if (ch === '"') { inQuotes = !inQuotes; continue }
    if (!inQuotes && /\s/.test(ch)) {
      if (token !== '') argv.push(token)
      token = ''
      continue
    }
    token += ch
  }
  if (token !== '') argv.push(token)
  return argv
}

export function readShortcut(shortcutPath) {
  const query = `(New-Object -ComObject WScript.Shell).CreateShortcut('${shortcutPath.replace(/'/g, "''")}') | Select-Object TargetPath,Arguments,WorkingDirectory | ConvertTo-Json -Compress`
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
  if (result.status !== 0) {
    throw new Error(`could not read the configured shortcut (pwsh exit ${result.status}): ${String(result.stderr ?? '').trim().slice(0, 200)}`)
  }
  const parsed = JSON.parse(String(result.stdout ?? '{}'))
  return {
    targetPath: String(parsed.TargetPath ?? ''),
    arguments: String(parsed.Arguments ?? ''),
    workingDirectory: String(parsed.WorkingDirectory ?? ''),
  }
}

/**
 * Locate and validate the original Windows entry from configuration only — the launcher
 * bakes in no path, hash or version. Two accepted shapes:
 * - `entry.chainCommand`: a fully resolved bootstrap command (tests, or callers that already
 *   validated the chain themselves); `entry.executablePath` (the desktop executable used for
 *   peer validation) is always required.
 * - `entry.shortcutPath`: the .lnk is read via the shell, compared against the caller's
 *   `entry.expected` (targetPath / arguments / workingDirectory / fileHashes), and turned
 *   into the chain command; any drift refuses instead of launching.
 */
export function locateEntry(config) {
  const entry = config?.entry ?? {}
  const executablePath = typeof entry.executablePath === 'string' && entry.executablePath.trim() !== ''
    ? resolve(entry.executablePath)
    : null
  if (executablePath === null || !isAbsolute(executablePath) || !existsSync(executablePath) || !statSync(executablePath).isFile()) {
    return { ok: false, reason: 'Windows entry configuration must supply an existing executablePath for the desktop executable (used to validate the pipe peer); refusing to guess' }
  }
  if (Array.isArray(entry.chainCommand) && entry.chainCommand.length > 0) {
    if (entry.chainCommand.some((part) => typeof part !== 'string' || part === '')) {
      return { ok: false, reason: 'entry.chainCommand must be an array of non-empty argument strings' }
    }
    return { ok: true, executablePath, chainCommand: [...entry.chainCommand], workingDirectory: entry.workingDirectory ?? null }
  }
  const shortcutPath = typeof entry.shortcutPath === 'string' && entry.shortcutPath.trim() !== '' ? resolve(entry.shortcutPath) : null
  if (shortcutPath === null) {
    return { ok: false, reason: 'Windows entry configuration needs either chainCommand or shortcutPath; refusing to invent a launch chain' }
  }
  if (!existsSync(shortcutPath) || !statSync(shortcutPath).isFile()) {
    return { ok: false, reason: `the configured shortcut does not exist: ${shortcutPath}` }
  }
  let link
  try { link = readShortcut(shortcutPath) } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  const expected = entry.expected ?? null
  if (expected !== null && typeof expected === 'object') {
    for (const field of ['targetPath', 'arguments', 'workingDirectory']) {
      if (typeof expected[field] === 'string' && expected[field] !== link[field]) {
        return { ok: false, reason: `the shortcut ${field} changed; review the original entry before launching` }
      }
    }
    if (expected.argumentsSha256 !== undefined &&
        createHash('sha256').update(link.arguments, 'utf8').digest('hex') !== String(expected.argumentsSha256).toLowerCase()) {
      return { ok: false, reason: 'the shortcut arguments changed; review the original entry before launching' }
    }
    if (expected.fileHashes !== null && typeof expected.fileHashes === 'object') {
      for (const [path, wanted] of Object.entries(expected.fileHashes)) {
        let actual = null
        try { actual = createHash('sha256').update(readFileSync(path)).digest('hex').toUpperCase() } catch { /* missing file below */ }
        if (actual !== String(wanted).toUpperCase()) {
          return { ok: false, reason: `a launch-chain script changed its SHA-256 (${path}): ${actual === null ? 'missing' : actual}; review before launching` }
        }
      }
    }
  }
  const chainCommand = [link.targetPath, ...splitQuotedArgs(link.arguments)]
  if (chainCommand.some((part) => part === '')) {
    return { ok: false, reason: 'the shortcut resolves to an empty command part; refusing to launch' }
  }
  return { ok: true, executablePath, chainCommand, workingDirectory: entry.workingDirectory ?? link.workingDirectory ?? null }
}

export function buildLaunchChain({ entry, env }) {
  return { command: entry.chainCommand, workingDirectory: entry.workingDirectory ?? null, env }
}

// Keep process arguments inside this lookup. The pipe authenticates the peer, but
// Electron's Node utility is a child of the process that owns startup and exit.
const DESKTOP_LOOKUP = String.raw`
$ErrorActionPreference = 'Stop'
function Read-DesktopProcess([int]$processId) {
  $live = [Diagnostics.Process]::GetProcessById($processId)
  $null = $live.Handle
  $row = Get-CimInstance Win32_Process -Filter "ProcessId=$processId"
  if (!$row.CommandLine -or $row.ExecutablePath -ine $env:SW_EXPECTED_DESKTOP -or
      $live.HasExited -or $live.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
      $live.MainModule.FileName -ine $env:SW_EXPECTED_DESKTOP -or
      [Math]::Abs($live.StartTime.ToFileTimeUtc() - $row.CreationDate.ToFileTimeUtc()) -ge 10 -or
      ([DateTimeOffset]$live.StartTime).ToUnixTimeMilliseconds() -lt [long]$env:SW_LAUNCH_AFTER) { exit 1 }
  $owner = Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid
  if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 1 }
  return @{ live = $live; args = $row.CommandLine; parent = $row.ParentProcessId }
}
$peer = Read-DesktopProcess ([int]$env:SW_PIPE_PEER)
if ($peer.live.StartTime.ToFileTimeUtc() -ne [long]$env:SW_PEER_START) { exit 1 }
$main = $peer
$type = '(?i)(?:^|\s)"?--type\b'
$subtype = '(?i)(?:^|\s)"?--utility-sub-type\b'
if ($peer.args -match $type -or $peer.args -match $subtype) {
  if ([regex]::Matches($peer.args, $type).Count -ne 1 -or
      [regex]::Matches($peer.args, $subtype).Count -ne 1 -or
      $peer.args -notmatch '(?:^|\s)"?--type=utility"?(?=\s|$)' -or
      $peer.args -notmatch '(?:^|\s)"?--utility-sub-type=node\.mojom\.NodeService"?(?=\s|$)') { exit 1 }
  $main = Read-DesktopProcess $peer.parent
  if ($main.args -match $type -or $main.args -match $subtype -or
      $main.live.Id -eq $peer.live.Id -or $main.live.StartTime -gt $peer.live.StartTime) { exit 1 }
}
$endpoint = $null
if ($env:SW_REQUIRE_LOOPBACK -eq '1') {
  $cmd = $main.args
  $options = [regex]::Matches($cmd, '(?i)(?:^|\s)"?--proxy-server(?:=|\s+)"?([^"\s]+)"?(?=\s|$)')
  if ($options.Count -ne 1 -or [regex]::Matches($cmd, '(?i)--proxy-server').Count -ne 1) { exit 2 }
  $endpoint = $options[0].Groups[1].Value
  if ($endpoint -notmatch '^(?:http://)?(?:127[.]0[.]0[.]1|localhost):[0-9]{1,5}$') { exit 2 }
}
if ($main.live.HasExited -or $peer.live.HasExited) { exit 1 }
[Console]::Write((@{ pid = $main.live.Id; started = [string]$main.live.StartTime.ToFileTimeUtc(); endpoint = $endpoint } | ConvertTo-Json -Compress))
`

export function resolveDesktopProcess({ peerPid, peerStart, executablePath, launchAfter, requireLoopback }) {
  const fail = () => { throw new Error('cannot verify the Windows desktop process for this pipe peer; no shared service was started') }
  if (!Number.isSafeInteger(peerPid) || peerPid <= 0 || !isAbsolute(executablePath) ||
      !Number.isSafeInteger(launchAfter) || launchAfter < 0 || !/^\d{17,19}$/.test(peerStart)) fail()
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', DESKTOP_LOOKUP], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
    env: {
      ...process.env, SW_PIPE_PEER: String(peerPid), SW_PEER_START: peerStart,
      SW_EXPECTED_DESKTOP: executablePath, SW_LAUNCH_AFTER: String(launchAfter),
      SW_REQUIRE_LOOPBACK: requireLoopback ? '1' : '0',
    },
  })
  if (result.status === 2) throw new Error('cannot verify the desktop loopback proxy; no shared service was started')
  if (result.status !== 0) fail()
  let identity
  try { identity = JSON.parse(result.stdout) } catch { fail() }
  if (!Number.isSafeInteger(identity?.pid) || identity.pid <= 0 || !/^\d{17,19}$/.test(identity.started)) fail()
  return { pid: identity.pid, started: identity.started, proxy: requireLoopback ? loopbackProxyEnv(identity.endpoint) : null }
}

export function loopbackProxyEnv(endpoint) {
  const match = /^(?:http:\/\/)?(127\.0\.0\.1|localhost):([1-9]\d{0,4})$/i.exec(endpoint)
  if (!match || Number(match[2]) > 65535) throw new Error('expected one HTTP loopback proxy without credentials')
  const proxy = 'http://' + match[1] + ':' + match[2]
  return { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost,::1' }
}

export const id = 'win32'
