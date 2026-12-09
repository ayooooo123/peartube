import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const LITE_WASM = readFileSync(new URL('../web/assets/peartube_web_lite.wasm', import.meta.url))
const FULL_WASM = readFileSync(new URL('../web/assets/peartube_web.wasm', import.meta.url))
const STREAM_BLOCK = 2 * 1024 * 1024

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

function createWorkerEnv(fetchImpl) {
  const posted = []
  const selfObj = {
    location: { origin: 'http://127.0.0.1:8174' },
    postMessage: (msg) => posted.push(msg),
    addEventListener: () => {},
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

test('PGS bitmap cues pre-decode via createImageBitmap, draw with drawImage, clear only dirty rect, and hide canvas between cues', () => {
  assert.match(
    UI_SRC,
    /createImageBitmap\(new ImageData\(new Uint8ClampedArray\(m\.buf\),\s*m\.w,\s*m\.h\)\)/,
    'subBitmap handler pre-decodes RGBA cues off the render tick via createImageBitmap'
  )
  assert.match(
    UI_SRC,
    /if \(activeBmp\.bitmap\)\s*\{\s*subCtx\.drawImage\(activeBmp\.bitmap,\s*activeBmp\.x,\s*activeBmp\.y\)/,
    'tick() composites GPU-backed ImageBitmap via drawImage instead of full-frame putImageData'
  )
  assert.match(
    UI_SRC,
    /subCtx\.clearRect\(p\.lastSubRect\.x,\s*p\.lastSubRect\.y,\s*p\.lastSubRect\.w,\s*p\.lastSubRect\.h\)/,
    'tick() clears only the previous dirty subtitle bounding box'
  )
  assert.match(
    UI_SRC,
    /subCanvas\.style\.visibility = 'hidden'/,
    'tick() hides #pSubCanvas between cues so CoreAnimation promotes 4K HDR10 video to zero-copy overlay'
  )
})

test('both compiled WASM tiers export pt_set_audio_mse and MSE FLAC audio ABI step codes', async () => {
  for (const [label, bytes] of [
    ['lite', LITE_WASM],
    ['full', FULL_WASM]
  ]) {
    const { instance } = await WebAssembly.instantiate(bytes, {
      env: {
        host_read_at: () => 0,
        host_stream_len: () => 0n
      }
    })
    const exp = instance.exports
    assert.equal(typeof exp.pt_set_audio_mse, 'function', `${label} WASM exports pt_set_audio_mse`)
    exp.pt_abi_json()
    const ptr = exp.pt_json_ptr() >>> 0
    const len = exp.pt_json_len() >>> 0
    const abi = JSON.parse(new TextDecoder().decode(new Uint8Array(exp.memory.buffer, ptr, len)))
    assert.equal(abi.step.mseAudioInit, 11, `${label} ABI exposes mseAudioInit=11`)
    assert.equal(abi.step.mseAudioSegment, 12, `${label} ABI exposes mseAudioSegment=12`)
  }
})

test('native MSE FLAC audio mode bypasses split-clock enforceMseAvSync and aligns dual SourceBuffer start', () => {
  const syncSrc = extractFn(UI_SRC, 'enforceMseAvSync')
  const video = {
    currentTime: 100.0,
    playbackRate: 1,
    readyState: 3,
    paused: false,
    seeking: false,
    play: () => Promise.resolve()
  }
  const p = {
    useMse: true,
    useMseAudio: true,
    primed: true,
    primedAt: 0,
    paused: false,
    rebuffering: false,
    eof: false,
    audioStream: 1,
    audioStarted: true,
    audioCtx: { state: 'running' },
    lastHardSync: 0,
    lastAudioResyncWall: 0
  }
  const syncSandbox = {
    p,
    video,
    document: { hidden: false, hasFocus: () => true },
    effectiveHidden: () => false,
    currentMediaTime: () => 101.2,
    mseActiveRange: () => ({ b0: 95, bEnd: 115 }),
    enterRebuffer: () => {
      throw new Error('must not rebuffer on split-clock drift in native MSE audio mode')
    },
    resyncAudioToVideo: () => false,
    performance: { now: () => 5000 },
    Math,
    Number
  }
  vm.runInNewContext(`this.enforceMseAvSync = ${syncSrc}`, syncSandbox)
  syncSandbox.enforceMseAvSync()
  assert.equal(
    video.currentTime,
    100.0,
    'native MSE audio mode must never hard-sync video.currentTime'
  )
  assert.equal(video.playbackRate, 1, 'native MSE audio mode must preserve 1.000x cadence')

  // Verify dual SourceBuffer alignment and continuous bitrate-vs-throughput start gate.
  const primeSrc = extractFn(UI_SRC, 'finalizeMsePrimeIfReady')
  let primedCount = 0
  const v2 = { currentTime: 0, readyState: 3 }
  const p2 = {
    useMse: true,
    useMseAudio: true,
    audioStream: 1,
    mseReady: false,
    mseReadyAt: 0,
    mseStartAt: 10.0,
    mseSeekAppended: true,
    mseAudioSeekAppended: true,
    msePaintedSeek: false,
    msePaintedAt: 0,
    msePrimeWaitTimer: 0,
    lastMseTime: 0,
    lastHardSync: 0,
    duration: 3600,
    eof: false,
    entry: { size: 4_500_000_000 }, // 1.25 MB/s (10 Mbps)
    measuredNetBps: 15_000_000, // 15 MB/s LAN (pressure = 0.083 <= 0.20 -> instant start)
    measuredSrttMs: 25,
    manifest: { duration: 3600, rules: { minMsePrimeLeadSec: 0.04 } },
    mseQueue: [],
    mseAudioQueue: [],
    ms: { readyState: 'open' },
    sb: { updating: false, buffered: { length: 1, start: () => 10.0, end: () => 10.2 } },
    audioSb: { updating: false, buffered: { length: 1, start: () => 10.04, end: () => 10.25 } }
  }
  const primeSandbox = {
    p: p2,
    player: p2,
    video: v2,
    Math,
    performance: { now: () => 1000 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    tryPrime: () => {
      primedCount++
    }
  }
  vm.runInNewContext(`this.finalizeMsePrimeIfReady = ${primeSrc}`, primeSandbox)
  primeSandbox.finalizeMsePrimeIfReady()
  assert.equal(
    v2.currentTime,
    10.04,
    'aligns currentTime to playable intersection of video and audio SourceBuffers'
  )
  assert.equal(
    p2.mseReady,
    true,
    'starts immediately when measured throughput is >=5x media bitrate'
  )
  assert.equal(primedCount, 1)
})

test('RFC-6298 netEst adapts timeouts to measured RTT, sizes prewarm from bitrate, and never permanently abandons active blocks', async () => {
  let attempts = 0
  const env = createWorkerEnv(async () => {
    attempts++
    if (attempts <= 14) throw new Error('simulated transient LAN/HDD drop')
    return {
      ok: true,
      status: 206,
      arrayBuffer: async () => new Uint8Array(STREAM_BLOCK).buffer
    }
  })

  // 1. RFC-6298 RTT estimation widens timeout automatically for high-RTT links and consecutive retries.
  assert.equal(
    env.evalInWorker('typeof netEst === "object" && netEst !== null'),
    true,
    'worker defines RFC-6298 netEst adaptive transport estimator'
  )
  const lowRto = env.evalInWorker(
    'netEst.reset(); netEst.recordTtfb(30); netEst.recordTtfb(35); netEst.stallTimeoutMs(0, true)'
  )
  const highRto = env.evalInWorker(
    'netEst.reset(); netEst.recordTtfb(1200); netEst.recordTtfb(1800); netEst.stallTimeoutMs(0, true)'
  )
  const retryRto = env.evalInWorker('netEst.stallTimeoutMs(3, true)')
  assert.ok(highRto > lowRto, `high-RTT RTO (${highRto} ms) must exceed low-RTT RTO (${lowRto} ms)`)
  assert.ok(
    retryRto > highRto,
    `retry RTO (${retryRto} ms) must widen above attempt-0 RTO (${highRto} ms)`
  )

  // 2. Bitrate-driven prewarm sizing handles short high-bitrate 4K clips (<10 GB) cleanly.
  const short4kBlocks = env.evalInWorker(
    'streamLen = 1_500_000_000; mediaDurationSec = 180; netEst.prewarmBlocks()'
  )
  const lowBitrateBlocks = env.evalInWorker(
    'streamLen = 1_500_000_000; mediaDurationSec = 7200; netEst.prewarmBlocks()'
  )
  assert.equal(
    short4kBlocks,
    3,
    'short 1.5 GB 4K clip (8.3 MB/s) gets 3-block prewarm from bitrate, not file size'
  )
  assert.equal(lowBitrateBlocks, 2, '2-hour 1.5 GB stream (0.2 MB/s) uses 2-block prewarm')

  // 3. Unbounded active-block recovery: even after 14 consecutive errors (> old 12 cap), block recovers once link returns.
  const blocks = new Map()
  env.ctx.__w = {
    memory: new WebAssembly.Memory({ initial: 128 }),
    pt_step: () => 9,
    pt_alloc: () => 4096,
    pt_free: () => {},
    pt_cache_block_state: (idx) => blocks.get(idx) || 0,
    pt_cache_alloc_block: () => 4096,
    pt_cache_commit_block: (idx, len) => {
      blocks.set(idx, (len & 0x7fffffff) | 0x80000000)
      return -1
    },
    pt_cache_set_inflight: () => {}
  }
  env.evalInWorker(`
    wasm = __w;
    ABI = { step: { eof: 0, yield: 9, yieldBlock: 10 } };
    closed = false;
    eof = false;
    configured = true;
    streamingMode = true;
    activeSeq = 1;
    streamUrl = '/v1/blob?resilient=1';
    streamLen = ${8 * STREAM_BLOCK};
    prefetchAnchorBlock = 2;
    netEst.retryDelayMs = () => 1;
    startWorkerBlockFetch(2, true);
  `)
  const deadline = Date.now() + 2000
  while (!blocks.has(2) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(
    attempts >= 15,
    true,
    `expected >12 consecutive retries without permanent abandonment, got ${attempts}`
  )
  assert.equal(
    (blocks.get(2) & 0x80000000) !== 0,
    true,
    'active block 2 recovered after 14 consecutive failures'
  )
  env.evalInWorker('closed = true')
})
