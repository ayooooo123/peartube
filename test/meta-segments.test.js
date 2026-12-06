import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'
import { createPeerCommands } from '../src/peer-commands.js'
import * as metaHttp from '../src/meta-http.js'

async function loadSegmentsModule() {
  let mod = null
  try {
    mod = await import('../src/meta-segments.js')
  } catch (err) {
    void err
  }
  assert.ok(mod, 'src/meta-segments.js must be present')
  return mod
}

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler)
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(done))
      })
    })
  })
}

async function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => (raw += chunk))
        res.on('end', () => {
          let data = null
          try {
            data = JSON.parse(raw)
          } catch (err) {
            void err
          }
          resolve({ status: res.statusCode, data })
        })
      })
      .on('error', reject)
  })
}

test('meta-segments request validation, cache key formatting, and span bounds', async () => {
  const {
    MAX_SEGMENTS_BYTES,
    decodeSegmentsCacheRecord,
    encodeSegmentsCacheRecord,
    normalizeSegmentSpan,
    parseSegmentsRequest,
    segmentsCacheKey
  } = await loadSegmentsModule()
  const tvReq = parseSegmentsRequest({ imdbId: 'TT0903747', season: '1', episode: '2' })
  assert.deepEqual(tvReq, { imdbId: 'tt0903747', season: 1, episode: 2, isMovie: false })
  assert.equal(segmentsCacheKey(tvReq), 'segments:tt0903747:s1e2')

  const movieReq = parseSegmentsRequest({ imdbId: 'tt0133093', isMovie: '1' })
  assert.deepEqual(movieReq, { imdbId: 'tt0133093', season: null, episode: null, isMovie: true })
  assert.equal(segmentsCacheKey(movieReq), 'segments:tt0133093:movie')

  assert.throws(() => parseSegmentsRequest({ imdbId: 'bad', season: 1, episode: 1 }), {
    status: 400
  })
  assert.throws(() => parseSegmentsRequest({ imdbId: 'tt1234', season: 1, episode: 1 }), {
    status: 400
  })
  assert.throws(() => parseSegmentsRequest({ imdbId: 'tt0903747', season: 0, episode: 1 }), {
    status: 400
  })
  assert.throws(() => parseSegmentsRequest({ imdbId: 'tt0903747', season: 1, episode: -2 }), {
    status: 400
  })
  assert.throws(() => parseSegmentsRequest({ imdbId: 'tt0903747' }), { status: 400 })

  // Span validation: finite non-negative startMs < endMs
  assert.deepEqual(normalizeSegmentSpan({ start_ms: 2500, end_ms: 58000 }), {
    startMs: 2500,
    endMs: 58000
  })
  assert.equal(normalizeSegmentSpan({ start_ms: -1, end_ms: 5000 }), null)
  assert.equal(normalizeSegmentSpan({ start_ms: 5000, end_ms: 5000 }), null)
  assert.equal(normalizeSegmentSpan({ start_ms: 6000, end_ms: 5000 }), null)
  assert.equal(normalizeSegmentSpan({ start_ms: Number.NaN, end_ms: 5000 }), null)
  assert.equal(normalizeSegmentSpan({ start_ms: 0, end_ms: Number.POSITIVE_INFINITY }), null)
  assert.equal(normalizeSegmentSpan({ start_ms: '0', end_ms: '5000' }), null)

  // Cache record round-trip, key match, TTL expiry, and exact 4096 vs 4097 byte bound
  const now = Date.now()
  const encoded = encodeSegmentsCacheRecord({
    imdbId: 'tt0903747',
    season: 1,
    episode: 1,
    isMovie: false,
    intro: { startMs: 2500, endMs: 58000 },
    noRecap: true,
    cachedAt: now,
    expiresAt: now + 60_000
  })
  assert.ok(encoded.byteLength <= MAX_SEGMENTS_BYTES)
  const decoded = decodeSegmentsCacheRecord(encoded, {
    now,
    expectedKey: 'segments:tt0903747:s1e1',
    requireData: true
  })
  assert.equal(decoded?.imdbId, 'tt0903747')
  assert.deepEqual(decoded?.intro, { startMs: 2500, endMs: 58000 })
  assert.equal(decoded?.noRecap, true)
  assert.equal(decoded?.cachedAt, now)
  assert.equal(decoded?.expiresAt, now + 60_000)
  assert.equal(
    decodeSegmentsCacheRecord(encoded, { now, expectedKey: 'segments:tt0903747:s1e2' }),
    null
  )
  assert.equal(decodeSegmentsCacheRecord(encoded, { now: now + 120_000 }), null)

  // Non-string imdbId rejected with HTTP 400
  for (const badImdb of [123456, {}, ['tt0903747'], null, true]) {
    assert.throws(() => parseSegmentsRequest({ imdbId: badImdb, season: 1, episode: 1 }), {
      status: 400
    })
  }

  // Exact byte-limit guard: valid JSON padded to 4096 bytes accepted, 4097 bytes rejected
  const jsonStr = b4a.toString(encoded, 'utf8')
  const exact4096 = b4a.from(jsonStr + ' '.repeat(MAX_SEGMENTS_BYTES - encoded.byteLength), 'utf8')
  const over4097 = b4a.from(
    jsonStr + ' '.repeat(MAX_SEGMENTS_BYTES + 1 - encoded.byteLength),
    'utf8'
  )
  assert.equal(exact4096.byteLength, MAX_SEGMENTS_BYTES)
  assert.equal(over4097.byteLength, MAX_SEGMENTS_BYTES + 1)
  assert.equal(decodeSegmentsCacheRecord(exact4096, { now })?.imdbId, 'tt0903747')
  assert.equal(decodeSegmentsCacheRecord(over4097, { now }), null)

  // Byte-exact v1 wire fixtures matching Rust encoder/decoder contract
  const fixedNow = 1_700_000_000_000
  const tvPositiveJson =
    '{"v":1,"id":"segments:tt0903747:s1e1","imdbId":"tt0903747","season":1,"episode":1,"isMovie":false,"intro":{"startMs":2500,"endMs":58000},"recap":null,"outro":null,"postCredits":null,"noIntro":false,"noRecap":true,"noOutro":false,"cachedAt":1700000000000,"expiresAt":1700000060000}'
  const encodedFixed = encodeSegmentsCacheRecord({
    imdbId: 'tt0903747',
    season: 1,
    episode: 1,
    isMovie: false,
    intro: { startMs: 2500, endMs: 58000 },
    noRecap: true,
    cachedAt: fixedNow,
    expiresAt: fixedNow + 60_000
  })
  assert.equal(b4a.toString(encodedFixed, 'utf8'), tvPositiveJson)

  const moviePositiveJson =
    '{"v":1,"id":"segments:tt0133093:movie","imdbId":"tt0133093","season":null,"episode":null,"isMovie":true,"intro":null,"recap":null,"outro":{"startMs":7800000,"endMs":8100000},"postCredits":{"startMs":8100000,"endMs":8160000},"noIntro":true,"noRecap":false,"noOutro":false,"cachedAt":1700000000000,"expiresAt":1700000060000}'
  const encodedMovie = encodeSegmentsCacheRecord({
    imdbId: 'tt0133093',
    isMovie: true,
    outro: { startMs: 7_800_000, endMs: 8_100_000 },
    postCredits: { startMs: 8_100_000, endMs: 8_160_000 },
    noIntro: true,
    cachedAt: fixedNow,
    expiresAt: fixedNow + 60_000
  })
  assert.equal(b4a.toString(encodedMovie, 'utf8'), moviePositiveJson)
  const decodedMovie = decodeSegmentsCacheRecord(b4a.from(moviePositiveJson, 'utf8'), {
    now: fixedNow,
    expectedKey: 'segments:tt0133093:movie',
    requireData: true
  })
  assert.equal(decodedMovie?.isMovie, true)
  assert.equal(decodedMovie?.season, null)
  assert.equal(decodedMovie?.episode, null)
  assert.deepEqual(decodedMovie?.postCredits, { startMs: 8_100_000, endMs: 8_160_000 })

  const negativeJson =
    '{"v":1,"id":"segments:tt0133093:movie","imdbId":"tt0133093","season":null,"episode":null,"isMovie":true,"intro":null,"recap":null,"outro":null,"postCredits":null,"noIntro":false,"noRecap":false,"noOutro":false,"cachedAt":1700000000000,"expiresAt":1700000060000}'
  assert.ok(decodeSegmentsCacheRecord(b4a.from(negativeJson, 'utf8'), { now: fixedNow }))
  assert.equal(
    decodeSegmentsCacheRecord(b4a.from(negativeJson, 'utf8'), {
      now: fixedNow,
      requireData: true
    }),
    null
  )

  // Strict peer wire rejection: unnormalized case/whitespace, missing fields, bad TTL bounds, non-int/non-bool
  const baseWire = JSON.parse(jsonStr)
  const badWires = [
    { ...baseWire, id: 'SEGMENTS:TT0903747:S1E1' },
    { ...baseWire, id: ' segments:tt0903747:s1e1 ' },
    { ...baseWire, imdbId: 'TT0903747' },
    { ...baseWire, imdbId: ' tt0903747 ' },
    { ...baseWire, cachedAt: undefined },
    { ...baseWire, season: undefined },
    { ...baseWire, expiresAt: now + 8 * 24 * 60 * 60 * 1000 },
    { ...baseWire, cachedAt: now - 8 * 24 * 60 * 60 * 1000, expiresAt: now + 60_000 },
    { ...baseWire, cachedAt: now + 60_000, expiresAt: now + 60_000 },
    { ...baseWire, imdbId: 'tt0000001' },
    { ...baseWire, season: 2 },
    { ...baseWire, isMovie: true },
    { ...baseWire, noIntro: 'false' },
    { ...baseWire, noIntro: null },
    { ...baseWire, noOutro: undefined },
    { ...baseWire, postCredits: undefined },
    { ...baseWire, intro: { start_ms: 2500, end_ms: 58000 } },
    { ...baseWire, intro: { startMs: 2500.5, endMs: 58000 } },
    { ...baseWire, recap: { startMs: 5000, endMs: 1000 } },
    {
      ...JSON.parse(moviePositiveJson),
      season: undefined,
      episode: undefined
    }
  ]
  for (const bad of badWires) {
    assert.equal(
      decodeSegmentsCacheRecord(b4a.from(JSON.stringify(bad), 'utf8'), { now }),
      null,
      `Expected wire payload rejection for ${JSON.stringify(bad)}`
    )
  }
})

