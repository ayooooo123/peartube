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
      url: String(url),
      client: parsed.context.client.clientName,
      clientVersion: parsed.context.client.clientVersion,
      clientScreen: parsed.context.client.clientScreen || '',
      platform: parsed.context.client.platform || '',
      osVersion: parsed.context.client.osVersion || '',
      cpn: parsed.cpn || '',
      apiFormat: opts.headers['x-goog-api-format-version'] || '',
      visitor: opts.headers['x-goog-visitor-id'] || parsed.context.client.visitorData || ''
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
              {
                itag: 248,
                url: `https://rr1.googlevideo.com/videoplayback?itag=248&client=${clientName}`,
                height: 1080
              }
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
  assert.equal(seekable._ytCpn?.length, 16)
  assert.equal(
    seekable.streamingData?.adaptiveFormats?.[0]?.url,
    `https://rr1.googlevideo.com/videoplayback?itag=248&client=VISIONOS&cpn=${seekable._ytCpn}`
  )
  assert.ok(
    calls.some(
      (c) => c.kind === 'player' && c.client === 'VISIONOS' && c.visitor === 'VIS_SEEDED_1'
    )
  )
  const visionCall = calls.find((c) => c.kind === 'player' && c.client === 'VISIONOS')
  assert.ok(visionCall)
  assert.equal(visionCall.clientVersion, '1.04')
  assert.equal(visionCall.clientScreen, 'WATCH')
  assert.equal(visionCall.platform, 'MOBILE')
  assert.equal(visionCall.osVersion, '26.6.0.23O770')
  assert.equal(visionCall.apiFormat, '2')
  assert.equal(visionCall.cpn, seekable._ytCpn)
  assert.ok(
    visionCall.url.startsWith(
      'https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false&t='
    )
  )
  assert.ok(visionCall.url.endsWith('&id=seekVid12345'))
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
    const parsed = JSON.parse(opts.body)
    const visitor = opts.headers['x-goog-visitor-id'] || parsed?.context?.client?.visitorData || ''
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

test('watchYoutube falls through HLS-only VISIONOS and incomplete WebM ANDROID to playable IOS stream', async () => {
  const { createDiscoverYoutube } = await import('../src/discover-youtube.js')
  const seenClients = []
  const fetchBytes = async (url, opts = {}) => {
    const u = String(url)
    if (u.includes('/youtubei/v1/visitor_id')) {
      return {
        status: 200,
        headers: {},
        body: b4a.from(JSON.stringify({ responseContext: { visitorData: 'VIS_HLS_FALLTHROUGH' } }))
      }
    }
    if (u.includes('/youtubei/v1/next')) {
      return {
        status: 200,
        headers: {},
        body: b4a.from(JSON.stringify({ contents: {} }))
      }
    }
    const body = JSON.parse(opts.body || '{}')
    const clientName = body?.context?.client?.clientName || ''
    seenClients.push(clientName)
    if (clientName === 'VISIONOS') {
      return {
        status: 200,
        headers: {},
        body: b4a.from(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { videoId: 'hlsOnly1234', title: 'HLS Only', lengthSeconds: '120' },
            streamingData: {
              adaptiveFormats: [],
              hlsManifestUrl:
                'https://manifest.googlevideo.com/api/manifest/hls_variant/id/hlsOnly1234/file/index.m3u8'
            }
          })
        )
      }
    }
    if (clientName === 'ANDROID') {
      // Missing indexRange.end and contentLength -> buildYoutubeQualities cannot use this itag 251.
      return {
        status: 200,
        headers: {},
        body: b4a.from(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { videoId: 'hlsOnly1234', title: 'HLS Only', lengthSeconds: '120' },
            streamingData: {
              adaptiveFormats: [
                {
                  itag: 251,
                  mimeType: 'audio/webm; codecs="opus"',
                  url: 'https://rr1.googlevideo.com/videoplayback?itag=251'
                }
              ]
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
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: 'hlsOnly1234', title: 'HLS Only', lengthSeconds: '120' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                url: 'https://rr1.googlevideo.com/videoplayback?itag=140',
                contentLength: '1900000'
              }
            ]
          }
        })
      )
    }
  }

  const { watchYoutube } = createDiscoverYoutube({
    fetchBytes,
    registerThumb: (u) => u,
    getEntries: () => [],
    youtubeApiBase: 'https://www.youtube.com',
    registerStream: (spec) => `/stream/${spec.directUrl || 'virtual'}`,
    registerSub: (u) => u,
    isFollowed: () => false
  })
  const watchRes = await watchYoutube('https://www.youtube.com/watch?v=hlsOnly1234')
  assert.deepEqual(seenClients, ['VISIONOS', 'ANDROID', 'IOS'])
  assert.equal(watchRes.qualities.length, 1)
  assert.equal(watchRes.qualities[0].id, 'audio')
  assert.equal(
    watchRes.qualities[0].directUrl,
    'https://rr1.googlevideo.com/videoplayback?itag=140'
  )
})

