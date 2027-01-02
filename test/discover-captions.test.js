import assert from 'node:assert/strict'
import test from 'node:test'
import b4a from 'b4a'
import { createPeerCommands } from '../src/peer-commands.js'
import { createTempDiscover, makeFakeYoutube, serveDiscoverApi } from './helpers/p2p.mjs'

const URL_ = 'https://www.youtube.com/watch?v=AbCdEfGh123'
const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello\n'
const CAPTION_TRACKS = [
  {
    baseUrl: 'https://www.youtube.com/api/timedtext?v=AbCdEfGh123&lang=en',
    languageCode: 'en',
    name: { simpleText: 'English' }
  },
  {
    baseUrl: 'https://www.youtube.com/api/timedtext?v=AbCdEfGh123&lang=de&kind=asr',
    languageCode: 'de',
    name: { simpleText: 'German (auto-generated)' },
    kind: 'asr'
  }
]

const captionedDiscover = (
  t,
  calls,
  timedtext = () => ({ status: 200, headers: {}, body: b4a.from(VTT) })
) =>
  createTempDiscover(
    t,
    'peartube-captions-',
    makeFakeYoutube(calls, {
      title: 'Captioned',
      extraPlayer: {
        captions: { playerCaptionsTracklistRenderer: { captionTracks: CAPTION_TRACKS } }
      },
      onOther: (url) => (url.includes('/api/timedtext') ? timedtext() : null)
    })
  )

const timedtextCalls = (calls) => calls.filter((c) => c.includes('/api/timedtext')).length

test('HTTP: P2P-only mode drops caption tracks from the watch reply and refuses a track at request time', async (t) => {
  const calls = []
  let blocked = false
  const { base, postWatch } = await serveDiscoverApi(t, {
    discover: captionedDiscover(t, calls),
    p2pOnlyMetadata: () => blocked
  })
  const watch = () => postWatch({ url: URL_ })

  const open = await watch()
  assert.deepEqual(
    open.subtitles.map((s) => [s.lang, s.auto]),
    [
      ['en', false],
      ['de', true]
    ],
    'both tracks are offered with their language and kind'
  )
  blocked = true
  assert.deepEqual((await watch()).subtitles, [], 'no tracks are offered in P2P-only mode')
  const refused = await fetch(`${base}${open.subtitles[0].url}`)
  assert.equal(refused.status, 204, 'a track from an earlier reply is refused once the mode is on')
  assert.equal(timedtextCalls(calls), 0, 'no caption request leaves the relay')
  blocked = false
  const allowed = await fetch(`${base}${open.subtitles[0].url}`)
  assert.equal(allowed.status, 200)
  assert.equal(await allowed.text(), VTT)
})

test('HTTP: a rate-limited caption track answers 429 with Retry-After, then loads on a later request', async (t) => {
  const calls = []
  const answers = [
    { status: 429, headers: { 'retry-after': '30' }, body: b4a.alloc(0) },
    { status: 429, headers: { 'retry-after': 'soon<script>' }, body: b4a.alloc(0) },
    { status: 200, headers: {}, body: b4a.from(VTT) }
  ]
  const discover = captionedDiscover(t, calls, () => answers.shift())
  const { base, postWatch } = await serveDiscoverApi(t, { discover, p2pOnlyMetadata: () => false })
  const track = `${base}${(await postWatch({ url: URL_ })).subtitles[0].url}`

  const limited = await fetch(track)
  assert.equal(limited.status, 429, 'the player can tell a rate limit from a missing track')
  assert.equal(limited.headers.get('retry-after'), '30')
  const odd = await fetch(track)
  assert.equal(odd.status, 429)
  assert.equal(odd.headers.get('retry-after'), null, 'an invalid Retry-After is not passed on')
  const loaded = await fetch(track)
  assert.equal(loaded.status, 200, 'the same track loads once the limit ends')
  assert.equal(await loaded.text(), VTT)
})

test('IPC: caption tracks are bridge URLs the player can open, and private routing drops them', async (t) => {
  const calls = []
  const state = { node: null, discover: captionedDiscover(t, calls), p2pOnlyMetadata: () => false }
  const bridge = 'http://127.0.0.1:43210'
  const commands = createPeerCommands(() => state, {
    ensureHttpBridge: async () => ({ url: bridge })
  })

  const open = await commands.dispatchControl('discover.watch', { url: URL_ })
  assert.equal(open.subtitles.length, 2)
  for (const s of open.subtitles) {
    assert.match(
      s.url,
      /^http:\/\/127\.0\.0\.1:43210\/v1\/discover\/sub\/[0-9a-f]{48}$/,
      'a track URL is absolute'
    )
  }
  state.node = { privateRouting: true }
  const routed = await commands.dispatchControl('discover.watch', { url: URL_ })
  assert.deepEqual(routed.subtitles, [], 'no tracks are offered while private routing is on')
  assert.equal(timedtextCalls(calls), 0)
})