test('fetchIntroDbSegments handles real TV/movie schemas, documented all-null misses, and rejects malformed/404', async () => {
  const { fetchIntroDbSegments, parseSegmentsRequest } = await loadSegmentsModule()
  const seenUrls = []
  const req = parseSegmentsRequest({ imdbId: 'tt0903747', season: 1, episode: 1 })
  const movieReq = parseSegmentsRequest({ imdbId: 'tt0133093', isMovie: true })

  const hit = await fetchIntroDbSegments(req, {
    baseUrl: 'https://introdb.test',
    fetchJson: async (url) => {
      seenUrls.push(url)
      return {
        status: 200,
        data: {
          imdb_id: 'tt0903747',
          media_type: 'tv',
          season: 1,
          episode: 1,
          intro: { start_ms: 2500, end_ms: 58000 },
          recap: null,
          outro: { start_ms: 2500000, end_ms: 2620000 },
          post_credits: { start_ms: 2630000, end_ms: 2650000 },
          no_intro: false,
          no_recap: true,
          no_outro: false
        }
      }
    }
  })
  assert.equal(seenUrls[0], 'https://introdb.test/segments?imdb_id=tt0903747&season=1&episode=1')
  assert.equal(hit.ok, true)
  assert.equal(hit.found, true)
  assert.equal(hit.cacheNegative, false)
  assert.equal(hit.temporaryError, false)
  assert.deepEqual(hit.record, {
    imdbId: 'tt0903747',
    season: 1,
    episode: 1,
    isMovie: false,
    source: 'introdb',
    intro: { startMs: 2500, endMs: 58000 },
    recap: null,
    outro: { startMs: 2500000, endMs: 2620000 },
    postCredits: { startMs: 2630000, endMs: 2650000 },
    noIntro: false,
    noRecap: true,
    noOutro: false
  })

  // Real IntroDB movie schema returns season: 0, episode: 0, media_type: 'movie' -> normalized to null!
  const movieHit = await fetchIntroDbSegments(movieReq, {
    baseUrl: 'https://introdb.test',
    fetchJson: async () => ({
      status: 200,
      data: {
        imdb_id: 'tt0133093',
        media_type: 'movie',
        season: 0,
        episode: 0,
        intro: null,
        recap: null,
        outro: { start_ms: 7_800_000, end_ms: 8_100_000 },
        post_credits: { start_ms: 8_100_000, end_ms: 8_160_000 },
        no_intro: true,
        no_recap: false,
        no_outro: false
      }
    })
  })
  assert.equal(movieHit.ok, true)
  assert.equal(movieHit.found, true)
  assert.equal(movieHit.cacheNegative, false)
  assert.equal(movieHit.record.isMovie, true)
  assert.equal(movieHit.record.season, null)
  assert.equal(movieHit.record.episode, null)
  assert.deepEqual(movieHit.record.outro, { startMs: 7_800_000, endMs: 8_100_000 })
  assert.deepEqual(movieHit.record.postCredits, { startMs: 8_100_000, endMs: 8_160_000 })

  // Documented IntroDB 200 all-null response (including movie 0/0 + is_movie) is a confirmed normal miss
  const miss200 = await fetchIntroDbSegments(movieReq, {
    baseUrl: 'https://introdb.test',
    fetchJson: async () => ({
      status: 200,
      data: {
        imdb_id: 'tt0133093',
        media_type: 'movie',
        is_movie: true,
        season: 0,
        episode: 0,
        intro: null,
        recap: null,
        outro: null,
        post_credits: null,
        no_intro: false,
        no_recap: false,
        no_outro: false
      }
    })
  })
  assert.equal(miss200.ok, true)
  assert.equal(miss200.found, false)
  assert.equal(miss200.cacheNegative, true)
  assert.equal(miss200.temporaryError, false)

  // Full TV all-null positive control vs incomplete 3-null-only negative rejection
  const fullTvMiss = await fetchIntroDbSegments(req, {
    baseUrl: 'https://introdb.test',
    fetchJson: async () => ({
      status: 200,
      data: {
        imdb_id: 'tt0903747',
        media_type: 'tv',
        is_movie: false,
        season: 1,
        episode: 1,
        intro: null,
        recap: null,
        outro: null,
        post_credits: null,
        no_intro: false,
        no_recap: false,
        no_outro: false
      }
    })
  })
  assert.equal(fullTvMiss.ok, true)
  assert.equal(fullTvMiss.found, false)
  assert.equal(fullTvMiss.cacheNegative, true)
  assert.equal(fullTvMiss.temporaryError, false)

  // Incomplete, contradictory-alias, string/null-coord, or malformed 200s MUST NOT cache for 6 hours
  const malformedTvPayloads = [
    {},
    { status: 'ok' },
    { intro: null },
    { intro: null, recap: null, outro: null },
    {
      imdb_id: 'tt0903747',
      media_type: 'tv',
      is_movie: false,
      season: 1,
      episode: 1,
      intro: null,
      recap: null,
      outro: null
    },
    { intro: null, recap: null, outro: null, no_intro: null },
    { no_intro: 'false' },
    {
      imdb_id: 'tt0903747',
      imdbId: 'tt0000001',
      intro: { start_ms: 1000, end_ms: 5000 }
    },
    {
      no_intro: false,
      noIntro: true,
      intro: { start_ms: 1000, end_ms: 5000 }
    },
    {
      is_movie: false,
      isMovie: true,
      intro: { start_ms: 1000, end_ms: 5000 }
    },
    { season: null, episode: 1, intro: { start_ms: 1000, end_ms: 5000 } },
    { season: '1', episode: '1', intro: { start_ms: 1000, end_ms: 5000 } },
    { media_type: 'movie', intro: { start_ms: 1000, end_ms: 5000 } },
    { imdb_id: 'tt9999999', intro: { start_ms: 1000, end_ms: 5000 } },
    { season: 2, episode: 1, intro: { start_ms: 1000, end_ms: 5000 } },
    { is_movie: true, intro: { start_ms: 1000, end_ms: 5000 } },
    { intro: { start_ms: 2500, end_ms: 58000 }, recap: { start_ms: 1000, end_ms: 500 } }
  ]
  for (const data of malformedTvPayloads) {
    const badRes = await fetchIntroDbSegments(req, {
      baseUrl: 'https://introdb.test',
      fetchJson: async () => ({ status: 200, data })
    })
    assert.equal(badRes.ok, false, `Expected rejection for ${JSON.stringify(data)}`)
    assert.equal(badRes.found, false)
    assert.equal(badRes.cacheNegative, false)
    assert.equal(badRes.temporaryError, true)
  }

  // Movie with non-zero season/episode or TV media_type rejected
  for (const badMovie of [
    { media_type: 'tv', season: 0, episode: 0, intro: null, recap: null, outro: null },
    { media_type: 'movie', season: 1, episode: 0, outro: { start_ms: 1000, end_ms: 5000 } }
  ]) {
    const res = await fetchIntroDbSegments(movieReq, {
      baseUrl: 'https://introdb.test',
      fetchJson: async () => ({ status: 200, data: badMovie })
    })
    assert.equal(res.ok, false)
    assert.equal(res.cacheNegative, false)
    assert.equal(res.temporaryError, true)
  }

  // IntroDB /segments never returns 404 for missing data -> treat 404 as transient (NOT 6h negative!)
  const err404 = await fetchIntroDbSegments(req, {
    baseUrl: 'https://introdb.test',
    fetchJson: async () => ({ status: 404, data: null })
  })
  assert.equal(err404.ok, false)
  assert.equal(err404.found, false)
  assert.equal(err404.cacheNegative, false)
  assert.equal(err404.temporaryError, true)
  assert.equal(err404.record.source, 'none')

  const err500 = await fetchIntroDbSegments(req, {
    baseUrl: 'https://introdb.test',
    fetchJson: async () => ({ status: 503, data: null })
  })
  assert.equal(err500.ok, false)
  assert.equal(err500.found, false)
  assert.equal(err500.cacheNegative, false)
  assert.equal(err500.temporaryError, true)
  assert.equal(err500.record.source, 'none')
})

