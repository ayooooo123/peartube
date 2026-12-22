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

// One track with a cluster at 0 s and a late cluster at 90 s, plus Cues for both.
function makeWebm({ codecId, trackUid, payloadByte }) {
  const ebml = mkElem(
    0x1a45dfa3,
    b4a.concat([mkElem(0x4286, encodeUint(1)), mkElem(0x4282, b4a.from('webm', 'ascii'))])
  )
  const info = mkElem(0x1549a966, mkElem(0x2ad7b1, encodeUint(1_000_000)))
  const tracks = mkElem(
    0x1654ae6b,
    mkElem(
      0xae,
      b4a.concat([
        mkElem(0xd7, encodeUint(1)),
        mkElem(0x73c5, encodeUint(trackUid)),
        mkElem(0x86, b4a.from(codecId, 'ascii'))
      ])
    )
  )
  const times = [0, 90_000]
  const clusters = times.map((time, i) =>
    mkElem(
      0x1f43b675,
      b4a.concat([
        mkElem(0xe7, encodeUint(time)),
        mkElem(0xa3, b4a.from([0x81, 0x00, 0x00, 0x80, payloadByte + i, payloadByte + i]))
      ])
    )
  )
  let cues = null
  for (let cuesLen = 32, pass = 0; pass < 4; pass++) {
    let rel = info.byteLength + tracks.byteLength + cuesLen
    const points = times.map((time, i) => {
      const point = mkElem(
        0xbb,
        b4a.concat([
          mkElem(0xb3, encodeUint(time)),
          mkElem(0xb7, b4a.concat([mkElem(0xf7, encodeUint(1)), mkElem(0xf1, encodeUint(rel))]))
        ])
      )
      rel += clusters[i].byteLength
      return point
    })
    cues = mkElem(0x1c53bb6b, b4a.concat(points))
    if (cues.byteLength === cuesLen) break
    cuesLen = cues.byteLength
  }
  const body = b4a.concat([info, tracks, cues, ...clusters])
  const full = b4a.concat([ebml, encodeId(0x18538067), encodeVintSize(body.byteLength, 8), body])
  const indexEnd =
    ebml.byteLength + 4 + 8 + info.byteLength + tracks.byteLength + cues.byteLength - 1
  return { full, indexEnd }
}

// Starts an upstream for both tracks that answers 403 where refuse(track, start, url) is true,
// and a virtual-webm session behind a local server, as the player reads it.
async function startSession(t, refuse, onRefresh) {
  const files = {
    video: makeWebm({ codecId: 'V_VP9', trackUid: 3001, payloadByte: 0x31 }),
    audio: makeWebm({ codecId: 'A_OPUS', trackUid: 3002, payloadByte: 0xc1 })
  }
  const upstream = http.createServer((req, res) => {
    const track = req.url.startsWith('/video') ? 'video' : 'audio'
    const src = files[track].full
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
    const s = m ? Number(m[1]) : 0
    const e = m ? Math.min(src.byteLength - 1, Number(m[2])) : src.byteLength - 1
    if (refuse(track, s, req.url)) {
      res.writeHead(403, { 'content-length': '0' })
      res.end()
      return
    }
    res.writeHead(206, {
      'content-type': 'video/webm',
      'content-range': `bytes ${s}-${e}/${src.byteLength}`,
      'content-length': String(e - s + 1)
    })
    res.end(src.subarray(s, e + 1))
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  const upBase = `http://127.0.0.1:${upstream.address().port}`
  const session = await createVirtualWebmSession({
    videoUrl: `${upBase}/video.webm`,
    videoSize: files.video.full.byteLength,
    videoIndexEnd: files.video.indexEnd,
    audioUrl: `${upBase}/audio.webm`,
    audioSize: files.audio.full.byteLength,
    audioIndexEnd: files.audio.indexEnd,
    allowPrivate: true,
    onRefresh: () => onRefresh(upBase)
  })
  const proxy = http.createServer((req, res) => session.serve(req, res))
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => proxy.close(resolve)))
  const late = (kind) => session.layout.segments.find((s) => s.kind === kind && s.time === 90_000)
  // Reads one segment of the virtual file; null when the connection fails.
  const read = (seg) =>
    fetch(`http://127.0.0.1:${proxy.address().port}/stream`, {
      headers: { range: `bytes=${seg.virtStart}-${seg.virtEnd}` }
    })
      .then(async (r) => b4a.from(await r.arrayBuffer()))
      .catch(() => null)
  return { files, late, read }
}

test('a range that the fresh URL also refuses refreshes once per track, not once per player retry', async (t) => {
  const cut = { video: Infinity, audio: Infinity }
  let refreshes = 0
  const { late, read } = await startSession(
    t,
    (track, start) => start >= cut[track],
    async (upBase) => {
      refreshes++
      return {
        videoUrl: `${upBase}/video.webm?fresh=${refreshes}`,
        audioUrl: `${upBase}/audio.webm?fresh=${refreshes}`
      }
    }
  )
  cut.video = late('video').upstreamStart
  cut.audio = late('audio').upstreamStart
  // The player retries each refused range for its whole retry budget.
  for (let i = 0; i < 5; i++) await read(late('video'))
  for (let i = 0; i < 5; i++) await read(late('audio'))
  assert.equal(refreshes, 2)
})

test('a position served after a refusal refreshes again, once, when its URL expires there later', async (t) => {
  let minGen = 0
  let refreshes = 0
  const { files, late, read } = await startSession(
    t,
    (track, start, url) =>
      track === 'video' && Number(new URL(url, 'http://up').searchParams.get('gen') || 0) < minGen,
    async (upBase) => {
      refreshes++
      return { videoUrl: `${upBase}/video.webm?gen=${refreshes}` }
    }
  )
  const seg = late('video')
  const want = files.video.full.subarray(seg.upstreamStart, seg.upstreamStart + seg.size)
  for (const gen of [1, 2]) {
    minGen = gen
    assert.deepEqual(await read(seg), want)
  }
  assert.equal(refreshes, 2)
  // The URL expires there again and the fresh URL refuses too: one refresh, not one per player retry.
  minGen = 4
  await read(seg)
  await read(seg)
  assert.equal(refreshes, 3)
})
