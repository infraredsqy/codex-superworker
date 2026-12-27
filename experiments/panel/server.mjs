// P10-A. Only the staged, static rehearsal is accessible to this MCP App.
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'

const html = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
const reading = JSON.parse(readFileSync(new URL('./exp3.json', import.meta.url), 'utf8'))
const resource = { uri: 'ui://sw-panel-lab/exp3', name: 'SuperWorker Lab', mimeType: 'text/html;profile=mcp-app' }
const base = {
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}
const tools = [
  { ...base, name: 'panel', title: 'SuperWorker Lab', description: 'Open the EXP3 rehearsal.',
    _meta: { ui: { resourceUri: resource.uri, visibility: ['app'] },
      'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] } } },
  { ...base, name: 'snapshot', description: 'Read the bundled nine-node sample.',
    _meta: { ui: { visibility: ['app'] } } },
]
let reads = 0

function reply({ id, method, params = {} }) {
  const result = body => ({ jsonrpc: '2.0', id, result: body })
  const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
  switch (method) {
    case 'initialize':
      return result({ protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'sw_panel_lab', version: '0.0.1' } })
    case 'ping': return result({})
    case 'tools/list': return result({ tools })
    case 'resources/list': return result({ resources: [resource] })
    case 'resources/templates/list': return result({ resourceTemplates: [] })
    case 'resources/read':
      if (params.uri !== resource.uri) return error(-32602, 'Unknown resource')
      return result({ contents: [{ ...resource, text: html,
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } } }] })
    case 'tools/call': {
      if (Object.keys(params.arguments ?? {}).length) return error(-32602, 'Expected empty arguments')
      if (params.name === 'panel') return result({ content: [{ type: 'text', text: 'EXP3 · read-only sample' }] })
      if (params.name !== 'snapshot') return error(-32602, 'Unknown tool')
      const dir = basename(process.cwd())
      return result({ content: [], structuredContent: {
        reading, reads: ++reads, metaKeys: Object.keys(params._meta ?? {}),
        scopeDigest: createHash('sha256').update(params._meta?.threadId ?? '').digest('hex'),
        cwdSample: ['ws-a', 'ws-b'].includes(dir) ? dir : 'other',
      } })
    }
    default: return error(-32601, 'Unknown method')
  }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const request = JSON.parse(line)
  if (request.id !== undefined) console.log(JSON.stringify(reply(request)))
}
