import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import b4a from 'b4a'
import * as virtualWebm from '../src/virtual-webm.js'
import {
  buildVirtualWebmLayout,
  createVirtualWebmSession,
  encodeId,
  encodeUint,
  encodeVintSize,
  parseWebmInitAndCues,
  patchAudioClusterTrackNumber,
  readEbmlId,
  readEbmlSize
} from '../src/virtual-webm.js'

function mkElem (id, payload) {
  return b4a.concat([encodeId(id), encodeVintSize(payload.byteLength), payload])
}

function makeSyntheticWebm ({ codecId, trackUid, clusters }) {
  const ebml = mkElem(0x1a45dfa3, b4a.concat([
    mkElem(0x4286, encodeUint(1)),
    mkElem(0x4282, b4a.from('webm', 'ascii'))
  ]))
  const info = mkElem(0x1549a966, mkElem(0x2ad7b1, encodeUint(1_000_000)))
  const trackEntry = mkElem(0xae, b4a.concat([
    mkElem(0xd7, encodeUint(1)),
    mkElem(0x73c5, encodeUint(trackUid)),
    mkElem(0x86, b4a.from(codecId, 'ascii'))
  ]))
  const tracks = mkElem(0x1654ae6b, trackEntry)

  const clusterBufs = clusters.map(({ time, payloadByte }) => {
    const simpleBlock = mkElem(0xa3, b4a.from([0x81, 0x00, 0x00, 0x80, payloadByte, payloadByte]))
    return mkElem(0x1f43b675, b4a.concat([
      mkElem(0xe7, encodeUint(time)),
      simpleBlock
    ]))
  })

  // Converge Cues length
  let cuesLen = 32
  let cuesBuf = null
  for (let pass = 0; pass < 4; pass++) {
    let rel = info.byteLength + tracks.byteLength + cuesLen
    const pts = []
    for (let i = 0; i < clusters.length; i++) {
      pts.push(mkElem(0xbb, b4a.concat([
        mkElem(0xb3, encodeUint(clusters[i].time)),
        mkElem(0xb7, b4a.concat([
          mkElem(0xf7, encodeUint(1)),
          mkElem(0xf1, encodeUint(rel))
        ]))
      ])))
      rel += clusterBufs[i].byteLength
    }
    const next = mkElem(0x1c53bb6b, b4a.concat(pts))
    if (next.byteLength === cuesLen) { cuesBuf = next; break }
    cuesLen = next.byteLength
  }

  const segBody = b4a.concat([info, tracks, cuesBuf, ...clusterBufs])
  const seg = b4a.concat([encodeId(0x18538067), encodeVintSize(segBody.byteLength, 8), segBody])
  const full = b4a.concat([ebml, seg])
  const indexEnd = ebml.byteLength + 4 + 8 + info.byteLength + tracks.byteLength + cuesBuf.byteLength - 1
  return { full, indexEnd }
}

test('patchAudioClusterTrackNumber rewrites SimpleBlock track 1 to track 2 without changing size', () => {
  const simpleBlock = mkElem(0xa3, b4a.from([0x81, 0x00, 0x05, 0x80, 0xaa, 0xbb]))
  const cluster = mkElem(0x1f43b675, b4a.concat([mkElem(0xe7, encodeUint(5000)), simpleBlock]))
  const patched = patchAudioClusterTrackNumber(cluster, 0x82)
  assert.equal(patched.byteLength, cluster.byteLength)
  // Find 0xa3 SimpleBlock payload first byte
  const idx = patched.indexOf(b4a.from([0x00, 0x05, 0x80, 0xaa, 0xbb]))
  assert.ok(idx > 0)
  assert.equal(patched[idx - 1], 0x82)
})

