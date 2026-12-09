import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
const CONTROLLER_RS = readFileSync(new URL('../web/src/controller.rs', import.meta.url), 'utf8')
const LIB_RS = readFileSync(new URL('../web/src/lib.rs', import.meta.url), 'utf8')

function tryExtractFn(src, name) {
  let start = src.indexOf(`function ${name} (`)
  if (start < 0) start = src.indexOf(`function ${name}(`)
  if (start < 0) return null
  const paramsClose = src.indexOf(')', start)
  if (paramsClose <= start) return null
  const braceStart = src.indexOf('{', paramsClose)
  if (braceStart <= paramsClose) return null
  let depth = 0
  let inStr = null
  let esc = false
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i]
    if (inStr) {
      if (esc) {
        esc = false
      } else if (ch === '\\') {
        esc = true
      } else if (ch === inStr) {
        inStr = null
      }
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      i = nl >= 0 ? nl : src.length
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return null
}

function extractFn(src, name) {
  const fn = tryExtractFn(src, name)
  assert.ok(fn !== null, `expected function ${name} to be defined`)
  return fn
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker)
  assert.ok(s >= 0, `missing start marker: ${startMarker}`)
  const e = src.indexOf(endMarker, s)
  assert.ok(e > s, `missing end marker: ${endMarker}`)
  return src.slice(s, e)
}

function makeRanges(arr) {
  return {
    length: arr.length,
    start: (i) => arr[i][0],
    end: (i) => arr[i][1]
  }
}

test('syncWorkerClock reports true video p.sb.buffered b0 while keeping conservative playable intersection bEnd', () => {
  const clockSrc = extractFn(UI_SRC, 'syncWorkerClock')
  const rangeHelpersSrc = sliceBetween(
    UI_SRC,
    '  function mseBufferedAhead (atTime)',
    '  function computeRebufferExitSec (st)'
  )

  const posted = []
  // Simulate 15-minute 4K soak: audioSb was evicted to [14..19], so W3C intersection
  // video.buffered is [14..19], while video p.sb.buffered still holds [0..20] un-evicted!
  const video = {
    currentTime: 18,
    readyState: 4,
    seeking: false,
    buffered: makeRanges([[14, 19]])
  }
  const p = {
    useMse: true,
    useMseAudio: true,
    audioStream: 1,
    primed: true,
    rebuffering: false,
    duration: 7200,
    freeBaseMedia: 18,
    lastMseAdvanceWall: 1000,
    lastHardSync: 0,
    audioStarted: true,
    staleMseRange: null,
    mseNewStart: null,
    mseNewEnd: null,
    sb: {
      buffered: makeRanges([[0, 20]])
    },
    audioSb: {
      buffered: makeRanges([[14, 19]])
    }
  }

  const ctx = vm.createContext({
    p,
    video,
    worker: { postMessage: (m) => posted.push(m) },
    performance: { now: () => 1100 },
    nowWallMs: () => 1100,
    effectiveHidden: () => false,
    queuedAudioAheadSec: () => 1.0,
    mseAudioBufferedAhead: () => 1.0,
    Math,
    Number,
    Boolean
  })
  vm.runInContext(`${rangeHelpersSrc}\n${clockSrc}`, ctx)

  ctx.syncWorkerClock(18, true)
  assert.equal(posted.length, 1, 'syncWorkerClock posted one clock message')
  assert.equal(
    posted[0].b0,
    0,
    'syncWorkerClock must send un-evicted video p.sb.buffered start (0), not audio-clipped video.buffered start (14)'
  )
  assert.equal(
    posted[0].bEnd,
    19,
    'syncWorkerClock must keep conservative playable intersection bEnd (19) across video + audio tracks'
  )

  // Backward-seek disjoint stale range in p.sb.buffered is still ignored cleanly.
  posted.length = 0
  p.staleMseRange = { start: 1800, end: 1830 }
  p.mseNewStart = 15
  p.mseNewEnd = 17
  p.sb.buffered = makeRanges([
    [15, 17],
    [1800, 1830]
  ])
  video.buffered = makeRanges([
    [15.2, 16.8],
    [1800, 1830]
  ])
  ctx.syncWorkerClock(15.5, true)
  assert.equal(posted[0].b0, 15, 'reports active video range start 15, ignoring stale 1800..1830')
  assert.equal(posted[0].bEnd, 16.8, 'keeps active playable intersection bEnd 16.8')
})

