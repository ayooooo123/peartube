import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import b4a from 'b4a'
import { buildUbitQualities } from '../src/discover-formats.js'
import { serveHttpProxiedStream } from '../src/external/http-proxy.js'
import { searchIndexers } from '../src/external/indexers.js'
import { createExternalStreaming } from '../src/external/manager.js'
import { serveProxiedStream } from '../src/external/proxy.js'
import { sanitizePublicCandidate } from '../src/external/unified.js'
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

function makeTsPacket(marker) {
  const pkt = b4a.alloc(188, marker)
  pkt[0] = 0x47
  return pkt
}

function parseRange(raw, total) {
  const m = /^bytes=(\d+)-(\d*)$/i.exec(String(raw || ''))
  if (!m) return null
  const start = Number(m[1])
  const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1
  if (start >= total || end < start) return null
  return { start, end }
}

test('Stremio proxyHeaders.request extracts allowlisted headers, rejects invalid values, and strips headers from public candidates', async (t) => {
  const addon = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/stream/movie/tt1234567.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          streams: [
            {
              title: 'Clean.Direct.1080p.mp4',
              url: 'https://cdn.example/video.mp4',
              behaviorHints: {
                filename: 'Clean.Direct.1080p.mp4',
                proxyHeaders: {
                  request: {
                    Referer: 'https://player.example/watch?id=1',
                    Origin: 'https://player.example',
                    'User-Agent': 'CustomClient/2.0',
                    Accept: 'video/mp4,*/*',
                    'Accept-Language': 'en-US,en;q=0.9',
                    Host: 'spoofed.invalid',
                    Connection: 'keep-alive',
                    'Transfer-Encoding': 'chunked',
                    'Proxy-Authorization': 'Basic c2VjcmV0',
                    Cookie: 'sid=secret',
                    Authorization: 'Bearer secret',
                    Range: 'bytes=0-1',
                    'X-Custom': 'nope'
                  }
                }
              }
            },
            {
              title: 'Dirty.Headers.1080p.mp4',
              url: 'https://cdn.example/dirty.mp4',
              behaviorHints: {
                proxyHeaders: {
                  request: {
                    Referer: 'https://ok.example/\r\nX-Injected: 1',
                    Origin: 'https://ok.example\n',
                    'User-Agent': 'bad\x00agent',
                    Accept: 42,
                    'Accept-Language': ['en-US']
                  }
                }
              }
            }
          ]
        })
      )
      return
    }
    res.writeHead(404)
    res.end()
  })
  const addonUrl = await listen(addon)
  t.after(() => closeServer(addon))

  const ixRes = await searchIndexers(
    [
      {
        id: 'st1',
        type: 'stremio',
        name: 'MockStremio',
        url: `${addonUrl}/manifest.json`,
        enabled: true
      }
    ],
    { imdbId: 'tt1234567', type: 'movie' },
    { allowPrivate: true, allowSend: () => true }
  )
  assert.equal(ixRes.errors.length, 0)
  assert.equal(ixRes.candidates.length, 2)

  const clean = ixRes.candidates.find((c) => c.title === 'Clean.Direct.1080p.mp4')
  assert.ok(clean)
  assert.deepEqual(clean.headers, {
    referer: 'https://player.example/watch?id=1',
    origin: 'https://player.example',
    'user-agent': 'CustomClient/2.0',
    accept: 'video/mp4,*/*',
    'accept-language': 'en-US,en;q=0.9'
  })

  const dirty = ixRes.candidates.find((c) => c.title === 'Dirty.Headers.1080p.mp4')
  assert.ok(dirty)
  assert.deepEqual(dirty.headers || {}, {})

  const pub = sanitizePublicCandidate(clean)
  assert.equal('headers' in pub, false)
  assert.equal('directUrl' in pub, false)
  assert.equal(pub.id, clean.id)
})

