// Integration & benchmark suite for the embedded BitTorrent engine (peartube-torrent-bare)
// wired through src/external/{store,torrent,embedded-torrent,proxy,manager}.js, acquire.js, and peer-api.js.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import b4a from 'b4a'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'
import { serveProxiedStream } from '../src/external/proxy.js'
import {
  buildSyntheticMkv,
  buildSyntheticMp4,
  createLocalSwarm
} from './e2e_unified/lib/local-torrent-swarm.mjs'
import { apiJson as fetchJson, listenHttp, waitFor as pollFor } from './helpers/common.mjs'

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

const apiJson = (baseUrl, path, opts = {}) =>
  fetchJson(baseUrl, path, { ...opts, timeoutMs: 25_000 })

async function fetchStream(baseUrl, streamPath, init = {}) {
  const res = await fetch(`${baseUrl}${streamPath}`, {
    method: init.method || 'GET',
    headers: init.headers || {},
    signal: init.signal || AbortSignal.timeout(25_000)
  })
  const buf = b4a.from(await res.arrayBuffer())
  return { status: res.status, headers: res.headers, buf }
}

const waitFor = (fn, opts = {}) => pollFor(fn, { timeoutMs: 20_000, ...opts })

function createIndexerAndDebridMock() {
  let torrents = []
  let rdCached = new Set()
  const counts = { rd: 0, indexer: 0 }
  let baseUrl = ''
  const srvPromise = listenHttp(async (req, res) => {
    const u = new URL(req.url, baseUrl)
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    const sendXml = (code, xml) => {
      res.writeHead(code, { 'content-type': 'application/xml' })
      res.end(xml)
    }

    if (u.pathname === '/stremio/manifest.json') {
      return sendJson(200, { id: 'mock.stremio', name: 'MockStremio', version: '1.0.0' })
    }
    if (u.pathname.startsWith('/stremio/stream/')) {
      counts.indexer += 1
      const streams = torrents
        .filter((t) => t.source === 'stremio')
        .map((t) => ({
          name: 'MockStremio\n1080p',
          title: t.title,
          infoHash: t.infoHash,
          ...(t.fileIdx !== undefined ? { fileIdx: t.fileIdx } : {}),
          ...(Array.isArray(t.trackers) && t.trackers.length
            ? { sources: t.trackers.map((tr) => `tracker:${tr}`) }
            : {}),
          behaviorHints: { filename: t.filename || `${t.title}.mkv`, videoSize: t.sizeBytes || 0 }
        }))
      return sendJson(200, { streams })
    }
    if (u.pathname === '/torznab') {
      if (u.searchParams.get('t') === 'caps') {
        return sendXml(200, '<caps><searching><movie-search available="yes"/></searching></caps>')
      }
      counts.indexer += 1
      const items = torrents
        .filter((t) => t.source === 'torznab')
        .map((t) => {
          const encMagnet = (t.magnet || '').replace(/&/g, '&amp;')
          return `<item><title>${t.title}</title>${encMagnet ? `<link>${encMagnet}</link>` : ''}<torznab:attr name="infohash" value="${t.infoHash}"/><torznab:attr name="seeders" value="${t.seeders || 20}"/><torznab:attr name="size" value="${t.sizeBytes || 0}"/></item>`
        })
        .join('')
      return sendXml(200, `<rss><channel>${items}</channel></rss>`)
    }
    if (u.pathname.startsWith('/rd/')) {
      counts.rd += 1
      if (u.pathname === '/rd/user') return sendJson(200, { username: 'rd-test', type: 'premium' })
      if (u.pathname === '/rd/torrents/addMagnet') {
        return sendJson(201, { id: 'rd-job-1' })
      }
      if (u.pathname === '/rd/torrents/info/rd-job-1') {
        const hit = [...rdCached][0]
        if (!hit)
          return sendJson(200, {
            id: 'rd-job-1',
            status: 'magnet_conversion',
            files: [],
            links: []
          })
        return sendJson(200, {
          id: 'rd-job-1',
          status: 'downloaded',
          files: [{ id: 1, path: '/cached.mkv', bytes: hit.buf.length }],
          links: ['https://rd.example/cached']
        })
      }
      if (u.pathname === '/rd/torrents/selectFiles/rd-job-1') {
        res.writeHead(204)
        res.end()
        return
      }
      if (u.pathname === '/rd/unrestrict/link') {
        const hit = [...rdCached][0]
        return sendJson(200, {
          download: `${baseUrl}/cdn/${hit.key}`,
          filename: hit.filename,
          filesize: hit.buf.length
        })
      }
    }
    if (u.pathname.startsWith('/cdn/')) {
      const hit = [...rdCached].find((x) => `/cdn/${x.key}` === u.pathname)
      if (!hit) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, {
        'content-type': 'video/x-matroska',
        'content-length': String(hit.buf.length)
      })
      res.end(req.method === 'HEAD' ? undefined : hit.buf)
      return
    }
    res.writeHead(404)
    res.end()
  })

  return srvPromise.then((srv) => {
    baseUrl = srv.url
    return {
      url: srv.url,
      counts,
      setTorrents(next) {
        torrents = next
      },
      setRdCached(entry) {
        rdCached = entry ? new Set([entry]) : new Set()
      },
      close: srv.close
    }
  })
}

