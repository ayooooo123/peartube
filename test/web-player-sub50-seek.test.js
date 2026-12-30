// Regression invariants for sub-50 ms, zero-glitch 4K seeks across player-worker.js and src/ui.js.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { page } from '../src/ui.js'

const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const STREAM_BLOCK = 2 * 1024 * 1024

function getMainScript() {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  const main = scripts.find((s) => s.includes('function reuseOrSetupMse ('))
  assert.ok(main, 'found inline script containing reuseOrSetupMse')
  return main
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker)
  assert.ok(s >= 0, `start marker not found: ${startMarker}`)
  const e = src.indexOf(endMarker, s)
  assert.ok(e > s, `end marker not found: ${endMarker}`)
  return src.slice(s, e)
}

function makeBuffered(ranges) {
  return {
    get length() {
      return ranges.length
    },
    start(i) {
      return ranges[i][0]
    },
    end(i) {
      return ranges[i][1]
    }
  }
}

function loadWorkerSandbox({ fetchImpl, xhrFactory } = {}) {
  const mem = new WebAssembly.Memory({ initial: 64 })
  let allocPtr = 4096
  const posted = []
  const partialCalls = []
  const appendCalls = []
  const blockInflight = new Map()
  const timers = []
  let stepCalls = 0
  let hintOffset = 100 * 1024
  let hintRelPos = 0

  const abiJson = JSON.stringify({
    tier: 'full',
    mode: { mse: 1, webcodecs: 2, software: 0 },
    step: { eof: 0, yield: 1, yieldBlock: 9, mseInit: 2, mseSegment: 3, needsFull: -9 },
    limits: { maxCacheBlocks: 48, prefetchInFlight: 6 }
  })
  const abiBytes = new TextEncoder().encode(abiJson)
  new Uint8Array(mem.buffer, 256, abiBytes.length).set(abiBytes)

  let importsObj = null
  const wasmExports = {
    memory: mem,
    pt_abi_json: () => 0,
    pt_json_ptr: () => 256,
    pt_json_len: () => abiBytes.length,
    pt_step_slot_ptr: () => 0,
    pt_alloc: (n) => {
      const p = allocPtr
      allocPtr += (n + 15) & ~15
      return p
    },
    pt_free: () => {},
    pt_open: () => 0,
    pt_close: () => {},
    pt_configure: () => 0,
    pt_seek: () => 0,
    pt_seek_ex: () => 0,
    pt_seek_hint: () => 1,
    pt_out_dur: () => hintOffset,
    pt_out_w: () => hintRelPos,
    pt_out_pts: () => 120,
    pt_set_clock: () => {},
    pt_set_hidden: () => {},
    pt_ctrl_buffered_ahead: () => 0,
    pt_step: () => {
      stepCalls++
      return 0
    },
    pt_cache_clear_all: () => {},
    pt_cache_reset_stream: () => {},
    pt_cache_set_stream_len: () => {},
    pt_cache_block_state: () => 0,
    pt_cache_set_inflight: (idx, v) => blockInflight.set(idx, v),
    pt_cache_clear_inflight: () => blockInflight.clear(),
    pt_cache_take_read_req: () => 0,
    pt_cache_seek_offset: () => BigInt(hintOffset),
    pt_cache_last_posted_block: () => 0,
    pt_cache_should_yield: () => 0,
    pt_cache_set_prewarm: () => {},
    pt_cache_clear_prewarm: () => {},
    pt_cache_promote_prewarm: () => 1,
    pt_cache_prewarm_end: () => BigInt(hintOffset + 512 * 1024),
    pt_cache_set_partial: (start, _ptr, len) => {
      partialCalls.push({ start: Number(start), len })
    },
    pt_cache_append_partial: (start, _ptr, len) => {
      appendCalls.push({ start: Number(start), len })
    }
  }

  const selfObj = {
    performance: { timeOrigin: 0, now: () => 1000 },
    postMessage: (m) => posted.push(m),
    onmessage: null
  }

  const sandbox = {
    self: selfObj,
    performance: selfObj.performance,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Int32Array,
    Uint32Array,
    Float64Array,
    ArrayBuffer,
    BigInt,
    Map,
    Set,
    Promise,
    Math,
    Number,
    Boolean,
    String,
    Error,
    AbortController,
    fetch:
      fetchImpl ||
      (() =>
        Promise.resolve({
          ok: true,
          status: 206,
          headers: { get: () => '' },
          arrayBuffer: async () => new ArrayBuffer(0)
        })),
    XMLHttpRequest: xhrFactory || function () {},
    WebAssembly: {
      instantiate: async (_bytes, imp) => {
        importsObj = imp
        return { instance: { exports: wasmExports } }
      },
      RuntimeError: class extends Error {}
    },
    setTimeout: (fn, ms) => {
      const id = timers.length + 1
      timers.push({ id, fn, ms, cleared: false })
      return id
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id)
      if (t) t.cleared = true
    }
  }
  vm.createContext(sandbox)
  vm.runInContext(WORKER_SRC, sandbox)
  vm.runInContext(
    'activateWasm(__wasm); wasmFull = __wasm; closed = false; configured = true; streamingMode = true; streamUrl = "http://127.0.0.1/video.mkv"; streamLen = 100 * 1024 * 1024; activeSeq = 1;',
    Object.assign(sandbox, { __wasm: wasmExports })
  )
  return {
    sandbox,
    selfObj,
    mem,
    posted,
    partialCalls,
    appendCalls,
    timers,
    getStepCalls: () => stepCalls,
    resetStepCalls: () => {
      stepCalls = 0
    },
    setHintOffset: (off, rel = 0) => {
      hintOffset = off
      hintRelPos = rel
    },
    getImports: () => importsObj,
    evalInWorker: (code) => vm.runInContext(code, sandbox)
  }
}

