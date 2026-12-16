import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import b4a from 'b4a'
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hyperblobs from 'hyperblobs'
import { Duplex } from 'streamx'
import { createNode } from '../src/index.js'
import * as peerApiMod from '../src/peer-api.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

async function loadModule(relPath) {
  const full = join(ROOT, relPath)
  assert.ok(existsSync(full), `expected ${relPath} to exist`)
  return import(pathToFileURL(full).href)
}

function createPipePair() {
  let a = null
  let b = null
  a = new Duplex({
    write(chunk, cb) {
      b.push(chunk)
      cb(null)
    },
    final(cb) {
      b.push(null)
      cb(null)
    }
  })
  b = new Duplex({
    write(chunk, cb) {
      a.push(chunk)
      cb(null)
    },
    final(cb) {
      a.push(null)
      cb(null)
    }
  })
  return [a, b]
}

test('isBinaryRpcHeader distinguishes bare-rpc framing from NDJSON text', async () => {
  const { isBinaryRpcHeader } = await loadModule('worklet/hrpc-server.js')
  const rpcHdr = b4a.from([0x10, 0x00, 0x00, 0x00])
  const jsonHdr = b4a.from('{"id":1}')
  assert.equal(isBinaryRpcHeader(rpcHdr), true)
  assert.equal(isBinaryRpcHeader(jsonHdr), false)
  assert.equal(isBinaryRpcHeader(b4a.from([1, 2, 3])), false)
})

