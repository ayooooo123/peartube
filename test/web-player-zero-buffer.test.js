import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { page } from '../src/ui.js'

const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const LITE_WASM = readFileSync(new URL('../web/assets/peartube_web_lite.wasm', import.meta.url))
const FULL_WASM = readFileSync(new URL('../web/assets/peartube_web.wasm', import.meta.url))
const BLOCK = 2 * 1024 * 1024

async function loadRealWasm(bytes) {
  let len = 0
  const { instance } = await WebAssembly.instantiate(bytes, {
    env: {
      host_stream_len: () => BigInt(len),
      host_read_at: () => 0
    }
  })
  return {
    wasm: instance.exports,
    setLen(n) {
      len = n
    }
  }
}

function getMainScript() {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  const main = scripts.find((s) => s.includes('function openPlayer ('))
  assert.ok(main, 'main player script found')
  return main
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker)
  assert.ok(s >= 0, `found start marker: ${startMarker}`)
  const e = src.indexOf(endMarker, s)
  assert.ok(e > s, `found end marker: ${endMarker}`)
  return src.slice(s, e)
}

test('WASM StreamCache supports progressive chunk streaming, non-stalling yield, and tail/inflight pinning in both tiers', async () => {
  for (const [label, bytes] of [
    ['lite', LITE_WASM],
    ['full', FULL_WASM]
  ]) {
    const { wasm } = await loadRealWasm(bytes)
    assert.equal(
      typeof wasm.pt_cache_alloc_chunk,
      'function',
      `${label} exports pt_cache_alloc_chunk`
    )
    assert.equal(
      typeof wasm.pt_cache_commit_chunk,
      'function',
      `${label} exports pt_cache_commit_chunk`
    )
    assert.equal(
      typeof wasm.pt_cache_block_state,
      'function',
      `${label} exports pt_cache_block_state`
    )
    assert.equal(
      typeof wasm.pt_cache_set_stream_len,
      'function',
      `${label} exports pt_cache_set_stream_len`
    )
    assert.equal(
      typeof wasm.pt_cache_set_inflight,
      'function',
      `${label} exports pt_cache_set_inflight`
    )
    assert.equal(
      typeof wasm.pt_cache_append_partial,
      'function',
      `${label} exports pt_cache_append_partial`
    )
    assert.equal(
      typeof wasm.pt_ctrl_set_audio_queued,
      'function',
      `${label} exports pt_ctrl_set_audio_queued`
    )

    wasm.pt_cache_clear_all()
    const streamLen = BigInt(100 * BLOCK)
    wasm.pt_cache_set_stream_len(streamLen)

    // Store tail block 99 (pinned Cues/moov tail block)
    const pTail = wasm.pt_cache_alloc_block(99, 128) >>> 0
    assert.ok(pTail > 0)
    new Uint8Array(wasm.memory.buffer, pTail, 128).fill(0xee)
    assert.equal(wasm.pt_cache_commit_block(99, 128), -1)

    // Stream block 0 progressively: first 256 KiB readable immediately before complete
    const firstLen = 256 * 1024
    const p0 = wasm.pt_cache_alloc_chunk(0, 0, firstLen) >>> 0
    assert.ok(p0 > 0)
    new Uint8Array(wasm.memory.buffer, p0, firstLen).fill(0x2a)
    assert.equal(wasm.pt_cache_commit_chunk(0, firstLen, 0), -1)

    const stPartial = wasm.pt_cache_block_state(0) >>> 0
    assert.equal(stPartial & 0x80000000, 0, `${label} partial block not marked complete`)
    assert.equal(stPartial & 0x7fffffff, firstLen, `${label} partial valid_len matches`)

    const dst = wasm.pt_alloc(64) >>> 0
    const got = wasm.pt_cache_read_cached(0n, dst, 64, 1) >>> 0
    assert.equal(got, 64, `${label} reads immediately from partial streaming block`)
    assert.equal(new Uint8Array(wasm.memory.buffer, dst, 1)[0], 0x2a)

    // With >128 KiB still cached in block 0, should_yield must NOT stall
    const y0 = wasm.pt_cache_should_yield(1, 0, streamLen, 1000) >>> 0
    assert.equal(y0 & 1, 0, `${label} does not yield while >= 128 KiB remains cached`)

    // Move read cursor to 200 KiB (only 56 KiB left in partial block 0) and mark block 0 in-flight
    assert.equal(wasm.pt_cache_read_cached(BigInt(200 * 1024), dst, 64, 1) >>> 0, 64)
    wasm.pt_cache_set_inflight(0, 1)
    const y1 = wasm.pt_cache_should_yield(1, 0, streamLen, 1000) >>> 0
    assert.equal(y1 & 1, 1, `${label} yields cleanly when < 128 KiB cached ahead`)
    const y2 = wasm.pt_cache_should_yield(1, 0, streamLen, 3500) >>> 0
    assert.equal(y2 & 1, 1, `${label} holds off duplicate sync XHR while Worker fetch is active`)

    // Finish block 0 and verify complete bit + pin protection under eviction pressure
    const remLen = BLOCK - firstLen
    const p1 = wasm.pt_cache_alloc_chunk(0, firstLen, remLen) >>> 0
    assert.ok(p1 > 0)
    assert.equal(wasm.pt_cache_commit_chunk(0, BLOCK, 1), -1)
    wasm.pt_cache_set_inflight(0, 0)
    assert.notEqual(
      (wasm.pt_cache_block_state(0) >>> 0) & 0x80000000,
      0,
      `${label} block 0 complete`
    )

    wasm.pt_cache_set_inflight(40, 1)
    const p40 = wasm.pt_cache_alloc_block(40, 64) >>> 0
    new Uint8Array(wasm.memory.buffer, p40, 64).fill(0x40)
    wasm.pt_cache_commit_block(40, 64)
    for (let idx = 1; idx < 65; idx++) {
      if (idx === 40) continue
      wasm.pt_cache_alloc_block(idx, 64)
      const ev = wasm.pt_cache_commit_block(idx, 64) | 0
      assert.notEqual(ev, 99, `${label} never evicts pinned tail block`)
      assert.notEqual(ev, 40, `${label} never evicts active in-flight block`)
    }
    assert.notEqual(wasm.pt_cache_block_state(99) >>> 0, 0, `${label} tail block survives eviction`)
    assert.notEqual(
      wasm.pt_cache_block_state(40) >>> 0,
      0,
      `${label} in-flight block survives eviction`
    )

    // Verify contiguous append_partial extends partial_data seamlessly
    const a1 = wasm.pt_alloc(64) >>> 0
    new Uint8Array(wasm.memory.buffer, a1, 64).fill(0x55)
    wasm.pt_cache_set_partial(BigInt(80 * BLOCK + 500000), a1, 64)
    new Uint8Array(wasm.memory.buffer, a1, 64).fill(0x66)
    wasm.pt_cache_append_partial(BigInt(80 * BLOCK + 500064), a1, 64)
    const gotP = wasm.pt_cache_read_cached(BigInt(80 * BLOCK + 500060), dst, 8, 1) >>> 0
    assert.equal(gotP, 8, `${label} reads across appended partial_data boundary`)
    const viewP = new Uint8Array(wasm.memory.buffer, dst, 8)
    assert.deepEqual([...viewP], [0x55, 0x55, 0x55, 0x55, 0x66, 0x66, 0x66, 0x66])
    wasm.pt_free(a1, 64)
    wasm.pt_free(dst, 64)
  }
})

