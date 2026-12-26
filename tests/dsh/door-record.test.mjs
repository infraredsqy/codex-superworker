// The door-record half of the DSH dispatch adapter: record shapes, discovery roads, liveness
// filtering, identity dedupe and the one-door choice — all judged against isolated temp
// directories, never this machine's real door directories. Self-contained: Node builtins plus the
// module under test and the door-double helper only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { chooseDoor, discoverDshDoors, pidIsAlive, resolveDoorScan, validateDoorRecord } from '../../mcp/dsh/door-record.mjs'
import { doorRequest } from '../../mcp/dsh/loopback-door.mjs'
import { deadPid, doorRecord, mintToken, writeDoorFile } from './helpers/door-double.mjs'

const deps = { readText: readFile, readdir, pidIsAlive }

test('door records: both spellings accepted, every broken shape refused with the reason', () => {
  const token = mintToken()
  const base = { pid: 12, port: 4321, token, startedAt: '2026-02-08T00:00:00.000Z' }
  assert.equal(validateDoorRecord(doorRecord({ ...base, spelling: 'legacy' }), 'a.json').ok, true)
  assert.equal(validateDoorRecord(doorRecord({ ...base, spelling: 'unified' }), 'b.json').ok, true)
  const refusals = [
    [doorRecord({ ...base, spelling: 'legacy', port: 0 }), 'port'],
    [doorRecord({ ...base, spelling: 'legacy', pid: 0 }), 'pid'],
    [{ ...doorRecord({ ...base, spelling: 'legacy' }), kind: 'someone-else' }, 'kind'],
    [{ ...doorRecord({ ...base, spelling: 'legacy' }), protocolVersion: '9' }, 'version'],
    [{ ...doorRecord({ ...base, spelling: 'legacy' }), host: '10.0.0.5' }, 'loopback'],
    [{ ...doorRecord({ ...base, spelling: 'unified' }), host: 'antigravity' }, 'host word'],
    [{ ...doorRecord({ ...base, spelling: 'unified' }), address: '10.0.0.5' }, 'loopback'],
    [{ ...doorRecord({ ...base, spelling: 'legacy' }), token: 'short' }, 'token'],
    [{ ...doorRecord({ ...base, spelling: 'legacy' }), startedAt: 'yesterday' }, 'startedAt'],
    [{ ...doorRecord({ ...base, spelling: 'legacy' }), profile: '' }, 'profile'],
    ['a string', 'not an object'],
    [null, 'not an object'],
  ]
  for (const [value, what] of refusals) {
    const checked = validateDoorRecord(value, 'door.json')
    assert.equal(checked.ok, false, `${what} must be refused`)
    assert.ok(checked.detail.includes('door.json'), 'the refusal names the file')
    assert.ok(checked.detail.length > 10, 'the refusal carries a reason')
  }
  // A unified record without a profile still counts: the writer may omit it.
  const bare = doorRecord({ ...base, spelling: 'unified' })
  delete bare.profile
  const checked = validateDoorRecord(bare, 'b.json')
  assert.equal(checked.ok, true)
  assert.equal(checked.door.profile, 'web')
})

