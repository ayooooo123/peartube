// Unit & integration tests for the 10x-100x Web Player TTFF breakthroughs:
//   1. Parallel ensureWasm + probeStream
//   2. Tight MKV fast-open probe (>256 KiB header) + seamless handoff to continuous stream
//   3. Pure-JS EBML CuePoint parser + 1-RTT interpolated binary-search MKV Cues
//   4. Single continuous open-ended Range stream with 20 MiB backpressure & seek abort
//   5. Single-shot open + autoStart (zero manifest->start round-trip)
//   6. Relay HTTP immutable caching on ?v= /web/ assets & keep-alive HTTPS proxy agent
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createApi } from '../src/http.js'

const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const HTTP_PROXY_SRC = readFileSync(
  new URL('../src/external/http-proxy.js', import.meta.url),
  'utf8'
)
const STREAM_BLOCK = 2 * 1024 * 1024

function encodeEbmlSize(val, minWidth = 1) {
  let width = minWidth
  while (width < 8) {
    const max = Math.pow(2, 7 * width) - 2
    if (val <= max) break
    width++
  }
  const out = new Uint8Array(width)
  let rem = val
  for (let i = width - 1; i >= 0; i--) {
    out[i] = rem % 256
    rem = Math.floor(rem / 256)
  }
  out[0] |= 1 << (8 - width)
  return out
}

function encodeEbmlUint(val) {
  const bytes = []
  let rem = val
  do {
    bytes.unshift(rem % 256)
    rem = Math.floor(rem / 256)
  } while (rem > 0)
  return new Uint8Array(bytes)
}

function ebmlElem(idBytes, body) {
  const sz = encodeEbmlSize(body.byteLength)
  const out = new Uint8Array(idBytes.length + sz.length + body.byteLength)
  out.set(idBytes, 0)
  out.set(sz, idBytes.length)
  out.set(body, idBytes.length + sz.length)
  return out
}

function concatBytes(list) {
  let total = 0
  for (const b of list) total += b.byteLength
  const out = new Uint8Array(total)
  let off = 0
  for (const b of list) {
    out.set(b, off)
    off += b.byteLength
  }
  return out
}

function buildCuePoint(timeTicks, tracks) {
  const parts = [ebmlElem([0xb3], encodeEbmlUint(timeTicks))]
  for (const t of tracks) {
    const posParts = [
      ebmlElem([0xf7], encodeEbmlUint(t.track)),
      ebmlElem([0xf1], encodeEbmlUint(t.clusterPos))
    ]
    if (t.relPos) posParts.push(ebmlElem([0xf0], encodeEbmlUint(t.relPos)))
    parts.push(ebmlElem([0xb7], concatBytes(posParts)))
  }
  return ebmlElem([0xbb], concatBytes(parts))
}

function buildSyntheticMkvCues({ count, durationSecs, segDataOff, vbrCurve = false }) {
  const entries = []
  const chunks = []
  for (let i = 0; i < count; i++) {
    const frac = i / Math.max(1, count - 1)
    const curved = vbrCurve ? Math.pow(frac, 1.35) : frac
    const timeTicks = Math.round(curved * durationSecs * 1000)
    // Inject occasional 0xBB byte values into clusterPos to exercise resync false-positive resistance.
    const clusterPos = 0x100000 + i * 0x1bb00 + (i % 7 === 0 ? 0xbb : 0)
    const relPos = i % 5 === 0 ? 512 : 0
    const cp = buildCuePoint(timeTicks, [
      { track: 2, clusterPos: clusterPos + 4096 },
      { track: 1, clusterPos, relPos }
    ])
    chunks.push(cp)
    entries.push({
      timeSecs: timeTicks / 1000,
      clusterOff: segDataOff + clusterPos,
      relPos
    })
  }
  const body = concatBytes(chunks)
  const full = ebmlElem([0x1c, 0x53, 0xbb, 0x6b], body)
  return { bytes: full, entries }
}

function buildSyntheticMkvHead({ clusterOff, firstFrameBytes, cuesRelPos, tsScaleNs = 1_000_000 }) {
  const ebmlHdr = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array([0x42, 0x86, 0x81, 0x01]))
  const segId = new Uint8Array([0x18, 0x53, 0x80, 0x67])
  const segSz = new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
  const segDataOff = ebmlHdr.byteLength + segId.byteLength + segSz.byteLength

  const seekEntry = ebmlElem(
    [0x4d, 0xbb],
    concatBytes([
      ebmlElem([0x53, 0xab], new Uint8Array([0x1c, 0x53, 0xbb, 0x6b])),
      ebmlElem([0x53, 0xac], encodeEbmlUint(cuesRelPos))
    ])
  )
  const seekHead = ebmlElem([0x11, 0x4d, 0x9b, 0x74], seekEntry)
  const info = ebmlElem(
    [0x15, 0x49, 0xa9, 0x66],
    ebmlElem([0x2a, 0xd7, 0xb1], encodeEbmlUint(tsScaleNs))
  )
  const videoTrack = ebmlElem(
    [0xae],
    concatBytes([ebmlElem([0xd7], encodeEbmlUint(1)), ebmlElem([0x83], encodeEbmlUint(1))])
  )
  const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], videoTrack)
  const metaParts = concatBytes([seekHead, info, tracks])
  const padTarget = Math.max(0, clusterOff - (segDataOff + metaParts.byteLength) - 4)
  const voidElem = ebmlElem([0xec], new Uint8Array(padTarget))
  const preCluster = concatBytes([ebmlHdr, segId, segSz, metaParts, voidElem])

  const simpleBlock = ebmlElem([0xa3], new Uint8Array(firstFrameBytes))
  const cluster = ebmlElem(
    [0x1f, 0x43, 0xb6, 0x75],
    concatBytes([ebmlElem([0xe7], encodeEbmlUint(0)), simpleBlock])
  )
  const head = concatBytes([preCluster, cluster])
  return { head, segDataOff, actualClusterOff: preCluster.byteLength }
}

