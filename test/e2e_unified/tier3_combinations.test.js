import test from 'node:test'
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { join } from 'node:path'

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

function getPeartubeHits(searchData) {
  if (Array.isArray(searchData?.peartubeHits)) return searchData.peartubeHits
  const lib = (searchData?.peartube?.library || []).map((x) => ({
    ...x,
    sourceKind: x.sourceKind || 'peartube-library'
  }))
  const glob = (searchData?.peartube?.global || []).map((x) => ({
    ...x,
    sourceKind: x.sourceKind || 'peartube-global'
  }))
  return [...lib, ...glob]
}

async function configureExternal(relay, patch) {
  const res = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: patch
  })
  assert.equal(res.status, 200, `PUT /v1/external/config failed (${res.status}): ${res.text}`)
  return res.data
}

function assertEmbeddedCap(caps, expectedEnabled = true) {
  assert.ok(caps?.torrent, 'capabilities.torrent missing')
  assert.notEqual(caps.torrent.mode, 'needs_engine')
  if (expectedEnabled) {
    assert.equal(caps.torrent.available, true)
    assert.equal(caps.torrent.enabled, true)
    assert.equal(caps.torrent.mode, 'embedded')
  } else {
    assert.equal(caps.torrent.enabled, false)
    assert.equal(caps.torrent.mode, 'disabled')
  }
}

test(
  'C01 (F1 x F6): privateRouting disables P2P magnet index, BT DHT, and external play, then restores on toggle off',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const testnet = await startTestnet(2)
    cleanups.push(() => testnet.close())
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(256 * 1024, 11)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p',
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 45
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
      torrent: { enabled: true, dhtEnabled: true },
      indexers: []
    })

    const seedSearch = await relayA.apiJson('/v1/external/search', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(seedSearch.status, 200)
    assert.ok(seedSearch.data.candidates.some((c) => c.infoHash === fixture.infoHash))

    const beforePriv = await waitFor(
      async () => {
        const res = await relayB.apiJson('/v1/external/search', {
          method: 'POST',
          body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
        })
        if (res.status !== 200) return false
        return (
          res.data.candidates?.find(
            (c) => c.infoHash === fixture.infoHash && c.sourceKind === 'p2p-magnet'
          ) || false
        )
      },
      { timeoutMs: 25_000, intervalMs: 400, label: 'peer B initial P2P magnet hit' }
    )
    assert.equal(beforePriv.infoHash, fixture.infoHash)

    const privSet = await relayB.apiJson('/v1/settings', {
      method: 'PUT',
      body: { privateRouting: true }
    })
    assert.equal(privSet.status, 200)

    await waitFor(
      async () => {
        const st = await relayB.apiJson('/v1/status')
        return st.status === 200 && st.data?.privateRouting === true
      },
      { timeoutMs: 25_000, intervalMs: 200, label: 'peer B privateRouting true' }
    )

    const cfgPriv = await relayB.apiJson('/v1/external/config')
    assert.equal(cfgPriv.status, 200)
    assert.equal(cfgPriv.data.torrent.dhtEnabled, false)
    assert.equal(cfgPriv.data.shareMagnetIndex, false)
    assert.equal(cfgPriv.data.capabilities.p2pMagnetIndex, false)

    const blockedPlay = await relayB.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(blockedPlay.status, 403)

    const pubSet = await relayB.apiJson('/v1/settings', {
      method: 'PUT',
      body: { privateRouting: false }
    })
    assert.equal(pubSet.status, 200)

    await waitFor(
      async () => {
        const st = await relayB.apiJson('/v1/status')
        return st.status === 200 && st.data?.privateRouting === false
      },
      { timeoutMs: 25_000, intervalMs: 200, label: 'peer B privateRouting false' }
    )

    const cfgRestored = await relayB.apiJson('/v1/external/config')
    assert.equal(cfgRestored.status, 200)
    assert.equal(cfgRestored.data.capabilities.p2pMagnetIndex, true)

    const afterRestored = await waitFor(
      async () => {
        const res = await relayB.apiJson('/v1/external/search', {
          method: 'POST',
          body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
        })
        if (res.status !== 200) return false
        return (
          res.data.candidates?.find(
            (c) => c.infoHash === fixture.infoHash && c.sourceKind === 'p2p-magnet'
          ) || false
        )
      },
      { timeoutMs: 25_000, intervalMs: 400, label: 'peer B restored P2P magnet hit' }
    )
    assert.equal(afterRestored.infoHash, fixture.infoHash)
  }
)

