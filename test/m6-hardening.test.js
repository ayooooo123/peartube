import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { base32ToHex, extractInfoHash } from '../src/external/release-parser.js'
import { searchIndexers } from '../src/external/indexers.js'
import { buildPublishRecords } from '../src/external/unified.js'
import { createExternalStore } from '../src/external/store.js'
import { createExternalStreaming } from '../src/external/manager.js'
import { serveProxiedStream } from '../src/external/proxy.js'
import { createApi } from '../src/http.js'
import { normalizeMagnetRecord } from '../src/magnet-record.js'

const HEX40 = '0123456789abcdef0123456789abcdef01234567'
const ZERO40 = '0'.repeat(40)
const B32_32 = 'AAQEAYEAUDAOCAJBIFQYDIOBENVGM33O'

function mockRes() {
  return {
    status: 0,
    headers: {},
    body: Buffer.alloc(0),
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    once() {},
    removeListener() {},
    writeHead(status, headers) {
      this.status = status
      this.headers = Object.fromEntries(
        Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v])
      )
      this.headersSent = true
    },
    write(chunk) {
      this.body = Buffer.concat([this.body, Buffer.from(chunk)])
      return true
    },
    end(chunk) {
      if (chunk) this.body = Buffer.concat([this.body, Buffer.from(chunk)])
      this.writableEnded = true
    },
    destroy() {
      this.destroyed = true
    }
  }
}

test('extractInfoHash anchors btih boundaries and indexers/unified filter ZERO_HASH', async (t) => {
  assert.equal(extractInfoHash(`magnet:?xt=urn:btih:${'z'.repeat(40)}&dn=Bad`), '')
  assert.equal(extractInfoHash(`magnet:?xt=urn:btih:${B32_32}123&dn=TooLongB32`), '')
  assert.equal(extractInfoHash(`magnet:?xt=urn:btih:${B32_32}extra&dn=Unanchored`), '')
  assert.equal(extractInfoHash(`magnet:?xt=urn:btih:${HEX40}a&dn=TooLongHex`), '')
  assert.equal(extractInfoHash(`notbtih:${HEX40}`), '')

  const b32Hex = base32ToHex(B32_32)
  assert.equal(extractInfoHash(`magnet:?xt=urn:btih:${HEX40.toUpperCase()}&dn=Good`), HEX40)
  assert.equal(extractInfoHash(`magnet:?xt=urn:btih:${HEX40}#frag`), HEX40)
  assert.equal(extractInfoHash(`btih:${HEX40}`), HEX40)
  assert.equal(extractInfoHash(`magnet:?xt=urn:btih:${B32_32}&dn=GoodB32`), b32Hex)
  assert.equal(extractInfoHash(`magnet:?xt=urn:btih:${B32_32}`), b32Hex)
  assert.equal(extractInfoHash(`magnet:?xt=urn:btih:invalid&xt=urn:btih:${HEX40}`), HEX40)

  assert.ok(
    normalizeMagnetRecord({
      magnet: `magnet:?xt=urn:btih:${B32_32}&dn=GoodB32`,
      title: 'Good Movie'
    })
  )
  assert.equal(
    normalizeMagnetRecord({
      magnet: `magnet:?xt=urn:btih:${'z'.repeat(40)}&dn=Bad`,
      title: 'Bad Movie'
    }),
    null
  )
  const fallbackRec = normalizeMagnetRecord({
    infoHash: 'not-a-hash',
    magnet: `magnet:?xt=urn:btih:${HEX40}&dn=Fallback`,
    title: 'Fallback Movie'
  })
  assert.equal(fallbackRec?.infoHash, HEX40)

  const published = buildPublishRecords(
    [
      { kind: 'magnet', title: 'Zero', infoHash: ZERO40, magnet: `magnet:?xt=urn:btih:${ZERO40}` },
      {
        kind: 'magnet',
        title: 'BadZ',
        infoHash: '',
        magnet: `magnet:?xt=urn:btih:${'z'.repeat(40)}`
      },
      {
        kind: 'magnet',
        title: 'Good',
        infoHash: 'bad',
        magnet: `magnet:?xt=urn:btih:${HEX40}&dn=Good`
      }
    ],
    { imdbId: 'tt0133093', type: 'movie', season: 0, episode: 0 }
  )
  assert.deepEqual(
    published.map((r) => r.infoHash),
    [HEX40]
  )

  const srv = createServer((req, res) => {
    if (req.url.startsWith('/torznab')) {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(`<?xml version="1.0"?><rss><channel>
        <item><title>BadZ</title><torznab:attr name="magneturl" value="magnet:?xt=urn:btih:${'z'.repeat(40)}&amp;dn=BadZ"/></item>
        <item><title>Zero</title><torznab:attr name="infohash" value="${ZERO40}"/></item>
        <item><title>Valid</title><torznab:attr name="magneturl" value="magnet:?xt=urn:btih:${HEX40}&amp;dn=Valid"/></item>
      </channel></rss>`)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        streams: [
          { title: 'Zero', infoHash: ZERO40 },
          { title: 'BadZ', url: `magnet:?xt=urn:btih:${'z'.repeat(40)}` },
          { title: 'Valid', infoHash: HEX40 }
        ]
      })
    )
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => srv.close())
  const port = srv.address().port

  const ixRes = await searchIndexers(
    [
      { name: 'Tz', type: 'torznab', enabled: true, url: `http://127.0.0.1:${port}/torznab` },
      { name: 'St', type: 'stremio', enabled: true, url: `http://127.0.0.1:${port}/stremio` }
    ],
    { imdbId: 'tt0133093', type: 'movie', query: 'Valid' },
    { allowPrivate: true, allowSend: () => true }
  )
  assert.equal(ixRes.errors.length, 0)
  assert.deepEqual(
    ixRes.candidates.map((c) => c.infoHash),
    [HEX40]
  )
})