test('appendCpnToUrl restricts CPN injection to YouTube playback hosts', () => {
  assert.equal(
    typeof platforms.appendCpnToUrl,
    'function',
    'discover-platforms must export appendCpnToUrl'
  )
  assert.equal(
    platforms.appendCpnToUrl(
      'https://rr1.googlevideo.com/videoplayback?itag=251',
      'AbCdEfGh12345678'
    ),
    'https://rr1.googlevideo.com/videoplayback?itag=251&cpn=AbCdEfGh12345678'
  )
  assert.equal(
    platforms.appendCpnToUrl(
      'https://rr1.googlevideo.com/videoplayback?itag=251&cpn=existing',
      'AbCdEfGh12345678'
    ),
    'https://rr1.googlevideo.com/videoplayback?itag=251&cpn=existing'
  )
  assert.equal(
    platforms.appendCpnToUrl('https://cdn.example/videoplayback?itag=251', 'AbCdEfGh12345678'),
    'https://cdn.example/videoplayback?itag=251'
  )
  assert.equal(
    platforms.appendCpnToUrl('http://127.0.0.1:8080/yt-360.mp4', 'AbCdEfGh12345678'),
    'http://127.0.0.1:8080/yt-360.mp4'
  )
})

test('resolveYoutubeChannelIdInnerTube succeeds on HLS-only player responses', async () => {
  const { resolveYoutubeChannelIdInnerTube } = await import('../src/discover-channels.js')
  const fetchBytes = async () => ({
    status: 200,
    headers: {},
    body: b4a.from(
      JSON.stringify({
        playabilityStatus: { status: 'OK' },
        videoDetails: {
          videoId: 'hlsChan1234',
          channelId: 'UC1234567890abcdefghij12'
        },
        streamingData: {
          adaptiveFormats: [],
          hlsManifestUrl:
            'https://manifest.googlevideo.com/api/manifest/hls_variant/id/hlsChan1234/file/index.m3u8'
        }
      })
    )
  })
  const cid = await resolveYoutubeChannelIdInnerTube(
    'https://www.youtube.com/watch?v=hlsChan1234',
    fetchBytes
  )
  assert.equal(cid, 'UC1234567890abcdefghij12')
})

