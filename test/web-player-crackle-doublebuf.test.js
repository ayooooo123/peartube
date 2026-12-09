import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
const STREAM_BLOCK = 2 * 1024 * 1024

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

function extractFn(src, name) {
  const start = src.indexOf(`function ${name} (`)
  assert.ok(start >= 0, `expected function ${name} in src/ui.js`)
  const bodyStart = src.indexOf('{', start)
  let depth = 0
  for (let i = bodyStart; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`unclosed function ${name}`)
}

function makeGainTracker() {
  const ops = []
  return {
    ops,
    gain: {
      value: 1,
      cancelScheduledValues: (t) => ops.push({ op: 'cancel', t }),
      cancelAndHoldAtTime: (t) => ops.push({ op: 'hold', t }),
      setValueAtTime: (v, t) => ops.push({ op: 'set', v, t }),
      linearRampToValueAtTime: (v, t) => ops.push({ op: 'ramp', v, t })
    }
  }
}

function createWorkerEnv({ fetchImpl }) {
  const posted = []
  const selfObj = {
    location: { origin: 'http://127.0.0.1:8174' },
    postMessage: (msg) => posted.push(msg),
    onmessage: null
  }
  const ctx = vm.createContext({
    self: selfObj,
    fetch: fetchImpl,
    WebAssembly: { instantiate: async () => ({ instance: { exports: {} } }) },
    URL,
    AbortController,
    performance,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    BigInt,
    Map,
    Set,
    Promise,
    Math,
    Number,
    JSON,
    Error,
    console
  })
  vm.runInContext(WORKER_SRC, ctx)
  return { selfObj, ctx, posted, evalInWorker: (code) => vm.runInContext(code, ctx) }
}

function makeMockWasm() {
  const memory = new WebAssembly.Memory({ initial: 128 })
  const blocks = new Map()
  let heap = 65536
  const abiBytes = new TextEncoder().encode(
    JSON.stringify({ version: 1, limits: {}, step: { eof: 0, yield: 5, yieldBlock: 99 } })
  )
  const abiPtr = 4096
  new Uint8Array(memory.buffer, abiPtr, abiBytes.byteLength).set(abiBytes)
  const exp = {
    memory,
    pt_abi_json: () => 0,
    pt_json_ptr: () => abiPtr,
    pt_json_len: () => abiBytes.byteLength,
    pt_step: () => 5,
    pt_close: () => {},
    pt_alloc: (n) => {
      const p = heap
      heap += (n + 15) & ~15
      return p
    },
    pt_free: () => {},
    pt_cache_clear_all: () => blocks.clear(),
    pt_cache_reset_stream: () => {},
    pt_cache_set_stream_len: () => {},
    pt_cache_set_inflight: () => {},
    pt_cache_clear_inflight: () => {},
    pt_cache_block_state: (idx) => blocks.get(idx) || 0,
    pt_cache_append_partial: () => {},
    pt_cache_alloc_chunk: (idx, writeOff, len) => {
      const prev = (blocks.get(idx) || 0) & 0x7fffffff
      blocks.set(idx, Math.max(prev, writeOff))
      return exp.pt_alloc(len || 64)
    },
    pt_cache_commit_chunk: (idx, newValid, complete) => {
      blocks.set(idx, (newValid & 0x7fffffff) | (complete ? 0x80000000 : 0))
      return -1
    },
    pt_cache_alloc_block: (_idx, len) => exp.pt_alloc(len),
    pt_cache_commit_block: (idx, len) => {
      blocks.set(idx, (len & 0x7fffffff) | 0x80000000)
      return -1
    }
  }
  return { exp, blocks }
}

