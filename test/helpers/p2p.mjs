import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import c from 'compact-encoding'
import Corestore from 'corestore'
import createTestnet from 'hyperdht/testnet.js'
import Hyperswarm from 'hyperswarm'
import Protomux from 'protomux'
import sodium from 'sodium-native'
import { createCastController, createReceiver } from '../../src/cast.js'
import { createDiscover } from '../../src/discover.js'
import {
  blake2bTopic,
  seedAcceptEncoding,
  seedDenyEncoding,
  seedRequestEncoding,
  unseedRequestEncoding
} from '../../src/hiverelay.js'
import { createApi } from '../../src/http.js'
import { createNode } from '../../src/index.js'
import { createMediaSessionManager } from '../../src/media-session.js'
import { createMirrorHost } from '../../src/mirror.js'
import { createPrivateGuard } from '../../src/private-overlay.js'
import { listenHttp, sendJson, until } from './common.mjs'

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

export const RELAY_DISCOVERY_TOPIC = blake2bTopic('hiverelay-discovery-v1')

export function makeTempTracker(prefix) {
  const dirs = []
  const tmp = (label = '') => {
    const dir = mkdtempSync(join(tmpdir(), label ? `${prefix}${label}-` : prefix))
    dirs.push(dir)
    return dir
  }
  const cleanup = () => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  }
  return { dirs, tmp, cleanup }
}

export const settleWrite = (write, ms) =>
  Promise.race([
    write.then(
      () => 'landed',
      (err) => err
    ),
    new Promise((resolve) => setTimeout(resolve, ms, 'still waiting'))
  ])

export async function readLocalBlob(node, op) {
  const core = node.store.get({ key: Buffer.from(op.blobs, 'hex'), active: false })
  try {
    await core.ready()
    const parts = []
    for (let i = op.blob.blockOffset; i < op.blob.blockOffset + op.blob.blockLength; i++) {
      const block = await core.get(i, { wait: false })
      if (!block) return { missingBlock: i, bytes: null }
      parts.push(block)
    }
    return { missingBlock: -1, bytes: Buffer.concat(parts) }
  } finally {
    await Promise.allSettled([core.close()])
  }
}

export async function runReplicatePass(follower, followerDir, { stallMs, totalEntries }) {
  const startedAt = Date.now()
  const mirror = await createMirrorHost({
    node: follower,
    storage: followerDir,
    acquirer: null,
    replicate: true,
    replicateMinFreeBytes: 0,
    replicateStallMs: stallMs,
    pollIntervalMs: 0
  })
  const info = await until(
    () => {
      const state = mirror.list().find((p) => p.name === 'p2p-replicate')
      return state && !state.replicating && state.totalEntries === totalEntries && state
    },
    300_000,
    'the replicate pass to end'
  )
  return { mirror, report: { ...info }, passMs: Date.now() - startedAt }
}

export async function setupCastNetwork(
  t,
  { prefix, nodeNames, receiverOpts = {}, withMedia = true, onLoad = null }
) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const testnet = await createTestnet(3)
  const nodes = []
  const open = async (name) => {
    const node = await createNode({ storage: join(dir, name), bootstrap: testnet.bootstrap })
    nodes.push(node)
    return node
  }
  const named = {}
  for (const name of nodeNames) named[name] = await open(name)
  const { sender, tv: tvNode } = named
  let load = null
  const tv = await createReceiver({
    storage: join(dir, 'tv-cast'),
    port: 0,
    lanHost: null,
    node: tvNode,
    onCommand: async (cmd) => {
      if (cmd.action === 'load') {
        load = cmd
        onLoad?.(cmd)
      }
    },
    ...receiverOpts
  })
  const cast = createCastController({
    storage: join(dir, 'sender-cast'),
    getNode: () => sender,
    getLanHost: () => null
  })
  let media = null
  if (withMedia) {
    media = createMediaSessionManager({
      getStore: () => tvNode.openStoreSession(),
      resolveBlob: tvNode.resolveBlob,
      findEntry: (key) => tvNode.findEntry(key),
      windowBytes: tvNode.blobWindowBytes
    })
    tvNode.registerMediaSessions(media)
  }
  t.after(async () => {
    if (media) await media.abortAll()
    await cast.close()
    await tv.close()
    await Promise.allSettled([...nodes].reverse().map((node) => node.close()))
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir,
    testnet,
    open,
    ...named,
    tvNode,
    tv,
    cast,
    media,
    loaded: () => load
  }
}

