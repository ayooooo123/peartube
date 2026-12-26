// The web player's chapter logic (seek bar segments, current chapter, watched marks, tags)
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
      // Names a base page lacks fail by assertion, not at load.
      '\nObject.assign(globalThis.out, { chapterList, currentChapterIndex, chapterWatched, chapterTag })' +
      '\nfor (const n of ["chapterGaps", "shownChapterIndex", "storedFurthest"]) { try { globalThis.out[n] = eval(n) } catch {} }',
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

test('chapterList keeps a stored end shorter than the gap, and leaves a last chapter open without a duration', () => {
  const { chapterList } = loadChapterNav()
  const spaced = chapterList(
    [
      { title: 'A', startSec: 0, endSec: 10 },
      { title: 'B', startSec: 20, endSec: 30 }
    ],
    60
  )
  assert.deepEqual(plain(spaced.map((c) => [c.start, c.end])), [
    [0, 10],
    [20, 30]
  ])
  const open = chapterList(
    [
      { title: 'A', startSec: 0 },
      { title: 'B', startSec: 50 }
    ],
    0
  )
  assert.equal(open.length, 2, 'the last marker stays when the duration is unknown')
  assert.equal(open[1].end, Infinity)
  assert.deepEqual(
    plain(
      chapterList(
        [
          { title: 'Zero', startSec: 5, endSec: 5 },
          { title: 'End', startSec: 600 }
        ],
        600
      )
    ),
    [{ index: 0, title: 'Zero', start: 5, end: 600 }],
    'a stored end at the start means no end; a start at the duration goes'
  )
})

test('chapterGaps marks every bound: a late first start, each later start, and each end before uncovered time', () => {
  const { chapterList, chapterGaps } = loadChapterNav()
  assert.equal(typeof chapterGaps, 'function', 'the page defines chapterGaps')
  assert.deepEqual(plain(chapterGaps(chapterList(RAW, 600), 600)), [0.05, 0.5, 0.9])
  const spaced = chapterList(
    [
      { title: 'A', startSec: 0, endSec: 10 },
      { title: 'B', startSec: 20, endSec: 30 }
    ],
    60
  )
  assert.deepEqual(plain(chapterGaps(spaced, 60)), [10 / 60, 20 / 60, 30 / 60])
  const late = chapterList(
    [
      { title: 'A', startSec: 5, endSec: 10 },
      { title: 'B', startSec: 20, endSec: 30 }
    ],
    40
  )
  assert.deepEqual(
    plain(chapterGaps(late, 40)),
    [5 / 40, 10 / 40, 20 / 40, 30 / 40],
    'the same bounds as phone and TV'
  )
  assert.deepEqual(plain(chapterGaps(chapterList([{ title: 'Only', startSec: 0 }], 600), 600)), [])
  assert.deepEqual(plain(chapterGaps(chapterList(RAW, 600), 0)), [], 'no duration, no gaps')
})

test('currentChapterIndex is -1 before, between, and after chapters; the Now card never claims an unentered one', () => {
  const { chapterList, currentChapterIndex, shownChapterIndex } = loadChapterNav()
  const list = chapterList(
    [
      { title: 'A', startSec: 0, endSec: 10 },
      { title: 'B', startSec: 20, endSec: 30 }
    ],
    60
  )
  assert.equal(currentChapterIndex(list, 0), 0)
  assert.equal(currentChapterIndex(list, 9.9), 0)
  assert.equal(currentChapterIndex(list, 15), -1, 'uncovered time between chapters')
  assert.equal(currentChapterIndex(list, 20), 1)
  assert.equal(currentChapterIndex(list, 45), -1, 'uncovered time after the last chapter')
  const late = chapterList(
    [
      { title: 'A', startSec: 10 },
      { title: 'B', startSec: 100 }
    ],
    200
  )
  assert.equal(currentChapterIndex(late, 5), -1)
  assert.equal(currentChapterIndex(late, 200), 1, 'the final instant belongs to the last chapter')
  assert.equal(typeof shownChapterIndex, 'function', 'the page defines shownChapterIndex')
  assert.equal(
    shownChapterIndex(late, 5),
    0,
    'before the first chapter the card names it as up next'
  )
  assert.equal(shownChapterIndex(list, 15), 1)
  assert.equal(shownChapterIndex(list, 45), 1)
})

test('chapterWatched needs the furthest position at the chapter end, so an unentered chapter is never watched', () => {
  const { chapterList, chapterWatched } = loadChapterNav()
  const [intro, main] = chapterList(RAW, 600)
  assert.equal(chapterWatched(intro, 30), true)
  assert.equal(chapterWatched(intro, 29.5), false)
  assert.equal(chapterWatched(main, 120), false, 'a chapter in progress is not watched')
  assert.equal(chapterWatched(main, NaN), false)
  const [tiny] = chapterList(
    [
      { title: 'Cold open', startSec: 0, endSec: 0.5 },
      { title: 'B', startSec: 1 }
    ],
    60
  )
  assert.equal(chapterWatched(tiny, 0), false, 'a 0.5 s chapter is not watched at position 0')
})

test('storedFurthest seeds an old record from its resume point', () => {
  const { storedFurthest } = loadChapterNav()
  assert.equal(typeof storedFurthest, 'function', 'the page defines storedFurthest')
  assert.equal(storedFurthest({ at: 120, dur: 600 }), 120)
  assert.equal(storedFurthest({ at: 30, dur: 600, far: 400 }), 400)
  assert.equal(storedFurthest(null), 0)
})

test('chapterTag reuses the skip classifiers', () => {
  const { chapterTag } = loadChapterNav()
  assert.equal(chapterTag('Opening'), 'Intro')
  assert.equal(chapterTag('Previously on'), 'Recap')
  assert.equal(chapterTag('End credits'), 'Credits')
  assert.equal(chapterTag('The storm'), '')
})