test('armAudioUnderrunGuard preserves active fade-in ramps, uses 10ms mid-duck window, and leaves steady-state nowCtx untouched', () => {
  const fnSrc = extractFn(UI_SRC, 'armAudioUnderrunGuard')
  const sandbox = { ensureAudioGenGain: (p) => p.audioGenGain, Math }
  const armAudioUnderrunGuard = vm.runInNewContext(`(${fnSrc})`, sandbox)

  // Case 1: Recovery ramp in progress when second burst chunk arrives 1 ms later.
  const g1 = makeGainTracker()
  const p1 = {
    audioGenGain: g1,
    audioGuardStart: 0.99,
    audioGuardEnd: 1.0,
    audioRecoverEnd: 0
  }
  // Chunk 1 triggers recovery ramp [1.030 -> 1.038].
  armAudioUnderrunGuard(p1, 1.01, 1.05, 1.03)
  assert.ok(
    p1.audioRecoverEnd > 1.03,
    `expected audioRecoverEnd to record active ramp end, got ${p1.audioRecoverEnd}`
  )
  g1.ops.length = 0

  // Chunk 2 arrives immediately at nowCtx=1.011 while recovery ramp ends at 1.038.
  armAudioUnderrunGuard(p1, 1.011, 1.07, 1.05)
  const snapSet = g1.ops.find((o) => o.op === 'set' && o.v === 1 && o.t < 1.035)
  assert.equal(
    snapSet,
    undefined,
    `must not snap gain to 1.0 while recovery ramp is active: ${JSON.stringify(g1.ops)}`
  )
  assert.ok(
    g1.ops.some((o) => o.op === 'set' && o.v === 1 && Math.abs(o.t - 1.058) < 1e-6),
    `expected next underrun duck to anchor at new guardStart (1.058): ${JSON.stringify(g1.ops)}`
  )

  // Case 2: Chunk arrives 8 ms before scheduled audioGuardStart (inside 10 ms mid-duck window).
  const g2 = makeGainTracker()
  const p2 = {
    audioGenGain: g2,
    audioGuardStart: 1.99,
    audioGuardEnd: 2.0,
    audioRecoverEnd: 0
  }
  armAudioUnderrunGuard(p2, 1.982, 2.08, 2.0)
  const rampToOne = g2.ops.find((o) => o.op === 'ramp' && o.v === 1)
  assert.ok(
    rampToOne,
    `expected smooth linearRampToValueAtTime(1, ...) within 10ms mid-duck window, got: ${JSON.stringify(g2.ops)}`
  )

  // Case 3: Steady-state chunk (prevStart 250 ms in the future) must NOT touch nowCtx!
  const g3 = makeGainTracker()
  const p3 = {
    audioGenGain: g3,
    audioGuardStart: 3.25,
    audioGuardEnd: 3.26,
    audioRecoverEnd: 0
  }
  armAudioUnderrunGuard(p3, 3.0, 3.36, 3.26)
  assert.equal(
    g3.ops.find((o) => o.t <= 3.005),
    undefined,
    `steady-state guard update must not touch live render quantum at nowCtx: ${JSON.stringify(g3.ops)}`
  )
  assert.ok(
    g3.ops.some((o) => o.op === 'cancel' && o.t > 3.2),
    `expected steady-state cancelScheduledValues in the future near prevStart: ${JSON.stringify(g3.ops)}`
  )
})

test('scheduleAudioChunk defers chunks while audioResuming and clones before applyEdgeFade so audioRing stays un-notched', () => {
  const fnSrc = extractFn(UI_SRC, 'scheduleAudioChunk')
  const applyFadeSrc = extractFn(UI_SRC, 'applyEdgeFade')
  const guardSrc = extractFn(UI_SRC, 'armAudioUnderrunGuard')

  const makeBuf = (channels, length, sampleRate) => {
    const ch = Array.from({ length: channels }, () => new Float32Array(length))
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (i) => ch[i]
    }
  }

  const startedNodes = []
  const gainNode = makeGainTracker()
  const audioCtx = {
    state: 'running',
    sampleRate: 48000,
    currentTime: 5.0,
    createBuffer: (c, l, r) => makeBuf(c, l, r),
    createBufferSource: () => {
      const node = {
        buffer: null,
        connect: () => {},
        start: (t) => startedNodes.push({ node, t }),
        onended: null
      }
      return node
    }
  }
  const p = {
    useMse: true,
    audioCtx,
    gainNode,
    audioGenGain: gainNode,
    paused: false,
    rebuffering: false,
    audioResuming: true,
    pendingAudio: [],
    audioRing: [],
    audioNodes: [],
    lastAudioPts: 0,
    consumedAudioSec: 0,
    nextAudioFrame: Math.round(5.006 * 48000),
    nextAudioCtxTime: 5.006,
    hasPlayedAudioOnce: true,
    audioStarted: true,
    audioDuckedAt: 0,
    audioDuckStart: 0,
    audioRecoverEnd: 0,
    audioResampler: {}
  }

  const sandbox = {
    p,
    player: p,
    navigator: {},
    performance,
    Float32Array,
    Math,
    trySwitchAudioContext: () => false,
    classifyAudioContextForChunk: () => 'schedule',
    hideAudioUnlockPrompt: () => {},
    showAudioUnlockPrompt: () => {},
    recycleAudioBuf: () => {},
    currentMediaTime: () => 5.0,
    ensureAudioGenGain: () => gainNode,
    createDecodedAudioBuffer: (_ctx, f32, samples, rate) => {
      const ab = makeBuf(2, samples, rate)
      for (let i = 0; i < samples; i++) {
        ab.getChannelData(0)[i] = f32[i * 2]
        ab.getChannelData(1)[i] = f32[i * 2 + 1]
      }
      return ab
    }
  }
  vm.runInNewContext(`${applyFadeSrc}\n${guardSrc}\nthis.scheduleAudioChunk = ${fnSrc}`, sandbox)

  const samples = 480
  const makeMsg = (pts) => {
    const f = new Float32Array(samples * 2)
    f.fill(0.5)
    return { pts, samples, rate: 48000, buf: f.buffer }
  }

  // 1. While audioResuming is true, chunk must be queued into p.pendingAudio, not scheduled or dropped.
  sandbox.scheduleAudioChunk(makeMsg(5.0))
  assert.equal(
    p.pendingAudio.length,
    1,
    'expected chunk deferred to p.pendingAudio while audioResuming'
  )
  assert.equal(startedNodes.length, 0, 'must not schedule BufferSource while audioResuming')
  assert.equal(p.consumedAudioSec, 0, 'must not drop deferred chunk')

  // 2. Resume completes; next chunk triggers micro-gap (nextAudioCtxTime=5.006 < nowCtx+0.012).
  p.audioResuming = false
  const chunk = p.pendingAudio.shift()
  sandbox.scheduleAudioChunk(chunk)
  assert.equal(startedNodes.length, 1, 'expected scheduled BufferSource after resume')
  const playedBuf = startedNodes[0].node.buffer
  assert.equal(
    playedBuf.getChannelData(0)[0],
    0,
    'expected micro-gap played buffer to be cosine faded in from 0'
  )
  assert.equal(p.audioRing.length, 1, 'expected audioRing entry recorded')
  assert.equal(
    p.audioRing[0].buf.getChannelData(0)[0],
    0.5,
    'expected audioRing buffer to remain un-notched (cloned before applyEdgeFade)'
  )
})

