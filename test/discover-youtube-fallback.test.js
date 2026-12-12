import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import b4a from 'b4a'
import * as platforms from '../src/discover-platforms.js'
import { createDiscoverVideo } from '../src/discover-video.js'
import {
  createVirtualWebmSession,
  encodeId,
  encodeUint,
  encodeVintSize
} from '../src/virtual-webm.js'

function makeElem(id, payload, fixedSizeLen = 0) {
  return b4a.concat([encodeId(id), encodeVintSize(payload.byteLength, fixedSizeLen), payload])
}

function makeMiniWebm(codecId, clusterTimes, payloadByte) {
  const ebml = makeElem(0x1a45dfa3, makeElem(0x4282, b4a.from('webm', 'ascii')))
  const info = makeElem(0x1549a966, makeElem(0x2ad7b1, encodeUint(1_000_000)))
  const trackEntry = makeElem(
    0xae,
    b4a.concat([
      makeElem(0xd7, encodeUint(1)),
      makeElem(0x73c5, encodeUint(1)),
      makeElem(0x86, b4a.from(codecId, 'ascii'))
    ])
  )
  const tracks = makeElem(0x1654ae6b, trackEntry)
  const clusters = clusterTimes.map((time, idx) =>
    makeElem(
      0x1f43b675,
      b4a.concat([
        makeElem(0xe7, encodeUint(time)),
        makeElem(0xa3, b4a.from([0x81, 0x00, 0x00, 0x80, payloadByte + idx]))
      ])
    )
  )
  let cuesLen = 48
  let cues = null
  for (let pass = 0; pass < 5; pass++) {
    let rel = info.byteLength + tracks.byteLength + cuesLen
    const pts = clusters.map((cl, idx) => {
      const p = makeElem(
        0xbb,
        b4a.concat([
          makeElem(0xb3, encodeUint(clusterTimes[idx])),
          makeElem(
            0xb7,
            b4a.concat([makeElem(0xf7, encodeUint(1)), makeElem(0xf1, encodeUint(rel))])
          )
        ])
      )
      rel += cl.byteLength
      return p
    })
    cues = makeElem(0x1c53bb6b, b4a.concat(pts))
    if (cues.byteLength === cuesLen) break
    cuesLen = cues.byteLength
  }
  const segBody = b4a.concat([info, tracks, cues, ...clusters])
  const full = b4a.concat([
    ebml,
    encodeId(0x18538067),
    encodeVintSize(segBody.byteLength, 8),
    segBody
  ])
  const indexEnd =
    ebml.byteLength + 4 + 8 + info.byteLength + tracks.byteLength + cues.byteLength - 1
  return { full, indexEnd }
}

test('fetchYoutubeInnerTubePlayer falls back from ANDROID bot-check to IOS client and caches visitorData + player', async () => {
  platforms.resetYoutubeInnerTubeStateForTest?.()
  const seenClients = []
  const seenVisitorHeaders = []
  const fetchBytes = async (_url, opts) => {
    const parsed = JSON.parse(opts.body)
    seenClients.push(parsed.context.client.clientName)
    seenVisitorHeaders.push(opts.headers['x-goog-visitor-id'] || '')
    if (parsed.context.client.clientName === 'ANDROID') {
      return {
        status: 200,
        headers: {},
        body: b4a.from(
          JSON.stringify({
            responseContext: { visitorData: 'CgtWSVNJVE9SX1RFU1Q%3D' },
            playabilityStatus: {
              status: 'LOGIN_REQUIRED',
              reason: 'Sign in to confirm you’re not a bot'
            }
          })
        )
      }
    }
    return {
      status: 200,
      headers: {},
      body: b4a.from(
        JSON.stringify({
          responseContext: { visitorData: 'CgtWSVNJVE9SX1RFU1Q%3D' },
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: 'abc123def45', title: 'Test Video', lengthSeconds: '120' },
          streamingData: {
            adaptiveFormats: [{ itag: 248, url: 'https://cdn.example/v.webm', height: 1080 }]
          }
        })
      )
    }
  }

  const player = await platforms
    .fetchYoutubeInnerTubePlayer('abc123def45', fetchBytes)
    .catch((err) => ({ _error: err }))
  assert.equal(
    player._error,
    undefined,
    `expected IOS fallback to succeed, got: ${player._error?.message}`
  )
  assert.deepEqual(seenClients, ['ANDROID', 'IOS'])
  assert.equal(player._ytUserAgent, platforms.YT_IOS_UA)
  assert.equal(player.videoDetails?.title, 'Test Video')

  // Second call within 60s reuses cached player response without hitting YouTube again.
  const cached = await platforms
    .fetchYoutubeInnerTubePlayer('abc123def45', fetchBytes)
    .catch((err) => ({ _error: err }))
  assert.equal(cached._error, undefined)
  assert.equal(cached.videoDetails?.title, 'Test Video')
  assert.equal(seenClients.length, 2)

  // Force refresh sends the cached visitorData header.
  const refreshed = await platforms
    .fetchYoutubeInnerTubePlayer('abc123def45', fetchBytes, { forceRefresh: true })
    .catch((err) => ({ _error: err }))
  assert.equal(refreshed._error, undefined)
  assert.equal(seenVisitorHeaders[2], 'CgtWSVNJVE9SX1RFU1Q%3D')
})