test('the page marks its own reads of a file, only for its own origin', async () => {
  const script = getMainScript()
  const src = [
    sliceBetween(script, 'async function flacPicture (', '// The album'),
    sliceBetween(script, 'const NO_RELAY =', 'function setMediaSession ('),
    sliceBetween(script, 'function resolveStreamUrl (', '// GPU BT.709')
  ].join('\n')
  const reads = []
  const ctx = vm.createContext({
    URL,
    location: { origin: 'http://127.0.0.1:8080', href: 'http://127.0.0.1:8080/' },
    fetch: async (_url, { headers }) => {
      reads.push([headers.range, headers['x-peartube-probe']])
      return { ok: false, status: 503 }
    }
  })
  vm.runInContext(src, ctx)
  for (const [url, mark] of [
    ['http://127.0.0.1:9000/?key=a&blob=b', 'index'], // the page asks its own origin for a blob
    ['https://films.example/a.flac', undefined]
  ]) {
    ctx.url = url
    await vm.runInContext('flacPicture({ streamUrl: url })', ctx).catch(() => {})
    await vm.runInContext('whyUnplayable({ code: 4 }, resolveStreamUrl(url))', ctx)
    assert.deepEqual(reads.splice(0, 1), [['bytes=0-16383', mark]], `the cover in ${url}`)
    assert.deepEqual(reads.splice(-1), [['bytes=0-0', mark]], `the check of ${url}`)
    assert.ok(reads.splice(0).every((r) => r[1] === mark))
  }
})

test('pointerSeekTime quantizes to 1000 range steps, prewarmSeek throttles at 60 ms, and pointerup/cancel clear seeking', () => {
  const script = getMainScript()
  const src = sliceBetween(script, 'function prewarmSeek (', 'function closePlayer (')

  let nowMs = 1000
  const posted = []
  const ctx = vm.createContext({
    player: {
      duration: 7200,
      manifest: {},
      worker: { postMessage: (m) => posted.push(m) }
    },
    lastSeekPrewarmAt: 0,
    performance: { now: () => nowMs },
    Math,
    Number
  })
  vm.runInContext(src, ctx)

  const fakeEl = { getBoundingClientRect: () => ({ left: 100, width: 1000 }) }
  const t = ctx.pointerSeekTime(fakeEl, { clientX: 433.4 })
  assert.equal(
    t,
    (333 / 1000) * 7200,
    'pointerSeekTime quantizes to exact 1000-step range grid matching onchange'
  )

  ctx.prewarmSeek(120, false)
  nowMs += 70
  ctx.prewarmSeek(240, false)
  assert.equal(posted.length, 2, 'prewarmSeek allows hover prewarm every 60 ms (70 ms elapsed)')

  assert.match(
    script,
    /\$\('pSeek'\)\.onpointerup\s*=\s*\(\)\s*=>\s*\{\s*if \(player\) player\.seeking = false\s*\}/,
    '#pSeek clears player.seeking on pointerup'
  )
  assert.match(
    script,
    /\$\('pSeek'\)\.onpointercancel\s*=\s*\(\)\s*=>\s*\{\s*if \(player\) player\.seeking = false\s*\}/,
    '#pSeek clears player.seeking on pointercancel'
  )
  assert.match(
    script,
    /\$\('pMiniSeek'\)\.onpointerup\s*=\s*\(\)\s*=>\s*\{\s*if \(player\) player\.seeking = false\s*\}/,
    '#pMiniSeek clears player.seeking on pointerup'
  )
  assert.match(
    script,
    /\$\('pMiniSeek'\)\.onpointercancel\s*=\s*\(\)\s*=>\s*\{\s*if \(player\) player\.seeking = false\s*\}/,
    '#pMiniSeek clears player.seeking on pointercancel'
  )
})