test('protocol bridge auto-detects HRPC and serves all 8 commands including streaming cancel', async (t) => {
  const { default: HRPC } = await loadModule('spec/ipc-hrpc/index.js')
  const { blobSpecEncoding, createMediaSessionManager } = await loadModule('src/media-session.js')
  const { createPeerCommands } = await loadModule('src/peer-commands.js')
  const { createProtocolBridge } = await loadModule('worklet/hrpc-server.js')
  const dir = mkdtempSync(join(tmpdir(), 'peartube-worker-hrpc-'))
  const store = new Corestore(dir)
  t.after(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const core = store.get({ name: 'hrpc-video' })
  await core.ready()
  const blobs = new Hyperblobs(core, { blockSize: BLOB_BLOCK_SIZE })
  const payload = b4a.alloc(400_000)
  payload[0] = 0x1a
  payload[1] = 0x45
  payload[2] = 0xdf
  payload[3] = 0xa3
  for (let i = 4; i < payload.byteLength; i++) payload[i] = (i * 13 + 5) & 0xff
  const blob = await blobs.put(payload)
  const hex = b4a.toString(core.key, 'hex')
  const blobSpec = c.encode(blobSpecEncoding, blob)

  const mediaSessions = createMediaSessionManager({
    getStore: () => store.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: false })
  })
  t.after(async () => {
    await mediaSessions.abortAll()
  })

  const artHex = 'c'.repeat(64)
  const artBytes = b4a.from([0x52, 0x49, 0x46, 0x46, 0xde, 0xad, 0xbe, 0xef])
  const peerState = {
    settings: { view: () => ({ replicate: false, cacheMaxGb: 4 }) },
    node: {
      meta: {
        getCard: async (id) =>
          ({
            'imdb:tt0133093': { id, posterHash: artHex },
            'imdb:tt0000002': { id, posterHash: 'd'.repeat(64) }
          })[id] || null,
        getArt: async (id) =>
          id === artHex || id === 'd'.repeat(64) ? { mime: 'image/webp', bytes: artBytes } : null,
        getLocalCard: async (id) => peerState.node.meta.getCard(id),
        // Bytes for tt0000002's poster exist only on peers, never on this device.
        getLocalArt: async (id) => (id === artHex ? { mime: 'image/webp', bytes: artBytes } : null)
      }
    },
    mirror: {
      searchSources: async (params, onPart) => {
        onPart({ source: 'soulseek', items: [{ title: params.query }] })
        return {
          query: params.query,
          sources: ['soulseek'],
          bySource: {},
          truncated: false,
          errors: []
        }
      }
    }
  }
  const peerCommands = createPeerCommands(() => peerState)

  const receivedHostEvents = []
  const [clientEnd, serverEnd] = createPipePair()
  const bridge = createProtocolBridge(serverEnd, {
    workerMethods: {
      ping: async ({ n = 0 } = {}) => ({ pong: n + 1 })
    },
    getPeerCommands: () => peerCommands,
    getMediaSessions: () => mediaSessions,
    onHostEvent: (msg) => receivedHostEvents.push(msg)
  })

  // Queue an unsolicited worker event BEFORE the host sends its first HRPC frame.
  bridge.send({ event: 'update', early: true })
  assert.equal(bridge.getMode(), null)

  const client = new HRPC(clientEnd)
  const receivedWorkerEvents = []
  client.onWorkerEvent((msg) => {
    receivedWorkerEvents.push({ name: msg.name, payload: JSON.parse(msg.payloadJson) })
  })

  // 1. controlCall -> workerMethods
  const pingRes = await client.controlCall({
    method: 'ping',
    paramsJson: JSON.stringify({ n: 41 })
  })
  assert.equal(bridge.getMode(), 'hrpc')
  assert.deepEqual(JSON.parse(pingRes.resultJson), { pong: 42 })

  // 2. controlCall -> peerCommands
  const settingsRes = await client.controlCall({ method: 'settings.get', paramsJson: '{}' })
  assert.deepEqual(JSON.parse(settingsRes.resultJson), { replicate: false, cacheMaxGb: 4 })

  // 3. mediaOpen + mediaRead full range
  const opened = await client.mediaOpen({
    kind: 'p2p',
    key: 'HRPC Clip',
    blobs: hex,
    blobSpec,
    purpose: 'play'
  })
  assert.equal(opened.size, payload.byteLength)
  assert.equal(opened.ext, 'mkv')

  const readStream = client.mediaRead({ handle: opened.handle, offset: 100, length: 180_000 })
  const readChunks = []
  for await (const chunk of readStream) readChunks.push(b4a.from(chunk))
  const assembled = b4a.concat(readChunks)
  assert.equal(assembled.byteLength, 180_000)
  assert.ok(b4a.equals(assembled, payload.subarray(100, 180_100)))

  // 4. mediaRead mid-stream cancel (bare-rpc CANCEL = 4)
  const cancelStream = client.mediaRead({
    handle: opened.handle,
    offset: 0,
    length: payload.byteLength
  })
  let cancelBytes = 0
  await new Promise((resolve) => {
    cancelStream.on('data', (chunk) => {
      cancelBytes += chunk.byteLength
      cancelStream.destroy()
    })
    cancelStream.once('close', resolve)
    cancelStream.once('error', resolve)
  })
  assert.ok(cancelBytes > 0 && cancelBytes < payload.byteLength)

  // 5. mediaClose
  const closed = await client.mediaClose({ handle: opened.handle })
  assert.deepEqual(closed, { ok: true })

  // 6. artGet
  const art = await client.artGet({ kind: 'p2p', id: artHex, provider: '' })
  assert.equal(art.found, true)
  assert.equal(art.mime, 'image/webp')
  assert.ok(b4a.equals(art.bytes, artBytes))

  // 6b. artGet by IMDb title: local P2P bytes when this device holds them; a miss tells the app to use clearnet.
  const titleArt = await client.artGet({ kind: 'poster', id: 'tt0133093', provider: '' })
  assert.equal(titleArt.found, true)
  assert.equal(titleArt.etag, `"${artHex}"`)
  assert.ok(b4a.equals(titleArt.bytes, artBytes))
  const missingTitleArt = await client.artGet({ kind: 'poster', id: 'tt0000002', provider: '' })
  assert.equal(missingTitleArt.found, false)
  // The app passes the hash it already knows as `<tt>:<hash>`. It loads from this device even when the title's
  // card is only on peers.
  const hintedTitleArt = await client.artGet({
    kind: 'poster',
    id: `tt0000003:${artHex}`,
    provider: ''
  })
  assert.equal(hintedTitleArt.found, true)
  assert.equal(hintedTitleArt.etag, `"${artHex}"`)

  // 7. controlStream (search.sources)
  const searchStream = client.controlStream({
    method: 'search.sources',
    paramsJson: JSON.stringify({ query: 'toxicity' })
  })
  const searchFrames = []
  for await (const raw of searchStream) {
    searchFrames.push(JSON.parse(b4a.toString(raw)))
  }
  assert.equal(searchFrames.length, 2)
  assert.equal(searchFrames[0].event, 'source')
  assert.equal(searchFrames[1].event, 'done')

  // 8. hostEvent + workerEvent (including early buffered event)
  client.hostEvent({ name: 'bonjour', payloadJson: JSON.stringify({ added: 1 }) })
  bridge.send({ event: 'cast', ready: true })
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(receivedHostEvents.length, 1)
  assert.deepEqual(receivedHostEvents[0], { event: 'bonjour', added: 1 })
  assert.ok(receivedWorkerEvents.some((e) => e.name === 'update' && e.payload.early === true))
  assert.ok(receivedWorkerEvents.some((e) => e.name === 'cast' && e.payload.ready === true))
})