test('discover-video prefers InnerTube before ubit and does not poison direct watch when both fail', async () => {
  platforms.resetYoutubeInnerTubeStateForTest?.()
  let ubitCalls = 0
  let ytCalls = 0
  let shouldFailYt = true

  const fetchBytes = async (url) => {
    if (String(url).includes('/youtubei/v1/player')) {
      ytCalls++
      if (shouldFailYt) {
        return {
          status: 200,
          headers: {},
          body: b4a.from(
            JSON.stringify({
              playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Transient block' }
            })
          )
        }
      }
      return {
        status: 200,
        headers: {},
        body: b4a.from(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: {
              videoId: 'dQw4w9WgXcQ',
              title: 'Recovered Video',
              author: 'Channel',
              channelId: 'UC123',
              lengthSeconds: '60'
            },
            streamingData: {
              formats: [
                {
                  itag: 18,
                  height: 360,
                  contentLength: '1234',
                  mimeType: 'video/mp4',
                  url: 'https://cdn.example/v.mp4'
                }
              ]
            }
          })
        )
      }
    }
    return { status: 200, headers: {}, body: b4a.from('{}') }
  }

  const ubitInfo = async () => {
    ubitCalls++
    throw new Error('YouTube: Sign in to confirm you’re not a bot')
  }

  const dv = createDiscoverVideo({ fetchBytes, ubitInfo, allowPrivateUrls: false })

  await assert.rejects(
    () => dv.watch({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', source: 'youtube' }),
    /Transient block/
  )
  assert.equal(ytCalls, 3)
  assert.equal(ubitCalls, 1)

  shouldFailYt = false
  const ok = await dv
    .watch({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      source: 'youtube'
    })
    .catch((err) => ({ _error: err }))
  assert.equal(
    ok._error,
    undefined,
    `expected watch to recover via InnerTube, got: ${ok._error?.message}`
  )
  assert.equal(ok.title, 'Recovered Video')
  assert.equal(ubitCalls, 1)
  assert.equal(ytCalls, 4)
})

test('audio requests skip cached video and keep trying until an audio quality is available', async () => {
  platforms.resetYoutubeInnerTubeStateForTest()
  const url = 'https://www.youtube.com/watch?v=audFall1234'
  const audioUrl = 'https://cdn.example/audio.m4a'
  const video = { formats: [{ height: 360, url: 'https://cdn.example/video.mp4' }] }
  const audio = { adaptiveFormats: [{ itag: 140, url: audioUrl }] }
  const incomplete = { adaptiveFormats: [{ itag: 251, url: 'https://cdn.example/audio.webm' }] }
  const replies = [video, video, incomplete, audio]
  const fetchBytes = async (endpoint) => {
    const data = endpoint.includes('/player') ? { streamingData: replies.shift() } : {}
    return { status: 200, body: b4a.from(JSON.stringify(data)) }
  }
  const dv = createDiscoverVideo({ fetchBytes })
  assert.equal((await dv.watch({ url })).selectedQuality, '360p')
  const track = await dv.watch({ url, audioOnly: true })
  assert.equal(track.selectedQuality, 'audio')
  assert.equal(track.directUrl, audioUrl)
  assert.equal((await dv.watch({ url, quality: 'audio' })).directUrl, audioUrl)
})

