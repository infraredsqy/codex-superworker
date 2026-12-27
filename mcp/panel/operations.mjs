import { homedir } from 'node:os'
import { codexModelOf } from '../hosts-probe.mjs'
import { engineAt } from '../shared/ledger-reading.mjs'
import { createWordsFace } from '../shared/ledger-words.mjs'
import { panelDoor } from './doors.mjs'
import { panelWorkspace, withPanelSession } from './projects.mjs'

// A selector choice scopes project operations. The machine layer is available even before a
// project exists. No argv, tool name or session id is taken from the page.
const globalQueries = { readGlobalConfig: 0, readRoster: 0, readRosterModels: 1 }
const globalActions = {
  setGlobalConfig: 2, unsetGlobalConfig: 2, applyGlobalPreset: 1, resetGlobalConfig: 0,
  setRosterEntry: 3, removeRosterEntry: 2, setRosterPolicy: 1,
}
const doors = {
  openNodeSession: 2, advanceCycle: 1, retryNode: 2,
  consultMigration: 0, consultRoute: 0, consultConduct: 0, consultUnassigned: 0, consultInit: 0,
}
const queries = { ...globalQueries, readConfig: 0, readLineConfig: 1, readNodeConfig: 1, readPluginEvents: 0 }
const actions = {
  ...globalActions, ...doors, say: 3, write: 2, addSpark: 2, dropSpark: 1, doneSpark: 1,
  setConfig: 2, unsetConfig: 2, setLineConfig: 3, unsetLineConfig: 3, setNodeConfig: 3,
  unsetNodeConfig: 3, backfillProjectPreset: 1, dismissPluginEvent: 2,
}

function operationTool(name, operations, readOnly) {
  return {
    name,
    description: readOnly
      ? 'Read settings, model choices or plugin events for SuperWorker.'
      : 'Update SuperWorker records or settings, or open chats and dispatch tasks from the panel.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'A listed workspace, or an empty string for machine settings.' },
        action: { type: 'string', enum: Object.keys(operations) },
        args: { type: 'array', items: { type: 'string' } },
      },
      required: ['workspaceId', 'action', 'args'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: !readOnly },
    _meta: { ui: { visibility: ['app'] } },
  }
}

export const panelTools = [
  operationTool('panel_query', queries, true),
  operationTool('panel_action', actions, false),
  {
    name: 'panel_prefs',
    description: 'Save Codex panel preferences for this user.',
    inputSchema: {
      type: 'object', properties: { patch: { type: 'object' } }, required: ['patch'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  },
]

// Use the very desktop serving this panel. The shared host probe is only needed for other hosts.
// An unavailable model list must not make stored settings unreadable.
async function desktopModels(session) {
  const models = []
  let cursor
  for (let i = 0; i < 32; i++) {
    const page = await session.call('model/list', { limit: 200, includeHidden: false, ...(cursor ? { cursor } : {}) })
    for (const entry of page.data) {
      const model = codexModelOf(entry)
      if (model && !model.hidden) models.push(model)
    }
    cursor = page.nextCursor
    if (!cursor) break
  }
  return models
}

async function query(words, root, session, probe, action, args) {
  if (action === 'readRoster') {
    const [roster, peers] = await Promise.all([words.readRoster(), probe.discover().catch(() => [])])
    const hosts = [...new Set(['codex', ...peers.map(p => p.capability.host)])].sort()
    return { ...roster, hosts }
  }
  if (action === 'readRosterModels') {
    const [host] = args
    if (host === 'codex') {
      const models = await desktopModels(session).catch(() => null)
      return { host, supported: models !== null, models: models ?? [] }
    }
    const peer = (await probe.discover().catch(() => [])).find(p => p.capability.host === host)
    const catalog = peer && await probe.fetchModels(peer).catch(() => null)
    return { host, supported: catalog?.supported === true, models: catalog?.supported ? catalog.models : [] }
  }
  const reading = await words[action](root, ...args)
  if (action === 'readPluginEvents' || !reading.ok) return reading
  const models = await desktopModels(session).catch(() => [])
  // Codex model/list ids are already the exact dispatch spelling. There is no provider prefix.
  const routes = models.map(({ id, label, ...levels }) => ({
    model: id, name: label, provider: '', providerName: 'Codex', ...levels,
  }))
  return { ...reading, routes }
}

function write(words, root, action, args) {
  const [a, b, c] = args
  switch (action) {
    case 'say': return words.instructionAdd(root, { text: a, scope: b, cycle: c })
    case 'write': return words.instructionWrite(root, a, b)
    case 'addSpark': return words.sparkAdd(root, { title: a, note: b })
    case 'doneSpark': return words.sparkDone(root, a)
    case 'dropSpark': return words.sparkDrop(root, a)
    case 'setConfig': return words.setConfig(root, 'project', '', a, b)
    case 'unsetConfig': return words.unsetConfig(root, 'project', '', a, b)
    case 'setLineConfig': return words.setConfig(root, 'cycle', a, b, c)
    case 'unsetLineConfig': return words.unsetConfig(root, 'cycle', a, b, c)
    case 'setNodeConfig': return words.setConfig(root, 'node', a, b, c)
    case 'unsetNodeConfig': return words.unsetConfig(root, 'node', a, b, c)
    case 'setGlobalConfig': return words.setConfig(root, 'global', '', a, b)
    case 'unsetGlobalConfig': return words.unsetConfig(root, 'global', '', a, b)
    case 'setRosterEntry':
    case 'removeRosterEntry':
    case 'setRosterPolicy': return words[action](...args)
    default: return words[action](root, ...args)
  }
}

export async function panelOperation({ name, value, open, vendorRoot, homeDir, desktop, ioFor }) {
  const { action, args, workspaceId } = value
  const reading = name === 'panel_query'
  const operations = reading ? queries : actions
  if (typeof action !== 'string' || !Object.hasOwn(operations, action)) throw new Error('unknown action for ' + name)
  if (!Array.isArray(args) || args.some(x => typeof x !== 'string') ||
    (args.length !== operations[action] && !(action === 'unsetGlobalConfig' && args.length === 1))) {
    throw new Error('invalid arguments for ' + action)
  }
  const global = Object.hasOwn(reading ? globalQueries : globalActions, action)
  if (global && workspaceId !== '') throw new Error('machine settings require an empty workspaceId')

  const engine = await engineAt(vendorRoot)
  async function context(session) {
    const selected = global ? null : await panelWorkspace({ workspaceId, session })
    if (selected && !selected.ok) throw new Error(selected.reason)
    const root = selected?.ledger.root ?? homeDir ?? homedir()
    const threadCwd = selected?.item.path ?? root
    const io = ioFor(engine, root, threadCwd)
    return { io, threadCwd }
  }
  if (Object.hasOwn(doors, action)) {
    // Dispatch opens its own connections. Release the listing connection before starting a wave.
    const target = await withPanelSession({ open }, context)
    return panelDoor({ engine, ...target, desktop, action, args })
  }
  return withPanelSession({ open }, async session => {
    const { io } = await context(session)
    const words = createWordsFace({
      vendorRoot, packageRoot: vendorRoot, homeDir,
      disabled: io.disabledPlugins,
      engineOpenOptions: ({ disabled }) => ({ ...io, disabledPlugins: disabled }),
    })
    const scope = global ? '' : io.root
    return reading ? query(words, scope, session, io.hostsProbe, action, args) : write(words, scope, action, args)
  })
}