test('buildVirtualWebmLayout interleaves video + audio clusters, embeds chapters, and serves exact HTTP Range slices', async t => {
  const video = makeSyntheticWebm({
    codecId: 'V_VP9',
    trackUid: 1001,
    clusters: [
      { time: 0, payloadByte: 0x11 },
      { time: 5000, payloadByte: 0x22 }
    ]
  })
  const audio = makeSyntheticWebm({
    codecId: 'A_OPUS',
    trackUid: 1001,
    clusters: [
      { time: 0, payloadByte: 0xaa },
      { time: 5000, payloadByte: 0xbb }
    ]
  })

  const vParsed = parseWebmInitAndCues(video.full.subarray(0, video.indexEnd + 1), video.full.byteLength)
  const aParsed = parseWebmInitAndCues(audio.full.subarray(0, audio.indexEnd + 1), audio.full.byteLength)
  assert.equal(vParsed.clusters.length, 2)
  assert.equal(aParsed.clusters.length, 2)

  const layout = buildVirtualWebmLayout({
    videoParsed: vParsed,
    audioParsed: aParsed,
    chapters: [{ title: 'Intro', startSec: 0, endSec: 5 }]
  })
  assert.equal(layout.contentType, 'video/x-matroska')
  assert.equal(layout.segments.length, 4)
  // Audio comes before video at identical timestamp 0 and 5000
  assert.deepEqual(layout.segments.map(s => `${s.kind}@${s.time}`), ['audio@0', 'video@0', 'audio@5000', 'video@5000'])

  // Serve both synthetic files from a local range HTTP server
  const upstream = http.createServer((req, res) => {
    const src = req.url === '/video.webm' ? video.full : audio.full
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
    if (m) {
      const s = Number(m[1])
      const e = Math.min(src.byteLength - 1, Number(m[2]))
      res.writeHead(206, {
        'content-type': 'video/webm',
        'content-range': `bytes ${s}-${e}/${src.byteLength}`,
        'content-length': String(e - s + 1)
      })
      res.end(src.subarray(s, e + 1))
      return
    }
    res.writeHead(200, { 'content-length': String(src.byteLength) })
    res.end(src)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => upstream.close(resolve)))
  const upBase = `http://127.0.0.1:${upstream.address().port}`

  const session = await createVirtualWebmSession({
    videoUrl: `${upBase}/video.webm`,
    videoSize: video.full.byteLength,
    videoIndexEnd: video.indexEnd,
    audioUrl: `${upBase}/audio.webm`,
    audioSize: audio.full.byteLength,
    audioIndexEnd: audio.indexEnd,
    chapters: [{ title: 'Intro', startSec: 0, endSec: 5 }],
    allowPrivate: true
  })

  const proxy = http.createServer((req, res) => {
    session.serve(req, res, { 'access-control-allow-origin': '*' })
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => proxy.close(resolve)))
  const pUrl = `http://127.0.0.1:${proxy.address().port}/stream`

  // HEAD reports exact total size and matroska content type
  const headRes = await fetch(pUrl, { method: 'HEAD' })
  assert.equal(headRes.status, 200)
  assert.equal(Number(headRes.headers.get('content-length')), session.layout.totalBytes)
  assert.equal(headRes.headers.get('accept-ranges'), 'bytes')

  // Full download via two cross-boundary partial Range requests matches exact byte length
  const split = session.layout.headerBuf.byteLength + 7
  const r1 = await fetch(pUrl, { headers: { range: `bytes=0-${split - 1}` } })
  const r2 = await fetch(pUrl, { headers: { range: `bytes=${split}-${session.layout.totalBytes - 1}` } })
  assert.equal(r1.status, 206)
  assert.equal(r2.status, 206)
  const fullMuxed = b4a.concat([b4a.from(await r1.arrayBuffer()), b4a.from(await r2.arrayBuffer())])
  assert.equal(fullMuxed.byteLength, session.layout.totalBytes)

  // Verify EBML magic and Segment header + Track 1 (0x81) & Track 2 (0x82) blocks present
  const ebmlId = readEbmlId(fullMuxed, 0)
  assert.equal(ebmlId.id, 0x1a45dfa3)
  const ebmlSz = readEbmlSize(fullMuxed, ebmlId.len)
  const segId = readEbmlId(fullMuxed, ebmlId.len + ebmlSz.len + ebmlSz.size)
  assert.equal(segId.id, 0x18538067)
  assert.ok(fullMuxed.includes(b4a.from('V_VP9', 'ascii')))
  assert.ok(fullMuxed.includes(b4a.from('A_OPUS', 'ascii')))
  assert.ok(fullMuxed.includes(b4a.from('Intro', 'utf8')))
  // Video block still has Track 1 (0x81), audio block patched to Track 2 (0x82)
  assert.ok(fullMuxed.includes(b4a.from([0x81, 0x00, 0x00, 0x80, 0x11, 0x11])))
  assert.ok(fullMuxed.includes(b4a.from([0x82, 0x00, 0x00, 0x80, 0xaa, 0xaa])))
})