test('serveHttpProxiedStream forwards sanitized resolved.headers, preserves client Range, and blocks Host/hop-by-hop headers', async (t) => {
  const payload = b4a.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ')
  const seen = []

  const upstream = createServer((req, res) => {
    seen.push({ method: req.method, headers: { ...req.headers } })
    if (
      req.headers.referer !== 'https://player.example/embed' ||
      req.headers.origin !== 'https://player.example' ||
      req.headers['user-agent'] !== 'ProxyTestUA/1.0'
    ) {
      res.writeHead(403, { 'content-type': 'text/plain' })
      res.end('missing required headers')
      return
    }
    if (req.method === 'HEAD') {
      res.writeHead(403)
      res.end()
      return
    }
    const range = parseRange(req.headers.range, payload.length)
    if (range) {
      const slice = payload.subarray(range.start, range.end + 1)
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'content-length': String(slice.length),
        'content-range': `bytes ${range.start}-${range.end}/${payload.length}`,
        'accept-ranges': 'bytes'
      })
      res.end(slice)
      return
    }
    res.writeHead(200, {
      'content-type': 'video/mp4',
      'content-length': String(payload.length),
      'accept-ranges': 'bytes'
    })
    res.end(payload)
  })
  const upUrl = await listen(upstream)
  t.after(() => closeServer(upstream))
  const upHost = new URL(upUrl).host

  const resolved = {
    kind: 'http',
    url: `${upUrl}/media.mp4`,
    headers: {
      Referer: 'https://player.example/embed',
      Origin: 'https://player.example',
      'User-Agent': 'ProxyTestUA/1.0',
      Accept: 'video/mp4',
      'Accept-Language': 'en-US',
      Host: 'evil.invalid',
      Connection: 'upgrade',
      'Transfer-Encoding': 'chunked',
      Cookie: 'secret=1',
      Range: 'bytes=50-55'
    }
  }

  const proxy = createServer((req, res) => {
    serveHttpProxiedStream({
      resolved,
      req,
      res,
      allowPrivateUrls: true,
      opts: { contentType: 'video/mp4' }
    })
  })
  const proxyUrl = await listen(proxy)
  t.after(() => closeServer(proxy))

  const rangeRes = await fetch(`${proxyUrl}/stream`, { headers: { range: 'bytes=4-15' } })
  assert.equal(rangeRes.status, 206)
  const got = b4a.from(await rangeRes.arrayBuffer())
  assert.equal(b4a.toString(got), b4a.toString(payload.subarray(4, 16)))

  assert.equal(seen.length, 1)
  assert.equal(seen[0].headers.host, upHost)
  assert.equal(seen[0].headers.range, 'bytes=4-15')
  assert.equal(seen[0].headers.referer, 'https://player.example/embed')
  assert.equal(seen[0].headers.origin, 'https://player.example')
  assert.equal(seen[0].headers['user-agent'], 'ProxyTestUA/1.0')
  assert.equal(seen[0].headers.accept, 'video/mp4')
  assert.equal(seen[0].headers['accept-language'], 'en-US')
  assert.equal(seen[0].headers.cookie, undefined)
  assert.equal(seen[0].headers['transfer-encoding'], undefined)

  // Synthetic HEAD fallback (upstream rejects HEAD with 403 -> proxy probes with 1-byte Range GET)
  const headRes = await fetch(`${proxyUrl}/stream`, { method: 'HEAD' })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('content-length'), String(payload.length))
  assert.equal(seen.length, 3)
  assert.equal(seen[2].method, 'GET')
  assert.equal(seen[2].headers.range, 'bytes=0-0')
  assert.equal(seen[2].headers.referer, 'https://player.example/embed')
})

