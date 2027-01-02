import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { measureTiming, verifyByteSlices, waitFor } from './lib/assertions.mjs'
import {
  buildSyntheticMkv,
  buildSyntheticMp4,
  createLocalSwarm
} from './lib/local-torrent-swarm.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { startRelay, startTestnet } from './lib/relay-harness.mjs'

const RUNTIME = process.env.PEARTUBE_E2E_RUNTIME === 'rust' ? 'rust' : 'js'

function createCleanups(t) {
  const cleanups = []
  t.after(async () => {
    const errors = []
    while (cleanups.length) {
      const fn = cleanups.pop()
      try {
        await fn()
      } catch (err) {
        errors.push(err)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Teardown failed')
  })
  return cleanups
}

function resolveUrl(baseUrl, pathOrUrl) {
  return pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')
    ? pathOrUrl
    : `${baseUrl}${pathOrUrl}`
}

function authHeaders(token, extra = {}) {
  return token ? { authorization: `Bearer ${token}`, ...extra } : { ...extra }
}

async function fetchHead(relay, pathOrUrl) {
  const url = resolveUrl(relay.url, pathOrUrl)
  const res = await fetch(url, {
    method: 'HEAD',
    headers: authHeaders(relay.token),
    signal: AbortSignal.timeout(15_000)
  })
  assert.equal(res.status, 200, `HEAD ${url} expected 200, got ${res.status}`)
  assert.equal(res.headers.get('accept-ranges'), 'bytes')
  return Number(res.headers.get('content-length'))
}

async function fetchRangeAndVerify({ relay, pathOrUrl, start, end, expectedBuf }) {
  const url = resolveUrl(relay.url, pathOrUrl)
  const res = await fetch(url, {
    headers: authHeaders(relay.token, { range: `bytes=${start}-${end}` }),
    signal: AbortSignal.timeout(20_000)
  })
  assert.equal(res.status, 206, `Range ${start}-${end} on ${url} expected 206, got ${res.status}`)
  assert.equal(res.headers.get('accept-ranges'), 'bytes')
  assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/${expectedBuf.length}`)
  const buf = Buffer.from(await res.arrayBuffer())
  assert.equal(buf.length, end - start + 1)
  verifyByteSlices(buf, expectedBuf, start)
  return buf
}

async function fetchFullAndVerify(relay, pathOrUrl, expectedBuf) {
  const url = resolveUrl(relay.url, pathOrUrl)
  const res = await fetch(url, {
    headers: authHeaders(relay.token),
    signal: AbortSignal.timeout(30_000)
  })
  assert.equal(res.status, 200, `GET ${url} expected 200, got ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  assert.equal(buf.length, expectedBuf.length)
  verifyByteSlices(buf, expectedBuf, 0)
  const gotSha = createHash('sha256').update(buf).digest('hex')
  const expSha = createHash('sha256').update(expectedBuf).digest('hex')
  assert.equal(gotSha, expSha)
  return buf
}

async function configureExternal(relay, patch) {
  const res = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: patch
  })
  assert.equal(res.status, 200, `PUT /v1/external/config failed (${res.status}): ${res.text}`)
  return res.data
}

async function waitJobDone(relay, jobId, timeoutMs = 30_000) {
  const outcome = await waitFor(
    async () => {
      const res = await relay.apiJson(`/v1/jobs/${jobId}`)
      if (res.status !== 200 || !res.data) return false
      if (res.data.status === 'done') return { ok: true, job: res.data }
      if (res.data.status === 'error' || res.data.status === 'failed') {
        return { ok: false, job: res.data }
      }
      return false
    },
    { timeoutMs, intervalMs: 150, label: `job ${jobId} done` }
  )
  assert.equal(
    outcome.ok,
    true,
    `Job ${jobId} failed: ${outcome.job?.error || outcome.job?.status}`
  )
  return outcome.job
}

