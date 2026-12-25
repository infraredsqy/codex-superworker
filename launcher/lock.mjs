/**
 * The launcher's single-instance lock, cross-platform and dependency-free.
 *
 * Creation is O_EXCL-atomic on every platform, so exactly one concurrent starter can win.
 * A holder that died without cleanup leaves a stale lock whose recorded PID is dead: taking
 * it over unlinks only a file that provably belongs to a *dead launcher of this program*
 * (the record carries kind + executablePath + pid) and then re-runs the same atomic create —
 * if a competitor recreated the lock first, the loser re-reads it and refuses. Foreign files
 * under the same name are never deleted or rewritten: they refuse the launch instead.
 * An empty file is the winner's open('wx')->writeSync window: it is retried briefly and, if
 * it stays empty, refused as 'contended' — never misreported as foreign, never touched.
 */
import { openSync, readFileSync, closeSync, unlinkSync, writeSync, fsyncSync } from 'node:fs'
import { resolve } from 'node:path'

export const LOCK_KIND = 'superworker-desktop-launcher'

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but refuses the signal — still alive.
    return error?.code === 'EPERM'
  }
}

function serializeLock({ pid, executablePath, launchId }) {
  return JSON.stringify({ kind: LOCK_KIND, pid, executablePath: resolve(executablePath), launchId, createdAt: new Date().toISOString() })
}

function parseLock(text) {
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.kind !== LOCK_KIND) return null
    return parsed
  } catch { return null }
}

/** Blocking pause between attempts: the record is written within milliseconds of the create,
 * so a short sleep lets a concurrent acquirer re-read the finished record. */
function pauseSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Acquire the lock or explain exactly why it cannot be taken. Returns
 * `{ ok: true, release, state: 'created' | 'taken-over' }` or
 * `{ ok: false, code: 'duplicate' | 'foreign' | 'contended', holderPid?, reason }`. 'contended'
 * covers both a takeover race and a lock file still being established (still empty).
 */
export function acquireLock(lockPath, { executablePath, launchId, maxAttempts = 5 }) {
  const exe = resolve(executablePath)
  let takeoverDone = false
  let sawEmpty = false
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let fd
    try {
      // 'wx' = O_CREAT|O_EXCL|O_WRONLY: the whole protection window is this one atomic call.
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let raw = ''
      try { raw = readFileSync(lockPath, 'utf8') } catch { raw = '' }
      const existing = parseLock(raw)
      if (existing === null) {
        if (raw.length === 0) {
          // Zero bytes is exactly what a concurrent acquirer sees inside the winner's
          // open('wx')->writeSync window: the record is still being established. Retry
          // briefly instead of misreporting it; a file that stays empty refuses as
          // 'contended' below. Either way it is never deleted or rewritten — an empty file
          // cannot prove whose it is.
          pauseSync(20)
          sawEmpty = true
          continue
        }
        // Unreadable or foreign content: never delete, never rewrite — refuse and let the
        // operator decide. A live-looking unknown file stays untouched.
        return { ok: false, code: 'foreign', reason: `the lock path exists but is not a ${LOCK_KIND} record; refusing to touch it: ${lockPath}` }
      }
      if (processAlive(existing.pid)) {
        return { ok: false, code: 'duplicate', holderPid: existing.pid, reason: `another launcher instance is running (pid ${existing.pid}); duplicate starts must not create a second service` }
      }
      // Stale holder: unlink only this provably-stale launcher record, then race the atomic
      // create again. Losing the race re-reads the winner as a live duplicate.
      try { unlinkSync(lockPath) } catch (unlinkError) {
        if (unlinkError?.code !== 'ENOENT') throw unlinkError
      }
      takeoverDone = true
      sawEmpty = false
      continue
    }
    try {
      writeSync(fd, serializeLock({ pid: process.pid, executablePath: exe, launchId }))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    return {
      ok: true,
      state: takeoverDone ? 'taken-over' : 'created',
      release() {
        try { unlinkSync(lockPath) } catch { /* a taken-over release races nothing: only the holder unlinks */ }
      },
    }
  }
  return sawEmpty
    ? { ok: false, code: 'contended', reason: `the lock file was still empty (a launcher is establishing it, or one died mid-write) after ${maxAttempts} attempts; refusing to touch it: ${lockPath}` }
    : { ok: false, code: 'contended', reason: `the lock stayed contested after ${maxAttempts} takeover attempts: ${lockPath}` }
}
