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

  // Cache record round-trip, key match, TTL expiry, and 4096 byte bound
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
  assert.equal(
    decodeSegmentsCacheRecord(encoded, { now, expectedKey: 'segments:tt0903747:s1e2' }),
    null
  )
  assert.equal(decodeSegmentsCacheRecord(encoded, { now: now + 120_000 }), null)
  assert.equal(decodeSegmentsCacheRecord(b4a.alloc(MAX_SEGMENTS_BYTES + 1, 0x20)), null)
})

test('fetchIntroDbSegments parses valid upstream payload, caches 404 negatively, and fails open on 500', async () => {
  const { fetchIntroDbSegments, parseSegmentsRequest } = await loadSegmentsModule()
  const seenUrls = []
  const req = parseSegmentsRequest({ imdbId: 'tt0903747', season: 1, episode: 1 })

  const hit = await fetchIntroDbSegments(req, {
    baseUrl: 'https://introdb.test',
    fetchJson: async (url) => {
      seenUrls.push(url)
      return {
        status: 200,
        data: {
          intro: { start_ms: 2500, end_ms: 58000 },
          recap: { start_ms: 1000, end_ms: 500 }, // invalid: start >= end -> dropped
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
  assert.equal(hit.found, true)
  assert.equal(hit.cacheNegative, false)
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

  const miss404 = await fetchIntroDbSegments(req, {
    baseUrl: 'https://introdb.test',
    fetchJson: async () => ({ status: 404, data: null })
  })
  assert.equal(miss404.found, false)
  assert.equal(miss404.cacheNegative, true)
  assert.equal(miss404.record.source, 'none')

  const err500 = await fetchIntroDbSegments(req, {
    baseUrl: 'https://introdb.test',
    fetchJson: async () => ({ status: 503, data: null })
  })
  assert.equal(err500.found, false)
  assert.equal(err500.cacheNegative, false)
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
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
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

    // 7. Peer hit wrote through to Node B local segments cache.
    const localOnB = nodeB.meta.getLocalSegments('segments:tt0903747:s1e1')
    assert.ok(localOnB, 'Peer hit should write through to Node B local cache')
    assert.deepEqual(localOnB.intro, { startMs: 2500, endMs: 58000 })
  }
)
