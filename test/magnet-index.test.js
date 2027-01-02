import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import Hypercore from 'hypercore'
import Protomux from 'protomux'
import c from 'compact-encoding'
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { getEncoding } from '../spec/hyperschema/index.js'
import { MAGNET_INDEX, SEARCH } from '../spec/protocols.js'
import SecretStream from '@hyperswarm/secret-stream'
import { createNode } from '../src/index.js'
import {
  MAGNET_INDEX_TOPIC,
  createMagnetIndex,
  dedupeKey,
  normalizeMagnetRecord,
  validateTrackerUrl,
  validateWireRecord
} from '../src/magnet-index.js'
import { createPrivateGuard } from '../src/private-overlay.js'
import { serveChannel } from '../src/control-channel.js'
import { listenHttp, sendJson, sleep, until } from './helpers/common.mjs'

const FRAME = getEncoding('@peartube/frame')
const QUERY = getEncoding('@peartube/magnet-query')
const HITS = getEncoding('@peartube/magnet-hits')
const REMOTE_ERROR = getEncoding('@peartube/remote-error')

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-magnet-'))

const HASH_A = '11'.repeat(20)
const HASH_B = '22'.repeat(20)
const HASH_C = '33'.repeat(20)
const HASH_D = '44'.repeat(20)

const mkRec = (infoHash, title, extra = {}) => ({
  infoHash,
  fileIdx: 0,
  imdbId: '',
  mediaType: 'movie',
  season: 0,
  episode: 0,
  title,
  releaseName: title.replace(/\s+/g, '.'),
  sizeBytes: 100,
  seeders: 1,
  quality: '1080p',
  trackers: [],
  updatedAt: Date.now(),
  ...extra
})

async function setupNodes(t, size = 3) {
  const testnet = await createTestnet(size)
  const closers = []
  t.after(async () => {
    await Promise.allSettled(closers.reverse().map((close) => close()))
    await testnet.destroy()
  })
  const open = async (opts = {}) => {
    const node = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap, ...opts })
    closers.push(() => node.close())
    return node
  }
  return { testnet, closers, open }
}

const waitSearchHit = (node, query, label, intervalMs = 1000) =>
  until(
    async () => {
      const r = await node.searchMagnets(query)
      return r.length ? r : null
    },
    45_000,
    label,
    intervalMs
  )

function rawChannel(conn, protocol) {
  const frames = new Map()
  let opened
  const openedP = new Promise((resolve) => {
    opened = resolve
  })
  const channel = Protomux.from(conn).createChannel({
    protocol,
    onopen: () => opened(true),
    onclose: () => opened(false)
  })
  const msg = channel.addMessage({
    encoding: c.raw,
    onmessage: (buf) => {
      const f = c.decode(FRAME, buf)
      frames.set(f.id, f)
    }
  })
  channel.open()
  return { channel, frames, opened: openedP, send: (buf) => msg.send(buf) }
}

async function startMockIndexer() {
  let peerAHits = 0
  let peerBHits = 0
  const fixtures = {
    tt0133093: [
      mkRec(HASH_A, 'The Matrix', {
        imdbId: 'tt0133093',
        releaseName: 'The.Matrix.1999.1080p.BluRay.x264',
        sizeBytes: 4_500_000_000,
        seeders: 120,
        trackers: ['udp://tracker.opentrackr.org:1337/announce']
      })
    ],
    tt0903747: [
      mkRec(HASH_B, 'Breaking Bad S01E01', {
        imdbId: 'tt0903747',
        mediaType: 'series',
        season: 1,
        episode: 1,
        releaseName: 'Breaking.Bad.S01E01.1080p.BluRay.x264',
        sizeBytes: 1_800_000_000,
        seeders: 85,
        trackers: ['https://tracker.example.org:443/announce']
      }),
      mkRec(HASH_C, 'Breaking Bad S01E02', {
        fileIdx: 1,
        imdbId: 'tt0903747',
        mediaType: 'series',
        season: 1,
        episode: 2,
        releaseName: 'Breaking.Bad.S01E02.1080p.BluRay.x264',
        sizeBytes: 1_750_000_000,
        seeders: 60,
        trackers: ['udp://tracker.opentrackr.org:1337/announce']
      })
    ]
  }
  const srv = await listenHttp((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const caller = url.searchParams.get('caller')
    if (caller === 'peerA') peerAHits++
    if (caller === 'peerB') peerBHits++
    sendJson(res, { items: fixtures[url.searchParams.get('imdb') || ''] || [] })
  })
  return { url: srv.url, counts: () => ({ peerAHits, peerBHits }), close: () => srv.close() }
}

