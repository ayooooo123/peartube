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
import { formatWatchUri, parseUri } from '../src/protocol.js'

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
async function setup(t, receiverOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-search-holder-'))
  const testnet = await createTestnet(3)
  const extra = []
  const open = async (name) => {
    const node = await createNode({ storage: join(dir, name), bootstrap: testnet.bootstrap })
    extra.push(node)
    return node
  }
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
    },
    ...receiverOpts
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
    for (const node of extra.reverse()) await node.close().catch(() => {})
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

  async function castHit(beforeCast = async () => {}) {
    const hit = await until(
      async () => (await sender.searchGlobal({ query: TITLE })).find((row) => row.title === TITLE),
      'the sender to find the film'
    )
    const opened = await sender.openUri(hit.magnetUrl)
    const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
    await beforeCast()
    await cast.castPlay({ receiverId: paired.id, key: opened.entry.key })
    assert.ok(load?.mediaKey, 'the TV took the cast')
    return paired
  }

  // The TV reads the middle 1 MiB of the film within `ms`.
  async function readMiddle(ms = 20_000) {
    const session = await media.open({ kind: 'p2p', key: load.mediaKey, purpose: 'play' })
    const offset = 6 * MiB
    const chunks = []
    const ac = new AbortController()
    const deadline = setTimeout(() => ac.abort(), ms)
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
    assert.equal(got.length, MiB, `the TV read the middle of the film within ${ms / 1000} s`)
    assert.equal(sha256(got), sha256(bytes.subarray(offset, offset + MiB)))
  }

  return {
    open,
    relay,
    sender,
    tvNode,
    tv,
    held,
    cast,
    castHit,
    readMiddle,
    relayConns,
    loaded: () => load
  }
}

test('a cast of a global-search hit reads from the relay that answered it, and stop closes that connection', async (t) => {
  const { cast, castHit, readMiddle, relayConns } = await setup(t)
  await castHit()
  await readMiddle()
  assert.ok(relayConns().length > 0, 'the TV reads the film over a connection to the relay')
  await cast.castControl({ action: 'stop' })
  await until(() => relayConns().length === 0, 'the TV to close the connection it made', 10_000)
})

test('a stop the TV reports for the playing load closes the connection, an older or unnamed one does not', async (t) => {
  const { tv, castHit, readMiddle, relayConns, loaded } = await setup(t)
  await castHit()
  await readMiddle()
  const [conn] = relayConns()
  assert.ok(conn, 'the TV reads the film over a connection to the relay')
  // The old player's idle report after a newer load, and one from a player that names no load.
  tv.reportState({ idle: true, seq: loaded().seq - 1 })
  tv.reportState({ idle: true })
  await sleep(1000)
  assert.ok(!conn.destroyed, 'a report for another load or none keeps the connection')
  // The viewer stops on the TV.
  tv.reportState({ idle: true, seq: loaded().seq })
  const closed = await until(() => conn.destroyed, 'the close', 10_000).catch(() => false)
  assert.ok(closed, 'the stop of the playing load closed the connection made for it')
})

test('a newer cast that replaces one still starting closes the connection made for the first', async (t) => {
  const { sender, cast, castHit, relayConns } = await setup(t)
  const paired = await castHit()
  const [conn] = await until(
    async () => relayConns().length > 0 && relayConns(),
    'the TV to reach the relay',
    15_000
  ).catch(() => [])
  // Before the TV's player reads anything, the sender casts another film.
  const other = await sender.publish(
    { id: 'imdb:tt0000003', title: 'The Next Film' },
    Readable.from([randomBytes(MiB)])
  )
  cast.castPlay({ receiverId: paired.id, key: other.key }).catch(() => {})
  const closed = await until(() => !conn || conn.destroyed, 'the close', 10_000).catch(() => false)
  assert.ok(closed, 'the newer cast closed the connection made for the first')
  assert.ok(conn, 'the first cast read from the relay')
})

test('a cast the TV shows no sign of playing ends its reading after a while', async (t) => {
  const { tv, castHit, relayConns, loaded } = await setup(t, { loadIdleMs: 3000 })
  await castHit()
  const [conn] = await until(
    async () => relayConns().length > 0 && relayConns(),
    'the TV to reach the relay',
    15_000
  ).catch(() => [])
  // While the TV's player reports, the cast goes on.
  for (let i = 0; i < 10; i++) {
    tv.reportState({ playing: true, buffering: false, positionMs: i * 500 })
    await sleep(500)
  }
  const kept = Boolean(conn && !conn.destroyed)
  // Then the TV plays something of its own, which it does not report, and reads nothing of the film.
  const closed = await until(() => !conn || conn.destroyed, 'the close', 15_000).catch(() => false)
  assert.ok(closed, 'the cast no one plays closed its connection')
  assert.ok(kept, 'a cast whose player reports kept its connection')
  assert.ok(conn && loaded().seq, 'the cast read from the relay')
})

