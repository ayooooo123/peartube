import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { measureTiming, verifyByteSlices, waitFor } from './lib/assertions.mjs'
import {
  bencodeDecode,
  buildSyntheticMkv,
  buildSyntheticMp4,
  createLocalSwarm
} from './lib/local-torrent-swarm.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { startRelay } from './lib/relay-harness.mjs'

const RUNTIME = process.env.PEARTUBE_E2E_RUNTIME === 'rust' ? 'rust' : 'js'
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

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function encodePercent(buf) {
  let out = ''
  for (let i = 0; i < buf.length; i++) {
    out += '%' + buf[i].toString(16).padStart(2, '0')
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

async function queryTrackerNonSeederPeers(swarm, infoHash) {
  const rawHash = Buffer.from(infoHash, 'hex')
  const rawPeer = Buffer.from('-PT0001-0123456789ab', 'ascii')
  const url = `${swarm.trackerUrl}?info_hash=${encodePercent(rawHash)}&peer_id=${encodePercent(rawPeer)}&port=0&compact=1`
  const res = await fetch(url, { signal: AbortSignal.timeout(5_000) })
  assert.equal(res.status, 200)
  const dict = bencodeDecode(Buffer.from(await res.arrayBuffer()))
  const peersBuf = dict.peers
  if (!Buffer.isBuffer(peersBuf)) return []
  const out = []
  for (let i = 0; i + 6 <= peersBuf.length; i += 6) {
    const ip = `${peersBuf[i]}.${peersBuf[i + 1]}.${peersBuf[i + 2]}.${peersBuf[i + 3]}`
    const port = peersBuf.readUInt16BE(i + 4)
    if (port !== swarm.seederPort) out.push({ ip, port })
  }
  return out
}

async function setupStremioTorrentRelay(t, { torrents, torrentConfig = {} }) {
  const eco = await startMockEcosystem({ torrents })
  onCleanup(t, () => eco.close())

  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  const cfgRes = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false, ...torrentConfig },
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })
  assert.equal(cfgRes.status, 200)
  return { eco, relay }
}

async function setupTorznabTorrentRelay(t, { torrents, torrentConfig = {} }) {
  const eco = await startMockEcosystem({ torrents })
  onCleanup(t, () => eco.close())

  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  const cfgRes = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false, ...torrentConfig },
      indexers: [
        {
          id: 'ix-torz',
          type: 'torznab',
          name: 'MockTorznab',
          url: `${eco.baseUrl}/torznab`,
          apiKey: 'k1'
        }
      ]
    }
  })
  assert.equal(cfgRes.status, 200)
  return { eco, relay }
}

function assertEmbeddedCapabilities(caps) {
  assert.ok(caps && typeof caps === 'object', 'expected capabilities object')
  assert.ok(caps.torrent && typeof caps.torrent === 'object', 'expected capabilities.torrent')
  assert.equal(caps.torrent.available, true)
  assert.equal(caps.torrent.mode, 'embedded')
  assert.equal(caps.torrent.enabled, true)
  assert.equal(caps.ready, true)
}

function normalizePlayResult(data) {
  assert.ok(data && typeof data === 'object', 'expected play/resolve response object')
  const mode = data.mode ?? (data.kind === 'stream' ? 'external' : data.kind)
  const streamUrl = data.streamUrl || data.entry?.streamUrl || ''
  const token = data.token ?? data.streamToken ?? ''
  const canSave =
    typeof data.canSaveToPearTube === 'boolean' ? data.canSaveToPearTube : data.canSave
  return {
    mode,
    streamUrl,
    token,
    canSave,
    filename: data.filename || '',
    sizeBytes: Number(data.sizeBytes) || 0
  }
}

async function findTrackerPeersWithin(swarm, infoHash, timeoutMs) {
  try {
    return await waitFor(
      async () => {
        const list = await queryTrackerNonSeederPeers(swarm, infoHash)
        return list.length > 0 ? list : null
      },
      { timeoutMs, intervalMs: 150, label: 'non-seeder peer on tracker' }
    )
  } catch {
    return []
  }
}