test('protocol bridge preserves legacy NDJSON mode for unmigrated hosts', async () => {
  const { createProtocolBridge } = await loadModule('worklet/hrpc-server.js')
  const [clientEnd, serverEnd] = createPipePair()
  const hostEvents = []
  const bridge = createProtocolBridge(serverEnd, {
    workerMethods: {
      echo: async ({ value }) => ({ echoed: value })
    },
    getPeerCommands: () => null,
    getMediaSessions: () => null,
    onHostEvent: (msg) => hostEvents.push(msg)
  })

  bridge.send({ event: 'update', queued: true })

  const lines = []
  let buf = ''
  clientEnd.on('data', (chunk) => {
    buf += b4a.toString(chunk)
    for (let idx = buf.indexOf('\n'); idx !== -1; idx = buf.indexOf('\n')) {
      lines.push(JSON.parse(buf.slice(0, idx)))
      buf = buf.slice(idx + 1)
    }
  })

  clientEnd.write(
    b4a.from(JSON.stringify({ id: 7, method: 'echo', params: { value: 'ok' } }) + '\n')
  )
  clientEnd.write(b4a.from(JSON.stringify({ event: 'bonjour', host: 'tv.local' }) + '\n'))
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(bridge.getMode(), 'ndjson')
  assert.ok(lines.some((m) => m.event === 'update' && m.queued === true))
  assert.ok(lines.some((m) => m.id === 7 && m.result?.echoed === 'ok'))
  assert.deepEqual(hostEvents, [{ event: 'bonjour', host: 'tv.local' }])
})

test('peerCommands lazily invokes ensureHttpBridge only for proxy stream paths and chromecast.play', async () => {
  const { createPeerCommands } = await loadModule('src/peer-commands.js')
  let bridgeCalls = []
  const peerState = {
    settings: { view: () => ({ cacheMaxGb: 4 }) },
    discover: {
      watch: async () => ({
        title: 'Demo',
        streamUrl: '/v1/discover/stream/tok123',
        qualities: [{ label: '1080p', streamUrl: '/v1/discover/stream/tok123-1080' }]
      })
    },
    external: {
      resolveCandidate: async () => ({
        streamUrl: '/v1/external/stream/ext456',
        filename: 'movie.mkv'
      })
    },
    chromecast: {
      play: async (params) => ({ ok: true, receivedPort: params.apiPort, receivedUrl: params.url })
    }
  }
  const commands = createPeerCommands(() => peerState, {
    ensureHttpBridge: async (opts) => {
      bridgeCalls.push(opts)
      return { url: 'http://127.0.0.1:49999', port: 49999 }
    }
  })

  // Plain control call does not bind an HTTP bridge.
  await commands.dispatchControl('settings.get', {})
  assert.equal(bridgeCalls.length, 0)

  // discover.watch returning relative /v1/discover/stream/* qualifies URLs via lazy bridge.
  const watched = await commands.dispatchControl('discover.watch', { url: 'https://example.com' })
  assert.equal(bridgeCalls.length, 1)
  assert.deepEqual(bridgeCalls[0], { bindAll: false, needBlobServer: false })
  assert.equal(watched.streamUrl, 'http://127.0.0.1:49999/v1/discover/stream/tok123')
  assert.equal(
    watched.qualities[0].streamUrl,
    'http://127.0.0.1:49999/v1/discover/stream/tok123-1080'
  )

  // external.resolve qualifies /v1/external/stream/*.
  const resolved = await commands.dispatchControl('external.resolve', { candidateId: 'c1' })
  assert.equal(resolved.streamUrl, 'http://127.0.0.1:49999/v1/external/stream/ext456')

  // chromecast.play requests bindAll + blob server and rewrites virtual IPC URLs.
  const castRes = await commands.dispatchControl('chromecast.play', {
    key: 'imdb:tt123',
    url: 'http://peartube.ipc/v1/blob?key=abc'
  })
  assert.deepEqual(bridgeCalls.at(-1), { bindAll: true, needBlobServer: true })
  assert.equal(castRes.receivedPort, 49999)
  assert.equal(castRes.receivedUrl, 'http://127.0.0.1:49999/v1/blob?key=abc')
})

