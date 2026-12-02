import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import { createDiscover } from '../src/discover.js'
import { createApi } from '../src/http.js'
import { encodeId, encodeUint, encodeVintSize } from '../src/virtual-webm.js'

function mkElem (id, payload) {
  return b4a.concat([encodeId(id), encodeVintSize(payload.byteLength), payload])
}

function makeMiniWebm (codecId, trackUid, payloadByte) {
  const ebml = mkElem(0x1a45dfa3, b4a.concat([mkElem(0x4286, encodeUint(1)), mkElem(0x4282, b4a.from('webm', 'ascii'))]))
  const info = mkElem(0x1549a966, mkElem(0x2ad7b1, encodeUint(1_000_000)))
  const trackEntry = mkElem(0xae, b4a.concat([mkElem(0xd7, encodeUint(1)), mkElem(0x73c5, encodeUint(trackUid)), mkElem(0x86, b4a.from(codecId, 'ascii'))]))
  const tracks = mkElem(0x1654ae6b, trackEntry)
  const cluster = mkElem(0x1f43b675, b4a.concat([mkElem(0xe7, encodeUint(0)), mkElem(0xa3, b4a.from([0x81, 0x00, 0x00, 0x80, payloadByte]))]))
  let cuesLen = 24
  let cues = null
  for (let pass = 0; pass < 4; pass++) {
    const rel = info.byteLength + tracks.byteLength + cuesLen
    const next = mkElem(0x1c53bb6b, mkElem(0xbb, b4a.concat([mkElem(0xb3, encodeUint(0)), mkElem(0xb7, b4a.concat([mkElem(0xf7, encodeUint(1)), mkElem(0xf1, encodeUint(rel))]))])))
    if (next.byteLength === cuesLen) { cues = next; break }
    cuesLen = next.byteLength
  }
  const segBody = b4a.concat([info, tracks, cues, cluster])
  const full = b4a.concat([ebml, encodeId(0x18538067), encodeVintSize(segBody.byteLength, 8), segBody])
  const indexEnd = ebml.byteLength + 4 + 8 + info.byteLength + tracks.byteLength + cues.byteLength - 1
  return { full, indexEnd }
}

