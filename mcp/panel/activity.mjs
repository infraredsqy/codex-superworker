/** Read the current Codex legs for the standalone UI, over the snapshot's existing connection. */
import { sameFilePath } from '../desktop/session.mjs'
import { panelLedgerRoot } from './projects.mjs'

// Match the panel's runSessionOf: newest run regardless of host, later entry wins ties.
// A discussion or an old Codex attempt must never stand in for the current worker.
function latestRun(raw) {
  let note
  try { note = JSON.parse(raw) } catch { return null }
  if (!Array.isArray(note?.run)) return null
  let latest = null
  let latestTime = -Infinity
  for (const ref of note.run) {
    if (typeof ref?.session !== 'string' || !ref.session) continue
    const time = Date.parse(ref.at)
    if (Number.isFinite(time)) {
      if (time < latestTime) continue
      latestTime = time
    } else if (latestTime !== -Infinity || (ref.at ?? '') < (latest?.at ?? '')) continue
    latest = ref
  }
  return latest
}

function heldThreads({ reading, sessions }) {
  const ids = new Set()
  for (const cycle of reading.cycles ?? []) {
    const holds = Array.isArray(cycle.holding) && cycle.holding.length ? cycle.holding : [cycle.current_node]
    for (const hold of holds) {
      const node = typeof hold === 'string' ? hold : hold?.id
      if (!node) continue
      const run = latestRun(sessions.notes?.[node + '.json'])
      if (run?.host === 'codex') ids.add(run.session)
    }
  }
  return ids
}

// Only display fields cross into the page. Leave reasoning, tool output, patches and
// arbitrary arguments on the server. The UI folds these events just like native rows.
function itemEvent({ item, startedAtMs, completedAtMs }) {
  const time = startedAtMs ?? completedAtMs
  const content = text => [{ type: 'text', text: text.slice(0, 400) }]
  const tool = (name, args = {}) => ({
    type: 'tool/call', time, data: { name, callId: item.id, arguments: JSON.stringify(args) },
  })
  switch (item.type) {
    case 'userMessage': {
      const text = item.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      return { type: 'user/message', time, data: { source: { kind: 'user' }, content: content(text) } }
    }
    case 'agentMessage':
      return { type: 'assistant/message', time, data: { message: { content: content(item.text) } } }
    case 'commandExecution': return tool('exec_command', { command: item.command.slice(0, 200) })
    case 'fileChange': return tool('edit', { path: item.changes[0]?.path })
    case 'webSearch': return tool('web_search', { description: item.query })
    case 'collabAgentToolCall': return tool('subagent', { description: item.tool })
    case 'dynamicToolCall': return tool(item.tool)
    case 'mcpToolCall':
      return tool(item.tool, item.tool === 'superworker' ? { word: item.arguments?.word } : {})
    default: return null
  }
}

const READ = { timeoutMs: 2500 }

async function readThread(session, threadId, root) {
  const { thread } = await session.call('thread/read', { threadId, includeTurns: false }, READ)
  if (thread?.id !== threadId || !thread.cwd) return null
  if (!sameFilePath(thread.cwd, root) && !sameFilePath(panelLedgerRoot(thread.cwd).root, root)) return null

  const row = { id: threadId, displayTitle: thread.name }
  if (Number.isFinite(thread.updatedAt)) row.updatedAt = thread.updatedAt * 1000
  if (thread.status?.type === 'active') row.running = true
  if (thread.status?.type === 'idle') row.running = false
  const events = []
  if (Number.isFinite(thread.createdAt)) events.push({ type: 'session/start', time: thread.createdAt * 1000 })

  // A missing item page must not hide a known session. Read only a bounded tail,
  // newest first on the wire, chronological in the UI.
  const page = await session.call('thread/items/list', { threadId, limit: 24, sortDirection: 'desc' }, READ)
    .catch(() => null)
  for (const entry of (page?.data ?? []).toReversed()) {
    const event = itemEvent(entry)
    if (event) events.push(event)
  }
  // An idle thread alone says nothing about the outcome. The UI uses an actual
  // turn ending and the ledger together to distinguish a stop from a delivery.
  if (row.running === false) {
    const turns = await session.call('thread/turns/list', { threadId, limit: 1, itemsView: 'notLoaded' }, READ)
      .catch(() => null)
    const last = turns?.data?.[0]
    const kind = { completed: 'completed', interrupted: 'interrupted', failed: 'error' }[last?.status]
    if (kind) {
      const time = Number.isFinite(last.completedAt) ? last.completedAt * 1000 : undefined
      events.push({ type: 'turn/end', time, data: { reason: { kind } } })
    }
  }
  return { row, events }
}

export async function readPanelActivity(session, frame) {
  const threads = [...heldThreads(frame)]
  const activity = await Promise.all(threads.map(id =>
    readThread(session, id, frame.workspaceRoot).catch(() => null)))
  return activity.filter(Boolean)
}