async function openIsolatedPeer(t, { allowPrivateUrls = true, privateRouting = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-bt-e2e-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const node = await createNode({
    storage: dir,
    join: false,
    lan: null,
    worklet: true,
    privateRouting
  })
  const peerApi = await openPeerApi({ node, storage: dir, preferredPort: 0, allowPrivateUrls })
  return {
    dir,
    node,
    peerApi,
    async close() {
      await peerApi.close()
      await node.close()
    }
  }
}

test('embedded BitTorrent capabilities, config persistence/clamping/validation, and privateRouting', async (t) => {
  const peer = await openIsolatedPeer(t)
  t.after(() => peer.close())

  const cfgRes = await apiJson(peer.peerApi.url, '/v1/external/config')
  assert.equal(cfgRes.status, 200)
  assert.equal(cfgRes.data.shareMagnetIndex, true)
  assert.equal(cfgRes.data.capabilities.ready, true)
  assert.equal(cfgRes.data.capabilities.p2pMagnetIndex, true)
  assert.equal(cfgRes.data.capabilities.torrent.available, true)
  assert.equal(cfgRes.data.capabilities.torrent.mode, 'embedded')
  assert.equal(cfgRes.data.capabilities.torrent.enabled, true)

  const testOk = await apiJson(peer.peerApi.url, '/v1/external/test', {
    method: 'POST',
    body: { kind: 'torrent' }
  })
  assert.equal(testOk.status, 200)
  assert.equal(testOk.data.ok, true)

  // Clamping & partial patch preservation
  const clamped = await apiJson(peer.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: {
        cacheMaxMb: 12,
        maxConnections: 999,
        seedingEnabled: true,
        maxUploadKbps: 500,
        seedRatioLimit: 2.5
      }
    }
  })
  assert.equal(clamped.status, 200)
  assert.equal(clamped.data.torrent.cacheMaxMb, 64)
  assert.equal(clamped.data.torrent.maxConnections, 256)
  assert.equal(clamped.data.torrent.seedingEnabled, true)
  assert.equal(clamped.data.torrent.maxUploadKbps, 500)
  assert.equal(clamped.data.torrent.seedRatioLimit, 2.5)
  assert.equal(clamped.data.capabilities.torrent.cacheMaxBytes, 64 * 1024 * 1024)

  const partial = await apiJson(peer.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: { torrent: { enabled: false } }
  })
  assert.equal(partial.status, 200)
  assert.equal(partial.data.torrent.cacheMaxMb, 64)
  assert.equal(partial.data.capabilities.torrent.mode, 'disabled')
  assert.equal(partial.data.capabilities.torrent.available, false)

  const testDisabled = await apiJson(peer.peerApi.url, '/v1/external/test', {
    method: 'POST',
    body: { kind: 'torrent' }
  })
  assert.equal(testDisabled.status, 400)

  // Validation rejections (400)
  const badUrl = await apiJson(peer.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: { torrent: { engineUrl: 'ftp://invalid.local' } }
  })
  assert.equal(badUrl.status, 400)
  const negLimit = await apiJson(peer.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: { torrent: { maxUploadKbps: -10 } }
  })
  assert.equal(negLimit.status, 400)
  const badRatio = await apiJson(peer.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: { torrent: { seedRatioLimit: -1 } }
  })
  assert.equal(badRatio.status, 400)

  const mode = statSync(join(peer.dir, 'external-providers.json')).mode & 0o777
  assert.equal(mode, 0o600)

  // privateRouting forces dhtEnabled=false & shareMagnetIndex=false on view & capabilities
  const privPeer = await openIsolatedPeer(t, { privateRouting: true })
  t.after(() => privPeer.close())
  const privPut = await apiJson(privPeer.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: { shareMagnetIndex: true, torrent: { enabled: true, dhtEnabled: true } }
  })
  assert.equal(privPut.status, 200)
  assert.equal(privPut.data.shareMagnetIndex, false)
  assert.equal(privPut.data.torrent.dhtEnabled, false)
  assert.equal(privPut.data.capabilities.p2pMagnetIndex, false)
})