test('Grayjay-style /v1/discover/watch, /stream, /sub, and /channel across YouTube, Odysee, PeerTube, and ubit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-dvideo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const vWebm = makeMiniWebm('V_VP9', 11, 0x33)
  const aWebm = makeMiniWebm('A_OPUS', 11, 0x44)
  const mp4Bytes = b4a.from('00000018667479706d703432', 'hex')

  const upstream = http.createServer((req, res) => {
    const src = req.url === '/yt-v.webm' ? vWebm.full : (req.url === '/yt-a.webm' ? aWebm.full : mp4Bytes)
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
    if (m) {
      const s = Number(m[1])
      const e = Math.min(src.byteLength - 1, Number(m[2]))
      res.writeHead(206, { 'content-type': 'video/webm', 'content-range': `bytes ${s}-${e}/${src.byteLength}`, 'content-length': String(e - s + 1) })
      res.end(src.subarray(s, e + 1))
      return
    }
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(src.byteLength), 'accept-ranges': 'bytes' })
    res.end(req.method === 'HEAD' ? undefined : src)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => upstream.close(resolve)))
  const upBase = `http://127.0.0.1:${upstream.address().port}`

  const fetchBytes = async (url, opts = {}) => {
    if (url.includes('/youtubei/v1/player')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          videoDetails: {
            videoId: 'dQw4w9WgXcQ',
            title: 'Test Science Video',
            author: 'Veritasium',
            channelId: 'UCHnyfMqiRRG1u-2MsSQLbXA',
            lengthSeconds: '600',
            viewCount: '123456',
            shortDescription: '0:00 Intro\n2:30 Main Experiment\n8:00 Conclusion'
          },
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://yt.example/caps?lang=en' }]
            }
          },
          streamingData: {
            formats: [{ itag: 18, height: 360, fps: 30, url: `${upBase}/yt-360.mp4`, contentLength: String(mp4Bytes.byteLength), mimeType: 'video/mp4' }],
            adaptiveFormats: [
              { itag: 248, height: 1080, fps: 30, url: `${upBase}/yt-v.webm`, contentLength: String(vWebm.full.byteLength), indexRange: { start: '10', end: String(vWebm.indexEnd) }, mimeType: 'video/webm; codecs="vp9"' },
              { itag: 251, url: `${upBase}/yt-a.webm`, contentLength: String(aWebm.full.byteLength), indexRange: { start: '10', end: String(aWebm.indexEnd) }, mimeType: 'audio/webm; codecs="opus"' }
            ]
          }
        }))
      }
    }
    if (url.includes('/youtubei/v1/next')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(JSON.stringify({
          contents: {
            twoColumnWatchNextResults: {
              results: { results: { contents: [{ videoSecondaryInfoRenderer: { owner: { videoOwnerRenderer: { subscriberCountText: { simpleText: '16M subscribers' }, thumbnail: { thumbnails: [{ url: 'https://yt3.example/av.jpg' }] } } } } }] } },
              secondaryResults: { secondaryResults: { results: [{ compactVideoRenderer: { videoId: 'AbCdEfGhIjK', title: { simpleText: 'Next Physics Video' }, shortBylineText: { runs: [{ text: 'Veritasium' }] }, lengthText: { simpleText: '12:34' } } }] } }
            }
          }
        }))
      }
    }
    if (url === 'https://yt.example/caps?lang=en&fmt=vtt') {
      return { status: 200, headers: { 'content-type': 'text/vtt' }, body: b4a.from('WEBVTT\n\n00:00.000 --> 00:02.000\nHello world\n') }
    }
    if (url.includes('api.na-backend.odysee.com')) {
      const reqBody = JSON.parse(String(opts.body || '{}'))
      if (reqBody.method === 'resolve') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: b4a.from(JSON.stringify({
            result: {
              'lbry://@space#1/rocket#2': {
                claim_id: '2222222222222222222222222222222222222222',
                name: 'rocket',
                value_type: 'stream',
                value: { title: 'Rocket Launch', description: 'Liftoff!', video: { duration: 180, height: 1080 } },
                signing_channel: { claim_id: '1111111111111111111111111111111111111111', name: '@space', value: { title: 'Space Hub' } }
              }
            }
          }))
        }
      }
      return { status: 200, headers: { 'content-type': 'application/json' }, body: b4a.from(JSON.stringify({ result: { items: [] } })) }
    }
    if (url.includes('peertube.example/api/v1/videos/vid123456')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(JSON.stringify({
          uuid: 'vid123456',
          name: 'PeerTube Demo',
          description: 'Open video',
          duration: 95,
          views: 42,
          url: 'https://peertube.example/w/vid123456',
          channel: { name: 'demo_chan', displayName: 'Demo Channel', url: 'https://peertube.example/c/demo_chan' },
          files: [{ resolution: { id: 1080, label: '1080p' }, fileDownloadUrl: `${upBase}/pt-1080.mp4`, size: mp4Bytes.byteLength }]
        }))
      }
    }
    if (url.includes('peertube.example/api/v1/video-channels/demo_chan/videos')) {
      return { status: 200, headers: { 'content-type': 'application/json' }, body: b4a.from(JSON.stringify({ data: [] })) }
    }
    return { status: 404, headers: {}, body: b4a.from('') }
  }

  const ubitInfo = async targetUrl => ({
    id: 'v5rumble',
    site: 'Rumble',
    title: 'Rumble Direct Clip',
    author: 'RumbleCreator',
    duration: 45,
    webpageURL: targetUrl,
    formats: [{ id: 'mp4-720', height: 720, ext: 'mp4', proto: 'http', vcodec: 'avc1', acodec: 'mp4a', url: `${upBase}/rmb.mp4` }]
  })

  const discover = createDiscover({ storage: dir, fetchBytes, ubitInfo, allowPrivateUrls: true })
  const srv = createApi({ node: null, discover, fallbackStatus: { peers: 0 } })
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => srv.close(resolve)))
  const base = `http://127.0.0.1:${srv.address().port}`

  // 1. YouTube watch returns 1080p virtual-webm default + chapters + captions + related
  const ytRes = await fetch(`${base}/v1/discover/watch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
  })
  assert.equal(ytRes.status, 200)
  const yt = await ytRes.json()
  assert.equal(yt.selectedQuality, '1080p')
  assert.equal(yt.qualities.map(q => q.id).join(','), '1080p,360p,audio')
  assert.equal(yt.chapters.length, 3)
  assert.equal(yt.chapters[1].title, 'Main Experiment')
  assert.equal(yt.creator.subscriberText, '16M subscribers')
  assert.equal(yt.related.length, 1)
  assert.equal(yt.subtitles.length, 1)

  // Stream endpoint serves virtual Matroska bytes over Range without requiring owner header
  const streamHead = await fetch(`${base}${yt.streamUrl}`, { method: 'HEAD' })
  assert.equal(streamHead.status, 200)
  assert.equal(streamHead.headers.get('content-type'), 'video/x-matroska')
  const totalLen = Number(streamHead.headers.get('content-length'))
  assert.ok(totalLen > 100)
  const streamGet = await fetch(`${base}${yt.streamUrl}`, { headers: { range: `bytes=0-${totalLen - 1}` } })
  assert.equal(streamGet.status, 206)
  const muxed = b4a.from(await streamGet.arrayBuffer())
  assert.ok(muxed.includes(b4a.from('V_VP9', 'ascii')))
  assert.ok(muxed.includes(b4a.from('A_OPUS', 'ascii')))
  assert.ok(muxed.includes(b4a.from('Main Experiment', 'utf8')))

  // Subtitle proxy returns WebVTT
  const subRes = await fetch(`${base}${yt.subtitles[0].url}`)
  assert.equal(subRes.status, 200)
  assert.match(await subRes.text(), /WEBVTT/)

  // 2. PeerTube watch resolves direct 1080p MP4
  const ptRes = await fetch(`${base}/v1/discover/watch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://peertube.example/w/vid123456' })
  })
  assert.equal(ptRes.status, 200)
  const pt = await ptRes.json()
  assert.equal(pt.source, 'peertube')
  assert.equal(pt.selectedQuality, '1080p')

  // 3. Rumble watch via ubitInfo resolves 720p MP4
  const rmbRes = await fetch(`${base}/v1/discover/watch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://rumble.com/v5rumble-clip.html', source: 'rumble' })
  })
  assert.equal(rmbRes.status, 200)
  const rmb = await rmbRes.json()
  assert.equal(rmb.source, 'rumble')
  assert.equal(rmb.selectedQuality, '720p')
  const rmbStream = await fetch(`${base}${rmb.streamUrl}`)
  assert.equal(rmbStream.status, 200)
  assert.deepEqual(b4a.from(await rmbStream.arrayBuffer()), mp4Bytes)

  // 4. Odysee watch resolves stream metadata
  const odRes = await fetch(`${base}/v1/discover/watch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://odysee.com/@space:1/rocket:2' })
  })
  assert.equal(odRes.status, 200)
  const od = await odRes.json()
  assert.equal(od.source, 'odysee')
  assert.equal(od.title, 'Rocket Launch')
})

