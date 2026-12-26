import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { request as httpRequest } from 'node:http'

import { verifyByteSlices, waitFor } from './lib/assertions.mjs'
import {
  bencodeDecode,
  buildSyntheticMkv,
  buildSyntheticMp4,
  createLocalSwarm
} from './lib/local-torrent-swarm.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { freePort, startRelay } from './lib/relay-harness.mjs'

const RUNTIME = process.env.PEARTUBE_E2E_RUNTIME === 'rust' ? 'rust' : 'js'

function createCleanup(t) {
  const cleanups = []
  t.after(async () => {
    const errs = []
    while (cleanups.length) {
      const fn = cleanups.pop()
      try {
        await fn()
      } catch (err) {
        errs.push(err)
      }
    }
    if (errs.length === 1) throw errs[0]
    if (errs.length > 1) throw new AggregateError(errs, 'Teardown failed')
  })
  return (fn) => cleanups.push(fn)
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
  for (let i = 0; i < buf.length; i++) out += '%' + buf[i].toString(16).padStart(2, '0')
  return out
}

function decodeCompactPeers(buf) {
  const peers = []
  for (let i = 0; i + 6 <= buf.length; i += 6) {
    const ip = `${buf[i]}.${buf[i + 1]}.${buf[i + 2]}.${buf[i + 3]}`
    const port = buf.readUInt16BE(i + 4)
    peers.push({ ip, port })
  }
  return peers
}

async function discoverRelayPeers(swarm, infoHash) {
  const rawHash = Buffer.from(infoHash, 'hex')
  const rawPeer = randomBytes(20)
  const sep = swarm.trackerUrl.includes('?') ? '&' : '?'
  const url = `${swarm.trackerUrl}${sep}info_hash=${encodePercent(rawHash)}&peer_id=${encodePercent(rawPeer)}&port=0&compact=1`
  const res = await fetch(url, { signal: AbortSignal.timeout(5_000) })
  if (res.status !== 200) return []
  const dict = bencodeDecode(Buffer.from(await res.arrayBuffer()))
  if (!Buffer.isBuffer(dict?.peers)) return []
  return decodeCompactPeers(dict.peers).filter((p) => p.port !== swarm.seederPort && p.port > 0)
}

async function fetchStream(relay, streamUrl, init = {}) {
  const res = await fetch(`${relay.url}${streamUrl}`, {
    method: init.method || 'GET',
    headers: init.headers || {},
    signal: init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 20_000)
  })
  const buf = Buffer.from(await res.arrayBuffer())
  return { status: res.status, headers: res.headers, buf }
}

async function setupStremioTorrent(relay, eco, torrents, torrentCfg = {}) {
  eco.setTorrents(torrents)
  const res = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false, ...torrentCfg },
      indexers: [
        {
          type: 'stremio',
          name: 'MockStremio',
          url: `${eco.baseUrl}/stremio`,
          enabled: true
        }
      ]
    }
  })
  assert.equal(
    res.status,
    200,
    `Expected PUT /v1/external/config 200, got ${res.status}: ${res.text}`
  )
  return res.data
}

async function searchFirstCandidate(relay, searchBody) {
  const search = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    body: searchBody
  })
  assert.equal(search.status, 200, `Expected search 200, got ${search.status}: ${search.text}`)
  assert.ok(
    Array.isArray(search.data?.candidates) && search.data.candidates.length >= 1,
    'Expected >= 1 candidate'
  )
  return search.data.candidates[0]
}

// ===========================================================================
// F1: Embedded BitTorrent Engine Capabilities & Config Boundaries (5 tests)
// ===========================================================================

