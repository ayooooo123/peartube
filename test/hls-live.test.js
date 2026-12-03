import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import b4a from 'b4a'
import { createHlsTsSession, parseHlsTsSegments } from '../src/hls-ts.js'

function makeTsPacket(marker) {
  const pkt = b4a.alloc(188, marker)
  pkt[0] = 0x47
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