test('MSE seek mutates video.currentTime once, resets lastMseAdvanceWall & mseReusedSb on sb.abort, and gates priming on mseSeekAppended', () => {
  const script = getMainScript()
  const src = sliceBetween(
    script,
    '  function reuseOrSetupMse (startAt)',
    '  function setupMse (startAt)'
  )

  const ctWrites = []
  let ctVal = 12
  let sbAborts = 0
  let primedCalls = 0
  let bufferedRanges = [[0, 18]]

  const video = {
    get currentTime() {
      return ctVal
    },
    set currentTime(v) {
      ctVal = v
      ctWrites.push(v)
    },
    playbackRate: 1,
    pause() {}
  }

  const p = {
    useMse: true,
    mseLazyClear: true,
    mseReusedSb: false,
    mseInitSentStream: 0,
    videoStream: 0,
    workerPrefetch: true,
    manifest: { duration: 3600, rules: { minMsePrimeLeadSec: 0.04 } },
    duration: 3600,
    audioRing: [1],
    pendingAudio: [],
    swFrames: [],
    subCues: [],
    mseQueue: [],
    mseKeyframes: [],
    mseReady: true,
    mseSeekAppended: false,
    mseNewStart: null,
    mseNewEnd: null,
    mseInFlightItem: null,
    mseStartAt: 0,
    staleMseRange: null,
    pendingClearAll: false,
    pendingEvictTo: 0,
    lastMseAdvanceWall: 98765,
    eof: false,
    ms: { readyState: 'open' },
    sb: {
      updating: true,
      buffered: makeBuffered(bufferedRanges),
      abort() {
        sbAborts++
        this.updating = false
      },
      remove() {}
    }
  }

  const ctx = vm.createContext({
    p,
    player: p,
    video,
    performance: { now: () => 2000 },
    Math,
    $: () => ({ textContent: '' }),
    subCanvas: { width: 0, height: 0 },
    subCtx: { clearRect() {} },
    rotateAudioGenGain: () => {},
    createAudioResampler: () => ({}),
    releaseFrame: () => {},
    setupMse: () => {},
    tryPrime: () => {
      primedCalls++
    }
  })
  vm.runInContext(src, ctx)

  // 1. resetMediaOutputs resets lastMseAdvanceWall and invokes reuseOrSetupMse without speculative video.currentTime mutation.
  ctx.resetMediaOutputs(17.5)
  assert.equal(p.lastMseAdvanceWall, 0, 'resetMediaOutputs resets lastMseAdvanceWall to 0')
  assert.equal(sbAborts, 1, 'reuseOrSetupMse aborts an updating SourceBuffer')
  assert.equal(
    p.mseReusedSb,
    false,
    'reuseOrSetupMse forces mseReusedSb = false after sb.abort() so worker re-emits mseInit'
  )
  assert.equal(
    ctWrites.length,
    0,
    'reuseOrSetupMse never speculatively mutates video.currentTime before Seg 0 lands'
  )

  // 2. finalizeMsePrimeIfReady must NOT prime against staleMseRange [0..18] before a new segment for p.seq appends.
  ctx.finalizeMsePrimeIfReady()
  assert.equal(
    p.mseReady,
    false,
    'finalizeMsePrimeIfReady refuses to prime when mseSeekAppended is false'
  )
  assert.equal(ctWrites.length, 0, 'no video.currentTime mutation while waiting for new segment')

  // 3. Once Seg 0 appends for p.seq at [1800..1800.5], finalizeMsePrimeIfReady matches ONLY the new range and sets currentTime ONCE.
  bufferedRanges.push([1800, 1800.5])
  p.sb.buffered = makeBuffered(bufferedRanges)
  p.mseStartAt = 1800
  p.mseSeekAppended = true
  p.mseNewStart = 1800
  p.mseNewEnd = 1800.5
  ctx.finalizeMsePrimeIfReady()
  assert.equal(p.mseReady, true, 'finalizeMsePrimeIfReady primes once Seg 0 for p.seq lands')
  assert.deepEqual(ctWrites, [1800], 'video.currentTime is mutated exactly once to the new segment')
  assert.equal(primedCalls, 1)

  // 4. flushed handler updates mseStartAt/freeBaseMedia without mutating video.currentTime prematurely.
  const flushedSlice = sliceBetween(
    script,
    "} else if (m.type === 'flushed') {",
    "} else if (m.type === 'eof') {"
  )
  assert.equal(
    flushedSlice.includes('video.currentTime ='),
    false,
    'flushed handler does not prematurely mutate video.currentTime before Seg 0 lands'
  )
})

