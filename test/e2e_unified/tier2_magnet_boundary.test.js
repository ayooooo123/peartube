import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { measureTiming, waitFor } from './lib/assertions.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { startRelay, startTestnet } from './lib/relay-harness.mjs'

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

function candidateHasHash(cand, hash) {
  const low = String(hash || '').toLowerCase()
  if (!low) return false
  if (String(cand?.infoHash || '').toLowerCase() === low) return true
  if (
    String(cand?.magnet || '')
      .toLowerCase()
      .includes(low)
  )
    return true
  return false
}

function countMagnetTrackers(cand) {
  if (Array.isArray(cand?.trackers)) return cand.trackers.length
  const mag = String(cand?.magnet || '')
  if (!mag) return 0
  try {
    return new URL(mag).searchParams.getAll('tr').length
  } catch {
    return 0
  }
}

async function assertWindowHolds(checkFn, opts = {}) {
  const { windowMs = 2_500, intervalMs = 250, label = 'negative window' } = opts
  const endAt = Date.now() + windowMs
  let checks = 0
  let violation = null
  await waitFor(
    async () => {
      try {
        await checkFn()
      } catch (err) {
        violation = err
        return true
      }
      checks += 1
      return Date.now() >= endAt && checks >= 2
    },
    { timeoutMs: windowMs + 2_000, intervalMs, label }
  )
  if (violation) throw violation
}

async function waitForPeerMagnetIndex(peer, label = 'Peer writes magnet-index.json') {
  const indexPath = join(peer.storageDir, 'magnet-index.json')
  return waitFor(
    () => {
      if (!existsSync(indexPath)) return false
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8'))
      const records = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.records)
          ? parsed.records
          : []
      return records.length >= 1 ? records : false
    },
    { timeoutMs: 10_000, intervalMs: 100, label }
  )
}

async function setupTwoPeerSwarm(defer, eco, torrents, opts = {}) {
  const testnet = await startTestnet(2)
  defer(() => testnet.close())

  const peerA = await startRelay({
    runtime: RUNTIME,
    bootstrap: testnet.bootstrap,
    env: opts.envA || {}
  })
  defer(() => peerA.close())

  const peerB = await startRelay({
    runtime: RUNTIME,
    bootstrap: testnet.bootstrap,
    env: opts.envB || {}
  })
  defer(() => peerB.close())

  eco.setTorrents(torrents)
  const ixType = opts.indexerType || 'stremio'
  const ixUrl =
    ixType === 'zilean'
      ? `${eco.baseUrl}/zilean`
      : ixType === 'torznab'
        ? `${eco.baseUrl}/torznab`
        : `${eco.baseUrl}/stremio`

  const cfgA = await peerA.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: opts.shareA !== undefined ? opts.shareA : true,
      allowExternalOverClearnet: Boolean(opts.allowClearnetA),
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [{ type: ixType, name: `Mock-${ixType}`, url: ixUrl, enabled: true }]
    }
  })
  assert.equal(cfgA.status, 200)

  const cfgB = await peerB.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: opts.shareB !== undefined ? opts.shareB : true,
      allowExternalOverClearnet: Boolean(opts.allowClearnetB),
      torrent: { enabled: true, dhtEnabled: false },
      indexers: []
    }
  })
  assert.equal(cfgB.status, 200)

  return { testnet, peerA, peerB, cfgA: cfgA.data, cfgB: cfgB.data }
}

// ===========================================================================
// F5: P2P Public Magnet Indexer Swarm Discovery Boundaries (5 tests)
// ===========================================================================