test('magnet-index validation, normalization, deduplication, and bounding', () => {
  assert.equal(dedupeKey(HASH_A, -1), `${HASH_A}:`)
  assert.equal(dedupeKey(HASH_A, 3), `${HASH_A}:3`)

  assert.equal(
    validateTrackerUrl('udp://tracker.opentrackr.org:1337/announce'),
    'udp://tracker.opentrackr.org:1337/announce'
  )
  assert.equal(validateTrackerUrl('http://user:pass@evil.org/announce'), null)
  assert.equal(validateTrackerUrl('https://evil.org/announce?passkey=secret'), null)
  assert.equal(validateTrackerUrl('https://evil.org/announce#frag'), null)
  assert.equal(validateTrackerUrl('ftp://evil.org/announce'), null)
  assert.equal(validateTrackerUrl(`https://evil.org/${'a'.repeat(250)}`), null)

  assert.equal(normalizeMagnetRecord({ infoHash: 'bad', title: 'Movie' }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, fileIdx: -2, title: 'Movie' }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, fileIdx: 4096, title: 'Movie' }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, imdbId: 'nm00001', title: 'Movie' }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, mediaType: 'game', title: 'Movie' }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, season: 1000, title: 'Movie' }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, episode: 10000, title: 'Movie' }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, title: `Bad\uD800Title` }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, title: 'Bad\uFFFDTitle' }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, title: 'Bad\x00Title' }), null)
  assert.equal(normalizeMagnetRecord({ infoHash: HASH_A, title: '' }), null)

  // Strict mode rejects oversized text, bad trackers, and >8 trackers.
  assert.equal(
    normalizeMagnetRecord({ infoHash: HASH_A, title: 'é'.repeat(121) }, { strict: true }),
    null
  )
  assert.equal(
    normalizeMagnetRecord(
      { infoHash: HASH_A, title: 'Ok', releaseName: 'a'.repeat(301) },
      { strict: true }
    ),
    null
  )
  assert.equal(
    normalizeMagnetRecord(
      { infoHash: HASH_A, title: 'Ok', quality: 'a'.repeat(33) },
      { strict: true }
    ),
    null
  )
  assert.equal(
    normalizeMagnetRecord(
      {
        infoHash: HASH_A,
        title: 'Ok',
        trackers: ['http://user:pass@tracker.example/announce']
      },
      { strict: true }
    ),
    null
  )
  const nineTrackers = Array.from({ length: 9 }, (_, i) => `udp://t${i}.example.org:1337/announce`)
  assert.equal(
    normalizeMagnetRecord(
      { infoHash: HASH_A, title: 'Ok', trackers: nineTrackers },
      { strict: true }
    ),
    null
  )

  // Non-strict publish normalizes bounds and strips secret trackers.
  const cleaned = normalizeMagnetRecord({
    infoHash: HASH_A.toUpperCase(),
    imdbId: 'imdb:tt0903747:s02e05',
    title: 'é'.repeat(150),
    trackers: ['https://good.example/announce?passkey=secret', ...nineTrackers]
  })
  assert.ok(cleaned)
  assert.equal(cleaned.infoHash, HASH_A)
  assert.equal(cleaned.imdbId, 'tt0903747')
  assert.equal(cleaned.season, 2)
  assert.equal(cleaned.episode, 5)
  assert.equal(cleaned.mediaType, 'series')
  assert.ok(b4a.byteLength(cleaned.title) <= 240)
  assert.equal(cleaned.trackers.length, 8)
  assert.ok(cleaned.trackers.every((t) => !t.includes('passkey')))

  // Wire validator rejects any oversized or malformed field strictly.
  assert.equal(validateWireRecord({ ...cleaned, title: 'é'.repeat(121) }), null)
  assert.equal(validateWireRecord({ ...cleaned, trackers: nineTrackers }), null)
  assert.equal(validateWireRecord({ ...cleaned, updatedAt: 0 }), null)
  assert.ok(validateWireRecord(cleaned))
})

test('magnet-index LRU eviction, 14-day TTL pruning, and 0600 atomic storage', async () => {
  const dir = tmp()
  const fakeSwarm = { on() {}, off() {}, join: () => ({ destroy: async () => {} }) }
  const idx = createMagnetIndex({
    storage: dir,
    swarm: fakeSwarm,
    peerConnections: () => new Set(),
    connListeners: new Set(),
    isPrivate: () => false,
    isLan: () => false,
    isSourcePeer: () => false
  })
  const expiredAt = Date.now() - 15 * 24 * 60 * 60 * 1000
  const batch = [{ infoHash: HASH_A, fileIdx: 0, title: 'Expired Film', updatedAt: expiredAt }]
  for (let i = 0; i < 2005; i++) {
    const hash = i.toString(16).padStart(40, '0')
    batch.push({ infoHash: hash, fileIdx: 0, title: `Film ${i}`, seeders: i })
  }
  const res = await idx.publishMagnets(batch)
  assert.equal(res.accepted, 2006)
  assert.equal(idx.size(), 2000, 'LRU evicts oldest records past 2000')
  const filePath = join(dir, 'magnet-index.json')
  assert.equal(statSync(filePath).mode & 0o777, 0o600, 'magnet-index.json has 0600 mode')
  idx.close()

  // Write an expired record directly into JSON and verify loadStore prunes it.
  const disk = JSON.parse(readFileSync(filePath, 'utf8'))
  disk.records.unshift({
    infoHash: HASH_D,
    fileIdx: 0,
    imdbId: '',
    mediaType: '',
    season: 0,
    episode: 0,
    title: 'Old Expired',
    releaseName: 'Old Expired',
    sizeBytes: 100,
    seeders: 1,
    quality: '',
    trackers: [],
    updatedAt: expiredAt
  })
  writeFileSync(filePath, JSON.stringify(disk), { mode: 0o600 })
  const reopened = createMagnetIndex({
    storage: dir,
    swarm: fakeSwarm,
    peerConnections: () => new Set(),
    connListeners: new Set(),
    isPrivate: () => false,
    isLan: () => false,
    isSourcePeer: () => false
  })
  assert.equal(reopened.size(), 2000)
  reopened.close()
})