test('drainMseQueue proactively evicts video and audio SourceBuffer backbuffers based on tightened bitrate thresholds before QuotaExceededError', () => {
  const batchSrc = extractFn(UI_SRC, 'takeMseBatch')
  const safeCutSrc = extractFn(UI_SRC, 'safeMseEvictCut')
  const applyEvictSrc = extractFn(UI_SRC, 'applyMseEvict')
  const drainSrc = extractFn(UI_SRC, 'drainMseQueue')
  const evictVideoSrc = tryExtractFn(UI_SRC, 'evictMseVideoRange') || ''
  const evictAudioSrc = tryExtractFn(UI_SRC, 'evictMseAudioRange') || ''

  const removes = []
  const audioRemoves = []
  const appends = []
  let curTime = 5.0
  const video = { currentTime: 5.0 }
  const p = {
    seq: 1,
    primed: true,
    paused: false,
    duration: 3600,
    entry: { size: 36_000_000_000 }, // 10 MB/s (80 Mbps 4K >= 5 MB/s -> 3.0 s trigger, 1.5 s keep)
    manifest: { duration: 3600 },
    rustMaxEvictCap: 3.95,
    mseStartAt: 0,
    pendingClearAll: false,
    pendingEvictTo: 0,
    mseQuotaBackpressure: false,
    staleMseRange: null,
    staleMseAudioRange: null,
    mseQueue: [{ type: 'mseSeg', seq: 1, start: 20, end: 21, buf: new Uint8Array(64).buffer }],
    ms: { readyState: 'open' },
    sb: {
      updating: false,
      buffered: makeRanges([[0, 20]]),
      appendBuffer: (buf) => appends.push(buf.byteLength),
      remove: (s, e) => removes.push([s, e])
    },
    audioSb: {
      updating: false,
      buffered: makeRanges([[0, 20]]),
      remove: (s, e) => audioRemoves.push([s, e])
    }
  }

  const ctx = vm.createContext({
    p,
    player: p,
    video,
    ArrayBuffer,
    Uint8Array,
    Math,
    Number,
    console,
    setTimeout: () => 0,
    currentMediaTime: () => curTime,
    clearStaleMseRangeIfSafe: () => false,
    syncWorkerClock: () => {},
    fallbackSw: () => {
      throw new Error('unexpected fallbackSw')
    }
  })
  vm.runInContext(
    `${batchSrc}\n${safeCutSrc}\n${applyEvictSrc}\n${evictVideoSrc}\n${evictAudioSrc}\n${drainSrc}`,
    ctx
  )

  // High-bitrate (>= 5 MB/s): now=5.0, b0=0 (> 3.0 s) -> proactively removes [0, 3.5] (now - 1.5) before appending.
  ctx.drainMseQueue()
  assert.deepEqual(
    removes,
    [[0, 3.5]],
    'drainMseQueue proactively trims video p.sb backbuffer to now - 1.5 when > 3.0 s behind on >= 5 MB/s stream'
  )
  assert.equal(appends.length, 0, 'waits for updateend after proactive remove before appending')

  // High-bitrate audio (>= 5 MB/s): now=5.0, b0=0 (> 3.5 s) -> removes [0, 3.5] (now - 1.5).
  assert.equal(ctx.evictMseAudioRange(5.0, false), true)
  assert.deepEqual(
    audioRemoves,
    [[0, 3.5]],
    'evictMseAudioRange trims 4K audio backbuffer to now - 1.5 when > 3.5 s behind'
  )

  // Mid-bitrate (< 5 MB/s): trigger is 6.0 s, keep is 3.0 s -> 5.5 s behind does NOT evict yet, 7.5 s DOES evict to 4.5.
  removes.length = 0
  appends.length = 0
  p.entry.size = 10_800_000_000 // 3 MB/s (24 Mbps < 5 MB/s -> 6.0 s trigger, 3.0 s keep)
  p.rustMaxEvictCap = 5.95
  curTime = 5.5
  video.currentTime = 5.5
  p.mseQueue = [{ type: 'mseSeg', seq: 1, start: 20, end: 21, buf: new Uint8Array(64).buffer }]
  ctx.drainMseQueue()
  assert.equal(removes.length, 0, '5.5 s behind <= 6.0 s threshold on < 5 MB/s does not evict yet')
  assert.equal(
    appends.length,
    1,
    'proceeds directly to appendBuffer when within backbuffer threshold'
  )

  removes.length = 0
  appends.length = 0
  curTime = 7.5
  video.currentTime = 7.5
  p.mseQueue = [{ type: 'mseSeg', seq: 1, start: 21, end: 22, buf: new Uint8Array(64).buffer }]
  ctx.drainMseQueue()
  assert.deepEqual(
    removes,
    [[0, 4.5]],
    '7.5 s behind > 6.0 s threshold on < 5 MB/s proactively trims video p.sb to now - 3.0 (4.5)'
  )

  // Pooled MSE ArrayBuffer larger than byteLen passes a Uint8Array(buf, 0, byteLen) view to appendBuffer.
  removes.length = 0
  appends.length = 0
  curTime = 2.0
  video.currentTime = 2.0
  p.mseQueue = [
    { type: 'mseSeg', seq: 1, start: 22, end: 23, buf: new ArrayBuffer(4096), byteLen: 512 }
  ]
  ctx.drainMseQueue()
  assert.deepEqual(
    appends,
    [512],
    'drainMseQueue slices pooled ArrayBuffer to byteLen (512) without copying'
  )
})