test('F5.B1: unknown IMDb ID returns zero candidates cleanly without contacting external indexers', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const hash = '1111111111111111111111111111111111111111'
  const { peerA, peerB } = await setupTwoPeerSwarm(defer, eco, [
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'The.Matrix.1999.1080p.BluRay',
      infoHash: hash,
      fileIdx: 0,
      sizeBytes: 1_500_000_000,
      seeders: 25
    }
  ])

  const idxRes = await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }
  })
  assert.equal(idxRes.status, 200)

  await waitFor(
    async () => {
      const r = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', type: 'movie' }
      })
      return r.status === 200 && r.data?.candidates?.some((c) => candidateHasHash(c, hash))
    },
    { timeoutMs: 15_000, intervalMs: 250, label: 'Peer B discovers tt0133093 magnet' }
  )

  eco.resetCounts()
  const unknownRes = await peerB.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt9999999', type: 'movie' }
  })
  assert.equal(unknownRes.status, 200)
  assert.deepEqual(unknownRes.data?.candidates, [])
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F5.B2: series episode mismatch does not leak other episodes as false positives', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const hashEp1 = '2222222222222222222222222222222222222221'
  const hashEp2 = '2222222222222222222222222222222222222222'
  const { peerA, peerB } = await setupTwoPeerSwarm(defer, eco, [
    {
      source: 'stremio',
      imdbId: 'tt0903747',
      season: 1,
      episode: 1,
      title: 'Breaking.Bad.S01E01.1080p',
      infoHash: hashEp1,
      fileIdx: 0,
      sizeBytes: 900_000_000,
      seeders: 15
    },
    {
      source: 'stremio',
      imdbId: 'tt0903747',
      season: 1,
      episode: 2,
      title: 'Breaking.Bad.S01E02.1080p',
      infoHash: hashEp2,
      fileIdx: 1,
      sizeBytes: 910_000_000,
      seeders: 18
    }
  ])

  await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: {
      id: 'imdb:tt0903747:s01e01',
      imdbId: 'tt0903747',
      type: 'series',
      season: 1,
      episode: 1
    }
  })
  await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: {
      id: 'imdb:tt0903747:s01e02',
      imdbId: 'tt0903747',
      type: 'series',
      season: 1,
      episode: 2
    }
  })

  await waitFor(
    async () => {
      const r = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: {
          id: 'imdb:tt0903747:s01e01',
          imdbId: 'tt0903747',
          type: 'series',
          season: 1,
          episode: 1
        }
      })
      return r.status === 200 && r.data?.candidates?.some((c) => candidateHasHash(c, hashEp1))
    },
    { timeoutMs: 15_000, intervalMs: 250, label: 'Peer B discovers S01E01' }
  )

  eco.resetCounts()
  const ep3Res = await peerB.apiJson('/v1/external/search', {
    method: 'POST',
    body: {
      id: 'imdb:tt0903747:s01e03',
      imdbId: 'tt0903747',
      type: 'series',
      season: 1,
      episode: 3
    }
  })
  assert.equal(ep3Res.status, 200)
  const list = ep3Res.data?.candidates || []
  assert.equal(
    list.some((c) => candidateHasHash(c, hashEp1)),
    false,
    'S01E01 must not leak for S01E03'
  )
  assert.equal(
    list.some((c) => candidateHasHash(c, hashEp2)),
    false,
    'S01E02 must not leak for S01E03'
  )
  assert.equal(list.length, 0)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F5.B3: empty or 1-char query without IMDb ID returns empty/400 safely while diacritics match', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const hash = '3333333333333333333333333333333333333333'
  const { peerA, peerB } = await setupTwoPeerSwarm(
    defer,
    eco,
    [
      {
        source: 'zilean',
        imdbId: 'tt4513674',
        title: 'Café Society 2016 1080p BluRay',
        infoHash: hash,
        sizeBytes: 1_200_000_000
      }
    ],
    { indexerType: 'zilean' }
  )

  const idx = await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt4513674', type: 'movie', title: 'Café Society', year: 2016 }
  })
  assert.equal(idx.status, 200)

  eco.resetCounts()
  for (const q of ['', 'a']) {
    const res = await peerB.apiJson('/v1/external/search', {
      method: 'POST',
      body: { query: q }
    })
    assert.ok(
      res.status === 200 || res.status === 400,
      `Expected 200/400 for query=${JSON.stringify(q)}, got ${res.status}`
    )
    if (res.status === 200) assert.equal((res.data?.candidates || []).length, 0)
  }

  await waitFor(
    async () => {
      const r = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { query: 'Cafe Society' }
      })
      return r.status === 200 && r.data?.candidates?.some((c) => candidateHasHash(c, hash))
    },
    { timeoutMs: 15_000, intervalMs: 250, label: 'Peer B matches folded diacritic title' }
  )

  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F5.B4: Peer A offline/closed degrades gracefully on Peer B within bounded timeout', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const hash = '4444444444444444444444444444444444444444'
  const { peerA, peerB } = await setupTwoPeerSwarm(defer, eco, [
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'The.Matrix.1999.1080p',
      infoHash: hash,
      fileIdx: 0,
      sizeBytes: 1_400_000_000
    }
  ])

  await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  await peerA.close()

  const timed = await measureTiming(() =>
    peerB.apiJson('/v1/external/search', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', type: 'movie' }
    })
  )
  assert.equal(timed.result.status, 200)
  assert.ok(
    timed.elapsedMs < 10_000,
    `Expected search after Peer A drop < 10s, took ${timed.elapsedMs}ms`
  )

  const st = await peerB.apiJson('/v1/status')
  assert.equal(st.status, 200)
})