test('finalizeMsePrimeIfReady gates heavy-stream cold open with smooth runway and never collapses to 0.04s', () => {
  const fnSrc = extractFn(UI_SRC, 'finalizeMsePrimeIfReady')
  let nowMs = 1000
  let primeCalls = 0
  const video = { currentTime: 0, readyState: 3 }
  const p = {
    useMse: true,
    mseReady: false,
    mseReadyAt: 0,
    mseStartAt: 0, // Cold open!
    mseSeekAppended: true,
    msePaintedSeek: false,
    msePaintedAt: 0,
    msePrimeWaitTimer: 0,
    lastMseTime: 0,
    lastHardSync: 0,
    duration: 10140,
    eof: false,
    workerPrefetch: true,
    entry: { size: 102_000_000_000 }, // 102 GB 4K remux
    manifest: { duration: 10140, rules: { minMsePrimeLeadSec: 0.04 } },
    mseQueue: [],
    ms: { readyState: 'open' },
    sb: {
      updating: false,
      buffered: {
        length: 1,
        start: () => 0,
        end: () => 0.25
      }
    }
  }
  const sandbox = {
    p,
    player: p,
    video,
    Math,
    performance: { now: () => nowMs },
    setTimeout: () => 42,
    clearTimeout: () => {},
    tryPrime: () => {
      primeCalls++
    }
  }
  vm.runInNewContext(`this.finalizeMsePrimeIfReady = ${fnSrc}`, sandbox)

  // At 0.25 s buffered on cold open of 102 GB 4K stream: paint frame, do NOT prime yet.
  sandbox.finalizeMsePrimeIfReady()
  assert.equal(p.msePaintedSeek, true, 'expected immediate first-frame paint on Seg 0')
  assert.equal(p.mseReady, false, 'must not prime heavy 4K cold open at 0.25s video runway')
  assert.equal(primeCalls, 0)

  // Even after 1900 ms wait with only 0.25 s buffered, runway floor stays >= 0.60 s (never collapses to 0.04 s).
  nowMs = 2900
  sandbox.finalizeMsePrimeIfReady()
  assert.equal(p.mseReady, false, 'must not collapse heavy 4K runway to 0.04s after wait cap')

  // Once 0.65 s is buffered after wait cap, priming succeeds.
  p.sb.buffered.end = () => 0.65
  sandbox.finalizeMsePrimeIfReady()
  assert.equal(p.mseReady, true, 'expected prime once fallback 0.60s runway is reached')
  assert.equal(primeCalls, 1)
})