// ============================================================================
// F1: Embedded BitTorrent Engine Capabilities & Config (/v1/external/config)
// ============================================================================

test('F1.T1: default relay reports embedded torrent engine ready without external sidecar', async (t) => {
  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  const res = await relay.apiJson('/v1/external/config')
  assert.equal(res.status, 200)
  assertEmbeddedCapabilities(res.data.capabilities)
  assert.equal(res.data.capabilities.torrent.activeTorrents, 0)
  assert.equal(res.data.capabilities.torrent.cacheBytes, 0)
  assert.ok(Number.isFinite(res.data.capabilities.torrent.cacheMaxBytes))
  assert.ok(res.data.capabilities.torrent.cacheMaxBytes > 0)
})

test('F1.T2: PUT /v1/external/config updates and reflects embedded torrent knobs', async (t) => {
  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  const putRes = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: {
        enabled: true,
        cacheMaxMb: 256,
        maxConnections: 48,
        seedingEnabled: true,
        maxUploadKbps: 512,
        seedRatioLimit: 1.5,
        dhtEnabled: true
      }
    }
  })
  assert.equal(putRes.status, 200)
  assertEmbeddedCapabilities(putRes.data.capabilities)
  assert.equal(putRes.data.torrent.enabled, true)
  assert.equal(putRes.data.torrent.cacheMaxMb, 256)
  assert.equal(putRes.data.torrent.maxConnections, 48)
  assert.equal(putRes.data.torrent.seedingEnabled, true)
  assert.equal(putRes.data.torrent.maxUploadKbps, 512)
  assert.equal(putRes.data.torrent.seedRatioLimit, 1.5)
  assert.equal(putRes.data.torrent.dhtEnabled, true)
  assert.equal(putRes.data.capabilities.torrent.cacheMaxBytes, 256 * 1024 * 1024)
  assert.equal(putRes.data.capabilities.torrent.seedingEnabled, true)
})

test('F1.T3: POST /v1/external/test kind=torrent succeeds for embedded engine', async (t) => {
  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  const res = await relay.apiJson('/v1/external/test', {
    method: 'POST',
    body: { kind: 'torrent' }
  })
  assert.equal(res.status, 200)
  assert.equal(res.data.ok, true)
})

test('F1.T4: torrent config persists across relay restart with 0600 file permissions', async (t) => {
  const storageDir = mkdtempSync(join(tmpdir(), 'peartube-e2e-persist-'))
  chmodSync(storageDir, 0o700)
  onCleanup(t, () =>
    rmSync(storageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  )

  const relay1 = await startRelay({
    runtime: RUNTIME,
    env: { PEARTUBE_STORAGE: storageDir }
  })
  let relay1Closed = false
  onCleanup(t, async () => {
    if (!relay1Closed) await relay1.close()
  })

  const putRes = await relay1.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: {
        enabled: true,
        cacheMaxMb: 128,
        seedingEnabled: true,
        seedRatioLimit: 2.0
      }
    }
  })
  assert.equal(putRes.status, 200)
  await relay1.close()
  relay1Closed = true

  const cfgPath = join(storageDir, 'external-providers.json')
  assert.equal(existsSync(cfgPath), true)
  assert.equal(statSync(cfgPath).mode & 0o777, 0o600)

  const relay2 = await startRelay({
    runtime: RUNTIME,
    env: { PEARTUBE_STORAGE: storageDir }
  })
  onCleanup(t, () => relay2.close())

  const getRes = await relay2.apiJson('/v1/external/config')
  assert.equal(getRes.status, 200)
  assertEmbeddedCapabilities(getRes.data.capabilities)
  assert.equal(getRes.data.torrent.cacheMaxMb, 128)
  assert.equal(getRes.data.torrent.seedingEnabled, true)
  assert.equal(getRes.data.torrent.seedRatioLimit, 2.0)
})

