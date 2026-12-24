// Minimal line-delimited JSON-RPC client for the plugin's stdio MCP server (hidden child).
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { REPO_ROOT } from './upstream.mjs'

export class McpClient {
  constructor({ serverPath = join(REPO_ROOT, 'mcp', 'superworker-mcp.mjs'), env = process.env, vendorRoot } = {}) {
    const childEnv = { ...env }
    if (vendorRoot !== undefined) childEnv.SW_MCP_VENDOR_ROOT = vendorRoot
    this.child = spawn(process.execPath, [serverPath], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv })
    this.stderr = ''
    this.pending = new Map()
    this.nextId = 0
    this.child.stderr.on('data', (chunk) => { this.stderr += chunk.toString() })
    this.lines = createInterface({ input: this.child.stdout })
    this.lines.on('line', (line) => {
      if (line.trim() === '') return
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message.id !== undefined && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id)
        this.pending.delete(message.id)
        clearTimeout(entry.timer)
        entry.resolve(message)
      }
    })
  }

  request(method, params, timeoutMs = 15000) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP timeout: ${method}`)) }, timeoutMs)
      this.pending.set(id, { resolve, timer })
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  async initialize() {
    const response = await this.request('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'sw-test', version: '1.0.0' } })
    this.notify('initialized', {})
    return response
  }

  async listTools() {
    const response = await this.request('tools/list', {})
    return response.result?.tools ?? []
  }

  async callTool(args, name = 'superworker') {
    const response = await this.request('tools/call', { name, arguments: args })
    if (response.error !== undefined) throw new Error(`MCP protocol error: ${JSON.stringify(response.error)}`)
    const result = response.result
    const text = (result?.content ?? []).map((item) => item.text ?? '').join('')
    return { text, isError: result?.isError === true, raw: result }
  }

  async close() {
    try { this.child.stdin.end() } catch { /* already closed */ }
    try { this.lines.close() } catch { /* already closed */ }
    await new Promise((resolve) => {
      if (this.child.exitCode !== null) return resolve()
      const timer = setTimeout(() => { try { this.child.kill() } catch { /* gone */ } resolve() }, 1500)
      this.child.once('exit', () => { clearTimeout(timer); resolve() })
    })
    // The dead child's pipe sockets can keep queued writes pending forever; drop every stream so
    // the test process's own event loop drains immediately after the server is gone.
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      try { stream?.destroy() } catch { /* already gone */ }
    }
  }
}
