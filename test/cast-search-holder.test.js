import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createCastController, createReceiver } from '../src/cast.js'
import { createNode } from '../src/index.js'
import { createMediaSessionManager } from '../src/media-session.js'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const MiB = 1024 * 1024
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ID = 'imdb:tt0371746'
const TITLE = 'Search Holder Cast'

async function until(fn, label, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`)
    await sleep(250)
  }
}

// Only a relay that follows the film's channel holds the film, and it answers global search; it does not announce the
// film itself, so the TV can find it only through the cast link. The sender found the film with global search, so
// its link names no channel.
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-search-holder-'))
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
  await origin.publish({ id: ID, title: TITLE }, Readable.from([bytes]))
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
  relay.serveSearch({ isMedia: () => true })

  const relayConns = () =>
    [...tvNode.swarm.connections].filter(
      (conn) => !conn.destroyed && b4a.toString(conn.remotePublicKey, 'hex') === relay.peerKey
    )

  async function castHit() {
    const hit = await until(
      async () => (await sender.searchGlobal({ query: TITLE })).find((row) => row.title === TITLE),
      'the sender to find the film'
    )
    const opened = await sender.openUri(hit.magnetUrl)
    const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
    await cast.castPlay({ receiverId: paired.id, key: opened.entry.key })
    assert.ok(load?.mediaKey, 'the TV took the cast')
  }

  // The TV reads the middle 1 MiB of the film within 20 s.
  async function readMiddle() {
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
  }

  return { relay, tvNode, cast, castHit, readMiddle, relayConns }
}

test('a cast of a global-search hit reads from the relay that answered it, and stop closes that connection', async (t) => {
  const { cast, castHit, readMiddle, relayConns } = await setup(t)
  await castHit()
  await readMiddle()
  assert.ok(relayConns().length > 0, 'the TV reads the film over a connection to the relay')
  await cast.castControl({ action: 'stop' })
  await until(() => relayConns().length === 0, 'the TV to close the connection it made', 10_000)
})

test('the relay a cast link names can read nothing else from the TV', async (t) => {
  const { relay, tvNode, castHit, readMiddle, relayConns } = await setup(t)
  // A file on the TV that it announces to no one.
  const other = await tvNode.put(
    { id: 'imdb:tt0000001', title: 'Not For The Relay' },
    Readable.from([randomBytes(MiB)])
  )
  await castHit()
  await readMiddle()
  const [conn] = relayConns()
  const peerConn = [...relay.swarm.connections].find(
    (c) => b4a.toString(c.remotePublicKey, 'hex') === tvNode.peerKey
  )
  assert.ok(conn && peerConn, 'the TV and the relay are connected')
  const core = relay.openStoreSession().get({ key: b4a.from(other.blobs, 'hex') })
  await core.ready()
  core.replicate(peerConn)
  await assert.rejects(
    core.get(0, { timeout: 5000 }),
    'the TV sends the relay no block of another core'
  )
  await core.close()
})

test('a cast reads from a relay that keeps its connection with the TV to search', async (t) => {
  const { relay, tvNode, castHit, readMiddle, relayConns } = await setup(t)
  // The TV searched first and found another film, so the relay keeps their connection to search, and grants on it
  // the core of that film alone.
  await relay.publish(
    { id: 'imdb:tt0000002', title: 'Another Film' },
    Readable.from([randomBytes(MiB)])
  )
  await until(
    async () => (await tvNode.searchGlobal({ query: 'another film' })).length > 0,
    'the TV to find another film'
  )
  assert.ok(relayConns().length > 0, 'the TV reached the relay through search')
  await castHit()
  await readMiddle()
})