test('external stream sessions describe /v1/external/stream/ tokens for Chromecast play', async () => {
  const { createStreamSessions } = await import('../src/external/sessions.js')
  const { createApi } = await import('../src/http.js')
  const sessions = createStreamSessions()
  const token = sessions.registerToken(
    { kind: 'http', url: 'https://debrid.example/movie.mp4', filename: 'Sample.720p.x264.AAC.mp4' },
    { candidate: { title: 'Sample 720p H264 AAC', badges: ['720p', 'MP4'] } }
  )
  let receivedPayload = null
  const server = createApi({
    node: null,
    external: { describeStreamToken: (t) => sessions.describeStreamToken(t) },
    chromecast: {
      devices: () => [],
      status: () => ({ active: false }),
      play: async (payload) => {
        receivedPayload = payload
        return { ok: true, status: { active: true } }
      }
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const res = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${token}`,
        title: 'Sample'
      })
    })
    assert.equal(res.status, 200)
    assert.ok(receivedPayload)
    assert.equal(receivedPayload.url, `/v1/external/stream/${token}`)
    assert.equal(receivedPayload.container, 'mp4')
    assert.equal(receivedPayload.video, 'h264')
    assert.equal(receivedPayload.audio, 'aac')
    assert.equal(receivedPayload.height, 720)
    assert.equal(receivedPayload.contentType, 'video/mp4')

    // Partial client metadata must merge missing session fields (e.g., audio codec).
    receivedPayload = null
    const partialRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${token}`,
        container: 'mp4',
        video: 'h264'
      })
    })
    assert.equal(partialRes.status, 200)
    assert.equal(receivedPayload.audio, 'aac')

    // Partial nested media track objects missing codecs must merge session codecs.
    receivedPayload = null
    const nestedRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${token}`,
        media: { video: [{ height: 720 }], audio: [{}] }
      })
    })
    assert.equal(nestedRes.status, 200)
    assert.equal(receivedPayload.media.format, 'mp4')
    assert.deepEqual(receivedPayload.media.video, [{ height: 720, codec: 'h264' }])
    assert.deepEqual(receivedPayload.media.audio, [{ codec: 'aac' }])

    // Expired external stream tokens inside formats arrays (including streamUrl/directUrl aliases)
    // must also return 404.
    receivedPayload = null
    const expiredFmtRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        formats: [
          {
            streamUrl: `/v1/external/stream/${'e'.repeat(48)}`,
            container: 'mp4',
            vcodec: 'h264',
            acodec: 'aac'
          }
        ]
      })
    })
    assert.equal(expiredFmtRes.status, 404)
    assert.equal(receivedPayload, null)

    // Expired external tokens inside qualities and streamingData collections must also return 404.
    for (const badBody of [
      {
        host: '192.168.1.50',
        qualities: [{ streamUrl: `/v1/external/stream/${'c'.repeat(48)}`, height: 720 }]
      },
      {
        host: '192.168.1.50',
        streamingData: {
          formats: [{ url: `/v1/external/stream/${'b'.repeat(48)}`, mimeType: 'video/mp4' }]
        }
      },
      {
        host: '192.168.1.50',
        streamingData: {
          adaptiveFormats: [{ url: `/v1/external/stream/${'a'.repeat(48)}`, mimeType: 'audio/mp4' }]
        }
      }
    ]) {
      const badRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badBody)
      })
      assert.equal(badRes.status, 404)
      assert.equal(receivedPayload, null)
    }

    // Expired external stream tokens must return 404 even when client supplies codec hints.
    receivedPayload = null
    const expiredRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${'f'.repeat(48)}`,
        container: 'mp4',
        video: 'h264',
        audio: 'aac'
      })
    })
    assert.equal(expiredRes.status, 404)
    assert.equal(receivedPayload, null)

    // Header-dependent HLS sessions must stay behind the local relay URL, not expose raw playlistUrl,
    // and session transport (hls=false, contentType=video/mp2t) overrides client hls=true hints.
    const hdrHlsTok = sessions.registerToken(
      {
        kind: 'hls-ts',
        playlistUrl: 'https://protected.example/index.m3u8',
        headers: { Referer: 'https://protected.example/' },
        filename: 'stream.ts'
      },
      { candidate: { title: 'Protected 720p', badges: ['720p'] } }
    )
    const hdrDesc = sessions.describeStreamToken(hdrHlsTok)
    assert.equal(hdrDesc.url, '')
    assert.equal(hdrDesc.hls, false)
    assert.equal(hdrDesc.contentType, 'video/mp2t')
    receivedPayload = null
    const hdrRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${hdrHlsTok}`,
        container: 'ts',
        hls: true
      })
    })
    assert.equal(hdrRes.status, 200)
    assert.equal(receivedPayload.url, `/v1/external/stream/${hdrHlsTok}`)
    assert.equal(receivedPayload.hls, false)
    assert.equal(receivedPayload.contentType, 'video/mp2t')

    // Undescribed external stream tokens must return 422 instead of reaching ubitInfo.
    receivedPayload = null
    const unknownTok = sessions.registerToken(
      { kind: 'http', url: 'https://debrid.example/stream', filename: 'clip.bin' },
      { candidate: { title: 'Unknown Clip' } }
    )
    const undescribedRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${unknownTok}`
      })
    })
    assert.equal(undescribedRes.status, 422)
    assert.equal(receivedPayload, null)

    // Unprotected HLS with nested media preserves authoritative HLS transport and MIME type.
    const { resolveForDevice } = await import('../src/source-resolver.js')
    const { PROFILES } = await import('../src/device-profile.js')
    const openHlsTok = sessions.registerToken(
      {
        kind: 'hls-ts',
        playlistUrl: 'https://open.example/master.m3u8',
        filename: 'stream.ts'
      },
      { candidate: { title: 'Open 720p', badges: ['720p'] } }
    )
    receivedPayload = null
    const openHlsRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${openHlsTok}`,
        media: { video: [{ codec: 'h264', height: 720 }], audio: [{ codec: 'aac' }] }
      })
    })
    assert.equal(openHlsRes.status, 200)
    assert.equal(receivedPayload.hls, true)
    assert.equal(receivedPayload.url, 'https://open.example/master.m3u8')
    const pickedHls = resolveForDevice(receivedPayload, PROFILES.chromecastUltra4k)
    assert.equal(pickedHls.protocol, 'hls')
    assert.equal(pickedHls.contentType, 'application/x-mpegURL')

    // M4A audio sessions must preserve audio/mp4 MIME type and resolve cleanly for audioOnly casts.
    const m4aTok = sessions.registerToken(
      { kind: 'http', url: 'https://cdn.example/song.m4a', filename: 'song.m4a' },
      { candidate: { title: 'Song' } }
    )
    receivedPayload = null
    const m4aRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${m4aTok}`,
        audioOnly: true
      })
    })
    assert.equal(m4aRes.status, 200)
    assert.equal(receivedPayload.contentType, 'audio/mp4')
    const pickedAudio = resolveForDevice(receivedPayload, PROFILES.chromecast2ndGen, {
      audioOnly: true
    })
    assert.equal(pickedAudio.contentType, 'audio/mp4')

    // Movie.AAC.mp4 without explicit video codec must still retain video/mp4 (not audio/mp4).
    const movieAacTok = sessions.registerToken(
      { kind: 'http', url: 'https://cdn.example/Movie.AAC.mp4', filename: 'Movie.AAC.mp4' },
      { candidate: { title: 'Movie AAC' } }
    )
    const movieAacDesc = sessions.describeStreamToken(movieAacTok)
    assert.equal(movieAacDesc.container, 'mp4')
    assert.equal(movieAacDesc.contentType, 'video/mp4')

    // 2160p video with unspecified video codec must NOT be misclassified as audioOnly and bypass 1080p limit.
    const movie4kAacTok = sessions.registerToken(
      {
        kind: 'http',
        url: 'https://cdn.example/Movie.2160p.AAC.mp4',
        filename: 'Movie.2160p.AAC.mp4'
      },
      { candidate: { title: 'Movie 2160p AAC' } }
    )
    receivedPayload = null
    const movie4kRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${movie4kAacTok}`
      })
    })
    assert.equal(movie4kRes.status, 200)
    const picked4kOn2ndGen = resolveForDevice(receivedPayload, PROFILES.chromecast2ndGen)
    assert.equal(picked4kOn2ndGen.error, 'not playable on this device')

    // Extensionless URL (/stream) with resolved filename song.m4a must preserve audio/mp4 + aac.
    const extlessM4aTok = sessions.registerToken(
      { kind: 'http', url: 'https://cdn.example/stream', filename: 'song.m4a' },
      { candidate: { title: 'Song' } }
    )
    const extlessM4aDesc = sessions.describeStreamToken(extlessM4aTok)
    assert.equal(extlessM4aDesc.container, 'mp4')
    assert.equal(extlessM4aDesc.audio, 'aac')
    assert.equal(extlessM4aDesc.contentType, 'audio/mp4')

    // Actual MP4 URL extension must win over proxy.js's synthesized .mkv filename fallback,
    // and Movie.AAC.mp4 without height must retain video/mp4 (especially when caller supplies video).
    const synthMkvTok = sessions.registerToken(
      { kind: 'http', url: 'https://cdn.example/movie.mp4', filename: 'Movie.mkv' },
      { candidate: { title: 'Movie AAC' } }
    )
    receivedPayload = null
    const synthRes = await fetch(`http://127.0.0.1:${port}/v1/chromecast/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '192.168.1.50',
        url: `/v1/external/stream/${synthMkvTok}`,
        video: 'h264'
      })
    })
    assert.equal(synthRes.status, 200)
    assert.equal(receivedPayload.container, 'mp4')
    assert.equal(receivedPayload.contentType, 'video/mp4')
    const pickedMovie = resolveForDevice(receivedPayload, PROFILES.chromecast2ndGen)
    assert.equal(pickedMovie.contentType, 'video/mp4')

    // Android IPC chromecast.play command must also validate and enrich external tokens.
    const { createPeerCommands } = await import('../src/peer-commands.js')
    let ipcPayload = null
    const cmds = createPeerCommands(() => ({
      external: { describeStreamToken: (t) => sessions.describeStreamToken(t) },
      chromecast: {
        play: async (p) => {
          ipcPayload = p
          return { ok: true, status: { active: true } }
        }
      }
    }))
    await cmds.dispatchControl('chromecast.play', {
      host: '192.168.1.50',
      url: `/v1/external/stream/${token}`
    })
    assert.equal(ipcPayload.container, 'mp4')
    assert.equal(ipcPayload.audio, 'aac')
    await assert.rejects(
      () =>
        cmds.dispatchControl('chromecast.play', {
          host: '192.168.1.50',
          url: `/v1/external/stream/${'d'.repeat(48)}`
        }),
      /expired|not found/i
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('watchYoutube audioOnly falls through video-only progressive VISIONOS to audio-bearing client', async () => {
  const { createDiscoverYoutube } = await import('../src/discover-youtube.js')
  const seenClients = []
  const fetchBytes = async (url, opts = {}) => {
    if (url.includes('/youtubei/v1/visitor_id')) {
      return {
        status: 200,
        headers: {},
        body: b4a.from(JSON.stringify({ responseContext: { visitorData: 'VIS_AUDIO_ONLY' } }))
      }
    }
    if (url.includes('/youtubei/v1/next')) {
      return { status: 200, headers: {}, body: b4a.from(JSON.stringify({})) }
    }
    const reqBody = JSON.parse(String(opts.body || '{}'))
    const clientName = reqBody?.context?.client?.clientName || 'UNKNOWN'
    seenClients.push(clientName)
    if (clientName === 'VISIONOS') {
      // Progressive video-only response (no adaptive audio stream)
      return {
        status: 200,
        headers: {},
        body: b4a.from(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: { videoId: 'audFall1234', title: 'Track', lengthSeconds: '180' },
            streamingData: {
              formats: [
                {
                  itag: 18,
                  url: 'https://rr1.googlevideo.com/videoplayback?itag=18',
                  mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                  height: 360
                }
              ],
              adaptiveFormats: []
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
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: 'audFall1234', title: 'Track', lengthSeconds: '180' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                url: 'https://rr2.googlevideo.com/videoplayback?itag=140',
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                contentLength: '2500000'
              }
            ]
          }
        })
      )
    }
  }
  const yt = createDiscoverYoutube({
    fetchBytes,
    getEntries: () => [],
    isFollowed: () => false,
    registerStream: (meta) => `/v1/discover/stream/${meta.resolved?.filename || 's'}`,
    registerThumb: () => '',
    registerSub: () => ''
  })
  const watched = await yt.watchYoutube('https://www.youtube.com/watch?v=audFall1234', {
    audioOnly: true
  })
  assert.equal(seenClients[0], 'VISIONOS')
  assert.ok(seenClients.length >= 2, 'expected fallback past video-only VISIONOS')
  assert.ok(watched.qualities.some((q) => q.id === 'audio'))
  assert.equal(watched.selectedQuality, 'audio')
})

