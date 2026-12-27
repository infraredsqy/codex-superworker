// P10-B panel asset invariants: the standalone UI bundle, the AG theme bridge and the portable
// ledger reader are synced managed artifacts — traceable to their two upstreams, refused when the
// upstream build is defective or missing, caught when they drift, and independently readable from
// a packed artifact with no development checkout in sight.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { verifyArtifact } from '../../install/install.mjs'
import { CODEX_UI_MARKER, REPO_ROOT, THEME_DEST, THEME_UPSTREAM_REL, STANDALONE_UI_DEST_DIR, STANDALONE_UI_DIR, STANDALONE_UI_FILES } from '../../scripts/lib/sync-core.mjs'
import { findMcpUpstream, findUpstream } from '../helpers/upstream.mjs'

const upstream = findUpstream()
const mcpUpstream = findMcpUpstream()
const PANEL_ASSETS = [
  `${STANDALONE_UI_DEST_DIR}/superworker-ui.js`,
  `${STANDALONE_UI_DEST_DIR}/superworker-ui.css`,
  THEME_DEST,
]
const READER = 'mcp/shared/ledger-reading.mjs'

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function lf(bytes) {
  return Buffer.from(bytes.toString('utf8').replace(/\r\n?/g, '\n'), 'utf8')
}

function runNode(scriptRel, args, timeoutMs = 60000) {
  return spawnSync(process.execPath, [join(REPO_ROOT, scriptRel), ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, SW_UPSTREAM_DIR: upstream, SW_MCP_UPSTREAM_DIR: mcpUpstream },
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  })
}

test('the committed manifest traces every panel asset to its upstream and matches the bytes on disk', () => {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'sync-manifest.json'), 'utf8'))
  assert.equal(manifest.upstream.standaloneUiPath, STANDALONE_UI_DIR)
  assert.equal(manifest.mcpUpstream.themePath, THEME_UPSTREAM_REL)
  const byPath = new Map(manifest.files.map((entry) => [entry.path, entry]))
  for (const path of PANEL_ASSETS) {
    const entry = byPath.get(path)
    assert.ok(entry !== undefined, `manifest lists ${path}`)
    const full = join(REPO_ROOT, ...path.split('/'))
    assert.equal(existsSync(full), true, `${path} exists`)
    assert.equal(entry.bytes, statSync(full).size)
    assert.equal(entry.sha256, sha256(readFileSync(full)))
  }
  const reader = byPath.get(READER)
  assert.equal(reader.kind, 'mcp', 'the portable ledger reader rides the mcp/shared walk')
  assert.equal(reader.origin, READER)
  assert.equal(reader.sha256, sha256(readFileSync(join(REPO_ROOT, ...READER.split('/')))))

  // DSH bundle entries: verbatim bytes of the built (git-ignored) lib/standalone-ui output, and
  // that build must be one carrying the Codex read-only capability.
  for (const name of STANDALONE_UI_FILES) {
    const entry = byPath.get(`${STANDALONE_UI_DEST_DIR}/${name}`)
    assert.equal(entry.kind, 'ui')
    assert.equal(entry.origin, `${STANDALONE_UI_DIR}/${name}`)
    const built = readFileSync(join(upstream, STANDALONE_UI_DIR, name))
    assert.equal(entry.sha256, sha256(built), `${name} is the verbatim upstream build output`)
    if (name === 'superworker-ui.js') {
      assert.match(built.toString('utf8'), new RegExp(CODEX_UI_MARKER), 'the synced UI build carries the Codex read-only notice')
    }
  }
  // AG theme entry: one traceable sidecar file, byte-equal to the upstream git blob (LF), never a
  // copied sidecar tree.
  const theme = byPath.get(THEME_DEST)
  assert.equal(theme.kind, 'theme')
  assert.equal(theme.origin, THEME_UPSTREAM_REL)
  const blob = spawnSync('git', ['-C', mcpUpstream, 'show', `HEAD:${THEME_UPSTREAM_REL}`], {
    encoding: 'buffer', windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024,
  })
  assert.equal(blob.status, 0, String(blob.stderr))
  assert.equal(theme.sha256, sha256(blob.stdout), 'the synced theme equals the upstream git blob')
  assert.match(readFileSync(join(REPO_ROOT, ...THEME_DEST.split('/')), 'utf8'), /export const THEME_STYLESHEET/)
})