test('YouTube watch prefers default/original audio over foreign dubs and retains muxed MP4 at overlapping heights', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-yt-lang-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const vWebm = makeMiniWebm('V_VP9', 11, 0x33)
  const dubAudio = makeMiniWebm('A_OPUS', 12, 0x55)
  const origAudio = makeMiniWebm('A_OPUS', 13, 0x77)
  const mp4Bytes = b4a.from('00000018667479706d703432', 'hex')

  const upstream = http.createServer((req, res) => {
    let src = mp4Bytes
    if (req.url === '/yt-v360.webm') src = vWebm.full
    else if (req.url === '/yt-dub.webm') src = dubAudio.full
    else if (req.url === '/yt-orig.webm') src = origAudio.full
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
    if (m) {
      const s = Number(m[1])
      const e = Math.min(src.byteLength - 1, Number(m[2]))
      res.writeHead(206, { 'content-type': 'video/webm', 'content-range': `bytes ${s}-${e}/${src.byteLength}`, 'content-length': String(e - s + 1) })
      res.end(src.subarray(s, e + 1))
      return
    }
    res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(src.byteLength) })
    res.end(src)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => upstream.close(resolve)))
  const upBase = `http://127.0.0.1:${upstream.address().port}`

  const fetchBytes = async url => {
    if (url.includes('/youtubei/v1/player')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: 'AbCdEfGh123', title: 'Multi-Lang Video', author: 'Creator', lengthSeconds: '120' },
          streamingData: {
            formats: [{ itag: 18, height: 360, fps: 30, url: `${upBase}/yt-360.mp4`, contentLength: String(mp4Bytes.byteLength), mimeType: 'video/mp4' }],
            adaptiveFormats: [
              { itag: 243, height: 360, fps: 30, url: `${upBase}/yt-v360.webm`, contentLength: String(vWebm.full.byteLength), indexRange: { start: '10', end: String(vWebm.indexEnd) }, mimeType: 'video/webm; codecs="vp9"' },
              { itag: 251, url: `${upBase}/yt-dub.webm`, contentLength: String(dubAudio.full.byteLength), indexRange: { start: '10', end: String(dubAudio.indexEnd) }, mimeType: 'audio/webm; codecs="opus"', audioTrack: { id: 'ar.3', displayName: 'Arabic (dubbed)', audioIsDefault: false } },
              { itag: 251, url: `${upBase}/yt-orig.webm`, contentLength: String(origAudio.full.byteLength), indexRange: { start: '10', end: String(origAudio.indexEnd) }, mimeType: 'audio/webm; codecs="opus"', audioTrack: { id: 'en.4', displayName: 'English original', audioIsDefault: true } }
            ]
          }
        }))
      }
    }
    if (url.includes('/youtubei/v1/next')) return { status: 200, headers: { 'content-type': 'application/json' }, body: b4a.from('{}') }
    return { status: 404, headers: {}, body: b4a.from('') }
  }

  const discover = createDiscover({ storage: dir, fetchBytes, allowPrivateUrls: true })
  const srv = createApi({ node: null, discover, fallbackStatus: { peers: 0 } })
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => srv.close(resolve)))
  const base = `http://127.0.0.1:${srv.address().port}`

  const ytRes = await fetch(`${base}/v1/discover/watch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=AbCdEfGh123' })
  })
  assert.equal(ytRes.status, 200)
  const yt = await ytRes.json()
  assert.ok(yt.qualities.some(q => q.id === '360p' && q.codec === 'vp9+opus'), 'keeps WebM 360p')
  assert.ok(yt.qualities.some(q => q.id === '360p-mp4' && q.codec === 'h264+aac' && q.directUrl === `${upBase}/yt-360.mp4`), 'retains overlapping 360p MP4 for Chromecast')

  const head = await fetch(`${base}${yt.streamUrl}`, { method: 'HEAD' })
  const totalLen = Number(head.headers.get('content-length'))
  const stream = await fetch(`${base}${yt.streamUrl}`, { headers: { range: `bytes=0-${totalLen - 1}` } })
  const muxed = b4a.from(await stream.arrayBuffer())
  assert.ok(muxed.includes(b4a.from([0x82, 0x00, 0x00, 0x80, 0x77])), 'muxes default/original English audio track (0x77)')
  assert.ok(!muxed.includes(b4a.from([0x82, 0x00, 0x00, 0x80, 0x55])), 'does not mux foreign dubbed audio track (0x55)')
})

test('discover: Rumble ubit HLS-TS streams serve HEAD, cross-segment Range, and unbounded playlists via openUpstreamStream', async (t) => {
  const seg0 = b4a.alloc(376, 0x41)
  const seg1 = b4a.alloc(376, 0x42)
  seg0[0] = 0x47; seg0[188] = 0x47
  seg1[0] = 0x47; seg1[188] = 0x47

  const cdn = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (u.pathname === '/ranged.m3u8') {
      const m3u8 = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXTINF:10.0,',
        '/media.tar?r_file=media-0.ts&r_range=512-887',
        '#EXTINF:10.0,',
        '/media.tar?r_file=media-1.ts&r_range=1024-1399',
        '#EXT-X-ENDLIST'
      ].join('\n')
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(m3u8)
      return
    }
    if (u.pathname === '/unbounded.m3u8') {
      const m3u8 = ['#EXTM3U', '#EXTINF:10.0,', '/seg0.ts', '#EXTINF:10.0,', '/seg1.ts', '#EXT-X-ENDLIST'].join('\n')
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(m3u8)
      return
    }
    const file = u.searchParams.get('r_file') || u.pathname.slice(1)
    const buf = (file === 'media-0.ts' || file === 'seg0.ts') ? seg0 : (file === 'media-1.ts' || file === 'seg1.ts') ? seg1 : null
    if (!buf) { res.writeHead(404); res.end(); return }
    const m = /^bytes=(\d+)-(\d*)$/i.exec(String(req.headers.range || ''))
    if (m) {
      const s = Number(m[1])
      const e = m[2] ? Math.min(buf.length - 1, Number(m[2])) : (buf.length - 1)
      res.writeHead(206, {
        'content-type': 'video/mp2t',
        'content-range': `bytes ${s}-${e}/${buf.length}`,
        'content-length': String(e - s + 1)
      })
      res.end(buf.subarray(s, e + 1))
      return
    }
    res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(buf.length) })
    res.end(buf)
  })
  await new Promise(resolve => cdn.listen(0, '127.0.0.1', resolve))
  t.after(() => cdn.close())
  const cdnOrigin = `http://127.0.0.1:${cdn.address().port}`

  const dir = mkdtempSync(join(tmpdir(), 'peartube-rumble-hls-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ubitInfo = async (url) => ({
    id: 'v7rumble',
    site: 'rumble',
    title: 'Rumble HLS Test',
    author: 'Creator',
    duration: 20,
    webpageURL: url,
    formats: [
      { id: 'hls-720p', ext: 'mp4', proto: 'hls', height: 720, vcodec: 'avc1', acodec: 'mp4a', url: `${cdnOrigin}/ranged.m3u8` },
      { id: 'hls-360p', ext: 'mp4', proto: 'hls', height: 360, vcodec: 'avc1', acodec: 'mp4a', url: `${cdnOrigin}/unbounded.m3u8` }
    ]
  })
  const discover = createDiscover({ storage: dir, fetchBytes: async () => ({ status: 404, headers: {}, body: b4a.from('') }), ubitInfo, allowPrivateUrls: true })
  const srv = createApi({ node: null, discover, fallbackStatus: { peers: 0 } })
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => srv.close(resolve)))
  const base = `http://127.0.0.1:${srv.address().port}`

  const watchRes = await fetch(`${base}/v1/discover/watch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://rumble.com/v7rumble-hls-test.html' })
  })
  assert.equal(watchRes.status, 200)
  const watch = await watchRes.json()
  const q720 = watch.qualities.find(q => q.height === 720)
  const q360 = watch.qualities.find(q => q.height === 360)
  assert.ok(q720 && q360, 'registers both HLS qualities')

  // HEAD on ranged VOD playlist reports full virtual MPEG-TS length
  const head = await fetch(`${base}${q720.streamUrl}`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'video/mp2t')
  assert.equal(Number(head.headers.get('content-length')), 752)

  // Cross-segment Range spans end of seg0 and start of seg1 seamlessly
  const span = await fetch(`${base}${q720.streamUrl}`, { headers: { Range: 'bytes=188-563' } })
  assert.equal(span.status, 206)
  assert.equal(span.headers.get('content-range'), 'bytes 188-563/752')
  const spanBuf = b4a.from(await span.arrayBuffer())
  assert.equal(spanBuf.length, 376)
  assert.equal(spanBuf[0], 0x47, 'first packet sync from seg0')
  assert.equal(spanBuf[1], 0x41, 'payload byte from seg0')
  assert.equal(spanBuf[188], 0x47, 'second packet sync from seg1')
  assert.equal(spanBuf[189], 0x42, 'payload byte from seg1')

  // Unbounded playlist streams concatenated segments
  const unb = await fetch(`${base}${q360.streamUrl}`)
  assert.equal(unb.status, 200)
  assert.equal(unb.headers.get('content-type'), 'video/mp2t')
  const unbBuf = b4a.from(await unb.arrayBuffer())
  assert.equal(unbBuf.length, 752)
  assert.equal(unbBuf[1], 0x41)
  assert.equal(unbBuf[377], 0x42)
})

test('YouTube watch rejects isAutoDubbed/.10 audio tracks, avoids DRC duplicates, and exposes 60fps VP9 (itag 303)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-yt-autodub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const vWebm = makeMiniWebm('V_VP9', 21, 0x22)
  const autoDubAudio = makeMiniWebm('A_OPUS', 22, 0x44)
  const drcAudio = makeMiniWebm('A_OPUS', 23, 0x55)
  const origAudio = makeMiniWebm('A_OPUS', 24, 0x88)

  const upstream = http.createServer((req, res) => {
    let src = origAudio.full
    if (req.url === '/v303.webm') src = vWebm.full
    else if (req.url === '/a-ar-autodub.webm') src = autoDubAudio.full
    else if (req.url === '/a-en-drc.webm') src = drcAudio.full
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
    if (m) {
      const s = Number(m[1])
      const e = Math.min(src.byteLength - 1, Number(m[2]))
      res.writeHead(206, { 'content-type': 'video/webm', 'content-range': `bytes ${s}-${e}/${src.byteLength}`, 'content-length': String(e - s + 1) })
      res.end(src.subarray(s, e + 1))
      return
    }
    res.writeHead(200, { 'content-type': 'video/webm', 'content-length': String(src.byteLength) })
    res.end(src)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => upstream.close(resolve)))
  const upBase = `http://127.0.0.1:${upstream.address().port}`

  const fetchBytes = async url => {
    if (url.includes('/youtubei/v1/player')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: 'zZpzJ1TN5z8', title: '60fps Pickleball', author: 'Coach', lengthSeconds: '653' },
          streamingData: {
            adaptiveFormats: [
              { itag: 303, width: 1920, height: 1080, fps: 60, url: `${upBase}/v303.webm`, contentLength: String(vWebm.full.byteLength), indexRange: { start: '10', end: String(vWebm.indexEnd) }, mimeType: 'video/webm; codecs="vp9"' },
              { itag: 251, bitrate: 165000, url: `${upBase}/a-ar-autodub.webm`, contentLength: String(autoDubAudio.full.byteLength), indexRange: { start: '10', end: String(autoDubAudio.indexEnd) }, mimeType: 'audio/webm; codecs="opus"', audioTrack: { id: 'ar.10', displayName: 'Arabic', audioIsDefault: false, isAutoDubbed: true } },
              { itag: 251, bitrate: 146362, url: `${upBase}/a-en-drc.webm`, contentLength: String(drcAudio.full.byteLength), indexRange: { start: '10', end: String(drcAudio.indexEnd) }, mimeType: 'audio/webm; codecs="opus"', isDrc: true, audioTrack: { id: 'en-US.4', displayName: 'English (US) original', audioIsDefault: true } },
              { itag: 251, bitrate: 146357, url: `${upBase}/a-en-orig.webm`, contentLength: String(origAudio.full.byteLength), indexRange: { start: '10', end: String(origAudio.indexEnd) }, mimeType: 'audio/webm; codecs="opus"', audioTrack: { id: 'en-US.4', displayName: 'English (US) original', audioIsDefault: true } }
            ]
          }
        }))
      }
    }
    if (url.includes('/youtubei/v1/next')) return { status: 200, headers: { 'content-type': 'application/json' }, body: b4a.from('{}') }
    return { status: 404, headers: {}, body: b4a.from('') }
  }

  const discover = createDiscover({ storage: dir, fetchBytes, allowPrivateUrls: true })
  const srv = createApi({ node: null, discover, fallbackStatus: { peers: 0 } })
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => srv.close(resolve)))
  const base = `http://127.0.0.1:${srv.address().port}`

  const ytRes = await fetch(`${base}/v1/discover/watch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=zZpzJ1TN5z8' })
  })
  assert.equal(ytRes.status, 200)
  const yt = await ytRes.json()
  assert.equal(yt.selectedQuality, '1080p')
  assert.ok(yt.qualities.some(q => q.id === '1080p' && q.label === '1080p60' && q.codec === 'vp9+opus'), 'exposes 1080p60 VP9')

  const head = await fetch(`${base}${yt.streamUrl}`, { method: 'HEAD' })
  const totalLen = Number(head.headers.get('content-length'))
  const stream = await fetch(`${base}${yt.streamUrl}`, { headers: { range: `bytes=0-${totalLen - 1}` } })
  const muxed = b4a.from(await stream.arrayBuffer())
  assert.ok(muxed.includes(b4a.from([0x82, 0x00, 0x00, 0x80, 0x88])), 'uses non-DRC original English audio payload (0x88)')
  assert.ok(!muxed.includes(b4a.from([0x82, 0x00, 0x00, 0x80, 0x44])), 'does not pick auto-dubbed Arabic payload (0x44)')
  assert.ok(!muxed.includes(b4a.from([0x82, 0x00, 0x00, 0x80, 0x55])), 'does not pick DRC duplicate over standard original (0x55)')
})