test('PGS #pSubCanvas clamps 4K backing store to max 1920x1080 proportionally and scales drawImage coordinates', () => {
  const clampSrc = extractFn(UI_SRC, 'clampSubCanvasDims')
  const ctx = vm.createContext({ Math })
  vm.runInContext(`const MAX_SUB_CANVAS_W = 1920; const MAX_SUB_CANVAS_H = 1080; ${clampSrc}`, ctx)

  const uhd = ctx.clampSubCanvasDims(3840, 2160)
  assert.deepEqual(
    { ...uhd },
    { w: 1920, h: 1080, scale: 0.5 },
    '3840x2160 clamps to 1920x1080 (0.5x)'
  )

  const dci4k = ctx.clampSubCanvasDims(4096, 2160)
  assert.equal(dci4k.w, 1920, '4096x2160 clamps width to 1920')
  assert.equal(dci4k.h, 1013, '4096x2160 preserves aspect ratio height=1013')

  const fhd = ctx.clampSubCanvasDims(1920, 1080)
  assert.deepEqual({ ...fhd }, { w: 1920, h: 1080, scale: 1 }, '1920x1080 stays unscaled')

  // Verify tick() uses clampSubCanvasDims and scales drawImage args for 4K PGS cues.
  const renderBlock = sliceBetween(
    UI_SRC,
    '    if (activeBmp !== p.lastSubBmp) {',
    '    if (!p.seeking && p.duration > 0) {'
  )
  const draws = []
  const clears = []
  const subCanvas = { width: 0, height: 0, style: { visibility: 'hidden' } }
  const subCtx = {
    drawImage: (...args) => draws.push(args),
    clearRect: (...args) => clears.push(args),
    putImageData: () => {}
  }
  const fakeBmp = { width: 1200, height: 160 }
  const activeBmp = {
    kind: 'bitmap',
    start: 10,
    end: 14,
    x: 400,
    y: 1800,
    w: 1200,
    h: 160,
    cw: 3840,
    ch: 2160,
    bitmap: fakeBmp
  }
  const p = { lastSubBmp: null, lastSubRect: null }
  const renderCtx = vm.createContext({
    p,
    activeBmp,
    subCanvas,
    subCtx,
    clampSubCanvasDims: ctx.clampSubCanvasDims,
    Math,
    Boolean
  })
  vm.runInContext(renderBlock, renderCtx)

  assert.equal(subCanvas.width, 1920, '#pSubCanvas width clamped to 1920 on 4K PGS')
  assert.equal(subCanvas.height, 1080, '#pSubCanvas height clamped to 1080 on 4K PGS')
  assert.deepEqual(
    draws,
    [[fakeBmp, 200, 900, 600, 80]],
    '4K PGS drawImage coordinates and size scaled proportionally by 0.5x'
  )
  assert.deepEqual(
    { ...p.lastSubRect },
    { x: 200, y: 900, w: 600, h: 80 },
    'dirty rect tracked in scaled canvas pixels'
  )
  assert.equal(subCanvas.style.visibility, 'visible')

  // Idle release: after > 2000 ms with activeBmp === null, #pSubCanvas resets to 0x0 to free Skia backing store.
  let fakeNow = 10_000
  renderCtx.performance = { now: () => fakeNow }
  renderCtx.activeBmp = null
  vm.runInContext(renderBlock, renderCtx)
  assert.equal(subCanvas.width, 1920, 'keeps canvas briefly right after cue clears')
  assert.equal(p.subIdleSinceMs, 10_000)

  fakeNow = 12_500
  vm.runInContext(renderBlock, renderCtx)
  assert.equal(subCanvas.width, 0, '#pSubCanvas width freed to 0 after > 2 s idle')
  assert.equal(subCanvas.height, 0, '#pSubCanvas height freed to 0 after > 2 s idle')

  // Reallocates automatically when next active PGS cue arrives.
  renderCtx.activeBmp = activeBmp
  vm.runInContext(renderBlock, renderCtx)
  assert.equal(subCanvas.width, 1920, '#pSubCanvas reallocates on next active cue')
  assert.equal(subCanvas.height, 1080)
})

