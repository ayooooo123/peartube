import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import { createDiscover } from '../src/discover.js'
import { createApi } from '../src/http.js'
import { createPeerCommands } from '../src/peer-commands.js'
// Dynamic import: on a base without the module, the tests fail by assertion instead of at load.
const storyboards = await import('../src/discover-storyboard.js').catch(() => ({}))

const SB_BASE = 'https://i.ytimg.com/sb/AbCdEfGh123/storyboard3_L$L/$N.jpg?sqp=abc'
// L0: one 48px sheet; L1: 80px, 2 sheets; L2: 160px, 5x5 grid, 60 frames = 3 sheets; L3: 640px (too wide).
const SPEC = `${SB_BASE}|48#27#100#10#10#0#default#rs$zero|80#45#120#10#10#5000#M$M#rs$one|160#90#60#5#5#10000#M$M#rs$two|640#360#60#2#2#10000#M$M#rs$big`

function parse(...args) {
  assert.equal(
    typeof storyboards.parseYoutubeStoryboard,
    'function',
    'discover-storyboard exports parseYoutubeStoryboard'
  )
  return storyboards.parseYoutubeStoryboard(...args)
}

test('parseYoutubeStoryboard picks the widest level within 320 px and builds signed sheet URLs', () => {
  const sb = parse(SPEC, 600)
  assert.deepEqual(
    {
      width: sb.width,
      height: sb.height,
      cols: sb.cols,
      rows: sb.rows,
      count: sb.count,
      intervalMs: sb.intervalMs
    },
    { width: 160, height: 90, cols: 5, rows: 5, count: 60, intervalMs: 10000 }
  )
  assert.deepEqual(sb.sheets, [
    'https://i.ytimg.com/sb/AbCdEfGh123/storyboard3_L2/M0.jpg?sqp=abc&sigh=rs$two',
    'https://i.ytimg.com/sb/AbCdEfGh123/storyboard3_L2/M1.jpg?sqp=abc&sigh=rs$two',
    'https://i.ytimg.com/sb/AbCdEfGh123/storyboard3_L2/M2.jpg?sqp=abc&sigh=rs$two'
  ])
})

test('parseYoutubeStoryboard drops to a smaller level when sheets exceed the cap, and derives a zero interval from duration', () => {
  const capped = parse(SPEC, 600, { maxSheets: 2 })
  assert.equal(capped.width, 80, 'L2 needs 3 sheets, so L1 (2 sheets) wins')
  assert.equal(capped.sheets.length, 2)
  const single = parse(`${SB_BASE}|48#27#100#10#10#0#default#rs$zero`, 500)
  assert.equal(single.intervalMs, 5000, 'interval 0 means duration / count')
  assert.deepEqual(single.sheets, [
    'https://i.ytimg.com/sb/AbCdEfGh123/storyboard3_L0/default.jpg?sqp=abc&sigh=rs$zero'
  ])
  assert.equal(
    parse(`${SB_BASE}|48#27#100#10#10#0#default#rs$zero`, 0),
    null,
    'no interval and no duration gives no storyboard'
  )
})

test('parseYoutubeStoryboard rejects malformed specs', () => {
  assert.equal(parse('', 600), null)
  assert.equal(parse('not-a-url|160#90#60#5#5#10000#M$M#x', 600), null)
  assert.equal(parse(`${SB_BASE}|160#90#x#5#5#10000#M$M#x`, 600), null)
  assert.equal(
    parse(`${SB_BASE}|160#90#60#5#5#10000##x`, 600),
    null,
    'a level without a name template is skipped'
  )
})

function fakeYoutube(calls) {
  return async (url) => {
    calls.push(url)
    if (url.includes('/youtubei/v1/player')) {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(
          JSON.stringify({
            playabilityStatus: { status: 'OK' },
            videoDetails: {
              videoId: 'AbCdEfGh123',
              title: 'Chaptered Video',
              author: 'Creator',
              lengthSeconds: '600',
              shortDescription: '0:00 Intro\n2:00 Middle\n8:00 Credits'
            },
            streamingData: {
              formats: [
                {
                  itag: 18,
                  height: 360,
                  url: 'https://cdn.example/v.mp4',
                  contentLength: '100',
                  mimeType: 'video/mp4'
                }
              ]
            },
            storyboards: { playerStoryboardSpecRenderer: { spec: SPEC } }
          })
        )
      }
    }
    if (url.includes('/youtubei/v1/next'))
      return { status: 200, headers: { 'content-type': 'application/json' }, body: b4a.from('{}') }
    if (url.includes('/sb/'))
      return {
        status: 200,
        headers: { 'content-type': 'image/webp' },
        body: b4a.from('RIFF0000WEBPVP8 ')
      }
    return { status: 404, headers: {}, body: b4a.from('') }
  }
}

test('YouTube watch returns a storyboard whose sheets route through private discover thumb tokens', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-sb-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const calls = []
  const discover = createDiscover({
    storage: dir,
    fetchBytes: fakeYoutube(calls),
    allowPrivateUrls: true
  })
  const yt = await discover.watch({ url: 'https://www.youtube.com/watch?v=AbCdEfGh123' })
  assert.ok(yt.storyboard, 'watch reply carries a storyboard')
  assert.equal(yt.storyboard.intervalMs, 10000)
  assert.equal(yt.storyboard.sheets.length, 3)
  for (const sheet of yt.storyboard.sheets)
    assert.match(
      sheet,
      /^\/v1\/discover\/thumb\/[0-9a-f]{20}$/,
      'sheet URL is a private thumb token, never the upstream URL'
    )
  const img = await discover.thumb(yt.storyboard.sheets[1].split('/').pop())
  assert.equal(img?.type, 'image/webp')
  assert.ok(
    calls.includes('https://i.ytimg.com/sb/AbCdEfGh123/storyboard3_L2/M1.jpg?sqp=abc&sigh=rs$two'),
    'thumb token fetches the signed sheet URL'
  )
})

