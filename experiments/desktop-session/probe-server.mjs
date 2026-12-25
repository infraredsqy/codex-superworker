// Runs only inside the lab copy. No environment, project or network access is needed.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const resource = {
  name: 'SuperWorker · 草稿验证',
  uri: 'ui://superworker-lab/draft-v1',
  mimeType: 'text/html;profile=mcp-app',
}
const tool = {
  name: 'draft_probe',
  title: resource.name,
  description: 'Inspect the desktop host’s draft capabilities. Never sends a chat message.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  _meta: {
    ui: { resourceUri: resource.uri, visibility: ['app'] },
    'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
  },
}

function handle({ method, id, params = {} }) {
  if (id === undefined) return
  const ok = result => ({ jsonrpc: '2.0', id, result })
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: params.protocolVersion || '2025-11-25',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'superworker-lab', version: '0.1.0' },
      })
    case 'ping': return ok({})
    case 'tools/list': return ok({ tools: [tool] })
    case 'tools/call':
      if (params.name !== tool.name || !isEmptyObject(params.arguments ?? {})) {
        return fail(-32602, 'Expected draft_probe with empty arguments')
      }
      return ok({ content: [{ type: 'text', text: '等待桌面声明能力。未请求草稿，未发送消息。' }] })
    case 'resources/list': return ok({ resources: [resource] })
    case 'resources/templates/list': return ok({ resourceTemplates: [] })
    case 'resources/read':
      if (params.uri !== resource.uri) return fail(-32602, 'Unsupported resource')
      return ok({ contents: [{
        uri: resource.uri, mimeType: resource.mimeType,
        text: readFileSync(new URL('./probe.html', import.meta.url), 'utf8'),
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      }] })
    default: return fail(-32601, 'Method not found')
  }
}

function isEmptyObject(value) {
  return typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  try {
    const response = handle(JSON.parse(line))
    if (response) console.log(JSON.stringify(response))
  } catch {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Probe failed' } }))
  }
}