test('sync refuses a DSH upstream without a standalone UI build, with a stale build, or an AG upstream without the theme', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-panel-refuse-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  // A minimal plausible DSH core: enough for the core checks and skill walk to pass, so the
  // refusals below come from the panel asset checks alone.
  const makeFakeDsh = (withUi, staleUi) => {
    const root = join(base, `dsh-${withUi ? 'ui' : 'noui'}-${staleUi ? 'stale' : 'fresh'}-${Math.random().toString(36).slice(2, 8)}`)
    const core = join(root, 'packages', 'superworker-core')
    mkdirSync(join(core, 'dist'), { recursive: true })
    mkdirSync(join(core, 'plugins', 'pipeline', 'skills', 'zh', 'sw-route'), { recursive: true })
    writeFileSync(join(core, 'dist', 'index.mjs'), 'export {}\n')
    writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'superworker-core', version: '0.0.0' }))
    writeFileSync(join(core, 'plugins', 'pipeline', 'skills', 'zh', 'sw-route', 'SKILL.md'), '---\nname: sw-route\n---\n')
    if (withUi) {
      mkdirSync(join(root, STANDALONE_UI_DIR), { recursive: true })
      const js = staleUi ? '/* a build from before the Codex host support */\n' : `export const notices = { "${CODEX_UI_MARKER}": { title: 'Read-only browsing' } }\n`
      writeFileSync(join(root, STANDALONE_UI_DIR, 'superworker-ui.js'), js)
      writeFileSync(join(root, STANDALONE_UI_DIR, 'superworker-ui.css'), ':root {}\n')
    }
    return root
  }
  const makeFakeAg = (withTheme) => {
    const root = join(base, `ag-theme-${withTheme ? 'yes' : 'no'}-${Math.random().toString(36).slice(2, 8)}`)
    mkdirSync(join(root, 'mcp', 'shared'), { recursive: true })
    writeFileSync(join(root, 'plugin.json'), JSON.stringify({ name: 'antigravity-superworker', version: '0.0.0' }))
    writeFileSync(join(root, 'mcp', 'shared', 'server.mjs'), 'export {}\n')
    if (withTheme) {
      mkdirSync(join(root, 'sidecars', 'superworker'), { recursive: true })
      writeFileSync(join(root, THEME_UPSTREAM_REL), readFileSync(join(mcpUpstream, THEME_UPSTREAM_REL)))
    }
    return root
  }
  const target = join(base, 'target')
  const sync = (dsh, ag) => runNode('scripts/sync.mjs', ['--upstream', dsh, '--mcp-upstream', ag, '--root', target, '--json'])

  const noUi = sync(makeFakeDsh(false, false), makeFakeAg(true))
  assert.notEqual(noUi.status, 0, 'a DSH checkout without the built standalone UI must be refused')
  assert.match(noUi.stderr, /standalone UI build missing/)
  assert.match(noUi.stderr, /bundle:standalone-ui/, 'the refusal names the build step that produces the missing bundle')

  const stale = sync(makeFakeDsh(true, true), makeFakeAg(true))
  assert.notEqual(stale.status, 0, 'a UI build without the Codex read-only capability must be refused')
  assert.match(stale.stderr, /does not carry the Codex read-only capability/)

  const noTheme = sync(makeFakeDsh(true, false), makeFakeAg(false))
  assert.notEqual(noTheme.status, 0, 'an AG checkout without the theme bridge must be refused')
  assert.match(noTheme.stderr, /antigravity theme source missing/)
})

test('drift and defects in the synced panel assets are caught, and a repair sync restores them', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-panel-drift-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const target = join(base, 'target')
  const first = runNode('scripts/sync.mjs', ['--root', target, '--json'])
  assert.equal(first.status, 0, first.stderr)

  const scopedSnapshot = () => {
    const out = {}
    for (const rel of ['sync-manifest.json', ...PANEL_ASSETS, READER]) {
      out[rel] = sha256(readFileSync(join(target, ...rel.split('/'))))
    }
    return out
  }
  const before = scopedSnapshot()

  appendFileSync(join(target, STANDALONE_UI_DEST_DIR, 'superworker-ui.js'), '\n/* drift */')
  appendFileSync(join(target, THEME_DEST), '\n/* drift */')
  rmSync(join(target, ...READER.split('/')))
  writeFileSync(join(target, STANDALONE_UI_DEST_DIR, 'someone-elses.css'), 'not mine\n')

  const verify = runNode('scripts/verify.mjs', ['--root', target, '--json'])
  assert.notEqual(verify.status, 0)
  const broken = JSON.parse(verify.stdout)
  assert.deepEqual(broken.missing, [READER])
  assert.deepEqual(broken.changed, [`${STANDALONE_UI_DEST_DIR}/superworker-ui.js`, THEME_DEST])
  assert.deepEqual(broken.extra, [`${STANDALONE_UI_DEST_DIR}/someone-elses.css`])

  const check = runNode('scripts/sync.mjs', ['--root', target, '--check', '--json'])
  assert.notEqual(check.status, 0)
  const drift = JSON.parse(check.stdout)
  assert.deepEqual(drift.missing, [READER])
  assert.deepEqual(drift.changed, [`${STANDALONE_UI_DEST_DIR}/superworker-ui.js`, THEME_DEST])
  assert.deepEqual(drift.extra, [`${STANDALONE_UI_DEST_DIR}/someone-elses.css`])

  const refused = runNode('scripts/sync.mjs', ['--root', target, '--json'])
  assert.notEqual(refused.status, 0, 'a repair sync must refuse while a stranger sits in the managed UI tree')
  assert.match(refused.stderr, /does not own/)
  assert.equal(readFileSync(join(target, STANDALONE_UI_DEST_DIR, 'someone-elses.css'), 'utf8'), 'not mine\n')

  rmSync(join(target, STANDALONE_UI_DEST_DIR, 'someone-elses.css'))
  const repaired = runNode('scripts/sync.mjs', ['--root', target, '--json'])
  assert.equal(repaired.status, 0, repaired.stderr)
  assert.deepEqual(scopedSnapshot(), before, 'the repair restores the panel assets and manifest byte for byte')
  assert.equal(runNode('scripts/verify.mjs', ['--root', target]).status, 0)
})

