// Unified /v1/external/* cascade & capabilities tests (JS relay + embedded BitTorrent + P2P magnet index).
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createNode } from '../src/index.js'
import { mergeCandidateSources } from '../src/external/unified.js'
import { openPeerApi } from '../src/peer-api.js'
import {
  buildSyntheticMkv,
  createLocalSwarm
} from './e2e_unified/lib/local-torrent-swarm.mjs'
import { startTestnet } from './e2e_unified/lib/relay-harness.mjs'

function listenHttp (handler) {
  return new Promise((resolve, reject) => {
    const srv = createHttpServer(handler)
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise(r => srv.close(() => r())) })
    })
  })
}

async function apiJson (baseUrl, path, { method = 'GET', body = null } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000)
  })
  const text = await res.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch (err) {
    void err
  }
  return { status: res.status, data, text }
}

async function waitFor (fn, { timeoutMs = 15_000, intervalMs = 80, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function createUnifiedMockServer (torrentFixture, mediaBytes) {
  let baseUrl = ''
  const counts = { indexer: 0, debridInfo: 0, debridAdd: 0 }
  const seenQueries = []
  let debridCached = false

  const srvPromise = listenHttp(async (req, res) => {
    const u = new URL(req.url, baseUrl)
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }

    if (u.pathname === '/stremio/manifest.json') {
      return sendJson(200, { id: 'mock.unified', name: 'MockUnified', version: '1.0.0' })
    }
    if (u.pathname.startsWith('/stremio/stream/')) {
      counts.indexer += 1
      seenQueries.push(u.pathname)
      return sendJson(200, {
        streams: [
          {
            name: 'MockUnified\n1080p',
            title: 'The.Matrix.1999.1080p.BluRay.x264',
            infoHash: torrentFixture.infoHash,
            fileIdx: 0,
            sources: [
              `tracker:${torrentFixture.trackerUrl}?passkey=secret123`,
              'tracker:udp://tracker.example.org:6969/announce?token=tok9'
            ],
            behaviorHints: {
              filename: torrentFixture.filename,
              videoSize: mediaBytes.length
            }
          },
          {
            name: 'MockUnified\nDirect',
            title: 'The.Matrix.1999.Direct.1080p.mkv',
            url: `${baseUrl}/media/matrix.mkv`,
            behaviorHints: {
              filename: 'The.Matrix.1999.Direct.1080p.mkv',
              videoSize: mediaBytes.length
            }
          }
        ]
      })
    }
    if (u.pathname === '/rd/torrents/instantAvailability/' || u.pathname.startsWith('/rd/torrents/instantAvailability/')) {
      counts.debridInfo += 1
      const hash = torrentFixture.infoHash.toLowerCase()
      return sendJson(200, debridCached ? { [hash]: { rd: [{ 1: { filename: torrentFixture.filename, filesize: mediaBytes.length } }] } } : {})
    }
    if (u.pathname === '/rd/torrents/addMagnet' && req.method === 'POST') {
      counts.debridAdd += 1
      return sendJson(debridCached ? 201 : 404, debridCached ? { id: 'rd-1' } : { error: 'not cached' })
    }
    if (u.pathname === '/media/matrix.mkv') {
      res.writeHead(200, {
        'content-type': 'video/x-matroska',
        'content-length': String(mediaBytes.length),
        'accept-ranges': 'bytes'
      })
      res.end(mediaBytes)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  return srvPromise.then(srv => {
    baseUrl = srv.url
    return {
      url: srv.url,
      counts,
      seenQueries,
      setDebridCached: val => { debridCached = Boolean(val) },
      close: srv.close
    }
  })
}

test('JS unified /v1/external cascade, capabilities, dedup, auto-publish, privateRouting, and save', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-unified-'))
  const mediaBytes = buildSyntheticMkv(128 * 1024)
  let swarm = null
  let mock = null
  let testnet = null
  let nodeA = null
  let nodeB = null
  let apiA = null
  let apiB = null
  let privateNode = null
  let privateApi = null

  t.after(async () => {
    await Promise.allSettled([
      apiA?.close(),
      apiB?.close(),
      privateApi?.close(),
      nodeA?.close(),
      nodeB?.close(),
      privateNode?.close(),
      testnet?.close(),
      mock?.close(),
      swarm?.close()
    ])
    rmSync(dir, { recursive: true, force: true })
  })

  swarm = await createLocalSwarm()
  const fixture = swarm.addTorrentFixture({
    files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mediaBytes }]
  })
  mock = await createUnifiedMockServer({
    infoHash: fixture.infoHash,
    filename: 'The.Matrix.1999.1080p.mkv',
    trackerUrl: swarm.trackerUrl
  }, mediaBytes)
  testnet = await startTestnet(2)

  nodeA = await createNode({ storage: join(dir, 'node-a'), keyPair: null, bootstrap: testnet.bootstrapList })
  nodeB = await createNode({ storage: join(dir, 'node-b'), keyPair: null, bootstrap: testnet.bootstrapList })
  nodeB.setTrustedTrackers?.([nodeA.trackerKey])
  nodeA.serveMagnetIndex(true)
  nodeB.serveMagnetIndex(true)

  apiA = await openPeerApi({ node: nodeA, storage: join(dir, 'api-a'), preferredPort: 0, allowPrivateUrls: true })
  apiB = await openPeerApi({ node: nodeB, storage: join(dir, 'api-b'), preferredPort: 0, allowPrivateUrls: true })

  // Capabilities report embedded BitTorrent + P2P magnet index accurately even with 0 indexers
  const capInit = await apiJson(apiA.url, '/v1/external/config')
  assert.equal(capInit.status, 200)
  assert.equal(capInit.data.capabilities.torrentAvailable, true)
  assert.equal(capInit.data.capabilities.p2pMagnetIndex, true)
  assert.equal(capInit.data.capabilities.ready, true)

  // With shareMagnetIndex: false, p2pMagnetIndex flips false while embedded torrent keeps ready true;
  // disabling torrent as well makes ready false when 0 indexers/debrid/usenet are configured
  const capOff = await apiJson(apiA.url, '/v1/external/config', {
    method: 'PUT',
    body: { shareMagnetIndex: false }
  })
  assert.equal(capOff.status, 200)
  assert.equal(capOff.data.shareMagnetIndex, false)
  assert.equal(capOff.data.capabilities.p2pMagnetIndex, false)
  assert.equal(capOff.data.capabilities.torrentAvailable, true)
  assert.equal(capOff.data.capabilities.ready, true)

  const capAllOff = await apiJson(apiA.url, '/v1/external/config', {
    method: 'PUT',
    body: { shareMagnetIndex: false, torrent: { enabled: false } }
  })
  assert.equal(capAllOff.status, 200)
  assert.equal(capAllOff.data.capabilities.torrentAvailable, false)
  assert.equal(capAllOff.data.capabilities.ready, false)

  await apiJson(apiA.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: true,
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [{ type: 'stremio', url: `${mock.url}/stremio`, enabled: true }]
    }
  })

  // Short (< 2 char) and empty queries do not 500
  const shortSearch = await apiJson(apiA.url, '/v1/external/search', {
    method: 'POST',
    body: { q: 'a' }
  })
  assert.equal(shortSearch.status, 200)
  assert.equal(Array.isArray(shortSearch.data.candidates), true)

  // Connect nodeB to nodeA so P2P magnet index replicates
  nodeA.swarm.joinPeer(nodeB.swarm.keyPair.publicKey)
  nodeB.swarm.joinPeer(nodeA.swarm.keyPair.publicKey)

  // Search on nodeA triggers indexer, auto-publishes sanitized magnet, strips secret fields from public output
  const sA = await apiJson(apiA.url, '/v1/external/search', {
    method: 'POST',
    body: { q: 'imdb:tt0133093', title: 'The Matrix', year: 1999 }
  })
  assert.equal(sA.status, 200)
  assert.equal(sA.data.imdbId, 'tt0133093')
  assert.ok(sA.data.counts.externalIndexers >= 2)
  assert.ok(Array.isArray(sA.data.warnings))
  assert.ok(Array.isArray(sA.data.peartubeHits))

  const torCand = sA.data.candidates.find(c => c.infoHash === fixture.infoHash)
  assert.ok(torCand, 'external torrent candidate returned')
  for (const secretKey of ['magnet', 'magnetUrl', 'directUrl', 'torrentUrl', 'nzbUrl', 'headers']) {
    assert.equal(Object.hasOwn(torCand, secretKey), false, `candidate must strip ${secretKey}`)
  }
  assert.ok(
    torCand.trackers.every(tr => !tr.includes('passkey=') && !tr.includes('token=')),
    'secret query params stripped from returned candidate trackers'
  )

  // Poll nodeB's P2P magnet index until auto-published record replicates, then verify cross-source dedup
  await waitFor(async () => {
    const hits = await nodeB.searchMagnets({ imdbId: 'tt0133093', query: 'The Matrix' })
    return hits.some(h => h.infoHash === fixture.infoHash)
  }, { label: 'nodeB magnet index replication' })

  await apiJson(apiB.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: true,
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [{ type: 'stremio', url: `${mock.url}/stremio`, enabled: true }]
    }
  })
  const sB = await apiJson(apiB.url, '/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', title: 'The Matrix' }
  })
  assert.equal(sB.status, 200)
  assert.ok(sB.data.counts.p2pMagnets >= 1)
  const deduped = sB.data.candidates.filter(c => c.infoHash === fixture.infoHash)
  assert.equal(deduped.length, 1, 'P2P magnet + external indexer candidates deduplicated by infoHash:fileIdx')

  // Debrid miss falls back to embedded BitTorrent & emits unified play fields; save works for both HTTP & torrent
  await apiJson(apiA.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      debrid: [{ type: 'realdebrid', apiKey: 'rd-test', apiBase: `${mock.url}/rd`, enabled: true }]
    }
  })
  const playRes = await apiJson(apiA.url, '/v1/external/play', {
    method: 'POST',
    body: { candidateId: torCand.id }
  })
  assert.equal(playRes.status, 200)
  assert.equal(playRes.data.kind, 'stream')
  assert.equal(playRes.data.mode, 'external')
  assert.equal(playRes.data.streamToken, playRes.data.token)
  assert.equal(playRes.data.canSave, true)
  assert.equal(playRes.data.canSaveToPearTube, true)

  const saveTor = await apiJson(apiA.url, '/v1/external/save', {
    method: 'POST',
    body: { streamToken: playRes.data.streamToken, id: 'imdb:tt0133093', title: 'The Matrix' }
  })
  assert.equal(saveTor.status, 200)
  assert.equal(saveTor.data.target, 'local')

  const directCand = sA.data.candidates.find(c => c.kind === 'direct')
  assert.ok(directCand)
  const resDirect = await apiJson(apiA.url, '/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: directCand.id }
  })
  assert.equal(resDirect.status, 200)
  assert.equal(resDirect.data.kind, 'stream')
  assert.equal(resDirect.data.canSave, true)

  const saveHttp = await apiJson(apiA.url, '/v1/external/save', {
    method: 'POST',
    body: { token: resDirect.data.token, id: 'clip:direct-1', title: 'Matrix Direct' }
  })
  assert.equal(saveHttp.status, 200)

  const badSave = await apiJson(apiA.url, '/v1/external/save', { method: 'POST', body: {} })
  assert.equal(badSave.status, 400)

  // privateRouting gating: fail-closed -> override allows external indexers while skipping P2P magnet index
  privateNode = await createNode({
    storage: join(dir, 'node-priv'),
    keyPair: null,
    bootstrap: [],
    privateRouting: true
  })
  privateApi = await openPeerApi({ node: privateNode, storage: join(dir, 'api-priv'), preferredPort: 0, allowPrivateUrls: true })
  await apiJson(privateApi.url, '/v1/external/config', {
    method: 'PUT',
    body: { indexers: [{ type: 'stremio', url: `${mock.url}/stremio`, enabled: true }] }
  })
  const ixBefore = mock.counts.indexer
  const privClosed = await apiJson(privateApi.url, '/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', title: 'The Matrix' }
  })
  assert.equal(privClosed.status, 200)
  assert.equal(privClosed.data.candidates.length, 0)
  assert.equal(mock.counts.indexer, ixBefore)

  await apiJson(privateApi.url, '/v1/external/config', {
    method: 'PUT',
    body: { allowExternalOverClearnet: true }
  })
  const privOpen = await apiJson(privateApi.url, '/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', title: 'The Matrix' }
  })
  assert.equal(privOpen.status, 200)
  assert.ok(privOpen.data.counts.externalIndexers >= 1)
  assert.equal(privOpen.data.counts.p2pMagnets, 0)
})

