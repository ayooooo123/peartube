import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import * as platforms from '../src/discover-platforms.js'
import { createDiscoverVideo } from '../src/discover-video.js'

// 180 s of media in every format, so the first minute is the first third of the bytes.
const SIZES = { 18: 9_000_000, 248: 30_000_000, 251: 3_000_000 }

const reply = (data) => ({ status: 200, headers: {}, body: b4a.from(JSON.stringify(data)) })

const format = (urlFor, itag, extra) => ({
  itag,
  url: urlFor(itag),
  contentLength: String(SIZES[itag]),
  approxDurationMs: '180000',
  ...extra
})

const adaptive = (urlFor) => ({
  adaptiveFormats: [
    format(urlFor, 248, {
      mimeType: 'video/webm; codecs="vp9"',
      height: 1080,
      indexRange: { start: '0', end: '999' }
    }),
    format(urlFor, 251, {
      mimeType: 'audio/webm; codecs="opus"',
      indexRange: { start: '0', end: '499' }
    })
  ]
})

const muxed = (urlFor) => ({
  formats: [
    format(urlFor, 18, { mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', height: 360 })
  ]
})

// A fake YouTube. /visitor_id hands out VIS_1, VIS_2, ... in order. A player reply signs its
// googlevideo URLs for the visitor that the mint sent. googlevideo refuses (403) every range
// of a flagged visitor's URL that starts past the first minute of media.
function fakeYoutube({ flagged, streamingData }) {
  const visitors = []
  const sent = []
  const fetchBytes = async (url, opts = {}) => {
    if (url.includes('/youtubei/v1/visitor_id')) {
      visitors.push(`VIS_${visitors.length + 1}`)
      return reply({ responseContext: { visitorData: visitors.at(-1) } })
    }
    if (url.includes('/youtubei/v1/player')) {
      const visitor = opts.headers?.['x-goog-visitor-id'] || ''
      sent.push(visitor)
      return reply({
        responseContext: { visitorData: visitor },
        videoDetails: { lengthSeconds: '180' },
        streamingData: streamingData(
          (itag) =>
            `https://rr1---sn-fake.googlevideo.com/videoplayback?itag=${itag}&vis=${visitor}`
        )
      })
    }
    if (url.includes('/youtubei/')) return reply({})
    const u = new URL(url)
    if (!u.hostname.endsWith('.googlevideo.com'))
      return { status: 404, headers: {}, body: b4a.alloc(0) }
    const start = Number(u.searchParams.get('range')?.split('-')[0] ?? 0)
    const firstMinute = SIZES[u.searchParams.get('itag')] / 3
    if (flagged(u.searchParams.get('vis')) && start >= firstMinute)
      return { status: 403, headers: {}, body: b4a.alloc(0) }
    return { status: 200, headers: {}, body: b4a.alloc(1024) }
  }
  return { fetchBytes, sent }
}

test('a playback mint that googlevideo cuts after one minute mints again with a fresh visitor and keeps that visitor', async () => {
  platforms.resetYoutubeInnerTubeStateForTest()
  const yt = fakeYoutube({ flagged: (vis) => vis === 'VIS_1', streamingData: adaptive })
  const player = await platforms.fetchYoutubeInnerTubePlayer('cutVid12345', yt.fetchBytes, {
    preferSeekable: true
  })
  assert.match(player.streamingData.adaptiveFormats[1].url, /itag=251&vis=VIS_2$/)
  await platforms.fetchYoutubeInnerTubePlayer('cutVid12345', yt.fetchBytes, {
    preferSeekable: true,
    forceRefresh: true
  })
  assert.deepEqual(yt.sent, ['VIS_1', 'VIS_2', 'VIS_2'])
})

test('a visitor that googlevideo still cuts after three fresh visitors is neither kept nor cached', async () => {
  platforms.resetYoutubeInnerTubeStateForTest()
  const yt = fakeYoutube({ flagged: () => true, streamingData: adaptive })
  await platforms.fetchYoutubeInnerTubePlayer('allCut12345', yt.fetchBytes, {
    preferSeekable: true
  })
  assert.deepEqual(yt.sent, ['VIS_1', 'VIS_2', 'VIS_3', 'VIS_4'])
  await platforms.fetchYoutubeInnerTubePlayer('allCut12345', yt.fetchBytes, {
    preferSeekable: true
  })
  assert.equal(yt.sent[4], 'VIS_5')
})

test('audio-only and MP4 playback get the same check', async () => {
  platforms.resetYoutubeInnerTubeStateForTest()
  const music = fakeYoutube({ flagged: (vis) => vis === 'VIS_1', streamingData: adaptive })
  const track = await createDiscoverVideo({ fetchBytes: music.fetchBytes }).watch({
    url: 'https://www.youtube.com/watch?v=audCut12345',
    audioOnly: true
  })
  assert.equal(track.selectedQuality, 'audio')
  assert.match(track.directUrl, /itag=251&vis=VIS_2$/)

  platforms.resetYoutubeInnerTubeStateForTest()
  const mp4 = fakeYoutube({ flagged: (vis) => vis === 'VIS_1', streamingData: muxed })
  const watch = await createDiscoverVideo({ fetchBytes: mp4.fetchBytes }).watch({
    url: 'https://www.youtube.com/watch?v=mp4Cut12345'
  })
  assert.match(watch.directUrl, /itag=18&vis=VIS_2$/)
})