test('createExternalStore rejects arrays and invalid torrent numeric coercions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-m6-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = createExternalStore(dir)

  assert.throws(
    () => store.update([]),
    (err) => err.status === 400
  )
  assert.throws(
    () => store.update({ torrent: [] }),
    (err) => err.status === 400
  )
  assert.throws(
    () => store.update({ torrent: null }),
    (err) => err.status === 400
  )
  assert.throws(
    () => store.update({ torrent: 'bad' }),
    (err) => err.status === 400
  )
  assert.equal(store.importFromSync([]), false)

  const invalidNumbers = [
    null,
    undefined,
    true,
    false,
    '',
    '   ',
    [],
    [100],
    {},
    'Infinity',
    -1,
    -0.01
  ]
  for (const val of invalidNumbers) {
    assert.throws(
      () => store.update({ torrent: { cacheMaxMb: val } }),
      (err) => err.status === 400,
      `expected 400 for cacheMaxMb=${JSON.stringify(val)}`
    )
  }

  const updated = store.update({
    torrent: {
      cacheMaxMb: '128',
      maxConnections: 64,
      maxUploadKbps: -0,
      seedRatioLimit: ' 1.5 '
    }
  })
  assert.equal(updated.torrent.cacheMaxMb, 128)
  assert.equal(updated.torrent.maxConnections, 64)
  assert.equal(Object.is(updated.torrent.maxUploadKbps, 0), true)
  assert.equal(updated.torrent.seedRatioLimit, 1.5)
})

test('serveProxiedStream handles 0-byte torrent GET (416) vs HEAD (200)', async () => {
  for (const httpPort of [0, 12345]) {
    const resolved = {
      kind: 'torrent',
      sessionId: 's0',
      filename: 'empty.mp4',
      sizeBytes: 0,
      httpPort
    }

    const getRes = mockRes()
    await serveProxiedStream({
      resolved,
      torrent: { httpPort: () => httpPort },
      req: { method: 'GET', headers: {} },
      res: getRes
    })
    assert.equal(getRes.status, 416)
    assert.equal(getRes.headers['content-range'], 'bytes */0')

    const headRes = mockRes()
    await serveProxiedStream({
      resolved,
      torrent: { httpPort: () => httpPort },
      req: { method: 'HEAD', headers: {} },
      res: headRes
    })
    assert.equal(headRes.status, 200)
    assert.equal(headRes.headers['content-length'], '0')

    const rangeHeadRes = mockRes()
    await serveProxiedStream({
      resolved,
      torrent: { httpPort: () => httpPort },
      req: { method: 'HEAD', headers: { range: 'bytes=0-0' } },
      res: rangeHeadRes
    })
    assert.equal(rangeHeadRes.status, 416)
    assert.equal(rangeHeadRes.headers['content-range'], 'bytes */0')
  }
})

