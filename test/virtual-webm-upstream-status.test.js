import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import b4a from 'b4a'
import {
  createVirtualWebmSession,
  encodeId,
  encodeUint,
  encodeVintSize
} from '../src/virtual-webm.js'

function mkElem(id, payload) {
  return b4a.concat([encodeId(id), encodeVintSize(payload.byteLength), payload])
}

// One track, one SimpleBlock per cluster, Cues that point at every cluster.
function makeSyntheticWebm({ codecId, trackUid, clusters }) {
  const ebml = mkElem(
    0x1a45dfa3,
    b4a.concat([mkElem(0x4286, encodeUint(1)), mkElem(0x4282, b4a.from('webm', 'ascii'))])
  )
  const info = mkElem(0x1549a966, mkElem(0x2ad7b1, encodeUint(1_000_000)))
  const trackEntry = mkElem(
    0xae,
    b4a.concat([
      mkElem(0xd7, encodeUint(1)),
      mkElem(0x73c5, encodeUint(trackUid)),
      mkElem(0x86, b4a.from(codecId, 'ascii'))
    ])
  )
  const tracks = mkElem(0x1654ae6b, trackEntry)
  const clusterBufs = clusters.map(({ time, payloadByte }) =>
    mkElem(
      0x1f43b675,
      b4a.concat([
        mkElem(0xe7, encodeUint(time)),
        mkElem(0xa3, b4a.from([0x81, 0x00, 0x00, 0x80, payloadByte, payloadByte]))
      ])
    )
  )
  let cuesLen = 32
  let cuesBuf = null
  for (let pass = 0; pass < 4 && !cuesBuf; pass++) {
    let rel = info.byteLength + tracks.byteLength + cuesLen
    const points = clusters.map(({ time }, i) => {
      const point = mkElem(
        0xbb,
        b4a.concat([
          mkElem(0xb3, encodeUint(time)),
          mkElem(0xb7, b4a.concat([mkElem(0xf7, encodeUint(1)), mkElem(0xf1, encodeUint(rel))]))
        ])
      )
      rel += clusterBufs[i].byteLength
      return point
    })
    const next = mkElem(0x1c53bb6b, b4a.concat(points))
    if (next.byteLength === cuesLen) cuesBuf = next
    cuesLen = next.byteLength
  }
  const segBody = b4a.concat([info, tracks, cuesBuf, ...clusterBufs])
  const seg = b4a.concat([encodeId(0x18538067), encodeVintSize(segBody.byteLength, 8), segBody])
  const full = b4a.concat([ebml, seg])
  const indexEnd =
    ebml.byteLength + 4 + 8 + info.byteLength + tracks.byteLength + cuesBuf.byteLength - 1
  return { full, indexEnd }
}

const video = makeSyntheticWebm({
  codecId: 'V_VP9',
  trackUid: 2001,
  clusters: [
    { time: 0, payloadByte: 0x33 },
    { time: 5000, payloadByte: 0x44 }
  ]
})
const audio = makeSyntheticWebm({
  codecId: 'A_OPUS',
  trackUid: 2002,
  clusters: [
    { time: 0, payloadByte: 0xcc },
    { time: 5000, payloadByte: 0xdd }
  ]
})

