import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import b4a from 'b4a'
import { createHlsTsSession, parseHlsTsSegments } from '../src/hls-ts.js'
import { createDiscoverVideo } from '../src/discover-video.js'

const TS_MOD = 1n << 33n
const TS_MASK = TS_MOD - 1n

function readPts33(pkt, off) {
  return (
    (BigInt((pkt[off] >> 1) & 0x07) << 30n) |
    (BigInt(pkt[off + 1]) << 22n) |
    (BigInt((pkt[off + 2] >> 1) & 0x7f) << 15n) |
    (BigInt(pkt[off + 3]) << 7n) |
    BigInt((pkt[off + 4] >> 1) & 0x7f)
  )
}

function writePts33(pkt, off, val) {
  const v = val & TS_MASK
  const prefix = pkt[off] & 0xf0
  pkt[off] = prefix | (Number((v >> 30n) & 0x07n) << 1) | 0x01
  pkt[off + 1] = Number((v >> 22n) & 0xffn)
  pkt[off + 2] = (Number((v >> 15n) & 0x7fn) << 1) | 0x01
  pkt[off + 3] = Number((v >> 7n) & 0xffn)
  pkt[off + 4] = (Number(v & 0x7fn) << 1) | 0x01
}

function readPcr33(pkt, off) {
  return (
    (BigInt(pkt[off]) << 25n) |
    (BigInt(pkt[off + 1]) << 17n) |
    (BigInt(pkt[off + 2]) << 9n) |
    (BigInt(pkt[off + 3]) << 1n) |
    BigInt((pkt[off + 4] >> 7) & 0x01)
  )
}

function writePcr33(pkt, off, val) {
  const v = val & TS_MASK
  pkt[off] = Number((v >> 25n) & 0xffn)
  pkt[off + 1] = Number((v >> 17n) & 0xffn)
  pkt[off + 2] = Number((v >> 9n) & 0xffn)
  pkt[off + 3] = Number((v >> 1n) & 0xffn)
  pkt[off + 4] = (Number(v & 0x01n) << 7) | (pkt[off + 4] & 0x7f)
}

function makeTsPacket(marker) {
  const pkt = b4a.alloc(188, marker)
  pkt[0] = 0x47
  return pkt
}

function makeTimedTsPacket({ pid, streamId, pts, dts = null, pcr = null }) {
  const pkt = b4a.alloc(188, 0xff)
  pkt[0] = 0x47
  pkt[1] = 0x40 | ((pid >> 8) & 0x1f)
  pkt[2] = pid & 0xff
  const hasPcr = pcr !== null
  pkt[3] = hasPcr ? 0x30 : 0x10
  let off = 4
  if (hasPcr) {
    pkt[off] = 7
    pkt[off + 1] = 0x10
    pkt[off + 6] = 0x7e
    pkt[off + 7] = 0x00
    writePcr33(pkt, off + 2, pcr)
    off += 8
  }
  pkt[off] = 0x00
  pkt[off + 1] = 0x00
  pkt[off + 2] = 0x01
  pkt[off + 3] = streamId
  pkt[off + 4] = 0x00
  pkt[off + 5] = 0x00
  pkt[off + 6] = 0x80
  if (dts !== null) {
    pkt[off + 7] = 0xc0
    pkt[off + 8] = 10
    pkt[off + 9] = 0x31
    writePts33(pkt, off + 9, pts)
    pkt[off + 14] = 0x11
    writePts33(pkt, off + 14, dts)
  } else {
    pkt[off + 7] = 0x80
    pkt[off + 8] = 5
    pkt[off + 9] = 0x21
    writePts33(pkt, off + 9, pts)
  }
  return pkt
}

test('parseHlsTsSegments classifies live sliding-window playlists vs VOD playlists', () => {
  const liveM3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:100',
    '#EXTINF:2.0,',
    'seg100.ts',
    '#EXTINF:2.0,',
    'seg101.ts'
  ].join('\n')
  const live = parseHlsTsSegments('http://example.invalid/live.m3u8', liveM3u8)
  assert.equal(live.isLive, true)
  assert.equal(live.mediaSequence, 100)
  assert.equal(live.targetDuration, 2)
  assert.equal(live.segments[0].mediaSequence, 100)
  assert.equal(live.segments[1].mediaSequence, 101)

  const vodM3u8 = `${liveM3u8}\n#EXT-X-ENDLIST\n`
  const vod = parseHlsTsSegments('http://example.invalid/vod.m3u8', vodM3u8)
  assert.equal(vod.isLive, false)
})