test('F1.T5: disabling and re-enabling torrent toggles capabilities.torrent.mode cleanly', async (t) => {
  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  const offRes = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { torrent: { enabled: false } }
  })
  assert.equal(offRes.status, 200)
  assert.equal(offRes.data.capabilities.torrent.enabled, false)
  assert.equal(offRes.data.capabilities.torrent.available, false)
  assert.equal(offRes.data.capabilities.torrent.mode, 'disabled')

  const onRes = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { torrent: { enabled: true } }
  })
  assert.equal(onRes.status, 200)
  assertEmbeddedCapabilities(onRes.data.capabilities)
})

// ============================================================================
// F2: Magnet Resolution & Multi-File Selection (fileIdx / SxxEyy)
// ============================================================================

test('F2.T1: resolves single-file MKV magnet via Stremio indexer and streams exact bytes', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(96_000, 11)
  const fixture = swarm.addTorrentFixture({
    name: 'Single.Film.2024.1080p',
    files: [{ path: 'Single.Film.2024.1080p.mkv', data: mkv }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Single.Film.2024.1080p',
        filename: 'Single.Film.2024.1080p.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 25,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const searchRes = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Single Film', year: 2024 }
  })
  assert.equal(searchRes.status, 200)
  assert.ok(searchRes.data.candidates.length >= 1)

  const res = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: searchRes.data.candidates[0].id }
  })
  assert.equal(res.status, 200)
  const play = normalizePlayResult(res.data)
  assert.equal(play.mode, 'external')
  assert.match(play.streamUrl, /^\/v1\/external\/stream\/[0-9a-f]{48}$/)
  assert.equal(play.filename.endsWith('.mkv'), true)
  assert.equal(play.sizeBytes, mkv.length)

  const stream = await fetchStream(relay, play.streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(stream.buf.length, mkv.length)
  assert.equal(sha256Hex(stream.buf), fixture.files[0].sha256)
})

test('F2.T2: selects explicit fileIdx inside multi-file season pack', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const ep1 = buildSyntheticMp4(41_000, 21)
  const ep2 = buildSyntheticMkv(73_000, 22)
  const ep3 = buildSyntheticMp4(57_000, 23)
  const fixture = swarm.addTorrentFixture({
    name: 'SeasonPack',
    files: [
      { path: 'Ep01.mp4', data: ep1 },
      { path: 'Ep02.mkv', data: ep2 },
      { path: 'Ep03.mp4', data: ep3 }
    ]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0903747',
        season: 1,
        episode: 2,
        title: 'SeasonPack.S01E02.1080p',
        filename: 'Ep02.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 1,
        sizeBytes: ep2.length,
        seeders: 19,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const searchRes = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    body: {
      id: 'imdb:tt0903747:s01e02',
      type: 'series',
      season: 1,
      episode: 2,
      title: 'Breaking Bad'
    }
  })
  assert.equal(searchRes.status, 200)
  assert.ok(searchRes.data.candidates.length >= 1)

  const res = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: searchRes.data.candidates[0].id }
  })
  assert.equal(res.status, 200)
  const play = normalizePlayResult(res.data)
  assert.equal(play.sizeBytes, ep2.length)

  const stream = await fetchStream(relay, play.streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(stream.buf.length, ep2.length)
  verifyByteSlices(stream.buf, ep2, 0)
  assert.equal(sha256Hex(stream.buf), fixture.files[1].sha256)
})