test('Worker progressive probeStream returns at 512 KiB, caps burst concurrency to 1, and uses 512 KiB seek probes', async () => {
  const posted = []
  const fetchCalls = []
  const xhrRanges = []
  let releaseBlock0Tail = null
  let configureCalls = 0
  let hostReadAt = null
  const blockStates = new Map()
  const inflightSet = new Set()
  const mem = new WebAssembly.Memory({ initial: 128 })
  let heap = 65536
  const jsonBuf = { ptr: 0, len: 0 }
  const writeJson = (obj) => {
    const bytes = new TextEncoder().encode(JSON.stringify(obj))
    const ptr = heap
    heap += bytes.length
    new Uint8Array(mem.buffer, ptr, bytes.length).set(bytes)
    jsonBuf.ptr = ptr
    jsonBuf.len = bytes.length
  }

  const fakeWasm = {
    memory: mem,
    pt_alloc: (n) => {
      const p = heap
      heap += (n + 7) & ~7
      return p
    },
    pt_free: () => {},
    pt_abi_json: () => {
      writeJson({
        tier: 'lite',
        mode: { software: 0, mse: 1, webcodecs: 2 },
        step: { eof: 0, yield: 10, yieldBlock: 11, needsFull: -2, mseInit: 1, mseSegment: 2 },
        limits: { maxCacheBlocks: 48, prefetchInFlight: 6, prefetchLookahead: 24 }
      })
      return jsonBuf.len
    },
    pt_json_ptr: () => jsonBuf.ptr,
    pt_json_len: () => jsonBuf.len,
    pt_open: () => {
      writeJson({
        tier: 'lite',
        needsFull: false,
        container: 'matroska',
        duration: 3600,
        mseType: 'video/mp4',
        tracks: [],
        defaultVideo: 0,
        defaultAudio: 1
      })
      return 0
    },
    pt_configure: () => {
      configureCalls++
      return 0
    },
    pt_seek: () => {
      // Simulate demuxer reading 16 KiB at a mid-block offset (block 100 + 600 KiB)
      if (hostReadAt) hostReadAt(BigInt(100 * BLOCK + 600 * 1024), fakeWasm.pt_alloc(16384), 16384)
      return 0
    },
    pt_close: () => {},
    pt_set_clock: () => {},
    pt_set_hidden: () => {},
    pt_ctrl_buffered_ahead: () => 1,
    pt_ctrl_apply_clock: () => {},
    pt_ctrl_set_audio_queued: () => {},
    pt_cache_clear_all: () => {
      blockStates.clear()
      inflightSet.clear()
    },
    pt_cache_reset_stream: () => {},
    pt_cache_set_stream_len: () => {},
    pt_cache_set_inflight: (idx, active) => {
      if (active) inflightSet.add(idx)
      else inflightSet.delete(idx)
    },
    pt_cache_clear_inflight: () => inflightSet.clear(),
    pt_cache_alloc_chunk: (idx, off, len) => fakeWasm.pt_alloc(len),
    pt_cache_commit_chunk: (idx, validLen, complete) => {
      blockStates.set(idx, (complete ? 0x80000000 : 0) | (validLen & 0x7fffffff))
      return -1
    },
    pt_cache_alloc_block: (_idx, len) => fakeWasm.pt_alloc(len),
    pt_cache_commit_block: (idx, len) => {
      blockStates.set(idx, 0x80000000 | len)
      return -1
    },
    pt_cache_set_partial: () => {},
    pt_cache_append_partial: () => {},
    pt_cache_block_state: (idx) => blockStates.get(idx) || 0,
    pt_cache_take_read_req: () => 0,
    pt_cache_last_posted_block: () => 100
  }

  const totalLen = 200 * BLOCK
  const mockFetch = async (url, opts = {}) => {
    const range = opts.headers?.Range || opts.headers?.range || ''
    fetchCalls.push({ url, range, priority: opts.priority || '' })
    if (url.endsWith('.wasm')) {
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }
    }
    if (range === `bytes=0-${BLOCK - 1}` || range === 'bytes=0-') {
      let step = 0
      return {
        ok: true,
        status: 206,
        headers: new Map([['Content-Range', `bytes 0-${BLOCK - 1}/${totalLen}`]]),
        body: {
          getReader() {
            return {
              async read() {
                if (step === 0) {
                  step = 1
                  return { done: false, value: new Uint8Array(512 * 1024) }
                }
                if (step === 1) {
                  step = 2
                  await new Promise((resolve) => {
                    releaseBlock0Tail = resolve
                  })
                  return { done: false, value: new Uint8Array(BLOCK - 512 * 1024) }
                }
                return { done: true, value: undefined }
              },
              cancel() {}
            }
          }
        }
      }
    }
    return {
      ok: true,
      status: 206,
      headers: new Map([['Content-Range', `bytes 0-65535/${totalLen}`]]),
      arrayBuffer: async () => new ArrayBuffer(65536)
    }
  }

  function MockXhr() {
    this.open = () => {}
    this.setRequestHeader = (k, v) => {
      if (k === 'Range') this._range = v
    }
    this.send = () => {
      xhrRanges.push(this._range)
      const [s, e] = this._range.slice(6).split('-').map(Number)
      this.status = 206
      this.response = new ArrayBuffer(e - s + 1)
    }
  }

  const selfObj = {
    postMessage: (m) => posted.push(m),
    performance: { now: () => Date.now(), timeOrigin: 0 },
    onmessage: null
  }
  const ctx = vm.createContext({
    self: selfObj,
    fetch: mockFetch,
    XMLHttpRequest: MockXhr,
    AbortController,
    AbortSignal,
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
    Date,
    Math,
    Number,
    JSON,
    Error,
    setTimeout,
    clearTimeout,
    performance: selfObj.performance,
    WebAssembly: {
      instantiate: async (_bytes, imports) => {
        hostReadAt = imports.env.host_read_at
        return { instance: { exports: fakeWasm } }
      }
    }
  })
  vm.runInContext(WORKER_SRC, ctx)

  // 1. Open resolves manifest as soon as first 512 KiB of block 0 lands (tail still paused!)
  try {
    selfObj.onmessage({
      data: {
        cmd: 'open',
        seq: 1,
        streamUrl: 'http://127.0.0.1/blob',
        wasmUrl: 'http://127.0.0.1/peartube_web.wasm',
        ext: 'mkv'
      }
    })
    for (let i = 0; i < 40 && !posted.some((m) => m.type === 'manifest'); i++)
      await new Promise((r) => setTimeout(r, 15))
    const mf = posted.find((m) => m.type === 'manifest')
    assert.ok(mf, 'manifest resolved before block 0 tail finished')
    assert.equal(mf.workerPrefetch, true, 'manifest advertises workerPrefetch: true')
    assert.equal(
      typeof releaseBlock0Tail,
      'function',
      'block 0 tail stream is still open in background'
    )
    releaseBlock0Tail()
    await new Promise((r) => setTimeout(r, 20))

    // 2. Verify concurrency ladder: 1 for immediate uncached anchor/next block head-start, 3 once head-start lands or primed on fast link, 4 when building buffer or slow link (never 6!)
    const cBurst = vm.runInContext(
      'playerPrimed = false; mseBufferedAheadSec = 0; workerDesiredConcurrency(5, 5)',
      ctx
    )
    const cSeekMulti = vm.runInContext(
      'playerPrimed = false; mseBufferedAheadSec = 0; workerDesiredConcurrency(7, 5)',
      ctx
    )
    const cBuildBuf = vm.runInContext(
      'playerPrimed = true; mseBufferedAheadSec = 2.0; ewmaBytesPerSec = 10_000_000; workerDesiredConcurrency(1, 0)',
      ctx
    )
    const cSteadyFast = vm.runInContext(
      'playerPrimed = true; mseBufferedAheadSec = 8.0; ewmaBytesPerSec = 10_000_000; workerDesiredConcurrency(2, 0)',
      ctx
    )
    const cSteadySlow = vm.runInContext(
      'playerPrimed = true; mseBufferedAheadSec = 8.0; ewmaBytesPerSec = 1_500_000; workerDesiredConcurrency(2, 0)',
      ctx
    )
    assert.equal(
      cBurst,
      1,
      'burst concurrency strictly 1 for immediate uncached anchor block head-start'
    )
    assert.equal(cSeekMulti, 3, 'multi-block seek scales to 3 once anchor block has head-start')
    assert.equal(
      cBuildBuf,
      4,
      'buffer-building concurrency ramps to 4 (leaves 2 HTTP/1.1 sockets free)'
    )
    assert.equal(
      cSteadyFast,
      3,
      'steady-state fast-link concurrency is 3 (leaves 3 HTTP/1.1 sockets free)'
    )
    assert.equal(
      cSteadySlow,
      4,
      'steady-state slow-link concurrency caps at 4 (leaves 2 HTTP/1.1 sockets free)'
    )

    // 3. Start then Seek with unchanged tracks: skips duplicate pt_configure, probes only 256 KiB, and fetches only mid-block tail!
    selfObj.onmessage({
      data: {
        cmd: 'start',
        seq: 1,
        time: 0,
        videoStream: 0,
        audioStream: 1,
        subStream: -1,
        useMse: true
      }
    })
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(configureCalls, 1, 'start calls pt_configure once')

    fetchCalls.length = 0
    xhrRanges.length = 0
    selfObj.onmessage({
      data: {
        cmd: 'seek',
        seq: 2,
        time: 561,
        videoStream: 0,
        audioStream: 1,
        subStream: -1,
        useMse: true
      }
    })
    for (let i = 0; i < 40 && !posted.some((m) => m.type === 'flushed' && m.seq === 2); i++)
      await new Promise((r) => setTimeout(r, 15))
    assert.equal(configureCalls, 1, 'seek with unchanged streams skips redundant pt_configure')
    assert.equal(xhrRanges.length, 1, 'seek ran 1 compact sync probe')
    const [s, e] = xhrRanges[0].slice(6).split('-').map(Number)
    assert.equal(e - s + 1, 512 * 1024, 'seek probe fetches 512 KiB instead of full 2 MiB block')
    const tailStart = 100 * BLOCK + 600 * 1024 + 512 * 1024
    const tailEnd = 101 * BLOCK - 1
    assert.ok(
      fetchCalls.some(
        (f) =>
          (f.range === `bytes=${tailStart}-${tailEnd}` || f.range === `bytes=${tailStart}-`) &&
          f.priority === 'high'
      ),
      `mid-block seek streams from remaining block tail (${tailStart}-), got ${JSON.stringify(fetchCalls)}`
    )
  } finally {
    selfObj.onmessage({ data: { cmd: 'close' } })
    await new Promise((r) => setTimeout(r, 15))
  }
})