export async function publishAndRelayPin(origin, relay, { id, title, sizeBytes }) {
  const bytes = randomBytes(sizeBytes)
  bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0)
  await origin.publish({ id, title }, Readable.from([bytes]))
  const channel = origin.status().channel
  await relay.addSource({ key: channel, kind: 'channel', alias: 'origin' })
  const [held] = await until(async () => {
    const rows = await relay.search(id)
    return rows.length === 1 && rows
  }, 'the relay to list the film')
  await relay.pin(held.key)
  await until(
    async () => (await relay.search(id)).every((row) => row.cachedBytes >= row.size),
    'the relay to hold the film whole'
  )
  await origin.close()
  return { bytes, channel, held }
}

export async function readMediaWindow(media, mediaKey, { offset, length, timeoutMs = 20_000 }) {
  const session = await media.open({ kind: 'p2p', key: mediaKey, purpose: 'play' })
  const chunks = []
  const ac = new AbortController()
  const deadline = setTimeout(() => ac.abort(), timeoutMs)
  await media.readStream(
    { handle: session.handle, offset, length },
    (chunk) => {
      chunks.push(Buffer.from(chunk))
    },
    ac.signal
  )
  clearTimeout(deadline)
  await media.close(session.handle)
  return Buffer.concat(chunks)
}

export function makeWebpVp8x(width, height, tag = 0) {
  const buf = b4a.alloc(32)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(24, 4)
  buf.write('WEBPVP8X', 8, 'latin1')
  buf.writeUInt32LE(10, 16)
  const w1 = width - 1
  const h1 = height - 1
  buf[24] = w1 & 0xff
  buf[25] = (w1 >> 8) & 0xff
  buf[26] = (w1 >> 16) & 0xff
  buf[27] = h1 & 0xff
  buf[28] = (h1 >> 8) & 0xff
  buf[29] = (h1 >> 16) & 0xff
  buf[30] = tag & 0xff
  buf[31] = (tag >> 8) & 0xff
  return buf
}

export function makeWebpVp8l(width, height) {
  const buf = b4a.alloc(28)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(20, 4)
  buf.write('WEBPVP8L', 8, 'latin1')
  buf.writeUInt32LE(8, 16)
  buf[20] = 0x2f
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  buf.writeUInt32LE(bits >>> 0, 21)
  return buf
}

export function makeWebpVp8(width, height) {
  const buf = b4a.alloc(32)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(24, 4)
  buf.write('WEBPVP8 ', 8, 'latin1')
  buf.writeUInt32LE(12, 16)
  buf[20] = 0x10
  buf[23] = 0x9d
  buf[24] = 0x01
  buf[25] = 0x2a
  buf.writeUInt16LE(width & 0x3fff, 26)
  buf.writeUInt16LE(height & 0x3fff, 28)
  return buf
}

export function makePng(width, height, salt = 0) {
  const buf = b4a.alloc(33)
  b4a.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'latin1')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8
  buf[25] = 2
  buf[32] = salt & 0xff
  return buf
}

export function makeJpeg(width, height, salt = 0) {
  const buf = b4a.alloc(24)
  buf[0] = 0xff
  buf[1] = 0xd8
  buf[2] = 0xff
  buf[3] = 0xe0
  buf.writeUInt16BE(4, 4)
  buf[6] = salt & 0xff
  buf[7] = 0x00
  buf[8] = 0xff
  buf[9] = 0xc0
  buf.writeUInt16BE(11, 10)
  buf[12] = 8
  buf.writeUInt16BE(height, 13)
  buf.writeUInt16BE(width, 15)
  buf[17] = 3
  buf[21] = 0xff
  buf[22] = 0xd9
  return buf
}