test('multi-file fileIdx, SxxEyy, largest-video selection, and invalid fileIdx error handling', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  t.after(() => swarm.close())
  const mock = await createIndexerAndDebridMock()
  t.after(() => mock.close())
  const peer = await openIsolatedPeer(t)
  t.after(() => peer.close())

  const ep1 = buildSyntheticMp4(40_000, 1)
  const ep2 = buildSyntheticMkv(76_000, 2)
  const sample = buildSyntheticMp4(18_000, 3)
  const pack = swarm.addTorrentFixture({
    name: 'Show.S01.Complete',
    files: [
      { path: 'Sample.mp4', data: sample },
      { path: 'Show.S01E01.mp4', data: ep1 },
      { path: 'Show.S01E02.mkv', data: ep2 },
      { path: 'readme.txt', data: b4a.from('notes\n') }
    ]
  })

  await apiJson(peer.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { id: 'st', type: 'stremio', url: `${mock.url}/stremio`, enabled: true },
        { id: 'tz', type: 'torznab', url: `${mock.url}/torznab`, enabled: true }
      ]
    }
  })

  // 1. Explicit fileIdx=1 -> ep1
  mock.setTorrents([
    {
      source: 'stremio',
      title: 'Show.S01E01.1080p',
      infoHash: pack.infoHash,
      fileIdx: 1,
      sizeBytes: ep1.length,
      trackers: [swarm.trackerUrl]
    }
  ])
  const s1 = await apiJson(peer.peerApi.url, '/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0903747:s01e01', type: 'series', season: 1, episode: 1, title: 'Show' }
  })
  assert.equal(s1.status, 200)
  const r1 = await apiJson(peer.peerApi.url, '/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: s1.data.candidates[0].id }
  })
  assert.equal(r1.status, 200)
  assert.equal(r1.data.sizeBytes, ep1.length)
  const f1 = await fetchStream(peer.peerApi.url, r1.data.streamUrl)
  assert.equal(f1.status, 200)
  assert.equal(sha256(f1.buf), pack.files[1].sha256)

  // 2. Omitted fileIdx -> S01E02 -> ep2
  mock.setTorrents([
    {
      source: 'torznab',
      title: 'Show.S01.Complete.1080p',
      infoHash: pack.infoHash,
      magnet: pack.magnet,
      sizeBytes: ep2.length,
      seeders: 25
    }
  ])
  const p2 = await apiJson(peer.peerApi.url, '/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0903747:s01e02', type: 'series', season: 1, episode: 2, title: 'Show' }
  })
  assert.equal(p2.status, 200)
  assert.equal(p2.data.sizeBytes, ep2.length)
  const f2 = await fetchStream(peer.peerApi.url, p2.data.streamUrl)
  assert.equal(sha256(f2.buf), pack.files[2].sha256)

  // 3. Movie without fileIdx -> largest non-sample video (ep2)
  const pMovie = await apiJson(peer.peerApi.url, '/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'Movie', year: 2024 }
  })
  assert.equal(pMovie.status, 200)
  assert.equal(pMovie.data.sizeBytes, ep2.length)

  // 4. Invalid fileIdx (-5, 99, 5000) returns 400/502 cleanly
  for (const badIdx of [-5, 99, 5000]) {
    mock.setTorrents([
      {
        source: 'stremio',
        title: 'BadIdx.1080p',
        infoHash: pack.infoHash,
        fileIdx: badIdx,
        sizeBytes: ep1.length,
        trackers: [swarm.trackerUrl]
      }
    ])
    const sBad = await apiJson(peer.peerApi.url, '/v1/external/search', {
      method: 'POST',
      body: { id: 'imdb:tt0903747:s01e01', type: 'series', season: 1, episode: 1 }
    })
    const rBad = await apiJson(peer.peerApi.url, '/v1/external/resolve', {
      method: 'POST',
      body: { candidateId: sBad.data.candidates[0].id }
    })
    assert.ok(
      rBad.status === 400 || rBad.status === 502,
      `Expected 400/502 for fileIdx=${badIdx}, got ${rBad.status}`
    )
  }
})