test('createHlsTsSession tails live sliding-window HLS from live edge and polls new segments until ENDLIST', async (t) => {
  let playlistHits = 0
  const requestedSegs = []
  const segPayloads = new Map([
    ['/seg100.ts', makeTsPacket(0x10)],
    ['/seg101.ts', makeTsPacket(0x11)],
    ['/seg102.ts', makeTsPacket(0x12)],
    ['/seg103.ts', makeTsPacket(0x13)],
    ['/seg104.ts', makeTsPacket(0x14)],
    ['/seg105.ts', makeTsPacket(0x15)],
    ['/seg106.ts', makeTsPacket(0x16)]
  ])

  const cdn = http.createServer((req, res) => {
    if (req.url === '/live.m3u8') {
      playlistHits += 1
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:1']
      if (playlistHits === 1) {
        lines.push(
          '#EXT-X-MEDIA-SEQUENCE:100',
          '#EXTINF:1.0,',
          '/seg100.ts',
          '#EXTINF:1.0,',
          '/seg101.ts',
          '#EXTINF:1.0,',
          '/seg102.ts',
          '#EXTINF:1.0,',
          '/seg103.ts',
          '#EXTINF:1.0,',
          '/seg104.ts'
        )
      } else if (playlistHits === 2) {
        lines.push(
          '#EXT-X-MEDIA-SEQUENCE:103',
          '#EXTINF:1.0,',
          '/seg103.ts',
          '#EXTINF:1.0,',
          '/seg104.ts',
          '#EXTINF:1.0,',
          '/seg105.ts'
        )
      } else {
        lines.push(
          '#EXT-X-MEDIA-SEQUENCE:104',
          '#EXTINF:1.0,',
          '/seg104.ts',
          '#EXTINF:1.0,',
          '/seg105.ts',
          '#EXTINF:1.0,',
          '/seg106.ts',
          '#EXT-X-ENDLIST'
        )
      }
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(lines.join('\n'))
      return
    }
    const payload = segPayloads.get(req.url)
    if (!payload) {
      res.writeHead(404)
      res.end()
      return
    }
    requestedSegs.push(req.url)
    res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(payload.length) })
    res.end(payload)
  })
  await new Promise((resolve) => cdn.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => cdn.close(resolve)))
  const cdnBase = `http://127.0.0.1:${cdn.address().port}`

  const session = await createHlsTsSession({
    playlistUrl: `${cdnBase}/live.m3u8`,
    allowPrivate: true
  })

  const proxy = http.createServer((req, res) => {
    session.serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => proxy.close(resolve)))
  const proxyBase = `http://127.0.0.1:${proxy.address().port}`

  const res = await fetch(`${proxyBase}/stream`)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'video/mp2t')
  const body = b4a.from(await res.arrayBuffer())

  assert.deepEqual(requestedSegs, [
    '/seg102.ts',
    '/seg103.ts',
    '/seg104.ts',
    '/seg105.ts',
    '/seg106.ts'
  ])
  assert.equal(body.length, 5 * 188)
  assert.equal(body[1], 0x12)
  assert.equal(body[188 + 1], 0x13)
  assert.equal(body[2 * 188 + 1], 0x14)
  assert.equal(body[3 * 188 + 1], 0x15)
  assert.equal(body[4 * 188 + 1], 0x16)
})

