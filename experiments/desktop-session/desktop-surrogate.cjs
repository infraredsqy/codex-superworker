// Offline only. Exercise the same URL, Windows client identity and WS framing
// as the desktop. Never send a prompt or attach to a user's normal server.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createInterface } = require('node:readline')
const path = require('node:path')
const WebSocket = require(process.argv[2])
const url = process.env.CODEX_APP_SERVER_WS_URL
assert.match(url, /^ws\+unix:\/\/localhost\/\/\.\\pipe\\sw-local-[a-f0-9]{32}:\/rpc$/)
const timeout = setTimeout(() => process.exit(2), 20000)
const ws = new WebSocket(url, { perMessageDeflate: false })
const send = msg => ws.send(JSON.stringify(msg))
ws.on('open', () => send({id: 1, method: 'initialize', params: {
  clientInfo: {name: 'sw-offline-desktop', version: '0.1'}, capabilities: {experimentalApi:true}
}}))
ws.on('message', data => {
  const msg = JSON.parse(data)
  if (msg.id === 1 && !msg.method) {
    assert.equal(path.resolve(msg.result.codexHome).toLowerCase(),path.resolve(process.argv[3]).toLowerCase())
    send({method:'initialized'})
    send({id:2,method:'server/diagnostics',params:{}})
  } else if (msg.id === 2 && !msg.method) {
    console.log('READY',msg.result.process.id)
  } else if (msg.method === 'thread/started') {
    console.log('THREAD',msg.params.thread.id)
  }
})
const input = createInterface({input:process.stdin})
input.once('line', () => ws.close())
once(ws,'close').then(() => {
  clearTimeout(timeout)
  input.close()
  process.stdin.destroy()
})
