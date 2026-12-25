// Fixture "Codex" for tests: the engine talks to the resolved executable with
// `<exe> app-server`, so the fixture pins SW_CODEX_EXE at node.exe and drops an extensionless
// `app-server` CommonJS script into a fixture cwd. The script speaks the same stdio JSONL the
// real app-server speaks (initialize -> initialized -> model/list) and answers `model/list` from
// a fixture JSON file — no network, no login, no real Codex.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const APP_SERVER_SCRIPT = `// Fixture codex app-server: stdio JSONL (initialize, initialized, model/list). Test-only.
const fs = require('fs')
const readline = require('readline')
const lines = readline.createInterface({ input: process.stdin })
const send = (payload) => { process.stdout.write(JSON.stringify(payload) + '\\n') }
lines.on('line', (line) => {
  if (line.trim() === '') return
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method === 'initialize') {
    if (process.env.SW_FAKE_CODEX_FAIL === '1') {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'fake codex failed on initialize' } })
      process.exit(1)
    }
    send({ jsonrpc: '2.0', id: message.id, result: { userAgent: 'fake-codex/1.0.0', codexHome: process.env.CODEX_HOME || '' } })
    return
  }
  if (message.method === 'model/list') {
    const parsed = JSON.parse(fs.readFileSync(process.env.SW_FAKE_CODEX_MODELS, 'utf8'))
    if (parsed.mode === 'paged' || parsed.mode === 'endless') {
      const pages = parsed.pages
      const rawCursor = message.params?.cursor
      const at = typeof rawCursor === 'string' && /^\\d+$/.test(rawCursor) ? Number(rawCursor) : 0
      if (parsed.mode === 'endless') {
        // An always-cursoring host: the probe must hit its own page bound and mark the reading
        // incomplete instead of reporting the first page as the whole catalog.
        send({ jsonrpc: '2.0', id: message.id, result: { data: pages[Math.min(at, pages.length - 1)], nextCursor: 'p' + (at + 1) } })
      } else {
        send({ jsonrpc: '2.0', id: message.id, result: { data: pages[at] ?? [], nextCursor: at + 1 < pages.length ? String(at + 1) : null } })
      }
      return
    }
    send({ jsonrpc: '2.0', id: message.id, result: { data: parsed.data, nextCursor: null } })
  }
})
`

/**
 * Create a fake local-Codex fixture. The returned `env` points `SW_CODEX_EXE` at node.exe with a
 * cwd-plumbed fixture directory, so the probe's real catalog reader (spawn, JSONL, mapping,
 * pagination) runs end to end against a scripted catalog. `pages` (with `endless: true`) scripts
 * a paginated or an always-cursoring host; plain `models` answers one page with no cursor.
 */
export function createFakeCodexFixture({ root, models, pages, endless = false }) {
  mkdirSync(root, { recursive: true })
  const modelsPath = join(root, 'models.json')
  const script = pages !== undefined
    ? { mode: endless ? 'endless' : 'paged', pages }
    : { data: models }
  writeFileSync(modelsPath, `${JSON.stringify(script, null, 2)}\n`, 'utf8')
  writeFileSync(join(root, 'app-server'), APP_SERVER_SCRIPT, 'utf8')
  return {
    cwd: root,
    env: {
      SW_CODEX_EXE: process.execPath,
      SW_FAKE_CODEX_MODELS: modelsPath,
    },
  }
}

/** One `model/list` entry shaped like the real app-server's answer. */
export function fakeModel({ id, displayName, efforts = [], defaultEffort, isDefault = false, hidden = false }) {
  return {
    id,
    model: id,
    displayName,
    hidden,
    defaultReasoningEffort: defaultEffort,
    supportedReasoningEfforts: efforts.map((effort) => ({ reasoningEffort: effort, description: `${effort} reasoning` })),
    inputModalities: ['text', 'image'],
    supportsPersonality: false,
    isDefault,
  }
}