test(
  'S1: movie lookup, embedded BitTorrent seek playback, performance SLA, and clean teardown',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(4 * 1024 * 1024, 101)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p.BluRay',
      files: [{ path: 'The.Matrix.1999.1080p.BluRay.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        filename: 'The.Matrix.1999.1080p.BluRay.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        trackers: [swarm.trackerUrl],
        sizeBytes: mkv.length,
        seeders: 80
      },
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 80
      }
    ])

    const relay = await startRelay({
      runtime: RUNTIME,
      cinemetaUrl: `${eco.baseUrl}/cinemeta`
    })
    cleanups.push(() => relay.close())

    const cfg = await configureExternal(relay, {
      torrent: { enabled: true, cacheMaxMb: 256, seedingEnabled: false },
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio/manifest.json` },
        { type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }
      ]
    })
    assert.equal(cfg.capabilities.torrent.available, true)
    assert.equal(cfg.capabilities.torrent.mode, 'embedded')
    assert.notEqual(cfg.capabilities.torrent.mode, 'needs_engine')

    const catRes = await relay.apiJson('/v1/catalog/browse?type=movie&q=Matrix')
    assert.equal(catRes.status, 200)
    assert.ok(catRes.data.items.some((item) => item.imdbId === 'tt0133093'))

    const searchRes = await relay.apiJson('/v1/external/search', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(searchRes.status, 200)
    const hit = searchRes.data.candidates.find((c) => c.infoHash === fixture.infoHash)
    assert.ok(hit, 'Expected fixture infoHash in search candidates')
    assert.equal(hit.playable, true)

    const { result: playRes, elapsedMs: startupMs } = await measureTiming(async () => {
      const play = await relay.apiJson('/v1/external/play', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
      })
      assert.equal(play.status, 200, `Play failed: ${play.text}`)
      assert.equal(play.data.mode, 'external')
      assert.match(play.data.streamUrl, /^\/v1\/external\/stream\/[0-9a-f]{48}$/)
      assert.equal(play.data.sizeBytes, mkv.length)

      const headLen = await fetchHead(relay, play.data.streamUrl)
      assert.equal(headLen, mkv.length)
      await fetchRangeAndVerify({
        relay,
        pathOrUrl: play.data.streamUrl,
        start: 0,
        end: 65_535,
        expectedBuf: mkv
      })
      return play.data
    })
    assert.ok(startupMs < 5_000, `Startup SLA exceeded: ${startupMs.toFixed(1)}ms >= 5000ms`)

    const { elapsedMs: trailerSeekMs } = await measureTiming(() =>
      fetchRangeAndVerify({
        relay,
        pathOrUrl: playRes.streamUrl,
        start: 4_128_768,
        end: 4_194_303,
        expectedBuf: mkv
      })
    )
    assert.ok(
      trailerSeekMs < 3_000,
      `Trailer seek SLA exceeded: ${trailerSeekMs.toFixed(1)}ms >= 3000ms`
    )

    const { elapsedMs: midSeekMs } = await measureTiming(() =>
      fetchRangeAndVerify({
        relay,
        pathOrUrl: playRes.streamUrl,
        start: 2_097_152,
        end: 2_228_223,
        expectedBuf: mkv
      })
    )
    assert.ok(midSeekMs < 3_000, `Mid-file seek SLA exceeded: ${midSeekMs.toFixed(1)}ms >= 3000ms`)

    const chunkBytes = 256 * 1024
    const seqStart = 1_048_576
    const { elapsedMs: seqMs } = await measureTiming(async () => {
      for (let i = 0; i < 4; i++) {
        const start = seqStart + i * chunkBytes
        const end = start + chunkBytes - 1
        await fetchRangeAndVerify({
          relay,
          pathOrUrl: playRes.streamUrl,
          start,
          end,
          expectedBuf: mkv
        })
      }
    })
    const totalBytes = 4 * chunkBytes
    const mibPerSec = totalBytes / (1024 * 1024) / (seqMs / 1000)
    assert.ok(
      mibPerSec >= 2,
      `Sequential throughput below 2 MiB/s SLA: ${mibPerSec.toFixed(2)} MiB/s`
    )

    const afterCfg = await relay.apiJson('/v1/external/config')
    assert.equal(afterCfg.status, 200)
    assert.ok(
      afterCfg.data.capabilities.torrent.cacheBytes <=
        afterCfg.data.capabilities.torrent.cacheMaxBytes
    )

    await relay.close()
    await waitFor(() => swarm.stats(fixture.infoHash).connectedPeers === 0, {
      timeoutMs: 5_000,
      intervalMs: 100,
      label: 'swarm connectedPeers drop to 0'
    })
  }
)

test(
  'S2: multi-episode TV season pack fileIdx selection and binge episode switch (E01 -> E02 -> E03)',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const file0 = buildSyntheticMkv(1_200 * 1024, 201)
    const file1 = buildSyntheticMkv(1_500 * 1024, 202)
    const file2 = buildSyntheticMp4(1_300 * 1024, 203)
    const sampleFile = buildSyntheticMkv(64 * 1024, 204)

    const fixture = swarm.addTorrentFixture({
      name: 'Breaking.Bad.S01.1080p',
      files: [
        { path: 'Breaking.Bad.S01E01.720p.mkv', data: file0 },
        { path: 'Breaking.Bad.S01E02.1080p.mkv', data: file1 },
        { path: 'Breaking.Bad.S01E03.1080p.mp4', data: file2 },
        { path: 'Sample.Breaking.Bad.S01.mkv', data: sampleFile }
      ]
    })
    const packTotal = file0.length + file1.length + file2.length + sampleFile.length

    eco.setTorrents([
      {
        source: 'stremio',
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Breaking.Bad.S01E01.720p',
        filename: 'Breaking.Bad.S01E01.720p.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        trackers: [swarm.trackerUrl],
        sizeBytes: file0.length,
        seeders: 50
      },
      {
        source: 'stremio',
        imdbId: 'tt0903747',
        season: 1,
        episode: 2,
        title: 'Breaking.Bad.S01E02.1080p',
        filename: 'Breaking.Bad.S01E02.1080p.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 1,
        trackers: [swarm.trackerUrl],
        sizeBytes: file1.length,
        seeders: 50
      },
      {
        source: 'torznab',
        imdbId: 'tt0903747',
        season: 1,
        episode: 3,
        title: 'Breaking.Bad.S01.Season.Pack.1080p',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: packTotal,
        seeders: 50
      }
    ])

    const relay = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relay.close())

    await configureExternal(relay, {
      torrent: { enabled: true, cacheMaxMb: 256 },
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio/manifest.json` },
        { type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }
      ]
    })

    const episodes = [
      { ep: 1, id: 'imdb:tt0903747:s01e01', buf: file0, mid: 600 * 1024 },
      { ep: 2, id: 'imdb:tt0903747:s01e02', buf: file1, mid: 750 * 1024 },
      { ep: 3, id: 'imdb:tt0903747:s01e03', buf: file2, mid: 650 * 1024 }
    ]

    for (const item of episodes) {
      const play = await relay.apiJson('/v1/external/play', {
        method: 'POST',
        body: { id: item.id, title: 'Breaking Bad', season: 1, episode: item.ep }
      })
      assert.equal(play.status, 200, `Play E0${item.ep} failed: ${play.text}`)
      assert.equal(play.data.mode, 'external')
      assert.equal(play.data.sizeBytes, item.buf.length)
      assert.notEqual(play.data.sizeBytes, sampleFile.length)
      assert.equal(/sample/i.test(play.data.filename || ''), false)

      const headLen = await fetchHead(relay, play.data.streamUrl)
      assert.equal(headLen, item.buf.length)
      await fetchRangeAndVerify({
        relay,
        pathOrUrl: play.data.streamUrl,
        start: 0,
        end: 65_535,
        expectedBuf: item.buf
      })
      await fetchRangeAndVerify({
        relay,
        pathOrUrl: play.data.streamUrl,
        start: item.mid,
        end: item.mid + 65_535,
        expectedBuf: item.buf
      })
    }

    await relay.close()
    await waitFor(() => swarm.stats(fixture.infoHash).connectedPeers === 0, {
      timeoutMs: 5_000,
      intervalMs: 100,
      label: 'season pack peers disconnected'
    })
  }
)