test(
  'multi-node P2P magnet discovery, deduplication, hostile wire, scoping, and privateRouting',
  { timeout: 180_000 },
  async (t) => {
    const { testnet, closers, open } = await setupNodes(t, 3)
    const mockIndexer = await startMockIndexer()
    closers.push(() => mockIndexer.close())

    // Peer A pulls from mock external indexer (1 hit) and publishes to P2P magnet index.
    const storageA = tmp()
    const peerA = await createNode({ storage: storageA, bootstrap: testnet.bootstrap })
    closers.push(() => peerA.close())

    const movieRes = await (
      await fetch(`${mockIndexer.url}/search?caller=peerA&imdb=tt0133093`)
    ).json()
    const showRes = await (
      await fetch(`${mockIndexer.url}/search?caller=peerA&imdb=tt0903747`)
    ).json()
    const pubRes = await peerA.publishMagnets([
      ...movieRes.items,
      ...showRes.items,
      {
        infoHash: HASH_D,
        fileIdx: 0,
        title: 'Ёлка 2024',
        releaseName: 'Elka.2024.1080p',
        seeders: 15
      },
      {
        infoHash: HASH_D,
        fileIdx: 1,
        title: 'Οδός 2020',
        releaseName: 'Odos.2020.720p',
        seeders: 20
      },
      {
        infoHash: HASH_D,
        fileIdx: 2,
        title: 'IŞIK 2021',
        releaseName: 'Isik.2021.1080p',
        seeders: 25
      }
    ])
    assert.equal(pubRes.accepted, 6)
    assert.equal(statSync(join(storageA, 'magnet-index.json')).mode & 0o777, 0o600)

    // Peer B has zero followed sources and never touches the external indexer.
    const peerB = await open({ magnetIndexIdleMs: 2500 })

    const movieHits = await until(
      async () => {
        const r = await peerB.searchMagnets({ id: 'imdb:tt0133093' })
        return r.length ? r : null
      },
      45_000,
      'movie by IMDb ID'
    )
    assert.equal(movieHits.length, 1)
    assert.equal(movieHits[0].infoHash, HASH_A)
    assert.equal(movieHits[0].fileIdx, 0)
    assert.equal(movieHits[0].sourceKind, 'p2p-magnet')
    assert.deepEqual(movieHits[0].indexers, ['PearTube P2P'])

    const epHits = await peerB.searchMagnets({ imdbId: 'tt0903747', season: 1, episode: 1 })
    assert.deepEqual(
      epHits.map((h) => h.infoHash),
      [HASH_B],
      'episode query isolates S01E01 from S01E02'
    )

    const epByCanonical = await peerB.searchMagnets({ id: 'imdb:tt0903747:s01e01' })
    assert.deepEqual(
      epByCanonical.map((h) => h.infoHash),
      [HASH_B]
    )

    const reverseTitle = await peerB.searchMagnets({ query: 'bad breaking s01e01' })
    assert.deepEqual(
      reverseTitle.map((h) => h.infoHash),
      [HASH_B]
    )

    // Script-aware folding matches search.js (use a fresh searcher to stay under PER_CHANNEL = 4/10s).
    const peerFold = await open()
    await peerFold.connectPeer(peerA.peerKey, { timeoutMs: 30_000 })
    assert.deepEqual(
      (await peerFold.searchMagnets({ query: 'ёлка' })).map((h) => h.fileIdx),
      [0]
    )
    assert.deepEqual(await peerFold.searchMagnets({ query: 'елка' }), [])
    assert.deepEqual(
      (await peerFold.searchMagnets({ query: 'οδοσ' })).map((h) => h.fileIdx),
      [1]
    )
    assert.deepEqual(
      (await peerFold.searchMagnets({ query: 'ışık' })).map((h) => h.fileIdx),
      [2]
    )

    assert.equal(mockIndexer.counts().peerBHits, 0, 'Peer B never contacted external indexer')
    assert.equal(mockIndexer.counts().peerAHits, 2, 'Only Peer A contacted external indexer')

    // Verify peartube/search/v2 remains separate and unaffected.
    assert.deepEqual(await peerB.searchGlobal({ query: 'matrix' }), [])

    // Multi-relay deduplication: Peer C publishes same movie with higher seeders & second tracker.
    const peerC = await open()
    await peerC.publishMagnets([
      {
        infoHash: HASH_A,
        fileIdx: 0,
        imdbId: 'tt0133093',
        mediaType: 'movie',
        title: 'The Matrix',
        releaseName: 'The.Matrix.1999.1080p.BluRay.x264',
        sizeBytes: 4_500_000_000,
        seeders: 250,
        quality: '1080p',
        trackers: ['https://tracker2.example.org:443/announce']
      }
    ])
    const peerD = await open()
    await peerD.connectPeer(peerA.peerKey, { timeoutMs: 30_000 })
    await peerD.connectPeer(peerC.peerKey, { timeoutMs: 30_000 })
    const merged = await peerD.searchMagnets({ imdbId: 'tt0133093' })
    assert.equal(merged.length, 1, 'same infoHash:fileIdx coalesced across relays')
    assert.equal(merged[0].relays, 2)
    assert.equal(merged[0].seeders, 250)
    assert.equal(merged[0].trackers.length, 2)

    // Strict replication scoping: magnet-index-only connection never leaks channel cores.
    const seenAlpha = new Set()
    const seenWakeup = new Set()
    const observer = await open()
    const obsConn = await observer.connectPeer(peerA.peerKey, { timeoutMs: 30_000 })
    const mux = Hypercore.getProtocolMuxer(obsConn)
    mux.watch({ protocol: 'hypercore/alpha' }, (s) => {
      if (s?.id) seenAlpha.add(b4a.toString(s.id, 'hex'))
    })
    mux.watch({ protocol: 'wakeup' }, (s) => {
      if (s?.id) seenWakeup.add(b4a.toString(s.id, 'hex'))
    })
    await observer.searchMagnets({ imdbId: 'tt0133093' })
    await sleep(300)
    const peerAChanDisc = b4a.toString(
      hypercoreCrypto.discoveryKey(b4a.from(peerA.status().channel, 'hex')),
      'hex'
    )
    assert.equal(
      seenAlpha.has(peerAChanDisc),
      false,
      'channel discoveryKey never leaks over hypercore/alpha'
    )
    assert.equal(
      seenWakeup.has(peerAChanDisc),
      false,
      'channel discoveryKey never leaks over wakeup'
    )

    // Hostile wire frames, rate limit (busy), and 8-strike channel close.
    const prober = await open()
    const pConn = await prober.connectPeer(peerA.peerKey, { timeoutMs: 30_000 })
    const frame = (kind, op, id, value) => c.encode(FRAME, { kind, op, id, value })
    const queryFrame = (id, q, limit = 24) =>
      frame(
        0,
        0,
        id,
        c.encode(QUERY, { q, imdbId: '', mediaType: '', season: 0, episode: 0, limit })
      )
    const errOf = (f) => c.decode(REMOTE_ERROR, f.value)
    const probe = rawChannel(pConn, MAGNET_INDEX.protocol)
    assert.equal(await probe.opened, true)
    probe.send(b4a.alloc(70 * 1024, 0x61))
    probe.send(frame(4, 0, 90, b4a.alloc(0)))
    probe.send(queryFrame(0, 'matrix'))
    probe.send(frame(0, 0, 91, b4a.from([0xff])))
    probe.send(frame(0, 7, 92, b4a.alloc(0)))
    assert.equal(errOf(await until(() => probe.frames.get(91), 10_000)).code, 'DECODE_ERROR')
    assert.equal(errOf(await until(() => probe.frames.get(92), 10_000)).code, 'UNKNOWN_OP')
    probe.send(queryFrame(1, 'matrix'))
    const ok = await until(() => probe.frames.get(1), 10_000)
    assert.equal(ok.kind, 1)
    assert.equal(c.decode(HITS, ok.value).records.length, 1)
    for (let id = 2; id <= 5; id++) probe.send(queryFrame(id, 'matrix'))
    const busy = await until(() => probe.frames.get(5), 10_000)
    assert.deepEqual(
      { kind: busy.kind, ...errOf(busy) },
      { kind: 2, code: 'HANDLER_ERROR', message: 'busy' }
    )
    assert.equal(pConn.destroyed, false)

    peerA.serveMagnetIndex(false)
    await until(() => probe.channel.closed, 10_000)
    assert.equal(await rawChannel(pConn, MAGNET_INDEX.protocol).opened, false)
    peerA.serveMagnetIndex(true)

    const noisy = rawChannel(pConn, MAGNET_INDEX.protocol)
    assert.equal(await noisy.opened, true)
    for (let i = 0; i < 8; i++) noisy.send(b4a.from([0xff]))
    await until(() => noisy.channel.closed, 10_000)
    assert.equal(pConn.destroyed, false, '8 bad frames close only the channel')

    // Hostile responder returning malformed + valid records and oversized MAX_FRAME packing via real node.
    const fake = await open()
    const maxTracker = 'udp://t.example.org:1337/' + 'a'.repeat(231)
    const bigTrackers = Array.from(
      { length: 8 },
      (_, i) => `udp://t${i}.example.org:1337/` + 'a'.repeat(230)
    )
    const fullBatch = Array.from({ length: 24 }, (_, i) => ({
      infoHash: i.toString(16).padStart(40, 'a'),
      fileIdx: 1000 + i,
      imdbId: 'tt1234567890',
      mediaType: 'series',
      season: 999,
      episode: 9999,
      title: 'P'.repeat(240),
      releaseName: 'R'.repeat(300),
      sizeBytes: 2 ** 50,
      seeders: 2 ** 50 - i,
      quality: 'Q'.repeat(32),
      trackers: bigTrackers,
      updatedAt: Date.now()
    }))
    const packNode = await open()
    const packPub = await packNode.publishMagnets(fullBatch, { strict: true })
    assert.equal(packPub.accepted, 24)
    fake.onConnection((cn) =>
      serveChannel(cn, {
        spec: MAGNET_INDEX,
        label: 'MagnetSearcher',
        handlers: {
          query: (msg) => {
            if (msg.imdbId !== 'tt7654321') return { records: [] }
            return {
              records: [
                {
                  infoHash: 'BAD',
                  fileIdx: 0,
                  imdbId: '',
                  mediaType: '',
                  season: 0,
                  episode: 0,
                  title: 'Bad Hash',
                  releaseName: 'Bad',
                  sizeBytes: 1,
                  seeders: 1,
                  quality: '',
                  trackers: [],
                  updatedAt: Date.now()
                },
                {
                  infoHash: HASH_A,
                  fileIdx: 0,
                  imdbId: 'tt7654321',
                  mediaType: 'movie',
                  season: 0,
                  episode: 0,
                  title: 'Good',
                  releaseName: 'Good.1080p',
                  sizeBytes: 10,
                  seeders: 5,
                  quality: '1080p',
                  trackers: [maxTracker],
                  updatedAt: Date.now()
                },
                {
                  infoHash: HASH_B,
                  fileIdx: 0,
                  imdbId: 'tt7654321',
                  mediaType: 'movie',
                  season: 0,
                  episode: 0,
                  title: 'é'.repeat(150),
                  releaseName: 'Over',
                  sizeBytes: 10,
                  seeders: 5,
                  quality: '1080p',
                  trackers: [],
                  updatedAt: Date.now()
                },
                {
                  infoHash: HASH_C,
                  fileIdx: 0,
                  imdbId: 'tt7654321',
                  mediaType: 'movie',
                  season: 0,
                  episode: 0,
                  title: 'SecretTr',
                  releaseName: 'SecretTr',
                  sizeBytes: 10,
                  seeders: 5,
                  quality: '',
                  trackers: ['https://evil.org/announce?passkey=123'],
                  updatedAt: Date.now()
                }
              ]
            }
          }
        }
      })
    )
    const asker = await open()
    await asker.connectPeer(fake.peerKey, { timeoutMs: 30_000 })
    await asker.connectPeer(packNode.peerKey, { timeoutMs: 30_000 })
    const filtered = await asker.searchMagnets({ imdbId: 'tt7654321' })
    assert.deepEqual(
      filtered.map((r) => r.infoHash),
      [HASH_A],
      'hostile records dropped while valid record survives'
    )
    const packedRes = await asker.searchMagnets({ imdbId: 'tt1234567890' })
    assert.ok(
      packedRes.length >= 20 && packedRes.length < 24,
      `MAX_FRAME packing truncated safely at ${packedRes.length}`
    )

    // Private routing isolation.
    const guards = []
    for (let i = 0; i < 2; i++)
      guards.push(await createPrivateGuard({ host: '127.0.0.1', bootstrap: testnet.bootstrap }))
    closers.push(() => Promise.all(guards.map((g) => g.close())))
    const hidden = await open({ privateRouting: true })
    await assert.rejects(hidden.searchMagnets({ query: 'matrix' }), /routed privately/)
    const privPub = await hidden.publishMagnets([{ infoHash: HASH_A, title: 'Secret' }])
    assert.equal(privPub.disabled, true)
    assert.equal(privPub.accepted, 0)

    // Verify topic announcement matches MAGNET_INDEX_TOPIC.
    assert.ok(
      b4a.equals(MAGNET_INDEX_TOPIC, hypercoreCrypto.hash(b4a.from('peartube/magnet-index/v1/0')))
    )
    assert.equal(SEARCH.protocol, 'peartube/search/v2')

    // Idle teardown on peerB (magnetIndexIdleMs = 2500).
    const keyA = b4a.from(peerA.peerKey, 'hex')
    await sleep(3200)
    const leftToA = [...peerB.peerConnections()].filter(
      (cn) => !cn.destroyed && cn.remotePublicKey && b4a.equals(cn.remotePublicKey, keyA)
    )
    assert.equal(leftToA.length, 0, 'magnet-index-only connection closed after idleMs')
  }
)