test('syncWorkerClock sends active non-stale buffered range, tryPrime stamps lastMseAdvanceWall, and clearStaleMseRangeIfSafe waits for >= 2.0s', () => {
  const script = getMainScript()
  const clockSrc = sliceBetween(
    script,
    '  function syncWorkerClock (timeSecs, playing, extra = null)',
    '  p.syncWorkerClock = syncWorkerClock'
  )
  const bufHelpersSrc = sliceBetween(
    script,
    '  function mseBufferedAhead (atTime)',
    '  function enterRebuffer ()'
  )
  const primeSrc = sliceBetween(script, '  function tryPrime ()', '  video.onloadeddata =')
  const staleSrc = sliceBetween(
    script,
    '  function clearStaleMseRangeIfSafe (',
    '  function drainMseQueue ()'
  )

  const posted = []
  const sbRemoves = []
  let nowPerf = 5432
  let ranges = [
    [15, 16],
    [1800, 1830]
  ]

  const video = {
    currentTime: 15,
    readyState: 4,
    seeking: false,
    paused: false,
    get buffered() {
      return makeBuffered(ranges)
    },
    play() {
      return Promise.resolve()
    }
  }

  const p = {
    useMse: true,
    primed: false,
    primedAt: 0,
    paused: false,
    rebuffering: false,
    eof: false,
    duration: 3600,
    videoStream: 0,
    audioStream: -1,
    manifest: { rules: {} },
    pendingAudio: [],
    mseQueue: [],
    mseReady: true,
    mseStartAt: 15,
    mseNewStart: 15,
    mseNewEnd: 16,
    staleMseRange: { start: 1800, end: 1830 },
    freeBaseMedia: 15,
    freeBasePerf: 0,
    lastMseTime: 0,
    lastMseAdvanceWall: 0,
    lastHardSync: 0,
    audioStarted: true,
    ms: { readyState: 'open' },
    sb: {
      updating: false,
      get buffered() {
        return makeBuffered(ranges)
      },
      remove(s, e) {
        sbRemoves.push([s, e])
      }
    }
  }

  const ctx = vm.createContext({
    p,
    player: p,
    video,
    worker: { postMessage: (m) => posted.push(m) },
    performance: { now: () => nowPerf },
    nowWallMs: () => nowPerf,
    effectiveHidden: () => false,
    queuedAudioAheadSec: () => 0.5,
    pendingAudioSec: () => 0.5,
    currentMediaTime: () => 15,
    scheduleAudioChunk: () => {},
    hideStatus: () => {},
    drainMseQueue: () => {},
    Math,
    Number,
    Boolean
  })
  vm.runInContext(`${bufHelpersSrc}\n${clockSrc}\n${primeSrc}\n${staleSrc}`, ctx)

  // 1. tryPrime stamps lastMseAdvanceWall = primedAt and sends active [15..16] (never stale bEnd=1830).
  ctx.tryPrime()
  assert.equal(p.primed, true)
  assert.equal(p.lastMseAdvanceWall, 5432, 'tryPrime stamps lastMseAdvanceWall = primedAt')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].b0, 15, 'syncWorkerClock reports active range start 15')
  assert.equal(posted[0].bEnd, 16, 'syncWorkerClock reports active range end 16, not stale 1830')

  // 2. clearStaleMseRangeIfSafe defers eviction while buffered ahead < 2.0 s (1.0 s buffered).
  assert.equal(
    ctx.clearStaleMseRangeIfSafe(),
    false,
    'clearStaleMseRangeIfSafe waits when mseBufferedAhead < 2.0 s'
  )
  assert.equal(sbRemoves.length, 0)
  assert.ok(p.staleMseRange, 'staleMseRange stays queued until safe to clear')

  // 3. Once active buffer reaches >= 2.0 s ahead ([15..17.5]), clearStaleMseRangeIfSafe evicts stale range.
  ranges = [
    [15, 17.5],
    [1800, 1830]
  ]
  assert.equal(ctx.clearStaleMseRangeIfSafe(), true)
  assert.deepEqual(sbRemoves, [[1800, 1830]])
})