export async function startMockRoutes(t, routes) {
  const hits = []
  const srv = await listenHttp((req, res) => {
    hits.push(req.url)
    const entry = routes[req.url]
    if (!entry) {
      res.writeHead(404, { 'content-type': 'text/html' })
      res.end('<html><body>Not Found</body></html>')
      return
    }
    res.writeHead(entry.status || 200, {
      'content-type': entry.contentType || 'application/json'
    })
    res.end(entry.body)
  })
  t.after(() => srv.close())
  return { baseUrl: srv.url, hits }
}

export async function startMockHiveRelay({
  storage,
  bootstrap,
  region = 'NA',
  availableBytes = 50 * 1024 ** 3,
  apiKey = null,
  withHttp = false,
  onHandshake = null,
  onSeedRequest = null,
  onCoreSized = null
}) {
  const store = new Corestore(storage)
  await store.ready()
  const publicKey = b4a.alloc(32)
  const secretKey = b4a.alloc(64)
  sodium.crypto_sign_keypair(publicKey, secretKey)
  const keyPair = { publicKey, secretKey }
  const pubkeyHex = b4a.toString(publicKey, 'hex')
  const swarm = new Hyperswarm({ bootstrap, keyPair })
  const seededCores = new Map()

  async function seedCore(coreKeyHex, maxStorageBytes) {
    const k = coreKeyHex.toLowerCase()
    if (seededCores.has(k)) return seededCores.get(k)
    const core = store.get({ key: b4a.from(k, 'hex') })
    await core.ready()
    swarm.join(core.discoveryKey, { server: true, client: true })
    await until(
      async () => {
        await Promise.allSettled([core.update({ wait: false })])
        return core.length > 0
      },
      30_000,
      `seedCore head sync ${k.slice(0, 12)}`
    )
    onCoreSized?.(core, maxStorageBytes)
    const range = core.download({ start: 0, end: -1 })
    const entry = { core, range, bytesStored: 0, bytesServed: 0 }
    core.on('download', (_idx, len) => {
      entry.bytesStored += len
    })
    core.on('upload', (_idx, len) => {
      entry.bytesServed += len
    })
    seededCores.set(k, entry)
    return entry
  }

  swarm.on('connection', (conn) => {
    store.replicate(conn)
    const mux = Protomux.from(conn)
    let acceptMsg
    let denyMsg
    const ch = mux.createChannel({
      protocol: 'hiverelay-seed',
      id: null,
      handshake: c.raw,
      onopen(handshake) {
        onHandshake?.(JSON.parse(b4a.toString(handshake)))
      }
    })
    ch.addMessage({
      encoding: seedRequestEncoding,
      async onmessage(msg) {
        const sendDeny = (reasonCode, detail) => {
          const sig = b4a.alloc(64)
          sodium.crypto_sign_detached(
            sig,
            b4a.concat([msg.appKey, publicKey, b4a.from(reasonCode)]),
            secretKey
          )
          denyMsg.send({
            appKey: msg.appKey,
            relayPubkey: publicKey,
            reasonCode,
            detail,
            relaySignature: sig
          })
        }
        const sendAccept = (remBytes = availableBytes) => {
          const sig = b4a.alloc(64)
          sodium.crypto_sign_detached(
            sig,
            b4a.concat([msg.appKey, publicKey, b4a.from(region)]),
            secretKey
          )
          acceptMsg.send({
            appKey: msg.appKey,
            relayPubkey: publicKey,
            region,
            availableStorageBytes: remBytes,
            relaySignature: sig
          })
        }
        await onSeedRequest(msg, {
          store,
          swarm,
          seededCores,
          seedCore,
          sendAccept,
          sendDeny
        })
      }
    })
    acceptMsg = ch.addMessage({ encoding: seedAcceptEncoding })
    ch.addMessage({ encoding: unseedRequestEncoding })
    denyMsg = ch.addMessage({ encoding: seedDenyEncoding })
    ch.open(b4a.from('{"major":1,"minor":0}'))
  })

  swarm.join(RELAY_DISCOVERY_TOPIC, { server: true, client: false })
  await swarm.flush()

  let httpSrv = null
  if (withHttp) {
    httpSrv = await listenHttp(async (req, res) => {
      if (
        req.method === 'GET' &&
        (req.url === '/.well-known/hiverelay.json' || req.url === '/api/capabilities')
      ) {
        return sendJson(res, { schemaVersion: 1, pubkey: pubkeyHex, version: '0.24.4', region })
      }
      if (req.method === 'GET' && req.url === '/status') {
        return sendJson(res, { running: true, publicKey: pubkeyHex, region })
      }
      if (req.method === 'POST' && req.url === '/seed-core') {
        if (apiKey && req.headers.authorization !== `Bearer ${apiKey}`) {
          return sendJson(res, { error: 'Unauthorized — API key required for /seed-core' }, 401)
        }
        const chunks = []
        for await (const ch of req) chunks.push(ch)
        const body = JSON.parse(b4a.toString(b4a.concat(chunks)))
        if (!Number.isSafeInteger(body.maxStorageBytes) || body.maxStorageBytes <= 0) {
          return sendJson(res, { error: 'maxStorageBytes must be a positive safe integer' }, 400)
        }
        try {
          const entry = await seedCore(body.coreKey, body.maxStorageBytes)
          return sendJson(res, { ok: true, coreKey: body.coreKey, length: entry.core.length })
        } catch (err) {
          return sendJson(res, { error: err.message }, 503)
        }
      }
      sendJson(res, { error: 'not found' }, 404)
    })
  }

  async function allFullyDownloaded(keys) {
    for (const k of keys) {
      const e = seededCores.get(k)
      if (!e || e.core.length === 0 || !(await e.core.has(0, e.core.length))) return false
    }
    return true
  }

  let closed = false
  async function close() {
    if (closed) return
    closed = true
    if (httpSrv) await httpSrv.close()
    for (const e of seededCores.values()) {
      e.range?.destroy?.()
      await Promise.allSettled([e.core.close()])
    }
    await swarm.destroy({ force: true })
    await store.close()
  }

  return {
    url: httpSrv?.url || '',
    pubkey: pubkeyHex,
    seededCores,
    allFullyDownloaded,
    close
  }
}