test('createVirtualWebmSession recovers from mid-slice upstream drop and 403 URL expiry via refresh', async t => {
  const video = makeSyntheticWebm({
    codecId: 'V_VP9',
    trackUid: 2001,
    clusters: [{ time: 0, payloadByte: 0x33 }, { time: 5000, payloadByte: 0x44 }]
  })
  const audio = makeSyntheticWebm({
    codecId: 'A_OPUS',
    trackUid: 2002,
    clusters: [{ time: 0, payloadByte: 0xcc }, { time: 5000, payloadByte: 0xdd }]
  })

  let videoExpired = false
  let videoDropOnce = true
  let refreshCount = 0

  const upstream = http.createServer((req, res) => {
    const isVideo = req.url.startsWith('/video')
    const isFresh = req.url.includes('fresh=1')
    if (isVideo && videoExpired && !isFresh) {
      res.writeHead(403, { 'content-length': '0' })
      res.end()
      return
    }
    const src = isVideo ? video.full : audio.full
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
    const s = m ? Number(m[1]) : 0
    const e = m ? Math.min(src.byteLength - 1, Number(m[2])) : src.byteLength - 1
    const slice = src.subarray(s, e + 1)
    if (isVideo && s > video.indexEnd && videoDropOnce) {
      videoDropOnce = false
      const half = Math.max(1, Math.floor(slice.byteLength / 2))
      res.writeHead(206, {
        'content-type': 'video/webm',
        'content-range': `bytes ${s}-${e}/${src.byteLength}`,
        'content-length': String(slice.byteLength)
      })
      res.write(slice.subarray(0, half))
      res.destroy()
      return
    }
    res.writeHead(206, {
      'content-type': 'video/webm',
      'content-range': `bytes ${s}-${e}/${src.byteLength}`,
      'content-length': String(slice.byteLength)
    })
    res.end(slice)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => upstream.close(resolve)))
  const upBase = `http://127.0.0.1:${upstream.address().port}`

  const session = await createVirtualWebmSession({
    videoUrl: `${upBase}/video.webm`,
    videoSize: video.full.byteLength,
    videoIndexEnd: video.indexEnd,
    audioUrl: `${upBase}/audio.webm`,
    audioSize: audio.full.byteLength,
    audioIndexEnd: audio.indexEnd,
    allowPrivate: true,
    onRefresh: async () => {
      refreshCount++
      return { videoUrl: `${upBase}/video.webm?fresh=1`, audioUrl: `${upBase}/audio.webm?fresh=1` }
    }
  })

  // Now expire the old video URL before playback starts reading clusters
  videoExpired = true

  const proxy = http.createServer((req, res) => session.serve(req, res))
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => proxy.close(resolve)))
  const pUrl = `http://127.0.0.1:${proxy.address().port}/stream`

  const fullRes = await fetch(pUrl, { headers: { range: `bytes=0-${session.layout.totalBytes - 1}` } })
  assert.equal(fullRes.status, 206)
  const buf = b4a.from(await fullRes.arrayBuffer())
  assert.equal(buf.byteLength, session.layout.totalBytes)
  assert.equal(refreshCount, 1)
  assert.equal(videoDropOnce, false)
  assert.ok(buf.includes(b4a.from([0x81, 0x00, 0x00, 0x80, 0x33, 0x33])))
  assert.ok(buf.includes(b4a.from([0x81, 0x00, 0x00, 0x80, 0x44, 0x44])))
  assert.ok(buf.includes(b4a.from([0x82, 0x00, 0x00, 0x80, 0xcc, 0xcc])))
})

test('buildVirtualWebmLayout aligns CuePoints to covering audio clusters and buildRangeRequestTarget uses query range for googlevideo', () => {
  const video = makeSyntheticWebm({
    codecId: 'V_VP9',
    trackUid: 3001,
    clusters: [
      { time: 0, payloadByte: 0x11 },
      { time: 5000, payloadByte: 0x22 },
      { time: 10000, payloadByte: 0x33 },
      { time: 15000, payloadByte: 0x44 }
    ]
  })
  const audio = makeSyntheticWebm({
    codecId: 'A_OPUS',
    trackUid: 3002,
    clusters: [
      { time: 0, payloadByte: 0xaa },
      { time: 10000, payloadByte: 0xbb }
    ]
  })
  const layout = buildVirtualWebmLayout({
    videoParsed: parseWebmInitAndCues(video.full.subarray(0, video.indexEnd + 1), video.full.byteLength),
    audioParsed: parseWebmInitAndCues(audio.full.subarray(0, audio.indexEnd + 1), audio.full.byteLength)
  })
  const parsedOut = parseWebmInitAndCues(layout.headerBuf, layout.totalBytes)
  const audio0 = layout.segments.find(s => s.kind === 'audio' && s.time === 0)
  const audio10 = layout.segments.find(s => s.kind === 'audio' && s.time === 10000)
  // Cues at 0 and 5000 land on audio@0; cues at 10000 and 15000 land on audio@10000 (never skipping covering audio)
  assert.equal(parsedOut.clusters[0].start, audio0.virtStart)
  assert.equal(parsedOut.clusters[1].start, audio10.virtStart)

  assert.equal(typeof virtualWebm.buildRangeRequestTarget, 'function')
  const gv = virtualWebm.buildRangeRequestTarget('https://rr3---sn-ab5l6nzy.googlevideo.com/videoplayback?expire=999&itag=248', 1024, 4095)
  assert.equal(gv.useQueryRange, true)
  assert.ok(gv.url.includes('range=1024-4095'))
  const local = virtualWebm.buildRangeRequestTarget('http://127.0.0.1:8174/video.webm', 1024, 4095)
  assert.equal(local.useQueryRange, false)
  assert.equal(local.url, 'http://127.0.0.1:8174/video.webm')
})