test('scheduleAudioChunk uses 15 ms lead-in without double-fade on seek prime and keeps 30 s audioRing', () => {
  const script = getMainScript()
  const helpersSrc = sliceBetween(
    script,
    'function createAudioContext',
    'let primedAudioCtx = null'
  )
  const schedSrc = sliceBetween(
    script,
    '  function bindAudioContextEvents (ctx)',
    '  function pendingAudioSec ()'
  )

  const startedAt = []
  const gainNode = {
    gain: {
      value: 1,
      cancelScheduledValues() {},
      setValueAtTime() {},
      linearRampToValueAtTime() {}
    },
    connect() {},
    disconnect() {}
  }
  const audioCtx = {
    sampleRate: 48000,
    state: 'running',
    currentTime: 10,
    createGain: () => ({
      gain: {
        value: 1,
        cancelScheduledValues() {},
        setValueAtTime() {},
        linearRampToValueAtTime() {}
      },
      connect() {},
      disconnect() {}
    }),
    createBuffer: (ch, len, rate) => {
      const data = Array.from({ length: ch }, () => new Float32Array(len))
      return {
        numberOfChannels: ch,
        length: len,
        sampleRate: rate,
        duration: len / rate,
        copyToChannel(src, c) {
          data[c].set(src)
        },
        getChannelData(c) {
          return data[c]
        }
      }
    },
    createBufferSource: () => ({
      buffer: null,
      onended: null,
      connect() {},
      start(when) {
        startedAt.push({ when, firstSample: this.buffer.getChannelData(0)[0] })
      }
    })
  }

  const p = {
    audioCtx,
    gainNode,
    audioGenGain: null,
    audioFadeGen: 0,
    audioResampler: null,
    audioCreatedAt: 0,
    audioRateChecked: false,
    audioUnlockTimer: 0,
    pendingAudio: [],
    audioNodes: [],
    audioRing: [],
    lastAudioPts: 0,
    nextAudioFrame: 0,
    nextAudioCtxTime: 0,
    audioBaseMedia: 0,
    audioBaseCtx: 0,
    audioStarted: false,
    hasPlayedAudioOnce: false,
    seekAudioPrime: true,
    freeBaseMedia: 26,
    consumedAudioSec: 0,
    primed: true,
    paused: false,
    rebuffering: false,
    useMse: true
  }

  const ctx = vm.createContext({
    p,
    player: p,
    navigator: { userActivation: { isActive: false } },
    worker: { postMessage() {} },
    performance: { now: () => 0 },
    setTimeout: () => 0,
    clearTimeout: () => {},
    Math,
    Float32Array,
    ArrayBuffer,
    makeAudio: () => ({ audioCtx, gainNode }),
    currentMediaTime: () => p.freeBaseMedia,
    syncWorkerClock: () => {},
    showAudioUnlockPrompt: () => {},
    hideAudioUnlockPrompt: () => {}
  })
  vm.runInContext(`${helpersSrc}\np.audioResampler = createAudioResampler()\n${schedSrc}`, ctx)

  const makeConstChunk = (pts, sec = 1) => {
    const samples = Math.round(sec * 48000)
    const f32 = new Float32Array(samples * 2).fill(0.9)
    return { pts, rate: 48000, samples, buf: f32.buffer }
  }

  ctx.scheduleAudioChunk(makeConstChunk(0, 1))
  assert.equal(startedAt.length, 1)
  assert.ok(
    Math.abs(startedAt[0].when - 10.015) < 0.001,
    `expected 15 ms seek prime lead-in (~10.015), got ${startedAt[0].when}`
  )
  assert.ok(
    startedAt[0].firstSample > 0.85,
    `chunk 0 after seek must not be double-faded by JS applyEdgeFade, got sample[0]=${startedAt[0].firstSample}`
  )

  for (let s = 1; s < 27; s++) ctx.scheduleAudioChunk(makeConstChunk(s, 1))
  assert.equal(
    p.audioRing[0].pts,
    0,
    `audioRing retains 27 s within 30 s cap (got oldest pts=${p.audioRing[0].pts})`
  )
})

// Hovering the seek bar fetches that place ahead. A click there takes the fetch over.
for (const when of ['before', 'after']) {
  test(`a click plays on when its hover was refused ${when} the click`, async () => {
    const asked = []
    let refuse
    const sb = loadWorkerSandbox({
      fetchImpl: (_url, init) => {
        asked.push(init.headers.Range)
        return new Promise((resolve) => {
          refuse ||= () => resolve({ ok: false, status: 502, headers: { get: () => '' } })
        })
      }
    })
    const place = 20 * STREAM_BLOCK + 100 * 1024
    sb.setHintOffset(place, 0)
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    const asksForPlace = () => asked.filter((range) => range.startsWith(`bytes=${place}-`)).length

    sb.evalInWorker('startSeekPrewarm(120)')
    assert.equal(asksForPlace(), 1, 'the hover asks for the place')
    if (when === 'before') refuse()
    await settle()
    sb.evalInWorker(
      "handleCmd({ cmd: 'seek', seq: 2, time: 120, videoStream: 0, audioStream: 1, subStream: -1, useMse: true })"
    )
    await settle()
    if (when === 'after') refuse()
    await settle()
    assert.ok(asksForPlace() > 1, 'the click asks for the place again')
  })
}