test('privacy gate: p2pOnlyMetadata blocks IntroDB fetch while privateRouting does NOT block it', async () => {
  assert.equal(
    typeof metaHttp.getMetaSegmentsSerialized,
    'function',
    'meta-http must export getMetaSegmentsSerialized'
  )
  const { getMetaSegmentsSerialized } = metaHttp
  let fetchCalls = 0
  const fakeFetch = async (req) => {
    fetchCalls++
    return {
      ok: true,
      found: true,
      cacheNegative: false,
      record: {
        imdbId: req.imdbId,
        season: req.season,
        episode: req.episode,
        isMovie: req.isMovie,
        source: 'introdb',
        intro: { startMs: 5000, endMs: 65000 },
        recap: null,
        outro: null,
        postCredits: null,
        noIntro: false,
        noRecap: false,
        noOutro: false
      }
    }
  }

  // 1. p2pOnlyMetadata=true skips clearnet IntroDB fetch and returns source: 'none' on cache miss.
  const blockedState = {
    node: {
      privateRouting: false,
      meta: {
        isP2pOnly: () => true,
        getLocalSegments: () => null,
        getSegments: async () => null,
        putSegments: () => {}
      }
    }
  }
  const blockedRes = await getMetaSegmentsSerialized(
    blockedState,
    { imdbId: 'tt0903747', season: 1, episode: 1 },
    { fetchSegments: fakeFetch }
  )
  assert.equal(fetchCalls, 0)
  assert.equal(blockedRes.source, 'none')
  assert.equal(blockedRes.intro, null)

  // 2. privateRouting=true with p2pOnlyMetadata=false MUST STILL fetch from IntroDB.
  const stored = []
  const privateRoutingState = {
    node: {
      privateRouting: true,
      meta: {
        isP2pOnly: () => false,
        getLocalSegments: () => null,
        getSegments: async () => null,
        putSegments: (rec) => stored.push(rec)
      }
    }
  }
  const allowedRes = await getMetaSegmentsSerialized(
    privateRoutingState,
    { imdbId: 'tt0903747', season: 1, episode: 1 },
    { fetchSegments: fakeFetch }
  )
  assert.equal(fetchCalls, 1)
  assert.equal(allowedRes.source, 'introdb')
  assert.deepEqual(allowedRes.intro, { startMs: 5000, endMs: 65000 })
  assert.equal(stored.length, 1)

  // 3. Persisted settings.get('p2pOnlyMetadata')=true MUST NOT be shadowed by node.meta.isP2pOnly()=false.
  const shadowedState = {
    node: {
      privateRouting: false,
      meta: {
        isP2pOnly: () => false,
        getLocalSegments: () => null,
        getSegments: async () => null,
        putSegments: () => {}
      }
    },
    settings: { get: (k) => k === 'p2pOnlyMetadata' }
  }
  const shadowedRes = await getMetaSegmentsSerialized(
    shadowedState,
    { imdbId: 'tt0903747', season: 1, episode: 2 },
    { fetchSegments: fakeFetch }
  )
  assert.equal(fetchCalls, 1)
  assert.equal(shadowedRes.source, 'none')

  // 4. listMetaSources separates effective p2pOnlyMetadata from privateRouting (artwork policy).
  const sourcesUnderPrivateRouting = metaHttp.listMetaSources({
    node: {
      privateRouting: true,
      meta: {
        isP2pOnly: () => false,
        listSources: () => [],
        isSeedFull: () => false,
        peerStats: () => null
      }
    }
  })
  assert.equal(sourcesUnderPrivateRouting.p2pOnlyMetadata, false)
})