test('ubit-first YouTube watch replies at once; a storyboardOnly follow-up brings the frames', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-sb-ubit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const calls = []
  const youtube = fakeYoutube(calls)
  let playerDelayMs = 3000
  const fetchBytes = async (url, opts) => {
    if (url.includes('/youtubei/v1/player'))
      await new Promise((resolve) => setTimeout(resolve, playerDelayMs))
    return youtube(url, opts)
  }
  const ubitInfo = async (url) => ({
    id: 'AbCdEfGh123',
    site: 'youtube',
    title: 'Chaptered Video',
    duration: 600,
    webpageURL: url,
    formats: [
      {
        id: '18',
        height: 360,
        ext: 'mp4',
        proto: 'http',
        vcodec: 'avc1',
        acodec: 'mp4a',
        url: 'https://cdn.example/v.mp4'
      }
    ]
  })
  const discover = createDiscover({ storage: dir, fetchBytes, ubitInfo, allowPrivateUrls: false })
  const url = 'https://www.youtube.com/watch?v=AbCdEfGh123'
  const started = Date.now()
  const yt = await discover.watch({ url })
  const waited = Date.now() - started
  assert.equal(yt.title, 'Chaptered Video')
  assert.ok(waited < 500, `watch reply must not wait for the storyboard (waited ${waited} ms)`)
  assert.equal(
    calls.filter((c) => c.includes('/youtubei/v1/player')).length,
    0,
    'the watch itself makes no optional InnerTube request'
  )
  playerDelayMs = 0
  const late = await discover.watch({ url, storyboardOnly: true })
  assert.equal(late.storyboard?.width, 160, 'the follow-up returns the storyboard')
  assert.equal(late.title, undefined, 'the follow-up is not a second watch')
})

function chapteredDiscover(t, calls) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-sb-privacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return createDiscover({ storage: dir, fetchBytes: fakeYoutube(calls), allowPrivateUrls: true })
}

const sheetCalls = (calls) => calls.filter((c) => c.includes('/sb/')).length
const playerCalls = (calls) => calls.filter((c) => c.includes('/youtubei/v1/player')).length

test('HTTP: storyboard egress is checked against the privacy modes at request time', async (t) => {
  const calls = []
  let blocked = false
  const discover = chapteredDiscover(t, calls)
  const srv = createApi({
    node: null,
    discover,
    p2pOnlyMetadata: () => blocked,
    fallbackStatus: { peers: 0 }
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const base = `http://127.0.0.1:${srv.address().port}`
  const url = 'https://www.youtube.com/watch?v=AbCdEfGh123'
  const post = (body) =>
    fetch(`${base}/v1/discover/watch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then((r) => r.json())
  const yt = await post({ url })
  assert.ok(yt.storyboard?.sheets?.length, 'the watch reply carries storyboard sheets')
  const sheet = yt.storyboard.sheets[0]
  blocked = true
  const players = playerCalls(calls)
  const refused = await fetch(`${base}${sheet}`)
  assert.equal(refused.status, 204, 'a sheet is refused once a privacy mode is on')
  assert.equal(sheetCalls(calls), 0, 'no sheet request leaves the relay')
  assert.deepEqual(await post({ url, storyboardOnly: true }), { storyboard: null })
  assert.equal(playerCalls(calls), players, 'no player lookup leaves the relay')
  blocked = false
  const allowed = await fetch(`${base}${sheet}`)
  assert.equal(allowed.status, 200, 'the sheet loads again once the mode is off')
  assert.equal(sheetCalls(calls), 1)
  const again = await post({ url, storyboardOnly: true })
  assert.ok(
    again.storyboard.sheets.length > 0,
    'the storyboardOnly follow-up answers once the mode is off'
  )
})

test('IPC: storyboard egress is checked against the privacy modes at request time', async (t) => {
  const calls = []
  const state = { node: null, discover: chapteredDiscover(t, calls), p2pOnlyMetadata: () => false }
  const commands = createPeerCommands(() => state)
  const url = 'https://www.youtube.com/watch?v=AbCdEfGh123'
  const yt = await commands.dispatchControl('discover.watch', { url })
  assert.ok(yt.storyboard?.sheets?.length, 'the watch reply carries storyboard sheets')
  const id = yt.storyboard.sheets[0].split('/').pop()
  state.node = { privateRouting: true }
  const players = playerCalls(calls)
  const refused = await commands.getArt({ kind: 'discover-thumb', id })
  assert.equal(refused.found, false, 'private routing refuses the sheet')
  assert.equal(sheetCalls(calls), 0, 'no sheet request leaves the device')
  assert.deepEqual(
    await commands.dispatchControl('discover.watch', { url, storyboardOnly: true }),
    {
      storyboard: null
    }
  )
  assert.equal(playerCalls(calls), players, 'no player lookup leaves the device')
  state.node = null
  const allowed = await commands.getArt({ kind: 'discover-thumb', id })
  assert.equal(allowed.found, true, 'the sheet loads again once private routing is off')
  const again = await commands.dispatchControl('discover.watch', { url, storyboardOnly: true })
  assert.ok(
    again.storyboard.sheets.length > 0,
    'the storyboardOnly follow-up answers once private routing is off'
  )
})