test('C11 regression: POST /v1/external/search preserves sourceKind peartube-library', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-m6-c11-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const mockNode = {
    blobServer: { host: '127.0.0.1', port: 9999 },
    privateRouting: false,
    async search() {
      return [
        {
          key: 'entry-1',
          id: 'imdb:tt0903747:s01e01',
          title: 'Breaking Bad S01E01',
          streamUrl: 'http://127.0.0.1:9999/?key=entry-1',
          sourceKind: 'channel'
        }
      ]
    },
    async searchGlobal() {
      return { hits: [] }
    },
    async searchMagnets() {
      return []
    }
  }
  const external = createExternalStreaming({
    storage: dir,
    getNode: () => mockNode,
    getAcquirer: () => null,
    allowPrivateUrls: true
  })
  t.after(() => external.close())

  const api = createApi({ node: mockNode, external })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const port = api.address().port

  const res = await fetch(`http://127.0.0.1:${port}/v1/external/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'imdb:tt0903747:s01e01',
      title: 'Breaking Bad',
      season: 1,
      episode: 1
    })
  })
  assert.equal(res.status, 200)
  const data = await res.json()
  assert.equal(data.peartube.library[0].sourceKind, 'channel')
  assert.equal(data.peartubeHits[0].sourceKind, 'peartube-library')
  assert.match(data.peartubeHits[0].streamUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1\/blob\?/)
})

test('C09 regression: debrid miss BT fallback does not poison prewarmCache', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-m6-c09-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let rdCached = false
  const srv = createServer((req, res) => {
    if (req.url.startsWith('/stremio/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          streams: [{ infoHash: HEX40, title: 'The.Matrix.1999.1080p', fileIdx: 0 }]
        })
      )
      return
    }
    if (req.url.startsWith('/rd/torrents/instantAvailability/')) {
      if (!rdCached) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({ [HEX40]: { rd: [{ 1: { filename: 'matrix.mkv', filesize: 1024 } }] } })
      )
      return
    }
    if (req.url === '/rd/torrents/addMagnet') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'rd1' }))
      return
    }
    if (req.url === '/rd/torrents/selectFiles/rd1') {
      res.writeHead(204)
      res.end()
      return
    }
    if (req.url === '/rd/torrents/info/rd1') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify(
          rdCached
            ? {
                status: 'downloaded',
                links: ['https://rd.example/1'],
                files: [{ id: 1, path: '/matrix.mkv', bytes: 1024, selected: 1 }]
              }
            : {
                status: 'queued',
                links: [],
                files: [{ id: 1, path: '/matrix.mkv', bytes: 1024, selected: 1 }]
              }
        )
      )
      return
    }
    if (req.url === '/rd/unrestrict/link') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          download: 'http://cdn.test/matrix.mkv',
          filename: 'matrix.mkv',
          filesize: 1024
        })
      )
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => srv.close())
  const mockPort = srv.address().port

  const external = createExternalStreaming({
    storage: dir,
    getNode: () => null,
    getAcquirer: () => null,
    allowPrivateUrls: true,
    nativeTorrentResolver: {
      status: () => ({
        available: true,
        enabled: true,
        mode: 'embedded',
        activeTorrents: 0,
        cacheBytes: 0,
        cacheMaxBytes: 64 * 1024 * 1024,
        seedingEnabled: false
      }),
      resolveMagnet: async () => ({
        kind: 'torrent',
        sessionId: 'sess-bt-1',
        filename: 'matrix.mkv',
        sizeBytes: 1024,
        provider: 'bittorrent'
      })
    }
  })
  t.after(() => external.close())

  await external.updateConfig({
    torrent: { enabled: true },
    debrid: [
      {
        type: 'realdebrid',
        name: 'MockRD',
        apiKey: 'rd-tok',
        baseUrl: `http://127.0.0.1:${mockPort}/rd`,
        enabled: true
      }
    ],
    indexers: [
      {
        type: 'stremio',
        name: 'MockStremio',
        url: `http://127.0.0.1:${mockPort}/stremio`,
        enabled: true
      }
    ]
  })

  const first = await external.resolvePlay({
    id: 'imdb:tt0133093',
    title: 'The Matrix',
    year: 1999
  })
  assert.equal(first.provider, 'bittorrent')

  rdCached = true
  const second = await external.resolvePlay({
    id: 'imdb:tt0133093',
    title: 'The Matrix',
    year: 1999
  })
  assert.equal(second.provider, 'realdebrid')
})