test('a packed standalone artifact is self-sufficient: install-grade checks and a real ledger read', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'sw-panel-pack-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const packed = join(base, 'packed')
  const pack = runNode('scripts/pack.mjs', ['--out', packed, '--json'], 120000)
  assert.equal(pack.status, 0, pack.stderr)
  assert.equal(JSON.parse(pack.stdout).ok, true)

  // The installer's own artifact gate accepts the pack, and the panel assets ride inside it.
  const good = verifyArtifact(packed)
  assert.equal(good.ok, true, good.reason)
  const manifest = JSON.parse(readFileSync(join(packed, 'sync-manifest.json'), 'utf8'))
  const paths = new Set(manifest.files.map((entry) => entry.path))
  for (const rel of [...PANEL_ASSETS, READER]) assert.equal(paths.has(rel), true, `packed manifest lists ${rel}`)

  // A packed copy missing the UI tree is refused by name before anything is trusted.
  const withoutUi = join(base, 'packed-without-ui')
  cpSync(packed, withoutUi, { recursive: true })
  rmSync(join(withoutUi, STANDALONE_UI_DEST_DIR), { recursive: true, force: true })
  const refused = verifyArtifact(withoutUi)
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /missing required runtime entries/)
  assert.match(refused.reason, new RegExp(STANDALONE_UI_DEST_DIR.replace('/', '\\/')))

  // A tampered packed UI byte fails the artifact's own manifest check.
  const tampered = join(base, 'packed-tampered')
  cpSync(packed, tampered, { recursive: true })
  appendFileSync(join(tampered, ...THEME_DEST.split('/')), '\n/* drift */')
  const broken = verifyArtifact(tampered)
  assert.equal(broken.ok, false)
  assert.match(broken.reason, /sync-manifest check/)
  assert.match(broken.reason, new RegExp(THEME_DEST.replace('/', '\\/')))

  // The packed artifact reads a real record with nothing but itself: the reader comes from the
  // packed mcp/shared, the engine and plugin declarations from the packed vendor tree.
  const ws = join(base, 'workspace')
  mkdirSync(join(ws, '.superworker'), { recursive: true })
  writeFileSync(join(ws, '.superworker', 'ideas.json'), JSON.stringify({ nodes: { n1: { title: 'Panel node', status: 'pending' } } }))
  writeFileSync(join(ws, '.superworker', 'state.json'), JSON.stringify({ cycles: [{ id: 'c1', title: 'cycle one', nodes: ['n1'] }] }))
  const readerUrl = pathToFileURL(join(packed, ...READER.split('/')))
  const { createRecordReader } = await import(readerUrl)
  const reader = createRecordReader({ vendorRoot: join(packed, 'vendor', 'superworker-core') })
  const reading = await reader.reading(ws)
  assert.equal(reading.state, 'records')
  assert.equal(reading.nodes.n1.title, 'Panel node')
  assert.equal(reading.cycles[0]?.id, 'c1')
  const declarations = await reader.declarationsOf()
  assert.equal(typeof declarations.poolWeights, 'object', 'the packed plugins expose the severity weights the panel draws with')
  assert.notEqual(declarations.poolWeights, null)
  const empty = await reader.emptyFrame(join(base, 'no-record-here'))
  assert.equal(empty.reading.state, 'uninitialized')
  assert.equal(empty.sessions.state, 'missing')
  const v1 = await reader.version(ws)
  const v2 = await reader.version(ws)
  assert.equal(v1, v2, 'the same record state fingerprints identically')
  appendFileSync(join(ws, '.superworker', 'state.json'), ' ')
  const v3 = await reader.version(ws)
  assert.notEqual(v3, v1, 'a changed record file changes the fingerprint')
})

// Tiny local helper kept at the end: append in one place for the drift test above.
function appendFileSync(path, data) {
  const existing = readFileSync(path)
  writeFileSync(path, Buffer.concat([existing, Buffer.from(data, 'utf8')]))
}