test('YouTube watch skips an unusable manifest and does not return video for audio-only playback', async () => {
  platforms.resetYoutubeInnerTubeStateForTest()
  const url = 'https://www.youtube.com/watch?v=hlsOnly1234'
  const video = { formats: [{ height: 360, url: 'https://cdn.example/video.mp4' }] }
  let first = true
  const fetchBytes = async (endpoint) => {
    if (!endpoint.includes('/player')) return { status: 200, body: b4a.from('{}') }
    const streamingData = first ? { hlsManifestUrl: 'https://cdn.example/live.m3u8' } : video
    first = false
    return { status: 200, body: b4a.from(JSON.stringify({ streamingData })) }
  }
  const dv = createDiscoverVideo({ fetchBytes, ubitInfo: async () => video })
  const watch = await dv.watch({ url })
  assert.equal(watch.selectedQuality, '360p')
  assert.equal(watch.directUrl, video.formats[0].url)
  await assert.rejects(dv.watch({ url, quality: 'audio' }), /No playable stream formats/)
})

test('virtual-webm coalesces consecutive contiguous video clusters into one upstream range request', async () => {
  const vWebm = makeMiniWebm('V_VP9', [0, 5000], 0x30)
  const aWebm = makeMiniWebm('A_OPUS', [0], 0x40)
  const videoRanges = []

  const openStream = async (url, opts) => {
    const u = new URL(url)
    const isVideo = u.pathname === '/video'
    const src = isVideo ? vWebm.full : aWebm.full
    const qRange = u.searchParams.get('range')
    const hRange = opts?.headers?.range
    let start = 0
    let end = src.byteLength - 1
    if (qRange) {
      const [s, e] = qRange.split('-').map(Number)
      start = s
      end = e
    } else if (hRange) {
      const m = /bytes=(\d+)-(\d+)/.exec(hRange)
      start = Number(m[1])
      end = Number(m[2])
    }
    if (isVideo && start > vWebm.indexEnd) videoRanges.push([start, end])
    const slice = src.subarray(start, end + 1)
    const res = new EventEmitter()
    res.pause = () => {}
    res.resume = () => {}
    setImmediate(() => {
      res.emit('data', slice)
      res.emit('end')
    })
    return { status: qRange ? 200 : 206, headers: {}, res, req: { destroy() {} } }
  }

  const sess = await createVirtualWebmSession({
    videoUrl: 'https://cdn.example/video',
    videoSize: vWebm.full.byteLength,
    videoIndexEnd: vWebm.indexEnd,
    audioUrl: 'https://cdn.example/audio',
    audioSize: aWebm.full.byteLength,
    audioIndexEnd: aWebm.indexEnd,
    headers: { 'user-agent': platforms.YT_ANDROID_UA },
    allowPrivate: true,
    openStream
  })

  const chunks = []
  const res = new EventEmitter()
  res.destroyed = false
  res.writableEnded = false
  res.writeHead = () => {}
  res.write = (buf) => {
    chunks.push(b4a.from(buf))
    return true
  }
  res.end = () => {
    res.writableEnded = true
    res.emit('finish')
  }
  res.destroy = () => {
    res.destroyed = true
    res.emit('close')
  }

  await sess.serve({ method: 'GET', headers: { range: 'bytes=0-' } }, res)
  const out = b4a.concat(chunks)
  assert.equal(out.byteLength, sess.layout.totalBytes)
  assert.equal(videoRanges.length, 1)
  assert.equal(videoRanges[0][0], vWebm.indexEnd + 1)
  assert.equal(videoRanges[0][1], vWebm.full.byteLength - 1)
})