test('F2.T3: auto-selects SxxEyy episode inside multi-file torrent when fileIdx is omitted', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const ep1 = buildSyntheticMp4(45_000, 31)
  const ep2 = buildSyntheticMkv(68_000, 32)
  const ep3 = buildSyntheticMp4(52_000, 33)
  const fixture = swarm.addTorrentFixture({
    name: 'Show.Season01',
    files: [
      { path: 'Show.S01E01.mp4', data: ep1 },
      { path: 'Show.S01E02.mkv', data: ep2 },
      { path: 'Show.S01E03.mp4', data: ep3 }
    ]
  })

  const { relay } = await setupTorznabTorrentRelay(t, {
    torrents: [
      {
        source: 'torznab',
        imdbId: 'tt0903747',
        season: 1,
        episode: 2,
        title: 'Show.S01.Complete.1080p',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: ep1.length + ep2.length + ep3.length,
        seeders: 30
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0903747:s01e02', type: 'series', season: 1, episode: 2, title: 'Show' }
  })
  assert.equal(playRes.status, 200)
  const play = normalizePlayResult(playRes.data)
  assert.equal(play.mode, 'external')
  assert.equal(play.sizeBytes, ep2.length)

  const stream = await fetchStream(relay, play.streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(stream.buf.length, ep2.length)
  verifyByteSlices(stream.buf, ep2, 0)
  assert.equal(sha256Hex(stream.buf), fixture.files[1].sha256)
})

test('F2.T4: selects largest video file (skipping sample & text) for movie magnet without fileIdx', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const sample = buildSyntheticMp4(22_000, 41)
  const readme = Buffer.from('PearTube test release notes\n', 'utf8')
  const feature = buildSyntheticMkv(112_000, 42)
  const fixture = swarm.addTorrentFixture({
    name: 'Movie.2024.1080p',
    files: [
      { path: 'Sample.mp4', data: sample },
      { path: 'readme.txt', data: readme },
      { path: 'Movie.2024.1080p.mkv', data: feature }
    ]
  })

  const { relay } = await setupTorznabTorrentRelay(t, {
    torrents: [
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'Movie.2024.1080p',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: sample.length + readme.length + feature.length,
        seeders: 44
      }
    ]
  })

  const searchRes = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Movie', year: 2024 }
  })
  assert.equal(searchRes.status, 200)
  assert.ok(searchRes.data.candidates.length >= 1)

  const res = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: searchRes.data.candidates[0].id }
  })
  assert.equal(res.status, 200)
  const play = normalizePlayResult(res.data)
  assert.equal(play.sizeBytes, feature.length)

  const stream = await fetchStream(relay, play.streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(stream.buf.length, feature.length)
  verifyByteSlices(stream.buf, feature, 0)
  assert.equal(sha256Hex(stream.buf), fixture.files[2].sha256)
})

test('F2.T5: POST /v1/external/play resolves magnet directly in cascade without debrid', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(80_000, 51)
  const fixture = swarm.addTorrentFixture({
    name: 'The.Matrix.1999.1080p',
    files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p',
        filename: 'The.Matrix.1999.1080p.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 35,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }
  })
  assert.equal(playRes.status, 200)
  const play = normalizePlayResult(playRes.data)
  assert.equal(play.mode, 'external')
  assert.match(play.streamUrl, /^\/v1\/external\/stream\/[0-9a-f]{48}$/)

  const stream = await fetchStream(relay, play.streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(sha256Hex(stream.buf), fixture.files[0].sha256)
})

// ============================================================================
// F3: Byte-Range Seekable Streaming & Performance Targets (HTTP 206 / HEAD)
// ============================================================================

test('F3.T1: HEAD on resolved torrent stream returns 200, Accept-Ranges, Content-Length, Content-Type', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mp4 = buildSyntheticMp4(128_000, 31)
  const fixture = swarm.addTorrentFixture({
    name: 'HeadProbe.2024',
    files: [{ path: 'HeadProbe.2024.mp4', data: mp4 }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'HeadProbe.2024',
        filename: 'HeadProbe.2024.mp4',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mp4.length,
        seeders: 15,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'HeadProbe' }
  })
  assert.equal(playRes.status, 200)

  const headRes = await fetchStream(relay, normalizePlayResult(playRes.data).streamUrl, {
    method: 'HEAD'
  })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('accept-ranges'), 'bytes')
  assert.equal(Number(headRes.headers.get('content-length')), mp4.length)
  assert.ok((headRes.headers.get('content-type') || '').includes('video/mp4'))
  assert.equal(headRes.buf.length, 0)
})