test('createHlsTsSession rebases 33-bit wrap, unaligned chunks, and EXT-X-DISCONTINUITY on live streams', async (t) => {
  const nearWrap = TS_MOD - 10_000n
  const seg0 = b4a.concat([
    makeTimedTsPacket({
      pid: 0x100,
      streamId: 0xe0,
      pcr: nearWrap,
      dts: nearWrap,
      pts: (nearWrap + 3_000n) & TS_MASK
    }),
    makeTimedTsPacket({
      pid: 0x101,
      streamId: 0xc0,
      pts: (nearWrap + 20_000n) & TS_MASK
    })
  ])
  const seg1 = makeTimedTsPacket({
    pid: 0x100,
    streamId: 0xe0,
    pcr: 90_000n,
    pts: 93_000n
  })

  let playlistHits = 0
  const cdn = http.createServer((req, res) => {
    if (req.url === '/wrap.m3u8') {
      playlistHits += 1
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:1']
      if (playlistHits === 1) {
        lines.push('#EXT-X-MEDIA-SEQUENCE:1', '#EXTINF:1.0,', '/seg0.ts')
      } else {
        lines.push(
          '#EXT-X-MEDIA-SEQUENCE:1',
          '#EXTINF:1.0,',
          '/seg0.ts',
          '#EXT-X-DISCONTINUITY',
          '#EXTINF:1.0,',
          '/seg1.ts',
          '#EXT-X-ENDLIST'
        )
      }
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(lines.join('\n'))
      return
    }
    const payload = req.url === '/seg0.ts' ? seg0 : req.url === '/seg1.ts' ? seg1 : null
    if (!payload) {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'video/mp2t' })
    for (let i = 0; i < payload.length; i += 73) {
      res.write(payload.subarray(i, Math.min(payload.length, i + 73)))
    }
    res.end()
  })
  await new Promise((resolve) => cdn.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => cdn.close(resolve)))
  const cdnBase = `http://127.0.0.1:${cdn.address().port}`

  const session = await createHlsTsSession({
    playlistUrl: `${cdnBase}/wrap.m3u8`,
    allowPrivate: true
  })

  const proxy = http.createServer((req, res) => {
    session.serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => proxy.close(resolve)))
  const proxyBase = `http://127.0.0.1:${proxy.address().port}`

  const res = await fetch(`${proxyBase}/stream`)
  assert.equal(res.status, 200)
  const body = b4a.from(await res.arrayBuffer())
  assert.equal(body.length, 3 * 188)
  assert.equal(readPcr33(body, 6), 0n)
  assert.equal(readPts33(body, 12 + 9), 3_000n)
  assert.equal(readPts33(body, 12 + 14), 0n)
  assert.equal(readPts33(body, 188 + 4 + 9), 20_000n)
  assert.equal(readPcr33(body, 2 * 188 + 6), 20_000n + 3_000n)
  assert.equal(readPts33(body, 2 * 188 + 12 + 9), 20_000n + 6_000n)
})

test('createHlsTsSession refreshes live edge on reconnect and rebases multi-hour TS timestamps', async (t) => {
  const base = 4_515_119_910n
  let playlistHits = 0
  const requestedSegs = []
  const mkSeg = (seq, offsetTicks) =>
    b4a.concat([
      makeTimedTsPacket({
        pid: 0x100,
        streamId: 0xe0,
        pcr: base + offsetTicks,
        dts: base + offsetTicks,
        pts: base + offsetTicks + 6_030n
      }),
      makeTimedTsPacket({
        pid: 0x101,
        streamId: 0xc0,
        pts: base + offsetTicks + 270n
      }),
      makeTsPacket(seq & 0xff)
    ])

  const cdn = http.createServer((req, res) => {
    if (req.url === '/live.m3u8') {
      playlistHits += 1
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:1']
      if (playlistHits === 1) {
        lines.push(
          '#EXT-X-MEDIA-SEQUENCE:200',
          '#EXTINF:1.0,',
          '/seg200.ts',
          '#EXTINF:1.0,',
          '/seg201.ts'
        )
      } else {
        lines.push(
          '#EXT-X-MEDIA-SEQUENCE:205',
          '#EXTINF:1.0,',
          '/seg205.ts',
          '#EXTINF:1.0,',
          '/seg206.ts',
          '#EXT-X-ENDLIST'
        )
      }
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(lines.join('\n'))
      return
    }
    const m = /^\/seg(\d+)\.ts$/.exec(req.url)
    if (!m) {
      res.writeHead(404)
      res.end()
      return
    }
    const seq = Number(m[1])
    requestedSegs.push(req.url)
    const buf = mkSeg(seq, BigInt(seq - 200) * 90_000n)
    res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(buf.length) })
    res.end(buf)
  })
  await new Promise((resolve) => cdn.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => cdn.close(resolve)))
  const cdnBase = `http://127.0.0.1:${cdn.address().port}`

  const session = await createHlsTsSession({
    playlistUrl: `${cdnBase}/live.m3u8`,
    allowPrivate: true
  })

  const proxy = http.createServer((req, res) => {
    session.serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => proxy.close(resolve)))
  const proxyBase = `http://127.0.0.1:${proxy.address().port}`

  const ac = new AbortController()
  const probeRes = await fetch(`${proxyBase}/stream`, {
    headers: { range: 'bytes=0-' },
    signal: ac.signal
  })
  assert.equal(probeRes.status, 200)
  assert.equal(probeRes.headers.get('cache-control'), 'no-store')
  ac.abort()

  const liveRes = await fetch(`${proxyBase}/stream`)
  assert.equal(liveRes.status, 200)
  const body = b4a.from(await liveRes.arrayBuffer())
  assert.ok(requestedSegs.includes('/seg205.ts') && requestedSegs.includes('/seg206.ts'))
  assert.equal(readPcr33(body, 6), 0n, 'first live PCR rebased to 0')
  assert.equal(readPts33(body, 12 + 9), 6_030n, 'video PTS preserves exact B-frame offset')
  assert.equal(readPts33(body, 188 + 4 + 9), 270n, 'audio PTS preserves exact A/V sync offset')
})