test('F1.B1: privateRouting=true forces dhtEnabled=false, shareMagnetIndex=false, and blocks clearnet external play with 403', async (t) => {
  const defer = createCleanup(t)
  const relay = await startRelay({
    runtime: RUNTIME,
    env: { PEARTUBE_PRIVATE_ROUTING: '1' }
  })
  defer(() => relay.close())

  const putRes = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: true },
      shareMagnetIndex: true
    }
  })
  assert.equal(putRes.status, 200)
  assert.equal(putRes.data.torrent?.dhtEnabled, false, 'privateRouting must force dhtEnabled=false')
  assert.equal(
    putRes.data.shareMagnetIndex,
    false,
    'privateRouting must force shareMagnetIndex=false'
  )
  assert.equal(putRes.data.capabilities?.torrent?.mode, 'embedded')
  assert.equal(putRes.data.capabilities?.torrent?.available, true)

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix' }
  })
  assert.equal(playRes.status, 403)
})

test('F1.B2: PUT /v1/external/config clamps cacheMaxMb [64, 32768] and maxConnections [8, 256]', async (t) => {
  const defer = createCleanup(t)
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const low = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { torrent: { enabled: true, dhtEnabled: false, cacheMaxMb: 1, maxConnections: 1 } }
  })
  assert.equal(low.status, 200)
  assert.equal(low.data.torrent?.cacheMaxMb, 64)
  assert.equal(low.data.torrent?.maxConnections, 8)
  assert.equal(low.data.capabilities?.torrent?.cacheMaxBytes, 64 * 1024 * 1024)

  const high = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false, cacheMaxMb: 999_999, maxConnections: 9_999 }
    }
  })
  assert.equal(high.status, 200)
  assert.equal(high.data.torrent?.cacheMaxMb, 32768)
  assert.equal(high.data.torrent?.maxConnections, 256)
  assert.equal(high.data.capabilities?.torrent?.cacheMaxBytes, 32768 * 1024 * 1024)
})

test('F1.B3: rejects invalid torrent.engineUrl and clamps/rejects negative upload or ratio limits', async (t) => {
  const defer = createCleanup(t)
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const badUrl = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { torrent: { enabled: true, dhtEnabled: false, engineUrl: 'ftp://not-http.local' } }
  })
  assert.equal(badUrl.status, 400)

  const negLimits = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { torrent: { enabled: true, dhtEnabled: false, maxUploadKbps: -10, seedRatioLimit: -2 } }
  })
  assert.ok(
    negLimits.status === 400 || negLimits.status === 200,
    `Expected 400 or clamped 200, got ${negLimits.status}`
  )
  const current = await relay.apiJson('/v1/external/config')
  assert.equal(current.status, 200)
  assert.ok(
    Number(current.data.torrent?.maxUploadKbps) >= 0,
    'maxUploadKbps must never be stored negative'
  )
  assert.ok(
    Number(current.data.torrent?.seedRatioLimit) >= 0,
    'seedRatioLimit must never be stored negative'
  )
})

test('F1.B4: requireOwner rejects missing token (401), foreign Origin (403), and DNS-rebound Host (403) on /v1/external/*', async (t) => {
  const defer = createCleanup(t)
  const relay = await startRelay({ runtime: RUNTIME, token: 'secret-tok-f1' })
  defer(() => relay.close())

  const endpoints = [
    ['GET', '/v1/external/config'],
    ['PUT', '/v1/external/config'],
    ['POST', '/v1/external/test'],
    ['POST', '/v1/external/search'],
    ['POST', '/v1/external/resolve'],
    ['POST', '/v1/external/play']
  ]
  for (const [method, path] of endpoints) {
    const res = await relay.apiJson(path, { method, noAuth: true })
    assert.equal(
      res.status,
      401,
      `Expected 401 on unauthenticated ${method} ${path}, got ${res.status}`
    )
    assert.equal(res.headers.get('access-control-allow-origin'), null)
  }

  const badOrigin = await relay.apiJson('/v1/external/config', {
    headers: { origin: 'https://evil.example' }
  })
  assert.equal(badOrigin.status, 403)

  const openRelay = await startRelay({ runtime: RUNTIME, token: '' })
  defer(() => openRelay.close())
  const hostUrl = new URL(openRelay.url)
  const reboundStatus = await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: hostUrl.hostname,
        port: Number(hostUrl.port),
        path: '/v1/external/config',
        method: 'GET',
        headers: { host: `evil.example:${hostUrl.port}` }
      },
      (res) => {
        res.resume()
        res.once('end', () => resolve(res.statusCode))
      }
    )
    req.setTimeout(5_000, () => req.destroy(new Error('DNS-rebind request timed out')))
    req.once('error', reject)
    req.end()
  })
  assert.equal(reboundStatus, 403)
})

