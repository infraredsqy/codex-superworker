import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const account = { userId: 'fixture', workspaceRouting: { chatgptAccountId: 'one' } }

// Simulate the desktop writing its local preferences, separately from the dispatcher.
export function saveChoice(home, { mode, legacy, derived, choice, active = 'one', owner = active } = {}) {
  const key = id => createHash('sha256').update(JSON.stringify(['fixture', id])).digest('hex')
  mkdirSync(home, { recursive: true })
  const db = new DatabaseSync(join(home, '.codex-global-state.sqlite'))
  try {
    db.exec('CREATE TABLE IF NOT EXISTS settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key)) WITHOUT ROWID')
    const put = db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?,?)')
    put.run('global', 'electron-renderer-content-owner', JSON.stringify(key(active)))
    const scope = 'electron-owner-atoms:' + key(owner)
    db.prepare('DELETE FROM settings WHERE scope=?').run(scope)
    const selection = choice ?? (mode && { kind: 'agent-mode', agentMode: mode })
    if (selection) put.run(scope, 'permission-selection-by-host-id:local', JSON.stringify(selection))
    if (legacy) put.run(scope, 'agent-mode-by-host-id', JSON.stringify({ local: legacy }))
    if (derived) put.run(scope, 'config-derived-agent-mode-by-host-id', JSON.stringify({ local: derived }))
  } finally {
    db.close()
  }
}
