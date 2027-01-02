import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { waitFor } from './lib/assertions.mjs'
import { buildSyntheticMkv, createLocalSwarm } from './lib/local-torrent-swarm.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { startRelay, startTestnet } from './lib/relay-harness.mjs'

const RUNTIME = process.env.PEARTUBE_E2E_RUNTIME === 'rust' ? 'rust' : 'js'
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const testCleanups = new WeakMap()

async function drainCleanups(stack) {
  const errs = []
  while (stack.length) {
    const cleanup = stack.pop()
    try {
      await cleanup()
    } catch (err) {
      errs.push(err)
    }
  }
  if (errs.length === 1) throw errs[0]
  if (errs.length > 1) throw new AggregateError(errs, 'test cleanup failed')
}

function onCleanup(t, fn) {
  let stack = testCleanups.get(t)
  if (!stack) {
    stack = []
    testCleanups.set(t, stack)
    t.after(() => drainCleanups(stack))
  }
  stack.push(fn)
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function hexToBase32(hex) {
  const bytes = Buffer.from(hex, 'hex')
  let bits = 0
  let value = 0
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  }
  return out
}

async function fetchStream(relay, streamUrl, init = {}) {
  const res = await fetch(`${relay.url}${streamUrl}`, {
    method: init.method || 'GET',
    headers: init.headers || {},
    signal: AbortSignal.timeout(init.timeoutMs ?? 20_000)
  })
  const buf = Buffer.from(await res.arrayBuffer())
  return { status: res.status, headers: res.headers, buf }
}

function normalizePlayResult(data) {
  assert.ok(data && typeof data === 'object', 'expected play/resolve response object')
  const mode = data.mode ?? (data.kind === 'stream' ? 'external' : data.kind)
  const streamUrl = data.streamUrl || data.entry?.streamUrl || ''
  return { mode, streamUrl }
}

async function setupTwoPeerMagnetSwarm(t, { torrents, indexersForA, storageA = '' } = {}) {
  const testnet = await startTestnet(3)
  onCleanup(t, () => testnet.close())

  const eco = await startMockEcosystem({ torrents })
  onCleanup(t, () => eco.close())

  const envA = storageA ? { PEARTUBE_STORAGE: storageA } : {}
  const relayA = await startRelay({
    runtime: RUNTIME,
    bootstrap: testnet.bootstrap,
    env: envA
  })
  let relayAClosed = false
  onCleanup(t, async () => {
    if (!relayAClosed) await relayA.close()
  })

  const relayB = await startRelay({
    runtime: RUNTIME,
    bootstrap: testnet.bootstrap
  })
  onCleanup(t, () => relayB.close())

  const indexers =
    typeof indexersForA === 'function'
      ? indexersForA(eco.baseUrl)
      : [{ id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }]

  const cfgA = await relayA.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: true,
      torrent: { enabled: true, dhtEnabled: false },
      indexers
    }
  })
  assert.equal(cfgA.status, 200)

  const cfgB = await relayB.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: true,
      torrent: { enabled: true, dhtEnabled: false },
      indexers: []
    }
  })
  assert.equal(cfgB.status, 200)

  const markAClosed = () => {
    relayAClosed = true
  }
  return { testnet, eco, relayA, relayB, markAClosed }
}

async function waitForPeerCandidate(relayB, queryBody, predicate, label) {
  return waitFor(
    async () => {
      const res = await relayB.apiJson('/v1/external/search', {
        method: 'POST',
        body: queryBody
      })
      if (res.status !== 200) return null
      const list = Array.isArray(res.data?.candidates) ? res.data.candidates : []
      const matched = list.filter(predicate)
      return matched.length ? { res, matched, all: list } : null
    },
    { timeoutMs: 20_000, intervalMs: 350, label }
  )
}

// ============================================================================
// F5: P2P Public Magnet Indexer Swarm Discovery & Retrieval
// ============================================================================