test('fetchYoutubeInnerTubePlayer preferSeekable seeds visitor_id, uses VISIONOS, and skips non-seekable cache', async () => {
  platforms.resetYoutubeInnerTubeStateForTest?.()
  const calls = []
  const fetchBytes = async (url, opts) => {
    const parsed = JSON.parse(opts.body)
    if (String(url).includes('/youtubei/v1/visitor_id')) {
      calls.push({ kind: 'visitor_id', client: parsed.context.client.clientName })
      return {
        status: 200,
        headers: {},
        body: b4a.from(JSON.stringify({ responseContext: { visitorData: 'VIS_SEEDED_1' } }))
      }
    }
    calls.push({
      kind: 'player',
      client: parsed.context.client.clientName,
      visitor: opts.headers['x-goog-visitor-id'] || ''
    })
    const clientName = parsed.context.client.clientName
    return {
      status: 200,
      headers: {},
      body: b4a.from(
        JSON.stringify({
          responseContext: { visitorData: 'VIS_SEEDED_1' },
          playabilityStatus: { status: 'OK' },
          videoDetails: {
            videoId: 'seekVid12345',
            title: `Via ${clientName}`,
            lengthSeconds: '600'
          },
          streamingData: {
            adaptiveFormats: [
              { itag: 248, url: `https://cdn.example/${clientName}.webm`, height: 1080 }
            ]
          }
        })
      )
    }
  }

  // First call with default preferSeekable=false populates cache via ANDROID.
  const std = await platforms.fetchYoutubeInnerTubePlayer('seekVid12345', fetchBytes)
  assert.equal(std._ytUserAgent, platforms.YT_ANDROID_UA)

  // Clear visitor cache to prove cold seekable path seeds /visitor_id and skips the non-seekable entry.
  platforms.resetYoutubeInnerTubeStateForTest?.()
  await platforms.fetchYoutubeInnerTubePlayer('seekVid12345', fetchBytes)
  const seekable = await platforms.fetchYoutubeInnerTubePlayer('seekVid12345', fetchBytes, {
    preferSeekable: true
  })
  assert.equal(seekable._ytUserAgent, platforms.YT_VISIONOS_UA)
  assert.equal(seekable.videoDetails?.title, 'Via VISIONOS')
  assert.ok(
    calls.some(
      (c) => c.kind === 'player' && c.client === 'VISIONOS' && c.visitor === 'VIS_SEEDED_1'
    )
  )
})

test('fetchYoutubeInnerTubePlayer failed retry keeps cached visitor and restores first error', async () => {
  platforms.resetYoutubeInnerTubeStateForTest?.()
  let visitorSeedCount = 0
  let mode = 'seed'
  const seenVisitors = []
  const fetchBytes = async (url, opts) => {
    if (String(url).includes('/youtubei/v1/visitor_id')) {
      visitorSeedCount++
      return {
        status: 200,
        headers: {},
        body: b4a.from(
          JSON.stringify({ responseContext: { visitorData: `VIS_FRESH_${visitorSeedCount}` } })
        )
      }
    }
    const visitor = opts.headers['x-goog-visitor-id'] || ''
    seenVisitors.push(visitor)
    if (mode === 'seed') {
      return {
        status: 200,
        headers: {},
        body: b4a.from(
          JSON.stringify({
            responseContext: { visitorData: 'VIS_GOOD_CACHED' },
            playabilityStatus: { status: 'OK' },
            videoDetails: { videoId: 'okVid123456', title: 'OK', lengthSeconds: '60' },
            streamingData: {
              adaptiveFormats: [{ itag: 248, url: 'https://cdn.example/ok.webm', height: 720 }]
            }
          })
        )
      }
    }
    if (mode === 'fail-both') {
      const reason =
        visitorSeedCount === 1 ? 'First cached-visitor failure' : 'Second fresh-visitor failure'
      return {
        status: 200,
        headers: {},
        body: b4a.from(
          JSON.stringify({
            responseContext: { visitorData: 'VIS_SHOULD_NOT_PERSIST' },
            playabilityStatus: { status: 'LOGIN_REQUIRED', reason }
          })
        )
      }
    }
    return {
      status: 200,
      headers: {},
      body: b4a.from(
        JSON.stringify({
          responseContext: { visitorData: visitor },
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: 'checkVid123', title: 'Check', lengthSeconds: '60' },
          streamingData: {
            adaptiveFormats: [{ itag: 248, url: 'https://cdn.example/check.webm', height: 720 }]
          }
        })
      )
    }
  }

  // 1. Seed a good cached visitor.
  await platforms.fetchYoutubeInnerTubePlayer('okVid123456', fetchBytes, { preferSeekable: true })

  // 2. Next call fails both cached-visitor ladder and fresh-visitor retry.
  mode = 'fail-both'
  seenVisitors.length = 0
  let caught = null
  try {
    await platforms.fetchYoutubeInnerTubePlayer('badVid12345', fetchBytes, { preferSeekable: true })
  } catch (err) {
    caught = err
  }
  assert.ok(caught, 'expected error when both ladders fail')
  assert.match(caught.message, /First cached-visitor failure/)

  // 3. Subsequent call must still send the original cached visitor (not the failed retry's visitor).
  mode = 'check'
  seenVisitors.length = 0
  await platforms.fetchYoutubeInnerTubePlayer('checkVid123', fetchBytes, { preferSeekable: true })
  assert.equal(seenVisitors[0], 'VIS_GOOD_CACHED')
})