test('UI instant in-buffer seek jumps video+audioRing with zero MediaSource teardown and far seek reuses open SourceBuffer', () => {
  const script = getMainScript()
  const helperSrc = sliceBetween(
    script,
    '  function canInstantInBufferSeek (targetSecs)',
    '  function resetMediaOutputs (targetSecs)'
  )
  const clockReports = []
  const stoppedNodes = []
  const startedNodes = []
  const sbCalls = []
  let setupCalls = 0
  let hideCalls = 0
  const video = {
    currentTime: 10,
    paused: false,
    playbackRate: 1,
    pause() {
      this.paused = true
    },
    play() {
      this.paused = false
      return Promise.resolve()
    }
  }
  const p = {
    useMse: true,
    primed: true,
    rebuffering: false,
    paused: false,
    duration: 3600,
    audioStream: 1,
    lastAudioPts: 20,
    pendingClearAll: false,
    mseQueue: [],
    mseKeyframes: [],
    mseReady: true,
    mseStartAt: 0,
    pendingEvictTo: 0,
    audioNodes: [{ node: { stop: () => stoppedNodes.push('old'), disconnect: () => {} } }],
    pendingAudio: [],
    audioRing: [
      { pts: 8, endPts: 12, buf: { duration: 4 } },
      { pts: 12, endPts: 16, buf: { duration: 4 } },
      { pts: 16, endPts: 20, buf: { duration: 4 } }
    ],
    audioCtx: {
      currentTime: 50,
      createBufferSource() {
        return {
          buffer: null,
          connect() {},
          start(when, off) {
            startedNodes.push({
              when: +when.toFixed(3),
              off: +off.toFixed(3),
              dur: this.buffer.duration
            })
          }
        }
      }
    },
    gainNode: {},
    ms: { readyState: 'open' },
    sb: {
      updating: false,
      buffered: { length: 1, start: () => 0, end: () => 25 },
      abort() {
        sbCalls.push(['abort'])
      },
      remove(s, e) {
        sbCalls.push(['remove', s, e])
      }
    }
  }
  const ctx = vm.createContext({
    p,
    player: p,
    video,
    performance: { now: () => 1234 },
    Math,
    hideStatus: () => {
      hideCalls++
    },
    syncWorkerClock: (t, playing, extra) => clockReports.push({ t, playing, extra }),
    setupMse: () => {
      setupCalls++
    }
  })
  vm.runInContext(helperSrc, ctx)

  // 1. In-buffer seek to 14.5s succeeds immediately with zero MediaSource teardown
  assert.equal(ctx.canInstantInBufferSeek(14.5), true)
  assert.equal(ctx.tryInstantInBufferSeek(14.5), true)
  assert.equal(video.currentTime, 14.5)
  assert.equal(stoppedNodes.length, 1, 'stopped old scheduled audio node')
  assert.equal(
    startedNodes.length,
    2,
    'rescheduled overlapping [12..16] at off=2.5 and [16..20] at off=0'
  )
  assert.equal(startedNodes[0].off, 2.5)
  assert.equal(startedNodes[1].off, 0)
  assert.equal(setupCalls, 0, 'zero MediaSource teardown on in-buffer seek')
  assert.equal(hideCalls, 1)
  assert.equal(clockReports.length, 1)
  assert.equal(clockReports[0].extra?.setAudioQueued, 5.5)

  // 2. Out-of-buffer seek is rejected by in-buffer fast path and reuses open SourceBuffer via finite sb.remove
  assert.equal(ctx.canInstantInBufferSeek(500), false)
  ctx.reuseOrSetupMse(500)
  assert.equal(setupCalls, 0, 'far seek reuses open MediaSource without recreating it')
  assert.equal(p.pendingClearAll, true)
  assert.equal(sbCalls.length, 1)
  assert.equal(sbCalls[0][0], 'remove')
  assert.equal(sbCalls[0][1], 0)
  assert.ok(
    Number.isFinite(sbCalls[0][2]) && sbCalls[0][2] >= 3600,
    'remove end is finite and covers duration'
  )

  // 3. Track switches pass forceFull: true and nudge coalescing is <= 120 ms (0 ms in-buffer)
  assert.ok(
    script.includes(
      'seekTo(player.currentMediaTime ? player.currentMediaTime() : (player.freeBaseMedia || 0), { forceFull: true })'
    )
  )
  assert.ok(script.includes('if (!seekTimer && player.canInstantInBufferSeek?.(next))'))
  assert.ok(script.includes('}, 120)'))
})