test('F5.B5: shareMagnetIndex=false on Peer A stops publishing and serving magnets to Peer B', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const hash = '5555555555555555555555555555555555555555'
  const { peerA, peerB, cfgA } = await setupTwoPeerSwarm(
    defer,
    eco,
    [
      {
        source: 'torznab',
        imdbId: 'tt0133093',
        title: 'Private.Index.Film.1080p',
        infoHash: hash,
        sizeBytes: 1_300_000_000,
        seeders: 20
      }
    ],
    { indexerType: 'torznab', shareA: false }
  )

  assert.equal(cfgA.shareMagnetIndex, false)

  const resA = await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(resA.status, 200)
  assert.ok(
    resA.data?.candidates?.some((c) => candidateHasHash(c, hash)),
    'Peer A itself sees external indexer result'
  )

  eco.resetCounts()
  await assertWindowHolds(
    async () => {
      const resB = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', type: 'movie' }
      })
      assert.equal(resB.status, 200)
      assert.equal(
        (resB.data?.candidates || []).length,
        0,
        'Peer B must not receive magnets when Peer A shareMagnetIndex=false'
      )
    },
    {
      windowMs: 2_500,
      intervalMs: 250,
      label: 'Peer B receives 0 magnets while shareMagnetIndex=false'
    }
  )
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

// ===========================================================================
// F6: Magnet Index Deduplication, Validation, Bounds & Privacy (5 tests)
// ===========================================================================

test('F6.B1: oversized title (>300B) and >8 trackers are bounded/clamped without breaking P2P framing', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const bigHash = '6666666666666666666666666666666666666666'
  const canaryHash = '6666666666666666666666666666666666666667'
  const manyTrackers = Array.from({ length: 15 }, (_, i) => `http://127.0.0.1:${9100 + i}/announce`)
  const longTitle = `LongMovieTitle_${'X'.repeat(485)}`

  const { peerA, peerB } = await setupTwoPeerSwarm(defer, eco, [
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: longTitle,
      infoHash: bigHash,
      fileIdx: 0,
      sizeBytes: 1_000_000_000,
      trackers: manyTrackers
    },
    {
      source: 'stremio',
      imdbId: 'tt0816692',
      title: 'Interstellar.2014.1080p',
      infoHash: canaryHash,
      fileIdx: 0,
      sizeBytes: 2_000_000_000,
      trackers: ['http://127.0.0.1:9199/announce']
    }
  ])

  await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0816692', type: 'movie' }
  })

  eco.resetCounts()
  await waitFor(
    async () => {
      const r = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0816692', type: 'movie' }
      })
      return r.status === 200 && r.data?.candidates?.some((c) => candidateHasHash(c, canaryHash))
    },
    {
      timeoutMs: 15_000,
      intervalMs: 250,
      label: 'Peer B receives canary record proving framing intact'
    }
  )

  const bigRes = await peerB.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(bigRes.status, 200)
  for (const cand of bigRes.data?.candidates || []) {
    assert.ok(
      Buffer.byteLength(String(cand.title || ''), 'utf8') <= 240,
      'Title must be bounded <= 240 UTF-8 bytes'
    )
    assert.ok(countMagnetTrackers(cand) <= 8, 'Tracker count must be bounded <= 8')
  }
  assert.equal(eco.counts.totalExternalIndexers, 0)

  assert.equal((await peerA.apiJson('/v1/status')).status, 200)
  assert.equal((await peerB.apiJson('/v1/status')).status, 200)
})