test(
  'S3: two-peer P2P magnet index discovery (zero external indexer contact) -> playback -> save -> PearTube re-serve',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const testnet = await startTestnet(3)
    cleanups.push(() => testnet.close())
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(1_500 * 1024, 301)
    const fixture = swarm.addTorrentFixture({
      name: 'Breaking.Bad.S01E01.1080p',
      files: [{ path: 'Breaking.Bad.S01E01.1080p.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Breaking.Bad.S01E01.1080p.WEB-DL',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 70
      }
    ])

    const relayA = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayA.close())
    const relayB = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayB.close())

    await configureExternal(relayA, {
      shareMagnetIndex: true,
      torrent: { enabled: true },
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })
    await configureExternal(relayB, {
      shareMagnetIndex: true,
      torrent: { enabled: true },
      indexers: []
    })

    const searchA = await relayA.apiJson('/v1/external/search', {
      method: 'POST',
      body: { id: 'imdb:tt0903747:s01e01', title: 'Breaking Bad', season: 1, episode: 1 }
    })
    assert.equal(searchA.status, 200)
    assert.ok(eco.counts.torznab >= 1)
    assert.ok(searchA.data.candidates.some((c) => c.infoHash === fixture.infoHash))

    eco.resetCounts()
    const p2pHit = await waitFor(
      async () => {
        const res = await relayB.apiJson('/v1/external/search', {
          method: 'POST',
          body: { id: 'imdb:tt0903747:s01e01', title: 'Breaking Bad', season: 1, episode: 1 }
        })
        if (res.status !== 200) return false
        return (
          res.data.candidates?.find(
            (c) => c.infoHash === fixture.infoHash && c.sourceKind === 'p2p-magnet'
          ) || false
        )
      },
      { timeoutMs: 25_000, intervalMs: 500, label: 'Peer B P2P magnet hit' }
    )

    assert.equal(eco.counts.totalExternalIndexers, 0)
    assert.equal(p2pHit.sourceKind, 'p2p-magnet')

    const playB = await relayB.apiJson('/v1/external/play', {
      method: 'POST',
      body: { candidateId: p2pHit.id }
    })
    assert.equal(playB.status, 200, `Peer B play failed: ${playB.text}`)
    assert.equal(playB.data.mode, 'external')
    assert.equal(playB.data.canSaveToPearTube, true)
    assert.equal(eco.counts.totalExternalIndexers, 0)

    await fetchRangeAndVerify({
      relay: relayB,
      pathOrUrl: playB.data.streamUrl,
      start: 0,
      end: 65_535,
      expectedBuf: mkv
    })
    await fetchRangeAndVerify({
      relay: relayB,
      pathOrUrl: playB.data.streamUrl,
      start: 750_000,
      end: 815_535,
      expectedBuf: mkv
    })

    const saveRes = await relayB.apiJson('/v1/external/save', {
      method: 'POST',
      body: { token: playB.data.token, id: 'imdb:tt0903747:s01e01', title: 'Breaking Bad S01E01' }
    })
    assert.equal(saveRes.status, 200, `Save failed: ${saveRes.text}`)
    await waitJobDone(relayB, saveRes.data.job.jobId)

    const entriesB = await relayB.apiJson('/v1/entries')
    assert.equal(entriesB.status, 200)
    const saved = entriesB.data.results.find((e) => e.id === 'imdb:tt0903747:s01e01')
    assert.ok(saved, 'Saved entry missing from Peer B /v1/entries')
    assert.equal(saved.local, true)

    await fetchFullAndVerify(relayB, saved.streamUrl, mkv)

    eco.resetCounts()
    const replay = await relayB.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0903747:s01e01', title: 'Breaking Bad', season: 1, episode: 1 }
    })
    assert.equal(replay.status, 200)
    assert.equal(replay.data.mode, 'peartube')
    assert.equal(replay.data.source, 'library')
    assert.equal(eco.counts.totalExternalIndexers, 0)
  }
)

