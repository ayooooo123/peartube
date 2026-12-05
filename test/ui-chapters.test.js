// The web player's chapter logic (seek bar segments, current chapter, watched marks, tags, storyboard crops)
// lives inside the page string. This test runs that exact code, sliced from the served page, in a VM.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { page } from '../src/ui.js'

const plain = (v) => JSON.parse(JSON.stringify(v))

function loadChapterNav() {
  const begin = page.indexOf('// chapter-nav:begin')
  const end = page.indexOf('// chapter-nav:end')
  assert.ok(begin >= 0 && end > begin, 'the page carries the chapter-nav block')
  const skipRes = page
    .split('\n')
    .filter((line) => /^const SKIP_(INTRO|RECAP|CREDITS)_RE = /.test(line))
  assert.equal(skipRes.length, 3, 'the page defines the three skip classifiers')
  const ctx = {}
  vm.runInNewContext(
    skipRes.join('\n') +
      '\n' +
      page.slice(begin, end) +
      '\nObject.assign(globalThis.out, { chapterList, chapterSegments, currentChapterIndex, chapterWatched, chapterTag, storyboardFrame })',
    { out: ctx }
  )
  return ctx
}

const RAW = [
  { title: 'Credits', startSec: 540 },
  { title: 'Intro', startSec: 0, endSec: 30 },
  { title: 'Main', startSec: 30 },
  { title: 'Dup', startSec: 30 },
  { title: '', startSec: 300 }
]

test('chapterList sorts, drops duplicate starts, fills ends from the next start or the duration', () => {
  const { chapterList } = loadChapterNav()
  const list = chapterList(RAW, 600)
  assert.deepEqual(plain(list.map((c) => [c.index, c.title, c.start, c.end])), [
    [0, 'Intro', 0, 30],
    [1, 'Main', 30, 300],
    [2, 'Chapter 3', 300, 540],
    [3, 'Credits', 540, 600]
  ])
  assert.deepEqual(
    plain(
      chapterList(
        [
          { title: 'Late', startSec: 700 },
          { title: 'Bad', startSec: -1 }
        ],
        600
      )
    ),
    [],
    'starts past the end or negative are dropped'
  )
  assert.deepEqual(plain(chapterList('nope', 600)), [])
})

test('chapterSegments gives fractions only when there are two or more chapters', () => {
  const { chapterList, chapterSegments } = loadChapterNav()
  const segs = chapterSegments(chapterList(RAW, 600), 600)
  assert.deepEqual(plain(segs.map((s) => [s.from, s.to])), [
    [0, 0.05],
    [0.05, 0.5],
    [0.5, 0.9],
    [0.9, 1]
  ])
  assert.deepEqual(
    plain(chapterSegments(chapterList([{ title: 'Only', startSec: 0 }], 600), 600)),
    []
  )
  assert.deepEqual(plain(chapterSegments(chapterList(RAW, 600), 0)), [], 'no duration, no segments')
})

test('currentChapterIndex follows the position, with -1 before the first chapter', () => {
  const { chapterList, currentChapterIndex } = loadChapterNav()
  const list = chapterList(
    [
      { title: 'A', startSec: 10 },
      { title: 'B', startSec: 100 }
    ],
    200
  )
  assert.equal(currentChapterIndex(list, 5), -1)
  assert.equal(currentChapterIndex(list, 10), 0)
  assert.equal(currentChapterIndex(list, 99.9), 0)
  assert.equal(currentChapterIndex(list, 100), 1)
  assert.equal(currentChapterIndex(list, 500), 1)
})

test('chapterWatched reads the furthest position, with one second of slack at the chapter end', () => {
  const { chapterList, chapterWatched } = loadChapterNav()
  const [intro, main] = chapterList(RAW, 600)
  assert.equal(chapterWatched(intro, 29.5), true)
  assert.equal(chapterWatched(intro, 28.9), false)
  assert.equal(chapterWatched(main, 120), false, 'a chapter in progress is not watched')
  assert.equal(chapterWatched(main, NaN), false)
})

test('chapterTag reuses the skip classifiers', () => {
  const { chapterTag } = loadChapterNav()
  assert.equal(chapterTag('Opening'), 'Intro')
  assert.equal(chapterTag('Previously on'), 'Recap')
  assert.equal(chapterTag('End credits'), 'Credits')
  assert.equal(chapterTag('The storm'), '')
})

test('storyboardFrame crops the cell for a time and clamps to the last frame', () => {
  const { storyboardFrame } = loadChapterNav()
  const sb = {
    width: 160,
    height: 90,
    cols: 5,
    rows: 5,
    count: 60,
    intervalMs: 10000,
    sheets: ['/s0', '/s1', '/s2']
  }
  assert.deepEqual(
    { ...storyboardFrame(sb, 0) },
    { url: '/s0', col: 0, row: 0, cols: 5, x: 0, y: 0, w: 160, h: 90 }
  )
  assert.deepEqual(
    { ...storyboardFrame(sb, 72) },
    { url: '/s0', col: 2, row: 1, cols: 5, x: 320, y: 90, w: 160, h: 90 },
    'frame 7 is row 1, column 2'
  )
  assert.deepEqual(
    { ...storyboardFrame(sb, 265) },
    { url: '/s1', col: 1, row: 0, cols: 5, x: 160, y: 0, w: 160, h: 90 },
    'frame 26 is on the second sheet'
  )
  assert.equal(storyboardFrame(sb, 99999).url, '/s2', 'past the end clamps to frame 59')
  assert.equal(storyboardFrame({ ...sb, sheets: ['/s0'] }, 300), null, 'a missing sheet falls back')
  assert.equal(storyboardFrame(null, 10), null)
  assert.equal(storyboardFrame({ ...sb, intervalMs: 0 }, 10), null)
})