// With the cache of the shipped wasm: a seek empties its partial buffer before it uses the hover.
for (const when of ['before', 'after']) {
  test(`a click keeps the first bytes of a hover that ends ${when} the click`, async () => {
    const PART = 128 * 1024
    const place = 20 * STREAM_BLOCK + 100 * 1024
    let endHover
    const sb = loadWorkerSandbox({
      fetchImpl: (_url, init) => {
        if (endHover || !init.headers.Range.startsWith(`bytes=${place}-`)) {
          return new Promise(() => {})
        }
        const rest = new Promise((resolve) => {
          endHover = () => resolve({ done: false, value: new Uint8Array(PART).fill(8) })
        })
        const reads = [{ done: false, value: new Uint8Array(PART).fill(7) }, rest, { done: true }]
        const body = {
          getReader: () => ({ read: async () => reads.shift(), cancel: async () => {} })
        }
        return Promise.resolve({ ok: true, status: 206, headers: { get: () => null }, body })
      }
    })
    const { instance } = await WebAssembly.instantiate(
      readFileSync(new URL('../web/assets/peartube_web_lite.wasm', import.meta.url)),
      { env: { host_stream_len: () => 0n, host_read_at: () => 0 } }
    )
    const real = instance.exports
    real.pt_cache_set_stream_len(BigInt(100 * 1024 * 1024))
    const cache = Object.entries(real).filter(([name]) =>
      /^(memory|pt_alloc|pt_free|pt_cache_.*)$/.test(name)
    )
    sb.sandbox.realCache = Object.fromEntries(cache)
    sb.evalInWorker('Object.assign(wasm, realCache)')
    sb.setHintOffset(place, 0)
    const settle = () => new Promise((resolve) => setImmediate(resolve))

    sb.evalInWorker('startSeekPrewarm(120)')
    await settle()
    if (when === 'before') endHover()
    await settle()
    sb.evalInWorker(
      "handleCmd({ cmd: 'seek', seq: 2, time: 120, videoStream: 0, audioStream: 1, subStream: -1, useMse: true })"
    )
    await settle()
    if (when === 'after') endHover()
    await settle()

    const out = real.pt_alloc(8) >>> 0
    const bytesAt = (off) => {
      const got = real.pt_cache_read_cached(BigInt(off), out, 8, 1)
      return got === 8 ? [...new Uint8Array(real.memory.buffer, out, 8)] : got
    }
    assert.deepEqual(bytesAt(place), Array(8).fill(7), 'the start of the place is there')
    assert.deepEqual(bytesAt(place + PART - 4), [7, 7, 7, 7, 8, 8, 8, 8], 'with no gap')
  })
}

// The hover of a place gets `answer`; every other request waits.
function hoverAnswered(answer) {
  const { place = 20 * STREAM_BLOCK + 100 * 1024, chunks = 3 } = answer
  const asked = []
  const body = { reads: 0, cancelled: 0 }
  const cancel = async () => void body.cancelled++
  let reply
  const sb = loadWorkerSandbox({
    fetchImpl: (_url, init) => {
      asked.push(init.headers.Range)
      return new Promise((resolve) => {
        reply ||= () =>
          resolve({
            ok: true,
            status: answer.status,
            headers: { get: (name) => (name === 'Content-Range' ? answer.contentRange : null) },
            body: {
              cancel,
              getReader: () => ({
                cancel,
                read: async () =>
                  body.reads++ < chunks
                    ? { done: false, value: new Uint8Array(answer.chunk || 4 * STREAM_BLOCK) }
                    : answer.stalls
                      ? new Promise(() => {})
                      : { done: true }
              })
            }
          })
      })
    }
  })
  sb.setHintOffset(place, 0)
  sb.evalInWorker('startSeekPrewarm(120)')
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const asksForPlace = () => asked.filter((range) => range.startsWith(`bytes=${place}-`)).length
  return { sb, body, settle, asksForPlace, reply: () => reply() }
}

const wrongAnswers = {
  'the whole film': { status: 200 },
  'another part': { status: 206, contentRange: 'bytes 0-1048575/104857600' },
  'an unreadable part': { status: 206, contentRange: 'bytes  0-131071/104857600' }
}
for (const [what, answer] of Object.entries(wrongAnswers)) {
  for (const when of ['before', 'after']) {
    test(`a hover answered with ${what} ${when} the click keeps nothing of it`, async () => {
      const { sb, body, settle, asksForPlace, reply } = hoverAnswered(answer)
      if (when === 'before') reply()
      await settle()
      sb.evalInWorker(
        "handleCmd({ cmd: 'seek', seq: 2, time: 120, videoStream: 0, audioStream: 1, subStream: -1, useMse: true })"
      )
      await settle()
      if (when === 'after') reply()
      await settle()
      assert.equal(body.reads, 0, 'no byte of it is read')
      assert.equal(body.cancelled, 1, 'the rest is not downloaded')
      assert.equal(asksForPlace(), 2, 'the click asks for the place itself')
    })
  }
}

test('a hover keeps nothing past the part it asked for', async () => {
  const { sb, body, settle, reply } = hoverAnswered({ status: 206 })
  sb.mem.grow(1024) // the sandbox has less than one hover fetches
  reply()
  await settle()
  assert.equal(sb.evalInWorker('seekPrewarm.cursor - seekPrewarm.end'), 0)
  assert.equal(sb.evalInWorker('seekPrewarm.ready'), true, 'the part itself is used')
  assert.equal(body.cancelled, 1, 'the rest is not downloaded')
})

test('a hover of the start takes the whole film, but no other answer without a range', async () => {
  for (const [status, reads] of [
    [200, 1],
    [202, 0]
  ]) {
    const { sb, body, settle, reply } = hoverAnswered({ status, place: 0 })
    sb.mem.grow(1024)
    reply()
    await settle()
    assert.equal(body.reads, reads, `status ${status}`)
  }
})