test('nested media probe on Movie.2160p.AAC.mp4 never classifies as audio-only on 1080p Chromecast', async () => {
  const { createStreamSessions, enrichExternalCastPayload } =
    await import('../src/external/sessions.js')
  assert.equal(
    typeof enrichExternalCastPayload,
    'function',
    'external sessions must export enrichExternalCastPayload'
  )
  const { resolveForDevice } = await import('../src/source-resolver.js')
  const { PROFILES } = await import('../src/device-profile.js')
  const sessions = createStreamSessions()
  const movieTok = sessions.registerToken(
    {
      kind: 'http',
      url: 'https://debrid.example/Movie.2160p.AAC.mp4',
      filename: 'Movie.2160p.AAC.mp4'
    },
    { candidate: { title: 'Movie 2160p AAC', badges: ['2160p', 'AAC'] } }
  )
  const enrichedNested = enrichExternalCastPayload(
    {
      url: `/v1/external/stream/${movieTok}`,
      media: { video: [{ height: 2160 }], audio: [{}] }
    },
    sessions
  )
  const resNested = resolveForDevice(enrichedNested, PROFILES.chromecast2ndGen)
  assert.equal(resNested.error, 'not playable on this device')

  const enrichedEmptyVideo = enrichExternalCastPayload(
    {
      url: `/v1/external/stream/${movieTok}`,
      media: { video: [], audio: [{}] }
    },
    sessions
  )
  const resEmptyVideo = resolveForDevice(enrichedEmptyVideo, PROFILES.chromecast2ndGen)
  assert.equal(resEmptyVideo.error, 'not playable on this device')

  // Direct upstream URL carrying 2160p hint with generic candidate title and synthesized .mkv filename.
  const urlOnlyMovieTok = sessions.registerToken(
    { kind: 'http', url: 'https://debrid.example/Movie.2160p.AAC.mp4', filename: 'Movie.mkv' },
    { candidate: { title: 'Movie' } }
  )
  const enrichedUrlOnly = enrichExternalCastPayload(
    {
      url: `/v1/external/stream/${urlOnlyMovieTok}`,
      media: { video: [], audio: [{ codec: 'aac' }] }
    },
    sessions
  )
  const resUrlOnly = resolveForDevice(enrichedUrlOnly, PROFILES.chromecast2ndGen)
  assert.equal(resUrlOnly.error, 'not playable on this device')

  // Conflicting client 1080p metadata must not override a resolved 2160p stream URL.
  const conflictTok = sessions.registerToken(
    {
      kind: 'http',
      url: 'https://debrid.example/Movie.2160p.H264.AAC.mp4',
      filename: 'Movie.mkv'
    },
    { candidate: { title: 'Movie', height: 1080 } }
  )
  const enrichedConflictFlat = enrichExternalCastPayload(
    {
      url: `/v1/external/stream/${conflictTok}`,
      height: 1080
    },
    sessions
  )
  assert.equal(
    resolveForDevice(enrichedConflictFlat, PROFILES.chromecast2ndGen).error,
    'not playable on this device'
  )
  const enrichedConflictNested = enrichExternalCastPayload(
    {
      url: `/v1/external/stream/${conflictTok}`,
      height: 1080,
      media: { video: [{ codec: 'h264', height: 1080 }], audio: [{ codec: 'aac' }] }
    },
    sessions
  )
  assert.equal(
    resolveForDevice(enrichedConflictNested, PROFILES.chromecast2ndGen).error,
    'not playable on this device'
  )

  // Frame-rate suffix resolution labels (2160p60) and conflicting video codecs (client h264 vs resolved HEVC)
  // must fail closed on 1080p 2nd-gen Chromecast.
  const fpsTok = sessions.registerToken(
    {
      kind: 'http',
      url: 'https://debrid.example/Movie.2160p60.H264.AAC.mp4',
      filename: 'Movie.mkv'
    },
    { candidate: { title: 'Movie', height: 1080 } }
  )
  assert.equal(
    resolveForDevice(
      enrichExternalCastPayload({ url: `/v1/external/stream/${fpsTok}`, height: 1080 }, sessions),
      PROFILES.chromecast2ndGen
    ).error,
    'not playable on this device'
  )
  const hevcTok = sessions.registerToken(
    {
      kind: 'http',
      url: 'https://debrid.example/Movie.1080p.HEVC.AAC.mp4',
      filename: 'Movie.mkv'
    },
    { candidate: { title: 'Movie' } }
  )
  assert.equal(
    resolveForDevice(
      enrichExternalCastPayload(
        { url: `/v1/external/stream/${hevcTok}`, video: 'h264', audio: 'aac', height: 1080 },
        sessions
      ),
      PROFILES.chromecast2ndGen
    ).error,
    'not playable on this device'
  )
  assert.equal(
    resolveForDevice(
      enrichExternalCastPayload(
        {
          url: `/v1/external/stream/${hevcTok}`,
          media: { video: [{ codec: 'h264', height: 1080 }], audio: [{ codec: 'aac' }] }
        },
        sessions
      ),
      PROFILES.chromecast2ndGen
    ).error,
    'not playable on this device'
  )
  assert.equal(
    resolveForDevice(
      enrichExternalCastPayload(
        {
          formats: [
            {
              url: `/v1/external/stream/${hevcTok}`,
              vcodec: 'h264',
              acodec: 'aac',
              height: 1080
            }
          ]
        },
        sessions
      ),
      PROFILES.chromecast2ndGen
    ).error,
    'not playable on this device'
  )

  // General numeric resolution (1440p) and mp4a.6B (MP3, not AAC) must fail closed on 1080p 2nd-gen Chromecast.
  const qhdTok = sessions.registerToken(
    {
      kind: 'http',
      url: 'https://debrid.example/Movie.1440p.H264.AAC.mp4',
      filename: 'Movie.mkv'
    },
    { candidate: { title: 'Movie' } }
  )
  assert.equal(
    resolveForDevice(
      enrichExternalCastPayload({ url: `/v1/external/stream/${qhdTok}` }, sessions),
      PROFILES.chromecast2ndGen
    ).error,
    'not playable on this device'
  )
  const mp3AudioTok = sessions.registerToken(
    { kind: 'http', url: 'https://debrid.example/Movie.1080p.H264.mp4', filename: 'Movie.mkv' },
    { candidate: { title: 'Movie 1080p H264' } }
  )
  assert.equal(
    resolveForDevice(
      enrichExternalCastPayload(
        {
          formats: [
            {
              url: `/v1/external/stream/${mp3AudioTok}`,
              vcodec: 'h264',
              acodec: 'mp4a.6B',
              height: 1080
            }
          ]
        },
        sessions
      ),
      PROFILES.chromecast2ndGen
    ).error,
    'not playable on this device'
  )
  // Session codec inference must also normalize mp4a.6B to MP3 when the client omits acodec.
  const mp3HintTok = sessions.registerToken(
    {
      kind: 'http',
      url: 'https://debrid.example/Movie.1080p.H264.mp4a.6B.mp4',
      filename: 'Movie.mkv'
    },
    { candidate: { title: 'Movie' } }
  )
  assert.equal(
    resolveForDevice(
      enrichExternalCastPayload({ url: `/v1/external/stream/${mp3HintTok}` }, sessions),
      PROFILES.chromecast2ndGen
    ).error,
    'not playable on this device'
  )
  // Explicit client mimeType codecs must be reconciled before mimeType is stripped,
  // including when nested media tracks omit their own codec field.
  const plainMp4Tok = sessions.registerToken(
    { kind: 'http', url: 'https://debrid.example/movie.mp4', filename: 'movie.mp4' },
    { candidate: { title: 'Movie' } }
  )
  assert.equal(
    resolveForDevice(
      enrichExternalCastPayload(
        {
          formats: [
            {
              url: `/v1/external/stream/${plainMp4Tok}`,
              mimeType: 'video/mp4; codecs="hev1, mp4a.40.2"'
            }
          ]
        },
        sessions
      ),
      PROFILES.chromecast2ndGen
    ).error,
    'not playable on this device'
  )
  const h264SessionTok = sessions.registerToken(
    {
      kind: 'http',
      url: 'https://debrid.example/Movie.1080p.H264.AAC.mp4',
      filename: 'Movie.mkv'
    },
    { candidate: { title: 'Movie' } }
  )
  assert.equal(
    resolveForDevice(
      enrichExternalCastPayload(
        {
          url: `/v1/external/stream/${h264SessionTok}`,
          mimeType: 'video/mp4; codecs="hev1, mp4a.40.2"',
          media: { video: [{ height: 1080 }], audio: [{}] }
        },
        sessions
      ),
      PROFILES.chromecast2ndGen
    ).error,
    'not playable on this device'
  )
  // Extensionless stream with inferred H.264/AAC and client mimeType: "video/mp4" must retain MP4 container.
  const extlessMp4Tok = sessions.registerToken(
    { kind: 'http', url: 'https://debrid.example/stream/98765', filename: '' },
    { candidate: { title: 'Movie 1080p H264 AAC' } }
  )
  const extlessRes = resolveForDevice(
    enrichExternalCastPayload(
      { url: `/v1/external/stream/${extlessMp4Tok}`, mimeType: 'video/mp4' },
      sessions
    ),
    PROFILES.chromecast2ndGen
  )
  assert.equal(extlessRes.error, undefined)
  assert.equal(extlessRes.container, 'mp4')
  assert.equal(extlessRes.contentType, 'video/mp4')

  const m4aTok = sessions.registerToken(
    { kind: 'http', url: 'https://debrid.example/song.m4a', filename: 'song.m4a' },
    { candidate: { title: 'Song', badges: ['AAC'] } }
  )
  const enrichedAudio = enrichExternalCastPayload(
    {
      url: `/v1/external/stream/${m4aTok}`,
      media: { video: [], audio: [{}] }
    },
    sessions
  )
  const resAudio = resolveForDevice(enrichedAudio, PROFILES.chromecast2ndGen)
  assert.equal(resAudio.error, undefined)
  assert.equal(resAudio.contentType, 'audio/mp4')
  assert.equal(resAudio.audioCodec, 'aac')
})