test('tryPrime sets primingAudioFlush while video.play() is pending so incoming chunks do not splice ahead of pendingAudio', async () => {
  const fnSrc = extractFn(UI_SRC, 'tryPrime')
  let resolvePlay
  const scheduled = []
  const video = {
    currentTime: 0,
    readyState: 3,
    play: () =>
      new Promise((r) => {
        resolvePlay = r
      })
  }
  const p = {
    primed: false,
    primedAt: 0,
    primingAudioFlush: false,
    useMse: true,
    mseReady: true,
    mseReadyAt: 100,
    mseDecodeReadyTimer: 0,
    videoStream: 0,
    audioStream: 1,
    paused: false,
    rebuffering: false,
    eof: false,
    duration: 3600,
    entry: { size: 500_000_000 },
    manifest: { duration: 3600, rules: { minAudioPrimeSec: 0.01 } },
    pendingAudio: [{ pts: 0.0, samples: 4800, rate: 48000 }],
    swFrames: []
  }
  const sandbox = {
    p,
    player: p,
    video,
    Math,
    performance: { now: () => 200 },
    setTimeout,
    clearTimeout,
    hideStatus: () => {},
    syncWorkerClock: () => {},
    currentMediaTime: () => 0,
    updatePlayBtn: () => {},
    pendingAudioSec: () => p.pendingAudio.reduce((s, m) => s + m.samples / m.rate, 0),
    scheduleAudioChunk: (m) => scheduled.push(m.pts)
  }
  vm.runInNewContext(`this.tryPrime = ${fnSrc}`, sandbox)

  sandbox.tryPrime()
  assert.equal(p.primed, true)
  assert.equal(
    p.primingAudioFlush,
    true,
    'expected primingAudioFlush true while video.play() promise is pending'
  )
  assert.equal(scheduled.length, 0, 'must wait for video.play() before flushing pendingAudio')

  // Simulate another chunk arriving while video.play() is still resolving.
  p.pendingAudio.push({ pts: 0.1, samples: 4800, rate: 48000 })
  resolvePlay()
  await tick(10)

  assert.equal(p.primingAudioFlush, false, 'expected primingAudioFlush cleared after flush')
  assert.deepEqual(scheduled, [0.0, 0.1], 'expected chunks flushed in strict PTS order')
})

test('pumpParallelAheadBlocks pipelines anchor+2 into freed sockets as individual stripes of anchor+1 finish', async () => {
  const totalLen = 64 * STREAM_BLOCK
  const wasmMock = makeMockWasm()
  const stripeResolvers = []
  const rangesRequested = []

  const mockFetch = async (_url, init = {}) => {
    const range = init.headers?.Range || ''
    rangesRequested.push(range)
    const m = /bytes=(\d+)-(\d+)/.exec(range)
    const start = Number(m[1])
    const end = Number(m[2])
    const len = end - start + 1
    let release
    const gate = new Promise((r) => {
      release = r
    })
    stripeResolvers.push({ range, start, end, release })
    await gate
    return {
      ok: true,
      status: 206,
      headers: { get: () => `bytes ${start}-${end}/${totalLen}` },
      arrayBuffer: async () => new Uint8Array(len).buffer
    }
  }

  const env = createWorkerEnv({ fetchImpl: mockFetch })
  env.ctx.__w = wasmMock.exp
  wasmMock.blocks.set(11, STREAM_BLOCK | 0x80000000)
  vm.runInContext(
    `activateWasm(__w); closed = false; configured = true; playerPrimed = false; streamingMode = true; activeSeq = 1; streamUrl = '/v1/blob?pipeline=1'; streamLen = ${totalLen}; prefetchAnchorBlock = 11;`,
    env.ctx
  )

  try {
    // Block 11 is already present; launch lookahead from anchor=11.
    env.evalInWorker('pumpParallelAheadBlocks(11)')
    await tick(20)

    // Block 12 should launch 4 striped fetches (4 x 512 KiB).
    const blk12Start = 12 * STREAM_BLOCK
    const blk12Stripes = stripeResolvers.filter(
      (s) => s.start >= blk12Start && s.start < blk12Start + STREAM_BLOCK
    )
    assert.equal(
      blk12Stripes.length,
      4,
      `expected 4 stripes for unprimed block 12, got ${blk12Stripes.length}`
    )

    // Complete ONLY stripe 0 of block 12 (3 stripes still in-flight!).
    blk12Stripes[0].release()
    await tick(30)

    // Because 1 socket freed up, block 13 MUST start immediately without waiting for all 4 stripes of block 12.
    const blk13Start = 13 * STREAM_BLOCK
    const blk13Req = rangesRequested.find((r) => r.startsWith(`bytes=${blk13Start}-`))
    assert.ok(
      blk13Req,
      `expected block 13 to pipeline into freed socket as soon as 1 stripe of block 12 finishes; requested: ${JSON.stringify(rangesRequested)}`
    )
  } finally {
    for (const s of stripeResolvers) s.release()
    env.selfObj.onmessage({ data: { cmd: 'close' } })
    await tick(20)
  }
})