test('a hover ends when its part is full, also when the server does not end the answer', async () => {
  const answer = { status: 206, chunk: 1, chunks: 1, stalls: true }
  const { sb, body, settle, reply } = hoverAnswered(answer)
  sb.mem.grow(1024)
  answer.chunk = sb.evalInWorker('seekPrewarm.end - seekPrewarm.start') // exactly the part
  sb.evalInWorker(`
    globalThis.ends = []
    Object.assign(seekPrewarm, { adopted: true, onChunk() {}, onDone: (ok) => ends.push(ok) })
    seekPrewarm = null // as a click does that takes the hover over
  `)
  reply()
  await settle()
  assert.equal(sb.evalInWorker('ends.join()'), 'true', 'the click hears once that it is done')
  assert.equal(body.reads, 1)
  assert.equal(body.cancelled, 1)
})

test('a close ends a click that waits for its hover', async () => {
  const asked = []
  const sb = loadWorkerSandbox({
    fetchImpl: (_url, init) => {
      asked.push(init.headers.Range)
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }
  })
  sb.setHintOffset(20 * STREAM_BLOCK + 100 * 1024, 0)
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const seek = {
    cmd: 'seek',
    time: 120,
    videoStream: 0,
    audioStream: 1,
    subStream: -1,
    useMse: true
  }

  sb.evalInWorker('startSeekPrewarm(120)')
  sb.selfObj.onmessage({ data: { ...seek, seq: 2 } })
  await settle()
  assert.equal(asked.length, 1, 'the click waits for the fetch of its hover')
  sb.selfObj.onmessage({ data: { cmd: 'close' } })
  await settle()
  assert.equal(asked.length, 1, 'nothing asks for the closed film')
  assert.equal(sb.evalInWorker('closed'), true)
})

test('a refused hover does not stop the next one or hold sockets back', async () => {
  let asked = 0
  let refuse
  const sb = loadWorkerSandbox({
    fetchImpl: () => {
      asked++
      return new Promise((resolve) => {
        refuse = () => resolve({ ok: false, status: 502, headers: { get: () => '' } })
      })
    }
  })
  sb.setHintOffset(20 * STREAM_BLOCK, 0)
  sb.evalInWorker('playerPrimed = true; mseBufferedAheadSec = 3.5')
  const sockets = () => sb.evalInWorker('workerDesiredConcurrency(1, 0)')
  const before = sockets()
  assert.ok(before > 1)

  sb.evalInWorker('startSeekPrewarm(120)')
  assert.equal(sockets(), 1, 'a hover that runs goes first')
  refuse()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(sockets(), before, 'the refused hover gives the sockets back')
  sb.evalInWorker('startSeekPrewarm(120)')
  assert.equal(asked, 2, 'the next hover asks again')
})