export function makeFakeYoutube(
  calls,
  {
    videoId = 'AbCdEfGh123',
    title = 'Video',
    lengthSeconds = '60',
    shortDescription,
    extraPlayer = {},
    onOther
  } = {}
) {
  return async (url) => {
    calls.push(url)
    if (url.includes('/youtubei/v1/player')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: {
              videoId,
              title,
              author: 'Creator',
              lengthSeconds,
              ...(shortDescription ? { shortDescription } : {})
            },
            streamingData: {
              formats: [
                {
                  itag: 18,
                  height: 360,
                  url: 'https://cdn.example/v.mp4',
                  contentLength: '100',
                  mimeType: 'video/mp4'
                }
              ]
            },
            ...extraPlayer
          })
        )
      }
    }
    if (url.includes('/youtubei/v1/next'))
      return { status: 200, headers: { 'content-type': 'application/json' }, body: b4a.from('{}') }
    const handled = onOther?.(url)
    if (handled) return handled
    return { status: 404, headers: {}, body: b4a.alloc(0) }
  }
}

export function createTempDiscover(t, prefix, fetchBytes, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return createDiscover({ storage: dir, fetchBytes, allowPrivateUrls: true, ...extra })
}

export async function serveDiscoverApi(t, state) {
  const srv = await listenHttp(createApi({ node: null, fallbackStatus: { peers: 0 }, ...state }))
  t.after(() => srv.close())
  const postWatch = (body) =>
    fetch(`${srv.url}/v1/discover/watch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => r.json())
  return { base: srv.url, postWatch }
}

export async function createPrivateGuardTestnet(t, { testnetSize = 4, guardCount = 2 } = {}) {
  const testnet = await createTestnet(testnetSize)
  const guards = []
  const nodes = []
  t.after(async () => {
    await Promise.allSettled(nodes.map((n) => n.close()))
    await Promise.allSettled(guards.map((g) => g.close()))
    await testnet.destroy()
  })
  for (let i = 0; i < guardCount; i++)
    guards.push(await createPrivateGuard({ host: '127.0.0.1', bootstrap: testnet.bootstrap }))
  const addNode = async (opts) => {
    const node = await createNode({
      bootstrap: testnet.bootstrap,
      privateRouting: true,
      ...opts
    })
    nodes.push(node)
    return node
  }
  return { testnet, guards, nodes, addNode }
}