function makeMockWasm(opts = {}) {
  const mem = new WebAssembly.Memory({ initial: 64 })
  let bump = 8192
  let jsonPtr = 0
  let jsonLen = 0
  let outPts = 0
  let outDur = 0
  let outW = 0
  let outPtr = 0
  let outLen = 0
  const blocks = new Map()
  const partialCalls = []
  const chunkCalls = []
  const injectedCues = []
  const clusterSeekCalls = []
  const events = []

  const writeJson = (obj) => {
    const bytes = new TextEncoder().encode(JSON.stringify(obj))
    jsonPtr = bump
    bump += (bytes.byteLength + 15) & ~15
    jsonLen = bytes.byteLength
    new Uint8Array(mem.buffer, jsonPtr, jsonLen).set(bytes)
    return jsonLen
  }

  const abiObj = {
    tier: opts.tier || 'lite',
    step: {
      needsFull: -2,
      eof: 0,
      mseInit: 1,
      mseSegment: 2,
      videoRgba: 3,
      audioPlanarF32: 4,
      subText: 5,
      subBitmap: 6,
      videoYuv420: 7,
      videoPacket: 8,
      yield: 9,
      yieldBlock: 10
    },
    mode: { software: 0, mse: 1, webcodecs: 2 },
    limits: {
      maxHiddenGops: 12,
      maxGopPkts: 320,
      prefetchInFlight: 6,
      prefetchLookahead: 16,
      maxCacheBlocks: 32
    }
  }

  const stepQueue = [...(opts.stepQueue || [])]

  const exp = {
    memory: mem,
    pt_alloc: (n) => {
      const p = bump
      bump += (Math.max(16, n) + 15) & ~15
      return p
    },
    pt_free: () => {},
    pt_abi_json: () => writeJson(abiObj),
    pt_json_ptr: () => jsonPtr,
    pt_json_len: () => jsonLen,
    pt_step_slot_ptr: () => 0,
    pt_out_ptr: () => outPtr,
    pt_out_len: () => outLen,
    pt_out_pts: () => outPts,
    pt_out_dur: () => outDur,
    pt_out_w: () => outW,
    pt_out_h: () => 0,
    pt_out_x: () => 0,
    pt_out_y: () => 0,
    pt_out_cw: () => 0,
    pt_out_ch: () => 0,
    pt_out_rate: () => 48000,
    pt_out_samples: () => 1024,
    pt_open: () => {
      events.push('pt_open')
      if (opts.onOpen) return opts.onOpen(writeJson, blocks)
      writeJson(
        opts.manifest || {
          tier: 'lite',
          needsFull: false,
          container: 'matroska',
          duration: 10140,
          width: 3840,
          height: 2160,
          mseType: 'video/mp4; codecs="hvc1.2.4.L153.B0"',
          webCodecs: null,
          tracks: [
            { stream: 0, kind: 'video', codec: 'h265' },
            { stream: 1, kind: 'audio', codec: 'ac3' }
          ],
          chapters: [],
          defaultVideo: 0,
          defaultAudio: 1,
          deferredTailOffset: opts.deferredTailOffset ?? null,
          defaultSubtitle: null
        }
      )
      return 0
    },
    pt_configure: (...args) => {
      events.push(['pt_configure', ...args])
      return 0
    },
    pt_seek: (t) => {
      events.push(['pt_seek', t])
      outPts = t
      return 0
    },
    pt_seek_ex: (t, snap, emitInit) => {
      events.push(['pt_seek_ex', t, snap, emitInit])
      outPts = t
      return 0
    },
    pt_prepare_mkv_cues: () => 0,
    pt_seek_hint: () => 0,
    pt_set_clock: () => {},
    pt_set_hidden: () => {},
    pt_ctrl_buffered_ahead: () => 0,
    pt_ctrl_max_evict_cap: () => 0,
    pt_cache_clear_all: () => {
      events.push('pt_cache_clear_all')
      blocks.clear()
    },
    pt_cache_reset_stream: () => {},
    pt_cache_set_stream_len: () => {},
    pt_cache_set_inflight: () => {},
    pt_cache_clear_inflight: () => {},
    pt_cache_take_read_req: () => 0,
    pt_cache_last_posted_block: () => 0,
    pt_cache_seek_offset: () => -1,
    pt_cache_block_state: (idx) => blocks.get(idx) || 0,
    pt_cache_alloc_chunk: (_idx, _off, _len) => 1024 * 1024,
    pt_cache_commit_chunk: (idx, newValid, complete) => {
      chunkCalls.push({ idx, newValid, complete })
      const prev = blocks.get(idx) || 0
      const prevLen = prev & 0x7fffffff
      const nextLen = Math.max(prevLen, newValid)
      blocks.set(idx, complete ? 0x80000000 | nextLen : nextLen)
      return -1
    },
    pt_cache_alloc_block: (_idx, len) => exp.pt_alloc(len),
    pt_cache_commit_block: (idx, len) => {
      blocks.set(idx, 0x80000000 | len)
      return -1
    },
    pt_cache_put_head: () => {},
    pt_cache_put_tail: () => {},
    pt_cache_set_partial: (start, _ptr, len) => partialCalls.push({ start: Number(start), len }),
    pt_cache_append_partial: (start, _ptr, len) => partialCalls.push({ start: Number(start), len }),
    pt_step: () => {
      if (stepQueue.length === 0) return 0
      const item = stepQueue.shift()
      const data = item.bytes || new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70])
      outPtr = exp.pt_alloc(data.byteLength)
      outLen = data.byteLength
      new Uint8Array(mem.buffer, outPtr, outLen).set(data)
      outPts = item.pts || 0
      outDur = item.dur || 0
      outW = item.w ?? 0xffffffff
      return item.code
    },
    pt_close: () => {}
  }

  if (opts.enableInjectCue !== false) {
    exp.pt_inject_mkv_cue = (timeSecs, clusterOff) => {
      injectedCues.push({ timeSecs, clusterOff: Number(clusterOff) })
      return 1
    }
  }
  if (opts.enableSeekClusterOff !== false) {
    exp.pt_seek_cluster_off = (targetSecs, clusterOff, cueTimeSecs, snapFlag, emitInit) => {
      clusterSeekCalls.push({
        targetSecs,
        clusterOff: Number(clusterOff),
        cueTimeSecs,
        snapFlag,
        emitInit
      })
      outPts = snapFlag ? cueTimeSecs : targetSecs
      return 0
    }
  }

  return { exp, blocks, partialCalls, chunkCalls, injectedCues, clusterSeekCalls, events }
}

