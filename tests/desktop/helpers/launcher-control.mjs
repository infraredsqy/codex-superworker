// Fixtures shared by both the launcher-only and installed-launcher labs.
import { createConnection } from 'node:net'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/** The lab home: mock model provider pinned to the ephemeral port, offline-enforced. */
export function writeHome(codexHome, mockPort) {
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(join(codexHome, 'config.toml'), [
    'model = "gpt-6-luna"',
    'model_provider = "mock"',
    'model_reasoning_effort = "low"',
    '[analytics]',
    'enabled = false',
    '[model_providers.mock]',
    'name = "Local lab"',
    `base_url = "http://127.0.0.1:${mockPort}/v1"`,
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    'requires_openai_auth = false',
    '',
  ].join('\n'), 'utf8')
}

/** The surrogate's control port + its own view of the service pid, read from its info file.
 * A reopen appends another CONTROL line: `controlIndex` selects the generation, and the READY
 * must be one written after it. */
export async function readControlInfo(infoPath, { timeoutMs = 20000, controlIndex = 0 } = {}) {
  const startedAt = Date.now()
  for (;;) {
    if (existsSync(infoPath)) {
      const text = readFileSync(infoPath, 'utf8')
      const failure = /^DIAL-FAILED (.+)$/m.exec(text)
      if (failure !== null) throw new Error(`the surrogate dial failed: ${failure[1]}`)
      const badUrl = /^BAD-URL (.+)$/m.exec(text)
      if (badUrl !== null) throw new Error(`the surrogate rejected the launch URL: ${badUrl[1]}`)
      const controls = [...text.matchAll(/^CONTROL (\d+)$/gm)]
      const readies = [...text.matchAll(/^READY (\d+)$/gm)]
      if (controls.length > controlIndex) {
        const control = controls[controlIndex]
        const readyAfter = readies.find((ready) => ready.index > control.index)
        if (readyAfter !== undefined) {
          return { port: Number(control[1]), readyPid: Number(readyAfter[1]) }
        }
      }
    }
    if (Date.now() - startedAt > timeoutMs) throw new Error(`the surrogate control info never appeared: ${infoPath}`)
    await sleep(100)
  }
}

/** One command to the surrogate's control port; resolves its single reply line. */
export function controlCommand(port, command, { timeoutMs = 5000 } = {}) {
  return new Promise((resolveCommand, rejectCommand) => {
    const client = createConnection({ host: '127.0.0.1', port })
    let buffer = ''
    const timer = setTimeout(() => { client.destroy(); rejectCommand(new Error(`control command timed out: ${command}`)) }, timeoutMs)
    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      if (buffer.includes('\n')) {
        clearTimeout(timer)
        client.destroy()
        resolveCommand(buffer.split('\n')[0].trim())
      }
    })
    client.on('error', (error) => { clearTimeout(timer); rejectCommand(error) })
    client.on('connect', () => client.write(`${command}\n`))
  })
}