test('a stop of a cast whose relay is offline leaves no listener behind', async (t) => {
  const { tvNode, held } = await setup(t)
  const { entry } = parseUri(held.magnetUrl)
  const offline = b4a.toString(randomBytes(32), 'hex')
  const before = tvNode.swarm.listenerCount('update')
  const stop = tvNode.joinHolder?.(offline, entry)
  const dialed = tvNode.swarm.peers.has(offline)
  stop?.()
  assert.equal(
    tvNode.swarm.listenerCount('update'),
    before,
    'the stop left no listener on the swarm'
  )
  assert.ok(dialed, 'the cast dialed the relay it names')
})

test('a player that fails to start its load closes the connection made for it', async (t) => {
  const { tv, castHit, relayConns, loaded } = await setup(t)
  await castHit()
  const [conn] = await until(
    async () => relayConns().length > 0 && relayConns(),
    'the TV to reach the relay',
    15_000
  ).catch(() => [])
  tv.reportState({ failed: true, error: 'no decoder', seq: loaded().seq })
  const closed = await until(() => !conn || conn.destroyed, 'the close', 10_000).catch(() => false)
  assert.ok(conn && closed, 'the failed load closed the connection made for it')
})

test('a cast link names the relay of every search result still shown', async (t) => {
  const { open, relay, sender, held } = await setup(t)
  // Another relay answers four more searches with 20 files each: 80 more files than the cast film.
  const WORDS = ['alpha', 'bravo', 'charlie', 'delta']
  const filler = await open('filler')
  for (const [w, word] of WORDS.entries()) {
    for (let i = 0; i < 20; i++) {
      await filler.publish(
        { id: `imdb:tt${9_000_000 + w * 20 + i}`, title: `${word} ${i}` },
        Readable.from([randomBytes(1024)])
      )
    }
  }
  filler.serveSearch({ isMedia: () => true })
  const hit = await until(
    async () => (await sender.searchGlobal({ query: TITLE })).find((row) => row.title === TITLE),
    'the sender to find the film'
  )
  for (const word of WORDS) {
    // The relay answers 4 searches in 10 s, so one may come back busy and be asked again.
    await until(
      async () => (await sender.searchGlobal({ query: word })).length >= 20,
      `the sender to find 20 ${word} files`
    )
  }
  // The film's search is still kept, so its result still names its relay.
  const { entry } = parseUri(hit.magnetUrl)
  assert.equal(entry.blobs, parseUri(held.magnetUrl).entry.blobs)
  const holders = sender.searchHolders?.(`${entry.blobs}:${entry.blob.blockOffset}`) || []
  assert.ok(holders.includes(relay.peerKey), 'the film keeps the relay that answered it')
})

test('a dial still under way when the cast stops leaves no connection open', async (t) => {
  const { relay, tvNode, held, relayConns } = await setup(t)
  const { entry } = parseUri(held.magnetUrl)
  const stop = tvNode.joinHolder?.(relay.peerKey, entry)
  const dialed = await until(
    () => tvNode.swarm.connecting > 0 || relayConns().length > 0,
    'the dial',
    5000
  ).catch(() => false)
  stop?.()
  // The dial opens a connection after the stop.
  await until(
    () =>
      [...relay.swarm.connections].some(
        (c) => b4a.toString(c.remotePublicKey, 'hex') === tvNode.peerKey
      ),
    'the dial to finish',
    5000
  ).catch(() => {})
  const closed = await until(() => relayConns().length === 0, 'the close', 5000).catch(() => false)
  assert.ok(closed, 'the TV closed the connection a stopped cast dialed')
  assert.ok(dialed, 'the cast dialed the relay it names')
})