test(
  'C02 (F1 x F3): live toggle torrent.enabled false -> true transitions mode disabled -> embedded and streams 206',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(1024 * 1024, 21)
    const fixture = swarm.addTorrentFixture({
      name: 'Toggle.Test.2024.1080p',
      files: [{ path: 'Toggle.Test.2024.1080p.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.WEB-DL',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 30
      }
    ])

    const relay = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relay.close())

    const disabledCfg = await configureExternal(relay, {
      torrent: { enabled: false },
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })
    assertEmbeddedCap(disabledCfg.capabilities, false)

    const failPlay = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.ok(
      failPlay.status === 400 || failPlay.status === 502,
      `Expected 400/502 when disabled, got ${failPlay.status}`
    )

    const enabledCfg = await configureExternal(relay, {
      torrent: { enabled: true }
    })
    assertEmbeddedCap(enabledCfg.capabilities, true)

    const okPlay = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(okPlay.status, 200, `Play failed: ${okPlay.text}`)
    assert.equal(okPlay.data.mode, 'external')
    assert.match(okPlay.data.streamUrl, /^\/v1\/external\/stream\/[0-9a-f]{48}$/)

    await fetchRangeAndVerify({
      relay,
      pathOrUrl: okPlay.data.streamUrl,
      start: 0,
      end: 32_767,
      expectedBuf: mkv
    })
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: okPlay.data.streamUrl,
      start: 524_288,
      end: 589_823,
      expectedBuf: mkv
    })
  }
)

