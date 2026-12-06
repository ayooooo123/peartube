// Web chapter frames for a normal library entry added from Discover YouTube, on a relay behind a token: the page's
// own frame-source code remembers where the entry came from, asks the relay for the storyboard after playback
// starts, and fetches each owner-only sheet with the token.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import b4a from 'b4a'
import { page } from '../src/ui.js'
import { createDiscover } from '../src/discover.js'
import { acquireIdFor } from '../src/discover-feeds.js'
import { createApi } from '../src/http.js'

const TOKEN = 'frames-test-token'
const VIDEO_URL = 'https://www.youtube.com/watch?v=AbCdEfGh123'
const SB_BASE = 'https://i.ytimg.com/sb/AbCdEfGh123/storyboard3_L$L/$N.jpg?sqp=abc'
// One usable level: 160x90 cells, 5x5 per sheet, 60 frames every 10 s (3 sheets).
const SPEC = `${SB_BASE}|160#90#60#5#5#10000#M$M#rs$two`
const SHEET_BYTES = b4a.from('RIFF0000WEBPVP8 ')

function fakeYoutube(calls) {
  return async (url) => {
    calls.push(url)
    if (url.includes('/youtubei/v1/player')) {
      const reply = {
        playabilityStatus: { status: 'OK' },
        videoDetails: { videoId: 'AbCdEfGh123', title: 'Chaptered Video', lengthSeconds: '600' },
        streamingData: { formats: [] },
        storyboards: { playerStoryboardSpecRenderer: { spec: SPEC } }
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: b4a.from(JSON.stringify(reply))
      }
    }
    if (url.includes('/sb/'))
      return { status: 200, headers: { 'content-type': 'image/webp' }, body: SHEET_BYTES }
    return { status: 200, headers: { 'content-type': 'application/json' }, body: b4a.from('{}') }
  }
}

// A named top-level function of the page, copied as written.
function pageFunction(name) {
  const at = page.search(new RegExp(`^(async )?function ${name} \\(`, 'm'))
  assert.ok(at >= 0, `the page defines ${name}`)
  return page.slice(at, page.indexOf('\n}\n', at) + 2)
}

function pageFrames(base, requests) {
  const begin = page.indexOf('// chapter-frames:begin')
  const end = page.indexOf('// chapter-frames:end')
  assert.ok(begin >= 0 && end > begin, 'the page has a chapter frame source for library entries')
  const store = new Map()
  const ctx = {
    out: {},
    URL,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v))
    },
    signInFirst: () => new Error('sign in first'),
    fetch: (path, opts = {}) => {
      requests.push({ path, auth: opts.headers?.authorization || '' })
      return fetch(base + path, opts)
    }
  }
  vm.runInNewContext(
    ['authHeaders', 'api', 'isRelayThumbPath'].map(pageFunction).join('\n') +
      `\nlet token = ${JSON.stringify(TOKEN)}\n` +
      page.slice(begin, end) +
      '\nObject.assign(globalThis.out, { rememberEntrySource, entrySourceUrl, loadEntryStoryboard, chapterSheetUrl, releaseChapterSheets, chapterFrameSource, storyboardFrame })',
    ctx
  )
  return ctx.out
}

test('a library entry added from Discover YouTube gets storyboard frames from a relay behind a token', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-web-frames-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const calls = []
  const discover = createDiscover({
    storage: dir,
    fetchBytes: fakeYoutube(calls),
    allowPrivateUrls: true
  })
  const srv = createApi({
    node: null,
    discover,
    apiToken: TOKEN,
    p2pOnlyMetadata: () => false,
    fallbackStatus: { peers: 0 }
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const base = `http://127.0.0.1:${srv.address().port}`
  const requests = []
  const web = pageFrames(base, requests)

  // The library entry id is the acquire id of the Discover item.
  const entry = { id: acquireIdFor('youtube', VIDEO_URL), title: 'Chaptered Video' }
  const p = { entry }
  let ready = 0
  await web.loadEntryStoryboard(p, () => ready++)
  assert.equal(requests.length, 0, 'an entry with no known source asks the relay for nothing')

  web.rememberEntrySource(entry.id, 'https://example.com/watch?v=x')
  assert.equal(web.entrySourceUrl(entry), '', 'only a YouTube page counts as a source')
  web.rememberEntrySource(entry.id.toUpperCase(), VIDEO_URL)
  assert.equal(web.entrySourceUrl(entry), VIDEO_URL)

  await web.loadEntryStoryboard(p, () => ready++)
  assert.equal(ready, 1)
  assert.deepEqual(
    requests.map((r) => [r.path, r.auth]),
    [['/v1/discover/watch', `Bearer ${TOKEN}`]],
    'one storyboardOnly watch call, with the token'
  )
  assert.equal(p.storyboard?.sheets?.length, 3)
  await web.loadEntryStoryboard(p, () => ready++)
  assert.equal(requests.length, 1, 'asked once per playback')

  // Chapter 2:00-8:00: the frame at 2:05 is frame 12, column 2 and row 2 of the first sheet.
  const f = web.chapterFrameSource.frameFor(p, { start: 120, end: 480 })
  assert.deepEqual(
    { ...f },
    { url: p.storyboard.sheets[0], col: 2, row: 2, cols: 5, x: 320, y: 180, w: 160, h: 90 }
  )
  assert.equal(
    web.chapterFrameSource.frameFor({ entry }, { start: 0, end: 60 }),
    null,
    'no storyboard, no frame'
  )

  const plain = await fetch(base + f.url)
  assert.equal(
    plain.status,
    401,
    'a sheet without the token is refused, so a plain img src cannot show it'
  )

  const loaded = new Promise((resolve, reject) => {
    setTimeout(
      () => reject(new assert.AssertionError({ message: 'the sheet never loaded' })),
      3000
    ).unref()
    assert.equal(
      web.chapterSheetUrl(p, f.url, resolve),
      null,
      'the tile keeps its fallback while the sheet loads'
    )
  })
  await loaded
  const sheetReq = requests.find((r) => r.path === f.url)
  assert.equal(sheetReq?.auth, `Bearer ${TOKEN}`, 'the sheet is fetched with the token')
  const blobUrl = web.chapterSheetUrl(p, f.url, () =>
    assert.fail('a loaded sheet is not fetched again')
  )
  assert.match(blobUrl, /^blob:/)
  const blob = await (await import('node:buffer')).resolveObjectURL(blobUrl)
  assert.deepEqual(
    b4a.from(await blob.arrayBuffer()),
    SHEET_BYTES,
    'the tile shows the sheet the relay served'
  )
  web.releaseChapterSheets(p)
  assert.equal(
    (await import('node:buffer')).resolveObjectURL(blobUrl),
    undefined,
    'closing the player frees the sheet'
  )
})

test('the browser keeps at most 500 entry sources, dropping the oldest', () => {
  const web = pageFrames('http://127.0.0.1:9', [])
  for (let i = 0; i < 501; i++) web.rememberEntrySource(`clip:${i}`, `${VIDEO_URL}&n=${i}`)
  assert.equal(web.entrySourceUrl({ id: 'clip:0' }), '')
  assert.equal(web.entrySourceUrl({ id: 'clip:1' }), `${VIDEO_URL}&n=1`)
  assert.equal(web.entrySourceUrl({ id: 'clip:500' }), `${VIDEO_URL}&n=500`)
})