test('discover: direct Rumble fallback resolves live HLS-only embedJS payloads into playable hls-ts streams', async (t) => {
  const base = 4_515_119_910n
  const segBuf = b4a.concat([
    makeTimedTsPacket({ pid: 0x100, streamId: 0xe0, pcr: base, dts: base, pts: base + 6_030n }),
    makeTimedTsPacket({ pid: 0x101, streamId: 0xc0, pts: base + 270n })
  ])
  let origin = ''
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, origin)
    if (u.pathname === '/api/Media/oembed.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          title: 'Rumble Live Show',
          author_name: 'LiveHost',
          html: `<iframe src="${origin}/embed/v7live99/"></iframe>`
        })
      )
      return
    }
    if (u.pathname === '/embedJS/u3/') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          title: 'Rumble Live Show',
          live: 2,
          duration: 0,
          author: { name: 'LiveHost', url: `${origin}/c/LiveHost` },
          u: { hls: { url: `${origin}/live-hls/playlist.m3u8`, meta: { live: true } } },
          ua: {
            mp4: [],
            hls: {
              720: { url: `${origin}/live-hls/playlist-720p.m3u8`, meta: { w: 1280, h: 720 } },
              1081: { url: `${origin}/live-hls/playlist-1080p.m3u8`, meta: { w: 1920, h: 1080 } },
              auto: { url: `${origin}/live-hls/playlist.m3u8`, meta: { live: true } }
            }
          }
        })
      )
      return
    }
    if (u.pathname === '/live-hls/playlist-1080p.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(
        [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
          `${origin}/live-hls/chunklist_1080p.m3u8`
        ].join('\n')
      )
      return
    }
    if (u.pathname === '/live-hls/chunklist_1080p.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
      res.end(
        [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-TARGETDURATION:2',
          '#EXT-X-MEDIA-SEQUENCE:500',
          '#EXTINF:2.0,',
          'media_500.ts',
          '#EXT-X-ENDLIST'
        ].join('\n')
      )
      return
    }
    if (u.pathname === '/live-hls/media_500.ts') {
      res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(segBuf.length) })
      res.end(segBuf)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  origin = `http://127.0.0.1:${srv.address().port}`

  const fetchBytes = async (url, opts = {}) => {
    const r = await fetch(url, { method: opts.method || 'GET', headers: opts.headers })
    const body = b4a.from(await r.arrayBuffer())
    return { status: r.status, headers: Object.fromEntries(r.headers.entries()), body }
  }
  const dv = createDiscoverVideo({
    fetchBytes,
    ubitInfo: null,
    rumbleSiteOrigin: origin,
    allowPrivateUrls: true
  })

  let watched = null
  let watchErr = null
  try {
    watched = await dv.watch({ url: `${origin}/v7livepage-show.html`, source: 'rumble' })
  } catch (err) {
    watchErr = err
  }
  assert.equal(
    watchErr,
    null,
    `direct Rumble live watch should succeed: ${watchErr?.message || ''}`
  )
  assert.equal(watched.isLive, true)
  assert.equal(watched.selectedQuality, '1080p')
  assert.equal(watched.qualities.length, 2)
  assert.equal(watched.qualities[0].codec, 'mpegts')

  const token = watched.streamUrl.split('/').pop()
  const desc = dv.describeStreamToken(token)
  assert.equal(desc.hls, true)
  assert.equal(desc.container, 'ts')
})