test('PGS clear cue immediately clamps prior active bitmap cue end so pruneExpiredSubCues closes stale ImageBitmaps without 7s hold', () => {
  const closeSrc = extractFn(UI_SRC, 'closeSubCue')
  const pruneSrc = extractFn(UI_SRC, 'pruneExpiredSubCues')
  const clearSrc = extractFn(UI_SRC, 'applyPgsClearCue')

  const ctx = vm.createContext({ Number, Math })
  vm.runInContext(`const MAX_SUB_CUES = 16; ${closeSrc}\n${pruneSrc}\n${clearSrc}`, ctx)

  const closed = []
  const cueA = {
    kind: 'bitmap',
    start: 10.0,
    end: 15.0,
    w: 600,
    h: 80,
    closed: false,
    buf: null,
    bitmap: { close: () => closed.push('A') }
  }
  const cueFuture = {
    kind: 'bitmap',
    start: 20.0,
    end: 25.0,
    w: 600,
    h: 80,
    closed: false,
    buf: null,
    bitmap: { close: () => closed.push('F') }
  }
  const p = { subCues: [cueA, cueFuture] }

  // PGS clear packet arrives at t=11.2 while playback is at t=11.2: cueA.end clamps from 15.0 -> 11.2 immediately.
  ctx.applyPgsClearCue(p, 11.2, 11.2)
  assert.equal(cueA.end, 11.2, 'prior active PGS cue end immediately clamped to clearPts (11.2)')
  assert.equal(cueFuture.end, 25.0, 'future PGS cue after clearPts is left untouched')

  // By now=13.3 (just past 11.2 + 2s grace), cueA is closed immediately instead of lingering until 17.0 (7s)!
  ctx.pruneExpiredSubCues(p, 13.3)
  assert.deepEqual(closed, ['A'], 'cleared PGS bitmap closed promptly instead of waiting 7s')
  assert.equal(p.subCues.length, 1, 'only future cue remains')

  // Verify subBitmap handler routes clear packets (w === 0 || h === 0 or empty buf) through applyPgsClearCue.
  assert.match(
    UI_SRC,
    /m\.type === 'subBitmap'[\s\S]*?applyPgsClearCue\(p,\s*clearPts,\s*now\)/,
    'subBitmap handler invokes applyPgsClearCue on empty/clear PGS packets'
  )
})