test('buildUbitQualities propagates sanitized headers across virtual-webm, http, hls-ts, and audio entries', () => {
  const registered = []
  const registerStream = (entry) => {
    registered.push(entry)
    return `/v1/discover/stream/tok${registered.length}`
  }
  const labelFor = (h) => (h ? `${h}p` : 'Audio only')

  const info = {
    id: 'vid42',
    formats: [
      {
        id: '248',
        url: 'https://cdn.example/v.webm',
        ext: 'webm',
        vcodec: 'vp9',
        acodec: 'none',
        height: 1080,
        filesize: 5000,
        headers: {
          Referer: 'https://site.example/v',
          Host: 'evil.invalid',
          'User-Agent': 'UbitUA/1.0'
        }
      },
      {
        id: '251',
        url: 'https://cdn.example/a.webm',
        ext: 'webm',
        vcodec: 'none',
        acodec: 'opus',
        bitrate: 128000,
        filesize: 1000,
        headers: {
          Origin: 'https://site.example',
          Cookie: 'secret=1'
        }
      },
      {
        id: 'mp4-720',
        url: 'https://cdn.example/muxed.mp4',
        ext: 'mp4',
        vcodec: 'h264',
        acodec: 'aac',
        height: 720,
        filesize: 4000,
        headers: {
          Referer: 'https://site.example/mp4',
          Origin: 'https://bad.example\r\nX-Test: 1',
          Accept: 12345,
          'Transfer-Encoding': 'chunked'
        }
      },
      {
        id: 'hls-480',
        url: 'https://cdn.example/playlist.m3u8',
        proto: 'hls',
        vcodec: 'h264',
        acodec: 'aac',
        height: 480,
        headers: {
          Referer: 'https://site.example/hls',
          'Accept-Language': 'en-GB',
          Authorization: 'Bearer secret'
        }
      },
      {
        id: 'm4a-audio',
        url: 'https://cdn.example/audio.m4a',
        ext: 'm4a',
        vcodec: 'none',
        acodec: 'aac',
        bitrate: 128000,
        filesize: 900,
        headers: {
          'User-Agent': 'AudioUA/1.0',
          Host: 'bad.invalid'
        }
      }
    ]
  }

  const qualities = buildUbitQualities(info, registerStream, labelFor)
  assert.equal(qualities.length, 4)

  const webm = registered.find((e) => e.kind === 'virtual-webm')
  assert.deepEqual(webm.headers, {
    origin: 'https://site.example',
    referer: 'https://site.example/v',
    'user-agent': 'UbitUA/1.0'
  })

  const mp4 = registered.find((e) => e.kind === 'http' && e.contentType === 'video/mp4')
  assert.deepEqual(mp4.headers, { referer: 'https://site.example/mp4' })
  assert.deepEqual(mp4.resolved.headers, { referer: 'https://site.example/mp4' })

  const hls = registered.find((e) => e.kind === 'hls-ts')
  assert.deepEqual(hls.headers, {
    referer: 'https://site.example/hls',
    'accept-language': 'en-GB'
  })

  const audio = registered.find((e) => e.kind === 'http' && e.contentType === 'audio/mp4')
  assert.deepEqual(audio.headers, { 'user-agent': 'AudioUA/1.0' })
  assert.deepEqual(audio.resolved.headers, { 'user-agent': 'AudioUA/1.0' })

  // Formats without headers still default cleanly to {}
  const plainReg = []
  buildUbitQualities(
    {
      id: 'plain',
      formats: [
        {
          id: 'hls-plain',
          url: 'https://cdn.example/plain.m3u8',
          proto: 'hls',
          vcodec: 'h264',
          acodec: 'aac',
          height: 360
        }
      ]
    },
    (e) => {
      plainReg.push(e)
      return '/v1/discover/stream/plain'
    },
    labelFor
  )
  assert.deepEqual(plainReg[0].headers, {})
})