test('peerCommands settings.update saves a Soulseek account and applies the changed keys like PUT /v1/settings', async (t) => {
  const { createPeerCommands } = await loadModule('src/peer-commands.js')
  const { createSettings } = await loadModule('src/settings.js')
  const dir = mkdtempSync(join(tmpdir(), 'peartube-settings-rpc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const applied = []
  let failApply = false
  const peerState = {
    settings: createSettings(dir, {}),
    applySettings: async (changed) => {
      applied.push(changed)
      if (failApply) throw new Error('reopen failed')
    }
  }
  const commands = createPeerCommands(() => peerState)
  const update = (params) =>
    commands.dispatchControl('settings.update', params).catch((err) => ({ error: err.message }))

  const res = await update({ slskUser: 'listener', slskPass: 'hunter22', slskShare: true })
  assert.equal(res.error, undefined, 'saving the account answers without an error')
  // Sharing is read at start; the phone tells the user a restart applies it.
  assert.ok(res.restartNeeded.includes('slskShare'), 'a sharing change waits for a restart')
  assert.deepEqual(res.changed.toSorted(), ['slskPass', 'slskShare', 'slskUser'])
  assert.deepEqual(
    applied.map((keys) => keys.toSorted()),
    [['slskPass', 'slskShare', 'slskUser']]
  )
  assert.equal(res.warning, undefined)
  assert.equal(peerState.settings.get('slskUser'), 'listener')

  // Saving the same account again changes nothing and applies nothing.
  const again = await update({ slskUser: 'listener' })
  assert.deepEqual(again.changed, [])
  assert.equal(applied.length, 1)

  // A failed apply keeps the saved value and comes back as a warning, not an error.
  failApply = true
  const warned = await update({ slskUser: 'other' })
  assert.deepEqual(warned.changed, ['slskUser'])
  assert.equal(warned.warning, 'reopen failed')
  assert.equal(peerState.settings.get('slskUser'), 'other')
})

test('createNode(streamServer: false) + openPeerApi(listen: false) binds zero TCP ports until ensureHttpBridge', async (t) => {
  const { openPeerApi, VIRTUAL_IPC_API_URL } = peerApiMod
  assert.ok(VIRTUAL_IPC_API_URL, 'expected VIRTUAL_IPC_API_URL export')
  const dir = mkdtempSync(join(tmpdir(), 'peartube-zero-ports-'))
  const node = await createNode({
    storage: dir,
    bootstrap: ['127.0.0.1:9'],
    worklet: true,
    streamServer: false
  })
  const peerApi = await openPeerApi({
    node,
    storage: dir,
    listen: false
  })
  t.after(async () => {
    await peerApi.close()
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  })

  assert.equal(node.blobServer, null)
  assert.equal(peerApi.server, null)
  assert.equal(peerApi.url, VIRTUAL_IPC_API_URL)

  const bridge = await peerApi.ensureHttpBridge({ bindAll: false, needBlobServer: true })
  assert.ok(bridge.port > 0)
  assert.equal(bridge.url, `http://127.0.0.1:${bridge.port}`)
  assert.ok(node.blobServer && node.blobServer.port > 0)
  assert.ok(peerApi.server && peerApi.server.address()?.port === bridge.port)
})