test('discovery: scans both directories, folds one identity back into one candidate, orders latest first, skips stale records', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sw-dsh-door-record-'))
  try {
    const legacy = join(root, 'legacy')
    const unified = join(root, 'unified')
    const token = mintToken()
    const door = doorRecord({ spelling: 'legacy', pid: process.pid, port: 41000, token, startedAt: '2026-02-08T10:00:00.000Z' })
    await writeDoorFile(legacy, door)
    await writeDoorFile(unified, { ...doorRecord({ spelling: 'unified', pid: process.pid, port: 41000, token, startedAt: '2026-02-08T11:00:00.000Z' }) })
    // The same door met in both directories: one candidate, not an ambiguity.
    const first = await discoverDshDoors(deps, { SW_DSH_DOORS_DIR: legacy, SW_DOORS_DIR: unified })
    assert.equal(first.doors.length, 1, `identity dedupe folds the twin records, got ${first.doors.length}`)
    // A newer instance wins the order; a malformed file and a dead pid leave no trace.
    const newer = doorRecord({ spelling: 'legacy', pid: process.pid, port: 41001, token: mintToken(), startedAt: '2026-02-08T12:00:00.000Z' })
    await writeDoorFile(legacy, newer)
    await writeDoorFile(legacy, { kind: 'junk', pid: 1 }, 'broken.json')
    await writeDoorFile(legacy, doorRecord({ spelling: 'legacy', pid: deadPid(), port: 41002, token: mintToken() }), 'stale.json')
    const second = await discoverDshDoors(deps, { SW_DSH_DOORS_DIR: legacy, SW_DOORS_DIR: unified })
    assert.equal(second.doors.length, 2, 'two distinct live doors')
    assert.equal(second.doors[0].port, 41001, 'latest start first')
    assert.equal(second.doors[1].port, 41000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('discovery roads: the pinned file wins whole, the switches move both directories, the home option fills the defaults', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sw-dsh-door-roads-'))
  try {
    const legacy = join(root, 'legacy')
    const unified = join(root, 'unified')
    const pinned = doorRecord({ spelling: 'legacy', pid: process.pid, port: 42000, token: mintToken() })
    const pinnedFile = await writeDoorFile(legacy, pinned, 'pinned.json')
    await writeDoorFile(legacy, doorRecord({ spelling: 'legacy', pid: process.pid, port: 42001, token: mintToken() }), 'other.json')
    // The pinned file is scanned alone, whatever else the directories hold.
    const pinnedScan = await discoverDshDoors(deps, { SW_DSH_DOOR_FILE: pinnedFile, SW_DSH_DOORS_DIR: legacy, SW_DOORS_DIR: unified })
    assert.equal(pinnedScan.doors.length, 1)
    assert.equal(pinnedScan.doors[0].port, 42000)
    assert.deepEqual(resolveDoorScan({ SW_DSH_DOOR_FILE: pinnedFile }), { pinnedFile })
    // DSH_HOME moves the legacy road: <DSH_HOME>/superworker/doors.
    const dshHome = join(root, 'dsh-home')
    const dshDoor = doorRecord({ spelling: 'legacy', pid: process.pid, port: 42002, token: mintToken() })
    await writeDoorFile(join(dshHome, 'superworker', 'doors'), dshDoor)
    const dshHomeScan = await discoverDshDoors(deps, { DSH_HOME: dshHome, SW_DOORS_DIR: unified })
    assert.equal(dshHomeScan.doors.length, 1)
    assert.equal(dshHomeScan.doors[0].port, 42002)
    // No switch at all: the home option fills both defaults.
    const home = join(root, 'home')
    await writeDoorFile(join(home, '.dsh', 'superworker', 'doors'), dshDoor)
    await writeDoorFile(join(home, '.superworker', 'doors'), { ...dshDoor })
    const homeScan = await discoverDshDoors(deps, {}, home)
    assert.equal(homeScan.doors.length, 1, 'the same door under both defaults folds into one')
    // A blank override counts as unset: the switch falls back to the road behind it.
    const blank = await discoverDshDoors(deps, { SW_DSH_DOORS_DIR: '   ', SW_DOORS_DIR: unified }, home)
    assert.equal(blank.doors.length, 1)
    assert.equal(blank.config.legacyDir, join(home, '.dsh', 'superworker', 'doors'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the one-door choice: none is offline, several is ambiguous, and the refusal names the road and the pids', () => {
  const token = mintToken()
  const a = { path: 'a.json', pid: 11, port: 1, token, profile: 'p', startedAt: '2026-02-08T00:00:00.000Z' }
  const b = { path: 'b.json', pid: 12, port: 2, token, profile: 'p', startedAt: '2026-02-08T01:00:00.000Z' }
  const none = chooseDoor([], { legacyDir: 'C:/doors', unifiedDir: null })
  assert.equal(none.ok, false)
  assert.equal(none.code, 'door-offline')
  assert.ok(none.detail.includes('C:/doors'), 'the offline refusal names the scanned road')
  assert.equal(chooseDoor([a], { legacyDir: 'C:/doors' }).ok, true)
  const ambiguous = chooseDoor([a, b], { legacyDir: 'C:/doors' })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.code, 'door-ambiguous')
  assert.ok(ambiguous.detail.includes('11') && ambiguous.detail.includes('12'), 'the ambiguity names every candidate pid')
  assert.ok(ambiguous.detail.includes('SW_DSH_DOOR_FILE'), 'the ambiguity names the pin that breaks it')
})

test('malformed names and non-json files are skipped, not fatal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sw-dsh-door-skip-'))
  try {
    const legacy = join(root, 'legacy')
    mkdirSync(legacy, { recursive: true })
    writeFileSync(join(legacy, 'not-json.json'), '}{')
    writeFileSync(join(legacy, 'ignored.txt'), 'not scanned')
    const scan = await discoverDshDoors(deps, { SW_DSH_DOORS_DIR: legacy, SW_DOORS_DIR: join(root, 'missing-unified') })
    assert.deepEqual(scan.doors, [])
    assert.equal(scan.ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('doorRequest brackets IPv6 ::1 literals instead of throwing ERR_INVALID_URL', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '::1', resolve)
    })
  } catch (err) {
    if (err?.code === 'EADDRNOTAVAIL' || err?.code === 'EAFNOSUPPORT') return t.skip('IPv6 loopback unavailable')
    throw err
  }
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const res = await doorRequest({ address: '::1', port: server.address().port, path: '/health', method: 'GET', token: 't', timeoutMs: 2000, maxBytes: 1024 * 1024 })
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.text), { ok: true })
})