test('Rust MSE steady-state budget, 10-block ring cache, and fMP4 segment buffer reuse prevent soak RAM bloat and talc churn', () => {
  assert.match(
    CONTROLLER_RS,
    /pub const MAX_CACHE_BLOCKS: usize = 10;/,
    'controller.rs cuts WASM StreamCache ring to 10 blocks (20 MiB)'
  )
  assert.match(
    CONTROLLER_RS,
    /const HEAD_PROBE_KEEP_BYTES: usize = 768 \* 1024;/,
    'controller.rs caps head_probe retention at 768 KiB (covers UHD MKV headers)'
  )
  assert.match(
    CONTROLLER_RS,
    /\(30_000_000\.0 \/ self\.media_bps\)\.clamp\(3\.0,\s*12\.0\)/,
    'controller.rs tightens healthy-LAN 4K MSE forward video cap to 30 MB / media_bps clamped to [3.0, 12.0]'
  )
  assert.match(
    CONTROLLER_RS,
    /\(48_000_000\.0 \/ self\.media_bps\)\.clamp\(5\.0,\s*14\.0\)/,
    'controller.rs keeps fallback MSE forward video cap at 48 MB / media_bps clamped to [5.0, 14.0]'
  )
  assert.match(
    CONTROLLER_RS,
    /if self\.media_bps >= 5_000_000\.0 \{\s*\(3\.0,\s*1\.5\)\s*\} else \{\s*\(6\.0,\s*3\.0\)\s*\}/,
    'controller.rs tightens backbuffer eviction to (3.0, 1.5) for >= 5 MB/s and (6.0, 3.0) for < 5 MB/s'
  )
  assert.match(
    LIB_RS,
    /out\.reserve_exact\(total_bytes - out\.len\(\)\)/,
    'build_fmp4_segment_into uses reserve_exact to prevent Vec::reserve 2x overshoot'
  )
  assert.match(
    LIB_RS,
    /if cap <= 8 \* 1024 \* 1024/,
    'recycle_buf raises mse_seg_buf pool cap to 8 MiB for 4K segment reuse'
  )
})

test('fullscreen player unloads already-loaded background library posters, hides background shell, preserves scroll, and recycles MSE ArrayBuffers', () => {
  const fsSrc = extractFn(UI_SRC, 'setPlayerFsActive')
  const deferSrc = extractFn(UI_SRC, 'deferLibraryImagesForPlayer')
  const restoreSrc = extractFn(UI_SRC, 'restoreDeferredLibraryImages')

  const makeImg = ({ src, srcset, complete, inPlayer }) => {
    const attrs = {}
    if (src) attrs.src = src
    if (srcset) attrs.srcset = srcset
    return {
      complete,
      dataset: {},
      get src() {
        return attrs.src || ''
      },
      set src(v) {
        attrs.src = v
      },
      closest: (sel) => (inPlayer && sel === '#playerModal' ? {} : null),
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      setAttribute: (k, v) => {
        attrs[k] = v
      },
      removeAttribute: (k) => {
        delete attrs[k]
      }
    }
  }

  const loadedPoster = makeImg({
    src: '/art/poster.jpg',
    srcset: '/art/poster-2x.jpg 2x',
    complete: true,
    inPlayer: false
  })
  const playerImg = makeImg({ src: '/art/chapter.jpg', complete: true, inPlayer: true })
  const allImgs = [loadedPoster, playerImg]
  const bodyClasses = new Set()
  const modalClasses = new Set(['open'])
  const scrolls = []
  const ctx = vm.createContext({
    $: (id) =>
      id === 'playerModal' ? { classList: { contains: (c) => modalClasses.has(c) } } : null,
    window: { scrollY: 420, scrollTo: (x, y) => scrolls.push([x, y]) },
    document: {
      documentElement: { scrollTop: 420 },
      body: {
        classList: {
          contains: (c) => bodyClasses.has(c),
          add: (c) => bodyClasses.add(c),
          remove: (c) => bodyClasses.delete(c)
        }
      },
      querySelectorAll: (sel) => {
        if (sel === 'img') return allImgs
        return allImgs.filter((i) => i.dataset.deferSrc || i.dataset.deferSrcset)
      }
    }
  })
  vm.runInContext(`let playerSavedScrollY = 0;\n${fsSrc}\n${deferSrc}\n${restoreSrc}`, ctx)

  // Fullscreen defer unloads already-loaded (complete=true) library posters + srcset while leaving #playerModal imgs intact.
  ctx.deferLibraryImagesForPlayer()
  assert.equal(loadedPoster.getAttribute('src'), null, 'loaded library poster src cleared')
  assert.equal(loadedPoster.getAttribute('srcset'), null, 'loaded library poster srcset cleared')
  assert.equal(loadedPoster.dataset.deferSrc, '/art/poster.jpg')
  assert.equal(loadedPoster.dataset.deferSrcset, '/art/poster-2x.jpg 2x')
  assert.equal(playerImg.getAttribute('src'), '/art/chapter.jpg', '#playerModal img untouched')

  // Restore brings both src and srcset back cleanly.
  ctx.restoreDeferredLibraryImages()
  assert.equal(loadedPoster.getAttribute('src'), '/art/poster.jpg')
  assert.equal(loadedPoster.getAttribute('srcset'), '/art/poster-2x.jpg 2x')
  assert.equal(loadedPoster.dataset.deferSrc, undefined)

  // Mini-player skips deferring background library images.
  modalClasses.add('mini')
  ctx.deferLibraryImagesForPlayer()
  assert.equal(
    loadedPoster.getAttribute('src'),
    '/art/poster.jpg',
    'mini-player keeps library posters'
  )

  // body.player-fs-active hides background shell and restores saved scroll position on exit.
  ctx.setPlayerFsActive(true)
  assert.equal(bodyClasses.has('player-fs-active'), true)
  ctx.setPlayerFsActive(false)
  assert.equal(bodyClasses.has('player-fs-active'), false)
  assert.deepEqual(scrolls, [[0, 420]], 'scroll position restored when leaving fullscreen player')

  // Worker 2-slot freeMsePool + UI recycleMse handoff + CSS display:none rule exist.
  const WORKER_SRC = readFileSync(
    new URL('../web/assets/player-worker.js', import.meta.url),
    'utf8'
  )
  assert.match(
    UI_SRC,
    /body\.player-fs-active > header\.top/,
    'CSS hides background shell under fullscreen player'
  )
  assert.match(
    UI_SRC,
    /cmd:\s*'recycleMse'/,
    'UI transfers single-item MSE ArrayBuffer back to worker'
  )
  assert.match(WORKER_SRC, /const freeMsePool = \[\]/, 'worker maintains freeMsePool')
  assert.match(
    WORKER_SRC,
    /copyPooledSlice\(freeMsePool,\s*ptr,\s*len\)/,
    'worker reuses freeMsePool for mseSeg'
  )
  assert.match(WORKER_SRC, /msg\.cmd === 'recycleMse'/, 'worker recycles returned MSE ArrayBuffers')
  assert.match(WORKER_SRC, /freeMsePool\.length = 0/, 'worker clears freeMsePool on close/open')
})

