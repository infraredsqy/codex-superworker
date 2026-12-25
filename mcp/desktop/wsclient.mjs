/**
 * Minimal RFC 6455 WebSocket client over an existing duplex stream — the only piece needed to
 * speak to a local Codex app-server that is already listening for WebSocket clients (the same
 * framing the desktop itself uses on its `--listen` endpoint).
 *
 * Scope is deliberately narrow: a client handshake with no offered extensions (so the server can
 * never negotiate permessage-deflate at us), masked client text frames, a fragmenting frame
 * reader that answers pings and honors close, and nothing else. Binary frames and reserved bits
 * are treated as framing faults and fail loudly instead of being swallowed, because in this
 * protocol every payload is JSON text.
 */
import { createHash, randomBytes } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** A frame larger than this means we have lost framing; refusing beats buffering forever. */
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024

const OP_CONTINUATION = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

/**
 * Perform the client handshake over `duplex` and resolve with a {@link WsChannel}. `path` is the
 * HTTP request path (`/rpc`, as the desktop's own URLs use). Resolves only on a verified
 * `Sec-WebSocket-Accept`; every other answer is a loud failure.
 */
export function wsHandshake(duplex, { path = '/rpc', host = 'localhost', timeoutMs = 5000 } = {}) {
  return new Promise((resolveHandshake, rejectHandshake) => {
    const key = randomBytes(16).toString('base64')
    const request = [
      `GET ${path} HTTP/1.1`,
      `Host: ${host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      // No extensions offered: an answer that negotiates one is refused below.
      '\r\n',
    ].join('\r\n')
    let buffer = Buffer.alloc(0)
    let settled = false
    const finish = (error, channel) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      duplex.off('data', onData)
      duplex.off('error', onError)
      duplex.off('close', onClose)
      if (error !== undefined) {
        // Destroying the duplex can still surface a stream fault of its own (a bridge that died
        // with the handshake request still unwritten aborts on destroy); a one-shot handler keeps
        // that fault from escaping as an unhandled 'error' event — the rejection already carries
        // the reason.
        duplex.once('error', () => {})
        try { duplex.destroy() } catch { /* already gone */ }
        rejectHandshake(error)
      } else {
        resolveHandshake(channel)
      }
    }
    const timer = setTimeout(() => finish(new Error(`websocket handshake timed out after ${timeoutMs}ms`)), timeoutMs)
    function onData(chunk) {
      if (settled) return
      buffer = Buffer.concat([buffer, chunk])
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) {
        if (buffer.length > 64 * 1024) finish(new Error('websocket handshake response too large'))
        return
      }
      const head = buffer.subarray(0, headerEnd).toString('latin1')
      const lines = head.split('\r\n')
      const statusMatch = /^HTTP\/1\.1 (\d{3})(?: (.+))?$/.exec(lines[0] ?? '')
      if (statusMatch === null) {
        finish(new Error(`websocket handshake answered a non-HTTP status line: ${(lines[0] ?? '').slice(0, 120)}`))
        return
      }
      if (statusMatch[1] !== '101') {
        finish(new Error(`websocket handshake refused with HTTP ${statusMatch[1]}: ${(statusMatch[2] ?? '').slice(0, 160)}`))
        return
      }
      const headers = new Map()
      for (const line of lines.slice(1)) {
        const at = line.indexOf(':')
        if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim())
      }
      const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64')
      if (headers.get('sec-websocket-accept') !== expectedAccept) {
        finish(new Error('websocket handshake failed the Sec-WebSocket-Accept check'))
        return
      }
      if ((headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
        finish(new Error('websocket handshake answered without the websocket upgrade'))
        return
      }
      if (headers.has('sec-websocket-extensions')) {
        finish(new Error(`websocket handshake negotiated an extension that was never offered: ${headers.get('sec-websocket-extensions')}`))
        return
      }
      const channel = new WsChannel(duplex, { rest: buffer.subarray(headerEnd + 4) })
      finish(undefined, channel)
    }
    function onError(error) {
      finish(error instanceof Error ? error : new Error(String(error)))
    }
    function onClose() {
      if (!settled) finish(new Error('connection closed during the websocket handshake'))
    }
    duplex.on('data', onData)
    duplex.on('error', onError)
    duplex.on('close', onClose)
    duplex.write(request)
  })
}

function encodeFrame(opcode, payload) {
  const mask = randomBytes(4)
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.allocUnsafe(2)
    header[1] = 0x80 | length
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | opcode
  const masked = Buffer.allocUnsafe(length)
  for (let i = 0; i < length; i += 1) masked[i] = payload[i] ^ mask[i & 3]
  return Buffer.concat([header, mask, masked])
}

/**
 * One live WebSocket connection. `onText` is assigned by the owner; pings are answered, close is
 * honored, and `onClose` handlers run exactly once when the channel is gone for any reason.
 */
export class WsChannel {
  #duplex
  #buffer = Buffer.alloc(0)
  #fragments = null
  #closeSent = false
  #closed = false
  #closeHandlers = new Set()
  /** Assigned by the owner: `(text) => void` for every complete text message. */
  onText = null

  constructor(duplex, { rest = Buffer.alloc(0) } = {}) {
    this.#duplex = duplex
    duplex.on('data', (chunk) => this.#feed(chunk))
    duplex.on('error', () => this.#teardown())
    duplex.on('close', () => this.#teardown())
    if (rest.length > 0) this.#feed(rest)
  }

  get open() {
    return !this.#closed
  }

  onClose(handler) {
    this.#closeHandlers.add(handler)
  }

  send(text) {
    if (this.#closed) throw new Error('websocket channel is closed')
    this.#write(encodeFrame(OP_TEXT, Buffer.from(text, 'utf8')))
  }

  /** Close politely: a close frame first, then let the stream end. */
  close(code = 1000) {
    if (this.#closed || this.#closeSent) return
    this.#closeSent = true
    const payload = Buffer.allocUnsafe(2)
    payload.writeUInt16BE(code, 0)
    try { this.#write(encodeFrame(OP_CLOSE, payload)) } catch { /* stream already gone */ }
    try { this.#duplex.end() } catch { /* already gone */ }
  }

  #write(frame) {
    this.#duplex.write(frame)
  }

  #feed(chunk) {
    if (this.#closed) return
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    for (;;) {
      if (this.#buffer.length < 2) return
      const first = this.#buffer[0]
      const second = this.#buffer[1]
      if ((first & 0x70) !== 0) {
        this.#teardown(new Error(`websocket frame carried reserved bits (possible compression we did not offer): 0x${first.toString(16)}`))
        return
      }
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      const len7 = second & 0x7f
      let offset = 2
      let length = len7
      if (len7 === 126) {
        if (this.#buffer.length < offset + 2) return
        length = this.#buffer.readUInt16BE(offset)
        offset += 2
      } else if (len7 === 127) {
        if (this.#buffer.length < offset + 8) return
        const big = this.#buffer.readBigUInt64BE(offset)
        if (big > BigInt(MAX_MESSAGE_BYTES)) {
          this.#teardown(new Error(`websocket frame of ${big} bytes exceeds the ${MAX_MESSAGE_BYTES} byte cap`))
          return
        }
        length = Number(big)
        offset += 8
      }
      if (length > MAX_MESSAGE_BYTES) {
        this.#teardown(new Error(`websocket frame of ${length} bytes exceeds the ${MAX_MESSAGE_BYTES} byte cap`))
        return
      }
      let maskKey = null
      if (masked) {
        if (this.#buffer.length < offset + 4) return
        maskKey = this.#buffer.subarray(offset, offset + 4)
        offset += 4
      }
      if (this.#buffer.length < offset + length) return
      let payload = Buffer.from(this.#buffer.subarray(offset, offset + length))
      this.#buffer = this.#buffer.subarray(offset + length)
      if (maskKey !== null) {
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i & 3]
      }
      this.#handleFrame(fin, opcode, payload)
      if (this.#closed) return
    }
  }

  #handleFrame(fin, opcode, payload) {
    switch (opcode) {
      case OP_TEXT: {
        const text = payload.toString('utf8')
        if (fin) this.#deliver(text)
        else this.#fragments = [text]
        return
      }
      case OP_CONTINUATION: {
        if (this.#fragments === null) {
          this.#teardown(new Error('websocket continuation frame without a started message'))
          return
        }
        if (this.#fragments.join('').length + payload.length > MAX_MESSAGE_BYTES) {
          this.#teardown(new Error(`fragmented websocket message exceeds the ${MAX_MESSAGE_BYTES} byte cap`))
          return
        }
        this.#fragments.push(payload.toString('utf8'))
        if (fin) {
          const assembled = this.#fragments.join('')
          this.#fragments = null
          this.#deliver(assembled)
        }
        return
      }
      case OP_BINARY:
        this.#teardown(new Error('websocket binary frame: this protocol only carries JSON text'))
        return
      case OP_CLOSE:
        if (!this.#closeSent) {
          this.#closeSent = true
          try { this.#write(encodeFrame(OP_CLOSE, payload.subarray(0, 2))) } catch { /* gone */ }
          try { this.#duplex.end() } catch { /* gone */ }
        }
        this.#teardown()
        return
      case OP_PING:
        try { this.#write(encodeFrame(OP_PONG, payload)) } catch { /* gone */ }
        return
      case OP_PONG:
        return
      default:
        this.#teardown(new Error(`websocket frame with unknown opcode ${opcode}`))
    }
  }

  #deliver(text) {
    if (this.onText !== null) this.onText(text)
  }

  #teardown(reason) {
    if (this.#closed) return
    this.#closed = true
    this.#fragments = null
    this.#buffer = Buffer.alloc(0)
    try { this.#duplex.destroy() } catch { /* already gone */ }
    for (const handler of this.#closeHandlers) handler(reason)
  }
}