test('F5.T1: Peer B discovers movie magnet by IMDb ID from Peer A without contacting external indexers', async (t) => {
  const hash = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
  const { eco, relayA, relayB } = await setupTwoPeerMagnetSwarm(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        filename: 'The.Matrix.1999.1080p.BluRay.mkv',
        infoHash: hash,
        fileIdx: 0,
        sizeBytes: 2_147_483_648,
        seeders: 55,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ]
  })

  const searchA = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }
  })
  assert.equal(searchA.status, 200)
  assert.ok(searchA.data.candidates.some((c) => c.infoHash === hash))

  eco.resetCounts()

  const found = await waitForPeerCandidate(
    relayB,
    { id: 'imdb:tt0133093', type: 'movie' },
    (c) => String(c.infoHash || '').toLowerCase() === hash,
    'Peer B discovers tt0133093 magnet from Peer A'
  )
  assert.equal(found.matched.length, 1)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F5.T2: Peer B discovers TV episode magnet by imdbId + season + episode from Peer A', async (t) => {
  const hashEp1 = '1111111111111111111111111111111111111111'
  const hashEp2 = '2222222222222222222222222222222222222222'
  const { eco, relayA, relayB } = await setupTwoPeerMagnetSwarm(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Breaking.Bad.S01E01.1080p',
        filename: 'Breaking.Bad.S01E01.1080p.mkv',
        infoHash: hashEp1,
        fileIdx: 0,
        sizeBytes: 1_200_000_000,
        seeders: 40,
        trackers: ['http://127.0.0.1:9999/announce']
      },
      {
        source: 'stremio',
        imdbId: 'tt0903747',
        season: 1,
        episode: 2,
        title: 'Breaking.Bad.S01E02.1080p',
        filename: 'Breaking.Bad.S01E02.1080p.mkv',
        infoHash: hashEp2,
        fileIdx: 0,
        sizeBytes: 1_250_000_000,
        seeders: 38,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ]
  })

  const s1 = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: {
      id: 'imdb:tt0903747:s01e01',
      type: 'series',
      season: 1,
      episode: 1,
      title: 'Breaking Bad'
    }
  })
  assert.equal(s1.status, 200)
  const s2 = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: {
      id: 'imdb:tt0903747:s01e02',
      type: 'series',
      season: 1,
      episode: 2,
      title: 'Breaking Bad'
    }
  })
  assert.equal(s2.status, 200)

  eco.resetCounts()

  const found = await waitForPeerCandidate(
    relayB,
    { imdbId: 'tt0903747', type: 'series', season: 1, episode: 1 },
    (c) => String(c.infoHash || '').toLowerCase() === hashEp1,
    'Peer B discovers Breaking Bad S01E01 magnet'
  )
  assert.equal(
    found.all.some((c) => String(c.infoHash || '').toLowerCase() === hashEp2),
    false
  )
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F5.T3: Peer B discovers indexed magnet by title keyword query without IMDb ID', async (t) => {
  const hash = '3333333333333333333333333333333333333333'
  const { eco, relayA, relayB } = await setupTwoPeerMagnetSwarm(t, {
    torrents: [
      {
        source: 'torznab',
        imdbId: 'tt0816692',
        title: 'Interstellar.2014.1080p.BluRay',
        infoHash: hash,
        sizeBytes: 3_000_000_000,
        seeders: 75,
        magnet: `magnet:?xt=urn:btih:${hash}&dn=Interstellar.2014.1080p.BluRay&tr=http://127.0.0.1:9999/announce`
      }
    ],
    indexersForA: (baseUrl) => [
      {
        id: 'ix-torz',
        type: 'torznab',
        name: 'MockTorznab',
        url: `${baseUrl}/torznab`,
        apiKey: 'k1'
      }
    ]
  })

  const searchA = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0816692', type: 'movie', title: 'Interstellar', year: 2014 }
  })
  assert.equal(searchA.status, 200)
  assert.ok(searchA.data.candidates.some((c) => c.infoHash === hash))

  eco.resetCounts()

  const found = await waitForPeerCandidate(
    relayB,
    { query: 'Interstellar 1080p' },
    (c) => String(c.infoHash || '').toLowerCase() === hash,
    'Peer B discovers Interstellar by title query'
  )
  assert.ok(found.matched.length >= 1)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F5.T4: Peer B resolves and streams P2P-discovered magnet end-to-end via embedded BitTorrent', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(96_000, 151)
  const fixture = swarm.addTorrentFixture({
    name: 'P2P.Stream.Film.2024',
    files: [{ path: 'P2P.Stream.Film.2024.mkv', data: mkv }]
  })

  const { eco, relayA, relayB } = await setupTwoPeerMagnetSwarm(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'P2P.Stream.Film.2024',
        filename: 'P2P.Stream.Film.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 28,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const searchA = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'P2P Stream Film' }
  })
  assert.equal(searchA.status, 200)

  eco.resetCounts()

  const found = await waitForPeerCandidate(
    relayB,
    { id: 'imdb:tt0133093', type: 'movie' },
    (c) => String(c.infoHash || '').toLowerCase() === fixture.infoHash,
    'Peer B discovers streamable P2P magnet'
  )

  const resolveRes = await relayB.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: found.matched[0].id }
  })
  assert.equal(resolveRes.status, 200)
  const resolved = normalizePlayResult(resolveRes.data)
  assert.equal(resolved.mode, 'external')
  assert.match(resolved.streamUrl, /^\/v1\/external\/stream\/[0-9a-f]{48}$/)

  const stream = await fetchStream(relayB, resolved.streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(sha256Hex(stream.buf), fixture.files[0].sha256)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F5.T5: Peer A magnet index persists across relay restart (0600) and still serves Peer B', async (t) => {
  const hash = '4444444444444444444444444444444444444444'
  const dirA = mkdtempSync(join(tmpdir(), 'peartube-e2e-persist-'))
  chmodSync(dirA, 0o700)
  onCleanup(t, () =>
    rmSync(dirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  )

  const { eco, relayA, relayB, markAClosed } = await setupTwoPeerMagnetSwarm(t, {
    storageA: dirA,
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Persistent.Matrix.1999.1080p',
        filename: 'Persistent.Matrix.1999.1080p.mkv',
        infoHash: hash,
        fileIdx: 0,
        sizeBytes: 1_500_000_000,
        seeders: 22,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ]
  })

  const searchA = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Persistent Matrix' }
  })
  assert.equal(searchA.status, 200)

  const idxPath = join(dirA, 'magnet-index.json')
  await waitFor(() => existsSync(idxPath), {
    timeoutMs: 5_000,
    intervalMs: 50,
    label: 'magnet-index.json persisted'
  })
  assert.equal(statSync(idxPath).mode & 0o777, 0o600)

  const clearIdx = await relayA.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { indexers: [] }
  })
  assert.equal(clearIdx.status, 200)

  await relayA.close()
  markAClosed()

  const testnet2 = await startTestnet(2)
  onCleanup(t, () => testnet2.close())

  const relayA2 = await startRelay({
    runtime: RUNTIME,
    bootstrap: testnet2.bootstrap,
    env: { PEARTUBE_STORAGE: dirA }
  })
  onCleanup(t, () => relayA2.close())

  const relayB2 = await startRelay({
    runtime: RUNTIME,
    bootstrap: testnet2.bootstrap
  })
  onCleanup(t, () => relayB2.close())

  await relayB2.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { shareMagnetIndex: true, torrent: { enabled: true, dhtEnabled: false }, indexers: [] }
  })

  eco.resetCounts()

  const found = await waitForPeerCandidate(
    relayB2,
    { id: 'imdb:tt0133093', type: 'movie' },
    (c) => String(c.infoHash || '').toLowerCase() === hash,
    'Peer B2 discovers persisted magnet from restarted Peer A2'
  )
  assert.equal(found.matched.length, 1)
  assert.equal(eco.counts.totalExternalIndexers, 0)
  assert.ok(relayB)
})

