import { EventEmitter } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import SecretStream from '@hyperswarm/secret-stream'
import b4a from 'b4a'
import { Duplex } from 'streamx'
import { encodeId, encodeUint, encodeVintSize } from '../../src/virtual-webm.js'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function until(
  fn,
  msOrLabel = 120_000,
  labelOrMs = 'condition',
  intervalMs = 100
) {
  const isLabelFirst = typeof msOrLabel === 'string'
  const ms = isLabelFirst ? (typeof labelOrMs === 'number' ? labelOrMs : 60_000) : msOrLabel
  const label = isLabelFirst ? msOrLabel : labelOrMs
  const end = Date.now() + ms
  for (;;) {
    const val = await fn()
    if (val) return val
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await sleep(intervalMs)
  }
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

export function listenHttp(handler) {
  return new Promise((resolve, reject) => {
    const srv = createHttpServer(handler)
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      resolve({
        srv,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(() => r()))
      })
    })
  })
}

export async function apiJson(baseUrl, path, { method = 'GET', body = null, timeoutMs = 0 } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {})
  })
  const text = await res.text()
  let data = null
  let parseError = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch (err) {
      parseError = err
    }
  }
  return { status: res.status, ok: res.ok, data, text, headers: res.headers, parseError }
}

export function createPipePair({ checkDestroyed = false } = {}) {
  let a = null
  let b = null
  a = new Duplex({
    write(chunk, cb) {
      if (!checkDestroyed || !b.destroyed) b.push(chunk)
      cb(null)
    },
    final(cb) {
      if (!checkDestroyed || !b.destroyed) b.push(null)
      cb(null)
    }
  })
  b = new Duplex({
    write(chunk, cb) {
      if (!checkDestroyed || !a.destroyed) a.push(chunk)
      cb(null)
    },
    final(cb) {
      if (!checkDestroyed || !a.destroyed) a.push(null)
      cb(null)
    }
  })
  return [a, b]
}

export async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 80, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

export async function createNoisePair(t = null, { initiatorOpts, responderOpts } = {}) {
  const [rawA, rawB] = createPipePair()
  const client = new SecretStream(true, rawA, initiatorOpts)
  const server = new SecretStream(false, rawB, responderOpts)
  await Promise.all(
    [client, server].map(
      (s) =>
        new Promise((resolve, reject) => {
          s.once('open', resolve)
          s.once('error', reject)
        })
    )
  )
  if (t?.after) {
    t.after(() => {
      client.destroy()
      server.destroy()
    })
  }
  return [client, server]
}

export function mkEbmlElem(id, payload) {
  return b4a.concat([encodeId(id), encodeVintSize(payload.byteLength), payload])
}

export function makeSyntheticWebm({ codecId, trackUid, clusters }) {
  const ebml = mkEbmlElem(
    0x1a45dfa3,
    b4a.concat([mkEbmlElem(0x4286, encodeUint(1)), mkEbmlElem(0x4282, b4a.from('webm', 'ascii'))])
  )
  const info = mkEbmlElem(0x1549a966, mkEbmlElem(0x2ad7b1, encodeUint(1_000_000)))
  const trackEntry = mkEbmlElem(
    0xae,
    b4a.concat([
      mkEbmlElem(0xd7, encodeUint(1)),
      mkEbmlElem(0x73c5, encodeUint(trackUid)),
      mkEbmlElem(0x86, b4a.from(codecId, 'ascii'))
    ])
  )
  const tracks = mkEbmlElem(0x1654ae6b, trackEntry)
  const clusterBufs = clusters.map(({ time, payloadByte }) =>
    mkEbmlElem(
      0x1f43b675,
      b4a.concat([
        mkEbmlElem(0xe7, encodeUint(time)),
        mkEbmlElem(0xa3, b4a.from([0x81, 0x00, 0x00, 0x80, payloadByte, payloadByte]))
      ])
    )
  )
  let cuesLen = 32
  let cuesBuf = null
  for (let pass = 0; pass < 4 && !cuesBuf; pass++) {
    let rel = info.byteLength + tracks.byteLength + cuesLen
    const points = clusters.map(({ time }, i) => {
      const point = mkEbmlElem(
        0xbb,
        b4a.concat([
          mkEbmlElem(0xb3, encodeUint(time)),
          mkEbmlElem(
            0xb7,
            b4a.concat([mkEbmlElem(0xf7, encodeUint(1)), mkEbmlElem(0xf1, encodeUint(rel))])
          )
        ])
      )
      rel += clusterBufs[i].byteLength
      return point
    })
    const next = mkEbmlElem(0x1c53bb6b, b4a.concat(points))
    if (next.byteLength === cuesLen) cuesBuf = next
    cuesLen = next.byteLength
  }
  const segBody = b4a.concat([info, tracks, cuesBuf, ...clusterBufs])
  const seg = b4a.concat([encodeId(0x18538067), encodeVintSize(segBody.byteLength, 8), segBody])
  const full = b4a.concat([ebml, seg])
  const indexEnd =
    ebml.byteLength + 4 + 8 + info.byteLength + tracks.byteLength + cuesBuf.byteLength - 1
  return { full, indexEnd }
}

export function createFakeSwarm({ recordJoins = false } = {}) {
  const swarm = new EventEmitter()
  if (recordJoins) {
    swarm.joins = []
    swarm.join = (topic, opts) => {
      const rec = {
        topic,
        opts,
        destroyed: false,
        destroy: async () => {
          rec.destroyed = true
        }
      }
      swarm.joins.push(rec)
      return rec
    }
  } else {
    swarm.join = () => ({ destroy: async () => {} })
  }
  return swarm
}
