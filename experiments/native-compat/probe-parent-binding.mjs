/**
 * P12 • Windows, isolated. The launcher here owns both ends of a synthetic plugin's
 * parent binding. No Desktop instance, daily config, native plugin or model is used.
 * Each implementation returns its own label for the same harmless read tool.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { isInside } from '../../mcp/desktop/session.mjs'
import { startDesktopLab } from '../../tests/desktop/helpers/lab.mjs'

const name = 'p12-transport-sample'
const marketplace = 'p12-transport-lab'
const pluginId = name + '@' + marketplace
const serverName = 'p12_sample'
const bindingId = 'p12-isolated-sample-v1'

// Kept self-contained so the same function runs in the temporary plugin's node process.
function sampleServer(input, output, label, trace) {
  const lines = createInterface({ input })
  lines.on('line', line => {
    const { id, method, params } = JSON.parse(line)
    trace?.push(method)
    if (id === undefined) return
    const result = {
      initialize: {
        protocolVersion: params?.protocolVersion,
        serverInfo: { name: label, version: '0.1.0' },
        capabilities: { tools: {} },
      },
      'tools/list': {
        tools: [{ name: 'source', description: 'Report the sample implementation', inputSchema: { type: 'object' } }],
      },
      'tools/call': { content: [{ type: 'text', text: label }] },
      'resources/list': { resources: [] },
      'resources/templates/list': { resourceTemplates: [] },
      ping: {},
    }[method]
    const response = result === undefined ? { error: { code: -32601, message: 'Unknown method' } } : { result }
    output.write(JSON.stringify({ jsonrpc: '2.0', id, ...response }) + '\n')
  })
}

function installSample({ env, root, exe, codexHome, workspace }) {
  const pkg = join(root, 'sample')
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, join(pkg, '.agents', 'plugins')]) mkdirSync(dir, { recursive: true })
  const json = (file, obj) => writeFileSync(join(pkg, file), JSON.stringify(obj))
  json('.agents/plugins/marketplace.json', {
    name: marketplace, interface: { displayName: 'P12 transport experiment' },
    plugins: [{
      name, source: { source: 'local', path: './' }, category: 'Developer Tools',
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    }],
  })
  json('plugin.json', {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name, version: '0.1.0', description: 'Isolated sample', author: { name: 'p12' },
  })
  writeFileSync(join(pkg, 'sample.mjs'), [
    "import { createInterface } from 'node:readline'",
    sampleServer.toString(),
    "sampleServer(process.stdin, process.stdout, 'plugin-sample')",
  ].join('\n'))
  json('mcp.json', {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: { [serverName]: {
      type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/sample.mjs'],
      env: { CODEX_MCP_PARENT_BINDING_ID: bindingId },
    } },
  })
  const run = (...args) => JSON.parse(execFileSync(exe, ['plugin', ...args, '--json'], {
    encoding: 'utf8', timeout: 20000, cwd: workspace, env, windowsHide: true,
  }))
  run('marketplace', 'add', pkg)
  const added = run('add', pluginId)
  assert.ok(isInside(codexHome, added.installedPath))
  // Match the code-mode feature selected by the socket lab for the stdio controls.
  appendFileSync(join(codexHome, 'config.toml'), '\n[features]\ncode_mode_host = true\n')
}

async function observe(lab, kind, trace) {
  const offset = trace.length
  const session = await lab.connect('p12-isolated-client', {
    kind, grants: ['mcpServerStatus/list', 'mcpServer/tool/call'],
  })
  try {
    const { thread } = await session.call('thread/start', {
      cwd: lab.workspace, ephemeral: true, permissions: ':read-only', modelProvider: 'mock',
    })
    const { data, nextCursor } = await session.call('mcpServerStatus/list', {
      serverName, threadId: thread.id, detail: 'toolsAndAuthOnly',
    })
    assert.equal(nextCursor, null)
    assert.equal(data.length, 1)
    assert.equal(data[0].pluginId, pluginId)
    assert.equal(data[0].runtimeStatus, 'connected')
    assert.deepEqual(Object.keys(data[0].tools), ['source'])
    const call = await session.call('mcpServer/tool/call', {
      threadId: thread.id, server: serverName, tool: 'source', arguments: {},
    })
    const actual = call.content?.[0]?.text
    assert.equal(actual, data[0].serverInfo?.name)
    assert.ok(['plugin-sample', 'launcher-sample'].includes(actual))
    const parentSawCall = trace.slice(offset).includes('tools/call')
    assert.equal(parentSawCall, actual === 'launcher-sample')
    return { transport: kind === 'proxy' ? 'unix' : kind, actual, parentSawCall }
  } finally {
    session.close()
  }
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This experiment requires Windows and pwsh')
  const sockets = new Set()
  const trace = []
  const listener = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    sampleServer(socket, socket, 'launcher-sample', trace)
  })
  const path = '\\\\.\\pipe\\codex-mcp-' + randomUUID()
  const started = execFileSync('pwsh.exe', [
    '-NoProfile', '-NonInteractive', '-Command', '(Get-Process -Id ' + process.pid + ').StartTime.ToFileTimeUtc().ToString()',
  ], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim()
  const binding = {
    pid: process.pid, creation_time: started, path,
    plugin_id: pluginId, server_name: serverName, id: bindingId,
  }
  listener.listen(path)
  await once(listener, 'listening')
  try {
    const lab = await startDesktopLab({
      simulateLaunch: true,
      beforeStart(options) {
        installSample(options)
        options.env.CODEX_MCP_PARENT_PID = String(process.pid)
        options.env.CODEX_MCP_PARENT_BINDING = JSON.stringify(binding)
      },
    })
    try {
      const version = execFileSync(lab.exe, ['--version'], { encoding: 'utf8', env: lab.env, windowsHide: true }).trim()
      const boundStdio = await observe(lab, 'stdio', trace)
      const boundUnix = await observe(lab, 'proxy', trace)
      // Only the next stdio child changes. The lab's existing socket server has its own environment.
      delete lab.env.CODEX_MCP_PARENT_PID
      delete lab.env.CODEX_MCP_PARENT_BINDING
      const plainStdio = await observe(lab, 'stdio', trace)
      assert.equal(plainStdio.actual, 'plugin-sample', 'invalid control: standalone plugin')
      assert.equal(boundStdio.actual, 'launcher-sample', 'invalid control: launcher binding')
      assert.equal(lab.mock.requests.length, 0)
      // A future CLI could bind the socket transport too. Report that result for investigation.
      console.log(JSON.stringify({ version, plainStdio, boundStdio, boundUnix, modelRequests: 0 }, null, 2))
    } finally {
      await lab.close()
    }
  } finally {
    for (const socket of sockets) socket.destroy()
    listener.close()
  }
}

await main()
