import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import b4a from 'b4a'
import { createExternalStreaming } from '../src/external/manager.js'
import { createApi } from '../src/http.js'

const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve(`http://127.0.0.1:${server.address().port}`)
    })
  })

const closeServer = (server) =>
  new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })

const sendJson = (res, status, obj) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

const postJson = (url, body) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })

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

async function setupExternalEco(
  t,
  { prefix, hash, torrentId, fileSize, extraDebrid = [], onRequest }
) {
  let ecoUrl = ''
  const mockEco = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (onRequest?.(req, res, u, ecoUrl)) return
    if (u.pathname === '/stremio/stream/movie/tt0133093.json') {
      return sendJson(res, 200, {
        streams: [{ title: 'The.Matrix.1999.1080p.BluRay.x264.mkv\n24 KB', infoHash: hash }]
      })
    }
    if (u.pathname === '/tb/torrents/checkcached') {
      return sendJson(res, 200, { success: true, data: { [hash]: { name: 'Matrix.mkv' } } })
    }
    if (u.pathname === '/tb/torrents/createtorrent') {
      return sendJson(res, 200, { success: true, data: { torrent_id: torrentId } })
    }
    if (u.pathname === '/tb/torrents/mylist') {
      return sendJson(res, 200, {
        success: true,
        data: {
          id: torrentId,
          name: 'The.Matrix.1999.1080p.mkv',
          size: fileSize,
          download_present: true,
          download_state: 'cached',
          files: [{ id: 0, name: 'The.Matrix.1999.1080p.mkv', size: fileSize }]
        }
      })
    }
    res.writeHead(404)
    res.end()
  })
  ecoUrl = await listen(mockEco)
  t.after(() => closeServer(mockEco))

  const dir = mkdtempSync(join(tmpdir(), prefix))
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
      ...extraDebrid(ecoUrl)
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
  return { ecoUrl, apiUrl }
}

const MATRIX_BODY = { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }

test('external play returns directUrl for native HTTPS playback and /v1/external/refresh rotates it', async (t) => {
  const payload = makePayload(24 * 1024)
  let dlVersion = 0
  const { ecoUrl, apiUrl } = await setupExternalEco(t, {
    prefix: 'peartube-ext-direct-',
    hash: 'a'.repeat(40),
    torrentId: 77,
    fileSize: payload.length,
    extraDebrid: () => [],
    onRequest(req, res, u, base) {
      if (u.pathname === '/tb/torrents/requestdl') {
        dlVersion++
        sendJson(res, 200, { success: true, data: `${base}/cdn/v${dlVersion}` })
        return true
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
        return true
      }
      return false
    }
  })

  const playRes = await postJson(`${apiUrl}/v1/external/play`, MATRIX_BODY)
  assert.equal(playRes.status, 200)
  const play = await playRes.json()
  assert.equal(play.provider, 'torbox')
  assert.equal(play.directUrl, `${ecoUrl}/cdn/v1`)
  assert.ok(play.streamUrl.startsWith('/v1/external/stream/'))

  const proxyRes = await fetch(`${apiUrl}${play.streamUrl}`, { headers: { range: 'bytes=0-4095' } })
  assert.equal(proxyRes.status, 206)
  assert.equal(proxyRes.headers.get('etag'), null)
  assert.equal(proxyRes.headers.get('last-modified'), null)
  const got = b4a.from(await proxyRes.arrayBuffer())
  assert.equal(b4a.compare(got, payload.subarray(0, 4096)), 0)

  const refreshRes = await postJson(`${apiUrl}/v1/external/refresh`, { token: play.token })
  assert.equal(refreshRes.status, 200)
  const refreshed = await refreshRes.json()
  assert.equal(refreshed.ok, true)
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.directUrl, `${ecoUrl}/cdn/v2`)
  assert.equal(dlVersion, 2)

  const playAfter = await postJson(`${apiUrl}/v1/external/play`, MATRIX_BODY)
  assert.equal(playAfter.status, 200)
  const playAfterJson = await playAfter.json()
  assert.notEqual(playAfterJson.prewarmed, true)
  assert.equal(playAfterJson.directUrl, `${ecoUrl}/cdn/v3`)
})

test('avoidProvider demotes stalled debrid provider and falls back if others fail; indexer error uses cached candidates', async (t) => {
  let failPremiumize = false
  let failIndexer = false
  const { ecoUrl, apiUrl } = await setupExternalEco(t, {
    prefix: 'peartube-ext-avoid-',
    hash: 'b'.repeat(40),
    torrentId: 88,
    fileSize: 24576,
    extraDebrid: (base) => [
      {
        id: 'pm1',
        type: 'premiumize',
        name: 'Premiumize',
        apiKey: 'pm-key',
        baseUrl: `${base}/pm`,
        priority: 1,
        enabled: true
      }
    ],
    onRequest(_req, res, u, base) {
      if (u.pathname === '/stremio/stream/movie/tt0133093.json' && failIndexer) {
        sendJson(res, 503, { error: 'temporary outage' })
        return true
      }
      if (u.pathname === '/tb/torrents/requestdl') {
        sendJson(res, 200, { success: true, data: `${base}/cdn/tb` })
        return true
      }
      if (u.pathname === '/pm/cache/check') {
        sendJson(res, 200, { status: 'success', response: [false] })
        return true
      }
      if (u.pathname === '/pm/transfer/directdl') {
        if (failPremiumize) sendJson(res, 502, { status: 'error', message: 'provider down' })
        else
          sendJson(res, 200, {
            status: 'success',
            content: [{ path: 'The.Matrix.1999.1080p.mkv', size: 24576, link: `${base}/cdn/pm` }]
          })
        return true
      }
      return false
    }
  })

  const searchRes = await postJson(`${apiUrl}/v1/external/search`, MATRIX_BODY)
  assert.equal(searchRes.status, 200)
  const search = await searchRes.json()
  assert.equal(search.candidates.length, 1)
  const candidateId = search.candidates[0].id

  const defRes = await postJson(`${apiUrl}/v1/external/resolve`, { candidateId })
  assert.equal(defRes.status, 200)
  assert.equal((await defRes.json()).provider, 'torbox')

  const avoidRes = await postJson(`${apiUrl}/v1/external/resolve`, {
    candidateId,
    avoidProvider: 'torbox'
  })
  assert.equal(avoidRes.status, 200)
  const avoided = await avoidRes.json()
  assert.equal(avoided.provider, 'premiumize')
  assert.equal(avoided.directUrl, `${ecoUrl}/cdn/pm`)

  failPremiumize = true
  const fallbackRes = await postJson(`${apiUrl}/v1/external/resolve`, {
    candidateId,
    avoidProvider: 'torbox'
  })
  assert.equal(fallbackRes.status, 200)
  assert.equal((await fallbackRes.json()).provider, 'torbox')

  failIndexer = true
  const cachedSearchRes = await postJson(`${apiUrl}/v1/external/search`, MATRIX_BODY)
  assert.equal(cachedSearchRes.status, 200)
  const cachedSearch = await cachedSearchRes.json()
  assert.equal(cachedSearch.candidates.length, 1)
  assert.equal(cachedSearch.errors.length, 1)
})
