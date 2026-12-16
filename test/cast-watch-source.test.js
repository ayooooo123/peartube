import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import createTestnet from 'hyperdht/testnet.js'
import { createCastController, createReceiver } from '../src/cast.js'
import { createNode } from '../src/index.js'
import { createMediaSessionManager } from '../src/media-session.js'
import { parseUri } from '../src/protocol.js'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const MiB = 1024 * 1024
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ID = 'imdb:tt0371746'

async function until(fn, label, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`)
    await sleep(250)
  }
}

// The sender follows the channel and also opened the film's watch link, which names that channel, so its catalog lists
// the film twice: under the channel and under `watch/`. The player casts the `watch/` key it plays. Only a relay that
// follows the channel holds the film, and it does not announce the film itself, so the TV finds it only through the
// channel the cast link names.
test('a cast of a watch key names the channel the sender opened it from', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-watch-source-'))
  const testnet = await createTestnet(3)
  const open = (name) => createNode({ storage: join(dir, name), bootstrap: testnet.bootstrap })
  const origin = await open('origin')
  const relay = await open('relay')
  const sender = await open('sender')
  const tvNode = await open('tv')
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
    windowBytes: tvNode.blobWindowBytes
  })
  tvNode.registerMediaSessions(media)
  t.after(async () => {
    await media.abortAll()
    await cast.close()
    await tv.close()
    for (const node of [tvNode, sender, relay, origin]) await node.close().catch(() => {})
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })

  const bytes = randomBytes(12 * MiB)
  bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0)
  await origin.publish({ id: ID, title: 'Watch Source Cast' }, Readable.from([bytes]))
  const channel = origin.status().channel
  await relay.addSource({ key: channel, kind: 'channel', alias: 'origin' })
  const [held] = await until(async () => {
    const rows = await relay.search(ID)
    return rows.length === 1 && rows
  }, 'the relay to list the film')
  await relay.pin(held.key)
  await until(
    async () => (await relay.search(ID)).every((row) => row.cachedBytes >= row.size),
    'the relay to hold the film whole'
  )
  await origin.close()

  await sender.addSource({ key: channel, kind: 'channel', alias: 'origin' })
  const [listed] = await until(async () => {
    const rows = await sender.search(ID)
    return rows.length === 1 && rows
  }, 'the sender to list the film')
  assert.equal(parseUri(listed.magnetUrl).sourceKey, channel)
  const opened = await sender.openUri(listed.magnetUrl)
  assert.match(opened.entry.key, /^watch\//)

  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  await cast.castPlay({ receiverId: paired.id, key: opened.entry.key })
  assert.ok(load?.mediaKey, 'the TV took the cast')

  const session = await media.open({ kind: 'p2p', key: load.mediaKey, purpose: 'play' })
  const offset = 6 * MiB
  const chunks = []
  const ac = new AbortController()
  const deadline = setTimeout(() => ac.abort(), 20_000)
  await media.readStream(
    { handle: session.handle, offset, length: MiB },
    (chunk) => {
      chunks.push(Buffer.from(chunk))
    },
    ac.signal
  )
  clearTimeout(deadline)
  await media.close(session.handle)
  const got = Buffer.concat(chunks)
  assert.equal(got.length, MiB, 'the TV read the middle of the film within 20 s')
  assert.equal(sha256(got), sha256(bytes.subarray(offset, offset + MiB)))
})

// Channel A lists the film twice (two uploads, two cores) and channel B once. A cast of A's key keeps all three copies
// in the sender's failover group, so the sender can still read B's copy when A's go.
test('a cast keeps every copy of the file in the failover group', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-failover-'))
  const testnet = await createTestnet(3)
  const open = (name) => createNode({ storage: join(dir, name), bootstrap: testnet.bootstrap })
  const a = await open('a')
  const b = await open('b')
  const sender = await open('sender')
  const tvNode = await open('tv')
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
  t.after(async () => {
    await cast.close()
    await tv.close()
    for (const node of [tvNode, sender, b, a]) await node.close().catch(() => {})
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })

  const bytes = randomBytes(2 * MiB)
  bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0)
  const meta = { id: ID, title: 'Failover Cast' }
  const a1 = await a.publish(meta, Readable.from([bytes]))
  const a2 = await a.publish(meta, Readable.from([bytes]))
  const b1 = await b.publish(meta, Readable.from([bytes]))
  assert.equal(new Set([a1.blobs, a2.blobs, b1.blobs]).size, 3, 'three uploads are three cores')
  const chanA = a.status().channel
  await sender.addSource({ key: chanA, kind: 'channel', alias: 'a' })
  await sender.addSource({ key: b.status().channel, kind: 'channel', alias: 'b' })
  const key = `channel:${chanA}/${a1.key}`
  const otherCopies = async () => sender.entryHealth(await sender.findEntry(key)).otherCopies
  await until(async () => {
    await sender.search(ID)
    return (await otherCopies()) === 2
  }, 'the sender to group the three copies')

  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  await cast.castPlay({ receiverId: paired.id, key })
  assert.ok(load?.mediaKey, 'the TV took the cast')
  assert.equal(await otherCopies(), 2, "the sender keeps B's copy to fail over to")
})