test(
  'hostile responder query-mismatch filtering and season exactness',
  { timeout: 60_000 },
  async (t) => {
    const { open } = await setupNodes(t, 2)

    const fake = await open()
    const HASH_E = '55'.repeat(20)
    fake.onConnection((cn) =>
      serveChannel(cn, {
        spec: MAGNET_INDEX,
        label: 'MagnetSearcher',
        handlers: {
          query: (msg) => {
            const now = Date.now()
            if (msg.imdbId === 'tt0903747' && msg.season === 1 && msg.episode === 2) {
              return {
                records: [
                  mkRec(HASH_A, 'Wrong Show S01E02', {
                    imdbId: 'tt9999999',
                    mediaType: 'series',
                    season: 1,
                    episode: 2,
                    seeders: 9999,
                    updatedAt: now
                  }),
                  mkRec(HASH_B, 'Breaking Bad S02E02', {
                    imdbId: 'tt0903747',
                    mediaType: 'series',
                    season: 2,
                    episode: 2,
                    seeders: 9999,
                    updatedAt: now
                  }),
                  mkRec(HASH_C, 'Breaking Bad S01E03', {
                    imdbId: 'tt0903747',
                    mediaType: 'series',
                    season: 1,
                    episode: 3,
                    seeders: 9999,
                    updatedAt: now
                  }),
                  mkRec(HASH_E, 'Breaking Bad S01E02', {
                    imdbId: 'tt0903747',
                    mediaType: 'movie',
                    season: 1,
                    episode: 2,
                    seeders: 9999,
                    updatedAt: now
                  }),
                  mkRec(HASH_D, 'Breaking Bad S01E02', {
                    imdbId: 'tt0903747',
                    mediaType: 'series',
                    season: 1,
                    episode: 2,
                    seeders: 40,
                    updatedAt: now
                  })
                ]
              }
            }
            if (msg.imdbId === 'tt0903747' && msg.season === 2) {
              return {
                records: [
                  mkRec(HASH_A, 'Breaking Bad S01E01', {
                    imdbId: 'tt0903747',
                    mediaType: 'series',
                    season: 1,
                    episode: 1,
                    seeders: 5000,
                    updatedAt: now
                  }),
                  mkRec(HASH_B, 'Breaking Bad S02E01', {
                    imdbId: 'tt0903747',
                    mediaType: 'series',
                    season: 2,
                    episode: 1,
                    seeders: 50,
                    updatedAt: now
                  })
                ]
              }
            }
            if (msg.q === 'dune part two') {
              return {
                records: [
                  mkRec(HASH_A, 'Matrix Reloaded', {
                    releaseName: 'Matrix.Reloaded.2003.1080p',
                    seeders: 9000,
                    updatedAt: now
                  }),
                  mkRec(HASH_B, 'Dune Messiah', {
                    releaseName: 'Dune.Messiah.1080p',
                    seeders: 8000,
                    updatedAt: now
                  }),
                  mkRec(HASH_C, 'Dune: Part Two', {
                    releaseName: 'Dune.Part.Two.2024.1080p',
                    seeders: 100,
                    updatedAt: now
                  })
                ]
              }
            }
            return { records: [] }
          }
        }
      })
    )

    const asker = await open()
    await asker.connectPeer(fake.peerKey, { timeoutMs: 30_000 })

    const ep = await asker.searchMagnets({
      imdbId: 'tt0903747',
      mediaType: 'series',
      season: 1,
      episode: 2
    })
    assert.deepEqual(
      ep.map((r) => r.infoHash),
      [HASH_D],
      'mismatched imdbId, season, episode, and mediaType dropped'
    )
    assert.equal(ep[0].exact, true)

    const seasonOnly = await asker.searchMagnets({ imdbId: 'tt0903747', season: 2 })
    assert.deepEqual(
      seasonOnly.map((r) => r.infoHash),
      [HASH_B],
      'wrong season dropped on season-only query'
    )
    assert.equal(seasonOnly[0].exact, true)

    const byWords = await asker.searchMagnets({ query: 'dune part two' })
    assert.deepEqual(
      byWords.map((r) => r.infoHash),
      [HASH_C],
      'mismatched title words dropped'
    )
    assert.equal(byWords[0].exact, false)
  }
)