test('in-flight coalescing, temporary-error backoff, and live allowHop redirect gating', async (t) => {
  assert.equal(
    typeof metaHttp.getMetaSegmentsSerialized,
    'function',
    'meta-http must export getMetaSegmentsSerialized'
  )
  const { getMetaSegmentsSerialized } = metaHttp

  // 1. Concurrent cold requests coalesce into one upstream call (using a shared release barrier).
  let upstreamCalls = 0
  let releaseBarrier = null
  let markStarted = null
  const started = new Promise((resolve) => {
    markStarted = resolve
  })
  const barrier = new Promise((resolve) => {
    releaseBarrier = resolve
  })
  const coalesceState = {
    node: {
      meta: {
        isP2pOnly: () => false,
        getLocalSegments: () => null,
        getSegments: async () => {
          await new Promise((r) => setTimeout(r, 20))
          return null
        },
        putSegments: () => {}
      }
    }
  }
  const slowFetch = async (req) => {
    upstreamCalls++
    markStarted()
    await barrier
    return {
      ok: true,
      found: true,
      cacheNegative: false,
      temporaryError: false,
      record: {
        imdbId: req.imdbId,
        season: req.season,
        episode: req.episode,
        isMovie: false,
        source: 'introdb',
        intro: { startMs: 10_000, endMs: 50_000 },
        recap: null,
        outro: null,
        postCredits: null,
        noIntro: false,
        noRecap: false,
        noOutro: false
      }
    }
  }
  const p1 = getMetaSegmentsSerialized(
    coalesceState,
    { imdbId: 'tt0903747', season: 2, episode: 1 },
    { fetchSegments: slowFetch }
  )
  const p2 = getMetaSegmentsSerialized(
    coalesceState,
    { imdbId: 'tt0903747', season: 2, episode: 1 },
    { fetchSegments: slowFetch }
  )
  await Promise.race([
    started,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('coalesce barrier timeout')), 2000)
    )
  ])
  releaseBarrier()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(upstreamCalls, 1, 'Concurrent cold lookups must coalesce to a single upstream fetch')
  assert.deepEqual(r1.intro, { startMs: 10_000, endMs: 50_000 })
  assert.deepEqual(r2.intro, { startMs: 10_000, endMs: 50_000 })

  // 2. Temporary error sets bounded backoff without caching as 6h confirmed absence.
  let clock = 1_000_000
  let backoffCalls = 0
  let failNext = true
  const putRecords = []
  const backoffState = {
    node: {
      meta: {
        isP2pOnly: () => false,
        getLocalSegments: () => null,
        getSegments: async () => null,
        putSegments: (rec) => putRecords.push(rec)
      }
    }
  }
  const flakyFetch = async (req) => {
    backoffCalls++
    if (failNext) {
      return {
        ok: false,
        found: false,
        cacheNegative: false,
        temporaryError: true,
        record: {
          imdbId: req.imdbId,
          season: req.season,
          episode: req.episode,
          isMovie: false,
          source: 'none',
          intro: null,
          recap: null,
          outro: null,
          postCredits: null,
          noIntro: false,
          noRecap: false,
          noOutro: false
        }
      }
    }
    return {
      ok: true,
      found: true,
      cacheNegative: false,
      temporaryError: false,
      record: {
        imdbId: req.imdbId,
        season: req.season,
        episode: req.episode,
        isMovie: false,
        source: 'introdb',
        intro: { startMs: 15_000, endMs: 65_000 },
        recap: null,
        outro: null,
        postCredits: null,
        noIntro: false,
        noRecap: false,
        noOutro: false
      }
    }
  }
  const errRes = await getMetaSegmentsSerialized(
    backoffState,
    { imdbId: 'tt0903747', season: 2, episode: 2 },
    { fetchSegments: flakyFetch, now: () => clock, tempErrorBackoffMs: 10_000 }
  )
  assert.equal(errRes.source, 'none')
  assert.equal(backoffCalls, 1)
  assert.equal(putRecords.length, 0, 'Temporary errors must never be written to disk cache')

  // Within cooldown window -> skips upstream
  clock += 5_000
  const cooledRes = await getMetaSegmentsSerialized(
    backoffState,
    { imdbId: 'tt0903747', season: 2, episode: 2 },
    { fetchSegments: flakyFetch, now: () => clock, tempErrorBackoffMs: 10_000 }
  )
  assert.equal(cooledRes.source, 'none')
  assert.equal(backoffCalls, 1)

  // After cooldown expires -> retries upstream and succeeds
  clock += 6_000
  failNext = false
  const recoveredRes = await getMetaSegmentsSerialized(
    backoffState,
    { imdbId: 'tt0903747', season: 2, episode: 2 },
    { fetchSegments: flakyFetch, now: () => clock, tempErrorBackoffMs: 10_000 }
  )
  assert.equal(backoffCalls, 2)
  assert.equal(recoveredRes.source, 'introdb')
  assert.deepEqual(recoveredRes.intro, { startMs: 15_000, endMs: 65_000 })

  // 3. Live allowHop: allowed-path control succeeds on redirect, then blocks when p2pOnlyMetadata flips on mid-request.
  let p2pOnly = false
  let flipOnRedirect = false
  let targetHits = 0
  const redirectSrv = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/segments') {
      if (flipOnRedirect) p2pOnly = true
      res.writeHead(302, { location: '/redirected-target' })
      res.end()
      return
    }
    targetHits++
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ intro: { start_ms: 1000, end_ms: 5000 } }))
  })
  t.after(() => redirectSrv.close())
  const redirectState = {
    p2pOnlyMetadata: () => p2pOnly,
    introDbOpts: { baseUrl: redirectSrv.url, allowPrivate: true },
    node: {
      meta: {
        getLocalSegments: () => null,
        getSegments: async () => null,
        putSegments: () => {}
      }
    }
  }
  const allowedRedirect = await getMetaSegmentsSerialized(redirectState, {
    imdbId: 'tt0903747',
    season: 3,
    episode: 1
  })
  assert.equal(allowedRedirect.source, 'introdb')
  assert.equal(targetHits, 1, 'Control redirect must follow when p2pOnlyMetadata stays false')

  flipOnRedirect = true
  const blockedRedirect = await getMetaSegmentsSerialized(redirectState, {
    imdbId: 'tt0903747',
    season: 3,
    episode: 2
  })
  assert.equal(blockedRedirect.source, 'none')
  assert.equal(
    targetHits,
    1,
    'Redirect hop must be blocked when p2pOnlyMetadata turns on mid-flight'
  )
})