test('F6.B2: invalid infoHashes (all-zero, non-hex, short) and unsafe/credentialed tracker URLs are rejected/stripped', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const validHash = 'abcdef0123456789abcdef0123456789abcdef01'
  const zeroHash = '0000000000000000000000000000000000000000'
  const nonHexHash = 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'
  const shortHash = 'deadbeef'

  const { peerA, peerB } = await setupTwoPeerSwarm(defer, eco, [
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'ZeroHash.1080p',
      infoHash: zeroHash,
      fileIdx: 0,
      sizeBytes: 1_000_000
    },
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'NonHex.1080p',
      infoHash: nonHexHash,
      fileIdx: 0,
      sizeBytes: 1_000_000
    },
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'ShortHash.1080p',
      infoHash: shortHash,
      fileIdx: 0,
      sizeBytes: 1_000_000
    },
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'Valid.With.Unsafe.Trackers.1080p',
      infoHash: validHash,
      fileIdx: 0,
      sizeBytes: 1_500_000_000,
      trackers: [
        'file:///etc/passwd',
        'javascript:alert(1)',
        'http://alice:s3cr3t@127.0.0.1:9999/announce?passkey=TOPSECRET',
        'http://127.0.0.1:9888/announce'
      ]
    }
  ])

  await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })

  eco.resetCounts()
  const hitRes = await waitFor(
    async () => {
      const r = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', type: 'movie' }
      })
      return r.status === 200 && r.data?.candidates?.some((c) => candidateHasHash(c, validHash))
        ? r
        : null
    },
    { timeoutMs: 15_000, intervalMs: 250, label: 'Peer B receives valid sanitized record' }
  )

  const cands = hitRes.data.candidates
  assert.equal(
    cands.some((c) => candidateHasHash(c, zeroHash)),
    false
  )
  assert.equal(
    cands.some((c) => candidateHasHash(c, nonHexHash)),
    false
  )
  assert.equal(
    cands.some((c) => candidateHasHash(c, shortHash)),
    false
  )

  const serialized = JSON.stringify(cands)
  assert.equal(serialized.includes('file://'), false)
  assert.equal(serialized.includes('javascript:'), false)
  assert.equal(serialized.includes('alice:s3cr3t'), false)
  assert.equal(serialized.includes('TOPSECRET'), false)
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F6.B3: privateRouting=true on Peer A disables shareMagnetIndex and prevents P2P serving', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const hash = '7777777777777777777777777777777777777777'
  const { peerA, peerB, cfgA } = await setupTwoPeerSwarm(
    defer,
    eco,
    [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Private.Routing.A.1080p',
        infoHash: hash,
        fileIdx: 0,
        sizeBytes: 1_000_000_000
      }
    ],
    {
      envA: { PEARTUBE_PRIVATE_ROUTING: '1' },
      shareA: true,
      allowClearnetA: true
    }
  )

  assert.equal(cfgA.shareMagnetIndex, false, 'privateRouting must force shareMagnetIndex=false')
  assert.equal(cfgA.torrent?.dhtEnabled, false, 'privateRouting must force dhtEnabled=false')

  const resA = await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(resA.status, 200)

  eco.resetCounts()
  await assertWindowHolds(
    async () => {
      const resB = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', type: 'movie' }
      })
      assert.equal(resB.status, 200)
      assert.equal((resB.data?.candidates || []).length, 0)
    },
    {
      windowMs: 2_500,
      intervalMs: 250,
      label: 'Peer B receives 0 magnets while Peer A privateRouting=true'
    }
  )
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F6.B4: privateRouting=true on Peer B blocks clearnet P2P magnet queries and external play', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const hash = '8888888888888888888888888888888888888888'
  const { peerA, peerB, cfgB } = await setupTwoPeerSwarm(
    defer,
    eco,
    [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'Private.Routing.B.1080p',
        infoHash: hash,
        fileIdx: 0,
        sizeBytes: 1_000_000_000
      }
    ],
    {
      envB: { PEARTUBE_PRIVATE_ROUTING: '1' },
      shareB: true,
      allowClearnetB: false
    }
  )

  assert.equal(cfgB.shareMagnetIndex, false)
  assert.equal(cfgB.torrent?.dhtEnabled, false)

  const resA = await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(resA.status, 200)
  assert.ok(
    resA.data?.candidates?.some((c) => candidateHasHash(c, hash)),
    'Peer A must index target magnet'
  )
  await waitForPeerMagnetIndex(peerA, 'Peer A magnet-index.json ready before querying Peer B')

  eco.resetCounts()
  await assertWindowHolds(
    async () => {
      const blockedPlay = await peerB.apiJson('/v1/external/play', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', type: 'movie' }
      })
      assert.equal(blockedPlay.status, 403)

      const blockedSearch = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', type: 'movie' }
      })
      assert.ok(
        blockedSearch.status === 403 ||
          (blockedSearch.status === 200 && (blockedSearch.data?.candidates || []).length === 0),
        `Expected 403 or empty search on privateRouting peer, got ${blockedSearch.status}`
      )
    },
    {
      windowMs: 2_500,
      intervalMs: 250,
      label: 'Peer B blocks play (403) and P2P queries when !allowExternalOverClearnet'
    }
  )

  const overrideCfg = await peerB.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { allowExternalOverClearnet: true }
  })
  assert.equal(overrideCfg.status, 200)

  await assertWindowHolds(
    async () => {
      const searchAfterOverride = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', type: 'movie' }
      })
      assert.equal(searchAfterOverride.status, 200)
      assert.equal(
        (searchAfterOverride.data?.candidates || []).some((c) => candidateHasHash(c, hash)),
        false,
        'privateRouting peer must not query public P2P magnet index'
      )
      assert.equal((searchAfterOverride.data?.candidates || []).length, 0)
    },
    {
      windowMs: 2_500,
      intervalMs: 250,
      label: 'Peer B returns 0 P2P magnet hits even with allowExternalOverClearnet=true'
    }
  )
  assert.equal(eco.counts.totalExternalIndexers, 0)
})