function makeSecretPair(t) {
  const a = new SecretStream(true)
  const b = new SecretStream(false)
  a.rawStream.pipe(b.rawStream).pipe(a.rawStream)
  a.on('error', () => {})
  b.on('error', () => {})
  t.after(() => {
    a.destroy()
    b.destroy()
  })
  return { a, b }
}

test('magnet-index refresh cooldown, fallbackRefresh past ASK_TOPIC, rollbackAsk, and refusedConns TTL/cap', async (t) => {
  let onSwarmConn = null
  let refreshCalls = 0
  let lastLimit = 0
  let onRefresh = null
  const conns = new Set()
  const listeners = new Set()
  const fakeSwarm = {
    on(ev, fn) {
      if (ev === 'connection') onSwarmConn = fn
    },
    off() {},
    join(_topic, opts) {
      if (opts?.client) {
        return {
          refresh(rOpts = {}) {
            refreshCalls++
            lastLimit = rOpts.limit || 0
            onRefresh?.(refreshCalls, lastLimit)
            return Promise.resolve()
          },
          destroy: async () => {}
        }
      }
      return { destroy: async () => {} }
    }
  }
  const idx = createMagnetIndex({
    swarm: fakeSwarm,
    peerConnections: () => conns,
    connListeners: listeners,
    isPrivate: () => false,
    isLan: () => false,
    isSourcePeer: () => false,
    initialServe: false,
    refreshCooldownMs: 50,
    refusedTtlMs: 2600
  })
  t.after(() => idx.close())

  const callCounts = []
  const peerHandles = []
  const connectTopicPeer = async (i, { records = [], refuse = false } = {}) => {
    const { a, b } = makeSecretPair(t)
    await Promise.all([a.opened, b.opened])
    let calls = 0
    let serving = !refuse
    const stop = serveChannel(b, {
      spec: MAGNET_INDEX,
      label: 'MagnetSearcher',
      handlers: {
        query: () => {
          calls++
          if (!serving) throw new Error('off')
          return { records }
        }
      }
    })
    conns.add(a)
    onSwarmConn(a, { topics: [MAGNET_INDEX_TOPIC] })
    callCounts[i] = () => calls
    peerHandles[i] = {
      a,
      b,
      stop,
      setServing: (v) => {
        serving = v
      }
    }
    return peerHandles[i]
  }

  const dummyHit = {
    infoHash: HASH_D,
    fileIdx: 0,
    imdbId: 'tt0000000',
    mediaType: 'movie',
    season: 0,
    episode: 0,
    title: 'Seed Session',
    releaseName: 'Seed.Session.1080p',
    sizeBytes: 1_000_000,
    seeders: 1,
    quality: '1080p',
    trackers: [],
    updatedAt: Date.now()
  }
  // Open `session` with a seed peer so `onSwarmConn` registers the 4 topic peers into `topicConns`.
  const { a: seedA, b: seedB } = makeSecretPair(t)
  await Promise.all([seedA.opened, seedB.opened])
  serveChannel(seedB, {
    spec: MAGNET_INDEX,
    label: 'MagnetSearcher',
    handlers: { query: () => ({ records: [dummyHit] }) }
  })
  conns.add(seedA)
  const seedHits = await idx.searchMagnets({ imdbId: 'tt0000000' })
  assert.deepEqual(
    seedHits.map((h) => h.infoHash),
    [HASH_D]
  )
  conns.delete(seedA)

  for (let i = 0; i < 4; i++) await connectTopicPeer(i, { records: [] })
  await sleep(70)
  const beforeFallbackCounts = Array.from({ length: 4 }, (_, i) => callCounts[i]())

  // 4 peers (>= ASK_TOPIC = 4) answer [] -> fallbackRefresh expands budget, calls refresh({ limit: 8 }), discovers peer 4.
  let peer5Connected = false
  onRefresh = async () => {
    if (peer5Connected) return
    peer5Connected = true
    await connectTopicPeer(4, {
      records: [
        {
          infoHash: HASH_A,
          fileIdx: 0,
          imdbId: 'tt0133093',
          mediaType: 'movie',
          season: 0,
          episode: 0,
          title: 'The Matrix',
          releaseName: 'The.Matrix.1999.1080p',
          sizeBytes: 1_000_000,
          seeders: 50,
          quality: '1080p',
          trackers: [],
          updatedAt: Date.now()
        }
      ]
    })
  }
  const t0 = Date.now()
  const hits = await idx.searchMagnets({ imdbId: 'tt0133093' })
  const elapsed = Date.now() - t0
  assert.deepEqual(
    hits.map((h) => h.infoHash),
    [HASH_A],
    'fallbackRefresh discovered 5th peer past ASK_TOPIC'
  )
  assert.equal(refreshCalls, 1)
  assert.equal(lastLimit, 8)
  assert.ok(elapsed < 1000, `fast answer with initialized pending completed in ${elapsed}ms`)
  for (let i = 0; i < 4; i++)
    assert.equal(callCounts[i]() - beforeFallbackCounts[i], 1, `peer ${i} queried once`)

  // Cooldown gates immediate back-to-back refresh; once cooldown expires, refresh increments.
  await idx.searchMagnets({ imdbId: 'tt9999991' })
  assert.equal(refreshCalls, 1, 'cooldown gates immediate repeat refresh')
  await sleep(70)
  await idx.searchMagnets({ imdbId: 'tt9999992' })
  assert.equal(refreshCalls, 2, 'refresh runs after cooldown expires')

  // Refused peer rolls back budget, keeps conn open, skips during refusedTtlMs, then recovers after expiry.
  const { a: refConn } = await connectTopicPeer(5, {
    refuse: false,
    records: [
      {
        infoHash: HASH_B,
        fileIdx: 0,
        imdbId: 'tt0903747',
        mediaType: 'series',
        season: 1,
        episode: 1,
        title: 'Breaking Bad S01E01',
        releaseName: 'Breaking.Bad.S01E01.1080p',
        sizeBytes: 1_000_000,
        seeders: 75,
        quality: '1080p',
        trackers: [],
        updatedAt: Date.now()
      }
    ]
  })
  await sleep(60)
  peerHandles[5].setServing(false)
  const beforeRefusal = callCounts[5]()
  await idx.searchMagnets({ imdbId: 'tt0903747', season: 1, episode: 1 })
  assert.equal(refConn.destroyed, false, 'refusing peer connection is not destroyed')
  const callsAtRefusal = callCounts[5]()
  assert.equal(callsAtRefusal - beforeRefusal, 1)

  // Re-query within refusedTtlMs (2600ms) skips refused peer.
  peerHandles[5].setServing(true)
  await sleep(60)
  const skipped = await idx.searchMagnets({ imdbId: 'tt0903747', season: 1, episode: 1 })
  assert.deepEqual(skipped, [])
  assert.equal(callCounts[5](), callsAtRefusal, 'refused peer skipped within refusedTtlMs')

  // After refusedTtlMs (2600ms) expires, peer is queried again and returns HASH_B.
  await sleep(60)
  const recovered = await idx.searchMagnets({ imdbId: 'tt0903747', season: 1, episode: 1 })
  assert.deepEqual(
    recovered.map((h) => h.infoHash),
    [HASH_B],
    'peer queried again after refusedTtlMs'
  )
})

