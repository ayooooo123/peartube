import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'

test('detail page skips full DOM rebuild on identical refresh ticks and preserves scroll', () => {
  assert.match(
    page,
    /function computeDetailSignature\s*\(\)/,
    'detail page must fingerprint rendered state so 4s refresh ticks do not rebuild DOM'
  )
  assert.match(
    page,
    /if \(!force && sig === detailRenderSig && detailPlaceKey === curPlace && box\.childElementCount > 0\)/,
    'renderDetail must short-circuit unchanged refresh ticks without calling replaceChildren'
  )
  assert.match(
    page,
    /const keepScrollY = samePlace \? window\.scrollY : -1/,
    'renderDetail must capture window.scrollY before rebuilding the same detail place'
  )
  assert.match(
    page,
    /if \(existingSim && existingSim\.dataset\.simKey === simKey && existingSim\.childElementCount > 0\)/,
    'renderTitlePage must reuse an already-mounted similar rail so page height never collapses'
  )
})

test('similar content section spans full width outside the narrow poster column', () => {
  assert.match(
    page,
    /\.page-similar\s*\{\s*grid-column:\s*1\s*\/\s*-1;\s*width:\s*100%;\s*min-width:\s*0;/,
    '.page-similar must span full grid width instead of collapsing into column 1 (300px)'
  )
  assert.match(
    page,
    /box\.replaceChildren\(\.\.\.\(simHost \? \[pageEl, simHost\] : \[pageEl\]\)\)/,
    'renderTitlePage must mount simHost as a full-width sibling after pageEl'
  )
  assert.doesNotMatch(
    page,
    /pageEl\.append\(simHost\)/,
    'simHost must not be appended directly into .page 2-column grid'
  )
})

test('View all similar button opens a dedicated infinite-scroll similar page', () => {
  assert.match(
    page,
    /'data-view-all-similar':\s*'1'/,
    'renderSimilarSection must expose a View all similar button'
  )
  assert.match(
    page,
    /View all similar/,
    'renderSimilarSection must label the button View all similar'
  )
  assert.match(
    page,
    /<section id="tab-similar" data-panel="similar"/,
    'UI must include the dedicated #tab-similar panel'
  )
  assert.match(
    page,
    /PLACES\s*=\s*\{[^}]*similar:\s*'Similar'/,
    'PLACES must register the similar route'
  )
  assert.match(
    page,
    /PAGE_ROOM\s*=\s*\{[^}]*similar:\s*'watch'/,
    'PAGE_ROOM must map similar to the watch room'
  )
  assert.match(
    page,
    /function loadMoreSimilarPage\s*\(st\)/,
    'similar page must paginate incrementally with loadMoreSimilarPage'
  )
  assert.match(
    page,
    /new IntersectionObserver\(/,
    'similar page must drive infinite scroll with an IntersectionObserver sentinel'
  )
  assert.match(
    page,
    /'&limit=40&skip='\s*\+\s*st\.primarySkip/,
    'similar page must paginate primary /v1/catalog/similar results using skip'
  )
})

function extractNormalizeBitmapSubRgba() {
  const start = page.indexOf('function normalizeBitmapSubRgba (')
  assert.ok(start >= 0, 'normalizeBitmapSubRgba must be defined in src/ui.js')
  const end = page.indexOf('\nfunction closePlayer (', start)
  assert.ok(end > start, 'normalizeBitmapSubRgba must precede closePlayer')
  const fnSrc = page.slice(start, end)
  return new Function(`${fnSrc}; return normalizeBitmapSubRgba`)()
}

test('normalizeBitmapSubRgba lifts dimmed HDR Blu-ray PGS white/yellow while preserving outlines and fades', () => {
  const normalizeBitmapSubRgba = extractNormalizeBitmapSubRgba()
  assert.match(
    page,
    /normalizeBitmapSubRgba\(m\.buf,\s*\(m\.end \|\| 0\) - \(m\.start \|\| 0\)\)/,
    'subBitmap handler must normalize PGS bitmaps on receipt'
  )
  assert.match(
    page,
    /if \(activeBmp !== p\.lastSubBmp\)/,
    'tick() must cache lastSubBmp instead of redrawing putImageData every animation frame'
  )

  // 1. Dimmed UHD HDR white (RGB 168) + black outline (RGB 0) -> lifts fill to 248, outline stays 0
  const hdrWhite = new Uint8Array(64 * 4)
  for (let i = 0; i < 40; i++) {
    hdrWhite[i * 4] = 168
    hdrWhite[i * 4 + 1] = 168
    hdrWhite[i * 4 + 2] = 168
    hdrWhite[i * 4 + 3] = 255
  }
  for (let i = 40; i < 64; i++) {
    hdrWhite[i * 4 + 3] = 255 // black outline
  }
  normalizeBitmapSubRgba(hdrWhite.buffer, 2.5)
  assert.equal(hdrWhite[0], 248)
  assert.equal(hdrWhite[1], 248)
  assert.equal(hdrWhite[2], 248)
  assert.equal(hdrWhite[3], 255)
  assert.equal(hdrWhite[40 * 4], 0, 'black outline must stay pure black')

  // 2. Dimmed yellow (180, 170, 20) -> preserves hue, lifts peak to 248
  const yellow = new Uint8Array(32 * 4)
  for (let i = 0; i < 32; i++) {
    yellow[i * 4] = 180
    yellow[i * 4 + 1] = 170
    yellow[i * 4 + 2] = 20
    yellow[i * 4 + 3] = 255
  }
  normalizeBitmapSubRgba(yellow.buffer, 2.0)
  assert.equal(yellow[0], 248)
  assert.equal(yellow[1], 234)
  assert.equal(yellow[2], 28)

  // 3. Already-bright SDR white (245) -> untouched
  const bright = new Uint8Array(32 * 4)
  for (let i = 0; i < 32; i++) {
    bright[i * 4] = 245
    bright[i * 4 + 1] = 245
    bright[i * 4 + 2] = 245
    bright[i * 4 + 3] = 255
  }
  normalizeBitmapSubRgba(bright.buffer, 2.0)
  assert.equal(bright[0], 245)

  // 4. Dark graphic box (40, 40, 40) -> untouched
  const dark = new Uint8Array(32 * 4)
  for (let i = 0; i < 32; i++) {
    dark[i * 4] = 40
    dark[i * 4 + 1] = 40
    dark[i * 4 + 2] = 40
    dark[i * 4 + 3] = 255
  }
  normalizeBitmapSubRgba(dark.buffer, 2.0)
  assert.equal(dark[0], 40)

  // 5. Short fade cue (dur 0.2s, alpha 180) -> alpha preserved so fades stay smooth
  const fade = new Uint8Array(32 * 4)
  for (let i = 0; i < 32; i++) {
    fade[i * 4] = 170
    fade[i * 4 + 1] = 170
    fade[i * 4 + 2] = 170
    fade[i * 4 + 3] = 180
  }
  normalizeBitmapSubRgba(fade.buffer, 0.2)
  assert.equal(fade[3], 180, 'short fade cue alpha must not be boosted')

  // 6. Long cue with dimmed constant alpha (dur 2.5s, alpha 190) -> alpha lifted cleanly
  const dimmedAlpha = new Uint8Array(32 * 4)
  for (let i = 0; i < 32; i++) {
    dimmedAlpha[i * 4] = 175
    dimmedAlpha[i * 4 + 1] = 175
    dimmedAlpha[i * 4 + 2] = 175
    dimmedAlpha[i * 4 + 3] = 190
  }
  normalizeBitmapSubRgba(dimmedAlpha.buffer, 2.5)
  assert.equal(dimmedAlpha[0], 248)
  assert.equal(dimmedAlpha[3], 255)
})