test('C14 regression: save target relay enforces enabled flag and forwards stream URL when enabled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-m6-c14-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const acquiredCalls = []
  const homeSrv = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    acquiredCalls.push({ auth: req.headers.authorization || '', body })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jobId: 'relay-job-c14', status: 'queued' }))
  })
  await new Promise((resolve) => homeSrv.listen(0, '127.0.0.1', resolve))
  t.after(() => homeSrv.close())
  const homePort = homeSrv.address().port

  const ixSrv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({ streams: [{ infoHash: HEX40, title: 'The.Matrix.1999.1080p', fileIdx: 0 }] })
    )
  })
  await new Promise((resolve) => ixSrv.listen(0, '127.0.0.1', resolve))
  t.after(() => ixSrv.close())
  const ixPort = ixSrv.address().port

  const external = createExternalStreaming({
    storage: dir,
    getNode: () => null,
    getAcquirer: () => null,
    allowPrivateUrls: true,
    nativeTorrentResolver: {
      status: () => ({
        available: true,
        enabled: true,
        mode: 'embedded',
        activeTorrents: 0,
        cacheBytes: 0,
        cacheMaxBytes: 64 * 1024 * 1024,
        seedingEnabled: false
      }),
      resolveMagnet: async () => ({
        kind: 'torrent',
        sessionId: 'sess-bt-c14',
        filename: 'matrix.mkv',
        sizeBytes: 1024,
        provider: 'bittorrent'
      })
    }
  })
  t.after(() => external.close())

  const api = createApi({ node: null, external })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const apiBase = `http://127.0.0.1:${api.address().port}`

  await external.updateConfig({
    torrent: { enabled: true },
    homeRelay: { enabled: false, url: `http://127.0.0.1:${homePort}`, apiToken: 'home-tok' },
    indexers: [
      {
        type: 'stremio',
        name: 'MockStremio',
        url: `http://127.0.0.1:${ixPort}/stremio`,
        enabled: true
      }
    ]
  })

  const playRes = await fetch(`${apiBase}/v1/external/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'imdb:tt0133093', title: 'The Matrix', year: 1999 })
  }).then((r) => r.json())

  const disabledSave = await fetch(`${apiBase}/v1/external/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: playRes.token,
      target: 'relay',
      id: 'imdb:tt0133093',
      title: 'The Matrix'
    })
  })
  assert.equal(disabledSave.status, 400)
  assert.equal(acquiredCalls.length, 0)

  await external.updateConfig({
    homeRelay: { enabled: true, url: `http://127.0.0.1:${homePort}`, apiToken: 'home-tok' }
  })

  const okSave = await fetch(`${apiBase}/v1/external/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: playRes.token,
      target: 'relay',
      id: 'imdb:tt0133093',
      title: 'The Matrix',
      year: 1999
    })
  })
  assert.equal(okSave.status, 200)
  const okBody = await okSave.json()
  assert.equal(okBody.target, 'relay')
  assert.equal(okBody.job.jobId, 'relay-job-c14')
  assert.equal(acquiredCalls.length, 1)
  assert.equal(acquiredCalls[0].auth, 'Bearer home-tok')
  assert.equal(acquiredCalls[0].body.source.url, `${apiBase}/v1/external/stream/${playRes.token}`)
})