function createWorkerEnv({ fetchImpl, instantiateImpl }) {
  const posted = []
  const selfObj = {
    origin: 'http://127.0.0.1:8080',
    performance: { timeOrigin: 0, now: () => performance.now() },
    postMessage: (m) => posted.push(m),
    onmessage: null
  }
  const ctx = vm.createContext({
    self: selfObj,
    performance: selfObj.performance,
    TextDecoder,
    TextEncoder,
    AbortController,
    AbortSignal,
    URL,
    setTimeout,
    clearTimeout,
    Uint8Array,
    Int32Array,
    Uint32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    BigInt,
    Map,
    Set,
    Promise,
    Math,
    Number,
    Boolean,
    String,
    JSON,
    Error,
    TypeError,
    fetch: fetchImpl,
    WebAssembly: {
      RuntimeError: WebAssembly.RuntimeError,
      instantiateStreaming: null,
      instantiate: instantiateImpl
    },
    XMLHttpRequest: function MockXhr() {
      this.open = () => {}
      this.setRequestHeader = () => {}
      this.send = () => {
        this.status = 404
        this.response = new ArrayBuffer(0)
      }
    }
  })
  vm.runInContext(WORKER_SRC, ctx)
  return {
    ctx,
    selfObj,
    posted,
    evalInWorker: (code) => vm.runInContext(code, ctx)
  }
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

// The relay takes an unmarked read for the viewer's place. Another origin would need a CORS preflight for the mark.
test('the worker marks the reads that are not where the viewer is, only for its own origin', async () => {
  const MiB = 1024 * 1024
  const configured = 'closed = false; configured = true; streamingMode = true'
  const closed = 'closed = false; configured = false; streamingMode = false'
  // [read, the state it starts in, the code that starts it]. `at` is the film's URL.
  const aside = [
    ['the deferred index', closed, () => 'startDeferredTailFetch(true)'],
    [
      'the cues',
      closed,
      (at) => `binarySearchMkvCue(${at}, 88080384, 100663296, 48, 1e6, 1, 60, 600)`
    ],
    ['the end of an MP4', closed, (at) => `fetchTailProbe(${at}, streamLen, activeSeq)`],
    ['a hover on a title', closed, (at) => `startPrewarm(${at}); prewarmCache.responsePromise`],
    [
      'a hover on the seek bar',
      configured,
      () => 'launchSeekPrewarmAt(41943040); seekPrewarm.promise'
    ],
    ['a subtitle backfill', configured, () => 'runAsyncSubBackfill(1, 0, 60, 41943040, 1048576)'],
    ['a header read at open', closed, () => 'readAtSync(0, 4096, 1024)'],
    [
      'an index read of a seek',
      configured,
      () => 'inSeekProbe = true; readAtSync(88080384, 4096, 1024)'
    ]
  ]
  const viewer = [
    ['the stream', configured, () => 'void startContinuousStream(41943040)'],
    ['a block of the read-ahead', configured, () => 'void startWorkerBlockFetch(20, true)'],
    ['the rest of a block', configured, () => 'void startWorkerTailFetch(20, 42000000, 44040192)'],
    ['a seek', configured, () => 'void startSeekBurst(41943040, 42000000, activeSeq)'],
    ['a read of the demuxer', configured, () => 'readAtSync(41943040, 4096, 1024)']
  ]
  const marks = {
    '/v1/blob?key=a': 'index',
    'http://127.0.0.1:8080/v1/blob?key=a': 'index',
    'http://127.0.0.1:9090/v1/blob?key=a': undefined,
    'https://films.example/a.mkv': undefined,
    'http://[': undefined
  }
  for (const [url, mark] of Object.entries(marks)) {
    const reads = []
    const env = createWorkerEnv({
      fetchImpl: async (to, { headers } = {}) => {
        if (to.includes('.wasm')) return new Promise(() => {})
        reads.push([headers.Range, headers['x-peartube-probe']])
        return { ok: false, status: 503 }
      }
    })
    env.ctx.XMLHttpRequest = function () {
      const headers = {}
      this.open = () => {}
      this.setRequestHeader = (name, value) => (headers[name] = value)
      this.send = () => {
        reads.push([headers.Range, headers['x-peartube-probe']])
        this.status = 404
      }
    }
    const at = JSON.stringify(url)
    env.evalInWorker(
      `closed = false; streamUrl = ${at}; streamLen = ${96 * MiB}; deferredTailOffset = ${84 * MiB}`
    )
    assert.equal(await env.evalInWorker('startDeferredTailFetch(true)'), false)
    const tail = [`bytes=${84 * MiB}-${96 * MiB - 1}`, mark]
    assert.deepEqual(reads.splice(0), [tail, tail], `the deferred index of ${url}`)
    for (const [list, want] of [
      [aside, mark],
      [viewer, undefined]
    ]) {
      for (const [read, state, code] of list) {
        env.evalInWorker(
          `${state}; streamUrl = ${at}; streamLen = ${96 * MiB}; deferredTailOffset = ${84 * MiB}; inSeekProbe = false`
        )
        await env.evalInWorker(code(at))
        const got = reads.splice(0)
        assert.ok(got.length > 0, `${read} asks for data`)
        for (const [range, sent] of got) {
          assert.match(range, /^bytes=\d+-\d*$/)
          assert.equal(sent, want, `${read} of ${url}`)
        }
        env.evalInWorker('closed = true; abortWorkerPrefetch(); abortSeekPrewarm(true)')
      }
    }

    const wasmUrl = '/web/peartube_web.wasm'
    env.selfObj.onmessage({ data: { cmd: 'open', seq: 1, streamUrl: url, wasmUrl, ext: 'mkv' } })
    await tick(15)
    assert.deepEqual(reads[0], ['bytes=0-', undefined], `the playback of ${url}`)
  }
})

test('a start in the middle marks the header and the index, not the place where it starts', async () => {
  const total = 96 * 1024 * 1024
  const clusterOff = 320 * 1024
  const cuesRelPos = total - 256 * 1024
  const { head, segDataOff } = buildSyntheticMkvHead({
    clusterOff,
    firstFrameBytes: 12 * 1024,
    cuesRelPos
  })
  const cues = buildSyntheticMkvCues({
    count: 600,
    durationSecs: 600,
    segDataOff,
    vbrCurve: false
  }).bytes
  const reads = []
  const env = createWorkerEnv({
    fetchImpl: async (to, { headers } = {}) => {
      if (to.includes('.wasm')) return new Promise(() => {})
      const start = Number(/^bytes=(\d+)-/.exec(headers.Range)[1])
      reads.push([start, headers['x-peartube-probe']])
      const body = start === 0 ? head : new Uint8Array(total - start)
      if (start > 0) body.set(cues.subarray(0, body.length))
      return new Response(body, {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${total - 1}/${total}` }
      })
    }
  })
  env.selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 1,
      streamUrl: '/v1/blob?key=a',
      wasmUrl: '/web/peartube_web.wasm',
      ext: 'mkv',
      autoStart: { time: 300, preferMse: true }
    }
  })
  for (let i = 0; i < 100 && reads.length < 3; i++) await tick(10)
  assert.deepEqual(reads.slice(0, 2), [
    [0, 'index'],
    [segDataOff + cuesRelPos, 'index']
  ])
  assert.ok(reads[2][0] > clusterOff && reads[2][0] < segDataOff + cuesRelPos, `${reads[2]}`)
  assert.equal(reads[2][1], undefined, 'the viewer starts here')
})

test('EBML CuePoint parser resyncs mid-slice and binarySearchMkvCue locates exact cluster in <=2 probes on multi-MB Cues', async () => {
  const segDataOff = 48
  const durationSecs = 10140
  const cuesStart = 102_000_000_000
  const linear = buildSyntheticMkvCues({ count: 70000, durationSecs, segDataOff, vbrCurve: false })
  assert.ok(linear.bytes.byteLength > 2 * 1024 * 1024, 'synthetic Cues exceeds 2 MiB')
  const cuesEnd = cuesStart + linear.bytes.byteLength

  let rangeCalls = []
  const mockFetch = async (_url, init = {}) => {
    const range = init.headers?.Range || ''
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)
    assert.ok(m, `expected bounded 64 KiB Range, got ${range}`)
    const start = Number(m[1])
    const end = Number(m[2])
    assert.ok(end - start + 1 <= 64 * 1024, 'each cue probe must be <= 64 KiB')
    rangeCalls.push({ start, end })
    const slice = linear.bytes.subarray(start - cuesStart, end - cuesStart + 1)
    return {
      ok: true,
      status: 206,
      headers: { get: () => '' },
      arrayBuffer: async () =>
        slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength)
    }
  }

  const env = createWorkerEnv({
    fetchImpl: mockFetch,
    instantiateImpl: async () => ({ instance: { exports: makeMockWasm().exp } })
  })
  assert.equal(
    env.evalInWorker('typeof parseCuePointsFromSlice'),
    'function',
    'player-worker.js defines parseCuePointsFromSlice'
  )
  assert.equal(
    env.evalInWorker('typeof binarySearchMkvCue'),
    'function',
    'player-worker.js defines binarySearchMkvCue'
  )
  env.evalInWorker(`closed = false; openGen = 1; streamLen = ${cuesEnd};`)

  // 1. Mid-element resync on an arbitrary slice starting 11 bytes inside a CuePoint.
  const midSlice = linear.bytes.subarray(15000 + 11, 15000 + 11 + 4096)
  env.ctx.sliceArg = midSlice
  const parsedReal = vm.runInContext(
    `parseCuePointsFromSlice(sliceArg, ${segDataOff}, 1000000, 1, ${cuesEnd}, ${durationSecs})`,
    env.ctx
  )
  assert.ok(
    parsedReal.length > 50,
    `expected >50 parsed CuePoints from 4 KiB mid-slice, got ${parsedReal.length}`
  )
  assert.ok(
    parsedReal.every((c) => c.track === 1 && c.clusterOff >= segDataOff),
    'parser selects video track 1 and computes absolute clusterOff = segDataOff + clusterPos'
  )

  // 2. Linear Cues: exact target found in <= 2 probes (typically 1 single 64 KiB RTT!).
  const target1 = 5432.5
  rangeCalls = []
  const hit1 = await env.evalInWorker(
    `binarySearchMkvCue('/stream/interstellar.mkv', ${cuesStart}, ${cuesEnd}, ${segDataOff}, 1000000, 1, ${target1}, ${durationSecs}, null)`
  )
  assert.ok(hit1, 'binarySearchMkvCue returned a cue')
  assert.ok(
    rangeCalls.length <= 2,
    `linear multi-MB Cues resolved in <=2 probes (actual: ${rangeCalls.length})`
  )
  const expected1 = linear.entries.filter((e) => e.timeSecs <= target1 + 0.05).pop()
  assert.equal(hit1.clusterOff, expected1.clusterOff, 'exact clusterOff match')
  assert.equal(hit1.timeSecs, expected1.timeSecs, 'exact timeSecs match')

  // 3. Nearby repeat seek hits binaryCueCache in 0 HTTP probes!
  rangeCalls = []
  const hitCached = await env.evalInWorker(
    `binarySearchMkvCue('/stream/interstellar.mkv', ${cuesStart}, ${cuesEnd}, ${segDataOff}, 1000000, 1, ${target1 + 2.0}, ${durationSecs}, null)`
  )
  assert.ok(hitCached, 'cached nearby seek returns cue')
  assert.equal(rangeCalls.length, 0, 'nearby seek hits in-worker binaryCueCache with 0 RTTs')

  // 4. Non-linear VBR Cues: converges within <= 4 probes!
  const vbr = buildSyntheticMkvCues({ count: 65000, durationSecs, segDataOff, vbrCurve: true })
  const vbrEnd = cuesStart + vbr.bytes.byteLength
  let vbrCalls = 0
  const envVbr = createWorkerEnv({
    fetchImpl: async (_url, init = {}) => {
      vbrCalls++
      const m = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range || '')
      const s = Number(m[1])
      const e = Number(m[2])
      const sl = vbr.bytes.subarray(s - cuesStart, e - cuesStart + 1)
      return {
        ok: true,
        status: 206,
        headers: { get: () => '' },
        arrayBuffer: async () => sl.buffer.slice(sl.byteOffset, sl.byteOffset + sl.byteLength)
      }
    },
    instantiateImpl: async () => ({ instance: { exports: makeMockWasm().exp } })
  })
  envVbr.evalInWorker(`closed = false; openGen = 2; streamLen = ${vbrEnd};`)
  const targetVbr = 3100.0
  const hitVbr = await envVbr.evalInWorker(
    `binarySearchMkvCue('/stream/vbr.mkv', ${cuesStart}, ${vbrEnd}, ${segDataOff}, 1000000, 1, ${targetVbr}, ${durationSecs}, null)`
  )
  assert.ok(hitVbr, 'VBR Cues search converged')
  assert.ok(vbrCalls <= 4, `VBR Cues converged in <=4 probes (actual: ${vbrCalls})`)
  const expectedVbr = vbr.entries.filter((e) => e.timeSecs <= targetVbr + 0.05).pop()
  assert.equal(hitVbr.clusterOff, expectedVbr.clusterOff, 'VBR exact clusterOff match')
})

test('parallel ensureWasm + probeStream launches stream fetch before WASM resolves, tight MKV fastTarget opens <2 MiB, and same stream feeds block 1+', async () => {
  const clusterOff = 320 * 1024
  const firstFrameBytes = 12 * 1024
  const totalLen = 102_000_000_000
  const { head } = buildSyntheticMkvHead({
    clusterOff,
    firstFrameBytes,
    cuesRelPos: totalLen - 7 * 1024 * 1024
  })
  assert.ok(head.byteLength < 400 * 1024, 'synthetic Interstellar-style MKV head < 400 KiB')

  const wasmMock = makeMockWasm({
    deferredTailOffset: totalLen - 7 * 1024 * 1024,
    onOpen: (writeJson, blocks) => {
      const b0Valid = (blocks.get(0) || 0) & 0x7fffffff
      assert.ok(
        b0Valid < STREAM_BLOCK,
        `pt_open must run before downloading full 2 MiB block 0 (valid=${b0Valid})`
      )
      writeJson({
        tier: 'lite',
        needsFull: false,
        container: 'matroska',
        duration: 10140,
        width: 3840,
        height: 2160,
        mseType: 'video/mp4; codecs="hvc1.2.4.L153.B0"',
        webCodecs: null,
        tracks: [
          { stream: 0, kind: 'video', codec: 'h265' },
          { stream: 1, kind: 'audio', codec: 'ac3' }
        ],
        chapters: [],
        defaultVideo: 0,
        defaultAudio: 1,
        deferredTailOffset: totalLen - 7 * 1024 * 1024,
        defaultSubtitle: null
      })
      return 0
    }
  })

  const timeline = []
  let resolveWasmFetch = null
  let streamFetches = 0
  let streamPulls = 0
  let releaseStreamTail = null

  const mockFetch = async (url, init = {}) => {
    if (url.includes('.wasm')) {
      timeline.push('wasm-fetch-start')
      await new Promise((r) => {
        resolveWasmFetch = r
      })
      timeline.push('wasm-fetch-done')
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1]).buffer }
    }
    streamFetches++
    timeline.push('stream-fetch-start:' + (init.headers?.Range || ''))
    const chunkSize = 64 * 1024
    let offset = 0
    return {
      ok: true,
      status: 206,
      headers: {
        get: (k) => (k === 'Content-Range' ? `bytes 0-${totalLen - 1}/${totalLen}` : null)
      },
      body: {
        getReader() {
          return {
            async read() {
              streamPulls++
              if (offset < 1280 * 1024) {
                const buf = new Uint8Array(chunkSize)
                if (offset < head.byteLength) {
                  const n = Math.min(chunkSize, head.byteLength - offset)
                  buf.set(head.subarray(offset, offset + n), 0)
                }
                offset += chunkSize
                return { done: false, value: buf }
              }
              if (offset < STREAM_BLOCK + 256 * 1024) {
                if (!releaseStreamTail) {
                  await new Promise((r) => {
                    releaseStreamTail = r
                  })
                }
                const buf = new Uint8Array(256 * 1024)
                offset += buf.byteLength
                return { done: false, value: buf }
              }
              return new Promise(() => {})
            },
            cancel: () => Promise.resolve()
          }
        }
      }
    }
  }

  const env = createWorkerEnv({
    fetchImpl: mockFetch,
    instantiateImpl: async () => {
      timeline.push('wasm-instantiated')
      return { instance: { exports: wasmMock.exp } }
    }
  })

  env.selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 1,
      streamUrl: '/stream/interstellar.mkv',
      wasmUrl: '/web/peartube_web.wasm?v=abc',
      ext: 'mkv'
    }
  })

  await tick(15)
  assert.ok(
    timeline.includes('wasm-fetch-start') && timeline.includes('stream-fetch-start:bytes=0-'),
    `stream fetch must start in parallel BEFORE WASM fetch resolves (timeline=${JSON.stringify(timeline)})`
  )
  assert.equal(
    wasmMock.events.length,
    0,
    'WASM cache methods must NOT be called before wasmPromise resolves'
  )

  resolveWasmFetch()
  for (let i = 0; i < 40 && !env.posted.some((m) => m.type === 'manifest'); i++) await tick(10)

  const mf = env.posted.find((m) => m.type === 'manifest')
  assert.ok(mf, 'manifest emitted after parallel open')
  assert.equal(streamFetches, 1, 'only 1 open-ended Range: bytes=0- fetch opened')
  assert.ok(
    wasmMock.events.indexOf('pt_cache_clear_all') < wasmMock.events.indexOf('pt_open'),
    'cache cleared and populated after WASM ready, before pt_open'
  )

  // Release the rest of the SAME open-ended stream across block 0 -> block 1 boundary.
  if (releaseStreamTail) releaseStreamTail()
  for (let i = 0; i < 40 && !(wasmMock.blocks.get(1) > 0); i++) await tick(10)

  assert.equal(
    streamFetches,
    1,
    'same response.body ReadableStream fed remainder of block 0 AND block 1 with zero extra HTTP fetches'
  )
  assert.ok(
    (wasmMock.blocks.get(0) & 0x80000000) !== 0,
    'block 0 marked complete by continuous stream'
  )
  assert.ok((wasmMock.blocks.get(1) || 0) > 0, 'block 1 populated by same continuous stream')
  assert.ok(streamPulls > 0, 'stream pulled chunks progressively')

  env.selfObj.onmessage({ data: { cmd: 'close' } })
  await tick(10)
})

test('continuous stream enforces 20 MiB backpressure, resumes on lastReadOff advance, aborts cleanly on seek, and skips background >2 MiB Cues', async () => {
  const totalLen = 64 * 1024 * 1024
  const wasmMock = makeMockWasm({ deferredTailOffset: totalLen - 7 * 1024 * 1024 })
  const fetchLogs = []
  let readCalls = 0
  const chunkBytes = 1024 * 1024

  const mockFetch = async (_url, init = {}) => {
    const entry = { range: init.headers?.Range || '', signal: init.signal }
    fetchLogs.push(entry)
    let sent = 0
    return {
      ok: true,
      status: 206,
      headers: { get: () => `bytes 0-${totalLen - 1}/${totalLen}` },
      body: {
        getReader() {
          return {
            async read() {
              if (init.signal?.aborted) throw new Error('aborted')
              readCalls++
              if (sent >= totalLen) return { done: true, value: undefined }
              sent += chunkBytes
              return { done: false, value: new Uint8Array(chunkBytes) }
            },
            cancel: () => Promise.resolve()
          }
        }
      }
    }
  }

  const env = createWorkerEnv({
    fetchImpl: mockFetch,
    instantiateImpl: async () => ({ instance: { exports: wasmMock.exp } })
  })
  env.ctx.__w = wasmMock.exp
  vm.runInContext(
    `activateWasm(__w); closed = false; configured = true; streamingMode = true; activeSeq = 1; streamUrl = '/stream/big.mkv'; streamLen = ${totalLen}; deferredTailOffset = ${totalLen - 7 * 1024 * 1024}; deferredTailLoaded = false; lastReadOff = 0;`,
    env.ctx
  )

  // scheduleDeferredTailFetch must NOT schedule background fetch for >2 MiB Cues!
  env.evalInWorker('scheduleDeferredTailFetch(10)')
  const hasDeferredTimer = env.evalInWorker('deferredTailTimer !== null')
  assert.equal(hasDeferredTimer, false, 'background Cues download skipped when tail > 2 MiB')

  // Start continuous stream at byte 0; should pause at ~21 MiB (once cursor - lastReadOff > 20 MiB).
  env.evalInWorker('startContinuousStream(0, { seq: 1 })')
  await tick(50)
  assert.equal(fetchLogs.length, 1, 'opens exactly ONE open-ended Range stream')
  assert.equal(fetchLogs[0].range, 'bytes=0-', 'uses open-ended Range: bytes=0-')
  const pausedCursor = env.evalInWorker('continuousStream.cursor')
  const pausedReads = readCalls
  assert.ok(
    pausedCursor >= 6 * 1024 * 1024 && pausedCursor <= 8 * 1024 * 1024,
    `continuous stream pauses at ~6 MiB backpressure cap (cursor=${pausedCursor})`
  )
  await tick(30)
  assert.equal(readCalls, pausedReads, 'reader.read() remains paused under backpressure')

  // Advance playback lastReadOff by 10 MiB -> stream resumes automatically!
  env.evalInWorker(`postReadBlock(${5}, false)`)
  await tick(50)
  const resumedCursor = env.evalInWorker('continuousStream.cursor')
  assert.ok(
    resumedCursor > pausedCursor + 6 * 1024 * 1024,
    `stream resumed automatically after lastReadOff advanced (before=${pausedCursor}, after=${resumedCursor})`
  )

  // Seek to mid-block offset -> aborts previous stream controller and opens ONE new Range stream!
  const seekOff = 30 * 1024 * 1024 + 123456
  env.evalInWorker(`startContinuousStream(${seekOff}, { exact: true, seq: 1 })`)
  await tick(30)
  assert.equal(
    fetchLogs[0].signal.aborted,
    true,
    'previous continuous stream aborted cleanly on seek'
  )
  assert.equal(fetchLogs.length, 2, 'opened exactly ONE new stream for seek')
  assert.equal(
    fetchLogs[1].range,
    `bytes=${seekOff}-`,
    'seek stream uses open-ended Range from exact seekOff'
  )

  env.selfObj.onmessage({ data: { cmd: 'close' } })
  await tick(10)
})

test('single-shot open with msg.autoStart configures tracks and emits mseInit + mseSeg in the same turn without cmd:start', async () => {
  const wasmMock = makeMockWasm({
    stepQueue: [
      { code: 1, pts: 0, dur: 0 },
      { code: 2, pts: 0, dur: 1.0, w: 0 }
    ]
  })

  const env = createWorkerEnv({
    fetchImpl: async (url) => {
      if (url.includes('.wasm')) {
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1]).buffer }
      }
      return {
        ok: true,
        status: 206,
        headers: { get: (k) => (k === 'Content-Range' ? 'bytes 0-1023/1024' : null) },
        arrayBuffer: async () => new Uint8Array(1024).buffer
      }
    },
    instantiateImpl: async () => ({ instance: { exports: wasmMock.exp } })
  })

  // 1. Single-shot open + autoStart emits manifest + mseInit + mseSeg automatically!
  env.selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 1,
      streamUrl: '/stream/instant.mkv',
      wasmUrl: '/web/peartube_web.wasm?v=1',
      ext: 'mkv',
      autoStart: {
        time: 0,
        preferMse: true,
        mseCodecs: ['hvc1', 'avc1'],
        allowWebCodecs: true,
        subStream: -1
      }
    }
  })
  await tick(40)

  const types = env.posted.map((m) => m.type)
  const mf = env.posted.find((m) => m.type === 'manifest' && m.seq === 1)
  assert.ok(mf, 'manifest posted')
  assert.deepEqual(
    { ...mf.autoStarted },
    {
      time: 0,
      videoStream: 0,
      audioStream: 1,
      subStream: -1,
      useMse: true,
      allowWebCodecs: false
    },
    'manifest echoes exact autoStarted track/mode selection'
  )
  assert.ok(
    types.includes('mseInit'),
    `autoStart emits mseInit without cmd:start (got ${types.join(',')})`
  )
  assert.ok(
    types.includes('mseSeg'),
    `autoStart emits mseSeg without cmd:start (got ${types.join(',')})`
  )

  // 2. Backward compatibility: omitting autoStart posts manifest ONLY and waits for cmd:start.
  env.posted.length = 0
  env.selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 2,
      streamUrl: '/stream/manual.mkv',
      wasmUrl: '/web/peartube_web.wasm?v=1',
      ext: 'mkv'
    }
  })
  await tick(40)
  const mf2 = env.posted.find((m) => m.type === 'manifest' && m.seq === 2)
  assert.ok(mf2, 'manual open posts manifest')
  assert.equal(mf2.autoStarted, undefined, 'manual open omits autoStarted')
  assert.equal(
    env.posted.some((m) => m.type === 'mseInit' || m.type === 'mseSeg'),
    false,
    'manual open does not start streaming until cmd:start'
  )

  env.selfObj.onmessage({ data: { cmd: 'close' } })
  await tick(10)
})

test('huge-Cues resume (autoStart time > 0) uses 1-RTT binarySearchMkvCue + pt_inject_mkv_cue + pt_seek_cluster_off without downloading full tail', async () => {
  const segDataOff = 48
  const durationSecs = 10140
  const cuesStart = 102_000_000_000
  const syntheticCues = buildSyntheticMkvCues({ count: 65000, durationSecs, segDataOff })
  const totalLen = cuesStart + syntheticCues.bytes.byteLength
  const { head } = buildSyntheticMkvHead({
    clusterOff: 128 * 1024,
    firstFrameBytes: 8 * 1024,
    cuesRelPos: cuesStart - segDataOff
  })

  const wasmMock = makeMockWasm({
    deferredTailOffset: cuesStart,
    manifest: {
      tier: 'lite',
      needsFull: false,
      container: 'matroska',
      duration: durationSecs,
      width: 3840,
      height: 2160,
      mseType: 'video/mp4; codecs="hvc1.2.4.L153.B0"',
      webCodecs: null,
      tracks: [
        { stream: 0, kind: 'video', codec: 'h265' },
        { stream: 1, kind: 'audio', codec: 'ac3' }
      ],
      chapters: [],
      defaultVideo: 0,
      defaultAudio: 1,
      deferredTailOffset: cuesStart,
      mkvSegmentDataOff: segDataOff,
      mkvTimecodeScaleNs: 1_000_000,
      mkvVideoTrackNum: 1,
      defaultSubtitle: null
    },
    stepQueue: [{ code: 1, pts: 0, dur: 0 }]
  })

  const ranges = []
  const mockFetch = async (url, init = {}) => {
    if (url.includes('.wasm')) {
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1]).buffer }
    }
    const range = init.headers?.Range || ''
    ranges.push(range)
    const mBounded = /^bytes=(\d+)-(\d+)$/.exec(range)
    if (mBounded) {
      const s = Number(mBounded[1])
      const e = Number(mBounded[2])
      assert.ok(
        e - s + 1 <= 64 * 1024,
        `huge Cues resume must NOT download full tail (got ${e - s + 1} bytes for ${range})`
      )
      const sl = syntheticCues.bytes.subarray(s - cuesStart, e - cuesStart + 1)
      return {
        ok: true,
        status: 206,
        headers: { get: () => `bytes ${s}-${e}/${totalLen}` },
        arrayBuffer: async () => sl.buffer.slice(sl.byteOffset, sl.byteOffset + sl.byteLength)
      }
    }
    const mOpen = /^bytes=(\d+)-$/.exec(range)
    const startOff = mOpen ? Number(mOpen[1]) : 0
    if (startOff === 0) {
      return {
        ok: true,
        status: 206,
        headers: { get: () => `bytes 0-${totalLen - 1}/${totalLen}` },
        arrayBuffer: async () =>
          head.buffer.slice(head.byteOffset, head.byteOffset + head.byteLength)
      }
    }
    return {
      ok: true,
      status: 206,
      headers: { get: () => `bytes ${startOff}-${totalLen - 1}/${totalLen}` },
      body: {
        getReader() {
          let sent = false
          return {
            async read() {
              if (!sent) {
                sent = true
                return { done: false, value: new Uint8Array(128 * 1024) }
              }
              return new Promise(() => {})
            },
            cancel: () => Promise.resolve()
          }
        }
      }
    }
  }

  const env = createWorkerEnv({
    fetchImpl: mockFetch,
    instantiateImpl: async () => ({ instance: { exports: wasmMock.exp } })
  })

  const resumeTime = 3600
  env.selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 1,
      streamUrl: '/stream/interstellar.mkv',
      wasmUrl: '/web/peartube_web.wasm?v=1',
      ext: 'mkv',
      autoStart: { time: resumeTime, preferMse: true }
    }
  })

  for (let i = 0; i < 40 && wasmMock.clusterSeekCalls.length === 0; i++) await tick(15)

  const expected = syntheticCues.entries.filter((e) => e.timeSecs <= resumeTime + 0.05).pop()
  assert.equal(wasmMock.injectedCues.length, 1, 'injected binary-searched cue into WASM')
  assert.equal(wasmMock.injectedCues[0].clusterOff, expected.clusterOff)
  assert.equal(wasmMock.clusterSeekCalls.length, 1, 'invoked pt_seek_cluster_off')
  assert.equal(wasmMock.clusterSeekCalls[0].clusterOff, expected.clusterOff)
  assert.equal(wasmMock.clusterSeekCalls[0].cueTimeSecs, expected.timeSecs)
  assert.equal(wasmMock.clusterSeekCalls[0].snapFlag, 0)
  assert.equal(wasmMock.clusterSeekCalls[0].emitInit, 1)
  assert.ok(
    ranges.includes(`bytes=${expected.clusterOff}-`),
    `opened continuous stream directly at target clusterOff (${expected.clusterOff}), ranges=${JSON.stringify(ranges)}`
  )

  env.selfObj.onmessage({ data: { cmd: 'close' } })
  await tick(10)
})

test('HTTP server sends Cache-Control: immutable on ?v= /web/ assets (including *.wasm.gz & player-worker.js) and http-proxy uses guarded keep-alive HTTPS agent', async (t) => {
  const api = createApi({
    node: {
      status: () => ({ peers: 0 }),
      findEntry: async () => null,
      entryHealth: () => ({}),
      streamUrl: () => '',
      heldBytes: async () => 0
    },
    acquirer: null,
    cast: null,
    apiToken: null,
    settings: null,
    mirror: null
  })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const { port } = api.address()

  const getHead = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, method: 'HEAD', path, headers }, (res) => {
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }))
      })
      req.on('error', reject)
      req.end()
    })

  for (const asset of [
    '/web/player-worker.js',
    '/web/peartube_web.wasm',
    '/web/peartube_web.wasm.gz',
    '/web/peartube_web_lite.wasm',
    '/web/peartube_web_lite.wasm.gz',
    '/web/peartube_web_h264.wasm',
    '/web/peartube_web_h264.wasm.gz',
    '/web/peartube_web_h265.wasm',
    '/web/peartube_web_h265.wasm.gz',
    '/web/peartube_web_vp9.wasm',
    '/web/peartube_web_vp9.wasm.gz',
    '/web/peartube_web_av1.wasm',
    '/web/peartube_web_av1.wasm.gz'
  ]) {
    const imm = await getHead(asset + '?v=build123')
    assert.equal(imm.status, 200, `${asset}?v= returns 200`)
    assert.equal(
      imm.headers['cache-control'],
      'public, max-age=31536000, immutable',
      `${asset}?v= returns immutable cache-control`
    )
    const noV = await getHead(asset)
    assert.equal(noV.status, 200, `${asset} without ?v= returns 200`)
    assert.equal(noV.headers['cache-control'], 'no-cache', `${asset} without ?v= returns no-cache`)
  }

  assert.match(
    HTTP_PROXY_SRC,
    /createGuardedHttpsAgent/,
    'http-proxy.js creates SSRF-guarded keep-alive HTTPS agents instead of agent: false'
  )
  assert.doesNotMatch(
    HTTP_PROXY_SRC,
    /agent:\s*opts\.agent\s*\|\|\s*false/,
    'http-proxy.js no longer forces agent: false when opts.agent is omitted'
  )
})

test('real compiled peartube_web_lite.wasm & peartube_web.wasm expose pt_inject_mkv_cue(f64, u64) and pt_seek_cluster_off(f64, u64, f64, i32, i32) matching player-worker BigInt calls', async () => {
  for (const name of ['peartube_web_lite.wasm', 'peartube_web.wasm']) {
    const bytes = readFileSync(new URL(`../web/assets/${name}`, import.meta.url))
    const { instance } = await WebAssembly.instantiate(bytes, {
      env: { host_stream_len: () => 0n, host_read_at: () => 0 }
    })
    const exp = instance.exports
    assert.equal(typeof exp.pt_inject_mkv_cue, 'function', `${name} exports pt_inject_mkv_cue`)
    assert.equal(exp.pt_inject_mkv_cue.length, 2, `${name} pt_inject_mkv_cue takes 2 args`)
    assert.equal(typeof exp.pt_seek_cluster_off, 'function', `${name} exports pt_seek_cluster_off`)
    assert.equal(exp.pt_seek_cluster_off.length, 5, `${name} pt_seek_cluster_off takes 5 args`)

    const env = createWorkerEnv({
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(0)
      }),
      instantiateImpl: async () => ({ instance })
    })
    env.ctx.__real = exp
    env.evalInWorker('activateWasm(__real); closed = false;')
    // Calling through worker helpers must not throw a BigInt/Number TypeError against real WASM.
    const injectOk = env.evalInWorker(
      'injectMkvCueInWasm({ timeSecs: 300.0, clusterOff: 5000000000, relPos: 0 })'
    )
    assert.equal(injectOk, true, `${name} injectMkvCueInWasm succeeds with BigInt clusterOff`)
    const seekRc = env.evalInWorker('callSeekClusterOff(300.5, 5000000000, 300.0, 1, 0)')
    // With no open session, pt_seek_cluster_off returns -1 so callSeekClusterOff cleanly returns false (no throw!).
    assert.equal(
      seekRc,
      false,
      `${name} callSeekClusterOff handles -1 cleanly without BigInt TypeError`
    )
  }
})

test('armAudioUnderrunGuard schedules click-free 10ms tail ducking, cancels transparently on steady chunks, and ramps back in after stalls', () => {
  const uiSrc = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
  const startIdx = uiSrc.indexOf('function ensureAudioGenGain (p) {')
  const endIdx = uiSrc.indexOf('function rotateAudioGenGain (', startIdx)
  assert.ok(
    startIdx > 0 && endIdx > startIdx,
    'found ensureAudioGenGain + armAudioUnderrunGuard in src/ui.js'
  )

  const fnSrc = uiSrc.slice(startIdx, endIdx)
  assert.match(
    fnSrc,
    /function armAudioUnderrunGuard\s*\(/,
    'src/ui.js defines armAudioUnderrunGuard'
  )
  const sandbox = {}
  vm.runInNewContext(fnSrc + '\nthis.armAudioUnderrunGuard = armAudioUnderrunGuard;', sandbox)
  const { armAudioUnderrunGuard } = sandbox

  const ops = []
  const gainParam = {
    value: 1,
    cancelScheduledValues: (t) => ops.push(['cancel', Number(t.toFixed(4))]),
    setValueAtTime: (v, t) => ops.push(['set', Number(v.toFixed(4)), Number(t.toFixed(4))]),
    linearRampToValueAtTime: (v, t) =>
      ops.push(['ramp', Number(v.toFixed(4)), Number(t.toFixed(4))])
  }
  const genGain = { gain: gainParam, connect: () => {} }
  const p = {
    audioCtx: { createGain: () => genGain },
    gainNode: {},
    audioGenGain: null,
    audioGuardStart: 0
  }

  // 1. Initial chunk ending at 1.20s schedules 10ms fade-out 1.188 -> 1.198.
  armAudioUnderrunGuard(p, 1.0, 1.2)
  assert.ok(
    Math.abs(p.audioGuardStart - 1.188) < 1e-4,
    `guardStart=1.188 (got ${p.audioGuardStart})`
  )
  assert.deepEqual(ops, [
    ['cancel', 1],
    ['set', 1, 1],
    ['set', 1, 1.188],
    ['ramp', 0.0001, 1.198]
  ])

  // 2. Contiguous chunk arrives early (1.08 < 1.188): cancels old ramp with zero gain dip, extends guard.
  ops.length = 0
  armAudioUnderrunGuard(p, 1.08, 1.3)
  assert.ok(
    Math.abs(p.audioGuardStart - 1.288) < 1e-4,
    `guardStart moved to 1.288 (got ${p.audioGuardStart})`
  )
  assert.deepEqual(ops, [
    ['cancel', 1.08],
    ['set', 1, 1.08],
    ['set', 1, 1.288],
    ['ramp', 0.0001, 1.298]
  ])

  // 3. Real stall: next chunk arrives inside duck window (1.292 >= 1.288 - 0.002) while gain is mid-fade (0.35).
  ops.length = 0
  gainParam.value = 0.35
  armAudioUnderrunGuard(p, 1.292, 1.5)
  assert.deepEqual(ops, [
    ['cancel', 1.292],
    ['set', 0.35, 1.292],
    ['ramp', 1, 1.3],
    ['set', 1, 1.488],
    ['ramp', 0.0001, 1.498]
  ])

  // 4. Verify src/ui.js wires autoStart in cmd:open and deduplicates cmd:start on manifest.
  assert.match(
    uiSrc,
    /cmd:\s*'open'[\s\S]{0,200}autoStart/,
    'openPlayer sends autoStart on cmd:open'
  )
  assert.match(
    uiSrc,
    /const autoMatched = Boolean\(\s*m\.autoStarted/,
    'manifest handler skips duplicate cmd:start when autoStarted matches'
  )
})
