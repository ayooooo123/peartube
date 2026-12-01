// Minimal CASTV2 sender over TLS (port 8009) using Node/Bare standard modules.
//
// Wire framing:
//   4-byte big-endian body length, then a protobuf CastMessage:
//   1 protocol_version (varint, 0 = CASTV2_1_0)   2 source_id (string)
//   3 destination_id (string)                     4 namespace (string)
//   5 payload_type (varint, 0 = STRING)           6 payload_utf8 (string)
import tls from 'node:tls'
import { EventEmitter } from 'node:events'

export const NS = Object.freeze({
  CONNECTION: 'urn:x-cast:com.google.cast.tp.connection',
  HEARTBEAT: 'urn:x-cast:com.google.cast.tp.heartbeat',
  RECEIVER: 'urn:x-cast:com.google.cast.receiver',
  MEDIA: 'urn:x-cast:com.google.cast.media',
  DASHCAST: 'urn:x-cast:com.madmod.dashcast',
  PROBE: 'urn:x-cast:com.peartube.probe'
})

export const APP = Object.freeze({
  BACKDROP: 'E8C28D3C',
  DEFAULT_MEDIA_RECEIVER: 'CC1AD845',
  DASHCAST: '84912283'
})

const READ_ONLY_RECEIVER_TYPES = new Set(['GET_STATUS', 'GET_APP_AVAILABILITY'])
const PLATFORM_NAMESPACES = new Set([NS.CONNECTION, NS.HEARTBEAT, NS.RECEIVER])
const MAX_FRAME = 1 << 20

function varint (n) {
  const out = []
  let v = n >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return Buffer.from(out)
}

function lengthDelimited (fieldNo, buf) {
  return Buffer.concat([varint((fieldNo << 3) | 2), varint(buf.length), buf])
}

export function encodeFrame ({ source, destination, namespace, payload }) {
  const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const body = Buffer.concat([
    varint(1 << 3), varint(0),
    lengthDelimited(2, Buffer.from(String(source))),
    lengthDelimited(3, Buffer.from(String(destination))),
    lengthDelimited(4, Buffer.from(String(namespace))),
    varint(5 << 3), varint(0),
    lengthDelimited(6, Buffer.from(payloadStr))
  ])
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length, 0)
  return Buffer.concat([head, body])
}

function readVarint (buf, pos) {
  let result = 0
  let scale = 1
  while (pos < buf.length) {
    const b = buf[pos++]
    result += (b & 0x7f) * scale
    if ((b & 0x80) === 0) return [result, pos]
    scale *= 128
  }
  throw new Error('truncated varint')
}

export function decodeBody (buf) {
  const fields = {}
  let pos = 0
  while (pos < buf.length) {
    let tag
    ;[tag, pos] = readVarint(buf, pos)
    const fieldNo = Math.floor(tag / 8)
    const wire = tag & 7
    if (wire === 0) {
      let v
      ;[v, pos] = readVarint(buf, pos)
      fields[fieldNo] = v
    } else if (wire === 2) {
      let len
      ;[len, pos] = readVarint(buf, pos)
      if (pos + len > buf.length) throw new Error('truncated field')
      fields[fieldNo] = buf.subarray(pos, pos + len)
      pos += len
    } else {
      throw new Error(`unsupported wire type ${wire}`)
    }
  }
  const text = fields[6] ? fields[6].toString('utf8') : null
  let payload = text
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch (err) {
      void err
    }
  }
  return {
    source: fields[2]?.toString('utf8'),
    destination: fields[3]?.toString('utf8'),
    namespace: fields[4]?.toString('utf8'),
    payload
  }
}

export class CastClient extends EventEmitter {
  constructor ({ host, port = 8009, allowLaunch = false, source = 'sender-peartube' }) {
    super()
    this.host = host
    this.port = port
    this.allowLaunch = allowLaunch
    this.source = source
    this.requestId = 0
    this.socket = null
    this.pinger = null
    this.pending = Buffer.alloc(0)
    this.closed = false
  }