test('F3.T2: header, trailer, and suffix HTTP 206 Range reads return bit-exact slices', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(262_144, 61)
  const fixture = swarm.addTorrentFixture({
    name: 'RangeSlices.2024',
    files: [{ path: 'RangeSlices.2024.mkv', data: mkv }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'RangeSlices.2024',
        filename: 'RangeSlices.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 20,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'RangeSlices' }
  })
  assert.equal(playRes.status, 200)
  const { streamUrl } = normalizePlayResult(playRes.data)

  const headerSlice = await fetchStream(relay, streamUrl, {
    headers: { range: 'bytes=0-4095' }
  })
  assert.equal(headerSlice.status, 206)
  assert.equal(headerSlice.headers.get('content-range'), 'bytes 0-4095/262144')
  verifyByteSlices(headerSlice.buf, mkv, 0)

  const trailerSlice = await fetchStream(relay, streamUrl, {
    headers: { range: 'bytes=258048-262143' }
  })
  assert.equal(trailerSlice.status, 206)
  assert.equal(trailerSlice.headers.get('content-range'), 'bytes 258048-262143/262144')
  verifyByteSlices(trailerSlice.buf, mkv, 258_048)

  const suffixSlice = await fetchStream(relay, streamUrl, {
    headers: { range: 'bytes=-2048' }
  })
  assert.equal(suffixSlice.status, 206)
  assert.equal(suffixSlice.headers.get('content-range'), 'bytes 260096-262143/262144')
  verifyByteSlices(suffixSlice.buf, mkv, 260_096)
})