// ============================================================================
// F6: Magnet Index Deduplication, Validation, Bounds & Privacy Isolation
// ============================================================================

test('F6.T1: deduplicates identical infoHash:fileIdx across Stremio, Torznab, and Zilean', async (t) => {
  const hash = '5555555555555555555555555555555555555555'
  const { eco, relayA, relayB } = await setupTwoPeerMagnetSwarm(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Dup.Movie.1080p',
        filename: 'Dup.Movie.1080p.mkv',
        infoHash: hash,
        sizeBytes: 1_800_000_000,
        seeders: 12,
        trackers: ['http://127.0.0.1:9999/announce']
      },
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'Dup.Movie.1080p',
        infoHash: hash,
        sizeBytes: 1_800_000_000,
        seeders: 45,
        magnet: `magnet:?xt=urn:btih:${hash}&dn=Dup.Movie.1080p&tr=http://127.0.0.1:9999/announce`
      },
      {
        source: 'zilean',
        imdbId: 'tt0133093',
        title: 'Dup.Movie.1080p',
        infoHash: hash,
        sizeBytes: 1_800_000_000,
        seeders: 0
      }
    ],
    indexersForA: (baseUrl) => [
      { id: 'ix-st', type: 'stremio', name: 'MockStremio', url: `${baseUrl}/stremio` },
      {
        id: 'ix-tz',
        type: 'torznab',
        name: 'MockTorznab',
        url: `${baseUrl}/torznab`,
        apiKey: 'k1'
      },
      { id: 'ix-zl', type: 'zilean', name: 'MockZilean', url: `${baseUrl}/zilean` }
    ]
  })

  const searchA = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Dup Movie' }
  })
  assert.equal(searchA.status, 200)
  const matchedA = searchA.data.candidates.filter(
    (c) => String(c.infoHash || '').toLowerCase() === hash
  )
  assert.equal(matchedA.length, 1)
  assert.ok(matchedA[0].seeders >= 45)
  assert.ok((matchedA[0].indexers || []).includes('MockStremio'))
  assert.ok((matchedA[0].indexers || []).includes('MockTorznab'))
  assert.ok((matchedA[0].indexers || []).includes('MockZilean'))

  eco.resetCounts()

  const found = await waitForPeerCandidate(
    relayB,
    { id: 'imdb:tt0133093', type: 'movie' },
    (c) => String(c.infoHash || '').toLowerCase() === hash,
    'Peer B receives deduplicated record'
  )
  assert.equal(found.matched.length, 1)
  assert.ok(found.matched[0].seeders >= 45)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F6.T2: preserves distinct fileIdx records under the same infoHash', async (t) => {
  const packHash = '6666666666666666666666666666666666666666'
  const { eco, relayA, relayB } = await setupTwoPeerMagnetSwarm(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Pack.S01E01.1080p',
        filename: 'Pack.S01E01.1080p.mkv',
        infoHash: packHash,
        fileIdx: 0,
        sizeBytes: 900_000_000,
        seeders: 30,
        trackers: ['http://127.0.0.1:9999/announce']
      },
      {
        source: 'stremio',
        imdbId: 'tt0903747',
        season: 1,
        episode: 2,
        title: 'Pack.S01E02.1080p',
        filename: 'Pack.S01E02.1080p.mkv',
        infoHash: packHash,
        fileIdx: 1,
        sizeBytes: 950_000_000,
        seeders: 30,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ]
  })

  await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0903747:s01e01', type: 'series', season: 1, episode: 1, title: 'Pack' }
  })
  await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0903747:s01e02', type: 'series', season: 1, episode: 2, title: 'Pack' }
  })

  eco.resetCounts()

  const ep1 = await waitForPeerCandidate(
    relayB,
    { id: 'imdb:tt0903747:s01e01', type: 'series', season: 1, episode: 1 },
    (c) => String(c.infoHash || '').toLowerCase() === packHash && c.fileIdx === 0,
    'Peer B discovers S01E01 with fileIdx 0'
  )
  assert.equal(ep1.matched[0].fileIdx, 0)

  const ep2 = await waitForPeerCandidate(
    relayB,
    { id: 'imdb:tt0903747:s01e02', type: 'series', season: 1, episode: 2 },
    (c) => String(c.infoHash || '').toLowerCase() === packHash && c.fileIdx === 1,
    'Peer B discovers S01E02 with fileIdx 1'
  )
  assert.equal(ep2.matched[0].fileIdx, 1)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F6.T3: normalizes uppercase / Base32 BTIH magnet to lowercase 40-hex infoHash and deduplicates', async (t) => {
  const lowerHash = '7777777777777777777777777777777777777777'
  const base32Hash = hexToBase32(lowerHash)
  const { eco, relayA, relayB } = await setupTwoPeerMagnetSwarm(t, {
    torrents: [
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'Base32.Release.1080p',
        infoHash: '',
        sizeBytes: 1_400_000_000,
        seeders: 15,
        magnet: `magnet:?xt=urn:btih:${base32Hash}&dn=Base32.Release.1080p&tr=http://127.0.0.1:9999/announce`
      },
      {
        source: 'zilean',
        imdbId: 'tt0133093',
        title: 'Base32.Release.1080p',
        infoHash: lowerHash,
        sizeBytes: 1_400_000_000,
        seeders: 0
      },
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Base32.Release.1080p',
        filename: 'Base32.Release.1080p.mkv',
        infoHash: lowerHash.toUpperCase(),
        sizeBytes: 1_400_000_000,
        seeders: 25,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ],
    indexersForA: (baseUrl) => [
      {
        id: 'ix-tz',
        type: 'torznab',
        name: 'MockTorznab',
        url: `${baseUrl}/torznab`,
        apiKey: 'k1'
      },
      { id: 'ix-zl', type: 'zilean', name: 'MockZilean', url: `${baseUrl}/zilean` },
      { id: 'ix-st', type: 'stremio', name: 'MockStremio', url: `${baseUrl}/stremio` }
    ]
  })

  const searchA = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Base32 Release' }
  })
  assert.equal(searchA.status, 200)
  const matchedA = searchA.data.candidates.filter(
    (c) => String(c.infoHash || '').toLowerCase() === lowerHash
  )
  assert.equal(matchedA.length, 1)
  assert.equal(matchedA[0].infoHash, lowerHash)
  assert.ok((matchedA[0].indexers || []).includes('MockTorznab'))
  assert.ok((matchedA[0].indexers || []).includes('MockZilean'))
  assert.ok((matchedA[0].indexers || []).includes('MockStremio'))

  eco.resetCounts()

  const found = await waitForPeerCandidate(
    relayB,
    { id: 'imdb:tt0133093', type: 'movie' },
    (c) => String(c.infoHash || '').toLowerCase() === lowerHash,
    'Peer B discovers normalized lowercase 40-hex infoHash'
  )
  assert.equal(found.matched.length, 1)
  assert.equal(found.matched[0].infoHash, lowerHash)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F6.T4: strips credentials and secret query tokens from tracker URLs before P2P sharing', async (t) => {
  const hash = '8888888888888888888888888888888888888888'
  const { eco, relayA, relayB } = await setupTwoPeerMagnetSwarm(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Private.Tracker.Test.1080p',
        filename: 'Private.Tracker.Test.1080p.mkv',
        infoHash: hash,
        fileIdx: 0,
        sizeBytes: 1_300_000_000,
        seeders: 16,
        trackers: ['http://alice:s3cr3t@127.0.0.1:9999/announce?passkey=TOPSECRET']
      }
    ]
  })

  const searchA = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Private Tracker Test' }
  })
  assert.equal(searchA.status, 200)

  eco.resetCounts()

  const found = await waitForPeerCandidate(
    relayB,
    { id: 'imdb:tt0133093', type: 'movie' },
    (c) => String(c.infoHash || '').toLowerCase() === hash,
    'Peer B discovers sanitized record'
  )
  const serialized = JSON.stringify(found.matched[0])
  assert.equal(serialized.includes('alice'), false)
  assert.equal(serialized.includes('s3cr3t'), false)
  assert.equal(serialized.includes('TOPSECRET'), false)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F6.T5: magnet-index.json storage file is private (0600) and records have valid bounded metadata', async (t) => {
  const hash = '9999999999999999999999999999999999999999'
  const { eco, relayA, relayB } = await setupTwoPeerMagnetSwarm(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Bounded.Meta.Film.2024.1080p.BluRay',
        filename: 'Bounded.Meta.Film.2024.1080p.BluRay.mkv',
        infoHash: hash,
        fileIdx: 0,
        sizeBytes: 1_900_000_000,
        seeders: 42,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ]
  })

  const searchA = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Bounded Meta Film', year: 2024 }
  })
  assert.equal(searchA.status, 200)

  const idxPath = join(relayA.storageDir, 'magnet-index.json')
  await waitFor(() => existsSync(idxPath), {
    timeoutMs: 5_000,
    intervalMs: 50,
    label: 'magnet-index.json exists'
  })
  assert.equal(statSync(idxPath).mode & 0o777, 0o600)

  eco.resetCounts()

  const found = await waitForPeerCandidate(
    relayB,
    { id: 'imdb:tt0133093', type: 'movie' },
    (c) => String(c.infoHash || '').toLowerCase() === hash,
    'Peer B receives valid bounded record'
  )
  const hit = found.matched[0]
  assert.match(hit.infoHash, /^[0-9a-f]{40}$/)
  assert.ok(Buffer.byteLength(String(hit.title || ''), 'utf8') <= 240)
  assert.ok(Number.isFinite(hit.sizeBytes) && hit.sizeBytes > 0)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})