  connect (timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      let settled = false
      // Cast receivers present a device CA certificate not in public root stores (LAN only).
      const socket = tls.connect({ host: this.host, port: this.port, rejectUnauthorized: false })
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(new Error(`TLS connect timeout to ${this.host}:${this.port}`))
      }, timeoutMs)

      socket.once('secureConnect', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.socket = socket
        this.closed = false
        this.pinger = setInterval(() => {
          if (this.socket && !this.socket.destroyed) {
            try {
              this.send('receiver-0', NS.HEARTBEAT, { type: 'PING' })
            } catch (err) {
              void err
            }
          }
        }, 5000)
        this.pinger.unref?.()
        resolve()
      })

      socket.on('error', err => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          reject(err)
          return
        }
        this.emit('socket-error', err)
      })

      socket.on('data', chunk => this.onData(chunk))
      socket.on('close', () => {
        clearTimeout(timer)
        clearInterval(this.pinger)
        this.pinger = null
        this.closed = true
        this.emit('close')
      })
    })
  }

  onData (chunk) {
    this.pending = Buffer.concat([this.pending, chunk])
    while (this.pending.length >= 4) {
      const len = this.pending.readUInt32BE(0)
      if (len > MAX_FRAME) {
        this.socket?.destroy(new Error(`frame length ${len} over limit`))
        return
      }
      if (this.pending.length < 4 + len) return
      const frameBuf = this.pending.subarray(4, 4 + len)
      this.pending = this.pending.subarray(4 + len)
      let msg
      try {
        msg = decodeBody(frameBuf)
      } catch (err) {
        this.socket?.destroy(err)
        return
      }
      if (msg.namespace === NS.HEARTBEAT && msg.payload?.type === 'PING') {
        this.send(msg.source || 'receiver-0', NS.HEARTBEAT, { type: 'PONG' })
        continue
      }
      this.emit('message', msg)
    }
  }

  assertAllowed (namespace, payload) {
    if (this.allowLaunch) return
    if (!PLATFORM_NAMESPACES.has(namespace)) {
      throw new Error(`read-only client refuses namespace ${namespace}`)
    }
    if (namespace === NS.RECEIVER && !READ_ONLY_RECEIVER_TYPES.has(payload.type)) {
      throw new Error(`read-only client refuses receiver message ${payload.type}`)
    }
  }

  send (destination, namespace, payload) {
    this.assertAllowed(namespace, payload)
    if (!this.socket || this.socket.destroyed) {
      throw new Error('Cast socket is not connected')
    }
    this.emit('sent', { destination, namespace, payload })
    this.socket.write(encodeFrame({ source: this.source, destination, namespace, payload }))
  }

  request (destination, namespace, payload, timeoutMs = 10000) {
    const requestId = ++this.requestId
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        this.off('message', onMessage)
        this.off('close', onClose)
      }
      const onMessage = msg => {
        if (msg.payload?.requestId !== requestId) return
        cleanup()
        resolve(msg.payload)
      }
      const onClose = () => {
        cleanup()
        reject(new Error(`Cast connection closed while waiting for ${payload.type}`))
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`no reply to ${payload.type} (requestId ${requestId}) in ${timeoutMs} ms`))
      }, timeoutMs)
      this.on('message', onMessage)
      this.once('close', onClose)
      try {
        this.send(destination, namespace, { ...payload, requestId })
      } catch (err) {
        cleanup()
        reject(err)
      }
    })
  }

  waitFor (match, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        this.off('message', onMessage)
        this.off('close', onClose)
      }
      const onMessage = msg => {
        if (!match(msg)) return
        cleanup()
        resolve(msg)
      }
      const onClose = () => {
        cleanup()
        reject(new Error(`Cast connection closed while waiting for ${label}`))
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`timeout waiting for ${label}`))
      }, timeoutMs)
      this.on('message', onMessage)
      this.once('close', onClose)
    })
  }

  close () {
    clearInterval(this.pinger)
    this.pinger = null
    this.closed = true
    if (!this.socket) return
    if (!this.socket.destroyed) {
      try {
        this.send('receiver-0', NS.CONNECTION, { type: 'CLOSE' })
      } catch (err) {
        void err
      }
      this.socket.end()
    }
  }

  destroy () {
    clearInterval(this.pinger)
    this.pinger = null
    this.closed = true
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy()
    }
    this.socket = null
  }
}

export function launchGate (status, { tvConfirmed = false } = {}) {
  const apps = status?.applications ?? []
  const reasons = []
  const appsOk = apps.length === 1 && apps[0].appId === APP.BACKDROP && apps[0].isIdleScreen === true
  if (!appsOk) {
    const desc = apps.map(a => `${a.appId} ${a.displayName}${a.isIdleScreen ? ' (idle screen)' : ''}`).join(', ')
    reasons.push(`running apps are [${desc}], not the Backdrop idle screen alone`)
  }
  let cec
  if (!status || !('isStandBy' in status || 'isActiveInput' in status)) {
    cec = 'missing'
    if (!tvConfirmed) reasons.push('the receiver reports no HDMI-CEC state (isStandBy, isActiveInput), so a person must confirm the TV is on and idle')
  } else if (status.isStandBy === false && status.isActiveInput === true) {
    cec = 'on-and-active'
  } else {
    cec = 'standby-or-other-input'
    reasons.push(`HDMI-CEC reports isStandBy=${status.isStandBy} isActiveInput=${status.isActiveInput}`)
  }
  return { ok: reasons.length === 0, appsOk, cec, reasons }
}
