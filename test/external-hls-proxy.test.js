import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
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
import {
  listenHttp,
  makeTsPacket,
  parseByteRange,
  sendJson,
  serveRangedBuffer
} from './helpers/common.mjs'

const postJson = (base, path, body) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })

test('Stremio proxyHeaders.request extracts allowlisted headers, rejects invalid values, and strips headers from public candidates', async (t) => {
  const addon = await listenHttp((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/stream/movie/tt1234567.json') {
      sendJson(res, {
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
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(() => addon.close())

  const ixRes = await searchIndexers(
    [
      {
        id: 'st1',
        type: 'stremio',
        name: 'MockStremio',
        url: `${addon.url}/manifest.json`,
        enabled: true
      }
    ],
    { imdbId: 'tt1234567', type: 'movie' },
    { allowPrivate: true }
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

  const upstream = await listenHttp((req, res) => {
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
    serveRangedBuffer(req, res, payload, 'video/mp4')
  })
  t.after(() => upstream.close())
  const upHost = new URL(upstream.url).host

  const resolved = {
    kind: 'http',
    url: `${upstream.url}/media.mp4`,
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

  const proxy = await listenHttp((req, res) => {
    serveHttpProxiedStream({
      resolved,
      req,
      res,
      allowPrivateUrls: true,
      opts: { contentType: 'video/mp4' }
    })
  })
  t.after(() => proxy.close())

  const rangeRes = await fetch(`${proxy.url}/stream`, { headers: { range: 'bytes=4-15' } })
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

  const headRes = await fetch(`${proxy.url}/stream`, { method: 'HEAD' })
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
        headers: { Origin: 'https://site.example', Cookie: 'secret=1' }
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
        headers: { 'User-Agent': 'AudioUA/1.0', Host: 'bad.invalid' }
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
  const [pkt0, pkt1, pkt2, pkt3] = [0x11, 0x22, 0x33, 0x44].map(makeTsPacket)
  const tsBlob = b4a.concat([pkt0, pkt1, pkt2, pkt3])
  const mp4Blob = b4a.from('MP4-PROTECTED-PAYLOAD-BYTES-0123456789')

  let masterHits = 0
  let variantHits = 0
  const requiredHeaders = {
    referer: 'https://embed.example/player',
    origin: 'https://embed.example',
    'user-agent': 'HlsProxyAgent/1.0'
  }
  const reqHeadersObj = {
    Referer: requiredHeaders.referer,
    Origin: requiredHeaders.origin,
    'User-Agent': requiredHeaders['user-agent']
  }

  let originUrl = ''
  const servePartial = (req, res, buf, type) => {
    const range = parseByteRange(req.headers.range, buf.length) || { start: 0, end: buf.length - 1 }
    const slice = buf.subarray(range.start, range.end + 1)
    res.writeHead(206, {
      'content-type': type,
      'content-length': String(slice.length),
      'content-range': `bytes ${range.start}-${range.end}/${buf.length}`,
      'accept-ranges': 'bytes'
    })
    res.end(slice)
  }

  const mockOrigin = await listenHttp((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/stremio/stream/movie/tt7654321.json') {
      sendJson(res, {
        streams: [
          {
            title: 'Demo.Film.2025.1080p.HLS',
            url: `${originUrl}/hls/master.m3u8?token=abc`,
            behaviorHints: {
              filename: 'Demo.Film.2025.1080p.m3u8',
              proxyHeaders: { request: { ...reqHeadersObj, Host: 'evil.invalid' } }
            }
          },
          {
            title: 'Demo.Film.2025.720p.MP4',
            url: `${originUrl}/direct/video.mp4`,
            behaviorHints: {
              filename: 'Demo.Film.2025.720p.mp4',
              proxyHeaders: { request: reqHeadersObj }
            }
          }
        ]
      })
      return
    }
    if (
      (u.pathname.startsWith('/hls/') || u.pathname.startsWith('/direct/')) &&
      (req.headers.referer !== requiredHeaders.referer ||
        req.headers.origin !== requiredHeaders.origin ||
        req.headers['user-agent'] !== requiredHeaders['user-agent'])
    ) {
      res.writeHead(403, { 'content-type': 'text/plain' })
      res.end('Forbidden: missing proxy headers')
      return
    }
    if (u.pathname === '/hls/master.m3u8') {
      masterHits++
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(
        [
          '#EXTM3U',
          '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080',
          '/hls/v1080.m3u8'
        ].join('\n')
      )
      return
    }
    if (u.pathname === '/hls/v1080.m3u8') {
      variantHits++
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(
        [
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
      )
      return
    }
    if (u.pathname === '/hls/media.ts') return servePartial(req, res, tsBlob, 'video/mp2t')
    if (u.pathname === '/direct/video.mp4') return servePartial(req, res, mp4Blob, 'video/mp4')
    res.writeHead(404)
    res.end()
  })
  originUrl = mockOrigin.url
  t.after(() => mockOrigin.close())

  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-hls-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const acquireCalls = []
  const external = createExternalStreaming({
    storage: dir,
    getAcquirer: () => ({
      add(job) {
        acquireCalls.push(job)
        return { id: 'job1', ...job }
      }
    }),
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

  const api = await listenHttp(createApi({ external }))
  const apiUrl = api.url
  t.after(() => api.close())

  const searchRes = await postJson(apiUrl, '/v1/external/search', {
    id: 'imdb:tt7654321',
    type: 'movie',
    title: 'Demo Film',
    year: 2025
  })
  assert.equal(searchRes.status, 200)
  const search = await searchRes.json()
  assert.equal(search.candidates.length, 2)
  for (const c of search.candidates) assert.equal('headers' in c, false)

  const hlsCand = search.candidates.find((c) => c.title.includes('.m3u8'))
  const mp4Cand = search.candidates.find((c) => c.title.includes('.mp4'))
  assert.ok(hlsCand)
  assert.ok(mp4Cand)

  const resolveHlsRes = await postJson(apiUrl, '/v1/external/resolve', { candidateId: hlsCand.id })
  assert.equal(resolveHlsRes.status, 200)
  const hlsPlay = await resolveHlsRes.json()
  assert.equal(hlsPlay.directUrl, '')
  assert.equal(hlsPlay.canSaveToPearTube, false)
  assert.equal(hlsPlay.canSave, false)
  assert.ok(hlsPlay.streamUrl.startsWith('/v1/external/stream/'))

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

  const saveByToken = await postJson(apiUrl, '/v1/external/save', { token: hlsPlay.token })
  assert.equal(saveByToken.status, 400)
  const saveErr1 = await saveByToken.json()
  assert.match(saveErr1.error, /hls/i)

  const saveByCand = await postJson(apiUrl, '/v1/external/save', { candidateId: hlsCand.id })
  assert.equal(saveByCand.status, 400)
  const saveErr2 = await saveByCand.json()
  assert.match(saveErr2.error, /hls/i)
  assert.equal(acquireCalls.length, 0)

  const resolveMp4Res = await postJson(apiUrl, '/v1/external/resolve', { candidateId: mp4Cand.id })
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

  const directResolved = {
    kind: 'hls-ts',
    playlistUrl: `${originUrl}/hls/master.m3u8?token=direct`,
    headers: reqHeadersObj
  }
  const directProxy = await listenHttp((req, res) => {
    serveProxiedStream({ resolved: directResolved, req, res, allowPrivateUrls: true })
  })
  t.after(() => directProxy.close())

  const d1 = await fetch(`${directProxy.url}/s`, { headers: { range: 'bytes=564-751' } })
  assert.equal(d1.status, 206)
  assert.equal(d1.headers.get('content-type'), 'video/mp2t')
  assert.equal(b4a.compare(b4a.from(await d1.arrayBuffer()), pkt3), 0)
  const d2 = await fetch(`${directProxy.url}/s`, { headers: { range: 'bytes=0-187' } })
  assert.equal(d2.status, 206)
  assert.equal(b4a.compare(b4a.from(await d2.arrayBuffer()), pkt0), 0)
  assert.equal(masterHits, 2, 'direct serveProxiedStream reuses session for same resolved object')
})
