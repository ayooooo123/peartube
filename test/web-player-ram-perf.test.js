import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const STREAM_BLOCK = 2 * 1024 * 1024

function extractFn(src, name) {
  const start = src.indexOf(`function ${name} (`)
  assert.ok(start >= 0, `expected function ${name} to be defined`)
  const paramsClose = src.indexOf(')', start)
  assert.ok(paramsClose > start, `expected parameter list for ${name}`)
  const braceStart = src.indexOf('{', paramsClose)
  assert.ok(braceStart > paramsClose, `expected opening brace for ${name}`)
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
  assert.fail(`unterminated function ${name}`)
}

function createWorkerSandbox({
  fetchImpl,
  extraGlobals = {},
  perfNow = () => performance.now()
} = {}) {
  const posted = []
  const selfObj = {
    performance: { timeOrigin: 0, now: perfNow },
    postMessage: (msg, transfer) => {
      posted.push({ msg, transfer: transfer || [] })
    },
    onmessage: null
  }
  const ctx = vm.createContext({
    self: selfObj,
    performance: selfObj.performance,
    TextDecoder,
    TextEncoder,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Uint8Array,
    Uint8ClampedArray,
    Uint32Array,
    Int32Array,
    Float64Array,
    ArrayBuffer,
    BigInt,
    Map,
    Set,
    Promise,
    Math,
    Number,
    JSON,
    Error,
    fetch: fetchImpl || (async () => ({ ok: false, status: 404 })),
    WebAssembly,
    XMLHttpRequest: function MockXhr() {
      this.open = () => {}
      this.setRequestHeader = () => {}
      this.send = () => {
        this.status = 404
        this.response = new ArrayBuffer(0)
      }
    },
    ...extraGlobals
  })
  vm.runInContext(WORKER_SRC, ctx)
  return {
    selfObj,
    ctx,
    posted,
    evalInWorker: (code) => vm.runInContext(code, ctx)
  }
}

function makeMockWasm({ tier = 'lite', maxCacheBlocks = 24, memBytes = 16 * 1024 * 1024 } = {}) {
  const mem = new WebAssembly.Memory({ initial: Math.ceil(memBytes / 65536) })
  let jsonBytes = new Uint8Array(0)
  let nextAlloc = 4096
  const blocks = new Map()
  const writeJson = (obj) => {
    jsonBytes = new TextEncoder().encode(JSON.stringify(obj))
    new Uint8Array(mem.buffer, 512, jsonBytes.length).set(jsonBytes)
  }
  const mediaBpsCalls = []
  const exp = {
    memory: mem,
    mediaBpsCalls,
    pt_abi_json: () => {
      writeJson({
        tier,
        step: {
          eof: 0,
          mseInit: 1,
          mseSegment: 2,
          videoPacket: 3,
          videoRgba: 4,
          videoYuv420: 5,
          audioPlanarF32: 6,
          subText: 7,
          subBitmap: 8,
          yield: 9,
          yieldBlock: 10,
          mseAudioInit: 11,
          mseAudioSegment: 12,
          needsFull: -2
        },
        mode: { software: 0, webcodecs: 1, mse: 2 },
        limits: { maxCacheBlocks, prefetchInFlight: 6 }
      })
      return 0
    },
    pt_json_ptr: () => 512,
    pt_json_len: () => jsonBytes.length,
    pt_alloc: (len) => {
      const p = nextAlloc
      nextAlloc += (len + 15) & ~15
      if (nextAlloc >= mem.buffer.byteLength - 4096) nextAlloc = 4096
      return p
    },
    pt_free: () => {},
    pt_open: () => {
      writeJson({
        container: 'mkv',
        duration: 7200,
        mseType: 'video/mp4; codecs="avc1.640028"',
        defaultVideo: 0,
        defaultAudio: 1,
        tracks: [
          { stream: 0, kind: 'video', codec: 'h264' },
          { stream: 1, kind: 'audio', codec: 'aac' }
        ]
      })
      return 0
    },
    pt_close: () => {},
    pt_configure: () => 0,
    pt_set_audio_mse: () => {},
    pt_set_clock: () => {},
    pt_set_hidden: () => {},
    pt_set_sub_stream: () => 0,
    pt_step: () => 0,
    pt_out_pts: () => 0,
    pt_out_dur: () => -1,
    pt_out_w: () => 1000,
    pt_out_h: () => 0,
    pt_out_x: () => 0,
    pt_ctrl_media_time: () => 10,
    pt_ctrl_apply_clock: () => {},
    pt_ctrl_buffered_ahead: () => 1,
    pt_ctrl_mse_tick: () => 1,
    pt_ctrl_set_media_bps: (bps) => {
      mediaBpsCalls.push(bps)
    },
    pt_cache_clear_all: () => blocks.clear(),
    pt_cache_reset_stream: () => {},
    pt_cache_set_stream_len: () => {},
    pt_cache_set_inflight: () => {},
    pt_cache_clear_inflight: () => {},
    pt_cache_block_state: (idx) => blocks.get(idx) || 0,
    pt_cache_last_posted_block: () => 0,
    pt_cache_alloc_block: (idx, len) => exp.pt_alloc(len),
    pt_cache_commit_block: (idx, len) => {
      blocks.set(idx, (len & 0x7fffffff) | 0x80000000)
      return idx > 2 ? idx - 2 : -1
    },
    pt_cache_alloc_chunk: (idx, _off, len) => exp.pt_alloc(len),
    pt_cache_commit_chunk: (idx, validLen, complete) => {
      blocks.set(idx, (validLen & 0x7fffffff) | (complete ? 0x80000000 : 0))
      return -1
    },
    pt_cache_put_head: () => {},
    pt_cache_put_tail: () => {},
    pt_cache_append_partial: () => {},
    pt_cache_set_partial: () => {},
    pt_cache_set_prewarm: () => {},
    pt_cache_clear_prewarm: () => {},
    pt_cache_promote_prewarm: () => 1,
    pt_cache_prewarm_end: () => 0n
  }
  return exp
}