test('F6.B5: high-volume catalog (>30 records) respects <=24 per-response cap and persists 0600 magnet-index.json', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())

  const records = Array.from({ length: 40 }, (_, i) => ({
    source: 'zilean',
    imdbId: 'tt0133093',
    title: `The.Matrix.1999.Release.${String(i).padStart(2, '0')}.1080p`,
    infoHash: `99999999999999999999999999999999999999${String(i).padStart(2, '0')}`,
    sizeBytes: 1_000_000_000 + i * 1024
  }))

  const { peerA, peerB } = await setupTwoPeerSwarm(defer, eco, records, { indexerType: 'zilean' })
  const idx = await peerA.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(idx.status, 200)

  eco.resetCounts()
  const hitRes = await waitFor(
    async () => {
      const r = await peerB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', type: 'movie' }
      })
      return r.status === 200 && (r.data?.candidates || []).length >= 1 ? r : null
    },
    { timeoutMs: 15_000, intervalMs: 250, label: 'Peer B receives bounded P2P magnet hits' }
  )

  const count = hitRes.data.candidates.length
  assert.ok(count >= 1 && count <= 24, `Expected 1..24 P2P magnet hits per response, got ${count}`)
  assert.equal(eco.counts.totalExternalIndexers, 0)

  const indexPath = join(peerA.storageDir, 'magnet-index.json')
  assert.equal(existsSync(indexPath), true, 'Expected magnet-index.json on Peer A storage')
  assert.equal(statSync(indexPath).mode & 0o777, 0o600, 'magnet-index.json must be mode 0600')
  const parsed = JSON.parse(readFileSync(indexPath, 'utf8'))
  assert.ok(parsed && typeof parsed === 'object')
})