test('HTTP HEAD/200/206/416, socket cancel, readRange fallback, and zero-byte boundary', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  t.after(() => swarm.close())
  const mock = await createIndexerAndDebridMock()
  t.after(() => mock.close())
  const peer = await openIsolatedPeer(t)
  t.after(() => peer.close())

  const mkv = buildSyntheticMkv(128_000, 9)
  const fixture = swarm.addTorrentFixture({
    name: 'RangeFilm.2024.1080p',
    files: [{ path: 'RangeFilm.2024.1080p.mkv', data: mkv }]
  })
  mock.setTorrents([
    {
      source: 'stremio',
      title: 'RangeFilm.2024.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])
  await apiJson(peer.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [{ id: 'st', type: 'stremio', url: `${mock.url}/stremio`, enabled: true }]
    }
  })

  const play = await apiJson(peer.peerApi.url, '/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'RangeFilm', year: 2024 }
  })
  assert.equal(play.status, 200)

  const head = await fetchStream(peer.peerApi.url, play.data.streamUrl, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('accept-ranges'), 'bytes')
  assert.equal(Number(head.headers.get('content-length')), mkv.length)

  const headerRange = await fetchStream(peer.peerApi.url, play.data.streamUrl, {
    headers: { range: 'bytes=0-4095' }
  })
  assert.equal(headerRange.status, 206)
  assert.equal(headerRange.headers.get('content-range'), `bytes 0-4095/${mkv.length}`)
  assert.equal(b4a.compare(headerRange.buf, mkv.subarray(0, 4096)), 0)

  const midRange = await fetchStream(peer.peerApi.url, play.data.streamUrl, {
    headers: { range: 'bytes=65536-81919' }
  })
  assert.equal(midRange.status, 206)
  assert.equal(b4a.compare(midRange.buf, mkv.subarray(65536, 81920)), 0)

  const suffixRange = await fetchStream(peer.peerApi.url, play.data.streamUrl, {
    headers: { range: 'bytes=-2048' }
  })
  assert.equal(suffixRange.status, 206)
  assert.equal(b4a.compare(suffixRange.buf, mkv.subarray(mkv.length - 2048)), 0)

  const oobRange = await fetchStream(peer.peerApi.url, play.data.streamUrl, {
    headers: { range: 'bytes=500000-600000' }
  })
  assert.equal(oobRange.status, 416)
  assert.equal(oobRange.headers.get('content-range'), `bytes */${mkv.length}`)

  // Mid-stream socket abort does not break subsequent read
  await new Promise((resolve, reject) => {
    const req = httpRequest(new URL(`${peer.peerApi.url}${play.data.streamUrl}`), (res) => {
      assert.equal(res.statusCode, 200)
      res.once('data', () => {
        req.destroy()
        resolve()
      })
      res.on('error', () => resolve())
    })
    req.on('error', (err) => (req.destroyed ? resolve() : reject(err)))
    req.end()
  })
  const afterAbort = await fetchStream(peer.peerApi.url, play.data.streamUrl, {
    headers: { range: 'bytes=1024-2047' }
  })
  assert.equal(afterAbort.status, 206)
  assert.equal(b4a.compare(afterAbort.buf, mkv.subarray(1024, 2048)), 0)

  // Verify proxy readRange fallback + zero-byte HEAD/Range behavior
  const payload = b4a.from('0123456789abcdef')
  const fallbackSrv = await listenHttp((req, res) => {
    if (req.url === '/zero') {
      return serveProxiedStream({
        resolved: { kind: 'torrent', sessionId: 'z1', filename: 'zero.mkv', sizeBytes: 0 },
        torrent: { httpPort: () => 0, readRange: async () => b4a.alloc(0) },
        req,
        res
      })
    }
    return serveProxiedStream({
      resolved: { kind: 'torrent', sessionId: 's1', filename: 'f.mp4', sizeBytes: payload.length },
      torrent: { httpPort: () => 0, readRange: async (_sid, s, e) => payload.subarray(s, e + 1) },
      req,
      res
    })
  })
  t.after(() => fallbackSrv.close())

  const fbRange = await fetchStream(fallbackSrv.url, '/s', { headers: { range: 'bytes=4-9' } })
  assert.equal(fbRange.status, 206)
  assert.equal(fbRange.buf.toString('utf8'), '456789')

  const zHead = await fetchStream(fallbackSrv.url, '/zero', { method: 'HEAD' })
  assert.equal(zHead.status, 200)
  assert.equal(Number(zHead.headers.get('content-length')), 0)
  const zRange = await fetchStream(fallbackSrv.url, '/zero', { headers: { range: 'bytes=0-1' } })
  assert.equal(zRange.status, 416)
})

