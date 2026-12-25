// Windows design probe. Real isolated App Server, real lab relay, simulated GUI and model.
// The test runner owns the server independently of either short-lived relay process.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { connect } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { startDesktopLab } from '../../tests/desktop/helpers/lab.mjs'
import { createDesktopThread, readServiceIdentity } from '../../mcp/desktop/dispatch.mjs'
import { connectDesktopSession } from '../../mcp/desktop/session.mjs'
import { wsHandshake } from '../../mcp/desktop/wsclient.mjs'

const relayScript = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -Path $env:LAB_SOURCE',
  '$link = [LocalDesktopLink]::new($env:LAB_SOCKET, $env:LAB_PEER)',
  'try {',
  '  $link.EnableBackend()',
  '  [Console]::WriteLine($link.Name)',
  '  $null = [Console]::ReadLine()',
  '} finally { $link.Dispose() }',
].join('\n')

async function attach(lab) {
  const child = spawn('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', relayScript], {
    cwd: lab.workspace, windowsHide: true, timeout: 30000, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...lab.env, LAB_SOURCE: join(import.meta.dirname, 'LocalDesktopLink.cs'),
      LAB_SOCKET: lab.sockPath, LAB_PEER: process.execPath },
  })
  const exited = once(child, 'exit')
  let socket
  const close = async () => {
    socket?.destroy()
    child.stdin.end()
    const [code] = await exited
    assert.equal(code, 0, 'the relay must fully exit before the next launch')
  }
  try {
    const lines = createInterface({ input: child.stdout })
    const { value: name } = await lines[Symbol.asyncIterator]().next()
    assert.match(name, /^sw-local-[0-9a-f]{32}$/)
    socket = connect('\\\\.\\pipe\\' + name)
    const channel = await wsHandshake(socket)
    const session = await connectDesktopSession({
      expectedCodexHome: lab.codexHome, clientName: 'relay-probe',
      transport: {
        kind: 'simulated-gui',
        onClose(fn) {
          socket.on('close', fn)
          return () => socket.off('close', fn)
        },
        onLine(fn) { channel.onText = fn },
        writeLine: line => channel.send(line), close: () => socket.destroy(),
      },
    })
    assert.equal((await readServiceIdentity(session)).pid, lab.serverPid)
    return { name, session, close }
  } catch (error) {
    await close()
    throw error
  }
}

async function until(check) {
  const end = Date.now() + 8000
  do {
    if (await check()) return
    await pause(50)
  } while (Date.now() < end)
  assert.fail('timed out waiting for the isolated model or turn')
}

for (const timing of ['before rejoin', 'after rejoin']) {
  const title = 'recreated relay finds the same turn, mock released ' + timing
  test(title, { skip: process.platform !== 'win32' }, async () => {
    const lab = await startDesktopLab()
    let gui, sender
    try {
      lab.mock.setScript({ mode: 'hold' })
      gui = await attach(lab)
      const firstPipe = gui.name
      sender = await lab.connect('relay-sender', { grants: ['project/create'] })
      assert.equal((await readServiceIdentity(sender)).pid, lab.serverPid)
      const projectId = await lab.createProject(sender, 'Relay', lab.workspace)
      const { threadId } = await createDesktopThread({
        session: sender, projectId, workspaceRoot: lab.workspace, name: 'Relay rejoin',
        model: 'gpt-6-luna', effort: 'low', modelProvider: 'mock',
      })
      const { turn } = await sender.call('turn/start', {
        threadId, input: [{ type: 'text', text: 'Offline relay probe', text_elements: [] }],
      })
      await until(() => lab.mock.heldCount === 1)
      const read = async () => {
        const { thread } = await gui.session.call('thread/read', { threadId, includeTurns: true })
        assert.equal(thread.projectId, projectId)
        assert.equal(thread.id, threadId)
        assert.equal(thread.turns.length, 1)
        assert.equal(thread.turns[0].id, turn.id)
        return thread.turns[0].status
      }
      assert.equal(await read(), 'inProgress')
      let disconnected = false
      sender.transportRef.onClose(() => { disconnected = true })
      sender.close()
      await until(() => disconnected)
      await gui.close()
      gui = null
      await pause(1500)
      if (timing === 'before rejoin') {
        lab.mock.releaseAll('Finished while away')
        await pause(500)
      }
      gui = await attach(lab)
      assert.notEqual(gui.name, firstPipe)
      if (timing === 'after rejoin') {
        assert.equal(await read(), 'inProgress')
        lab.mock.releaseAll('Finished after rejoin')
      } else {
        assert.equal(await read(), 'completed')
      }
      await until(async () => await read() === 'completed')
      assert.equal(lab.mock.requests.length, 1)
    } finally {
      sender?.close()
      try { await gui?.close() } finally { await lab.close() }
    }
  })
}
