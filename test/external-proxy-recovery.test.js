import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import b4a from 'b4a'
import { createExternalStreaming } from '../src/external/manager.js'
import { createApi } from '../src/http.js'

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      const { port } = server.address()
      resolve(`http://127.0.0.1:${port}`)
    })
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

function makePayload(len) {
  const buf = b4a.alloc(len)
  for (let i = 0; i < len; i++) buf[i] = (i * 31 + 17) & 0xff
  return buf
}

function parseRange(raw, total) {
  const m = /^bytes=(\d+)-(\d*)$/i.exec(String(raw || ''))
  if (!m) return null
  const start = Number(m[1])
  const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1
  if (start >= total || end < start) return null
  return { start, end }
}

test('external play returns directUrl for native HTTPS playback and /v1/external/refresh rotates it', async (t) => {
  const payload = makePayload(24 * 1024)
  const hash = 'a'.repeat(40)
  let dlVersion = 0

  const mockEco = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/stremio/stream/movie/tt0133093.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          streams: [{ title: 'The.Matrix.1999.1080p.BluRay.x264.mkv\n24 KB', infoHash: hash }]
        })
      )
      return
    }
    if (u.pathname === '/tb/torrents/checkcached') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { [hash]: { name: 'Matrix.mkv' } } }))
      return
    }
    if (u.pathname === '/tb/torrents/createtorrent') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { torrent_id: 77 } }))
      return
    }
    if (u.pathname === '/tb/torrents/mylist') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          success: true,
          data: {
            id: 77,
            name: 'The.Matrix.1999.1080p.mkv',
            size: payload.length,
            download_present: true,
            download_state: 'cached',
            files: [{ id: 0, name: 'The.Matrix.1999.1080p.mkv', size: payload.length }]
          }
        })
      )
      return
    }
    if (u.pathname === '/tb/torrents/requestdl') {
      dlVersion++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: `${ecoUrl}/cdn/v${dlVersion}` }))
      return
    }
    if (u.pathname === '/cdn/v1' || u.pathname === '/cdn/v2') {
      const range = parseRange(req.headers.range, payload.length) || {
        start: 0,
        end: payload.length - 1
      }
      const slice = payload.subarray(range.start, range.end + 1)
      res.writeHead(206, {
        'content-type': 'video/x-matroska',
        'content-length': String(slice.length),
        'content-range': `bytes ${range.start}-${range.end}/${payload.length}`,
        'accept-ranges': 'bytes',
        etag: '"volatile-cdn-etag"',
        'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT'
      })
      res.end(slice)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const ecoUrl = await listen(mockEco)
  t.after(() => closeServer(mockEco))

  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-direct-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const external = createExternalStreaming({ storage: dir, allowPrivateUrls: true })
  t.after(() => external.close())
  await external.updateConfig({
    debrid: [
      {
        id: 'tb1',
        type: 'torbox',
        name: 'TorBox',
        apiKey: 'tb-key',
        baseUrl: `${ecoUrl}/tb`,
        enabled: true
      }
    ],
    indexers: [
      {
        id: 'st1',
        type: 'stremio',
        name: 'MockStremio',
        url: `${ecoUrl}/stremio/manifest.json`,
        enabled: true
      }
    ]
  })

  const api = createApi({ external })
  const apiUrl = await listen(api)
  t.after(() => closeServer(api))

  const playRes = await fetch(`${apiUrl}/v1/external/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 })
  })
  assert.equal(playRes.status, 200)
  const play = await playRes.json()
  assert.equal(play.provider, 'torbox')
  assert.equal(play.directUrl, `${ecoUrl}/cdn/v1`)
  assert.ok(play.streamUrl.startsWith('/v1/external/stream/'))

  // Browser WASM proxy still serves the stream and strips volatile ETag / Last-Modified headers
  const proxyRes = await fetch(`${apiUrl}${play.streamUrl}`, { headers: { range: 'bytes=0-4095' } })
  assert.equal(proxyRes.status, 206)
  assert.equal(proxyRes.headers.get('etag'), null)
  assert.equal(proxyRes.headers.get('last-modified'), null)
  const got = b4a.from(await proxyRes.arrayBuffer())
  assert.equal(b4a.compare(got, payload.subarray(0, 4096)), 0)

  // POST /v1/external/refresh returns a fresh TorBox directUrl and invalidates prewarm cache
  const refreshRes = await fetch(`${apiUrl}/v1/external/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: play.token })
  })
  assert.equal(refreshRes.status, 200)
  const refreshed = await refreshRes.json()
  assert.equal(refreshed.ok, true)
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.directUrl, `${ecoUrl}/cdn/v2`)
  assert.equal(dlVersion, 2)

  // Next play must NOT return stale prewarmed response
  const playAfter = await fetch(`${apiUrl}/v1/external/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 })
  })
  assert.equal(playAfter.status, 200)
  const playAfterJson = await playAfter.json()
  assert.notEqual(playAfterJson.prewarmed, true)
  assert.equal(playAfterJson.directUrl, `${ecoUrl}/cdn/v3`)
})

test('avoidProvider demotes stalled debrid provider and falls back if others fail; indexer error uses cached candidates', async (t) => {
  const hash = 'b'.repeat(40)
  let failPremiumize = false
  let failIndexer = false

  const mockEco = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/stremio/stream/movie/tt0133093.json') {
      if (failIndexer) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'temporary outage' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          streams: [{ title: 'The.Matrix.1999.1080p.BluRay.x264.mkv\n24 KB', infoHash: hash }]
        })
      )
      return
    }
    if (u.pathname === '/tb/torrents/checkcached') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { [hash]: { name: 'Matrix.mkv' } } }))
      return
    }
    if (u.pathname === '/tb/torrents/createtorrent') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { torrent_id: 88 } }))
      return
    }
    if (u.pathname === '/tb/torrents/mylist') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          success: true,
          data: {
            id: 88,
            name: 'The.Matrix.1999.1080p.mkv',
            size: 24576,
            download_present: true,
            download_state: 'cached',
            files: [{ id: 0, name: 'The.Matrix.1999.1080p.mkv', size: 24576 }]
          }
        })
      )
      return
    }
    if (u.pathname === '/tb/torrents/requestdl') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: `${ecoUrl}/cdn/tb` }))
      return
    }
    if (u.pathname === '/pm/cache/check') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'success', response: [false] }))
      return
    }
    if (u.pathname === '/pm/transfer/directdl') {
      if (failPremiumize) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'error', message: 'provider down' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          status: 'success',
          content: [{ path: 'The.Matrix.1999.1080p.mkv', size: 24576, link: `${ecoUrl}/cdn/pm` }]
        })
      )
      return
    }
    res.writeHead(404)
    res.end()
  })
  const ecoUrl = await listen(mockEco)
  t.after(() => closeServer(mockEco))

  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-avoid-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const external = createExternalStreaming({ storage: dir, allowPrivateUrls: true })
  t.after(() => external.close())
  await external.updateConfig({
    debrid: [
      {
        id: 'tb1',
        type: 'torbox',
        name: 'TorBox',
        apiKey: 'tb-key',
        baseUrl: `${ecoUrl}/tb`,
        priority: 0,
        enabled: true
      },
      {
        id: 'pm1',
        type: 'premiumize',
        name: 'Premiumize',
        apiKey: 'pm-key',
        baseUrl: `${ecoUrl}/pm`,
        priority: 1,
        enabled: true
      }
    ],
    indexers: [
      {
        id: 'st1',
        type: 'stremio',
        name: 'MockStremio',
        url: `${ecoUrl}/stremio/manifest.json`,
        enabled: true
      }
    ]
  })

  const api = createApi({ external })
  const apiUrl = await listen(api)
  t.after(() => closeServer(api))

  const searchRes = await fetch(`${apiUrl}/v1/external/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 })
  })
  assert.equal(searchRes.status, 200)
  const search = await searchRes.json()
  assert.equal(search.candidates.length, 1)
  const candidateId = search.candidates[0].id

  // Default resolve picks priority-0 torbox
  const defRes = await fetch(`${apiUrl}/v1/external/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ candidateId })
  })
  assert.equal(defRes.status, 200)
  assert.equal((await defRes.json()).provider, 'torbox')

  // avoidProvider='torbox' switches to premiumize even though torbox has priority 0 and providerHint
  const avoidRes = await fetch(`${apiUrl}/v1/external/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ candidateId, avoidProvider: 'torbox' })
  })
  assert.equal(avoidRes.status, 200)
  const avoided = await avoidRes.json()
  assert.equal(avoided.provider, 'premiumize')
  assert.equal(avoided.directUrl, `${ecoUrl}/cdn/pm`)

  // When all non-avoided providers fail, falls back to the avoided provider
  failPremiumize = true
  const fallbackRes = await fetch(`${apiUrl}/v1/external/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ candidateId, avoidProvider: 'torbox' })
  })
  assert.equal(fallbackRes.status, 200)
  assert.equal((await fallbackRes.json()).provider, 'torbox')

  // When indexer transiently errors, search falls back to cached candidates for the same media id
  failIndexer = true
  const cachedSearchRes = await fetch(`${apiUrl}/v1/external/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 })
  })
  assert.equal(cachedSearchRes.status, 200)
  const cachedSearch = await cachedSearchRes.json()
  assert.equal(cachedSearch.candidates.length, 1)
  assert.equal(cachedSearch.errors.length, 1)
})