test('F3.T3: multi-piece backward and forward mid-file seeks return bit-exact slices', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(524_288, 71)
  const fixture = swarm.addTorrentFixture({
    name: 'SeekJump.2024',
    files: [{ path: 'SeekJump.2024.mkv', data: mkv }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'SeekJump.2024',
        filename: 'SeekJump.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 20,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'SeekJump' }
  })
  assert.equal(playRes.status, 200)
  const { streamUrl } = normalizePlayResult(playRes.data)

  const seeks = [
    [300_000, 325_000],
    [48_000, 66_000],
    [410_000, 440_000],
    [15_000, 35_000]
  ]
  for (const [start, end] of seeks) {
    const res = await fetchStream(relay, streamUrl, {
      headers: { range: `bytes=${start}-${end}` }
    })
    assert.equal(res.status, 206)
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${mkv.length}`)
    assert.equal(res.buf.length, end - start + 1)
    verifyByteSlices(res.buf, mkv, start)
  }
})

test('F3.T4: full sequential GET stream matches fixture SHA-256', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mp4 = buildSyntheticMp4(393_216, 81)
  const fixture = swarm.addTorrentFixture({
    name: 'Sequential.2024',
    files: [{ path: 'Sequential.2024.mp4', data: mp4 }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Sequential.2024',
        filename: 'Sequential.2024.mp4',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mp4.length,
        seeders: 22,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Sequential' }
  })
  assert.equal(playRes.status, 200)

  const stream = await fetchStream(relay, normalizePlayResult(playRes.data).streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(stream.buf.length, 393_216)
  assert.equal(sha256Hex(stream.buf), fixture.files[0].sha256)
})

test('F3.T5: startup latency, seek latency, and sequential throughput meet local swarm SLA', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 32768 })
  onCleanup(t, () => swarm.close())

  const sizeBytes = 2 * 1024 * 1024
  const mkv = buildSyntheticMkv(sizeBytes, 91)
  const fixture = swarm.addTorrentFixture({
    name: 'PerfSla.2024',
    files: [{ path: 'PerfSla.2024.mkv', data: mkv }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'PerfSla.2024',
        filename: 'PerfSla.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes,
        seeders: 30,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const startup = await measureTiming(async () => {
    const playRes = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', type: 'movie', title: 'PerfSla' }
    })
    assert.equal(playRes.status, 200)
    const { streamUrl } = normalizePlayResult(playRes.data)
    const first = await fetchStream(relay, streamUrl, {
      headers: { range: 'bytes=0-16383' }
    })
    assert.equal(first.status, 206)
    verifyByteSlices(first.buf, mkv, 0)
    return streamUrl
  })
  assert.ok(
    startup.elapsedMs < 10_000,
    `Expected startup < 10000ms, got ${startup.elapsedMs.toFixed(1)}ms`
  )

  const seek = await measureTiming(async () => {
    const res = await fetchStream(relay, startup.result, {
      headers: { range: 'bytes=1572864-1589247' }
    })
    assert.equal(res.status, 206)
    verifyByteSlices(res.buf, mkv, 1_572_864)
  })
  assert.ok(seek.elapsedMs < 4_000, `Expected seek < 4000ms, got ${seek.elapsedMs.toFixed(1)}ms`)

  const seq = await measureTiming(async () => {
    const full = await fetchStream(relay, startup.result, { timeoutMs: 30_000 })
    assert.equal(full.status, 200)
    assert.equal(full.buf.length, sizeBytes)
    assert.equal(sha256Hex(full.buf), fixture.files[0].sha256)
  })
  const mbps = sizeBytes / (1024 * 1024) / Math.max(seq.elapsedMs / 1000, 0.001)
  assert.ok(mbps >= 1.0, `Expected sequential throughput >= 1.0 MB/s, got ${mbps.toFixed(2)} MB/s`)
})

// ============================================================================
// F4: Bounded Cache, Seeding/Upload Limits & Clean Session Teardown
// ============================================================================

test('F4.T1: capabilities().torrent tracks activeTorrents and bounds cacheBytes <= cacheMaxBytes', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(262_144, 101)
  const fixture = swarm.addTorrentFixture({
    name: 'CacheBound.2024',
    files: [{ path: 'CacheBound.2024.mkv', data: mkv }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrentConfig: { cacheMaxMb: 64 },
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'CacheBound.2024',
        filename: 'CacheBound.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 18,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'CacheBound' }
  })
  assert.equal(playRes.status, 200)

  const stream = await fetchStream(relay, normalizePlayResult(playRes.data).streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(stream.buf.length, mkv.length)

  const cfgRes = await relay.apiJson('/v1/external/config')
  assert.equal(cfgRes.status, 200)
  const tCaps = cfgRes.data.capabilities.torrent
  assert.ok(tCaps.activeTorrents >= 1)
  assert.equal(tCaps.cacheMaxBytes, 64 * 1024 * 1024)
  assert.ok(tCaps.cacheBytes > 0)
  assert.ok(tCaps.cacheBytes <= tCaps.cacheMaxBytes)
})

test('F4.T2: seedingEnabled=true allows tracker-discovered peer to leech verified pieces from relay', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(131_072, 111)
  const fixture = swarm.addTorrentFixture({
    name: 'SeedOn.2024',
    files: [{ path: 'SeedOn.2024.mkv', data: mkv }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrentConfig: { seedingEnabled: true, maxUploadKbps: 0, seedRatioLimit: 2.0 },
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'SeedOn.2024',
        filename: 'SeedOn.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 18,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'SeedOn' }
  })
  assert.equal(playRes.status, 200)

  const stream = await fetchStream(relay, normalizePlayResult(playRes.data).streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(sha256Hex(stream.buf), fixture.files[0].sha256)

  const relayPeer = await waitFor(
    async () => {
      const peers = await queryTrackerNonSeederPeers(swarm, fixture.infoHash)
      return peers[0] || null
    },
    { timeoutMs: 10_000, intervalMs: 150, label: 'relay peer announcement on tracker' }
  )

  const leech = await swarm.createLeecher(fixture.magnet, {
    peerAddr: relayPeer,
    timeoutMs: 12_000
  })
  assert.equal(leech.selectedFile.sha256, fixture.files[0].sha256)
})

test('F4.T3: seedingEnabled=false prevents relay from uploading pieces to external leecher', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(131_072, 121)
  const fixture = swarm.addTorrentFixture({
    name: 'SeedOff.2024',
    files: [{ path: 'SeedOff.2024.mkv', data: mkv }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrentConfig: { seedingEnabled: false },
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'SeedOff.2024',
        filename: 'SeedOff.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 18,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'SeedOff' }
  })
  assert.equal(playRes.status, 200)

  const stream = await fetchStream(relay, normalizePlayResult(playRes.data).streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(sha256Hex(stream.buf), fixture.files[0].sha256)

  const cfgRes = await relay.apiJson('/v1/external/config')
  assert.equal(cfgRes.status, 200)
  assert.equal(cfgRes.data.capabilities.torrent.seedingEnabled, false)
  assert.ok(cfgRes.data.capabilities.torrent.activeTorrents >= 1)

  const peers = await findTrackerPeersWithin(swarm, fixture.infoHash, 1_500)
  if (peers.length > 0) {
    await assert.rejects(
      () =>
        swarm.createLeecher(fixture.magnet, { peerAddr: peers[0], maxBytes: 1, timeoutMs: 3_000 }),
      /timed out|closed|choked|reset|ECONNREFUSED|EOF|metadata/i
    )
  } else {
    const finalPeers = await queryTrackerNonSeederPeers(swarm, fixture.infoHash)
    assert.equal(finalPeers.length, 0)
  }
})

test('F4.T4: live PUT /v1/external/config updates maxUploadKbps without breaking active stream', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(131_072, 131)
  const fixture = swarm.addTorrentFixture({
    name: 'LiveKnob.2024',
    files: [{ path: 'LiveKnob.2024.mkv', data: mkv }]
  })

  const { relay } = await setupStremioTorrentRelay(t, {
    torrentConfig: { seedingEnabled: true, maxUploadKbps: 0 },
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'LiveKnob.2024',
        filename: 'LiveKnob.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 18,
        trackers: [swarm.trackerUrl]
      }
    ]
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'LiveKnob' }
  })
  assert.equal(playRes.status, 200)
  const { streamUrl } = normalizePlayResult(playRes.data)

  const headSlice = await fetchStream(relay, streamUrl, {
    headers: { range: 'bytes=0-4095' }
  })
  assert.equal(headSlice.status, 206)
  verifyByteSlices(headSlice.buf, mkv, 0)

  const putRes = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { torrent: { enabled: true, seedingEnabled: true, maxUploadKbps: 256 } }
  })
  assert.equal(putRes.status, 200)
  assert.equal(putRes.data.torrent.maxUploadKbps, 256)

  const midSlice = await fetchStream(relay, streamUrl, {
    headers: { range: 'bytes=32768-49151' }
  })
  assert.equal(midSlice.status, 206)
  verifyByteSlices(midSlice.buf, mkv, 32_768)
})

test('F4.T5: relay.close() cleanly tears down torrent sessions, processes, and storageDir', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(131_072, 141)
  const fixture = swarm.addTorrentFixture({
    name: 'Teardown.2024',
    files: [{ path: 'Teardown.2024.mkv', data: mkv }]
  })

  const eco = await startMockEcosystem({
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Teardown.2024',
        filename: 'Teardown.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 18,
        trackers: [swarm.trackerUrl]
      }
    ]
  })
  onCleanup(t, () => eco.close())

  const relay = await startRelay({ runtime: RUNTIME })
  let relayClosed = false
  onCleanup(t, async () => {
    if (!relayClosed) await relay.close()
  })

  const cfgRes = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })
  assert.equal(cfgRes.status, 200)

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Teardown' }
  })
  assert.equal(playRes.status, 200)

  const stream = await fetchStream(relay, normalizePlayResult(playRes.data).streamUrl)
  assert.equal(stream.status, 200)
  assert.equal(sha256Hex(stream.buf), fixture.files[0].sha256)

  await relay.close()
  relayClosed = true

  assert.equal(isPidAlive(relay.pid), false)
  assert.equal(existsSync(relay.storageDir), false)
  await waitFor(() => swarm.stats(fixture.infoHash).connectedPeers === 0, {
    timeoutMs: 5_000,
    intervalMs: 50,
    label: 'swarm connectedPeers drop to 0 after relay close'
  })
})