test(
  'HTTP /v1/meta/segments, IPC meta.segments, local cache write-through, and P2P peer-mesh sharing',
  { timeout: 60_000 },
  async (t) => {
    let introDbHits = 0
    const mockIntroDb = await startMockServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1')
      if (u.pathname === '/segments' && u.searchParams.get('imdb_id') === 'tt0903747') {
        introDbHits++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            intro: { start_ms: 2500, end_ms: 58000 },
            recap: null,
            outro: { start_ms: 2600000, end_ms: 2700000 },
            post_credits: null,
            no_intro: false,
            no_recap: true,
            no_outro: false
          })
        )
        return
      }
      if (u.pathname === '/segments' && u.searchParams.get('imdb_id') === 'tt0133093') {
        introDbHits++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            imdb_id: 'tt0133093',
            media_type: 'movie',
            is_movie: true,
            season: 0,
            episode: 0,
            intro: null,
            recap: null,
            outro: null,
            post_credits: null,
            no_intro: false,
            no_recap: false,
            no_outro: false
          })
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

    const dirA = mkdtempSync(join(tmpdir(), 'pt-meta-seg-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'pt-meta-seg-b-'))
    const testnet = await createTestnet(2)
    const nodeA = await createNode({ storage: dirA, bootstrap: testnet.bootstrap, worklet: true })
    const nodeB = await createNode({
      storage: dirB,
      bootstrap: testnet.bootstrap,
      worklet: true,
      p2pOnlyMetadata: true
    })
    const peerApiA = await openPeerApi({
      node: nodeA,
      storage: dirA,
      preferredPort: 0,
      listen: true
    })
    const peerApiB = await openPeerApi({
      node: nodeB,
      storage: dirB,
      preferredPort: 0,
      listen: false
    })
    peerApiA.state.introDbOpts = { baseUrl: mockIntroDb.url, allowPrivate: true }
    peerApiB.state.introDbOpts = { baseUrl: mockIntroDb.url, allowPrivate: true }
    const cmdA = createPeerCommands(() => peerApiA.state)
    const cmdB = createPeerCommands(() => peerApiB.state)

    t.after(async () => {
      await peerApiB.close()
      await peerApiA.close()
      await nodeB.close()
      await nodeA.close()
      await testnet.destroy()
      await mockIntroDb.close()
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    })

    // 1. Validation returns HTTP 400 on bad imdbId / missing season.
    const badHttp = await httpGetJson(`${peerApiA.url}/v1/meta/segments?imdbId=nope`)
    assert.equal(badHttp.status, 400)

    // 2. First HTTP fetch on Node A misses cache -> fetches IntroDB -> caches locally.
    const first = await httpGetJson(
      `${peerApiA.url}/v1/meta/segments?imdbId=tt0903747&season=1&episode=1`
    )
    assert.equal(first.status, 200)
    assert.equal(introDbHits, 1)
    assert.deepEqual(first.data, {
      imdbId: 'tt0903747',
      season: 1,
      episode: 1,
      isMovie: false,
      source: 'introdb',
      intro: { startMs: 2500, endMs: 58000 },
      recap: null,
      outro: { startMs: 2600000, endMs: 2700000 },
      postCredits: null,
      noIntro: false,
      noRecap: true,
      noOutro: false
    })

    // 3. Second call via IPC meta.segments hits Node A local disk cache (no second IntroDB call).
    const cachedA = await cmdA.dispatchControl('meta.segments', {
      imdbId: 'tt0903747',
      season: 1,
      episode: 1
    })
    assert.equal(introDbHits, 1)
    assert.equal(cachedA.source, 'p2p')
    assert.deepEqual(cachedA.intro, { startMs: 2500, endMs: 58000 })

    // 4. Negative 404 lookup caches negatively so repeated lookups don't hammer IntroDB.
    const miss1 = await cmdA.dispatchControl('meta.segments', {
      imdbId: 'tt0133093',
      isMovie: true
    })
    assert.equal(miss1.source, 'none')
    assert.equal(miss1.isMovie, true)
    assert.equal(introDbHits, 2)
    const miss2 = await cmdA.dispatchControl('meta.segments', {
      imdbId: 'tt0133093',
      isMovie: true
    })
    assert.equal(miss2.source, 'none')
    assert.equal(introDbHits, 2)

    // 5. Connect Node B (p2pOnlyMetadata=true) directly to Node A so peer mesh pairs.
    await nodeB.connectPeer(nodeA.peerKey)
    const deadline = Date.now() + 20_000
    while (
      Date.now() < deadline &&
      (nodeB.meta.peerStats().peers < 1 || nodeA.meta.peerStats().peers < 1)
    ) {
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.ok(nodeB.meta.peerStats().peers >= 1, 'Node B should connect to Node A on peer mesh')

    // 6. Node B queries meta.segments with p2pOnlyMetadata=true -> gets segments from Node A over P2P!
    const fromPeer = await cmdB.dispatchControl('meta.segments', {
      imdbId: 'tt0903747',
      season: 1,
      episode: 1
    })
    assert.equal(introDbHits, 2, 'Node B must not hit IntroDB clearnet')
    assert.equal(fromPeer.source, 'p2p')
    assert.deepEqual(fromPeer.intro, { startMs: 2500, endMs: 58000 })
    assert.deepEqual(fromPeer.outro, { startMs: 2600000, endMs: 2700000 })
    assert.equal(fromPeer.noRecap, true)

    // 7. Peer hit wrote through to Node B local segments cache preserving TTL verbatim (no renewal).
    const localOnA = nodeA.meta.getLocalSegments('segments:tt0903747:s1e1')
    const localOnB = nodeB.meta.getLocalSegments('segments:tt0903747:s1e1')
    assert.ok(localOnA && localOnB, 'Peer hit should write through to Node B local cache')
    assert.deepEqual(localOnB.intro, { startMs: 2500, endMs: 58000 })
    assert.equal(localOnB.cachedAt, localOnA.cachedAt, 'Peer hop must preserve original cachedAt')
    assert.equal(localOnB.expiresAt, localOnA.expiresAt, 'Peer hop must not renew expiresAt TTL')

    // 8. Negative misses stay local-only and are never served over P2P.
    const negFromPeer = await cmdB.dispatchControl('meta.segments', {
      imdbId: 'tt0133093',
      isMovie: true
    })
    assert.equal(negFromPeer.source, 'none')
    assert.equal(nodeB.meta.getLocalSegments('segments:tt0133093:movie'), null)
  }
)