test('JS unified multi-file Stremio + Torznab same-infoHash candidates yield distinct IDs and stream matching fileIdx', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-multifile-'))
  const ep1Bytes = buildSyntheticMkv(65_536, 11)
  const ep2Bytes = buildSyntheticMkv(73_728, 22)
  let swarm = null
  let mock = null
  let node = null
  let api = null

  t.after(async () => {
    await Promise.allSettled([
      api?.close(),
      node?.close(),
      mock?.close(),
      swarm?.close()
    ])
    rmSync(dir, { recursive: true, force: true })
  })

  swarm = await createLocalSwarm()
  const fixture = swarm.addTorrentFixture({
    name: 'MultiFile',
    files: [
      { path: 'MultiFile.S01E01.mkv', data: ep1Bytes },
      { path: 'MultiFile.S01E02.mkv', data: ep2Bytes }
    ]
  })

  let baseUrl = ''
  mock = await listenHttp((req, res) => {
    const u = new URL(req.url, baseUrl)
    if (u.pathname.startsWith('/stremio/stream/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        streams: [
          {
            name: 'MultiStremio\n1080p',
            title: 'MultiFile.S01E01.mkv',
            infoHash: fixture.infoHash,
            fileIdx: 0,
            sources: [`tracker:${swarm.trackerUrl}`],
            behaviorHints: { filename: 'MultiFile.S01E01.mkv', videoSize: ep1Bytes.length }
          },
          {
            name: 'MultiStremio\n1080p',
            title: 'MultiFile.S01E02.mkv',
            infoHash: fixture.infoHash,
            fileIdx: 1,
            sources: [`tracker:${swarm.trackerUrl}`],
            behaviorHints: { filename: 'MultiFile.S01E02.mkv', videoSize: ep2Bytes.length }
          }
        ]
      }))
      return
    }
    if (u.pathname === '/torznab') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <item>
      <title>MultiFile.Complete.Season.01.1080p</title>
      <link>magnet:?xt=urn:btih:${fixture.infoHash}&amp;tr=${encodeURIComponent(swarm.trackerUrl)}</link>
      <torznab:attr name="infohash" value="${fixture.infoHash}" />
      <torznab:attr name="size" value="${ep1Bytes.length + ep2Bytes.length}" />
      <torznab:attr name="seeders" value="10" />
    </item>
  </channel>