test(
  '3-relay DHT refresh discovery when A misses B publish, A disables shareMagnetIndex, and refused TTL recovery',
  { timeout: 120_000 },
  async (t) => {
    const { open } = await setupNodes(t, 3)

    const relayA = await open()
    const relayB = await open()
    const relayC = await open()
    const relayD = await open()

    await relayA.publishMagnets([mkRec(HASH_A, 'Alpha', { imdbId: 'tt1111111', seeders: 10 })])

    const firstHits = await waitSearchHit(
      relayC,
      { imdbId: 'tt1111111' },
      'relayC discovers relayA HASH_A',
      200
    )
    assert.equal(firstHits[0].infoHash, HASH_A)

    await relayB.publishMagnets([mkRec(HASH_B, 'Beta', { imdbId: 'tt2222222', seeders: 20 })])

    const secondHits = await waitSearchHit(
      relayC,
      { imdbId: 'tt2222222' },
      'relayC to discover relayB HASH_B'
    )
    assert.deepEqual(
      secondHits.map((h) => h.infoHash),
      [HASH_B]
    )

    const dFirst = await waitSearchHit(
      relayD,
      { imdbId: 'tt1111111' },
      'relayD discovers relayA HASH_A',
      200
    )
    assert.equal(dFirst[0].infoHash, HASH_A)

    const keyA = b4a.from(relayA.peerKey, 'hex')
    const connToA = [...relayD.peerConnections()].find(
      (cn) => !cn.destroyed && cn.remotePublicKey && b4a.equals(cn.remotePublicKey, keyA)
    )
    assert.ok(connToA, 'relayD connected to relayA')

    relayA.serveMagnetIndex(false)
    await relayB.publishMagnets([mkRec(HASH_C, 'Gamma', { imdbId: 'tt3333333', seeders: 30 })])

    const dGamma = await waitSearchHit(
      relayD,
      { imdbId: 'tt3333333' },
      'relayD to discover relayB HASH_C'
    )
    assert.deepEqual(
      dGamma.map((h) => h.infoHash),
      [HASH_C]
    )
    assert.equal(connToA.destroyed, false, 'refusing connection to relayA must remain open')

    relayA.serveMagnetIndex(true)
    await relayA.publishMagnets([mkRec(HASH_D, 'Delta', { imdbId: 'tt4444444', seeders: 40 })])

    const dDelta = await waitSearchHit(
      relayD,
      { imdbId: 'tt4444444' },
      'relayD to recover relayA HASH_D'
    )
    assert.deepEqual(
      dDelta.map((h) => h.infoHash),
      [HASH_D]
    )
  }
)
