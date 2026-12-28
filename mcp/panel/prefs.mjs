import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string')
const fields = {
  guideVersions: value => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every(n => Number.isInteger(n) && n >= 0),
  pinnedTabs: strings,
  mapStyle: value => value === 'glow' || value === 'plain',
  disabledPlugins: list => strings(list) && !list.includes('pipeline'),
  lastWorkspaceId: value => typeof value === 'string' && isAbsolute(value),
}

// This is a Codex preference, separate from the Core settings shared by all three hosts.
// Existing Codex installs had all plugins available. Reading never applies a new preset.
export function panelPrefs(homeDir = homedir()) {
  // A global panel and a chat panel can use separate stdio processes. Replacing only the
  // changed field prevents saving a map style from clobbering a simultaneous plugin toggle.
  const dir = join(homeDir, '.superworker', 'codex-panel')
  const file = key => join(dir, key + '.json')
  const field = key => {
    try {
      const saved = JSON.parse(readFileSync(file(key), 'utf8'))
      if (fields[key](saved)) return saved
    } catch { /* An unreadable display preference cannot disable the MCP tool. */ }
  }
  const disabled = () => field('disabledPlugins') ?? []
  const read = () => {
    const prefs = {}
    for (const key of Object.keys(fields)) {
      const value = field(key)
      if (value !== undefined) prefs[key] = value
    }
    prefs.disabledPlugins ??= []
    return prefs
  }
  function write(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) {
      throw new Error('panel_prefs requires a preference patch')
    }
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(fields, key) || !fields[key](value)) throw new Error('invalid panel preference: ' + key)
    }
    mkdirSync(dir, { recursive: true })
    for (const [key, value] of Object.entries(patch)) {
      const temp = file(key) + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600 })
        renameSync(temp, file(key))
      } finally {
        rmSync(temp, { force: true })
      }
    }
    return read()
  }
  return { read, write, disabled }
}