test('the relay a cast link names can read nothing else from the TV', async (t) => {
  const { relay, sender, tvNode, held, castHit, readMiddle, relayConns } = await setup(t)
  // A file on the TV that it announces to no one.
  const other = await tvNode.put(
    { id: 'imdb:tt0000001', title: 'Not For The Relay' },
    Readable.from([randomBytes(MiB)])
  )
  await castHit()
  let [conn] = await until(
    async () => relayConns().length > 0 && relayConns(),
    'the TV to reach the relay',
    15_000
  ).catch(() => [])
  // A TV that does not read from the peers a cast link names never dials the relay. Dial it plainly then: the
  // check below shows what such a connection, with no scope, lets the relay read.
  if (!conn) {
    tvNode.swarm.joinPeer(b4a.from(relay.peerKey, 'hex'))
    ;[conn] = await until(
      async () => relayConns().length > 0 && relayConns(),
      'the TV to reach the relay'
    )
  }
  const peerConn = await until(
    () =>
      [...relay.swarm.connections].find(
        (c) => b4a.toString(c.remotePublicKey, 'hex') === tvNode.peerKey
      ),
    'the relay to see the TV'
  )
  const blocked = relay.openStoreSession().get({ key: b4a.from(other.blobs, 'hex') })
  await blocked.ready()
  blocked.replicate(peerConn)
  await assert.rejects(
    blocked.get(0, { timeout: 5000 }),
    'the TV sends the relay no block of another core'
  )
  await blocked.close()

  // On the same connection, the TV does send the relay a block of the film it read.
  await readMiddle()
  const key = b4a.from(parseUri(held.magnetUrl).entry.blobs, 'hex')
  const tvCore = tvNode.openStoreSession().get({ key })
  const relayCore = relay.openStoreSession().get({ key })
  const senderCore = sender.openStoreSession().get({ key })
  await Promise.all([tvCore.ready(), relayCore.ready(), senderCore.ready()])
  // The sender, the one other peer with the film, read its start and end: a block it lacks can come only from the TV.
  let index = tvCore.length - 1
  while (index >= 0 && !((await tvCore.has(index)) && !(await senderCore.has(index)))) index--
  assert.ok(index >= 0, 'the TV holds a block of the film that the sender does not')
  await relayCore.clear(index)
  assert.equal(await relayCore.has(index), false)
  assert.ok(relayConns().includes(conn), 'the TV still reads over the first connection')
  const servedBy = []
  relayCore.on('download', (i, byteLength, from) => {
    if (i === index) servedBy.push(b4a.toString(from.remotePublicKey, 'hex'))
  })
  const block = await relayCore.get(index, { timeout: 5000 })
  assert.deepEqual(servedBy, [tvNode.peerKey], 'the TV is the peer that sent the block')
  assert.deepEqual(
    block,
    await tvCore.get(index),
    'the TV sent the relay the film block it asked for'
  )
  await Promise.all([tvCore.close(), relayCore.close(), senderCore.close()])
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

test('a cast reads from a relay that was too busy to answer the TV at first', async (t) => {
  const { tvNode, castHit, readMiddle, relayConns } = await setup(t)
  await castHit(async () => {
    // Just before the cast, the TV spends the searches the relay answers it in one 10 s window.
    await tvNode.searchGlobal({ query: 'warm up' })
    assert.ok(relayConns().length > 0, 'the TV reached the relay through search')
    await Promise.all(
      ['one', 'two', 'three', 'four'].map((word) => tvNode.searchGlobal({ query: `spent ${word}` }))
    )
  })
  await readMiddle(40_000)
})

test('casting again and again to a relay the TV searches leaves no listener behind', async (t) => {
  const { relay, tvNode, held, relayConns } = await setup(t)
  await until(
    async () => (await tvNode.searchGlobal({ query: 'warm up' })) && relayConns().length > 0,
    'the TV to reach the relay through search'
  )
  const [conn] = relayConns()
  const before = conn.listenerCount('close')
  const { entry } = parseUri(held.magnetUrl)
  let watched = 0
  for (let i = 0; i < 20; i++) {
    const stop = tvNode.joinHolder?.(relay.peerKey, entry)
    // A cast that reads over a connection it did not make waits for that connection to close.
    if (conn.listenerCount('close') > before) watched++
    stop?.()
  }
  assert.equal(conn.listenerCount('close'), before, 'each stopped cast removed what it added')
  assert.equal(watched, 20, 'each cast watched the connection it used')
})

test('a load that a stop overtook starts no playback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-overtaken-'))
  const testnet = await createTestnet(3)
  const tvNode = await createNode({ storage: join(dir, 'tv'), bootstrap: testnet.bootstrap })
  const played = []
  const tv = await createReceiver({
    storage: join(dir, 'tv-cast'),
    port: 0,
    lanHost: null,
    node: tvNode,
    onCommand: async (cmd) => {
      if (cmd.action === 'load') played.push(cmd.entry.title)
    }
  })
  t.after(async () => {
    await tv.close()
    await tvNode.close().catch(() => {})
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  const film = await tvNode.publish({ id: ID, title: TITLE }, Readable.from([randomBytes(MiB)]))
  const magnetUrl = formatWatchUri(await tvNode.findEntry(film.key))
  // The TV is slow to open the film, and the sender stops the cast meanwhile.
  const openUri = tvNode.openUri
  let release
  const opening = new Promise((resolve) => (release = resolve))
  tvNode.openUri = async (...args) => {
    await opening
    return openUri(...args)
  }
  const load = tv.command({ action: 'load', entry: { id: ID, title: TITLE }, magnetUrl })
  load.catch(() => {})
  await sleep(200)
  await tv.command({ action: 'stop' })
  release()
  await load.catch(() => {})
  assert.deepEqual(played, [], 'the player never got the stopped load')
  assert.equal((await tv.command({ action: 'status' })).status, 'idle')
})