test('debrid fallback, saveToPearTube (allowPrivateUrls=false & target=relay 400), cache/seeding, and teardown', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 32768 })
  t.after(() => swarm.close())
  const mock = await createIndexerAndDebridMock()
  t.after(() => mock.close())
  // Note: allowPrivateUrls: false proves internal torrent ingest works without relaxing SSRF!
  const peer = await openIsolatedPeer(t, { allowPrivateUrls: false })

  const mkv = buildSyntheticMkv(512 * 1024, 33)
  const fixture = swarm.addTorrentFixture({
    name: 'FallbackSave.2024.1080p',
    files: [{ path: 'FallbackSave.2024.1080p.mkv', data: mkv }]
  })
  mock.setTorrents([
    {
      source: 'torznab',
      title: 'FallbackSave.2024.1080p',
      infoHash: fixture.infoHash,
      magnet: fixture.magnet,
      sizeBytes: mkv.length,
      seeders: 40
    }
  ])

  // Configure debrid (initially uncached) + torznab + torrent enabled (with seeding & cache limits)
  // Note: peer-api allowPrivateUrls=false blocks external indexer URLs on loopback unless allowed,
  // so test allowPrivateUrls=true for mock indexer OR verify direct external.saveToPearTube with allowPrivateUrls=false!
  // Let's test saveToPearTube directly on allowPrivateUrls=false peer AND debrid fallback on allowPrivateUrls=true peer:
  const peerPublic = await openIsolatedPeer(t, { allowPrivateUrls: true })
  t.after(() => peerPublic.close())

  await apiJson(peerPublic.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: {
        enabled: true,
        dhtEnabled: false,
        cacheMaxMb: 64,
        seedingEnabled: true,
        maxUploadKbps: 256,
        seedRatioLimit: 1.0
      },
      debrid: [
        { id: 'rd1', type: 'realdebrid', name: 'RD', apiKey: 'k', baseUrl: `${mock.url}/rd` }
      ],
      indexers: [{ id: 'tz', type: 'torznab', url: `${mock.url}/torznab`, enabled: true }]
    }
  })

  // Debrid miss -> falls back to embedded BitTorrent
  const fallbackPlay = await apiJson(peerPublic.peerApi.url, '/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'FallbackSave', year: 2024 }
  })
  assert.equal(fallbackPlay.status, 200)
  assert.equal(fallbackPlay.data.provider, 'bittorrent')
  assert.equal(fallbackPlay.data.canSaveToPearTube, true)
  assert.ok(mock.counts.rd > 0)

  // Check bounded cache after streaming
  const fullStream = await fetchStream(peerPublic.peerApi.url, fallbackPlay.data.streamUrl)
  assert.equal(sha256(fullStream.buf), fixture.files[0].sha256)
  const stAfter = (await apiJson(peerPublic.peerApi.url, '/v1/external/config')).data.capabilities
    .torrent
  assert.ok(stAfter.cacheBytes <= stAfter.cacheMaxBytes)
  assert.equal(stAfter.seedingEnabled, true)

  // Debrid cache hit -> uses Real-Debrid
  mock.setRdCached({ key: fixture.infoHash, filename: 'cached.mkv', buf: mkv })
  const rdPlay = await apiJson(peerPublic.peerApi.url, '/v1/external/play', {
    method: 'POST',
    body: {
      id: 'imdb:tt0133093',
      type: 'movie',
      title: 'FallbackSave',
      year: 2024,
      skipCache: true
    }
  })
  assert.equal(rdPlay.status, 200)
  assert.equal(rdPlay.data.provider, 'realdebrid')

  // target='relay' on torrent stream -> 400
  const relaySave = await apiJson(peerPublic.peerApi.url, '/v1/external/save', {
    method: 'POST',
    body: {
      token: fallbackPlay.data.token,
      id: 'imdb:tt0133093',
      title: 'FallbackSave',
      target: 'relay'
    }
  })
  assert.equal(relaySave.status, 400)

  // Verify allowPrivateUrls=false acquirer blocks 127.0.0.1 SSRF while allowing http://peartube.internal/external/stream/<token>
  const { createAcquirer } = await import('../src/acquire.js')
  const { buildInternalStreamUrl } = await import('../src/external/embedded-torrent.js')
  const strictAcq = createAcquirer(peer.node, join(peer.dir, 'strict-jobs.json'), {
    allowPrivateUrls: false,
    openInternalStream: (u, h, c) => peerPublic.peerApi.external.openAcquireStream(u, h, c)
  })
  t.after(() => strictAcq.close())

  const { TorrentEngine } = await import('peartube-torrent-bare')
  const directEng = new TorrentEngine({
    storageDir: join(peer.dir, 'direct-bt-test'),
    dhtEnabled: false,
    lsdEnabled: false
  })
  t.after(() => directEng.close())
  const directSess = await directEng.resolveMagnet(fixture.magnet, { fileIdx: 0 })
  assert.ok(directSess.httpPort > 0)
  const ssrfJob = strictAcq.add({
    id: 'imdb:tt0000001',
    title: 'SSRFCheck',
    source: { url: `http://127.0.0.1:${directSess.httpPort}/stream/${directSess.sessionId}` }
  })
  const failedJob = await waitFor(
    async () => {
      const j = strictAcq.get(ssrfJob.jobId)
      return j?.status === 'failed' ? j : null
    },
    { label: 'SSRF failure on 127.0.0.1 when allowPrivateUrls=false' }
  )
  assert.match(failedJob.error, /loopback|refusing/i)

  const internalJob = strictAcq.add({
    id: 'imdb:tt0133093',
    title: 'InternalStreamSave',
    source: { url: buildInternalStreamUrl(fallbackPlay.data.token) }
  })
  const doneInternal = await waitFor(
    async () => {
      const j = strictAcq.get(internalJob.jobId)
      return j?.status === 'done' ? j : null
    },
    { label: 'internal stream ingest with allowPrivateUrls=false' }
  )
  assert.equal(doneInternal.sha256, fixture.files[0].sha256)
  strictAcq.close()
  directEng.close()

  // Also verify HTTP POST /v1/external/save target=local -> PearTube-first library playback
  const tMeta = { id: 'imdb:tt0133093', type: 'movie', title: 'FallbackSave', year: 2024 }
  const saveLocalPublic = await apiJson(peerPublic.peerApi.url, '/v1/external/save', {
    method: 'POST',
    body: { token: fallbackPlay.data.token, ...tMeta, target: 'local' }
  })
  assert.equal(saveLocalPublic.status, 200)
  assert.equal(saveLocalPublic.data.target, 'local')
  await waitFor(
    async () => {
      const j = await apiJson(peerPublic.peerApi.url, `/v1/jobs/${saveLocalPublic.data.job.jobId}`)
      return j.data?.status === 'done' ? j.data : null
    },
    { label: 'torrent ingest job completion (peerPublic)' }
  )

  mock.counts.rd = 0
  mock.counts.indexer = 0
  const libPlay = await apiJson(peerPublic.peerApi.url, '/v1/external/play', {
    method: 'POST',
    body: tMeta
  })
  assert.equal(libPlay.status, 200)
  assert.equal(libPlay.data.mode, 'peartube')
  assert.equal(libPlay.data.source, 'library')
  assert.equal(mock.counts.rd, 0)
  assert.equal(mock.counts.indexer, 0)

  await peer.close()
  await peerPublic.close()
  await waitFor(() => (swarm.stats(fixture.infoHash).connectedPeers === 0 ? true : null), {
    timeoutMs: 5_000,
    label: 'swarm connectedPeers === 0 after teardown'
  })
})