test('F1.B5: resolving magnet with torrent.enabled=false reports disabled mode and returns 4xx without hanging', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(32_768, 5)
  const fixture = swarm.addTorrentFixture({
    name: 'DisabledEngineFilm',
    files: [{ path: 'Disabled.mkv', data: mkv }]
  })

  const cfg = await setupStremioTorrent(
    relay,
    eco,
    [
      {
        imdbId: 'tt0133093',
        title: 'Disabled.Engine.Film.1080p',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        trackers: [swarm.trackerUrl]
      }
    ],
    { enabled: false }
  )

  assert.equal(cfg.capabilities?.torrent?.enabled, false)
  assert.equal(cfg.capabilities?.torrent?.mode, 'disabled')

  const cand = await searchFirstCandidate(relay, {
    id: 'imdb:tt0133093',
    type: 'movie',
    title: 'Disabled'
  })
  const res = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id },
    timeoutMs: 10_000
  })
  assert.ok(
    res.status >= 400 && res.status < 500,
    `Expected 4xx when torrent disabled, got ${res.status}`
  )
})

// ===========================================================================
// F2: Magnet Resolution & Multi-File Selection Boundaries (5 tests)
// ===========================================================================

test('F2.B1: out-of-bounds fileIdx (too large, negative, >4095) returns clean error and leaves relay healthy', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const ep1 = buildSyntheticMkv(32_768, 11)
  const ep2 = buildSyntheticMkv(32_768, 12)
  const fixture = swarm.addTorrentFixture({
    name: 'TwoEpPack',
    files: [
      { path: 'Show.S01E01.mkv', data: ep1 },
      { path: 'Show.S01E02.mkv', data: ep2 }
    ]
  })

  for (const badIdx of [99, -5, 5000]) {
    await setupStremioTorrent(relay, eco, [
      {
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Show.S01E01.1080p',
        infoHash: fixture.infoHash,
        fileIdx: badIdx,
        sizeBytes: ep1.length,
        trackers: [swarm.trackerUrl]
      }
    ])
    const cand = await searchFirstCandidate(relay, {
      id: 'imdb:tt0903747:s01e01',
      type: 'series',
      season: 1,
      episode: 1
    })
    const badRes = await relay.apiJson('/v1/external/resolve', {
      method: 'POST',
      body: { candidateId: cand.id }
    })
    assert.notEqual(badRes.status, 501, 'Embedded torrent engine must be active (never 501)')
    assert.notEqual(badRes.status, 500, `Out-of-bounds fileIdx=${badIdx} must not return HTTP 500`)
    assert.ok(
      badRes.status >= 400 && badRes.status < 600,
      `Expected clean error status for fileIdx=${badIdx}, got ${badRes.status}`
    )
  }

  await setupStremioTorrent(relay, eco, [
    {
      imdbId: 'tt0903747',
      season: 1,
      episode: 1,
      title: 'Show.S01E01.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: ep1.length,
      trackers: [swarm.trackerUrl]
    }
  ])
  const goodCand = await searchFirstCandidate(relay, {
    id: 'imdb:tt0903747:s01e01',
    type: 'series',
    season: 1,
    episode: 1
  })
  const goodRes = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: goodCand.id }
  })
  assert.equal(
    goodRes.status,
    200,
    `Expected 200 after bad fileIdx attempts, got ${goodRes.status}: ${goodRes.text}`
  )
  assert.equal(goodRes.data.sizeBytes, ep1.length)
  const stream = await fetchStream(relay, goodRes.data.streamUrl)
  assert.equal(stream.status, 200)
  verifyByteSlices(stream.buf, ep1, 0)
})