test('PGS background-tab pruning closes expired bitmaps, caps MAX_SUB_CUES, skips hidden createImageBitmap, and resets canvas on subtitle toggle', () => {
  const closeCueSrc = extractFn(UI_SRC, 'closeSubCue')
  const pruneSrc = extractFn(UI_SRC, 'pruneExpiredSubCues')
  const ctx = vm.createContext({ Number })
  vm.runInContext(`const MAX_SUB_CUES = 16; ${closeCueSrc}; ${pruneSrc}`, ctx)

  const closedIds = []
  const mkCue = (id, start, end) => ({
    kind: 'bitmap',
    start,
    end,
    closed: false,
    buf: new ArrayBuffer(16),
    bitmap: {
      close: () => closedIds.push(id)
    }
  })

  const p = {
    subCues: [mkCue('old1', 1, 5), mkCue('old2', 6, 7.5), mkCue('live1', 10, 14)]
  }
  ctx.pruneExpiredSubCues(p, 10)
  assert.deepEqual(closedIds, ['old1', 'old2'], 'expired cues have bitmap.close() invoked')
  assert.equal(p.subCues.length, 1, 'only unexpired cue remains')

  // Overflow beyond MAX_SUB_CUES (16) evicts oldest bitmaps with .close()
  closedIds.length = 0
  p.subCues = []
  for (let i = 0; i < 24; i++) {
    p.subCues.push(mkCue(`c${i}`, 20 + i, 30 + i))
  }
  ctx.pruneExpiredSubCues(p, 20)
  assert.equal(p.subCues.length, 16, 'subCues hard-capped at MAX_SUB_CUES = 16')
  assert.equal(closedIds.length, 8, '8 oldest excess bitmaps closed on cap enforcement')

  // Verify creditTimer (250 ms) and subBitmap handler both call pruneExpiredSubCues and skip hidden bitmaps
  assert.match(
    UI_SRC,
    /p\.creditTimer = setInterval\(\(\) => \{[\s\S]*?pruneExpiredSubCues\(p,\s*now\)/,
    'creditTimer prunes expired PGS bitmaps even when rAF pauses in hidden/occluded tabs'
  )
  assert.match(
    UI_SRC,
    /m\.type === 'subBitmap'[\s\S]*?pruneExpiredSubCues\(p,\s*now\)[\s\S]*?effectiveHidden\(\)/,
    'subBitmap handler prunes cues and drops incoming bitmaps when tab is hidden'
  )
  assert.match(
    UI_SRC,
    /\$\('pSubSel'\)\.onchange = \(\) => \{[\s\S]*?sc\.width = 0[\s\S]*?sc\.height = 0/,
    'pSubSel.onchange resets #pSubCanvas dimensions to release backing store'
  )
})

test('player-worker normalizes HDR PGS RGBA and transfers ImageBitmap off main thread when supported, with clean fallback', async () => {
  let bitmapCalls = 0
  const createdBmps = []
  class FakeImageData {
    constructor(data, w, h) {
      this.data = data
      this.width = w
      this.height = h
    }
  }
  const env = createWorkerSandbox({
    extraGlobals: {
      ImageData: FakeImageData,
      createImageBitmap: async (imgData) => {
        bitmapCalls++
        const bmp = { width: imgData.width, height: imgData.height, data: imgData.data, close() {} }
        createdBmps.push(bmp)
        return bmp
      }
    }
  })
  assert.equal(
    env.evalInWorker('typeof emitSubBitmap'),
    'function',
    'player-worker defines emitSubBitmap for worker-side PGS offload'
  )
  env.evalInWorker('closed = false; activeSeq = 1;')

  // 64 pixels: 40 dimmed HDR white (RGB 168, A 255) + 24 black outline (RGB 0, A 255)
  const raw = new Uint8Array(64 * 4)
  for (let i = 0; i < 40; i++) {
    raw[i * 4] = 168
    raw[i * 4 + 1] = 168
    raw[i * 4 + 2] = 168
    raw[i * 4 + 3] = 255
  }
  for (let i = 40; i < 64; i++) raw[i * 4 + 3] = 255

  env.ctx.__rawBuf = raw.buffer
  env.evalInWorker('emitSubBitmap(1, 10, 12.5, 100, 200, 8, 8, 1920, 1080, __rawBuf)')
  await new Promise((r) => setTimeout(r, 15))

  assert.equal(bitmapCalls, 1, 'Worker invoked createImageBitmap off the main thread')
  assert.equal(env.posted.length, 1, 'posted subBitmap message')
  assert.equal(env.posted[0].msg.type, 'subBitmap')
  assert.equal(env.posted[0].msg.bitmap, createdBmps[0], 'transferred ImageBitmap to main thread')
  assert.equal(env.posted[0].transfer[0], createdBmps[0], 'ImageBitmap included in transfer list')
  assert.ok(
    createdBmps[0].data[0] >= 245,
    `Worker normalized dimmed HDR white to ~248 (got ${createdBmps[0].data[0]})`
  )
  assert.equal(createdBmps[0].data[40 * 4], 0, 'Worker preserved black outline at 0')

  // Fallback without createImageBitmap transfers raw ArrayBuffer synchronously
  const fallbackEnv = createWorkerSandbox()
  fallbackEnv.evalInWorker('closed = false; activeSeq = 1;')
  const fbBuf = new Uint8Array(16).buffer
  fallbackEnv.ctx.__fbBuf = fbBuf
  fallbackEnv.evalInWorker('emitSubBitmap(1, 1, 2, 0, 0, 2, 2, 1920, 1080, __fbBuf)')
  assert.equal(fallbackEnv.posted.length, 1, 'fallback emits synchronously')
  assert.equal(fallbackEnv.posted[0].msg.buf, fbBuf, 'fallback transfers raw ArrayBuffer')
})

test('updateBadge skips getYuvGl in MSE/WebCodecs modes and closePlayer releases GL textures, handlers, and pre-opened MediaSource', () => {
  const badgeSrc = extractFn(UI_SRC, 'updateBadge')
  let glInits = 0
  const badgeEl = { textContent: '' }
  const runBadge = (useMse, usingWebCodecs) => {
    glInits = 0
    const p = {
      manifest: {
        container: 'mkv',
        tracks: [
          { stream: 0, codec: 'hevc' },
          { stream: 1, codec: 'flac' }
        ]
      },
      videoStream: 0,
      audioStream: 1,
      useMse,
      usingWebCodecs
    }
    const sandbox = {
      p,
      getYuvGl: () => {
        glInits++
        return true
      },
      $: () => badgeEl
    }
    vm.runInNewContext(`(${badgeSrc})()`, sandbox)
    return { glInits, text: badgeEl.textContent }
  }

  const mseRes = runBadge(true, false)
  assert.equal(mseRes.glInits, 0, 'MSE mode must NEVER initialize WebGL2 context via getYuvGl()')
  assert.match(mseRes.text, /\(MSE\+WASM\)/)

  const wcRes = runBadge(false, true)
  assert.equal(
    wcRes.glInits,
    0,
    'WebCodecs mode must NEVER initialize WebGL2 context via getYuvGl()'
  )
  assert.match(wcRes.text, /\(WebCodecs\+WASM\)/)

  const swRes = runBadge(false, false)
  assert.equal(swRes.glInits, 1, 'SW fallback initializes WebGL2 context when needed')
  assert.match(swRes.text, /\(WASM\+GPU\)/)

  // Verify closePlayer cleans video handlers, MediaSource/SourceBuffer refs, GL textures, and bloated worker timer
  const closeSrc = extractFn(UI_SRC, 'closePlayer')
  assert.match(closeSrc, /v\.onloadeddata = null/, 'closePlayer nulls video.onloadeddata')
  assert.match(closeSrc, /v\.oncanplay = null/, 'closePlayer nulls video.oncanplay')
  assert.match(closeSrc, /v\.onseeked = null/, 'closePlayer nulls video.onseeked')
  assert.match(closeSrc, /v\.onerror = null/, 'closePlayer nulls video.onerror')
  assert.match(closeSrc, /p\.sb = null/, 'closePlayer nulls p.sb')
  assert.match(closeSrc, /p\.ms = null/, 'closePlayer nulls p.ms')
  assert.match(closeSrc, /p\.msUrl = ''/, 'closePlayer clears p.msUrl')
  assert.match(
    closeSrc,
    /gl\.texImage2D\(gl\.TEXTURE_2D,\s*0,\s*texInternalFmt,\s*1,\s*1/,
    'closePlayer shrinks yuvGl textures to 1x1 to release 4K VRAM'
  )
  assert.match(
    closeSrc,
    /WORKER_BLOAT_BYTES \? 3000 : 15000/,
    'closePlayer uses 3s cooldown when worker WASM memory exceeded 96 MiB'
  )

  const prewarmSrc = extractFn(UI_SRC, 'prewarmEntry')
  assert.match(
    prewarmSrc,
    /lastWorkerWasmBytes > WORKER_BLOAT_BYTES[\s\S]*?sharedWorker\.terminate\(\)/,
    'prewarmEntry terminates bloated >96 MiB idle worker instead of pinning it'
  )
  assert.match(
    UI_SRC,
    /if \(p\.useMse\) \{\s*setupMse\(p\.startAt\)\s*\} else \{[\s\S]*?URL\.revokeObjectURL\(p\.msUrl\)[\s\S]*?p\.ms = null/,
    'manifest handler detaches and revokes pre-opened MediaSource when not using MSE'
  )
})

test('audioSb evicts continuously + clears stale range on QuotaExceeded, video never drops segments, and MSE batches contiguous appends', () => {
  const batchSrc = extractFn(UI_SRC, 'takeMseBatch')
  const evictAudioSrc = extractFn(UI_SRC, 'evictMseAudioRange')
  const drainVideoSrc = extractFn(UI_SRC, 'drainMseQueue')
  const drainAudioSrc = extractFn(UI_SRC, 'drainMseAudioQueue')

  const makeRanges = (arr) => ({
    length: arr.length,
    start: (i) => arr[i][0],
    end: (i) => arr[i][1]
  })

  // 1. Video MSE batching concatenates consecutive same-seq contiguous segments into one appendBuffer()
  const vAppends = []
  const vRemoves = []
  const clockPosts = []
  let throwVideoQuota = false
  const p = {
    seq: 1,
    primed: true,
    paused: false,
    mseStartAt: 0,
    pendingClearAll: false,
    pendingAudioClearAll: false,
    pendingEvictTo: 0,
    mseQuotaBackpressure: false,
    staleMseRange: null,
    staleMseAudioRange: null,
    mseQueue: [],
    mseAudioQueue: [],
    ms: { readyState: 'open' },
    sb: {
      updating: false,
      buffered: makeRanges([[0, 20]]),
      appendBuffer: (buf) => {
        if (throwVideoQuota) {
          const e = new Error('quota')
          e.name = 'QuotaExceededError'
          throw e
        }
        vAppends.push(buf.byteLength)
      },
      remove: (s, e) => vRemoves.push([s, e])
    },
    audioSb: {
      updating: false,
      buffered: makeRanges([[0, 22]]),
      appendBuffer: () => {},
      remove: () => {}
    }
  }

  let curTime = 20
  const sandbox = vm.createContext({
    p,
    player: p,
    video: { muted: false },
    Uint8Array,
    Number,
    Math,
    setTimeout: () => 0,
    currentMediaTime: () => curTime,
    applyMseEvict: () => false,
    clearStaleMseRangeIfSafe: () => false,
    safeMseEvictCut: () => 0,
    queuedAudioAheadSec: () => 2,
    syncWorkerClock: (_t, _pl, extra) => clockPosts.push(extra),
    fallbackSw: () => {
      throw new Error('should not fallback when primed')
    },
    ensureFallbackAudio: () => {},
    seekTo: () => {}
  })
  vm.runInContext(`${batchSrc}; ${evictAudioSrc}; ${drainVideoSrc}; ${drainAudioSrc}`, sandbox)

  p.mseQueue.push(
    { type: 'mseSeg', seq: 1, start: 10.0, end: 11.0, buf: new Uint8Array(100).buffer },
    { type: 'mseSeg', seq: 1, start: 11.0, end: 12.0, buf: new Uint8Array(150).buffer },
    { type: 'mseSeg', seq: 1, start: 12.0, end: 13.0, buf: new Uint8Array(200).buffer },
    { type: 'mseSeg', seq: 1, start: 50.0, end: 51.0, buf: new Uint8Array(80).buffer }
  )
  sandbox.drainMseQueue()
  assert.deepEqual(
    vAppends,
    [450],
    '3 contiguous same-seq mseSeg items merged into single 450-byte appendBuffer call'
  )
  assert.equal(p.mseQueue.length, 1, 'discontinuous segment at t=50 left separate in queue')

  // 2. Video QuotaExceededError NEVER drops segments even when mseQueue.length >= 24, and applies credit=0 backpressure
  p.mseQueue = []
  for (let i = 0; i < 30; i++) {
    p.mseQueue.push({
      type: 'mseSeg',
      seq: 1,
      start: 20 + i,
      end: 21 + i,
      buf: new Uint8Array(64).buffer
    })
  }
  p.mseQuotaBackpressure = true
  throwVideoQuota = true
  clockPosts.length = 0
  sandbox.drainMseQueue()
  assert.equal(
    p.mseQueue.length,
    30,
    'video QuotaExceededError never drops segments even when mseQueue has >=24 items'
  )
  assert.equal(p.mseQueue[0].start, 20, 'failed head segment stays at front of mseQueue')
  assert.equal(
    clockPosts[clockPosts.length - 1]?.credit,
    0,
    'video QuotaExceededError signals credit=0 backpressure to worker'
  )

  // 3. audioSb trims behind continuously (now - b0 > 6 -> remove(0, now - 4)) even while mseAudioQueue is non-empty
  const aRemoves = []
  p.audioSb.remove = (s, e) => aRemoves.push([s, e])
  p.audioSb.buffered = makeRanges([[0, 22]])
  p.mseAudioQueue = [
    { type: 'mseAudioSeg', seq: 1, start: 22, end: 23, buf: new Uint8Array(32).buffer }
  ]
  curTime = 20
  sandbox.drainMseAudioQueue()
  assert.deepEqual(
    aRemoves,
    [[0, 16]],
    'audioSb trims 0..(now - 4) continuously without waiting for mseAudioQueue to drain'
  )

  // 4. audioSb QuotaExceededError after backward seek clears staleMseAudioRange instead of infinite retry loop
  aRemoves.length = 0
  p.staleMseAudioRange = { start: 1200, end: 1260 }
  p.audioSb.buffered = makeRanges([
    [10, 11],
    [1200, 1260]
  ])
  p.audioSb.appendBuffer = () => {
    const e = new Error('quota')
    e.name = 'QuotaExceededError'
    throw e
  }
  curTime = 10
  p.mseAudioQueue = [
    { type: 'mseAudioSeg', seq: 1, start: 11, end: 12, buf: new Uint8Array(32).buffer }
  ]
  sandbox.drainMseAudioQueue()
  assert.deepEqual(
    aRemoves,
    [[1200, 1260]],
    'audioSb QuotaExceededError clears staleMseAudioRange / disjoint future range on backward seek'
  )
  assert.equal(
    p.mseAudioQueue.length,
    1,
    'failed audio segment preserved for retry after stale removal'
  )
})

test('setSub updates 5-part lastConfiguredKey so toggling subtitles avoids decoder rebuild on next seek', () => {
  const env = createWorkerSandbox()
  const wasmMock = makeMockWasm({ tier: 'full' })
  env.ctx.__w = wasmMock
  env.evalInWorker(`
    activateWasm(__w);
    closed = false;
    configured = true;
    activeSeq = 1;
    lastConfiguredKey = '0:1:-1:2:1';
  `)
  env.selfObj.onmessage({ data: { cmd: 'setSub', seq: 1, subStream: 3, time: 42 } })
  assert.equal(
    env.evalInWorker('lastConfiguredKey'),
    '0:1:3:2:1',
    'setSub must update 5-part lastConfiguredKey (parts.length >= 4)'
  )
})

test('cold-open netEst computes immediate throughput, probeStream caps headParts at 2 MiB with .slice(), and lite runStart clears probe buffers', async () => {
  let fakeNow = 1000
  let resolveWasm
  const wasmGate = new Promise((r) => {
    resolveWasm = r
  })
  let chunksPulled = 0
  const mockFetch = async () => ({
    ok: true,
    status: 206,
    headers: {
      get: (k) =>
        k.toLowerCase() === 'content-range'
          ? `bytes 0-${50 * 1024 * 1024 - 1}/${50 * 1024 * 1024}`
          : ''
    },
    body: {
      getReader: () => ({
        read: async () => {
          chunksPulled++
          fakeNow += 10
          if (chunksPulled > 20) return { done: true, value: undefined }
          return { done: false, value: new Uint8Array(512 * 1024) }
        },
        cancel: async () => {}
      })
    }
  })

  const env = createWorkerSandbox({ fetchImpl: mockFetch, perfNow: () => fakeNow })

  // 1. netEst.effectiveLinkBps() returns non-zero on cold open even when dt < 400 ms
  const earlyBps = env.evalInWorker(`
    netEst.reset();
    ewmaBytesPerSec = 0;
    netEst.recordBytes(256 * 1024, 1000);
    netEst.recordBytes(256 * 1024, 1050);
    netEst.effectiveLinkBps();
  `)
  assert.ok(
    earlyBps > 5_000_000,
    `netEst.effectiveLinkBps() must return cold-open throughput before 400 ms window (got ${earlyBps})`
  )

  // 2. probeStream caps headPartsLen at STREAM_BLOCK (2 MiB) while cold WASM compile is still pending
  const wasmMock = makeMockWasm({ tier: 'lite' })
  env.ctx.__w = wasmMock
  env.ctx.__wasmGate = wasmGate
  env.evalInWorker('closed = false; activeSeq = 1; netEst.reset(); ewmaBytesPerSec = 0;')
  const probeP = env.evalInWorker(
    "probeStream('/v1/blob?cold=1', __wasmGate.then(() => activateWasm(__w)))"
  )
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(
    chunksPulled <= 5,
    `probeStream must cap reads at 2 MiB while waiting for WASM compile (pulled ${chunksPulled} x 512 KiB chunks)`
  )
  resolveWasm()
  await probeP

  const probeStats = env.evalInWorker(`({
    headLen: headProbeBytes ? headProbeBytes.byteLength : 0,
    backingLen: headProbeBytes ? headProbeBytes.buffer.byteLength : 0,
    bps: netEst.effectiveLinkBps()
  })`)
  assert.equal(
    probeStats.backingLen,
    probeStats.headLen,
    'headProbeBytes uses .slice() so it never pins a larger backing ArrayBuffer'
  )
  assert.ok(probeStats.bps > 0, 'probeStream seeds netEst throughput immediately on cold open')

  // 3. runStart clears headProbeBytes and tailProbeBytes even in lite tier and reports mediaBps to Rust
  env.evalInWorker('tailProbeBytes = new Uint8Array(1024); mediaDurationSec = 7200;')
  await env.evalInWorker(
    'runStart({ seq: 1, time: 0, videoStream: 0, audioStream: 1, subStream: -1, useMse: true, useMseAudio: false }, false)'
  )
  assert.equal(env.evalInWorker('wasmTier'), 'lite')
  assert.equal(
    env.evalInWorker('headProbeBytes'),
    null,
    'lite tier clears headProbeBytes after runStart'
  )
  assert.equal(
    env.evalInWorker('tailProbeBytes'),
    null,
    'lite tier clears tailProbeBytes after runStart'
  )
  assert.ok(wasmMock.mediaBpsCalls.length >= 1, 'worker passes mediaBps to pt_ctrl_set_media_bps')
  env.selfObj.onmessage({ data: { cmd: 'close' } })
})

test('640 KiB seek stripe + bounded keep-alive Range, MessageChannel pump, right-sized lookahead, and dead postMessage suppression', async () => {
  const ranges = []
  const mockFetch = async (_url, init = {}) => {
    ranges.push(init.headers?.Range || '')
    return {
      ok: true,
      status: 206,
      headers: { get: () => '' },
      arrayBuffer: async () => new Uint8Array(640 * 1024).buffer
    }
  }
  let setTimeoutZeroCalls = 0
  const wrappedSetTimeout = (fn, delay, ...rest) => {
    if ((delay || 0) === 0) setTimeoutZeroCalls++
    return setTimeout(fn, delay, ...rest)
  }

  let fakeNow = 5000
  const env = createWorkerSandbox({
    fetchImpl: mockFetch,
    perfNow: () => fakeNow,
    extraGlobals: {
      MessageChannel,
      setTimeout: wrappedSetTimeout
    }
  })

  // 1. Constants right-sized for 24-block cache and 640 KiB Rust cluster guard
  assert.ok(
    env.evalInWorker('SEEK_STRIPE_BYTES') >= 640 * 1024,
    'SEEK_STRIPE_BYTES must be >= 640 KiB to match Rust cluster-start guard'
  )
  assert.ok(
    env.evalInWorker('PARALLEL_LOOKAHEAD_BLOCKS') <= 14,
    'PARALLEL_LOOKAHEAD_BLOCKS right-sized to <= 14'
  )
  assert.ok(
    env.evalInWorker('WORKER_LOOKAHEAD_BLOCKS') <= 18,
    'WORKER_LOOKAHEAD_BLOCKS right-sized to <= 18'
  )

  // 2. Striped mid-tail seek bounds Socket 1 Range header to bytes=startOff-(splitOff-1)
  const wasmMock = makeMockWasm({ tier: 'full' })
  env.ctx.__w = wasmMock
  const midStart = STREAM_BLOCK + 128 * 1024
  env.evalInWorker(`
    activateWasm(__w);
    closed = false;
    configured = true;
    streamingMode = true;
    activeSeq = 1;
    streamUrl = '/v1/blob?stripe-bound=1';
    streamLen = ${16 * STREAM_BLOCK};
  `)
  env.evalInWorker(
    `startContinuousStream(${midStart}, { exact: true, needEnd: ${midStart + 16 * 1024}, seq: 1 })`
  )
  const expectedSplit = midStart + 640 * 1024
  assert.equal(
    ranges[0],
    `bytes=${midStart}-${expectedSplit - 1}`,
    'striped mid-tail Socket 1 bounds Range header to preserve TCP keep-alive'
  )

  // 3. schedulePump(0) uses MessageChannel instead of setTimeout(pump, 0)
  setTimeoutZeroCalls = 0
  env.evalInWorker('eof = false; pumping = false; schedulePump(0);')
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(
    setTimeoutZeroCalls,
    0,
    'schedulePump(0) must use MessageChannel instead of setTimeout(..., 0)'
  )

  // 4. Dead postMessage suppression: no readBlock/cacheEvict when workerPrefetch=true, and no-op mseCtrl throttled
  env.posted.length = 0
  env.evalInWorker('postReadBlock(5, false); storeBlockInRust(5, new Uint8Array(64));')
  assert.equal(
    env.posted.filter((p) => p.msg.type === 'readBlock').length,
    0,
    'workerPrefetch suppresses dead readBlock postMessages'
  )
  assert.equal(
    env.posted.filter((p) => p.msg.type === 'cacheEvict').length,
    0,
    'workerPrefetch suppresses dead cacheEvict postMessages'
  )

  env.posted.length = 0
  env.evalInWorker('useMse = true; lastMseCtrlPostAt = 0;')
  env.evalInWorker('applyClock({ cmd: "clock", time: 10, playing: true, vt: 10, readyState: 4 })')
  fakeNow += 250
  env.evalInWorker(
    'applyClock({ cmd: "clock", time: 10.25, playing: true, vt: 10.25, readyState: 4 })'
  )
  fakeNow += 250
  env.evalInWorker(
    'applyClock({ cmd: "clock", time: 10.5, playing: true, vt: 10.5, readyState: 4 })'
  )
  assert.equal(
    env.posted.filter((p) => p.msg.type === 'mseCtrl').length,
    1,
    'no-op mseCtrl messages within 1 s heartbeat window are suppressed'
  )

  env.selfObj.onmessage({ data: { cmd: 'close' } })
})

test('UI throttles clock/skip DOM updates to 1 Hz and disables 50 ms frameTimer in MSE mode', () => {
  assert.match(
    UI_SRC,
    /const clockSec = Math\.floor\(now\)\s*if \(clockSec !== p\.lastClockSec/,
    'tick() recomputes fmtClock and updateSkipPrompt only when whole second changes'
  )
  assert.match(
    UI_SRC,
    /function syncFrameTimer \(\) \{\s*if \(p\.useMse\) \{\s*if \(p\.frameTimer\) \{\s*clearInterval\(p\.frameTimer\)/,
    'syncFrameTimer clears/disables 50 ms frameTimer in MSE mode'
  )
  assert.match(
    UI_SRC,
    /p\.dom = \{[\s\S]*?skipPrompt: domSkipPrompt[\s\S]*?skipActBtn: domSkipActBtn/,
    'openPlayer caches hot player DOM elements in p.dom'
  )
  assert.match(
    UI_SRC,
    /if \(typeof m\.netBps === 'number' && m\.netBps > 0\) p\.measuredNetBps = m\.netBps/,
    'manifest handler seeds p.measuredNetBps immediately on cold open'
  )
})