test('benchmark: startup <= 3000ms, seek <= 2000ms, sustained throughput >= 10 MiB/s (16 MiB fixture)', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 65536 })
  t.after(() => swarm.close())
  const mock = await createIndexerAndDebridMock()
  t.after(() => mock.close())
  const peer = await openIsolatedPeer(t)
  t.after(() => peer.close())

  const sizeBytes = 16 * 1024 * 1024
  const mkv = buildSyntheticMkv(sizeBytes, 77)
  const fixture = swarm.addTorrentFixture({
    name: 'BenchFilm.2024.1080p',
    files: [{ path: 'BenchFilm.2024.1080p.mkv', data: mkv }]
  })
  mock.setTorrents([
    {
      source: 'stremio',
      title: 'BenchFilm.2024.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes,
      trackers: [swarm.trackerUrl]
    }
  ])

  await apiJson(peer.peerApi.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false, cacheMaxMb: 128 },
      indexers: [{ id: 'st', type: 'stremio', url: `${mock.url}/stremio`, enabled: true }]
    }
  })

  // Measure resolve + first-byte startup latency (skipping empty-DHT searchGlobal wait via preferExternal)
  const tStart = performance.now()
  const play = await apiJson(peer.peerApi.url, '/v1/external/play', {
    method: 'POST',
    body: {
      id: 'imdb:tt0133093',
      type: 'movie',
      title: 'BenchFilm',
      year: 2024,
      preferExternal: true
    }
  })
  assert.equal(play.status, 200)
  const firstChunk = await fetchStream(peer.peerApi.url, play.data.streamUrl, {
    headers: { range: 'bytes=0-16383' }
  })
  const startupMs = Math.round(performance.now() - tStart)
  assert.equal(firstChunk.status, 206)
  assert.equal(b4a.compare(firstChunk.buf, mkv.subarray(0, 16384)), 0)

  const midOffset = 10 * 1024 * 1024
  const tSeek = performance.now()
  const seekChunk = await fetchStream(peer.peerApi.url, play.data.streamUrl, {
    headers: { range: `bytes=${midOffset}-${midOffset + 65535}` }
  })
  const seekMs = Math.round(performance.now() - tSeek)
  assert.equal(seekChunk.status, 206)
  assert.equal(b4a.compare(seekChunk.buf, mkv.subarray(midOffset, midOffset + 65536)), 0)

  const tSeq = performance.now()
  const full = await fetchStream(peer.peerApi.url, play.data.streamUrl, {
    signal: AbortSignal.timeout(30_000)
  })
  const seqSec = (performance.now() - tSeq) / 1000
  const throughputMiBs = sizeBytes / (1024 * 1024) / seqSec
  assert.equal(full.status, 200)
  assert.equal(full.buf.length, sizeBytes)
  assert.equal(sha256(full.buf), fixture.files[0].sha256)

  const st = (await apiJson(peer.peerApi.url, '/v1/external/config')).data.capabilities.torrent
  const minThroughput = process.env.CI ? 5 : 10
  console.log(
    JSON.stringify({
      benchmark: 'external-torrent-node',
      startupMs,
      seekMs,
      throughputMiBs: Number(throughputMiBs.toFixed(2)),
      cacheBytes: st.cacheBytes,
      cacheMaxBytes: st.cacheMaxBytes
    })
  )

  assert.ok(startupMs <= 3000, `startupMs ${startupMs} > 3000`)
  assert.ok(seekMs <= 2000, `seekMs ${seekMs} > 2000`)
  assert.ok(
    throughputMiBs >= minThroughput,
    `throughputMiBs ${throughputMiBs.toFixed(2)} < ${minThroughput}`
  )
  assert.ok(st.cacheBytes <= st.cacheMaxBytes)
})