test('F2.B2: torrent containing only non-video files (txt/jpg/nfo) rejects auto-selection cleanly', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const fixture = swarm.addTorrentFixture({
    name: 'NonVideoBundle',
    files: [
      { path: 'readme.txt', data: Buffer.from('just text\n'.repeat(120)) },
      { path: 'poster.jpg', data: randomBytes(2_048) },
      { path: 'release.nfo', data: Buffer.from('NFO INFO\n'.repeat(64)) }
    ]
  })

  eco.setTorrents([
    {
      source: 'torznab',
      imdbId: 'tt0133093',
      title: 'NonVideo.Bundle.2024',
      infoHash: fixture.infoHash,
      magnet: fixture.magnet,
      sizeBytes: 4_096
    }
  ])
  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab`, enabled: true }
      ]
    }
  })

  const cand = await searchFirstCandidate(relay, {
    id: 'imdb:tt0133093',
    type: 'movie',
    title: 'NonVideo'
  })
  const res = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.notEqual(res.status, 501, 'Embedded torrent engine must be active (never 501)')
  assert.notEqual(res.status, 500, 'Non-video-only torrent must not return HTTP 500')
  assert.ok(
    res.status >= 400 && res.status < 600,
    `Expected error on non-video-only torrent, got ${res.status}`
  )

  const st = await relay.apiJson('/v1/status')
  assert.equal(st.status, 200)
})

test('F2.B3: dead-peer magnet fails cleanly within bounded timeout without crashing relay', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const deadPort = await freePort()
  const deadHash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  eco.setTorrents([
    {
      source: 'torznab',
      imdbId: 'tt0133093',
      title: 'Dead.Swarm.Movie.1080p',
      infoHash: deadHash,
      magnet: `magnet:?xt=urn:btih:${deadHash}&tr=${encodeURIComponent(`http://127.0.0.1:${deadPort}/announce`)}`,
      sizeBytes: 1_048_576
    }
  ])
  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab`, enabled: true }
      ]
    }
  })

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const res = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id },
    timeoutMs: 25_000
  })
  assert.notEqual(res.status, 501, 'Embedded torrent engine must be active (never 501)')
  assert.notEqual(res.status, 500, 'Dead peer magnet must not return HTTP 500')
  assert.ok(
    res.status >= 400 && res.status < 600,
    `Expected error on dead peer magnet, got ${res.status}`
  )

  const st = await relay.apiJson('/v1/status')
  assert.equal(st.status, 200)
})