</rss>`)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  baseUrl = mock.url

  node = await createNode({ storage: join(dir, 'node'), keyPair: null, bootstrap: [] })
  api = await openPeerApi({ node, storage: join(dir, 'api'), preferredPort: 0, allowPrivateUrls: true })

  await apiJson(api.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: false,
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { type: 'stremio', url: `${mock.url}/stremio`, enabled: true },
        { type: 'torznab', url: `${mock.url}/torznab`, enabled: true }
      ]
    }
  })

  const searchRes = await apiJson(api.url, '/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt1234567:s01e01', title: 'MultiFile' }
  })
  assert.equal(searchRes.status, 200)

  const sameHash = searchRes.data.candidates.filter(c => c.infoHash === fixture.infoHash)
  assert.equal(sameHash.length, 3, 'fileIdx 0, 1, and null must all remain separate candidates')
  const c0 = sameHash.find(c => c.fileIdx === 0)
  const c1 = sameHash.find(c => c.fileIdx === 1)
  const cNull = sameHash.find(c => c.fileIdx === null)
  assert.ok(c0 && c1 && cNull, 'must return candidates for fileIdx 0, 1, and null')
  assert.notEqual(c0.id, c1.id, 'fileIdx 0 and fileIdx 1 must have distinct ids')
  assert.notEqual(c0.id, cNull.id, 'fileIdx 0 and fileIdx null must have distinct ids')
  assert.notEqual(c1.id, cNull.id, 'fileIdx 1 and fileIdx null must have distinct ids')

  const res0 = await apiJson(api.url, '/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: c0.id }
  })
  assert.equal(res0.status, 200)
  assert.equal(res0.data.filename, 'MultiFile.S01E01.mkv')
  assert.equal(res0.data.sizeBytes, ep1Bytes.length)
  const stream0 = await fetch(`${api.url}${res0.data.streamUrl}`, { signal: AbortSignal.timeout(20_000) })
  assert.equal(stream0.status, 200)
  assert.deepEqual(Buffer.from(await stream0.arrayBuffer()), ep1Bytes, 'c0 must stream fileIdx 0 bytes')

  const res1 = await apiJson(api.url, '/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: c1.id }
  })
  assert.equal(res1.status, 200)
  assert.equal(res1.data.filename, 'MultiFile.S01E02.mkv')
  assert.equal(res1.data.sizeBytes, ep2Bytes.length)
  const stream1 = await fetch(`${api.url}${res1.data.streamUrl}`, { signal: AbortSignal.timeout(20_000) })
  assert.equal(stream1.status, 200)
  assert.deepEqual(Buffer.from(await stream1.arrayBuffer()), ep2Bytes, 'c1 must stream fileIdx 1 bytes')

  // mergeCandidateSources copies missing imdbId and mediaType from P2P hits onto merged external hits
  const merged = mergeCandidateSources(
    [{
      id: 'p2p-hit-1',
      kind: 'magnet',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      imdbId: 'tt1234567',
      mediaType: 'series',
      title: 'MultiFile.S01E01.mkv',
      indexers: ['PearTube P2P']
    }],
    [{
      id: c0.id,
      kind: 'magnet',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      title: 'MultiFile.S01E01.mkv',
      indexers: ['MockStremio']
    }]
  )
  assert.equal(merged.length, 1)
  assert.equal(merged[0].imdbId, 'tt1234567')
  assert.equal(merged[0].mediaType, 'series')
})

test('JS unified Stremio fileIdx -1 normalizes to null (standalone and merged with Torznab) and streams via embedded BitTorrent', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-negidx-'))
  const standaloneBytes = buildSyntheticMkv(65_536, 33)
  const mergedBytes = buildSyntheticMkv(73_728, 44)
  let swarm = null
  let mock = null
  let node = null
  let api = null

  t.after(async () => {
    await Promise.allSettled([
      api?.close(),
      node?.close(),
      mock?.close(),
      swarm?.close()
    ])
    rmSync(dir, { recursive: true, force: true })
  })

  swarm = await createLocalSwarm()
  const fixStandalone = swarm.addTorrentFixture({
    files: [{ path: 'NegIdx.Standalone.1080p.mkv', data: standaloneBytes }]
  })
  const fixMerged = swarm.addTorrentFixture({
    files: [{ path: 'NegIdx.Merged.1080p.mkv', data: mergedBytes }]
  })

  let baseUrl = ''
  mock = await listenHttp((req, res) => {
    const u = new URL(req.url, baseUrl)
    if (u.pathname.startsWith('/stremio/stream/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        streams: [
          {
            name: 'NegStremio\n1080p',
            title: 'NegIdx.Standalone.1080p.mkv',
            infoHash: fixStandalone.infoHash.toUpperCase(),
            fileIdx: -1,
            sources: [`tracker:${swarm.trackerUrl}`],
            behaviorHints: { filename: 'NegIdx.Standalone.1080p.mkv', videoSize: standaloneBytes.length }
          },
          {
            name: 'NegStremio\n1080p',
            title: 'NegIdx.Merged.1080p.mkv',
            infoHash: fixMerged.infoHash.toUpperCase(),
            fileIdx: -1,
            sources: [`tracker:${swarm.trackerUrl}`],
            behaviorHints: { filename: 'NegIdx.Merged.1080p.mkv', videoSize: mergedBytes.length }
          }
        ]
      }))
      return
    }
    if (u.pathname === '/torznab') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <item>
      <title>NegIdx.Merged.1080p.mkv</title>
      <link>magnet:?xt=urn:btih:${fixMerged.infoHash.toUpperCase()}&amp;tr=${encodeURIComponent(swarm.trackerUrl)}</link>
      <torznab:attr name="infohash" value="${fixMerged.infoHash.toUpperCase()}" />
      <torznab:attr name="size" value="${mergedBytes.length}" />
      <torznab:attr name="seeders" value="12" />
    </item>
  </channel>
</rss>`)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  baseUrl = mock.url

  node = await createNode({ storage: join(dir, 'node'), keyPair: null, bootstrap: [] })
  api = await openPeerApi({ node, storage: join(dir, 'api'), preferredPort: 0, allowPrivateUrls: true })

  await apiJson(api.url, '/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: false,
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { type: 'stremio', url: `${mock.url}/stremio`, enabled: true },
        { type: 'torznab', url: `${mock.url}/torznab`, enabled: true }
      ]
    }
  })

  const searchRes = await apiJson(api.url, '/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt2345678', title: 'NegIdx' }
  })
  assert.equal(searchRes.status, 200)

  const standaloneMatches = searchRes.data.candidates.filter(c => c.infoHash === fixStandalone.infoHash)
  assert.equal(standaloneMatches.length, 1)
  const candStandalone = standaloneMatches[0]
  assert.equal(candStandalone.fileIdx, null, 'standalone Stremio fileIdx -1 must normalize to null')

  const mergedMatches = searchRes.data.candidates.filter(c => c.infoHash === fixMerged.infoHash)
  assert.equal(mergedMatches.length, 1, 'Stremio fileIdx -1 and Torznab fileIdx null must merge')
  const candMerged = mergedMatches[0]
  assert.equal(candMerged.fileIdx, null, 'merged Stremio fileIdx -1 + Torznab fileIdx null must normalize to null')

  for (const [cand, expectedBytes, label] of [
    [candStandalone, standaloneBytes, 'standalone'],
    [candMerged, mergedBytes, 'merged']
  ]) {
    const resolved = await apiJson(api.url, '/v1/external/resolve', {
      method: 'POST',
      body: { candidateId: cand.id }
    })
    assert.equal(resolved.status, 200, `${label} resolve must return 200`)
    assert.equal(resolved.data.kind, 'stream')
    assert.equal(resolved.data.sizeBytes, expectedBytes.length)
    const streamRes = await fetch(`${api.url}${resolved.data.streamUrl}`, { signal: AbortSignal.timeout(20_000) })
    assert.equal(streamRes.status, 200)
    assert.deepEqual(Buffer.from(await streamRes.arrayBuffer()), expectedBytes, `${label} must stream exact bytes`)
  }

  const negMerged = mergeCandidateSources(
    [{
      id: 'p2p-neg',
      kind: 'magnet',
      infoHash: fixStandalone.infoHash,
      fileIdx: -1,
      title: 'NegIdx.Standalone.1080p.mkv',
      indexers: ['PearTube P2P']
    }],
    [{
      id: candStandalone.id,
      kind: 'magnet',
      infoHash: fixStandalone.infoHash,
      fileIdx: -1,
      title: 'NegIdx.Standalone.1080p.mkv',
      indexers: ['MockStremio']
    }]
  )
  assert.equal(negMerged.length, 1)
  assert.equal(negMerged[0].fileIdx, null)
})