test('updateConfig is lazy until resolveMagnet and uses latest pending config', async (t) => {
  const { existsSync } = await import('node:fs')
  const { createEmbeddedTorrentResolver } = await import('../src/external/embedded-torrent.js')

  const dirIdle = mkdtempSync(join(tmpdir(), 'peartube-bt-lazy-idle-'))
  t.after(() => rmSync(dirIdle, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  let cfg = { enabled: true, cacheMaxMb: 128, seedingEnabled: false }
  const idleResolver = createEmbeddedTorrentResolver({
    storage: dirIdle,
    getConfig: () => cfg
  })
  t.after(() => idleResolver.close())

  cfg = { enabled: true, cacheMaxMb: 256, seedingEnabled: true }
  await idleResolver.updateConfig(cfg, { privateRouting: true, cacheMaxGb: 0 })
  assert.equal(
    existsSync(join(dirIdle, 'torrent-cache')),
    false,
    'updateConfig must not spawn TorrentEngine eagerly'
  )
  const stIdle = idleResolver.status()
  assert.equal(stIdle.cacheMaxBytes, 256 * 1024 * 1024)
  assert.equal(stIdle.seedingEnabled, true)
  await idleResolver.close()
  assert.equal(
    existsSync(join(dirIdle, 'torrent-cache')),
    false,
    'close without resolveMagnet must not spawn TorrentEngine'
  )

  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  t.after(() => swarm.close())
  const mkv = buildSyntheticMkv(32768, 41)
  const fixture = swarm.addTorrentFixture({
    name: 'LazyConfig.2024.1080p',
    files: [{ path: 'LazyConfig.2024.1080p.mkv', data: mkv }]
  })

  const dirActive = mkdtempSync(join(tmpdir(), 'peartube-bt-lazy-act-'))
  t.after(() =>
    rmSync(dirActive, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  )
  let activeCfg = { enabled: true, cacheMaxMb: 96, seedingEnabled: false }
  const resolver = createEmbeddedTorrentResolver({
    storage: dirActive,
    getConfig: () => activeCfg
  })
  t.after(() => resolver.close())

  await resolver.updateConfig(
    { enabled: true, cacheMaxMb: 96, seedingEnabled: false },
    { privateRouting: false, cacheMaxGb: 0 }
  )
  activeCfg = { enabled: true, cacheMaxMb: 160, seedingEnabled: true }
  await resolver.updateConfig(activeCfg, { privateRouting: true, cacheMaxGb: 0 })
  assert.equal(existsSync(join(dirActive, 'torrent-cache')), false)

  const resolved = await resolver.resolveMagnet(fixture.magnet, { fileIdx: 0 })
  assert.equal(resolved.sizeBytes, mkv.length)
  assert.equal(existsSync(join(dirActive, 'torrent-cache')), true)
  const stActive = resolver.status()
  assert.equal(stActive.cacheMaxBytes, 160 * 1024 * 1024)
  assert.equal(stActive.seedingEnabled, true)
  await resolver.releaseSession(resolved.sessionId)
  await resolver.close()
})

test('strict fileIdx validation rejects non-integer values with 400 and normalizes 0 and "2"', async (t) => {
  const { createTorrentAdapter } = await import('../src/external/torrent.js')
  const { createEmbeddedTorrentResolver } = await import('../src/external/embedded-torrent.js')

  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  t.after(() => swarm.close())
  const f0 = buildSyntheticMkv(24_000, 11)
  const f1 = buildSyntheticMkv(24_000, 12)
  const f2 = buildSyntheticMkv(24_000, 13)
  const fixture = swarm.addTorrentFixture({
    name: 'StrictIdx.S01',
    files: [
      { path: 'StrictIdx.S01E01.mkv', data: f0 },
      { path: 'StrictIdx.S01E02.mkv', data: f1 },
      { path: 'StrictIdx.S01E03.mkv', data: f2 }
    ]
  })

  const dir = mkdtempSync(join(tmpdir(), 'peartube-bt-fileidx-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const nativeResolver = createEmbeddedTorrentResolver({
    storage: dir,
    getConfig: () => ({ enabled: true, dhtEnabled: false })
  })
  t.after(() => nativeResolver.close())

  const seenIdx = []
  const wrappedResolver = {
    status: () => nativeResolver.status(),
    httpPort: () => nativeResolver.httpPort(),
    resolveMagnet: async (magnet, opts) => {
      seenIdx.push(opts.fileIdx)
      return nativeResolver.resolveMagnet(magnet, opts)
    }
  }
  const adapter = createTorrentAdapter({
    getConfig: () => ({ enabled: true, dhtEnabled: false }),
    nativeResolver: wrappedResolver
  })

  for (const bad of ['', ' ', false, true, 1.5, -1, 4096]) {
    await assert.rejects(
      () => adapter.resolveMagnet({ infoHash: 'a'.repeat(40), fileIdx: bad }),
      (err) => err && err.status === 400,
      `Expected 400 for fileIdx=${JSON.stringify(bad)}`
    )
  }
  assert.equal(
    seenIdx.length,
    0,
    'Invalid fileIdx values must be rejected before calling nativeResolver'
  )

  const r0 = await adapter.resolveMagnet({
    magnet: fixture.magnet,
    infoHash: fixture.infoHash,
    fileIdx: 0
  })
  assert.equal(r0.filename, 'StrictIdx.S01E01.mkv')
  const r2 = await adapter.resolveMagnet({
    magnet: fixture.magnet,
    infoHash: fixture.infoHash,
    fileIdx: '2'
  })
  assert.equal(r2.filename, 'StrictIdx.S01E03.mkv')
  assert.deepEqual(seenIdx, [0, 2])
})