test(
  'S4: unified cascade with debrid cache miss -> embedded BitTorrent -> save -> close swarm -> PearTube library playback',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem({ rdToken: 'rd-tok', tbToken: 'tb-tok' })
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(1_500 * 1024, 401)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p',
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
    })
    eco.setDebridCached({})
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 65
      }
    ])

    const relay = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relay.close())

    await configureExternal(relay, {
      torrent: { enabled: true, cacheMaxMb: 256 },
      debrid: [
        { type: 'realdebrid', name: 'MockRD', apiKey: 'rd-tok', baseUrl: `${eco.baseUrl}/rd` },
        { type: 'torbox', name: 'MockTB', apiKey: 'tb-tok', baseUrl: `${eco.baseUrl}/tb` }
      ],
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })

    const playRes = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(playRes.status, 200, `Play fallback failed: ${playRes.text}`)
    assert.ok(
      eco.counts.rd > 0 || eco.counts.tb > 0,
      'Expected debrid providers to be checked before fallback'
    )
    assert.equal(playRes.data.mode, 'external')
    assert.equal(playRes.data.canSaveToPearTube, true)
    assert.notEqual(playRes.data.provider, 'realdebrid')
    assert.notEqual(playRes.data.provider, 'torbox')

    await fetchRangeAndVerify({
      relay,
      pathOrUrl: playRes.data.streamUrl,
      start: 0,
      end: 65_535,
      expectedBuf: mkv
    })
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: playRes.data.streamUrl,
      start: 750_000,
      end: 815_535,
      expectedBuf: mkv
    })

    const saveRes = await relay.apiJson('/v1/external/save', {
      method: 'POST',
      body: { token: playRes.data.token, id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(saveRes.status, 200, `Save failed: ${saveRes.text}`)
    await waitJobDone(relay, saveRes.data.job.jobId)

    await swarm.close()
    eco.resetCounts()

    const libPlay = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(libPlay.status, 200)
    assert.equal(libPlay.data.mode, 'peartube')
    assert.equal(libPlay.data.source, 'library')
    assert.equal(eco.counts.totalExternalIndexers, 0)
    assert.equal(eco.counts.rd, 0)
    assert.equal(eco.counts.tb, 0)

    await fetchRangeAndVerify({
      relay,
      pathOrUrl: libPlay.data.streamUrl,
      start: 0,
      end: 65_535,
      expectedBuf: mkv
    })
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: libPlay.data.streamUrl,
      start: 750_000,
      end: 815_535,
      expectedBuf: mkv
    })
  }
)