// Serves byte ranges of both files, except video media ranges, which go to `failMedia`.
async function startUpstream(t, failMedia) {
  const upstream = http.createServer((req, res) => {
    const isVideo = req.url.startsWith('/video')
    const src = isVideo ? video : audio
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
    const s = m ? Number(m[1]) : 0
    const e = m ? Math.min(src.full.byteLength - 1, Number(m[2])) : src.full.byteLength - 1
    if (isVideo && s > video.indexEnd) return failMedia(req, res)
    const slice = src.full.subarray(s, e + 1)
    res.writeHead(206, {
      'content-type': 'video/webm',
      'content-range': `bytes ${s}-${e}/${src.full.byteLength}`,
      'content-length': String(slice.byteLength)
    })
    res.end(slice)
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  return `http://127.0.0.1:${upstream.address().port}`
}

async function startLoopback(t, session) {
  const loopback = http.createServer((req, res) => session.serve(req, res))
  await new Promise((resolve) => loopback.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => loopback.close(resolve)))
  return `http://127.0.0.1:${loopback.address().port}/stream`
}

// What a player sees for one range: a status and body, or a transport error when no response came.
async function rangeAnswer(url, range) {
  try {
    const res = await fetch(url, { headers: { range } })
    return { status: res.status, type: res.headers.get('content-type'), body: await res.text() }
  } catch (err) {
    return { status: null, error: String(err?.cause?.code || err?.message || err) }
  }
}

test('a range the upstream refuses answers with that status instead of a closed connection', async (t) => {
  let refreshCount = 0
  // Like googlevideo past the first minute: init and cues load, media is refused, fresh URL or not.
  const upBase = await startUpstream(t, (req, res) => {
    res.writeHead(403, { 'content-length': '0' })
    res.end()
  })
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
      return {
        videoUrl: `${upBase}/video.webm?fresh=1`,
        audioUrl: `${upBase}/audio.webm?fresh=1`
      }
    }
  })
  const url = await startLoopback(t, session)

  const header = await rangeAnswer(url, 'bytes=0-15')
  assert.equal(header.status, 206)

  const firstVideo = session.layout.segments.find((seg) => seg.kind === 'video')
  const media = await rangeAnswer(url, `bytes=${firstVideo.virtStart}-`)
  assert.equal(media.status, 403, `expected HTTP 403, got ${media.error || media.status}`)
  assert.equal(media.type, 'application/json')
  assert.match(JSON.parse(media.body).error, /HTTP 403/)
  assert.equal(refreshCount, 1)
})

test('a range whose upstream connection keeps failing answers 502 instead of a closed connection', async (t) => {
  const upBase = await startUpstream(t, (req) => req.socket.destroy())
  const session = await createVirtualWebmSession({
    videoUrl: `${upBase}/video.webm`,
    videoSize: video.full.byteLength,
    videoIndexEnd: video.indexEnd,
    audioUrl: `${upBase}/audio.webm`,
    audioSize: audio.full.byteLength,
    audioIndexEnd: audio.indexEnd,
    allowPrivate: true
  })
  const url = await startLoopback(t, session)

  const firstVideo = session.layout.segments.find((seg) => seg.kind === 'video')
  const media = await rangeAnswer(url, `bytes=${firstVideo.virtStart}-`)
  assert.equal(media.status, 502, `expected HTTP 502, got ${media.error || media.status}`)
  assert.equal(media.type, 'application/json')
})

test('a range whose upstream ignores Range answers 502 instead of a 200', async (t) => {
  // A server without range support answers 200 with the whole file. 200 is no error status, and
  // passed on it would tell the player that the range worked.
  const upBase = await startUpstream(t, (req, res) => {
    res.writeHead(200, {
      'content-type': 'video/webm',
      'content-length': String(video.full.byteLength)
    })
    res.end(video.full)
  })
  const session = await createVirtualWebmSession({
    videoUrl: `${upBase}/video.webm`,
    videoSize: video.full.byteLength,
    videoIndexEnd: video.indexEnd,
    audioUrl: `${upBase}/audio.webm`,
    audioSize: audio.full.byteLength,
    audioIndexEnd: audio.indexEnd,
    allowPrivate: true
  })
  const url = await startLoopback(t, session)

  const firstVideo = session.layout.segments.find((seg) => seg.kind === 'video')
  const media = await rangeAnswer(url, `bytes=${firstVideo.virtStart}-`)
  assert.equal(media.status, 502, `expected HTTP 502, got ${media.error || media.status}`)
  assert.equal(media.type, 'application/json')
  assert.match(JSON.parse(media.body).error, /HTTP 200/)
})