test(
  'C03 (F2 x F3): multi-file season pack fileIdx switch (file1 -> file2) under bounded cacheMaxMb 64',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const file0 = buildSyntheticMp4(300 * 1024, 31)
    const file1 = buildSyntheticMkv(350 * 1024, 32)
    const file2 = buildSyntheticMp4(320 * 1024, 33)
    const fixture = swarm.addTorrentFixture({
      name: 'Breaking.Bad.S01.1080p',
      files: [
        { path: 'Breaking.Bad.S01E01.1080p.mp4', data: file0 },
        { path: 'Breaking.Bad.S01E02.1080p.mkv', data: file1 },
        { path: 'Breaking.Bad.S01E03.1080p.mp4', data: file2 }
      ]
    })

    eco.setTorrents([
      {
        source: 'stremio',
        imdbId: 'tt0903747',
        season: 1,
        episode: 2,
        title: 'Breaking.Bad.S01E02.1080p.WEB-DL',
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
        sizeBytes: file0.length + file1.length + file2.length,
        seeders: 50
      }
    ])

    const relay = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relay.close())

    const cfg = await configureExternal(relay, {
      torrent: { enabled: true, cacheMaxMb: 64, seedingEnabled: false },
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio/manifest.json` },
        { type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }
      ]
    })
    assertEmbeddedCap(cfg.capabilities, true)
    assert.equal(cfg.capabilities.torrent.cacheMaxBytes, 64 * 1024 * 1024)

    const play2 = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0903747:s01e02', title: 'Breaking Bad', season: 1, episode: 2 }
    })
    assert.equal(play2.status, 200, `Play E02 failed: ${play2.text}`)
    assert.equal(await fetchHead(relay, play2.data.streamUrl), file1.length)
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: play2.data.streamUrl,
      start: 0,
      end: 32_767,
      expectedBuf: file1
    })
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: play2.data.streamUrl,
      start: 180_000,
      end: 212_767,
      expectedBuf: file1
    })

    const play3 = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0903747:s01e03', title: 'Breaking Bad', season: 1, episode: 3 }
    })
    assert.equal(play3.status, 200, `Play E03 failed: ${play3.text}`)
    assert.equal(await fetchHead(relay, play3.data.streamUrl), file2.length)
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: play3.data.streamUrl,
      start: 0,
      end: 32_767,
      expectedBuf: file2
    })
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: play3.data.streamUrl,
      start: 160_000,
      end: 192_767,
      expectedBuf: file2
    })

    const postCfg = await relay.apiJson('/v1/external/config')
    assert.equal(postCfg.status, 200)
    assert.ok(
      postCfg.data.capabilities.torrent.cacheBytes <=
        postCfg.data.capabilities.torrent.cacheMaxBytes
    )
  }
)

test(
  'C04 (F2 x F4): bounded cacheMaxMb 64 enforces cacheBytes <= cacheMaxBytes across 72 MiB of streamed torrents',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 65_536 })
    cleanups.push(() => swarm.close())

    const size24M = 24 * 1024 * 1024
    const mkvs = [
      buildSyntheticMkv(size24M, 41),
      buildSyntheticMkv(size24M, 42),
      buildSyntheticMkv(size24M, 43)
    ]
    const fixtures = mkvs.map((data, idx) =>
      swarm.addTorrentFixture({
        name: `Cache.Film.${idx + 1}.2024.1080p`,
        files: [{ path: `Cache.Film.${idx + 1}.mkv`, data }]
      })
    )

    const relay = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relay.close())

    const cfg = await configureExternal(relay, {
      torrent: { enabled: true, cacheMaxMb: 64, maxConnections: 16 },
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })
    assertEmbeddedCap(cfg.capabilities, true)
    assert.equal(cfg.capabilities.torrent.cacheMaxBytes, 64 * 1024 * 1024)

    const imdbIds = ['tt1000001', 'tt1000002', 'tt1000003']
    const chunkSize = 4 * 1024 * 1024
    let totalStreamed = 0
    for (let i = 0; i < fixtures.length; i++) {
      eco.setTorrents([
        {
          source: 'torznab',
          imdbId: imdbIds[i],
          title: `Cache.Film.${i + 1}.2024.1080p`,
          infoHash: fixtures[i].infoHash,
          magnet: fixtures[i].magnet,
          sizeBytes: size24M,
          seeders: 25
        }
      ])
      const playRes = await relay.apiJson('/v1/external/play', {
        method: 'POST',
        body: { id: `imdb:${imdbIds[i]}`, title: `Cache Film ${i + 1}`, year: 2024 }
      })
      assert.equal(playRes.status, 200, `Play ${i} failed: ${playRes.text}`)
      for (let offset = 0; offset < size24M; offset += chunkSize) {
        const end = Math.min(size24M - 1, offset + chunkSize - 1)
        const chunk = await fetchRangeAndVerify({
          relay,
          pathOrUrl: playRes.data.streamUrl,
          start: offset,
          end,
          expectedBuf: mkvs[i]
        })
        totalStreamed += chunk.length
      }
      assert.ok(
        swarm.stats(fixtures[i].infoHash).bytesUploaded >= size24M,
        `Expected swarm upload >= ${size24M} for fixture ${i}, got ${swarm.stats(fixtures[i].infoHash).bytesUploaded}`
      )
    }

    const afterCfg = await relay.apiJson('/v1/external/config')
    assert.equal(afterCfg.status, 200)
    assert.equal(afterCfg.data.capabilities.torrent.cacheMaxBytes, 64 * 1024 * 1024)
    assert.equal(totalStreamed, fixtures.length * size24M)
    assert.ok(totalStreamed > afterCfg.data.capabilities.torrent.cacheMaxBytes)
    assert.ok(
      afterCfg.data.capabilities.torrent.cacheBytes <=
        afterCfg.data.capabilities.torrent.cacheMaxBytes,
      `Expected cacheBytes (${afterCfg.data.capabilities.torrent.cacheBytes}) <= cacheMaxBytes (${afterCfg.data.capabilities.torrent.cacheMaxBytes})`
    )
  }
)

test(
  'C05 (F3 x F4): header and mid-file seek under seedingEnabled / maxUploadKbps enforcement and clean swarm disconnect',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(1024 * 1024, 51)
    const fixture = swarm.addTorrentFixture({
      name: 'Seed.Control.2024.1080p',
      files: [{ path: 'Seed.Control.2024.1080p.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 40
      }
    ])

    const relay = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relay.close())

    const cfgOff = await configureExternal(relay, {
      torrent: { enabled: true, seedingEnabled: false, maxUploadKbps: 64, seedRatioLimit: 1.0 },
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })
    assertEmbeddedCap(cfgOff.capabilities, true)
    assert.equal(cfgOff.capabilities.torrent.seedingEnabled, false)
    assert.equal(cfgOff.torrent.maxUploadKbps, 64)

    const playRes = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(playRes.status, 200)
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: playRes.data.streamUrl,
      start: 0,
      end: 32_767,
      expectedBuf: mkv
    })

    const cfgOn = await configureExternal(relay, {
      torrent: { enabled: true, seedingEnabled: true, maxUploadKbps: 128, seedRatioLimit: 1.5 }
    })
    assert.equal(cfgOn.capabilities.torrent.seedingEnabled, true)
    assert.equal(cfgOn.torrent.maxUploadKbps, 128)

    await fetchRangeAndVerify({
      relay,
      pathOrUrl: playRes.data.streamUrl,
      start: 524_288,
      end: 589_823,
      expectedBuf: mkv
    })

    await relay.close()
    await waitFor(() => swarm.stats(fixture.infoHash).connectedPeers === 0, {
      timeoutMs: 5_000,
      intervalMs: 100,
      label: 'swarm connectedPeers === 0 after relay close'
    })
  }
)

test(
  'C06 (F5 x F6): multi-indexer deduplication on Peer A, P2P discovery on Peer B, and 0o600 magnet-index.json',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const testnet = await startTestnet(2)
    cleanups.push(() => testnet.close())
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(256 * 1024, 61)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p.BluRay',
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 15
      },
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        infoHash: fixture.infoHash,
        trackers: [swarm.trackerUrl],
        sizeBytes: mkv.length,
        seeders: 40
      },
      {
        source: 'zilean',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        infoHash: fixture.infoHash,
        sizeBytes: mkv.length,
        seeders: 25
      }
    ])

    const relayA = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayA.close())
    const relayB = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayB.close())

    await configureExternal(relayA, {
      shareMagnetIndex: true,
      torrent: { enabled: true },
      indexers: [
        { type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` },
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio/manifest.json` },
        { type: 'zilean', name: 'MockZilean', url: `${eco.baseUrl}/zilean` }
      ]
    })
    await configureExternal(relayB, {
      shareMagnetIndex: true,
      torrent: { enabled: true },
      indexers: []
    })

    const searchA = await relayA.apiJson('/v1/external/search', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(searchA.status, 200)
    const hitsA = searchA.data.candidates.filter((c) => c.infoHash === fixture.infoHash)
    assert.equal(hitsA.length, 1, 'Expected deduplicated single candidate on Peer A')

    const indexFile = join(relayA.storageDir, 'magnet-index.json')
    await waitFor(
      () => {
        try {
          return statSync(indexFile).size > 0
        } catch {
          return false
        }
      },
      { timeoutMs: 5_000, intervalMs: 50, label: 'Peer A magnet-index.json persisted' }
    )
    assert.equal(statSync(indexFile).mode & 0o777, 0o600)

    eco.resetCounts()
    const peerBMatches = await waitFor(
      async () => {
        const res = await relayB.apiJson('/v1/external/search', {
          method: 'POST',
          body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
        })
        if (res.status !== 200) return false
        const list = (res.data.candidates || []).filter((c) => c.infoHash === fixture.infoHash)
        return list.length ? list : false
      },
      { timeoutMs: 25_000, intervalMs: 400, label: 'Peer B P2P deduplicated magnet hit' }
    )

    assert.equal(eco.counts.totalExternalIndexers, 0)
    assert.equal(peerBMatches.length, 1)
    assert.equal(peerBMatches[0].sourceKind, 'p2p-magnet')
  }
)

test(
  'C07 (F5 x F7): Peer A external indexer -> P2P publish -> Peer B direct play with zero external indexer requests and 206 stream',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const testnet = await startTestnet(2)
    cleanups.push(() => testnet.close())
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(1024 * 1024, 71)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p',
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.WEB-DL',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 55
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
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(searchA.status, 200)

    eco.resetCounts()
    const playB = await waitFor(
      async () => {
        const res = await relayB.apiJson('/v1/external/play', {
          method: 'POST',
          body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
        })
        return res.status === 200 && res.data?.mode === 'external' ? res.data : false
      },
      { timeoutMs: 25_000, intervalMs: 500, label: 'Peer B direct P2P magnet play' }
    )

    assert.equal(eco.counts.totalExternalIndexers, 0)
    assert.match(playB.streamUrl, /^\/v1\/external\/stream\/[0-9a-f]{48}$/)
    await fetchRangeAndVerify({
      relay: relayB,
      pathOrUrl: playB.streamUrl,
      start: 0,
      end: 65_535,
      expectedBuf: mkv
    })
    await fetchRangeAndVerify({
      relay: relayB,
      pathOrUrl: playB.streamUrl,
      start: 524_288,
      end: 589_823,
      expectedBuf: mkv
    })
  }
)

test(
  'C08 (F6 x F7): shareMagnetIndex false isolates Peer A indexer hits from Peer B P2P discovery',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const testnet = await startTestnet(2)
    cleanups.push(() => testnet.close())
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(128 * 1024, 81)
    const fixture = swarm.addTorrentFixture({
      name: 'Private.Magnet.1999.1080p',
      files: [{ path: 'Private.Magnet.1999.1080p.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.WEB-DL',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 20
      }
    ])

    const relayA = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayA.close())
    const relayB = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayB.close())

    await configureExternal(relayA, {
      shareMagnetIndex: false,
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
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(searchA.status, 200)
    assert.ok(searchA.data.candidates.some((c) => c.infoHash === fixture.infoHash))

    const deadline = Date.now() + 2_200
    while (Date.now() < deadline) {
      const searchB = await relayB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
      })
      assert.equal(searchB.status, 200)
      assert.equal(searchB.data.candidates.length, 0)
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
  }
)

test(
  'C09 (F7 x F1/F3): debrid cache miss -> embedded BT fallback -> cached RD -> save -> PearTube library playback',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem({ rdToken: 'rd-tok' })
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(512 * 1024, 91)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p',
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
    })
    eco.registerCdnFile(`/cdn/${fixture.infoHash}`, mkv, 'video/x-matroska')
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.WEB-DL',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 40
      }
    ])

    const relay = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relay.close())

    await configureExternal(relay, {
      torrent: { enabled: true, cacheMaxMb: 128 },
      debrid: [
        { type: 'realdebrid', name: 'MockRD', apiKey: 'rd-tok', baseUrl: `${eco.baseUrl}/rd` }
      ],
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })

    // 1. Debrid uncached -> fallback to embedded BitTorrent.
    const btPlay = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(
      btPlay.status,
      200,
      `Expected BT fallback play 200, got ${btPlay.status}: ${btPlay.text}`
    )
    assert.equal(btPlay.data.mode, 'external')
    assert.notEqual(btPlay.data.provider, 'realdebrid')
    assert.ok(eco.counts.rd > 0)
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: btPlay.data.streamUrl,
      start: 0,
      end: 32_767,
      expectedBuf: mkv
    })

    // 2. Cached RD -> uses Real-Debrid.
    eco.setDebridCached({ [fixture.infoHash]: true })
    const rdPlay = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(rdPlay.status, 200)
    assert.equal(rdPlay.data.mode, 'external')
    assert.equal(rdPlay.data.provider, 'realdebrid')
    assert.equal(rdPlay.data.canSaveToPearTube, true)

    // 3. Save to PearTube -> playback from PearTube library with 0 external/debrid hits.
    const saveRes = await relay.apiJson('/v1/external/save', {
      method: 'POST',
      body: { token: rdPlay.data.token, id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(saveRes.status, 200)
    await waitJobDone(relay, saveRes.data.job.jobId)

    eco.resetCounts()
    const libPlay = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(libPlay.status, 200)
    assert.equal(libPlay.data.mode, 'peartube')
    assert.equal(libPlay.data.source, 'library')
    assert.equal(eco.counts.rd, 0)
    assert.equal(eco.counts.totalExternalIndexers, 0)
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: libPlay.data.streamUrl,
      start: 0,
      end: 65_535,
      expectedBuf: mkv
    })
  }
)

test(
  'C10 (F7 x F2/F3): save embedded BitTorrent stream to local PearTube, verify entries/info and /v1/blob 206 bytes',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(1024 * 1024, 101)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p',
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 60
      }
    ])

    const relay = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relay.close())

    await configureExternal(relay, {
      torrent: { enabled: true },
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })

    const playRes = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(playRes.status, 200)
    assert.equal(playRes.data.canSaveToPearTube, true)

    const saveRes = await relay.apiJson('/v1/external/save', {
      method: 'POST',
      body: { token: playRes.data.token, id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(saveRes.status, 200, `Save failed (${saveRes.status}): ${saveRes.text}`)
    assert.equal(saveRes.data.target, 'local')
    await waitJobDone(relay, saveRes.data.job.jobId)

    const entriesRes = await relay.apiJson('/v1/entries')
    assert.equal(entriesRes.status, 200)
    const saved = entriesRes.data.results.find((e) => e.id === 'imdb:tt0133093')
    assert.ok(saved, 'Saved entry imdb:tt0133093 missing from /v1/entries')

    const infoRes = await relay.apiJson(
      `/v1/entries/info?key=${encodeURIComponent(saved.key)}&read=1`
    )
    assert.equal(infoRes.status, 200)
    assert.equal(infoRes.data.media?.container, 'mkv')
    assert.ok((infoRes.data.media?.video?.length || 0) >= 1)

    await fetchRangeAndVerify({
      relay,
      pathOrUrl: saved.streamUrl,
      start: 0,
      end: 65_535,
      expectedBuf: mkv
    })
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: saved.streamUrl,
      start: 524_288,
      end: 589_823,
      expectedBuf: mkv
    })
  }
)

test(
  'C11 (F7 x F5/F8): combined PearTube library + searchGlobal + P2P magnet + deduplicated external indexers in /v1/external/search',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const testnet = await startTestnet(2)
    cleanups.push(() => testnet.close())
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkvGlobal = buildSyntheticMkv(512 * 1024, 111)
    const mkvLocal = buildSyntheticMkv(512 * 1024, 112)
    const mkvP2p = buildSyntheticMkv(512 * 1024, 113)
    const mkvExt = buildSyntheticMkv(512 * 1024, 114)

    const cdnGlobal = eco.registerCdnFile('/cdn/bb-global.mkv', mkvGlobal, 'video/x-matroska')
    const cdnLocal = eco.registerCdnFile('/cdn/bb-local.mkv', mkvLocal, 'video/x-matroska')
    const fixP2p = swarm.addTorrentFixture({
      name: 'Breaking.Bad.S01E01.720p',
      files: [{ path: 'Breaking.Bad.S01E01.720p.mkv', data: mkvP2p }]
    })
    const fixExt = swarm.addTorrentFixture({
      name: 'Breaking.Bad.S01E01.1080p',
      files: [{ path: 'Breaking.Bad.S01E01.1080p.mkv', data: mkvExt }]
    })

    const relayA = await startRelay({
      runtime: RUNTIME,
      bootstrap: testnet.bootstrap,
      env: { PEARTUBE_GLOBAL_SEARCH: '1' }
    })
    cleanups.push(() => relayA.close())
    const relayB = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayB.close())

    // 1. Seed PearTube global file on Relay A and local library file on Relay B.
    const acqA = await relayA.apiJson('/v1/acquire', {
      method: 'POST',
      body: {
        id: 'imdb:tt0903747:s01e01',
        title: 'Breaking Bad S01E01',
        source: { url: cdnGlobal }
      }
    })
    assert.equal(acqA.status, 200)
    await waitJobDone(relayA, acqA.data.jobId)
    await relayA.apiJson('/v1/plugins/media-check/run', { method: 'POST', body: {} })

    const acqB = await relayB.apiJson('/v1/acquire', {
      method: 'POST',
      body: { id: 'imdb:tt0903747:s01e01', title: 'Breaking Bad S01E01', source: { url: cdnLocal } }
    })
    assert.equal(acqB.status, 200)
    await waitJobDone(relayB, acqB.data.jobId)
    await relayB.apiJson('/v1/plugins/media-check/run', { method: 'POST', body: {} })

    // 2. Seed P2P magnet record via Relay A.
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Breaking.Bad.S01E01.720p.WEB-DL',
        infoHash: fixP2p.infoHash,
        magnet: fixP2p.magnet,
        sizeBytes: mkvP2p.length,
        seeders: 25
      }
    ])
    await configureExternal(relayA, {
      shareMagnetIndex: true,
      torrent: { enabled: true },
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })
    const seedA = await relayA.apiJson('/v1/external/search', {
      method: 'POST',
      body: { id: 'imdb:tt0903747:s01e01', title: 'Breaking Bad', season: 1, episode: 1 }
    })
    assert.equal(seedA.status, 200)

    // 3. Configure Relay B with two external indexers returning the same infoHash (no fileIdx so keys align).
    eco.setTorrents([
      {
        source: 'all',
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Breaking.Bad.S01E01.1080p.BluRay',
        infoHash: fixExt.infoHash,
        magnet: fixExt.magnet,
        trackers: [swarm.trackerUrl],
        sizeBytes: mkvExt.length,
        seeders: 75
      }
    ])
    await configureExternal(relayB, {
      shareMagnetIndex: true,
      torrent: { enabled: true },
      indexers: [
        { type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` },
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio/manifest.json` }
      ]
    })

    const merged = await waitFor(
      async () => {
        const res = await relayB.apiJson('/v1/external/search', {
          method: 'POST',
          body: { id: 'imdb:tt0903747:s01e01', title: 'Breaking Bad', season: 1, episode: 1 }
        })
        if (res.status !== 200) return false
        const ptHits = getPeartubeHits(res.data)
        const hasLib = ptHits.some((h) => h.sourceKind === 'peartube-library')
        const hasGlobal = ptHits.some((h) => h.sourceKind === 'peartube-global')
        const hasP2p = (res.data.candidates || []).some(
          (c) => c.infoHash === fixP2p.infoHash && c.sourceKind === 'p2p-magnet'
        )
        const hasExt = (res.data.candidates || []).some(
          (c) => c.infoHash === fixExt.infoHash && c.sourceKind === 'external-indexer'
        )
        return hasLib && hasGlobal && hasP2p && hasExt ? res.data : false
      },
      { timeoutMs: 30_000, intervalMs: 500, label: 'Relay B 4-source merged search' }
    )

    const ptHits = getPeartubeHits(merged)
    assert.ok(ptHits.some((h) => h.sourceKind === 'peartube-library'))
    assert.ok(ptHits.some((h) => h.sourceKind === 'peartube-global'))

    const extMatches = merged.candidates.filter((c) => c.infoHash === fixExt.infoHash)
    assert.equal(
      extMatches.length,
      1,
      'Duplicate external infoHash must be deduplicated across indexers'
    )
    assert.ok(extMatches[0].indexers.length >= 2)
    assert.ok(
      merged.candidates.some((c) => c.infoHash === fixP2p.infoHash && c.sourceKind === 'p2p-magnet')
    )
  }
)

test(
  'C12 (F1 x F7 x F8): owner token, settings cinemetaUrl, catalog browse -> play, secret redaction, and restart persistence',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem({ rdToken: 'rd-tok' })
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(256 * 1024, 121)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p',
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
    })
    eco.registerCdnFile(`/cdn/${fixture.infoHash}`, mkv, 'video/x-matroska')
    eco.setDebridCached({ [fixture.infoHash]: true })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 50
      }
    ])

    const relay = await startRelay({ runtime: RUNTIME, token: 'api-tok' })
    cleanups.push(() => relay.close())

    const unauthCfg = await relay.apiJson('/v1/external/config', { noAuth: true })
    assert.equal(unauthCfg.status, 401)

    const setRes = await relay.apiJson('/v1/settings', {
      method: 'PUT',
      body: { cinemetaUrl: `${eco.baseUrl}/cinemeta` }
    })
    assert.equal(setRes.status, 200)

    const putRes = await relay.apiJson('/v1/external/config', {
      method: 'PUT',
      body: {
        shareMagnetIndex: true,
        torrent: { enabled: true, cacheMaxMb: 256, seedingEnabled: false },
        debrid: [
          { type: 'realdebrid', name: 'MockRD', apiKey: 'rd-tok', baseUrl: `${eco.baseUrl}/rd` }
        ],
        indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
      }
    })
    assert.equal(
      putRes.status,
      200,
      `PUT /v1/external/config failed (${putRes.status}): ${putRes.text}`
    )
    const debridId = putRes.data.debrid[0].id
    assert.equal(putRes.data.debrid[0].hasApiKey, true)
    assert.equal(putRes.text.includes('rd-tok'), false)
    assert.equal(JSON.stringify(putRes.data).includes('rd-tok'), false)

    const rawGet = await relay.apiJson('/v1/external/config')
    assert.equal(rawGet.status, 200)
    assert.equal(rawGet.text.includes('rd-tok'), false)
    assert.equal(rawGet.data.debrid[0].hasApiKey, true)

    const catRes = await relay.apiJson('/v1/catalog/browse?type=movie')
    assert.equal(catRes.status, 200)
    assert.ok(catRes.data.items.some((i) => i.imdbId === 'tt0133093'))

    const playRes = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(playRes.status, 200)
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: playRes.data.streamUrl,
      start: 0,
      end: 32_767,
      expectedBuf: mkv
    })

    const restartRes = await relay.apiJson('/v1/restart', { method: 'POST', body: {} })
    assert.equal(restartRes.status, 200)

    await waitFor(
      async () => {
        const st = await relay.apiJson('/v1/status', { noAuth: true })
        return st.status === 200 && st.data?.tokenRequired === true
      },
      { timeoutMs: 25_000, intervalMs: 200, label: 'relay ready after restart' }
    )

    const afterCfg = await relay.apiJson('/v1/external/config')
    assert.equal(afterCfg.status, 200)
    assert.equal(afterCfg.data.torrent.cacheMaxMb, 256)
    assert.equal(afterCfg.data.shareMagnetIndex, true)
    assert.equal(afterCfg.data.debrid[0].hasApiKey, true)
    assert.equal(afterCfg.text.includes('rd-tok'), false)

    const testDebrid = await relay.apiJson('/v1/external/test', {
      method: 'POST',
      body: { kind: 'debrid', id: debridId }
    })
    assert.equal(testDebrid.status, 200)
    assert.equal(testDebrid.data.ok, true)
  }
)

test(
  'C13 (F5 x F5): multi-relay magnet announcement increases relays count in P2P index',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const testnet = await startTestnet(3)
    cleanups.push(() => testnet.close())
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(256 * 1024, 131)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p',
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
    })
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

    const relayA = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayA.close())
    const relayB = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayB.close())
    const relayC = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
    cleanups.push(() => relayC.close())

    const ixCfg = {
      shareMagnetIndex: true,
      torrent: { enabled: true },
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    }
    await configureExternal(relayA, ixCfg)
    await configureExternal(relayB, ixCfg)
    await configureExternal(relayC, {
      shareMagnetIndex: true,
      torrent: { enabled: true },
      indexers: []
    })

    assert.equal(
      (
        await relayA.apiJson('/v1/external/search', {
          method: 'POST',
          body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
        })
      ).status,
      200
    )
    assert.equal(
      (
        await relayB.apiJson('/v1/external/search', {
          method: 'POST',
          body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
        })
      ).status,
      200
    )

    eco.resetCounts()
    const multiHit = await waitFor(
      async () => {
        const res = await relayC.apiJson('/v1/external/search', {
          method: 'POST',
          body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
        })
        if (res.status !== 200) return false
        const hit = (res.data.candidates || []).find(
          (c) => c.infoHash === fixture.infoHash && c.sourceKind === 'p2p-magnet'
        )
        return hit && hit.relays >= 2 ? hit : false
      },
      { timeoutMs: 30_000, intervalMs: 500, label: 'Relay C P2P magnet hit with relays >= 2' }
    )

    assert.equal(eco.counts.totalExternalIndexers, 0)
    assert.ok(multiHit.relays >= 2)
  }
)

test(
  'C14 (F7 x F2): save embedded BitTorrent stream to paired home relay (target: relay)',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv = buildSyntheticMkv(512 * 1024, 141)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p',
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
    })
    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.WEB-DL',
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        sizeBytes: mkv.length,
        seeders: 44
      }
    ])

    const relayA = await startRelay({ runtime: RUNTIME, token: 'home-relay-tok' })
    cleanups.push(() => relayA.close())
    const relayB = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relayB.close())

    await configureExternal(relayB, {
      torrent: { enabled: true },
      homeRelay: { enabled: true, url: relayA.url, apiToken: relayA.token },
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })

    const playRes = await relayB.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
    })
    assert.equal(playRes.status, 200)
    assert.equal(playRes.data.homeRelayConfigured, true)
    assert.equal(playRes.data.canSaveToPearTube, true)

    const saveRes = await relayB.apiJson('/v1/external/save', {
      method: 'POST',
      body: {
        token: playRes.data.token,
        target: 'relay',
        id: 'imdb:tt0133093',
        title: 'The Matrix',
        year: 1999
      }
    })
    assert.equal(saveRes.status, 200, `Home relay save failed (${saveRes.status}): ${saveRes.text}`)
    assert.equal(saveRes.data.target, 'relay')
    await waitJobDone(relayA, saveRes.data.job.jobId)

    const entriesA = await relayA.apiJson('/v1/entries')
    assert.equal(entriesA.status, 200)
    const saved = entriesA.data.results.find((e) => e.id === 'imdb:tt0133093')
    assert.ok(saved, 'Saved entry missing from home relay /v1/entries')
    await fetchRangeAndVerify({
      relay: relayA,
      pathOrUrl: saved.streamUrl,
      start: 0,
      end: 65_535,
      expectedBuf: mkv
    })
    await fetchRangeAndVerify({
      relay: relayA,
      pathOrUrl: saved.streamUrl,
      start: 262_144,
      end: 327_679,
      expectedBuf: mkv
    })
  }
)

test(
  'C15 (F3 x F4): abrupt HTTP stream disconnect cleanup followed by immediate new torrent resolution & playback',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups(t)
    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const swarm = await createLocalSwarm({ pieceLength: 32_768 })
    cleanups.push(() => swarm.close())

    const mkv1 = buildSyntheticMkv(1024 * 1024, 151)
    const mkv2 = buildSyntheticMkv(1024 * 1024, 152)
    const fix1 = swarm.addTorrentFixture({
      name: 'Aborted.Movie.2024.1080p',
      files: [{ path: 'Aborted.Movie.2024.1080p.mkv', data: mkv1 }]
    })
    const fix2 = swarm.addTorrentFixture({
      name: 'Next.Movie.2024.1080p',
      files: [{ path: 'Next.Movie.2024.1080p.mkv', data: mkv2 }]
    })

    const relay = await startRelay({ runtime: RUNTIME })
    cleanups.push(() => relay.close())

    await configureExternal(relay, {
      torrent: { enabled: true },
      indexers: [{ type: 'torznab', name: 'MockTorznab', url: `${eco.baseUrl}/torznab` }]
    })

    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt2000001',
        title: 'Aborted.Movie.2024.1080p',
        infoHash: fix1.infoHash,
        magnet: fix1.magnet,
        sizeBytes: mkv1.length,
        seeders: 30
      }
    ])
    const play1 = await relay.apiJson('/v1/external/play', {
      method: 'POST',
      body: { id: 'imdb:tt2000001', title: 'Aborted Movie', year: 2024 }
    })
    assert.equal(play1.status, 200)

    const ac = new AbortController()
    const streamRes1 = await fetch(resolveUrl(relay.url, play1.data.streamUrl), {
      signal: ac.signal
    })
    assert.equal(streamRes1.status, 200)
    const reader = streamRes1.body.getReader()
    const firstChunk = await reader.read()
    assert.equal(firstChunk.done, false)
    assert.ok(firstChunk.value.length > 0)
    ac.abort()
    await reader.cancel().catch(() => {})

    eco.setTorrents([
      {
        source: 'torznab',
        imdbId: 'tt2000002',
        title: 'Next.Movie.2024.1080p',
        infoHash: fix2.infoHash,
        magnet: fix2.magnet,
        sizeBytes: mkv2.length,
        seeders: 35
      }
    ])
    const { result: play2, elapsedMs } = await measureTiming(() =>
      relay.apiJson('/v1/external/play', {
        method: 'POST',
        body: { id: 'imdb:tt2000002', title: 'Next Movie', year: 2024 }
      })
    )
    assert.equal(play2.status, 200, `Second torrent play failed after abort: ${play2.text}`)
    assert.ok(elapsedMs < 10_000, `Second torrent resolution took ${elapsedMs}ms`)

    await fetchRangeAndVerify({
      relay,
      pathOrUrl: play2.data.streamUrl,
      start: 0,
      end: 65_535,
      expectedBuf: mkv2
    })
    await fetchRangeAndVerify({
      relay,
      pathOrUrl: play2.data.streamUrl,
      start: 524_288,
      end: 589_823,
      expectedBuf: mkv2
    })

    await relay.close()
    await waitFor(
      () =>
        swarm.stats(fix1.infoHash).connectedPeers === 0 &&
        swarm.stats(fix2.infoHash).connectedPeers === 0,
      { timeoutMs: 5_000, intervalMs: 100, label: 'all swarm peers disconnected after close' }
    )
  }
)