test('external manager resolves direct .m3u8 to hls-ts, caches session per token with upstream headers, and blocks saveToPearTube', async (t) => {
  const pkt0 = makeTsPacket(0x11)
  const pkt1 = makeTsPacket(0x22)
  const pkt2 = makeTsPacket(0x33)
  const pkt3 = makeTsPacket(0x44)
  const tsBlob = b4a.concat([pkt0, pkt1, pkt2, pkt3])
  const mp4Blob = b4a.from('MP4-PROTECTED-PAYLOAD-BYTES-0123456789')

  let masterHits = 0
  let variantHits = 0
  const requiredHeaders = {
    referer: 'https://embed.example/player',
    origin: 'https://embed.example',
    'user-agent': 'HlsProxyAgent/1.0'
  }

  const mockOrigin = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/stremio/stream/movie/tt7654321.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          streams: [
            {
              title: 'Demo.Film.2025.1080p.HLS',
              url: `${originUrl}/hls/master.m3u8?token=abc`,
              behaviorHints: {
                filename: 'Demo.Film.2025.1080p.m3u8',
                proxyHeaders: {
                  request: {
                    Referer: requiredHeaders.referer,
                    Origin: requiredHeaders.origin,
                    'User-Agent': requiredHeaders['user-agent'],
                    Host: 'evil.invalid'
                  }
                }
              }
            },
            {
              title: 'Demo.Film.2025.720p.MP4',
              url: `${originUrl}/direct/video.mp4`,
              behaviorHints: {
                filename: 'Demo.Film.2025.720p.mp4',
                proxyHeaders: {
                  request: {
                    Referer: requiredHeaders.referer,
                    Origin: requiredHeaders.origin,
                    'User-Agent': requiredHeaders['user-agent']
                  }
                }
              }
            }
          ]
        })
      )
      return
    }

    if (u.pathname.startsWith('/hls/') || u.pathname.startsWith('/direct/')) {
      if (
        req.headers.referer !== requiredHeaders.referer ||
        req.headers.origin !== requiredHeaders.origin ||
        req.headers['user-agent'] !== requiredHeaders['user-agent']
      ) {
        res.writeHead(403, { 'content-type': 'text/plain' })
        res.end('Forbidden: missing proxy headers')
        return
      }
    }

    if (u.pathname === '/hls/master.m3u8') {
      masterHits++
      const body = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080',
        '/hls/v1080.m3u8'
      ].join('\n')
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(body)
      return
    }

    if (u.pathname === '/hls/v1080.m3u8') {
      variantHits++
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:4',
        '#EXT-X-TARGETDURATION:4',
        '#EXTINF:2.0,',
        '#EXT-X-BYTERANGE:376@0',
        '/hls/media.ts',
        '#EXTINF:2.0,',
        '#EXT-X-BYTERANGE:376@376',
        '/hls/media.ts',
        '#EXT-X-ENDLIST'
      ].join('\n')
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(body)
      return
    }

    if (u.pathname === '/hls/media.ts') {
      const range = parseRange(req.headers.range, tsBlob.length) || {
        start: 0,
        end: tsBlob.length - 1
      }
      const slice = tsBlob.subarray(range.start, range.end + 1)
      res.writeHead(206, {
        'content-type': 'video/mp2t',
        'content-length': String(slice.length),
        'content-range': `bytes ${range.start}-${range.end}/${tsBlob.length}`,
        'accept-ranges': 'bytes'
      })
      res.end(slice)
      return
    }

    if (u.pathname === '/direct/video.mp4') {
      const range = parseRange(req.headers.range, mp4Blob.length) || {
        start: 0,
        end: mp4Blob.length - 1
      }
      const slice = mp4Blob.subarray(range.start, range.end + 1)
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'content-length': String(slice.length),
        'content-range': `bytes ${range.start}-${range.end}/${mp4Blob.length}`,
        'accept-ranges': 'bytes'
      })
      res.end(slice)
      return
    }

    res.writeHead(404)
    res.end()
  })
  const originUrl = await listen(mockOrigin)
  t.after(() => closeServer(mockOrigin))

  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-hls-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const acquireCalls = []
  const fakeAcquirer = {
    add(job) {
      acquireCalls.push(job)
      return { id: 'job1', ...job }
    }
  }

  const external = createExternalStreaming({
    storage: dir,
    getAcquirer: () => fakeAcquirer,
    allowPrivateUrls: true
  })
  t.after(() => external.close())
  await external.updateConfig({
    indexers: [
      {
        id: 'st1',
        type: 'stremio',
        name: 'MockHlsAddon',
        url: `${originUrl}/stremio/manifest.json`,
        enabled: true
      }
    ]
  })

  const api = createApi({ external })
  const apiUrl = await listen(api)
  t.after(() => closeServer(api))

  // Public search must not leak upstream headers
  const searchRes = await fetch(`${apiUrl}/v1/external/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'imdb:tt7654321', type: 'movie', title: 'Demo Film', year: 2025 })
  })
  assert.equal(searchRes.status, 200)
  const search = await searchRes.json()
  assert.equal(search.candidates.length, 2)
  for (const c of search.candidates) {
    assert.equal('headers' in c, false)
  }

  const hlsCand = search.candidates.find((c) => c.title.includes('.m3u8'))
  const mp4Cand = search.candidates.find((c) => c.title.includes('.mp4'))
  assert.ok(hlsCand)
  assert.ok(mp4Cand)

  // Resolve HLS candidate -> hls-ts session, no raw directUrl, cannot save raw .m3u8
  const resolveHlsRes = await fetch(`${apiUrl}/v1/external/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ candidateId: hlsCand.id })
  })
  assert.equal(resolveHlsRes.status, 200)
  const hlsPlay = await resolveHlsRes.json()
  assert.equal(hlsPlay.directUrl, '')
  assert.equal(hlsPlay.canSaveToPearTube, false)
  assert.equal(hlsPlay.canSave, false)
  assert.ok(hlsPlay.streamUrl.startsWith('/v1/external/stream/'))

  // HEAD + two Range GETs should reuse the single cached HLS-TS session per token
  const headRes = await fetch(`${apiUrl}${hlsPlay.streamUrl}`, { method: 'HEAD' })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('content-type'), 'video/mp2t')
  assert.equal(headRes.headers.get('content-length'), String(tsBlob.length))

  const r1 = await fetch(`${apiUrl}${hlsPlay.streamUrl}`, { headers: { range: 'bytes=0-187' } })
  assert.equal(r1.status, 206)
  assert.equal(r1.headers.get('content-type'), 'video/mp2t')
  assert.equal(b4a.compare(b4a.from(await r1.arrayBuffer()), pkt0), 0)

  const r2 = await fetch(`${apiUrl}${hlsPlay.streamUrl}`, { headers: { range: 'bytes=188-563' } })
  assert.equal(r2.status, 206)
  assert.equal(b4a.compare(b4a.from(await r2.arrayBuffer()), b4a.concat([pkt1, pkt2])), 0)

  assert.equal(masterHits, 1, 'master playlist should be fetched once per cached token session')
  assert.equal(variantHits, 1, 'variant playlist should be fetched once per cached token session')

  // saveToPearTube must reject hls-ts (both by token and by candidateId) and never ingest raw .m3u8
  const saveByToken = await fetch(`${apiUrl}/v1/external/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: hlsPlay.token })
  })
  assert.equal(saveByToken.status, 400)
  const saveErr1 = await saveByToken.json()
  assert.match(saveErr1.error, /hls/i)

  const saveByCand = await fetch(`${apiUrl}/v1/external/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ candidateId: hlsCand.id })
  })
  assert.equal(saveByCand.status, 400)
  const saveErr2 = await saveByCand.json()
  assert.match(saveErr2.error, /hls/i)
  assert.equal(acquireCalls.length, 0)

  // Resolve direct HTTP MP4 candidate with proxyHeaders -> forces proxy (directUrl='') and forwards headers
  const resolveMp4Res = await fetch(`${apiUrl}/v1/external/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ candidateId: mp4Cand.id })
  })
  assert.equal(resolveMp4Res.status, 200)
  const mp4Play = await resolveMp4Res.json()
  assert.equal(mp4Play.directUrl, '')
  const mp4StreamRes = await fetch(`${apiUrl}${mp4Play.streamUrl}`, {
    headers: { range: 'bytes=0-12' }
  })
  assert.equal(mp4StreamRes.status, 206)
  assert.equal(
    b4a.toString(b4a.from(await mp4StreamRes.arrayBuffer())),
    b4a.toString(mp4Blob.subarray(0, 13))
  )

  // Direct serveProxiedStream hls-ts check with its own resolved object
  const directResolved = {
    kind: 'hls-ts',
    playlistUrl: `${originUrl}/hls/master.m3u8?token=direct`,
    headers: {
      Referer: requiredHeaders.referer,
      Origin: requiredHeaders.origin,
      'User-Agent': requiredHeaders['user-agent']
    }
  }
  const directProxy = createServer((req, res) => {
    serveProxiedStream({ resolved: directResolved, req, res, allowPrivateUrls: true })
  })
  const directProxyUrl = await listen(directProxy)
  t.after(() => closeServer(directProxy))

  const d1 = await fetch(`${directProxyUrl}/s`, { headers: { range: 'bytes=564-751' } })
  assert.equal(d1.status, 206)
  assert.equal(d1.headers.get('content-type'), 'video/mp2t')
  assert.equal(b4a.compare(b4a.from(await d1.arrayBuffer()), pkt3), 0)
  const d2 = await fetch(`${directProxyUrl}/s`, { headers: { range: 'bytes=0-187' } })
  assert.equal(d2.status, 206)
  assert.equal(b4a.compare(b4a.from(await d2.arrayBuffer()), pkt0), 0)
  assert.equal(masterHits, 2, 'direct serveProxiedStream reuses session for same resolved object')
})