test('F2.B4: unknown candidateId and malformed BTIH magnet return clean 4xx errors', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const missing = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: 'deadbeef00000000' }
  })
  assert.equal(missing.status, 404)

  const emptyBody = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: {}
  })
  assert.ok(
    emptyBody.status === 400 || emptyBody.status === 404,
    `Expected 400/404, got ${emptyBody.status}`
  )

  eco.setTorrents([
    {
      source: 'torznab',
      imdbId: 'tt0133093',
      title: 'Broken.Magnet.1080p',
      infoHash: 'NOT_HEX_BTIH',
      magnet: 'magnet:?xt=urn:btih:NOT_HEX_BTIH&dn=Broken',
      sizeBytes: 1_048_576
    }
  ])
  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab`, enabled: true }
      ]
    }
  })

  const search = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(search.status, 200)
  if (search.data?.candidates?.length > 0) {
    const res = await relay.apiJson('/v1/external/resolve', {
      method: 'POST',
      body: { candidateId: search.data.candidates[0].id }
    })
    assert.notEqual(res.status, 501, 'Embedded torrent engine must be active (never 501)')
    assert.notEqual(res.status, 500, 'Malformed BTIH magnet must not return HTTP 500')
    assert.ok(res.status >= 400 && res.status < 600)
  }

  const st = await relay.apiJson('/v1/status')
  assert.equal(st.status, 200)
})

test('F2.B5: 0-byte file in torrent fails cleanly or serves 0-byte Content-Length without crashing', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const fixture = swarm.addTorrentFixture({
    name: 'ZeroByteMkv',
    files: [{ path: 'empty.mkv', data: Buffer.alloc(0) }]
  })

  await setupStremioTorrent(relay, eco, [
    {
      imdbId: 'tt0133093',
      title: 'ZeroByte.Mkv.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: 0,
      trackers: [swarm.trackerUrl]
    }
  ])

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const res = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })

  assert.notEqual(res.status, 501, 'Embedded torrent engine must be active (never 501)')
  if (res.status === 200) {
    const head = await fetchStream(relay, res.data.streamUrl, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(Number(head.headers.get('content-length')), 0)
    const rangeRes = await fetchStream(relay, res.data.streamUrl, {
      headers: { range: 'bytes=0-10' }
    })
    assert.equal(rangeRes.status, 416)
  } else {
    assert.notEqual(res.status, 500, '0-byte torrent must not return HTTP 500')
    assert.ok(res.status >= 400 && res.status < 600)
  }

  const st = await relay.apiJson('/v1/status')
  assert.equal(st.status, 200)
})

// ===========================================================================
// F3: Byte-Range Seekable Streaming & HTTP Edge Boundaries (5 tests)
// ===========================================================================

test('F3.B1: out-of-bounds Range header returns 416 Range Not Satisfiable', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(65_536, 21)
  const fixture = swarm.addTorrentFixture({
    name: 'OobRangeMkv',
    files: [{ path: 'OobRange.mkv', data: mkv }]
  })
  await setupStremioTorrent(relay, eco, [
    {
      imdbId: 'tt0133093',
      title: 'OobRange.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const resolved = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(resolved.status, 200)

  const out = await fetchStream(relay, resolved.data.streamUrl, {
    headers: { range: 'bytes=70000-80000' }
  })
  assert.equal(out.status, 416)
  assert.equal(out.headers.get('content-range'), `bytes */${mkv.length}`)
})

test('F3.B2: inverted or malformed Range header returns 416 or safe 200 without 500', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(65_536, 22)
  const fixture = swarm.addTorrentFixture({
    name: 'MalformedRangeMkv',
    files: [{ path: 'MalformedRange.mkv', data: mkv }]
  })
  await setupStremioTorrent(relay, eco, [
    {
      imdbId: 'tt0133093',
      title: 'MalformedRange.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const resolved = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(resolved.status, 200)

  const inverted = await fetchStream(relay, resolved.data.streamUrl, {
    headers: { range: 'bytes=5000-1000' }
  })
  assert.equal(inverted.status, 416)

  const garbage = await fetchStream(relay, resolved.data.streamUrl, {
    headers: { range: 'bytes=invalid-range' }
  })
  assert.ok(
    garbage.status === 416 || garbage.status === 200,
    `Expected 416 or 200, got ${garbage.status}`
  )
  if (garbage.status === 200) {
    assert.equal(garbage.buf.length, mkv.length)
    verifyByteSlices(garbage.buf, mkv, 0)
  }
})

test('F3.B3: Range extending past EOF clamps end byte to sizeBytes - 1', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(65_536, 23)
  const fixture = swarm.addTorrentFixture({
    name: 'ClampEofMkv',
    files: [{ path: 'ClampEof.mkv', data: mkv }]
  })
  await setupStremioTorrent(relay, eco, [
    {
      imdbId: 'tt0133093',
      title: 'ClampEof.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const resolved = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(resolved.status, 200)

  const clamped = await fetchStream(relay, resolved.data.streamUrl, {
    headers: { range: 'bytes=65024-999999' }
  })
  assert.equal(clamped.status, 206)
  assert.equal(clamped.headers.get('content-range'), 'bytes 65024-65535/65536')
  assert.equal(clamped.buf.length, 512)
  verifyByteSlices(clamped.buf, mkv, 65024)
})

test('F3.B4: mid-stream client socket abort does not crash relay or break next stream request', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(524_288, 24)
  const fixture = swarm.addTorrentFixture({
    name: 'ClientAbortMkv',
    files: [{ path: 'ClientAbort.mkv', data: mkv }]
  })
  await setupStremioTorrent(relay, eco, [
    {
      imdbId: 'tt0133093',
      title: 'ClientAbort.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const resolved = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(resolved.status, 200)

  const ac = new AbortController()
  const res = await fetch(`${relay.url}${resolved.data.streamUrl}`, { signal: ac.signal })
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  const first = await reader.read()
  assert.ok(first.value && first.value.length > 0)
  ac.abort()
  await reader.cancel().catch((err) => {
    void err
  })

  await waitFor(async () => (await relay.apiJson('/v1/status')).status === 200, {
    timeoutMs: 5_000,
    intervalMs: 50,
    label: 'relay healthy after client socket abort'
  })

  const next = await fetchStream(relay, resolved.data.streamUrl, {
    headers: { range: 'bytes=262144-278527' }
  })
  assert.equal(next.status, 206)
  verifyByteSlices(next.buf, mkv, 262144)
})

test('F3.B5: invalid stream token format and unknown 48-hex token return 404', async (t) => {
  const defer = createCleanup(t)
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const unknownHex = await fetchStream(relay, `/v1/external/stream/${'0'.repeat(48)}`)
  assert.equal(unknownHex.status, 404)

  const badFormat = await fetchStream(relay, '/v1/external/stream/not-48-hex')
  assert.equal(badFormat.status, 404)
})

// ===========================================================================
// F4: Bounded Cache, Seeding/Upload Limits & Teardown Boundaries (6 tests)
// ===========================================================================

test('F4.B1: disabling torrent mid-session tears down active torrents and drops swarm peers', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(131_072, 41)
  const fixture = swarm.addTorrentFixture({
    name: 'DisableMidSession',
    files: [{ path: 'DisableMidSession.mkv', data: mkv }]
  })
  await setupStremioTorrent(relay, eco, [
    {
      imdbId: 'tt0133093',
      title: 'DisableMidSession.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const resolved = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(resolved.status, 200)

  const headSlice = await fetchStream(relay, resolved.data.streamUrl, {
    headers: { range: 'bytes=0-4095' }
  })
  assert.equal(headSlice.status, 206)

  const cfgBefore = await relay.apiJson('/v1/external/config')
  assert.ok(cfgBefore.data.capabilities?.torrent?.activeTorrents >= 1)

  const disabled = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { torrent: { enabled: false, dhtEnabled: false } }
  })
  assert.equal(disabled.status, 200)

  await waitFor(
    async () => {
      const cfg = await relay.apiJson('/v1/external/config')
      return (
        cfg.data.capabilities?.torrent?.activeTorrents === 0 &&
        swarm.stats(fixture.infoHash).connectedPeers === 0
      )
    },
    { timeoutMs: 8_000, intervalMs: 100, label: 'activeTorrents and connectedPeers drop to 0' }
  )
})

test('F4.B2: seedRatioLimit stops relay uploading to local leecher once ratio cap is reached', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(131_072, 42)
  const fixture = swarm.addTorrentFixture({
    name: 'RatioLimitMkv',
    files: [{ path: 'RatioLimit.mkv', data: mkv }]
  })
  await setupStremioTorrent(
    relay,
    eco,
    [
      {
        imdbId: 'tt0133093',
        title: 'RatioLimit.1080p',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        trackers: [swarm.trackerUrl]
      }
    ],
    { enabled: true, seedingEnabled: true, maxUploadKbps: 0, seedRatioLimit: 1.0 }
  )

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const resolved = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(resolved.status, 200)

  const full = await fetchStream(relay, resolved.data.streamUrl)
  assert.equal(full.status, 200)
  assert.equal(full.buf.length, mkv.length)

  const relayPeers = await waitFor(
    async () => {
      const peers = await discoverRelayPeers(swarm, fixture.infoHash)
      return peers.length ? peers : null
    },
    { timeoutMs: 8_000, intervalMs: 150, label: 'relay peer announcement on tracker' }
  )

  const leech1 = await swarm.createLeecher(fixture.magnet, {
    peerAddr: relayPeers[0],
    timeoutMs: 12_000
  })
  assert.equal(leech1.selectedFile.sha256, fixture.files[0].sha256)

  // Ratio 1.0 has now been met/exceeded; a subsequent leecher from the relay must be stopped/refused with 0 bytes transferred.
  const beforeBytes = swarm.stats(fixture.infoHash).leecherDownloadedBytes
  await waitFor(
    async () => {
      const peersAfter = await discoverRelayPeers(swarm, fixture.infoHash)
      if (!peersAfter.length) return true
      try {
        const probe = await swarm.createLeecher(fixture.magnet, {
          peerAddr: peersAfter[0],
          timeoutMs: 2_000,
          maxBytes: 1
        })
        if (probe.bytesDownloaded > 0) return false
        assert.equal(swarm.stats(fixture.infoHash).leecherDownloadedBytes, beforeBytes)
        return true
      } catch (err) {
        const msg = String(err?.message || '')
        const expectedRefusal =
          /ECONNREFUSED|ECONNRESET|EPIPE|closed connection|rejected metadata|Leecher timed out/i.test(
            msg
          )
        assert.ok(expectedRefusal, `Unexpected leecher error while verifying ratio cap: ${msg}`)
        assert.equal(swarm.stats(fixture.infoHash).leecherDownloadedBytes, beforeBytes)
        return true
      }
    },
    { timeoutMs: 8_000, intervalMs: 250, label: 'relay stops seeding after seedRatioLimit=1.0' }
  )
})

test('F4.B3: 3 concurrent torrent streams isolate bytes cleanly and tear down to 0 peers', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const blobs = [
    buildSyntheticMkv(98_304, 101),
    buildSyntheticMp4(98_304, 102),
    buildSyntheticMkv(98_304, 103)
  ]
  const fixtures = blobs.map((data, idx) =>
    swarm.addTorrentFixture({
      name: `Concurrent${idx}`,
      files: [{ path: `Concurrent${idx}.${idx === 1 ? 'mp4' : 'mkv'}`, data }]
    })
  )

  const mockItems = fixtures.map((fix, idx) => ({
    imdbId: `tt013309${idx}`,
    title: `Concurrent.Film.${idx}.1080p`,
    infoHash: fix.infoHash,
    fileIdx: 0,
    sizeBytes: blobs[idx].length,
    trackers: [swarm.trackerUrl]
  }))
  await setupStremioTorrent(relay, eco, mockItems, { enabled: true })

  const resolvedStreams = []
  for (let i = 0; i < fixtures.length; i++) {
    const cand = await searchFirstCandidate(relay, { id: `imdb:tt013309${i}`, type: 'movie' })
    const res = await relay.apiJson('/v1/external/resolve', {
      method: 'POST',
      body: { candidateId: cand.id }
    })
    assert.equal(res.status, 200)
    resolvedStreams.push({ streamUrl: res.data.streamUrl, expected: blobs[i] })
  }

  const slices = await Promise.all(
    resolvedStreams.map((item) =>
      fetchStream(relay, item.streamUrl, { headers: { range: 'bytes=8000-40767' } })
    )
  )
  for (let i = 0; i < slices.length; i++) {
    assert.equal(slices[i].status, 206)
    verifyByteSlices(slices[i].buf, resolvedStreams[i].expected, 8000)
  }

  await relay.close()
  await waitFor(() => fixtures.every((fix) => swarm.stats(fix.infoHash).connectedPeers === 0), {
    timeoutMs: 6_000,
    intervalMs: 100,
    label: 'all 3 concurrent swarm peer counts drop to 0'
  })
})

test('F4.B4: re-resolving identical infoHash+fileIdx twice does not leak duplicate activeTorrents', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(98_304, 44)
  const fixture = swarm.addTorrentFixture({
    name: 'DedupSessionMkv',
    files: [{ path: 'DedupSession.mkv', data: mkv }]
  })
  await setupStremioTorrent(relay, eco, [
    {
      imdbId: 'tt0133093',
      title: 'DedupSession.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const res1 = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(res1.status, 200)
  const res2 = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(res2.status, 200)

  const cfg = await relay.apiJson('/v1/external/config')
  assert.equal(cfg.data.capabilities?.torrent?.activeTorrents, 1)

  const s1 = await fetchStream(relay, res1.data.streamUrl, { headers: { range: 'bytes=0-4095' } })
  const s2 = await fetchStream(relay, res2.data.streamUrl, { headers: { range: 'bytes=0-4095' } })
  assert.equal(s1.status, 206)
  assert.equal(s2.status, 206)
  verifyByteSlices(s1.buf, mkv, 0)
  verifyByteSlices(s2.buf, mkv, 0)
})

test('F4.B5: seeder drop mid-playback yields clean error without crashing relay', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(262_144, 45)
  const fixture = swarm.addTorrentFixture({
    name: 'SeederDropMkv',
    files: [{ path: 'SeederDrop.mkv', data: mkv }]
  })
  await setupStremioTorrent(relay, eco, [
    {
      imdbId: 'tt0133093',
      title: 'SeederDrop.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const res = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(res.status, 200)

  const head = await fetchStream(relay, res.data.streamUrl, { headers: { range: 'bytes=0-4095' } })
  assert.equal(head.status, 206)
  verifyByteSlices(head.buf, mkv, 0)

  await swarm.close()

  let tailStatus = 0
  let tailBuf = Buffer.alloc(0)
  let tailFailed = false
  try {
    const tail = await fetchStream(relay, res.data.streamUrl, {
      headers: { range: 'bytes=245760-262143' },
      timeoutMs: 6_000
    })
    tailStatus = tail.status
    tailBuf = tail.buf
  } catch {
    tailFailed = true
  }
  if (!tailFailed && tailStatus === 206) {
    verifyByteSlices(tailBuf, mkv, 245760)
  } else {
    if (!tailFailed) {
      assert.notEqual(tailStatus, 500, 'Seeder drop must not return HTTP 500')
      assert.notEqual(tailStatus, 501, 'Embedded torrent engine must be active (never 501)')
    }
    assert.ok(
      tailFailed || (tailStatus >= 400 && tailStatus < 600),
      `Expected aborted or clean 4xx/5xx error on seeder drop, got ${tailStatus}`
    )
  }

  const st = await relay.apiJson('/v1/status')
  assert.equal(st.status, 200)
  assert.equal(isPidAlive(relay.pid), true)
})

test('F4.B6: seedRatioLimit=0 and cacheMaxMb=64 ceiling preserve healthy bounded state and clean close()', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(131_072, 46)
  const fixture = swarm.addTorrentFixture({
    name: 'CacheCapMkv',
    files: [{ path: 'CacheCap.mkv', data: mkv }]
  })
  await setupStremioTorrent(
    relay,
    eco,
    [
      {
        imdbId: 'tt0133093',
        title: 'CacheCap.1080p',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        trackers: [swarm.trackerUrl]
      }
    ],
    { enabled: true, cacheMaxMb: 64, seedingEnabled: true, seedRatioLimit: 0 }
  )

  const cand = await searchFirstCandidate(relay, { id: 'imdb:tt0133093', type: 'movie' })
  const res = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(res.status, 200)

  const full = await fetchStream(relay, res.data.streamUrl)
  assert.equal(full.status, 200)
  verifyByteSlices(full.buf, mkv, 0)

  const cfg = await relay.apiJson('/v1/external/config')
  const tCap = cfg.data.capabilities?.torrent
  assert.equal(tCap?.cacheMaxBytes, 64 * 1024 * 1024)
  assert.ok(tCap?.cacheBytes > 0 && tCap.cacheBytes <= tCap.cacheMaxBytes)

  const pid = relay.pid
  const dir = relay.storageDir
  await relay.close()
  assert.equal(isPidAlive(pid), false)
  assert.equal(existsSync(dir), false)
})
