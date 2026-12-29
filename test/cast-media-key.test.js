import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import { get } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import createTestnet from 'hyperdht/testnet.js'
import * as castModule from '../src/cast.js'
import { createNode } from '../src/index.js'
import { createMediaSessionManager } from '../src/media-session.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const { createCastController, createReceiver } = castModule
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const MiB = 1024 * 1024

// A sender casts `bytes` to a TV node; the TV's media sessions are wired as worklet/worker.js wires them.
async function castToTv(t, bytes, { windowBytes, title = 'Direct Cast' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-media-key-'))
  const testnet = await createTestnet(3)
  const sender = await createNode({ storage: join(dir, 'sender'), bootstrap: testnet.bootstrap })
  const tvNode = await createNode({ storage: join(dir, 'tv'), bootstrap: testnet.bootstrap })
  let load = null
  const tv = await createReceiver({
    storage: join(dir, 'tv-cast'),
    port: 0,
    lanHost: null,
    node: tvNode,
    onCommand: async (cmd) => {
      if (cmd.action === 'load') load = cmd
    }
  })
  const cast = createCastController({
    storage: join(dir, 'sender-cast'),
    getNode: () => sender,
    getLanHost: () => null
  })
  const media = createMediaSessionManager({
    getStore: () => tvNode.openStoreSession(),
    resolveBlob: tvNode.resolveBlob,
    findEntry: (key) => tvNode.findEntry(key),
    windowBytes: windowBytes ?? tvNode.blobWindowBytes
  })
  tvNode.registerMediaSessions(media)
  t.after(async () => {
    await media.abortAll()
    await cast.close()
    await tv.close()
    await tvNode.close()
    await sender.close()
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })

  const published = await sender.publish({ id: 'imdb:tt0088763', title }, Readable.from([bytes]))
  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  await cast.castPlay({ receiverId: paired.id, key: published.key, startPositionMs: 2500 })

  assert.equal(load?.mode, 'p2p')
  assert.ok(load.mediaKey, 'the load names the key the TV node resolves the film by')
  assert.notEqual(load.mediaKey, published.key, "the TV's key, not the sender's")
  return { tv, tvNode, media, load }
}

async function read(media, handle, offset, length) {
  const chunks = []
  await media.readStream({ handle, offset, length }, (chunk) => {
    chunks.push(Buffer.from(chunk))
  })
  return Buffer.concat(chunks)
}

test('a cast load names a key the TV reads the film by over its media session, as it reads its library', async (t) => {
  const bytes = randomBytes(MiB + 77)
  const { tvNode, media, load } = await castToTv(t, bytes)

  const opened = await media.open({ kind: 'p2p', key: load.mediaKey, purpose: 'play' })
  assert.equal(opened.size, bytes.length)
  assert.equal(sha256(await read(media, opened.handle, 0, opened.size)), sha256(bytes))
  // The cast's read-ahead and trimming follow this byte when no HTTP reader is open.
  assert.ok([...tvNode.streamProgress().values()].includes(bytes.length))
  await media.close(opened.handle)
})

// The sender's 'cast load link:' line for one cast.
async function castLogLine(t, opts) {
  const lines = []
  const original = console.info
  console.info = (...args) => lines.push(args.join(' '))
  t.after(() => (console.info = original))
  const { load } = await castToTv(t, randomBytes(MiB), opts)
  console.info = original
  const line = lines.find((l) => l.startsWith('cast load link:'))
  assert.ok(line, `no cast load link line in ${JSON.stringify(lines)}`)
  return { line, load }
}

test("a cast load logs its link's kind, key prefix and parameter names, never a key", async (t) => {
  const { line, load } = await castLogLine(t)
  assert.match(line, /^cast load link: watch [0-9a-f]{8}… params=id,title,/)
  assert.doesNotMatch(line, /[0-9a-f]{32}/, 'no key, source or peer in the log')
  assert.ok(!line.includes(load.mediaKey))
})

test('a film whose title is too long for the wire logs a link that keeps its channel', async (t) => {
  // 220 CJK characters encode to 1980 bytes of the link. The sender cuts the title to fit the wire's 2048, so the
  // channel source and kind go out and the wire cuts nothing.
  const { line } = await castLogLine(t, { title: '鉄'.repeat(220) })
  assert.match(line, /^cast load link: watch [0-9a-f]{8}… params=id,title,sha256,source,kind$/)
})

test('the logged link tells a channel source from relay peer hints, and a stream from both', () => {
  const { describeCastLink } = castModule
  assert.equal(typeof describeCastLink, 'function', 'src/cast.js exports describeCastLink')
  const key = 'ab'.repeat(32)
  const peer = 'cd'.repeat(32)
  assert.equal(
    describeCastLink(`peartube://watch/${key}:0:2:0:9?id=x&title=y&source=${peer}&kind=channel`),
    'watch abababab… params=id,title,source,kind'
  )
  assert.equal(
    describeCastLink(`peartube://watch/${key}:0:2:0:9?id=x&title=y&peers=${peer},${key}`),
    'watch abababab… params=id,title,peers(2)'
  )
  assert.equal(describeCastLink('http://10.0.0.5:8174/v1/blob?key=secret'), 'http stream')
})

test('a cast read over the media session downloads one window ahead, never to the end of the film', async (t) => {
  const bytes = randomBytes(32 * MiB)
  const { tv, media, load } = await castToTv(t, bytes, { windowBytes: 2 * MiB })
  // An hour-long film: the cast's own read-ahead is a few seconds of it, well under a MiB.
  tv.reportState({ playing: true, buffering: false, positionMs: 0, durationMs: 3_600_000 })

  const opened = await media.open({ kind: 'p2p', key: load.mediaKey, purpose: 'play' })
  // As IpcByteSource reads: one stream to the end of the film, which the player stops taking after its first MiB.
  const ac = new AbortController()
  let got = 0
  let release = null
  const held = new Promise((resolve) => {
    release = resolve
  })
  const reading = media.readStream(
    { handle: opened.handle, offset: 0, length: opened.size },
    async (chunk) => {
      got += chunk.byteLength
      if (got >= MiB) await held
    },
    ac.signal
  )
  while (got < MiB) await new Promise((resolve) => setTimeout(resolve, 50))
  // Several read-ahead and stats ticks (1 s each): a download to the end takes well under a second here.
  await new Promise((resolve) => setTimeout(resolve, 4000))
  const cached = tv.state().cachedBytes
  ac.abort()
  release()
  await reading
  assert.ok(cached >= MiB, `the read bytes are cached (${cached})`)
  assert.ok(
    cached <= 16 * MiB,
    `the TV holds about one window of a 32 MiB film, not all of it (${cached})`
  )
  await media.close(opened.handle)
})

test(
  'a cast whose player overlaps two requests is trimmed behind the earlier one',
  { timeout: 180_000 },
  async (t) => {
    const block = BLOB_BLOCK_SIZE
    const blocks = 256
    const { tvNode, media, load } = await castToTv(t, randomBytes(blocks * block))
    // The whole film is on the TV before its disk runs short.
    const { handle } = await media.open({ kind: 'p2p', key: load.mediaKey, purpose: 'play' })
    await media.readStream({ handle, offset: 0, length: blocks * block }, () => true)
    const [hex] = tvNode.streamProgress().keys()
    await media.close(handle)
    const core = tvNode.store.get({ key: Buffer.from(hex, 'hex'), active: false })
    await core.ready()
    t.after(() => core.close())
    assert.equal(await core.count(0, blocks), blocks)

    const requests = []
    t.after(() => requests.forEach((req) => req.destroy()))
    for (const first of [160, 250]) {
      const headers = { range: `bytes=${first * block}-` }
      const req = get(load.streamUrl, { headers })
      requests.push(req)
      const [res] = await once(req, 'response')
      assert.equal(res.statusCode, 206)
      res.pause()
    }
    t.mock.method(fs, 'statfsSync', () => ({ bavail: 900 * MiB, bsize: 1 }))
    syncBuiltinESMExports()
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    })
    const now = Date.now
    let skew = 0
    t.mock.method(Date, 'now', () => now() + skew)
    const end = now() + 20_000
    while ((await core.count(0, blocks)) === blocks && now() < end) {
      await sleep(500)
      skew += 5000
    }
    assert.ok(
      (await core.count(0, blocks)) < blocks,
      'two requests of one player do not stop the trim'
    )
    await sleep(3000)
    assert.equal(
      await core.count(80, blocks),
      blocks - 80,
      'what the earlier request may still need'
    )
  }
)