test('player-worker.js protects active seek burst partial_data in readAtSync, prewarms at 0.35s/paused up to 4 MiB, prefetches block N+1 at 256 KiB, and pumps prewarmed seeks synchronously', async () => {
  const fetchCalls = []
  let burstPush = null
  const mockFetch = (url, init = {}) => {
    const range = init.headers?.Range || ''
    fetchCalls.push({ url, range })
    if (range.startsWith('bytes=4194304-')) {
      return Promise.resolve({
        ok: true,
        status: 206,
        headers: { get: () => '' },
        body: {
          getReader() {
            let sent = false
            return {
              read() {
                if (!sent) {
                  sent = true
                  return Promise.resolve({ done: false, value: new Uint8Array(256 * 1024) })
                }
                return new Promise((resolve) => {
                  burstPush = resolve
                })
              },
              cancel: () => Promise.resolve()
            }
          }
        }
      })
    }
    return new Promise(() => {})
  }

  function MockXhr() {
    this.open = () => {}
    this.setRequestHeader = () => {}
    this.send = () => {
      this.status = 206
      this.response = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]).buffer
    }
  }

  const sb = loadWorkerSandbox({ fetchImpl: mockFetch, xhrFactory: MockXhr })

  // 1. readAtSync must never clobber active seek burst partial_data with storePartialInRust.
  sb.evalInWorker(
    `workerInFlight.set('tail:1', { idx: 1, endBlk: 1, startOff: ${STREAM_BLOCK}, endOff: ${2 * STREAM_BLOCK}, isTail: true, ctl: new AbortController() });` +
      `lastSeekReadStart = ${STREAM_BLOCK}; lastSeekReadEnd = ${STREAM_BLOCK + 512 * 1024};`
  )
  const gotNonContig = sb.evalInWorker(`readAtSync(${STREAM_BLOCK + 600 * 1024}, 1024, 4)`)
  assert.equal(gotNonContig, 4, 'readAtSync still copies requested bytes into dstPtr')
  assert.equal(
    sb.partialCalls.length,
    0,
    'readAtSync never calls storePartialInRust while active seek burst covers block'
  )

  // Contiguous read right at lastSeekReadEnd appends cleanly and advances lastSeekReadEnd.
  const gotContig = sb.evalInWorker(`readAtSync(${STREAM_BLOCK + 512 * 1024}, 1024, 4)`)
  assert.equal(gotContig, 4)
  assert.equal(sb.appendCalls.length, 1, 'contiguous readAtSync appends to partial_data')
  assert.equal(
    sb.evalInWorker('lastSeekReadEnd'),
    STREAM_BLOCK + 512 * 1024 + 4,
    'contiguous readAtSync advances lastSeekReadEnd'
  )

  // 2. startSeekPrewarm allows paused (!clockPlaying) and >= 0.35s ahead, bails at < 0.35s while playing, caps at 4.0 MiB.
  sb.evalInWorker('workerInFlight.clear(); clockPlaying = false; mseBufferedAheadSec = 0;')
  sb.setHintOffset(100 * 1024, 0)
  fetchCalls.length = 0
  sb.evalInWorker('startSeekPrewarm(120)')
  assert.equal(
    fetchCalls.length,
    1,
    'startSeekPrewarm runs while paused even when mseBufferedAheadSec is 0'
  )
  assert.equal(
    fetchCalls[0].range,
    `bytes=${100 * 1024}-${100 * 1024 + 4 * 1024 * 1024 - 1}`,
    'startSeekPrewarm caps range at 4.0 MiB'
  )

  sb.evalInWorker('abortSeekPrewarm(true); clockPlaying = true; mseBufferedAheadSec = 0.2;')
  fetchCalls.length = 0
  sb.evalInWorker('startSeekPrewarm(120)')
  assert.equal(fetchCalls.length, 0, 'startSeekPrewarm bails while playing with < 0.35 s buffered')

  sb.evalInWorker('mseBufferedAheadSec = 0.5;')
  sb.evalInWorker('startSeekPrewarm(120)')
  assert.equal(
    fetchCalls.length,
    1,
    'startSeekPrewarm runs while playing once >= 0.35 s is buffered'
  )

  // 3. startSeekBurst launches parallel block endBlk + 1 as soon as 256 KiB arrives (even when !playerPrimed).
  sb.evalInWorker('abortSeekPrewarm(true); workerInFlight.clear(); playerPrimed = false;')
  fetchCalls.length = 0
  const burstOff = 2 * STREAM_BLOCK
  const burst = sb.evalInWorker(`startSeekBurst(${burstOff}, ${burstOff + 64 * 1024}, activeSeq)`)
  await burst.readyPromise
  const nextBlkStart = 3 * STREAM_BLOCK
  assert.ok(
    fetchCalls.some((c) => c.range.startsWith(`bytes=${nextBlkStart}-`)),
    `startSeekBurst launches parallel block N+1 prefetch at 256 KiB (fetches: ${fetchCalls.map((c) => c.range).join(', ')})`
  )
  if (burstPush) burstPush({ done: true, value: undefined })

  // 4. Synchronous first pump() on prewarmed seek (activeBurst === null) and 8 ms yieldBlock fallback.
  sb.evalInWorker(
    `abortWorkerPrefetch(); seekPrewarm = { ctl: new AbortController(), start: ${100 * 1024}, end: ${100 * 1024 + 512 * 1024}, cursor: ${100 * 1024 + 512 * 1024}, parts: [], partsLen: 0, ready: true, done: true, adopted: false };`
  )
  sb.resetStepCalls()
  await sb.evalInWorker(
    "handleCmd({ cmd: 'seek', seq: 2, time: 120, videoStream: 0, audioStream: 1, subStream: -1, useMse: true })"
  )
  assert.ok(
    sb.getStepCalls() >= 1,
    'prewarmed seek invokes pump() synchronously right after flushed without waiting for setTimeout'
  )
  assert.match(
    WORKER_SRC,
    /if \(code === ABI\.step\.yieldBlock\)\s*\{\s*schedulePump\(8\)/,
    'yieldBlock uses 8 ms fallback schedulePump(8)'
  )

  // 5. Heavy >=10 GB 4K streams prewarm up to 6.0 MiB across 3 blocks and use 4-way seek concurrency.
  sb.evalInWorker(
    'abortSeekPrewarm(true); workerInFlight.clear(); streamLen = 76_000_000_000; clockPlaying = false; mseBufferedAheadSec = 0;'
  )
  sb.setHintOffset(100 * 1024, 0)
  fetchCalls.length = 0
  sb.evalInWorker('startSeekPrewarm(3600)')
  assert.equal(fetchCalls.length, 1, 'heavy 4K stream triggers startSeekPrewarm')
  assert.equal(
    fetchCalls[0].range,
    `bytes=${100 * 1024}-${100 * 1024 + 6 * 1024 * 1024 - 1}`,
    'heavy >=10 GB 4K stream prewarms up to 6.0 MiB'
  )
  assert.match(
    page,
    /const mediaBps = \(totalBytes > 0 && dur > 0\) \? \(totalBytes \/ dur\) : 0/,
    'UI derives pre-unpause runway from physical media bitrate vs measured link throughput'
  )
  assert.match(
    page,
    /if \(!p\.msePaintedSeek\)\s*\{\s*p\.msePaintedSeek = true/,
    'UI paints video.currentTime immediately when Seg 0 lands before anti-hiccup unpause wait'
  )
})