test('MP4 seek with unknown offset defers prefetch instead of saturating 6 HTTP/1.1 sockets at block 0 and deadlocking readAtSync', () => {
  const WORKER_SRC = readFileSync(
    new URL('../web/assets/player-worker.js', import.meta.url),
    'utf8'
  )
  const kickFn = extractFn(WORKER_SRC, 'kickPrefetchAfterSeek')
  const fetched = []
  const ctx = vm.createContext({
    STREAM_BLOCK: 2 * 1024 * 1024,
    streamLen: 2_124_380_990,
    lastSeekReadStart: -1,
    lastSeekReadEnd: -1,
    prefetchAnchorBlock: 0,
    lastReadOff: 12345,
    continuousStream: null,
    activeSeq: 1,
    workerPrefetch: true,
    wasm: {
      pt_cache_last_posted_block: () => 0,
      pt_cache_block_state: () => 0
    },
    useContinuousStreamMode: () => true,
    startContinuousStream: (off) => fetched.push(off),
    resumeContinuousStream: () => {},
    abortStaleWorkerPrefetch: () => {},
    pumpWorkerPrefetch: (blk) => fetched.push(blk),
    self: { postMessage: () => {} },
    Math,
    Boolean
  })
  vm.runInContext(kickFn, ctx)

  const anchor = ctx.kickPrefetchAfterSeek(-1)
  assert.equal(
    anchor,
    -1,
    'kickPrefetchAfterSeek(-1) returns -1 when seek offset is unknown (MP4 moov seek)'
  )
  assert.equal(
    ctx.prefetchAnchorBlock,
    -1,
    'prefetchAnchorBlock stays deferred until first post-seek demux read'
  )
  assert.deepEqual(
    fetched,
    [],
    'must not launch stale block-0 fetches that saturate HTTP/1.1 sockets'
  )
  assert.match(
    WORKER_SRC,
    /while \(countActiveWorkerSockets\(\) \+ streamSockets >= 5 && workerInFlight\.size > 0\)/,
    'readAtSync frees farthest ahead parallel sockets when >=5 async sockets are active before synchronous XHR'
  )
  assert.match(
    WORKER_SRC,
    /function adoptDeferredPrefetchAnchor\s*\(/,
    'pump() adopts deferred prefetch anchor once first post-seek block offset is observed'
  )
})
