// Dedicated Web Worker driving peartube-media's SIMD128 Rust/OxideAV WebAssembly engine:
//   - The page fetches 2 MiB blocks ahead into a 64 MiB ring; only an uncached read falls back to sync XHR
//   - Zero-allocation OffscreenCanvas WebGL2/WebGL1 YUV420 + RGBA + WebCodecs GPU renderer inside the Worker
//   - Recycled Transferable ArrayBuffer pools for zero steady-state GC churn
let wasm = null
let wasmTier = 'full'
let wasmLite = null
let wasmLiteReady = null
let wasmFull = null
let wasmFullReady = null
let wasmFullUrl = ''
let wasmCodecPack = ''
let lastWasmFullUrl = ''
let manifestTracks = []
let lastOpenExt = ''
// The page's MSE decodes Dolby Vision profile 5 itself (Safari), so WASM keeps the dvcC record and sends no shader params.
let nativeDoviP5 = false
let headProbeBytes = null
let slotPtr = 0
let slotBuf = null
let slotF64 = null
let slotI32 = null
let slotU32 = null
let streamUrl = ''
let streamLen = 0
let streamingMode = false
let watchdog = null
let hasVideo = false
let useMse = false
let useMseAudio = false
let useWebCodecs = false
let wcConfig = null
let wcDecoder = null
let wcMinPts = 0
let wcPacketQueue = []
let wcQueuedSpanSec = 0
let wcInFlight = 0
let wcFlushAtDrain = false
// Pictures the decoder may hold in flight. Ten ran dry when the worker paused even briefly
// (a letterbox readback, a queue drain), and late pictures reach the page as drops; sixteen
// rides out a stall of a few hundred milliseconds at 24 fps.
const MAX_WC_ACTIVE = 16
let latestQueuedSeq = 0
let eof = false
let pumping = false
let pumpTimer = null
let pumpDelayMs = 0
let pumpQueuedMc = false
let pumpChannel = null
if (typeof MessageChannel === 'function') {
  pumpChannel = new MessageChannel()
  pumpChannel.port1.onmessage = () => {
    if (!pumpQueuedMc) return
    pumpQueuedMc = false
    pump()
  }
  pumpChannel.port1.unref?.()
  pumpChannel.port2.unref?.()
}
let closed = true
let configured = false
let activeSeq = 0
let workerPrefetch = false
let lastMseCtrlPostAt = 0
let lastPostedNetBps = 0
let lastPostedSrttMs = 0

// Speaker-locked monotonic clock interpolated smoothly at Worker VSync rate
let clockPlaying = false
let pageHidden = false
let ABI = null

let cropProbe = null
const freeVideoPool = []
const freeAudioPool = []
const freeMsePool = []

// 2 MiB block cache bytes, head probe, partial sync window, LRU eviction, and read-ahead yield
// are owned inside WASM linear memory by Rust's `StreamCache` (`pt_cache_*` in `web/src/controller.rs`).
const STREAM_BLOCK = 2 * 1024 * 1024
const PROBE_FAST_BYTES = 256 * 1024
const TAIL_PROBE_BYTES = 256 * 1024
const SEEK_PROBE_SPAN = 512 * 1024
const STREAM_CHUNK_FLUSH = 64 * 1024
const STARTUP_CHUNK_FLUSH = 16 * 1024
const WORKER_LOOKAHEAD_BLOCKS = 4
let prewarmCache = null
let seekPrewarm = null
const hiddenPrefetchInFlight = new Map()
const workerInFlight = new Map()
const blockRetryCount = new Map()
let prefetchAnchorBlock = 0
let playerPrimed = false
let mseBufferedAheadSec = 0
let ewmaBytesPerSec = 0
let mediaDurationSec = 0
const netEst = {
  srttMs: 0,
  rttvarMs: 0,
  socketBps: 0,
  aggWindowStartMs: 0,
  aggWindowLastMs: 0,
  aggWindowBytes: 0,
  aggActiveMs: 0,
  aggBps: 0,
  reset () {
    this.srttMs = 0
    this.rttvarMs = 0
    this.socketBps = 0
    this.aggWindowStartMs = 0
    this.aggWindowLastMs = 0
    this.aggWindowBytes = 0
    this.aggActiveMs = 0
    this.aggBps = 0
  },
  recordTtfb (ms) {
    if (!Number.isFinite(ms) || ms <= 0) return
    const sample = Math.min(ms, 15000)
    if (this.srttMs <= 0) {
      this.srttMs = sample
      this.rttvarMs = sample * 0.5
    } else {
      this.rttvarMs = 0.75 * this.rttvarMs + 0.25 * Math.abs(this.srttMs - sample)
      this.srttMs = 0.875 * this.srttMs + 0.125 * sample
    }
  },
  onBackpressurePause () {
    this.aggWindowLastMs = 0
  },
  recordBytes (bytes, nowMs = performance.now()) {
    if (!Number.isFinite(bytes) || bytes <= 0) return
    if (this.aggWindowStartMs <= 0 || (this.aggWindowLastMs > 0 && (nowMs - this.aggWindowLastMs) > 2500)) {
      this.aggWindowStartMs = nowMs
      this.aggWindowLastMs = nowMs
      this.aggWindowBytes = bytes
      this.aggActiveMs = 0
      return
    }
    if (this.aggWindowLastMs <= 0) {
      // First chunk after an explicit backpressure pause starts a new active timing span.
      this.aggWindowLastMs = nowMs
      return
    }
    const gap = Math.max(0, nowMs - this.aggWindowLastMs)
    this.aggWindowLastMs = nowMs
    this.aggActiveMs += gap
    this.aggWindowBytes += bytes
    if (this.aggActiveMs >= 400) {
      const sampleBps = (this.aggWindowBytes * 1000) / this.aggActiveMs
      this.aggBps = this.aggBps > 0 ? (this.aggBps * 0.6 + sampleBps * 0.4) : sampleBps
      this.aggWindowStartMs = nowMs
      this.aggWindowLastMs = nowMs
      this.aggWindowBytes = 0
      this.aggActiveMs = 0
    }
  },
  recordTransfer (bytes, elapsedMs) {
    if (bytes <= 0 || elapsedMs <= 0) return
    const bps = (bytes * 1000) / elapsedMs
    this.socketBps = this.socketBps > 0 ? (this.socketBps * 0.65 + bps * 0.35) : bps
    ewmaBytesPerSec = ewmaBytesPerSec > 0 ? (ewmaBytesPerSec * 0.65 + bps * 0.35) : bps
  },
  mediaBytesPerSec () {
    if (streamLen <= 0) return 0
    const dur = mediaDurationSec > 0 ? mediaDurationSec : (mkvMeta?.duration > 0 ? mkvMeta.duration : 0)
    if (dur > 0) return streamLen / dur
    // Conservative 2-hour movie baseline before container duration is parsed.
    return streamLen / 7200
  },
  effectiveLinkBps () {
    if (this.aggBps > 0) return this.aggBps
    const sock = this.socketBps > 0 ? this.socketBps : ewmaBytesPerSec
    const liveAgg = (this.aggWindowBytes > 0 && this.aggActiveMs >= 50)
      ? (this.aggWindowBytes * 1000) / this.aggActiveMs
      : 0
    return Math.max(sock, liveAgg)
  },
  stallTimeoutMs (retries = 0, isPriority = true) {
    // RFC 6298 RTO = SRTT + 4 * RTTVAR with bounded exponential widening per consecutive retry.
    const baseRto = this.srttMs > 0
      ? (this.srttMs + 4 * Math.max(this.rttvarMs, this.srttMs * 0.25))
      : (isPriority ? 2500 : 4000)
    const floor = isPriority ? 1500 : 3000
    const ceil = isPriority ? 15000 : 20000
    return Math.round(Math.min(ceil, Math.max(floor, baseRto) * Math.pow(1.6, Math.min(retries, 4))))
  },
  maxBlockTimeoutMs (expectedBytes, retries = 0, isPriority = true) {
    const stall = this.stallTimeoutMs(retries, isPriority)
    const floorBps = Math.max((this.socketBps || ewmaBytesPerSec || 2_000_000) * 0.2, 256 * 1024)
    const xferMs = expectedBytes > 0 ? (expectedBytes / floorBps) * 1000 : 4000
    return Math.round(Math.min(60000, Math.max(15000, stall + xferMs)))
  },
  retryDelayMs (retries) {
    const exp = Math.min(4000, 100 * (1 << Math.min(5, Math.max(0, retries - 1))))
    return Math.round(exp * (0.85 + Math.random() * 0.3))
  },
  prewarmBlocks () {
    const bps = this.mediaBytesPerSec()
    // Prewarm ~0.6 s of media ahead of hover target, bounded to 2..3 blocks (4..6 MiB).
    const blocks = Math.ceil((bps * 0.6) / STREAM_BLOCK)
    return Math.max(2, Math.min(3, blocks || 2))
  }
}
if (typeof self.addEventListener === 'function') {
  self.addEventListener('online', () => {
    if (closed || eof || !configured || !streamingMode) return
    blockRetryCount.clear()
    pumpWorkerPrefetch(prefetchAnchorBlock)
  })
}
let inSeekProbe = false
let lastSeekReadStart = -1
let lastSeekReadEnd = -1
let seekPartialBlock = -1
let seekPartialEndBlock = -1
let seekPartialComplete = false
let lastConfiguredKey = ''
let pendingAbortFlush = false
let fetchGen = 0
let openGen = 0
let wcSetupPromise = null
let wcSetupHint = null
let tailProbeBytes = null
let tailProbeStart = 0
const DEFER_TAIL_MAX_SPAN = 16 * 1024 * 1024
const CONTINUOUS_BACKPRESSURE_BYTES = 6 * 1024 * 1024
const CONTINUOUS_PRECONFIG_CAP_BYTES = 4 * 1024 * 1024
const PARALLEL_AHEAD_CONCURRENCY = 3
const PARALLEL_LOOKAHEAD_BLOCKS = 4
const SEEK_STRIPE_BYTES = 640 * 1024
const SEEK_STRIPE_CONCURRENCY = 4
const CUE_SEARCH_SLICE = 64 * 1024
const CUE_SEARCH_MAX_HOPS = 5
const HUGE_CUES_BINARY_SEARCH_MIN = 512 * 1024
const BG_DEFER_TAIL_SKIP_BYTES = 2 * 1024 * 1024
const MKV_HEADER_PROBE_MAX = 768 * 1024
const MP4_FRONT_MOOV_STREAM_MAX = 12 * 1024 * 1024
let deferredTailOffset = 0
let deferredTailLoaded = false
let deferredTailPromise = null
let deferredTailTimer = null
let deferredTailCtl = null
let continuousStream = null
// Where the viewer's own reads began since a start or seek; null once the relay knows the landing.
let landingReads = null
let placeCtl = null
let lastReadOff = 0
let mkvMeta = null
let binaryCueCache = { gen: -1, cues: [], ranges: [] }
let cueSearchCtl = null
let subBackfillCtl = null
let activeSubBackfillSlice = null
let earlyStartState = null

function abortEarlyStart () {
  const es = earlyStartState
  if (!es) return
  earlyStartState = null
  try { es.cueCtl?.abort?.() } catch {}
  try { es.targetCtl?.abort?.() } catch {}
}

// Inspect top-level ISO BMFF box headers in the initial chunk(s):
// returns moov end offset (>0) if moov precedes mdat, 0 if trailing-moov/non-MP4, or -1 if incomplete.
function detectMp4FrontMoovEnd (parts, totalLen) {
  if (!parts || totalLen < 16) return -1
  const scanLen = Math.min(totalLen, 4096)
  const buf = parts.length === 1 && parts[0].byteLength >= scanLen ? parts[0] : sliceHeadParts(parts, scanLen)
  if (buf.byteLength < 16) return -1
  const b4 = buf[4]
  const b5 = buf[5]
  const b6 = buf[6]
  const b7 = buf[7]
  const isFtyp = b4 === 0x66 && b5 === 0x74 && b6 === 0x79 && b7 === 0x70
  const isMoov = b4 === 0x6d && b5 === 0x6f && b6 === 0x6f && b7 === 0x76
  const isFree = b4 === 0x66 && b5 === 0x72 && b6 === 0x65 && b7 === 0x65
  const isWide = b4 === 0x77 && b5 === 0x69 && b6 === 0x64 && b7 === 0x65
  if (!isFtyp && !isMoov && !isFree && !isWide) return 0
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let off = 0
  for (let i = 0; i < 12; i++) {
    if (off + 8 > buf.byteLength) return -1
    let sz = dv.getUint32(off, false)
    const t0 = buf[off + 4]
    const t1 = buf[off + 5]
    const t2 = buf[off + 6]
    const t3 = buf[off + 7]
    if (sz === 1) {
      if (off + 16 > buf.byteLength) return -1
      sz = dv.getUint32(off + 8, false) * 4294967296 + dv.getUint32(off + 12, false)
    } else if (sz === 0) {
      return 0
    }
    if (sz < 8) return 0
    // 'moov'
    if (t0 === 0x6d && t1 === 0x6f && t2 === 0x6f && t3 === 0x76) {
      return off + sz
    }
    // 'mdat' before 'moov' => trailing moov, keep tail probe.
    if (t0 === 0x6d && t1 === 0x64 && t2 === 0x61 && t3 === 0x74) {
      return 0
    }
    off += sz
    if (off > 4096) return 0
    if (off > buf.byteLength) return -1
  }
  return 0
}

function launchEarlyTargetFetch (es, url, cue) {
  if (!es || !cue || earlyStartState !== es || closed || es.openGen !== openGen || es.seq !== activeSeq) return
  const off = cue.clusterOff
  if (!(off >= 0 && off < streamLen)) return
  const startBlk = Math.floor(off / STREAM_BLOCK)
  const startBlkOff = off - startBlk * STREAM_BLOCK
  const blkEnd = Math.min(streamLen, (startBlk + 1) * STREAM_BLOCK)
  const stripeMid = startBlkOff > 0 && (blkEnd - off) > (2 * SEEK_STRIPE_BYTES)
  const splitOff = stripeMid ? Math.min(blkEnd, off + SEEK_STRIPE_BYTES) : 0
  const rangeHeader = (stripeMid && splitOff > off)
    ? ('bytes=' + off + '-' + (splitOff - 1))
    : ('bytes=' + off + '-')
  const targetCtl = new AbortController()
  es.targetCtl = targetCtl
  es.targetOff = off
  es.targetSplitOff = splitOff
  es.targetStartedAt = performance.now()
  es.targetResponsePromise = fetch(url, {
    headers: { Range: rangeHeader },
    priority: 'high',
    signal: targetCtl.signal
  })
  es.targetResponsePromise.catch(() => {})
}

function abortPrewarm () {
  if (!prewarmCache) return
  clearTimeout(prewarmCache.timer)
  try { prewarmCache.ctl.abort() } catch {}
  prewarmCache = null
}

function storePrewarmInRust (start, u8) {
  if (!wasm || !u8 || u8.byteLength === 0) return false
  if (wasm.pt_cache_alloc_prewarm && wasm.pt_cache_commit_prewarm) {
    const allocFn = wasm.pt_cache_alloc_prewarm
    const commitFn = wasm.pt_cache_commit_prewarm
    let ptr = 0
    if (allocFn.length >= 3) ptr = allocFn(BigInt(start), 0, u8.byteLength) >>> 0
    else if (allocFn.length === 2) ptr = allocFn(BigInt(start), u8.byteLength) >>> 0
    else ptr = allocFn(u8.byteLength) >>> 0
    if (ptr) {
      new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
      if (commitFn.length >= 2) commitFn(BigInt(start), u8.byteLength)
      else if (commitFn.length === 1) commitFn(u8.byteLength)
      else commitFn()
      return true
    }
  }
  if (!wasm.pt_cache_set_prewarm) return false
  const ptr = wasm.pt_alloc(u8.byteLength) >>> 0
  if (!ptr) return false
  new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
  wasm.pt_cache_set_prewarm(BigInt(start), ptr, u8.byteLength)
  wasm.pt_free(ptr, u8.byteLength)
  return true
}

function appendPrewarmChunkInRust (start, writeOff, u8) {
  if (!wasm || !u8 || u8.byteLength === 0) return false
  if (wasm.pt_cache_alloc_prewarm && wasm.pt_cache_commit_prewarm) {
    const allocFn = wasm.pt_cache_alloc_prewarm
    const commitFn = wasm.pt_cache_commit_prewarm
    if (allocFn.length >= 3) {
      const ptr = allocFn(BigInt(start), writeOff >>> 0, u8.byteLength) >>> 0
      if (!ptr) return false
      new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
      const newLen = (writeOff + u8.byteLength) >>> 0
      if (commitFn.length >= 2) commitFn(BigInt(start), newLen)
      else if (commitFn.length === 1) commitFn(newLen)
      else commitFn()
      return true
    }
  }
  return false
}

function abortSeekPrewarm (clearRust = true) {
  if (seekPrewarm) {
    try { seekPrewarm.reader?.cancel?.().catch?.(() => {}) } catch {}
    try { seekPrewarm.ctl.abort() } catch {}
    seekPrewarm = null
  }
  if (clearRust) wasm?.pt_cache_clear_prewarm?.()
}

function isRangeCachedInRust (start, end) {
  if (!wasm?.pt_cache_block_state || end <= start) return false
  let off = start
  while (off < end) {
    const blk = Math.floor(off / STREAM_BLOCK)
    const blkStart = blk * STREAM_BLOCK
    const blkEnd = Math.min(streamLen, blkStart + STREAM_BLOCK)
    const wantInBlk = Math.min(end, blkEnd) - blkStart
    if (!isBlockCompleteInRust(blk) && blockValidLenInRust(blk) < wantInBlk) return false
    off = blkEnd
  }
  return true
}

function launchSeekPrewarmAt (clusterOff) {
  if (!configured || closed || !streamingMode || !streamUrl || streamLen <= 0) return
  if (!Number.isFinite(clusterOff) || clusterOff < 0 || clusterOff >= streamLen) return
  if (seekPrewarm && clusterOff >= seekPrewarm.start && clusterOff < seekPrewarm.end - 64 * 1024) return
  if (isRangeCachedInRust(clusterOff, Math.min(streamLen, clusterOff + 256 * 1024))) return
  abortSeekPrewarm(true)
  // Yield excess far-lookahead sockets so hover prewarm lands in <250 ms on LAN without starving playback.
  if (mseBufferedAheadSec >= 4.0) {
    for (const [k, ent] of workerInFlight.entries()) {
      if (ent.idx > prefetchAnchorBlock + 1 && !ent.isTail) {
        cancelInFlightEntry(ent)
        workerInFlight.delete(k)
        wasm?.pt_cache_set_inflight?.(ent.idx >>> 0, 0)
      }
    }
  }
  const blocksAhead = netEst.prewarmBlocks()
  const prewarmCap = blocksAhead * STREAM_BLOCK
  const alignedEnd = Math.ceil((clusterOff + blocksAhead * STREAM_BLOCK) / STREAM_BLOCK) * STREAM_BLOCK
  const cappedEnd = Math.min(alignedEnd, clusterOff + prewarmCap)
  const end = Math.min(streamLen - 1, cappedEnd - 1)
  const ctl = new AbortController()
  const myOpenGen = openGen
  const canStreamPrewarm = Boolean(wasm?.pt_cache_alloc_prewarm && wasm?.pt_cache_commit_prewarm && wasm.pt_cache_alloc_prewarm.length >= 3)
  const canStreamPartial = !canStreamPrewarm && Boolean(wasm?.pt_cache_append_partial || (wasm?.pt_cache_alloc_partial && wasm?.pt_cache_commit_partial)) && !hasActiveTailInFlight() && (!continuousStream || continuousStream.midBlockIdx < 0) && seekPartialBlock < 0
  const sp = {
    ctl,
    reader: null,
    start: clusterOff,
    end: end + 1,
    cursor: clusterOff,
    parts: [],
    partsLen: 0,
    inRustPrewarm: false,
    streamToPartial: canStreamPartial,
    streamedBytes: 0,
    ready: false,
    done: false,
    adopted: false,
    onChunk: null,
    onDone: null,
    promise: null
  }
  seekPrewarm = sp
  sp.promise = drainSeekPrewarm(sp, clusterOff, end, myOpenGen)
}

function startSeekPrewarm (targetSecs) {
  if (!configured || closed || !streamingMode || !streamUrl || streamLen <= 0) return
  if ((clockPlaying && mseBufferedAheadSec < 0.35) || !wasm?.pt_cache_set_prewarm) return
  let clusterOff = -1
  if (wasm?.pt_seek_hint && wasm.pt_seek_hint(targetSecs) === 1) {
    clusterOff = wasm.pt_out_dur ? wasm.pt_out_dur() : -1
  } else {
    const cachedCue = lookupCachedCue(targetSecs)
    if (cachedCue) clusterOff = cachedCue.clusterOff
  }
  if (clusterOff >= 0 && clusterOff < streamLen) {
    launchSeekPrewarmAt(clusterOff)
    return
  }
  if (canUseBinaryCueSeek() && (!clockPlaying || mseBufferedAheadSec >= 1.5)) {
    const seq = activeSeq
    const myOpenGen = openGen
    resolveHugeCuesSeek(targetSecs, seq).then(cue => {
      if (!cue || closed || myOpenGen !== openGen || seq !== activeSeq || !configured) return
      launchSeekPrewarmAt(cue.clusterOff)
    }).catch(() => {})
  }
}

function pushPrewarmChunk (sp, u8) {
  if (sp.adopted && sp.onChunk) {
    sp.onChunk(u8)
  } else if (appendPrewarmChunkInRust(sp.start, sp.cursor - sp.start, u8)) {
    sp.inRustPrewarm = true
    sp.streamedBytes += u8.byteLength
  } else if (sp.streamToPartial) {
    appendPartialInRust(sp.cursor, u8)
    sp.streamedBytes += u8.byteLength
  } else {
    sp.parts.push(u8)
    sp.partsLen += u8.byteLength
  }
  sp.cursor += u8.byteLength
}

async function readPrewarmStream (sp, reader, myOpenGen) {
  sp.reader = reader
  while (true) {
    const { done, value } = await reader.read()
    if (closed || myOpenGen !== openGen || sp.ctl.signal.aborted) {
      reader.cancel().catch(() => {})
      return false
    }
    if (value && value.byteLength > 0) pushPrewarmChunk(sp, value)
    if (done) return true
  }
}

async function drainSeekPrewarm (sp, clusterOff, end, myOpenGen) {
  try {
    const r = await fetch(streamUrl, {
      headers: asideHeaders(streamUrl, clusterOff, end),
      priority: 'high',
      signal: sp.ctl.signal
    })
    if (!r || (!r.ok && r.status !== 206)) return false
    if (closed || myOpenGen !== openGen || sp.ctl.signal.aborted) return false
    if (r.body && typeof r.body.getReader === 'function') {
      const ok = await readPrewarmStream(sp, r.body.getReader(), myOpenGen)
      if (!ok) return false
    } else {
      const ab = await r.arrayBuffer()
      if (closed || myOpenGen !== openGen || sp.ctl.signal.aborted || !ab || ab.byteLength === 0) return false
      pushPrewarmChunk(sp, new Uint8Array(ab))
    }
    if (!sp.adopted && seekPrewarm === sp) {
      if (sp.inRustPrewarm || (sp.streamToPartial && sp.streamedBytes > 0)) {
        sp.ready = true
      } else if (sp.partsLen > 0) {
        const u8 = sp.parts.length === 1 ? sp.parts[0] : concatChunks(sp.parts, sp.partsLen)
        sp.parts = []
        sp.partsLen = 0
        storePrewarmInRust(clusterOff, u8)
        sp.ready = true
      }
    }
    sp.done = true
    if (sp.adopted && sp.onDone) sp.onDone(true)
    return true
  } catch {
    sp.done = true
    if (sp.adopted && sp.onDone) sp.onDone(false)
    return false
  }
}

function startPrewarm (url) {
  if (!url || (!closed && configured)) return
  if (prewarmCache && prewarmCache.url === url && (performance.now() - prewarmCache.startedAt) < 25000) return
  abortPrewarm()
  const ctl = new AbortController()
  const timer = setTimeout(() => {
    if (prewarmCache && prewarmCache.ctl === ctl) abortPrewarm()
  }, 25000)
  const responsePromise = fetch(url, {
    headers: asideHeaders(url, 0, STREAM_BLOCK - 1),
    priority: 'low',
    signal: ctl.signal
  }).catch(() => null)
  prewarmCache = { url, ctl, timer, responsePromise, startedAt: performance.now() }
}

function takePrewarm (url) {
  if (!prewarmCache) return null
  if (prewarmCache.url !== url || (performance.now() - prewarmCache.startedAt) > 25000) {
    abortPrewarm()
    return null
  }
  const hit = prewarmCache
  prewarmCache = null
  clearTimeout(hit.timer)
  return hit
}

function abortDeferredTail () {
  if (deferredTailTimer !== null) {
    clearTimeout(deferredTailTimer)
    deferredTailTimer = null
  }
  if (deferredTailCtl) {
    try { deferredTailCtl.abort() } catch {}
    deferredTailCtl = null
  }
  deferredTailPromise = null
  deferredTailLoaded = false
  deferredTailOffset = 0
}

async function readResponseWithWatchdog (r, wd, entry, myOpenGen) {
  if (!r.body || typeof r.body.getReader !== 'function') {
    const ab = await r.arrayBuffer()
    wd.touch()
    return (ab && ab.byteLength > 0) ? new Uint8Array(ab) : null
  }
  const reader = r.body.getReader()
  entry.reader = reader
  const parts = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (closed || myOpenGen !== openGen) {
      try { reader.cancel() } catch {}
      return null
    }
    if (value && value.byteLength > 0) {
      wd.touch()
      parts.push(value)
      total += value.byteLength
    }
    if (done) break
  }
  return total > 0 ? (parts.length === 1 ? parts[0] : concatChunks(parts, total)) : null
}

// Tells the relay that a read is not where the viewer is (the index, the header, a hover on the seek bar), so its cache
// does not take it for the viewer's place. The viewer's own reads and the read-ahead from them stay unmarked. Not on
// another origin: there the header needs a CORS preflight, which a server may refuse.
function asideHeaders (url, start, end) {
  const headers = { Range: 'bytes=' + start + '-' + end }
  try {
    if (new URL(url, self.origin).origin === self.origin) headers['x-peartube-probe'] = 'index'
  } catch {}
  return headers
}

function noteViewerRead (start) {
  landingReads?.push(start)
}

// Hovers and seek probes are marked, so a landing served from memory would leave the relay at the old place. This note
// tells it, unless a read of the viewer's own began there. An unknown landing waits for the first pump. Only the
// relay's own films: another source keeps no place. HEAD: a relay that does not know the mark gives and reads no data.
function tellPlace (off) {
  placeCtl?.abort() // also when a read shows the new place: an older note must not arrive after it
  if (!(off >= 0 && off < streamLen)) return
  const told = landingReads?.some(start => start <= off && off < start + STREAM_BLOCK)
  landingReads = null
  if (told || !streamUrl.startsWith(self.origin + '/v1/blob?')) return
  const ctl = placeCtl = new AbortController()
  const headers = { Range: 'bytes=' + off + '-' + off, 'x-peartube-probe': 'place' }
  const timer = setTimeout(() => ctl.abort(), 5000)
  fetch(streamUrl, { method: 'HEAD', headers, signal: ctl.signal }).catch(() => {}).then(() => clearTimeout(timer))
}

function startDeferredTailFetch (highPriority) {
  const myOpenGen = openGen
  if (deferredTailLoaded || deferredTailOffset <= 0 || closed || !streamUrl || streamLen <= deferredTailOffset) {
    return Promise.resolve(deferredTailLoaded)
  }
  if (deferredTailPromise) return deferredTailPromise
  const offset = deferredTailOffset
  const end = streamLen - 1
  const expectedLen = end - offset + 1
  if (expectedLen > DEFER_TAIL_MAX_SPAN) return Promise.resolve(false)
  const ctl = new AbortController()
  deferredTailCtl = ctl
  const p = (async () => {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (closed || myOpenGen !== openGen || ctl.signal.aborted) return false
        const attemptCtl = new AbortController()
        const onParentAbort = () => { try { attemptCtl.abort() } catch {} }
        ctl.signal.addEventListener('abort', onParentAbort, { once: true })
        const entry = { reader: null, lastProgressAt: performance.now() }
        const wd = armStallWatchdog(
          attemptCtl,
          entry,
          netEst.stallTimeoutMs(attempt, highPriority),
          netEst.maxBlockTimeoutMs(expectedLen, attempt, highPriority)
        )
        const reqT0 = performance.now()
        try {
          const r = await fetch(streamUrl, {
            headers: asideHeaders(streamUrl, offset, end),
            priority: 'high',
            signal: attemptCtl.signal
          })
          if (!r || (!r.ok && r.status !== 206)) continue
          netEst.recordTtfb(performance.now() - reqT0)
          wd.touch()
          const u8 = await readResponseWithWatchdog(r, wd, entry, myOpenGen)
          if (closed || myOpenGen !== openGen) return false
          if (wd.wasTimedOut() || attemptCtl.signal.aborted || !u8 || u8.byteLength < expectedLen) continue
          tailProbeStart = offset
          if (!configured) tailProbeBytes = u8
          storeTailInRust(tailProbeStart, u8)
          deferredTailLoaded = true
          setTimeout(() => {
            if (!closed && myOpenGen === openGen && configured) wasm?.pt_prepare_mkv_cues?.()
          }, 0)
          return true
        } catch {
          if (!wd.wasTimedOut() && ctl.signal.aborted) return false
        } finally {
          wd.stop()
          ctl.signal.removeEventListener('abort', onParentAbort)
        }
      }
      return false
    } finally {
      if (deferredTailCtl === ctl) {
        deferredTailCtl = null
        deferredTailPromise = null
      }
      if (!closed && configured && myOpenGen === openGen && streamingMode) pumpWorkerPrefetch(prefetchAnchorBlock)
    }
  })()
  deferredTailPromise = p
  return p
}

function scheduleDeferredTailFetch (delayMs) {
  const myOpenGen = openGen
  if (deferredTailLoaded || deferredTailOffset <= 0 || deferredTailPromise || deferredTailTimer !== null) return
  // Huge multi-megabyte EOF Cues (e.g. 7.27 MiB on 4K Interstellar) are queried on-demand via
  // 1-RTT 64 KiB interpolated binary search instead of saturating the link in the background.
  if (streamLen > deferredTailOffset && (streamLen - deferredTailOffset) > BG_DEFER_TAIL_SKIP_BYTES) return
  deferredTailTimer = setTimeout(() => {
    deferredTailTimer = null
    if (!closed && myOpenGen === openGen) startDeferredTailFetch(false)
  }, delayMs)
}

function readEbmlId (u8, off, end) {
  if (off >= end) return null
  const b0 = u8[off]
  let width = 0
  if (b0 & 0x80) width = 1
  else if (b0 & 0x40) width = 2
  else if (b0 & 0x20) width = 3
  else if (b0 & 0x10) width = 4
  else return null
  if (off + width > end) return null
  let id = 0
  for (let i = 0; i < width; i++) id = (id * 256) + u8[off + i]
  return { id, next: off + width }
}

function readEbmlSize (u8, off, end) {
  if (off >= end) return null
  const b0 = u8[off]
  if (b0 === 0) return null
  let w = 1
  let mask = 0x80
  while (w <= 8 && (b0 & mask) === 0) {
    w++
    mask >>= 1
  }
  if (w > 8 || off + w > end) return null
  const dataMask = mask - 1
  let v = b0 & dataMask
  let allOnes = v === dataMask
  for (let i = 1; i < w; i++) {
    const b = u8[off + i]
    if (b !== 0xff) allOnes = false
    v = (v * 256) + b
  }
  return { size: allOnes ? -1 : v, unknown: allOnes, next: off + w }
}

function readEbmlUint (u8, off, len) {
  if (len <= 0 || len > 8 || off + len > u8.length) return -1
  let v = 0
  for (let i = 0; i < len; i++) v = (v * 256) + u8[off + i]
  return v
}

function readEbmlFloat (u8, off, len) {
  if (typeof DataView !== 'function' || off + len > u8.length) return 0
  const dv = new DataView(u8.buffer, u8.byteOffset + off, len)
  if (len === 4) return dv.getFloat32(0, false)
  if (len === 8) return dv.getFloat64(0, false)
  return 0
}

function parseMkvSeekHeadEntry (u8, start, end, segDataOff) {
  let cur = start
  let seekId = 0
  let seekPos = -1
  while (cur < end) {
    const idRes = readEbmlId(u8, cur, end)
    if (!idRes) break
    const szRes = readEbmlSize(u8, idRes.next, end)
    if (!szRes || szRes.unknown || szRes.next + szRes.size > end) break
    if (idRes.id === 0x53ab) seekId = readEbmlUint(u8, szRes.next, szRes.size)
    else if (idRes.id === 0x53ac) seekPos = readEbmlUint(u8, szRes.next, szRes.size)
    cur = szRes.next + szRes.size
  }
  if (seekId === 0x1c53bb6b && seekPos >= 0) return segDataOff + seekPos
  return -1
}

function parseMkvTrackEntry (u8, start, end) {
  let cur = start
  let trackNum = -1
  let trackType = -1
  while (cur < end) {
    const idRes = readEbmlId(u8, cur, end)
    if (!idRes) break
    const szRes = readEbmlSize(u8, idRes.next, end)
    if (!szRes || szRes.unknown || szRes.next + szRes.size > end) break
    if (idRes.id === 0xd7) trackNum = readEbmlUint(u8, szRes.next, szRes.size)
    else if (idRes.id === 0x83) trackType = readEbmlUint(u8, szRes.next, szRes.size)
    cur = szRes.next + szRes.size
  }
  return (trackType === 1 && trackNum > 0) ? trackNum : -1
}

function parseMkvInfoElem (u8, start, end, out) {
  let p = start
  while (p < end) {
    const cid = readEbmlId(u8, p, end)
    const csz = cid ? readEbmlSize(u8, cid.next, end) : null
    if (!csz || csz.unknown || csz.next + csz.size > end) break
    if (cid.id === 0x2ad7b1) {
      const v = readEbmlUint(u8, csz.next, csz.size)
      if (v > 0) out.tsScaleNs = v
    } else if (cid.id === 0x4489) {
      out.rawDuration = readEbmlFloat(u8, csz.next, csz.size)
    }
    p = csz.next + csz.size
  }
}

function parseMkvTracksElem (u8, start, end) {
  let p = start
  while (p < end) {
    const cid = readEbmlId(u8, p, end)
    const csz = cid ? readEbmlSize(u8, cid.next, end) : null
    if (!csz || csz.unknown || csz.next + csz.size > end) break
    if (cid.id === 0xae) {
      const tn = parseMkvTrackEntry(u8, csz.next, csz.next + csz.size)
      if (tn > 0) return tn
    }
    p = csz.next + csz.size
  }
  return 0
}

function parseMkvSeekHeadElem (u8, start, end, segDataOff) {
  let p = start
  while (p < end) {
    const cid = readEbmlId(u8, p, end)
    const csz = cid ? readEbmlSize(u8, cid.next, end) : null
    if (!csz || csz.unknown || csz.next + csz.size > end) break
    if (cid.id === 0x4dbb) {
      const foundOff = parseMkvSeekHeadEntry(u8, csz.next, csz.next + csz.size, segDataOff)
      if (foundOff > 0) return foundOff
    }
    p = csz.next + csz.size
  }
  return 0
}

function parseMkvHeaderMeta (u8) {
  if (!u8 || u8.byteLength < 16) return null
  if (u8[0] !== 0x1a || u8[1] !== 0x45 || u8[2] !== 0xdf || u8[3] !== 0xa3) return null
  const ebmlSz = readEbmlSize(u8, 4, u8.byteLength)
  if (!ebmlSz || ebmlSz.unknown) return null
  const segPos = ebmlSz.next + ebmlSz.size
  if (segPos + 5 > u8.byteLength) return null
  const segId = readEbmlId(u8, segPos, u8.byteLength)
  if (!segId || segId.id !== 0x18538067) return null
  const segSz = readEbmlSize(u8, segId.next, u8.byteLength)
  if (!segSz) return null
  const segDataOff = segSz.next
  const info = { tsScaleNs: 1_000_000, rawDuration: 0 }
  let videoTrackNum = 0
  let cuesStart = 0
  let cur = segDataOff
  const limit = u8.byteLength
  while (cur < limit) {
    const idRes = readEbmlId(u8, cur, limit)
    if (!idRes) break
    const szRes = readEbmlSize(u8, idRes.next, limit)
    if (!szRes || idRes.id === 0x1f43b675 || szRes.unknown) break
    const elemEnd = Math.min(limit, szRes.next + szRes.size)
    if (idRes.id === 0x1549a966) parseMkvInfoElem(u8, szRes.next, elemEnd, info)
    else if (idRes.id === 0x1654ae6b && videoTrackNum === 0) videoTrackNum = parseMkvTracksElem(u8, szRes.next, elemEnd)
    else if (idRes.id === 0x114d9b74 && cuesStart === 0) cuesStart = parseMkvSeekHeadElem(u8, szRes.next, elemEnd, segDataOff)
    if (szRes.next + szRes.size > limit) break
    cur = szRes.next + szRes.size
  }
  const duration = info.rawDuration > 0 ? (info.rawDuration * info.tsScaleNs) / 1e9 : 0
  return { segDataOff, tsScaleNs: info.tsScaleNs, videoTrackNum: videoTrackNum || 1, cuesStart, duration }
}

function parseCueTrackPositions (u8, start, end) {
  let cur = start
  let track = -1
  let clusterPos = -1
  let relPos = 0
  while (cur < end) {
    const idRes = readEbmlId(u8, cur, end)
    if (!idRes) return null
    const szRes = readEbmlSize(u8, idRes.next, end)
    if (!szRes || szRes.unknown || szRes.next + szRes.size > end) return null
    const valOff = szRes.next
    const valLen = szRes.size
    if (idRes.id === 0xf7) {
      if (valLen < 1 || valLen > 8) return null
      track = readEbmlUint(u8, valOff, valLen)
    } else if (idRes.id === 0xf1) {
      if (valLen < 1 || valLen > 8) return null
      clusterPos = readEbmlUint(u8, valOff, valLen)
    } else if (idRes.id === 0xf0) {
      if (valLen < 1 || valLen > 8) return null
      relPos = readEbmlUint(u8, valOff, valLen)
    }
    cur = valOff + valLen
  }
  if (cur !== end || track < 1 || track > 4096 || clusterPos < 0) return null
  return { track, clusterPos, relPos }
}

function tryParseCuePointAt (u8, off, segDataOff, tsScaleNs, videoTrackNum, maxFileOff, maxDuration) {
  if (off >= u8.length || u8[off] !== 0xbb) return null
  const szRes = readEbmlSize(u8, off + 1, u8.length)
  if (!szRes || szRes.unknown || szRes.size < 6 || szRes.size > 4096) return null
  const cpEnd = szRes.next + szRes.size
  if (cpEnd > u8.length) return null
  let cur = szRes.next
  let cueTime = -1
  let matchedPos = null
  let fallbackPos = null
  while (cur < cpEnd) {
    const idRes = readEbmlId(u8, cur, cpEnd)
    if (!idRes) return null
    const cSz = readEbmlSize(u8, idRes.next, cpEnd)
    if (!cSz || cSz.unknown || cSz.next + cSz.size > cpEnd) return null
    const vOff = cSz.next
    const vLen = cSz.size
    if (idRes.id === 0xb3) {
      if (vLen < 1 || vLen > 8) return null
      cueTime = readEbmlUint(u8, vOff, vLen)
    } else if (idRes.id === 0xb7) {
      const pos = parseCueTrackPositions(u8, vOff, vOff + vLen)
      if (!pos) return null
      if (!fallbackPos) fallbackPos = pos
      if (videoTrackNum > 0 && pos.track === videoTrackNum && !matchedPos) matchedPos = pos
    }
    cur = vOff + vLen
  }
  if (cur !== cpEnd || cueTime < 0 || !fallbackPos) return null
  const chosen = matchedPos || (videoTrackNum <= 0 ? fallbackPos : null)
  const scale = tsScaleNs > 0 ? tsScaleNs : 1_000_000
  const timeSecs = (cueTime * scale) / 1e9
  if (!Number.isFinite(timeSecs) || timeSecs < 0) return null
  if (maxDuration > 0 && timeSecs > maxDuration + 120) return null
  const refPos = chosen || fallbackPos
  const clusterOff = segDataOff + refPos.clusterPos
  if (maxFileOff > 0 && clusterOff >= maxFileOff) return null
  return {
    next: cpEnd,
    matched: Boolean(chosen),
    cue: { timeSecs, clusterOff, relPos: refPos.relPos, track: refPos.track }
  }
}

function parseCuePointsFromSlice (u8, segDataOff, tsScaleNs, videoTrackNum, maxFileOff = 0, maxDuration = 0) {
  if (!u8 || u8.byteLength < 8) return []
  let startScan = 0
  if (u8.byteLength >= 5 && u8[0] === 0x1c && u8[1] === 0x53 && u8[2] === 0xbb && u8[3] === 0x6b) {
    const hdrSz = readEbmlSize(u8, 4, u8.byteLength)
    if (hdrSz) startScan = hdrSz.next
  }
  let syncOff = -1
  for (let i = startScan; i < u8.byteLength - 7; i++) {
    if (u8[i] !== 0xbb) continue
    const p1 = tryParseCuePointAt(u8, i, segDataOff, tsScaleNs, videoTrackNum, maxFileOff, maxDuration)
    if (!p1) continue
    if (p1.next >= u8.byteLength - 8 || tryParseCuePointAt(u8, p1.next, segDataOff, tsScaleNs, videoTrackNum, maxFileOff, maxDuration)) {
      syncOff = i
      break
    }
  }
  if (syncOff < 0) return []
  const matched = []
  const all = []
  let cur = syncOff
  while (cur < u8.byteLength) {
    const p = tryParseCuePointAt(u8, cur, segDataOff, tsScaleNs, videoTrackNum, maxFileOff, maxDuration)
    if (!p) break
    all.push(p.cue)
    if (p.matched) matched.push(p.cue)
    cur = p.next
  }
  return matched.length > 0 ? matched : all
}

function resetBinaryCueCache () {
  binaryCueCache = { gen: openGen, cues: [], ranges: [] }
}

function abortCueSearch () {
  if (!cueSearchCtl) return
  try { cueSearchCtl.abort() } catch {}
  cueSearchCtl = null
}

function abortSubBackfill () {
  if (!subBackfillCtl) return
  try { subBackfillCtl.abort() } catch (err) { void err }
  subBackfillCtl = null
}

async function runAsyncSubBackfill (seq, subStream, curTime, offset, len) {
  abortSubBackfill()
  if (!streamUrl || !Number.isFinite(offset) || offset < 0 || !Number.isFinite(len) || len <= 0) {
    self.postMessage({ type: 'subReady', seq, subStream, backfilled: 0, backfillPending: false, mseAhead: mseBufferedAheadSec })
    return
  }
  const ctl = new AbortController()
  subBackfillCtl = ctl
  const endByte = Math.floor(offset) + Math.floor(len) - 1
  try {
    const res = await fetch(streamUrl, {
      headers: asideHeaders(streamUrl, Math.floor(offset), endByte),
      signal: ctl.signal
    })
    if (!res || (!res.ok && res.status !== 206)) {
      if (!closed && seq === activeSeq && subBackfillCtl === ctl) {
        self.postMessage({ type: 'subReady', seq, subStream, backfilled: 0, backfillPending: false, mseAhead: mseBufferedAheadSec })
      }
      return
    }
    const ab = await res.arrayBuffer()
    if (closed || seq !== activeSeq || subBackfillCtl !== ctl || !wasm?.pt_backfill_sub_range) return
    const bytes = new Uint8Array(ab)
    let added = 0
    if (bytes.byteLength > 512 * 1024) {
      // Keep multi-MiB OOB backfill slices in JS memory (GC'd immediately) instead of pt_alloc,
      // preventing permanent +16-32 MiB WASM linear memory growth on 4K PGS subtitle toggle.
      activeSubBackfillSlice = { base: Math.floor(offset), bytes }
      try {
        added = wasm.pt_backfill_sub_range(subStream, curTime, Math.floor(offset), 0, bytes.byteLength) | 0
      } finally {
        activeSubBackfillSlice = null
      }
    } else if (bytes.byteLength > 0 && wasm.pt_alloc && wasm.pt_free) {
      const ptr = wasm.pt_alloc(bytes.byteLength)
      if (ptr) {
        try {
          new Uint8Array(wasm.memory.buffer, ptr, bytes.byteLength).set(bytes)
          added = wasm.pt_backfill_sub_range(subStream, curTime, Math.floor(offset), ptr, bytes.byteLength) | 0
        } finally {
          wasm.pt_free(ptr, bytes.byteLength)
        }
      }
    }
    if (added > 0) drainBackfilledSubtitles(added)
    self.postMessage({ type: 'subReady', seq, subStream, backfilled: Math.max(0, added), backfillPending: false, mseAhead: mseBufferedAheadSec })
  } catch (err) {
    if (err?.name === 'AbortError') return
    if (!closed && seq === activeSeq && subBackfillCtl === ctl) {
      self.postMessage({ type: 'subReady', seq, subStream, backfilled: 0, backfillPending: false, mseAhead: mseBufferedAheadSec })
    }
  } finally {
    if (subBackfillCtl === ctl) subBackfillCtl = null
  }
}

function ensureBinaryCueCache () {
  if (binaryCueCache.gen !== openGen) resetBinaryCueCache()
  return binaryCueCache
}

function pickBestCueAtOrBefore (cues, targetSecs) {
  if (!cues || cues.length === 0) return null
  const limit = Math.max(0, targetSecs) + 0.05
  let lo = 0
  let hi = cues.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (cues[mid].timeSecs <= limit) lo = mid + 1
    else hi = mid
  }
  return lo > 0 ? cues[lo - 1] : cues[0]
}

function mergeBinaryCueCache (newCues, rangeStart, rangeEnd) {
  const cache = ensureBinaryCueCache()
  if (!newCues || newCues.length === 0) return
  const minTime = newCues[0].timeSecs
  const maxTime = newCues[newCues.length - 1].timeSecs
  cache.ranges.push({ start: rangeStart, end: rangeEnd, minTime, maxTime })
  const seen = new Set(cache.cues.map(c => c.timeSecs + ':' + c.clusterOff))
  for (let i = 0; i < newCues.length; i++) {
    const c = newCues[i]
    const k = c.timeSecs + ':' + c.clusterOff
    if (!seen.has(k)) {
      seen.add(k)
      cache.cues.push(c)
    }
  }
  cache.cues.sort((a, b) => a.timeSecs - b.timeSecs || a.clusterOff - b.clusterOff)
}

function lookupCachedCue (targetSecs) {
  const cache = ensureBinaryCueCache()
  if (cache.cues.length === 0) return null
  const t = Math.max(0, targetSecs)
  for (let i = 0; i < cache.ranges.length; i++) {
    const r = cache.ranges[i]
    if (t >= r.minTime - 0.05 && t <= r.maxTime + 0.05) {
      return pickBestCueAtOrBefore(cache.cues, t)
    }
  }
  return null
}

async function fetchCueSlice (url, start, end, signal) {
  const r = await fetch(url, {
    headers: asideHeaders(url, start, end - 1),
    priority: 'high',
    signal
  })
  if (!r || (!r.ok && r.status !== 206)) return null
  const ab = await r.arrayBuffer()
  return (ab && ab.byteLength > 0) ? new Uint8Array(ab) : null
}

async function binarySearchMkvCue (url, cuesStart, cuesEnd, segDataOff, tsScaleNs, videoTrackNum, targetSecs, duration, signal) {
  if (!url || cuesEnd <= cuesStart) return null
  const target = Math.max(0, Number(targetSecs) || 0)
  const cached = lookupCachedCue(target)
  if (cached) return cached

  const cache = ensureBinaryCueCache()
  let lo = cuesStart
  let hi = cuesEnd
  let loTime = 0
  let hiTime = duration > 0 ? duration : 0
  for (let i = 0; i < cache.ranges.length; i++) {
    const r = cache.ranges[i]
    if (r.maxTime < target && r.end > lo) {
      lo = Math.max(lo, r.end - 256)
      loTime = Math.max(loTime, r.maxTime)
    } else if (r.minTime > target && r.start < hi) {
      hi = Math.min(hi, r.start + 256)
      hiTime = hiTime > 0 ? Math.min(hiTime, r.minTime) : r.minTime
    }
  }

  let bestBefore = null
  let bestAfter = null
  for (let hop = 0; hop < CUE_SEARCH_MAX_HOPS; hop++) {
    if (signal?.aborted || closed || hi <= lo) break
    const span = hi - lo
    let sliceStart = lo
    let sliceEnd = hi
    if (span > CUE_SEARCH_SLICE) {
      let center = lo + Math.floor(span / 2)
      if (hiTime > loTime && target >= loTime && target <= hiTime) {
        const frac = (target - loTime) / (hiTime - loTime)
        center = lo + Math.floor(frac * span)
      }
      sliceStart = Math.max(lo, Math.min(hi - CUE_SEARCH_SLICE, center - (CUE_SEARCH_SLICE >> 1)))
      sliceEnd = Math.min(hi, sliceStart + CUE_SEARCH_SLICE)
    }
    let u8 = null
    try {
      u8 = await fetchCueSlice(url, sliceStart, sliceEnd, signal)
    } catch {
      return null
    }
    if (!u8 || signal?.aborted || closed) return null
    if (sliceStart === cuesStart && u8.byteLength >= 5 && u8[0] === 0x1c && u8[1] === 0x53 && u8[2] === 0xbb && u8[3] === 0x6b) {
      const hdrSz = readEbmlSize(u8, 4, u8.byteLength)
      if (hdrSz && !hdrSz.unknown && hdrSz.size > 0) {
        hi = Math.min(hi, cuesStart + hdrSz.next + hdrSz.size)
      }
    }
    const found = parseCuePointsFromSlice(u8, segDataOff, tsScaleNs, videoTrackNum, streamLen, duration)
    if (found.length === 0) {
      if (sliceStart <= lo) break
      hi = sliceStart
      continue
    }
    mergeBinaryCueCache(found, sliceStart, sliceEnd)
    const minT = found[0].timeSecs
    const maxT = found[found.length - 1].timeSecs
    if (target >= minT - 0.05 && target <= maxT + 0.05) {
      return pickBestCueAtOrBefore(found, target)
    }
    if (target < minT) {
      bestAfter = found[0]
      if (sliceStart <= lo) return bestBefore || bestAfter
      hi = Math.min(hi - 1, sliceStart + 256)
      hiTime = minT
    } else {
      bestBefore = found[found.length - 1]
      if (sliceEnd >= hi) return bestBefore
      lo = Math.max(lo + 1, sliceEnd - 256)
      loTime = maxT
    }
    if (hi - lo <= 512) break
  }
  return bestBefore || bestAfter || null
}

function injectMkvCueInWasm (cue) {
  if (!cue || typeof wasm?.pt_inject_mkv_cue !== 'function') return false
  const offBig = BigInt(cue.clusterOff)
  try {
    if (wasm.pt_inject_mkv_cue.length >= 3) {
      wasm.pt_inject_mkv_cue(cue.timeSecs, offBig, BigInt(cue.relPos || 0))
    } else {
      wasm.pt_inject_mkv_cue(cue.timeSecs, offBig)
    }
    return true
  } catch {
    return false
  }
}

function callSeekClusterOff (targetSecs, clusterOff, cueTimeSecs, snapFlag, emitInit) {
  if (typeof wasm?.pt_seek_cluster_off !== 'function') return false
  const arity = wasm.pt_seek_cluster_off.length
  const offBig = BigInt(clusterOff)
  const cueTime = Number.isFinite(cueTimeSecs) && cueTimeSecs >= 0 ? cueTimeSecs : targetSecs
  try {
    let rc = -1
    if (arity >= 5) rc = wasm.pt_seek_cluster_off(targetSecs, offBig, cueTime, snapFlag, emitInit) | 0
    else if (arity === 4) rc = wasm.pt_seek_cluster_off(targetSecs, offBig, snapFlag, emitInit) | 0
    else if (arity === 3) rc = wasm.pt_seek_cluster_off(targetSecs, offBig, snapFlag) | 0
    else if (arity === 2) rc = wasm.pt_seek_cluster_off(targetSecs, offBig) | 0
    else rc = wasm.pt_seek_cluster_off(offBig) | 0
    return rc >= 0
  } catch (err) {
    if (!(err instanceof TypeError)) throw err
  }
  try {
    let rc = -1
    if (arity >= 5) rc = wasm.pt_seek_cluster_off(offBig, targetSecs, cueTime, snapFlag, emitInit) | 0
    else if (arity === 4) rc = wasm.pt_seek_cluster_off(offBig, targetSecs, snapFlag, emitInit) | 0
    else if (arity === 3) rc = wasm.pt_seek_cluster_off(offBig, targetSecs, snapFlag) | 0
    else if (arity === 2) rc = wasm.pt_seek_cluster_off(offBig, targetSecs) | 0
    else return false
    return rc >= 0
  } catch {
    return false
  }
}

function hasHugeDeferredCues () {
  return Boolean(
    deferredTailOffset > 0 &&
    !deferredTailLoaded &&
    streamLen > deferredTailOffset &&
    (streamLen - deferredTailOffset) > HUGE_CUES_BINARY_SEARCH_MIN
  )
}

function canUseBinaryCueSeek () {
  return Boolean(
    hasHugeDeferredCues() &&
    (typeof wasm?.pt_inject_mkv_cue === 'function' || typeof wasm?.pt_seek_cluster_off === 'function')
  )
}

async function resolveHugeCuesSeek (targetSecs, seq) {
  if (!canUseBinaryCueSeek()) return null
  const cuesStart = (mkvMeta?.cuesStart > 0 && mkvMeta.cuesStart < streamLen)
    ? mkvMeta.cuesStart
    : deferredTailOffset
  const cuesEnd = (mkvMeta?.cuesEnd > cuesStart && mkvMeta.cuesEnd <= streamLen)
    ? mkvMeta.cuesEnd
    : streamLen
  const segDataOff = mkvMeta?.segDataOff || 0
  const tsScaleNs = mkvMeta?.tsScaleNs || 1_000_000
  const videoTrackNum = typeof mkvMeta?.videoTrackNum === 'number' ? mkvMeta.videoTrackNum : 1
  const duration = mkvMeta?.duration || 0
  abortCueSearch()
  const ctl = new AbortController()
  cueSearchCtl = ctl
  const myOpenGen = openGen
  try {
    const cue = await binarySearchMkvCue(
      streamUrl,
      cuesStart,
      cuesEnd,
      segDataOff,
      tsScaleNs,
      videoTrackNum,
      targetSecs,
      duration,
      ctl.signal
    )
    if (closed || myOpenGen !== openGen || seq < latestQueuedSeq || !cue) return null
    injectMkvCueInWasm(cue)
    return cue
  } finally {
    if (cueSearchCtl === ctl) cueSearchCtl = null
  }
}

function peekMagic4 (parts) {
  const out = new Uint8Array(4)
  let n = 0
  for (let i = 0; i < parts.length && n < 4; i++) {
    const p = parts[i]
    for (let j = 0; j < p.byteLength && n < 4; j++) out[n++] = p[j]
  }
  return n === 4 ? out : null
}

function findMkvClusterOffset (parts) {
  let state = 0
  let off = 0
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    for (let j = 0; j < p.byteLength; j++, off++) {
      const b = p[j]
      if (state === 0) {
        if (b === 0x1f) state = 1
      } else if (state === 1) {
        state = b === 0x43 ? 2 : (b === 0x1f ? 1 : 0)
      } else if (state === 2) {
        state = b === 0xb6 ? 3 : (b === 0x1f ? 1 : 0)
      } else if (state === 3) {
        if (b === 0x75) return off - 3
        state = b === 0x1f ? 1 : 0
      }
    }
  }
  return -1
}

// Inspect the first SimpleBlock/BlockGroup size right after Cluster header so fastTarget
// adapts cleanly: ~64-96 KiB for normal MKVs (sub-100ms TTFF), larger when frame 0 is a huge 4K I-frame.
function estimateMkvFirstBlockEnd (parts, clusterOff, totalLen) {
  const scanEnd = Math.min(totalLen, clusterOff + 64)
  if (scanEnd <= clusterOff + 16) return -1
  const win = new Uint8Array(scanEnd - clusterOff)
  let pos = 0
  let written = 0
  for (let i = 0; i < parts.length && written < win.length; i++) {
    const p = parts[i]
    const pEnd = pos + p.byteLength
    if (pEnd > clusterOff) {
      const s = Math.max(0, clusterOff - pos)
      const take = Math.min(p.byteLength - s, win.length - written)
      win.set(p.subarray(s, s + take), written)
      written += take
    }
    pos = pEnd
  }
  const readVint = (idx) => {
    if (idx >= written) return null
    const b0 = win[idx]
    for (let w = 1; w <= 8; w++) {
      if (b0 & (1 << (8 - w))) {
        if (idx + w > written) return null
        let v = b0 & ((1 << (8 - w)) - 1)
        for (let k = 1; k < w; k++) v = v * 256 + win[idx + k]
        return { val: v, next: idx + w }
      }
    }
    return null
  }
  // Skip Cluster ID (4 bytes) + Cluster size VINT
  const cSz = readVint(4)
  if (!cSz) return -1
  let cur = cSz.next
  for (let iter = 0; iter < 6 && cur + 2 < written; iter++) {
    const id = win[cur]
    const eSz = readVint(cur + 1)
    if (!eSz) return -1
    if (id === 0xa3 || id === 0xa0) {
      return clusterOff + eSz.next + eSz.val
    }
    cur = eSz.next + eSz.val
  }
  return -1
}

function abortHiddenPrefetch () {
  for (const ctl of hiddenPrefetchInFlight.values()) { try { ctl.abort() } catch {} }
  hiddenPrefetchInFlight.clear()
  wasm?.pt_cache_hidden_clear?.()
}

function abortContinuousStream () {
  const st = continuousStream
  if (!st) return false
  continuousStream = null
  st.wd?.stop()
  try { st.ctl.abort() } catch {}
  try { st.reader?.cancel?.().catch?.(() => {}) } catch {}
  if (st.resumeWaiter) {
    const wake = st.resumeWaiter
    st.resumeWaiter = null
    wake()
  }
  if (st.settleReady) st.settleReady(false)
  if (st.activeBlock >= 0 && !workerInFlight.has(st.activeBlock)) {
    wasm?.pt_cache_set_inflight?.(st.activeBlock >>> 0, 0)
  }
  if (st.midBlockIdx >= 0 && !workerInFlight.has('tail:' + st.midBlockIdx)) {
    wasm?.pt_cache_set_inflight?.(st.midBlockIdx >>> 0, 0)
  }
  return true
}

function continuousStreamAheadCap () {
  return configured ? CONTINUOUS_BACKPRESSURE_BYTES : CONTINUOUS_PRECONFIG_CAP_BYTES
}

function isContinuousStreamPaused (st) {
  if (!st) return false
  return (st.cursor - lastReadOff) > continuousStreamAheadCap()
}

function resumeContinuousStream () {
  const st = continuousStream
  if (!st || !st.resumeWaiter) return
  if (!isContinuousStreamPaused(st)) {
    const wake = st.resumeWaiter
    st.resumeWaiter = null
    wake()
  }
}

function useContinuousStreamMode () {
  return Boolean(wasm?.pt_cache_alloc_chunk && wasm?.pt_cache_commit_chunk)
}

function nextUncachedOffset (fromOff) {
  let off = Math.max(0, Math.min(streamLen, Math.floor(fromOff)))
  while (off < streamLen) {
    const blk = Math.floor(off / STREAM_BLOCK)
    const blkStart = blk * STREAM_BLOCK
    const blkEnd = Math.min(streamLen, blkStart + STREAM_BLOCK)
    if (seekPartialComplete && blk >= seekPartialBlock && blk <= seekPartialEndBlock) {
      off = blkEnd
      continue
    }
    if (isBlockCompleteInRust(blk)) {
      off = blkEnd
      continue
    }
    const valid = blockValidLenInRust(blk)
    if (valid > off - blkStart) {
      off = Math.min(blkEnd, blkStart + valid)
      if (off >= blkEnd) continue
    }
    break
  }
  return off
}

function commitStreamSlice (startOff, u8, isEof, st) {
  let pos = 0
  let cur = startOff
  const startBlk = Math.floor(st.startOff / STREAM_BLOCK)
  while (pos < u8.byteLength && cur < streamLen) {
    if (st.stopAt > 0 && cur >= st.stopAt) {
      st.handOff = true
      break
    }
    const blk = Math.floor(cur / STREAM_BLOCK)
    if (configured && blk > startBlk && (isBlockCompleteInRust(blk) || workerInFlight.has(blk))) {
      st.handOff = true
      break
    }
    const blkStart = blk * STREAM_BLOCK
    const blkEnd = Math.min(streamLen, blkStart + STREAM_BLOCK)
    const blkOff = cur - blkStart
    const maxEnd = st.stopAt > 0 ? Math.min(blkEnd, st.stopAt) : blkEnd
    const take = Math.min(u8.byteLength - pos, maxEnd - cur)
    const slice = (pos === 0 && take === u8.byteLength) ? u8 : u8.subarray(pos, pos + take)
    const nextCur = cur + take
    const blkComplete = nextCur >= blkEnd || (isEof && nextCur >= streamLen)
    if (st.midBlockIdx === blk) {
      if (lastSeekReadStart < 0 || cur < lastSeekReadStart) lastSeekReadStart = cur
      appendPartialInRust(cur, slice)
      if (nextCur > lastSeekReadEnd) lastSeekReadEnd = nextCur
      if (blkComplete) {
        seekPartialBlock = blk
        seekPartialEndBlock = Math.max(seekPartialEndBlock, blk)
        seekPartialComplete = true
        st.midBlockIdx = -1
        if (st.gen === fetchGen) wasm?.pt_cache_set_inflight?.(blk >>> 0, 0)
      }
    } else {
      if (st.activeBlock !== blk) {
        if (st.activeBlock >= 0 && st.gen === fetchGen) {
          wasm?.pt_cache_set_inflight?.(st.activeBlock >>> 0, 0)
        }
        st.activeBlock = blk
        if (st.gen === fetchGen) wasm?.pt_cache_set_inflight?.(blk >>> 0, 1)
      }
      storeChunkInRust(blk, blkOff, slice, blkComplete)
      if (blkComplete) {
        if (st.gen === fetchGen) wasm?.pt_cache_set_inflight?.(blk >>> 0, 0)
        st.activeBlock = -1
      }
    }
    pos += take
    cur = nextCur
    if (st.stopAt > 0 && cur >= st.stopAt) {
      if (!st.boundedStop || pos < u8.byteLength) st.handOff = true
      break
    }
  }
  st.cursor = cur
  st.bytesRead += u8.byteLength
  if (st.needEnd > 0 && st.cursor >= st.needEnd && st.settleReady) st.settleReady(true)
  if (configured && !eof && !bufferedAhead()) schedulePump(0)
  return cur
}

function finishContinuousStream (st) {
  st.wd?.stop()
  st.done = true
  if (st.settleReady) st.settleReady(st.needEnd > 0 && st.cursor >= st.needEnd)
  if (st.activeBlock >= 0 && st.gen === fetchGen && !workerInFlight.has(st.activeBlock)) {
    wasm?.pt_cache_set_inflight?.(st.activeBlock >>> 0, 0)
  }
  if (st.midBlockIdx >= 0 && st.gen === fetchGen && !workerInFlight.has('tail:' + st.midBlockIdx)) {
    wasm?.pt_cache_set_inflight?.(st.midBlockIdx >>> 0, 0)
  }
  if (continuousStream === st) continuousStream = null
}

function cancelReaderSafe (reader) {
  try { reader.cancel() } catch {}
}

function scheduleContinuousReconnect (st, nextCursor, readBytes) {
  if (closed || st.seq !== activeSeq || st.gen !== fetchGen || nextCursor >= streamLen || st.ctl.signal.aborted) return
  if (!configured && nextCursor >= CONTINUOUS_PRECONFIG_CAP_BYTES) return
  const resumeOff = nextUncachedOffset(nextCursor)
  if (resumeOff >= streamLen) return
  const nextRetries = readBytes > 0 ? 0 : st.retryCount + 1
  if (nextRetries > 6) return
  const delay = readBytes > 0 ? 0 : Math.min(800, 80 * (1 << (nextRetries - 1)))
  if (delay === 0) {
    startContinuousStream(resumeOff, { seq: st.seq, retryCount: 0 })
    return
  }
  setTimeout(() => {
    if (!closed && st.seq === activeSeq && st.gen === fetchGen && !continuousStream) {
      startContinuousStream(resumeOff, { seq: st.seq, retryCount: nextRetries })
    }
  }, delay)
}

async function waitContinuousBackpressure (st) {
  while (isContinuousStreamPaused(st)) {
    st.wd?.stop()
    const pauseStart = performance.now()
    await new Promise(resolve => { st.resumeWaiter = resolve })
    st.pausedMs = (st.pausedMs || 0) + Math.max(0, performance.now() - pauseStart)
    netEst.onBackpressurePause()
    if (closed || st.seq !== activeSeq || st.gen !== fetchGen || st.ctl.signal.aborted) return false
    st.wd?.touch()
  }
  return true
}

function shouldHandOffContinuousStream (st) {
  if (st.handOff) return true
  if (!configured || st.cursor <= st.startOff) return false
  const curBlk = Math.floor(st.cursor / STREAM_BLOCK)
  const startBlk = Math.floor(st.startOff / STREAM_BLOCK)
  if (curBlk <= startBlk) return false
  return curBlk < Math.ceil(streamLen / STREAM_BLOCK) && (isBlockCompleteInRust(curBlk) || workerInFlight.has(curBlk))
}

async function drainContinuousReader (st, reader, initialPendingRead) {
  st.reader = reader
  const t0 = performance.now()
  let pending = []
  let pendingLen = 0
  const flush = (isEof) => {
    if (pendingLen === 0 || closed || st.seq !== activeSeq || st.gen !== fetchGen) return
    const chunk = pending.length === 1 ? pending[0] : concatChunks(pending, pendingLen)
    pending = []
    pendingLen = 0
    commitStreamSlice(st.cursor, chunk, isEof, st)
  }
  let pendingRead = initialPendingRead || null
  try {
    while (true) {
      if (!pendingRead && !(await waitContinuousBackpressure(st))) {
        cancelReaderSafe(reader)
        finishContinuousStream(st)
        return
      }
      const res = pendingRead ? await pendingRead : await reader.read()
      pendingRead = null
      if (closed || st.seq !== activeSeq || st.gen !== fetchGen) {
        cancelReaderSafe(reader)
        finishContinuousStream(st)
        return
      }
      if (st.wd?.wasTimedOut() || st.ctl.signal.aborted) {
        flush(false)
        throw new Error('Continuous stream stalled')
      }
      const { done, value } = res
      if (value && value.byteLength > 0) {
        st.wd?.touch()
        netEst.recordBytes(value.byteLength)
        pending.push(value)
        pendingLen += value.byteLength
        const flushThresh = playerPrimed ? (32 * 1024) : STARTUP_CHUNK_FLUSH
        const hitNeedEnd = st.needEnd > 0 && (st.cursor + pendingLen) >= st.needEnd
        if (pendingLen >= flushThresh || hitNeedEnd) flush(false)
        // If parallel ahead workers already own the next block boundary (or mid-tail split reached), hand off with zero duplicate bytes.
        if (pendingLen === 0 && shouldHandOffContinuousStream(st)) {
          const onSplitReached = st.onSplitReached
          cancelReaderSafe(reader)
          finishContinuousStream(st)
          onSplitReached ? onSplitReached() : pumpParallelAheadBlocks(prefetchAnchorBlock)
          return
        }
      }
      if (done) {
        flush(st.cursor + pendingLen >= streamLen)
        break
      }
    }
    recordThroughput(st.bytesRead, Math.max(1, performance.now() - t0 - (st.pausedMs || 0)))
    const nextCursor = st.cursor
    const readBytes = st.bytesRead
    const onSplitReached = st.onSplitReached
    finishContinuousStream(st)
    if (onSplitReached) {
      onSplitReached()
    } else {
      scheduleContinuousReconnect(st, nextCursor, readBytes)
    }
  } catch {
    const resumeFrom = st.cursor
    const wasIntentionalAbort = st.ctl.signal.aborted && !st.wd?.wasTimedOut()
    const nextRetries = st.retryCount + 1
    finishContinuousStream(st)
    if (closed || st.seq !== activeSeq || st.gen !== fetchGen || wasIntentionalAbort || resumeFrom >= streamLen) return
    const delay = netEst.retryDelayMs(nextRetries)
    setTimeout(() => {
      if (!closed && st.seq === activeSeq && st.gen === fetchGen && !continuousStream) {
        startContinuousStream(resumeFrom, { seq: st.seq, retryCount: nextRetries })
      }
    }, delay)
  }
}

function attachContinuousStream (reader, ctl, startCursor, initialPendingRead, seq) {
  abortContinuousStream()
  const startBlk = Math.floor(startCursor / STREAM_BLOCK)
  const startBlkOff = startCursor - startBlk * STREAM_BLOCK
  const midBlockIdx = (startBlkOff > 0 && blockValidLenInRust(startBlk) < startBlkOff) ? startBlk : -1
  let resolveReady = null
  const readyPromise = new Promise(resolve => { resolveReady = resolve })
  const st = {
    startOff: startCursor,
    cursor: startCursor,
    bytesRead: 0,
    ctl,
    reader,
    wd: null,
    seq,
    gen: fetchGen,
    activeBlock: midBlockIdx < 0 ? startBlk : -1,
    midBlockIdx,
    needEnd: 0,
    retryCount: 0,
    resumeWaiter: null,
    settled: true,
    done: false,
    settleReady: (ok) => { if (resolveReady) { const fn = resolveReady; resolveReady = null; fn(ok) } },
    lastProgressAt: performance.now()
  }
  st.settleReady(true)
  continuousStream = st
  if (st.activeBlock >= 0) wasm?.pt_cache_set_inflight?.(st.activeBlock >>> 0, 1)
  if (st.midBlockIdx >= 0) wasm?.pt_cache_set_inflight?.(st.midBlockIdx >>> 0, 1)
  st.wd = armStallWatchdog(ctl, st, netEst.stallTimeoutMs(st.retryCount, true), 0)
  drainContinuousReader(st, reader, initialPendingRead)
  return { readyPromise, startOff: startCursor, isReady: () => st.settled, isDone: () => st.done, state: st }
}

function startContinuousStream (rawStartOff, opts = {}) {
  const seq = opts.seq ?? activeSeq
  const startOff = opts.exact ? Math.max(0, Math.min(streamLen, Math.floor(rawStartOff))) : nextUncachedOffset(rawStartOff)
  if (closed || !streamUrl || streamLen <= 0 || startOff >= streamLen) {
    try { opts.preFetch?.ctl?.abort?.() } catch {}
    return { readyPromise: Promise.resolve(true), startOff, isReady: () => true, isDone: () => true, state: null }
  }
  abortContinuousStream()
  const gen = fetchGen
  const startBlk = Math.floor(startOff / STREAM_BLOCK)
  const startBlkOff = startOff - startBlk * STREAM_BLOCK
  const midBlockIdx = (startBlkOff > 0 && blockValidLenInRust(startBlk) < startBlkOff) ? startBlk : -1
  let resolveReady = null
  const readyPromise = new Promise(resolve => { resolveReady = resolve })
  const needEnd = opts.needEnd ? Math.min(streamLen, opts.needEnd) : 0
  const blkEnd = Math.min(streamLen, (startBlk + 1) * STREAM_BLOCK)
  const stripeMidTail = Boolean(opts.exact && needEnd > 0 && midBlockIdx >= 0 && (blkEnd - startOff) > (2 * SEEK_STRIPE_BYTES))
  const splitOff = stripeMidTail ? Math.min(blkEnd, startOff + SEEK_STRIPE_BYTES) : 0
  const preFetch = opts.preFetch
  const usePreFetch = Boolean(
    preFetch &&
    preFetch.responsePromise &&
    preFetch.ctl &&
    !preFetch.ctl.signal.aborted &&
    preFetch.startOff === startOff &&
    (preFetch.splitOff || 0) === splitOff
  )
  if (preFetch && !usePreFetch) {
    try { preFetch.ctl?.abort?.() } catch {}
  }
  const ctl = usePreFetch ? preFetch.ctl : new AbortController()
  noteViewerRead(startOff)
  const st = {
    startOff,
    cursor: startOff,
    bytesRead: 0,
    ctl,
    reader: null,
    wd: null,
    seq,
    gen,
    activeBlock: midBlockIdx < 0 ? startBlk : -1,
    midBlockIdx,
    needEnd,
    retryCount: opts.retryCount || 0,
    resumeWaiter: null,
    settled: needEnd === 0,
    done: false,
    stopAt: splitOff,
    boundedStop: Boolean(stripeMidTail && splitOff > startOff),
    onSplitReached: null,
    settleReady: (ok) => {
      if (!st.settled || resolveReady) {
        st.settled = true
        if (resolveReady) {
          const fn = resolveReady
          resolveReady = null
          fn(ok)
        }
      }
    },
    lastProgressAt: performance.now()
  }
  if (needEnd === 0) st.settleReady(true)
  continuousStream = st
  if (st.activeBlock >= 0) wasm?.pt_cache_set_inflight?.(st.activeBlock >>> 0, 1)
  if (st.midBlockIdx >= 0) wasm?.pt_cache_set_inflight?.(st.midBlockIdx >>> 0, 1)
  st.wd = armStallWatchdog(ctl, st, netEst.stallTimeoutMs(st.retryCount, true), 0)
  const reqT0 = usePreFetch ? (preFetch.startedAt || performance.now()) : performance.now()
  const rangeHeader = (stripeMidTail && splitOff > startOff)
    ? ('bytes=' + startOff + '-' + (splitOff - 1))
    : ('bytes=' + startOff + '-')
  const reqPromise = usePreFetch
    ? preFetch.responsePromise
    : fetch(streamUrl, {
        headers: { Range: rangeHeader },
        priority: 'high',
        signal: ctl.signal
      })
  if (stripeMidTail && splitOff < blkEnd) {
    startStripedMidTail(midBlockIdx, splitOff, blkEnd, seq, gen, st)
  }
  reqPromise.then(async r => {
    if (closed || seq !== activeSeq || gen !== fetchGen) { finishContinuousStream(st); return }
    if (!r || (!r.ok && r.status !== 206)) throw new Error('Stream HTTP ' + (r?.status || 0))
    netEst.recordTtfb(performance.now() - reqT0)
    st.wd?.touch()
    if (r.body && typeof r.body.getReader === 'function') {
      await drainContinuousReader(st, r.body.getReader(), null)
    } else {
      const ab = await r.arrayBuffer()
      st.wd?.touch()
      if (!closed && seq === activeSeq && gen === fetchGen && ab && ab.byteLength > 0) {
        const u8 = new Uint8Array(ab)
        commitStreamSlice(st.cursor, u8, st.cursor + u8.byteLength >= streamLen, st)
      }
      const onSplitReached = st.onSplitReached
      finishContinuousStream(st)
      onSplitReached?.()
    }
  }).catch(() => {
    const resumeFrom = st.cursor
    const wasIntentionalAbort = ctl.signal.aborted && !st.wd?.wasTimedOut()
    const nextRetries = st.retryCount + 1
    if (st.onSplitReached && st.midBlockIdx >= 0) {
      const tailKey = 'tail:' + st.midBlockIdx
      const tailEntry = workerInFlight.get(tailKey)
      if (tailEntry) {
        cancelInFlightEntry(tailEntry)
        workerInFlight.delete(tailKey)
      }
    }
    finishContinuousStream(st)
    if (closed || seq !== activeSeq || gen !== fetchGen || wasIntentionalAbort || resumeFrom >= streamLen) return
    const delay = netEst.retryDelayMs(nextRetries)
    setTimeout(() => {
      if (!closed && seq === activeSeq && gen === fetchGen && !continuousStream) {
        startContinuousStream(resumeFrom, { seq, retryCount: nextRetries })
      }
    }, delay)
  })
  return { readyPromise, startOff, isReady: () => st.settled, isDone: () => st.done, state: st }
}

function ensureContinuousStreamAt (anchorBlock) {
  const anchorOff = Math.max(0, anchorBlock * STREAM_BLOCK)
  if (anchorOff > lastReadOff) lastReadOff = anchorOff
  abortStaleWorkerPrefetch(anchorBlock)
  resumeContinuousStream()
  const st = continuousStream
  if (st && !st.done && !st.ctl.signal.aborted) {
    if (st.activeBlock >= 0) wasm?.pt_cache_set_inflight?.(st.activeBlock >>> 0, 1)
    if (st.midBlockIdx >= 0) wasm?.pt_cache_set_inflight?.(st.midBlockIdx >>> 0, 1)
    const stBlock = Math.floor(st.startOff / STREAM_BLOCK)
    if ((anchorOff >= st.startOff || anchorBlock === stBlock) && anchorOff <= st.cursor + 4 * STREAM_BLOCK) return
  }
  const targetOff = nextUncachedOffset(anchorOff)
  if (targetOff < streamLen) {
    const targetBlk = Math.floor(targetOff / STREAM_BLOCK)
    if (workerInFlight.has(targetBlk) || workerInFlight.has('tail:' + targetBlk) || isBlockCoveredByActiveTail(targetBlk)) return
    startContinuousStream(targetOff, { seq: activeSeq })
  }
}

function cancelInFlightEntry (entry) {
  if (!entry) return
  entry.wd?.stop?.()
  if (entry.readers) {
    for (const r of entry.readers) { try { r?.cancel?.().catch?.(() => {}) } catch {} }
  }
  try { entry.reader?.cancel?.().catch?.(() => {}) } catch {}
  if (entry.ctls) {
    for (const c of entry.ctls) { try { c.abort() } catch {} }
  }
  try { entry.ctl?.abort?.() } catch {}
}

function countActiveWorkerSockets () {
  let n = 0
  for (const entry of workerInFlight.values()) {
    n += typeof entry.activeSockets === 'number' ? Math.max(0, entry.activeSockets) : 1
  }
  return n
}

function startStripedMidTail (midBlockIdx, splitOff, blkEnd, seq, gen, st) {
  const key = 'tail:' + midBlockIdx
  if (closed || !streamUrl || splitOff >= blkEnd || workerInFlight.has(key)) return
  const ranges = []
  for (let s = splitOff; s < blkEnd; s += SEEK_STRIPE_BYTES) {
    ranges.push({ start: s, end: Math.min(blkEnd - 1, s + SEEK_STRIPE_BYTES - 1) })
  }
  if (ranges.length === 0) return
  const ctls = ranges.map(() => new AbortController())
  const entry = { idx: midBlockIdx, endBlk: midBlockIdx, isTail: true, striped: true, activeSockets: ranges.length, startOff: splitOff, endOff: blkEnd, ctl: ctls[0], ctls, readers: [], startedAt: performance.now(), lastProgressAt: performance.now(), isPriority: true }
  workerInFlight.set(key, entry)
  wasm?.pt_cache_set_inflight?.(midBlockIdx >>> 0, 1)
  const bufs = new Array(ranges.length).fill(null)
  let nextCommit = 0
  let headReady = false
  let finished = false
  const cleanup = () => {
    if (finished) return
    finished = true
    if (workerInFlight.get(key) === entry) workerInFlight.delete(key)
    if (gen === fetchGen && !workerInFlight.has(midBlockIdx)) wasm?.pt_cache_set_inflight?.(midBlockIdx >>> 0, 0)
  }
  const commitReady = () => {
    if (finished || !headReady || closed || seq !== activeSeq || gen !== fetchGen) return
    let committedAny = false
    while (nextCommit < ranges.length && bufs[nextCommit]) {
      const seg = bufs[nextCommit]
      const rStart = ranges[nextCommit].start
      bufs[nextCommit] = null
      if (lastSeekReadStart < 0 || rStart < lastSeekReadStart) lastSeekReadStart = rStart
      appendPartialInRust(rStart, seg)
      const rEnd = rStart + seg.byteLength
      if (rEnd > lastSeekReadEnd) lastSeekReadEnd = rEnd
      nextCommit++
      committedAny = true
    }
    if (nextCommit >= ranges.length) {
      seekPartialBlock = midBlockIdx
      seekPartialEndBlock = Math.max(seekPartialEndBlock, midBlockIdx)
      seekPartialComplete = true
      cleanup()
      if (configured && !eof && !bufferedAhead()) schedulePump(0)
      pumpParallelAheadBlocks(prefetchAnchorBlock)
    } else if (committedAny && configured && !eof && !bufferedAhead()) {
      schedulePump(0)
    }
  }
  st.onSplitReached = () => { headReady = true; commitReady() }
  const fail = (err) => {
    if (finished) return
    cancelInFlightEntry(entry)
    cleanup()
    if (!closed && seq === activeSeq && gen === fetchGen && !err?.__aborted) {
      pumpWorkerPrefetch(prefetchAnchorBlock)
    }
  }
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]
    const ctl = ctls[i]
    const reqT0 = performance.now()
    fetch(streamUrl, { headers: { Range: 'bytes=' + r.start + '-' + r.end }, priority: 'high', signal: ctl.signal })
      .then(res => {
        if (closed || seq !== activeSeq || gen !== fetchGen || finished) return null
        if (!res || (!res.ok && res.status !== 206)) throw new Error('Mid-tail HTTP ' + (res?.status || 0))
        netEst.recordTtfb(performance.now() - reqT0)
        return res.arrayBuffer()
      })
      .then(ab => {
        if (!ab || closed || seq !== activeSeq || gen !== fetchGen || finished) return
        netEst.recordBytes(ab.byteLength)
        entry.activeSockets = Math.max(0, (entry.activeSockets || 1) - 1)
        bufs[i] = new Uint8Array(ab)
        commitReady()
        if (!finished && configured && !eof) pumpParallelAheadBlocks(prefetchAnchorBlock)
      })
      .catch(() => {
        fail({ __aborted: ctl.signal.aborted })
      })
  }
}

function startStripedWorkerBlockFetch (idx) {
  if (closed || !streamUrl || streamLen <= 0 || workerInFlight.has(idx)) return false
  const start = idx * STREAM_BLOCK
  if (start >= streamLen) return false
  const expectedLen = Math.min(STREAM_BLOCK, streamLen - start)
  if (expectedLen < 1024 * 1024 || blockValidLenInRust(idx) > 0 || !wasm?.pt_cache_alloc_chunk || !wasm?.pt_cache_commit_chunk) {
    return false
  }
  const stripeLen = Math.ceil(expectedLen / SEEK_STRIPE_CONCURRENCY)
  const ranges = []
  for (let off = 0; off < expectedLen; off += stripeLen) {
    const len = Math.min(stripeLen, expectedLen - off)
    ranges.push({ off, start: start + off, end: start + off + len - 1, len })
  }
  if (ranges.length < 2) return false
  const seq = activeSeq
  const gen = fetchGen
  const ctls = ranges.map(() => new AbortController())
  noteViewerRead(start)
  const entry = { idx, ctl: ctls[0], ctls, readers: [], reader: null, striped: true, activeSockets: ranges.length, startedAt: performance.now(), lastProgressAt: performance.now(), isPriority: true }
  workerInFlight.set(idx, entry)
  wasm?.pt_cache_set_inflight?.(idx >>> 0, 1)
  const prevRetries = blockRetryCount.get(idx) || 0
  const wd = armStallWatchdog(
    ctls[0],
    entry,
    netEst.stallTimeoutMs(prevRetries, true),
    netEst.maxBlockTimeoutMs(expectedLen, prevRetries, true)
  )
  entry.wd = wd
  const t0 = performance.now()
  const bufs = new Array(ranges.length).fill(null)
  let nextCommit = 1
  let stripe0Done = false
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    wd.stop()
    if (workerInFlight.get(idx) === entry) workerInFlight.delete(idx)
    if (gen === fetchGen && !workerInFlight.has('tail:' + idx)) wasm?.pt_cache_set_inflight?.(idx >>> 0, 0)
  }
  const commitReady = () => {
    if (finished || !stripe0Done || closed || seq !== activeSeq || gen !== fetchGen) return
    let committedAny = false
    while (nextCommit < ranges.length && bufs[nextCommit]) {
      const seg = bufs[nextCommit]
      const off = ranges[nextCommit].off
      const isLast = nextCommit === ranges.length - 1
      bufs[nextCommit] = null
      storeChunkInRust(idx, off, seg, isLast)
      nextCommit++
      committedAny = true
    }
    if (nextCommit >= ranges.length) {
      blockRetryCount.delete(idx)
      recordThroughput(expectedLen, performance.now() - t0)
      onFetchHealthy()
      finish()
      if (configured && !eof && !bufferedAhead()) schedulePump(0)
      pumpWorkerPrefetch(prefetchAnchorBlock)
    } else if (committedAny && configured && !eof && !bufferedAhead()) {
      schedulePump(0)
    }
  }
  const failStripe = (aborted) => {
    if (finished) return
    cancelInFlightEntry(entry)
    finish()
    if (closed || seq !== activeSeq || gen !== fetchGen) return
    if (aborted && !wd.wasTimedOut()) return
    const retries = (blockRetryCount.get(idx) || 0) + 1
    blockRetryCount.set(idx, retries)
    // Never permanently abandon a block inside the active playback window; after 2 striped retries
    // fall back to a single resumable Range fetch so brownouts are not amplified across 4 sockets.
    const delay = netEst.retryDelayMs(retries)
    setTimeout(() => {
      if (closed || seq !== activeSeq || gen !== fetchGen) return
      if (idx < prefetchAnchorBlock || idx > prefetchAnchorBlock + WORKER_LOOKAHEAD_BLOCKS) return
      if (retries >= 2) startWorkerBlockFetch(idx, true)
      else pumpWorkerPrefetch(prefetchAnchorBlock)
    }, delay)
  }
  // Stripe 0 streams progressively into Rust cache so WASM can decode immediately while stripes 1..N finish.
  const r0 = ranges[0]
  fetch(streamUrl, { headers: { Range: 'bytes=' + r0.start + '-' + r0.end }, priority: 'high', signal: ctls[0].signal })
    .then(async res => {
      if (closed || seq !== activeSeq || gen !== fetchGen || finished) return
      if (!res || (!res.ok && res.status !== 206)) throw new Error('Stripe0 HTTP ' + (res?.status || 0))
      netEst.recordTtfb(performance.now() - t0)
      wd.touch()
      let written = 0
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader()
        entry.reader = reader
        entry.readers.push(reader)
        let pending = []
        let pendingLen = 0
        const flush0 = () => {
          if (pendingLen === 0 || closed || seq !== activeSeq || gen !== fetchGen || finished) return
          const chunk = pending.length === 1 ? pending[0] : concatChunks(pending, pendingLen)
          pending = []
          pendingLen = 0
          const take = Math.min(chunk.byteLength, r0.len - written)
          if (take > 0) {
            storeChunkInRust(idx, written, take === chunk.byteLength ? chunk : chunk.subarray(0, take), false)
            written += take
          }
          if (configured && !eof && !bufferedAhead()) schedulePump(0)
        }
        while (true) {
          const { done, value } = await reader.read()
          if (closed || seq !== activeSeq || gen !== fetchGen || finished) { try { reader.cancel() } catch {} return }
          if (wd.wasTimedOut() || ctls[0].signal.aborted) { flush0(); throw new Error('Stripe0 stalled') }
          if (value && value.byteLength > 0) {
            wd.touch()
            netEst.recordBytes(value.byteLength)
            pending.push(value)
            pendingLen += value.byteLength
            if (pendingLen >= STARTUP_CHUNK_FLUSH) flush0()
          }
          if (done) { flush0(); break }
        }
      } else {
        const ab = await res.arrayBuffer()
        wd.touch()
        if (!closed && seq === activeSeq && gen === fetchGen && !finished && ab.byteLength > 0) {
          const u8 = new Uint8Array(ab)
          const take = Math.min(u8.byteLength, r0.len)
          storeChunkInRust(idx, 0, take === u8.byteLength ? u8 : u8.subarray(0, take), false)
          written = take
        }
      }
      if (written < r0.len) throw new Error('Stripe0 incomplete')
      entry.activeSockets = Math.max(0, (entry.activeSockets || 1) - 1)
      stripe0Done = true
      commitReady()
      if (!finished && configured && !eof) pumpParallelAheadBlocks(prefetchAnchorBlock)
    })
    .catch(() => failStripe(ctls[0].signal.aborted))

  for (let i = 1; i < ranges.length; i++) {
    const ri = ranges[i]
    const ctl = ctls[i]
    fetch(streamUrl, { headers: { Range: 'bytes=' + ri.start + '-' + ri.end }, priority: 'high', signal: ctl.signal })
      .then(res => {
        if (closed || seq !== activeSeq || gen !== fetchGen || finished) return null
        if (!res || (!res.ok && res.status !== 206)) throw new Error('Stripe HTTP ' + (res?.status || 0))
        wd.touch()
        return res.arrayBuffer()
      })
      .then(ab => {
        if (!ab || closed || seq !== activeSeq || gen !== fetchGen || finished) return
        if (ab.byteLength < ri.len) throw new Error('Stripe incomplete')
        wd.touch()
        netEst.recordBytes(ab.byteLength)
        entry.activeSockets = Math.max(0, (entry.activeSockets || 1) - 1)
        bufs[i] = ab.byteLength === ri.len ? new Uint8Array(ab) : new Uint8Array(ab, 0, ri.len)
        commitReady()
        if (!finished && configured && !eof) pumpParallelAheadBlocks(prefetchAnchorBlock)
      })
      .catch(() => failStripe(ctl.signal.aborted))
  }
  return true
}

function pumpParallelAheadBlocks (anchorBlock) {
  if (closed || eof || !configured || !streamUrl || streamLen <= 2 * STREAM_BLOCK || !wasm) return
  const anchor = Math.max(0, anchorBlock)
  abortStaleWorkerPrefetch(anchor)
  const totalBlocks = Math.ceil(streamLen / STREAM_BLOCK)
  const endBlock = Math.min(totalBlocks, anchor + PARALLEL_LOOKAHEAD_BLOCKS + 1)
  const st = continuousStream
  const streamActiveBlk = (st && !st.done && !st.ctl.signal.aborted) ? st.activeBlock : -1
  const streamMidBlk = (st && !st.done && !st.ctl.signal.aborted) ? st.midBlockIdx : -1
  const streamActive = Boolean(st && !st.done && !st.ctl.signal.aborted)
  const maxConc = anchor > 0
    ? (streamActive ? ((!playerPrimed || mseBufferedAheadSec < 6.0) ? PARALLEL_AHEAD_CONCURRENCY : (PARALLEL_AHEAD_CONCURRENCY - 1)) : (PARALLEL_AHEAD_CONCURRENCY + 1))
    : PARALLEL_AHEAD_CONCURRENCY
  let launchedFirst = false
  for (let idx = anchor; idx < endBlock; idx++) {
    if (countActiveWorkerSockets() >= maxConc) break
    if (idx === streamActiveBlk || idx === streamMidBlk) continue
    if (seekPartialComplete && idx >= seekPartialBlock && idx <= seekPartialEndBlock) continue
    if (isBlockCompleteInRust(idx) || workerInFlight.has(idx) || workerInFlight.has('tail:' + idx) || isBlockCoveredByActiveTail(idx)) continue
    if (!playerPrimed && anchor > 0 && idx <= anchor + 1 && workerInFlight.size === 0 && startStripedWorkerBlockFetch(idx)) {
      return
    }
    startWorkerBlockFetch(idx, !launchedFirst)
    launchedFirst = true
  }
}

function abortWorkerPrefetch () {
  fetchGen++
  landingReads = []
  const hadStream = abortContinuousStream()
  const hadAny = hadStream || workerInFlight.size > 0
  if (hadAny) pendingAbortFlush = true
  for (const entry of workerInFlight.values()) {
    cancelInFlightEntry(entry)
  }
  workerInFlight.clear()
  blockRetryCount.clear()
  wasm?.pt_cache_clear_inflight?.()
  return hadAny
}

function abortStaleWorkerPrefetch (anchor) {
  const maxKeep = anchor + WORKER_LOOKAHEAD_BLOCKS
  for (const [key, entry] of workerInFlight.entries()) {
    const idx = entry.idx
    if (idx < anchor || idx > maxKeep) {
      cancelInFlightEntry(entry)
      workerInFlight.delete(key)
      wasm?.pt_cache_set_inflight?.(idx >>> 0, 0)
    }
  }
}

function blockStateInRust (idx) {
  if (!wasm || !wasm.pt_cache_block_state) return 0
  return wasm.pt_cache_block_state(idx >>> 0) >>> 0
}

function isBlockCompleteInRust (idx) {
  return (blockStateInRust(idx) & 0x80000000) !== 0
}

function blockValidLenInRust (idx) {
  return blockStateInRust(idx) & 0x7fffffff
}

function storeChunkInRust (idx, writeOff, u8, complete) {
  if (!wasm || !u8 || u8.byteLength === 0) return -1
  if (wasm.pt_cache_alloc_chunk && wasm.pt_cache_commit_chunk) {
    const ptr = wasm.pt_cache_alloc_chunk(idx >>> 0, writeOff >>> 0, u8.byteLength) >>> 0
    if (!ptr) return -1
    new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
    const evicted = wasm.pt_cache_commit_chunk(idx >>> 0, (writeOff + u8.byteLength) >>> 0, complete ? 1 : 0) | 0
    if (evicted >= 0 && !closed && !workerPrefetch) {
      self.postMessage({ type: 'cacheEvict', seq: activeSeq, block: evicted })
    }
    return evicted
  }
  if (complete && writeOff === 0) return storeBlockInRust(idx, u8)
  return -1
}

function appendPartialInRust (start, u8) {
  if (!wasm || !u8 || u8.byteLength === 0) return
  if (wasm.pt_cache_append_partial) {
    const ptr = wasm.pt_alloc(u8.byteLength) >>> 0
    if (!ptr) return
    new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
    wasm.pt_cache_append_partial(BigInt(start), ptr, u8.byteLength)
    wasm.pt_free(ptr, u8.byteLength)
  } else {
    storePartialInRust(start, u8)
  }
}

function recordThroughput (bytes, elapsedMs) {
  netEst.recordTransfer(bytes, elapsedMs)
  syncNetBpsToRust()
}

function onFetchHealthy () {
  if (blockRetryCount.size > 0) blockRetryCount.clear()
}

function storeTailInRust (start, u8) {
  if (!wasm || !u8 || u8.byteLength === 0) return
  if (wasm.pt_cache_alloc_tail && wasm.pt_cache_commit_tail) {
    const allocFn = wasm.pt_cache_alloc_tail
    const commitFn = wasm.pt_cache_commit_tail
    let ptr = 0
    if (allocFn.length >= 2) ptr = allocFn(BigInt(start), u8.byteLength) >>> 0
    else ptr = allocFn(u8.byteLength) >>> 0
    if (ptr) {
      new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
      if (commitFn.length >= 2) commitFn(BigInt(start), u8.byteLength)
      else if (commitFn.length === 1) commitFn(u8.byteLength)
      else commitFn()
      return
    }
  }
  if (wasm.pt_cache_put_tail) {
    const ptr = wasm.pt_alloc(u8.byteLength) >>> 0
    if (!ptr) return
    new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
    wasm.pt_cache_put_tail(BigInt(start), ptr, u8.byteLength)
    wasm.pt_free(ptr, u8.byteLength)
  } else {
    storePartialInRust(start, u8)
  }
}

function isBlockCoveredByActiveTail (idx) {
  for (const entry of workerInFlight.values()) {
    if (entry.isTail && idx >= entry.idx && idx <= (entry.endBlk ?? entry.idx)) return true
  }
  return false
}

function hasActiveTailInFlight () {
  for (const entry of workerInFlight.values()) {
    if (entry.isTail) return true
  }
  return false
}

function isOffsetCoveredByActiveTail (off) {
  for (const entry of workerInFlight.values()) {
    if (!entry.isTail) continue
    if (typeof entry.startOff === 'number' && typeof entry.endOff === 'number') {
      if (off >= entry.startOff && off < entry.endOff) return true
    } else {
      const idx = Math.floor(off / STREAM_BLOCK)
      if (idx >= entry.idx && idx <= (entry.endBlk ?? entry.idx)) return true
    }
  }
  return false
}

function workerDesiredConcurrency (firstIncomplete, anchor) {
  const mediaBps = netEst.mediaBytesPerSec()
  const sockBps = ewmaBytesPerSec > 0 ? ewmaBytesPerSec : netEst.socketBps
  // Scale concurrency from physical demand (media bitrate) vs measured per-socket throughput.
  const highDemand = mediaBps >= 3_000_000
  if (workerInFlight.has('tail:' + anchor) || isBlockCoveredByActiveTail(anchor) || hasActiveTailInFlight()) {
    return (highDemand || (playerPrimed && mseBufferedAheadSec < 6.0)) ? 4 : 3
  }
  const firstValid = blockValidLenInRust(firstIncomplete)
  if (!playerPrimed && firstIncomplete <= anchor + 1 && firstValid < 256 * 1024) {
    return 1
  }
  if (!playerPrimed) {
    if (sockBps > 0 && mediaBps > 0) {
      return Math.max(3, Math.min(4, Math.ceil((mediaBps * 2.5) / sockBps)))
    }
    return highDemand ? 4 : 3
  }
  // Briefly yield bandwidth to background MKV Cues or active hover seek prewarm once >= 3 s is buffered.
  if ((deferredTailPromise || (seekPrewarm && !seekPrewarm.ready)) && mseBufferedAheadSec >= 3.0) return 1
  if (deferredTailPromise && mseBufferedAheadSec >= 2.0) return 2
  const tightLink = sockBps > 0 && (sockBps * 2 < Math.max(mediaBps * 2.5, 4_000_000))
  if (mseBufferedAheadSec < 6.0 || tightLink) return 4
  return 3
}

function armStallWatchdog (ctl, entry, stallMs, maxTotalMs = 0) {
  let timer = 0
  let totalTimer = 0
  let timedOut = false
  const trigger = () => {
    timedOut = true
    try { ctl.abort() } catch {}
    try { entry.reader?.cancel?.().catch?.(() => {}) } catch {}
  }
  const touch = () => {
    entry.lastProgressAt = performance.now()
    clearTimeout(timer)
    timer = setTimeout(trigger, stallMs)
  }
  if (maxTotalMs > 0) totalTimer = setTimeout(trigger, maxTotalMs)
  const stop = () => { clearTimeout(timer); clearTimeout(totalTimer) }
  touch()
  return { touch, stop, wasTimedOut: () => timedOut }
}

function startWorkerTailFetch (idx, tailStart, blockEnd) {
  const key = 'tail:' + idx
  if (closed || !streamUrl || tailStart >= blockEnd || workerInFlight.has(key)) return
  const seq = activeSeq
  const gen = fetchGen
  const ctl = new AbortController()
  noteViewerRead(tailStart)
  const entry = { idx, endBlk: idx, startOff: tailStart, endOff: blockEnd, isTail: true, ctl, reader: null, startedAt: performance.now(), lastProgressAt: performance.now(), isPriority: true }
  workerInFlight.set(key, entry)
  wasm?.pt_cache_set_inflight?.(idx >>> 0, 1)
  const prevRetries = blockRetryCount.get(key) || 0
  const wd = armStallWatchdog(
    ctl,
    entry,
    netEst.stallTimeoutMs(prevRetries, true),
    netEst.maxBlockTimeoutMs(blockEnd - tailStart, prevRetries, true)
  )
  const reqT0 = performance.now()
  const finish = () => {
    wd.stop()
    if (workerInFlight.get(key) === entry) workerInFlight.delete(key)
    if (gen === fetchGen && !workerInFlight.has(idx)) wasm?.pt_cache_set_inflight?.(idx >>> 0, 0)
  }
  let cursor = tailStart
  fetch(streamUrl, {
    headers: { Range: 'bytes=' + tailStart + '-' + (blockEnd - 1) },
    priority: 'high',
    signal: ctl.signal
  }).then(async r => {
    if (closed || seq !== activeSeq || gen !== fetchGen) { finish(); return }
    if (!r || (!r.ok && r.status !== 206)) throw new Error('Tail HTTP ' + (r?.status || 0))
    netEst.recordTtfb(performance.now() - reqT0)
    wd.touch()
    const t0 = performance.now()
    let total = 0
    if (r.body && typeof r.body.getReader === 'function') {
      const reader = r.body.getReader()
      entry.reader = reader
      let pending = []
      let pendingLen = 0
      const flush = () => {
        if (pendingLen === 0 || closed || seq !== activeSeq || gen !== fetchGen) return
        const chunk = pending.length === 1 ? pending[0] : concatChunks(pending, pendingLen)
        pending = []
        pendingLen = 0
        appendPartialInRust(cursor, chunk)
        cursor += chunk.byteLength
        total += chunk.byteLength
        if (configured && !eof && !bufferedAhead()) schedulePump(0)
      }
      while (true) {
        const { done, value } = await reader.read()
        if (closed || seq !== activeSeq || gen !== fetchGen) { try { reader.cancel() } catch {} break }
        if (wd.wasTimedOut() || ctl.signal.aborted) { flush(); throw new Error('Tail stalled') }
        if (value && value.byteLength > 0) {
          wd.touch()
          netEst.recordBytes(value.byteLength)
          pending.push(value)
          pendingLen += value.byteLength
          if (pendingLen >= 32 * 1024) flush()
        }
        if (done) { flush(); break }
      }
    } else {
      const ab = await r.arrayBuffer()
      wd.touch()
      if (!closed && seq === activeSeq && gen === fetchGen && ab.byteLength > 0) {
        const u8 = new Uint8Array(ab)
        appendPartialInRust(cursor, u8)
        cursor += u8.byteLength
        total = u8.byteLength
      }
    }
    if (closed || seq !== activeSeq || gen !== fetchGen) { finish(); return }
    if (wd.wasTimedOut() || ctl.signal.aborted || cursor < blockEnd) throw new Error('Tail incomplete')
    blockRetryCount.delete(key)
    recordThroughput(total, performance.now() - t0)
    onFetchHealthy()
    if (cursor >= blockEnd) {
      seekPartialBlock = idx
      seekPartialEndBlock = idx
      seekPartialComplete = true
    }
    finish()
    if (configured && !eof && !bufferedAhead()) schedulePump(0)
    pumpWorkerPrefetch(prefetchAnchorBlock)
  }).catch(() => {
    finish()
    if (closed || seq !== activeSeq || gen !== fetchGen || cursor >= blockEnd) return
    if (ctl.signal.aborted && !wd.wasTimedOut()) return
    const retries = (blockRetryCount.get(key) || 0) + 1
    blockRetryCount.set(key, retries)
    const delay = netEst.retryDelayMs(retries)
    setTimeout(() => {
      if (!closed && seq === activeSeq && gen === fetchGen && cursor < blockEnd && idx >= prefetchAnchorBlock) {
        startWorkerTailFetch(idx, cursor, blockEnd)
      }
    }, delay)
  })
}

function startSeekBurst (clusterOff, needEnd, seq) {
  const burstEnd = Math.min(streamLen, Math.ceil((clusterOff + STREAM_BLOCK) / STREAM_BLOCK) * STREAM_BLOCK)
  const startBlk = Math.floor(clusterOff / STREAM_BLOCK)
  const endBlk = Math.max(startBlk, Math.floor((burstEnd - 1) / STREAM_BLOCK))
  const key = 'tail:' + startBlk
  const gen = fetchGen
  const ctl = new AbortController()
  noteViewerRead(clusterOff)
  const entry = { idx: startBlk, endBlk, startOff: clusterOff, endOff: burstEnd, isTail: true, ctl, reader: null, startedAt: performance.now(), lastProgressAt: performance.now(), isPriority: true }
  workerInFlight.set(key, entry)
  for (let b = startBlk; b <= endBlk; b++) wasm?.pt_cache_set_inflight?.(b >>> 0, 1)
  const wd = armStallWatchdog(
    ctl,
    entry,
    netEst.stallTimeoutMs(0, true),
    netEst.maxBlockTimeoutMs(burstEnd - clusterOff, 0, true)
  )

  let resolveReady = null
  let resolved = false
  let doneFlag = false
  const readyPromise = new Promise(resolve => { resolveReady = resolve })
  const settleReady = (ok) => {
    if (resolved) return
    resolved = true
    resolveReady(ok)
  }
  const finish = () => {
    wd.stop()
    doneFlag = true
    if (workerInFlight.get(key) === entry) workerInFlight.delete(key)
    if (gen === fetchGen) {
      for (let b = startBlk; b <= endBlk; b++) {
        if (!workerInFlight.has(b)) wasm?.pt_cache_set_inflight?.(b >>> 0, 0)
      }
    }
    settleReady(false)
  }

  let cursor = clusterOff
  let total = 0
  let lookaheadStarted = false
  lastSeekReadStart = clusterOff
  lastSeekReadEnd = clusterOff

  const commitBurstSlice = (chunk) => {
    if (closed || seq !== activeSeq || gen !== fetchGen) return
    const chunkEnd = cursor + chunk.byteLength
    if (chunkEnd > lastSeekReadEnd) {
      const skip = Math.max(0, lastSeekReadEnd - cursor)
      appendPartialInRust(cursor + skip, skip > 0 ? chunk.subarray(skip) : chunk)
      lastSeekReadEnd = chunkEnd
    }
    cursor = chunkEnd
    total += chunk.byteLength
    if (cursor >= needEnd) settleReady(true)
    if (configured && !eof && !bufferedAhead()) schedulePump(0)
    const lookaheadThreshold = netEst.mediaBytesPerSec() >= 3_000_000 ? 64 * 1024 : 256 * 1024
    if (!lookaheadStarted && total >= lookaheadThreshold && !closed && seq === activeSeq && gen === fetchGen) {
      lookaheadStarted = true
      pumpWorkerPrefetch(endBlk + 1)
    }
  }

  const drainBurstReader = async (reader) => {
    entry.reader = reader
    let pending = []
    let pendingLen = 0
    const flush = () => {
      if (pendingLen === 0 || closed || seq !== activeSeq || gen !== fetchGen) return
      const chunk = pending.length === 1 ? pending[0] : concatChunks(pending, pendingLen)
      pending = []
      pendingLen = 0
      commitBurstSlice(chunk)
    }
    while (true) {
      const { done, value } = await reader.read()
      if (closed || seq !== activeSeq || gen !== fetchGen) { try { reader.cancel() } catch {} break }
      if (wd.wasTimedOut() || ctl.signal.aborted) { flush(); throw new Error('Seek burst stalled') }
      if (value && value.byteLength > 0) {
        wd.touch()
        pending.push(value)
        pendingLen += value.byteLength
        if (pendingLen >= STARTUP_CHUNK_FLUSH) flush()
      }
      if (done) { flush(); break }
    }
  }

  fetch(streamUrl, {
    headers: { Range: 'bytes=' + clusterOff + '-' + (burstEnd - 1) },
    priority: 'high',
    signal: ctl.signal
  }).then(async r => {
    if (closed || seq !== activeSeq || gen !== fetchGen) { finish(); return }
    if (!r || (!r.ok && r.status !== 206)) throw new Error('Seek burst HTTP ' + (r?.status || 0))
    wd.touch()
    const t0 = performance.now()
    if (r.body && typeof r.body.getReader === 'function') {
      await drainBurstReader(r.body.getReader())
    } else {
      const ab = await r.arrayBuffer()
      wd.touch()
      if (!closed && seq === activeSeq && gen === fetchGen && ab.byteLength > 0) {
        commitBurstSlice(new Uint8Array(ab))
      }
    }
    if (closed || seq !== activeSeq || gen !== fetchGen) { finish(); return }
    if (wd.wasTimedOut() || ctl.signal.aborted || cursor < burstEnd) throw new Error('Seek burst incomplete')
    recordThroughput(total, performance.now() - t0)
    seekPartialBlock = startBlk
    seekPartialEndBlock = endBlk
    seekPartialComplete = true
    finish()
    if (configured && !eof && !bufferedAhead()) schedulePump(0)
    pumpWorkerPrefetch(endBlk + 1)
  }).catch(() => {
    finish()
    if (closed || seq !== activeSeq || gen !== fetchGen || cursor >= burstEnd) return
    if (ctl.signal.aborted && !wd.wasTimedOut()) return
    if (configured && !eof) {
      const remBlk = Math.floor(cursor / STREAM_BLOCK)
      const remEnd = Math.min(streamLen, (remBlk + 1) * STREAM_BLOCK)
      if (cursor < remEnd) startWorkerTailFetch(remBlk, cursor, remEnd)
      pumpWorkerPrefetch(remBlk)
    }
  })

  return { readyPromise, burstEnd, startBlk, endBlk, isDone: () => doneFlag, isReady: () => resolved }
}

function adoptSeekPrewarm (sp, needEnd, seq) {
  seekPrewarm = null
  sp.adopted = true
  const startBlk = Math.floor(sp.start / STREAM_BLOCK)
  const endBlk = Math.max(startBlk, Math.floor((sp.end - 1) / STREAM_BLOCK))
  const key = 'tail:' + startBlk
  const gen = fetchGen
  const entry = { idx: startBlk, endBlk, startOff: sp.start, endOff: sp.end, isTail: true, ctl: sp.ctl, reader: sp.reader, startedAt: performance.now(), lastProgressAt: performance.now(), isPriority: true }
  workerInFlight.set(key, entry)
  for (let b = startBlk; b <= endBlk; b++) wasm?.pt_cache_set_inflight?.(b >>> 0, 1)
  const wd = armStallWatchdog(
    sp.ctl,
    entry,
    netEst.stallTimeoutMs(0, true),
    netEst.maxBlockTimeoutMs(sp.end - sp.start, 0, true)
  )

  let resolveReady = null
  let resolved = false
  let doneFlag = false
  const readyPromise = new Promise(resolve => { resolveReady = resolve })
  const settleReady = (ok) => { if (!resolved) { resolved = true; resolveReady(ok) } }
  let cursor = sp.start
  let total = 0
  let lookaheadStarted = false
  lastSeekReadStart = sp.start
  lastSeekReadEnd = sp.start

  const commitSlice = (chunk) => {
    if (closed || seq !== activeSeq || gen !== fetchGen) return
    wd.touch()
    const chunkEnd = cursor + chunk.byteLength
    if (chunkEnd > lastSeekReadEnd) {
      const skip = Math.max(0, lastSeekReadEnd - cursor)
      appendPartialInRust(cursor + skip, skip > 0 ? chunk.subarray(skip) : chunk)
      lastSeekReadEnd = chunkEnd
    }
    cursor = chunkEnd
    total += chunk.byteLength
    if (cursor >= needEnd) settleReady(true)
    if (configured && !eof && !bufferedAhead()) schedulePump(0)
    const lookaheadThreshold = netEst.mediaBytesPerSec() >= 3_000_000 ? 64 * 1024 : 256 * 1024
    if (!lookaheadStarted && total >= lookaheadThreshold && !closed && seq === activeSeq && gen === fetchGen) {
      lookaheadStarted = true
      pumpWorkerPrefetch(endBlk + 1)
    }
  }

  if (sp.inRustPrewarm && sp.cursor > sp.start) {
    wasm?.pt_cache_promote_prewarm?.()
    cursor = sp.cursor
    lastSeekReadEnd = sp.cursor
    total = sp.cursor - sp.start
    if (cursor >= needEnd) settleReady(true)
  } else if (sp.streamToPartial && sp.cursor > sp.start) {
    cursor = sp.cursor
    lastSeekReadEnd = sp.cursor
    total = sp.cursor - sp.start
    if (cursor >= needEnd) settleReady(true)
  } else if (sp.partsLen > 0) {
    const initU8 = sp.parts.length === 1 ? sp.parts[0] : concatChunks(sp.parts, sp.partsLen)
    sp.parts = []
    sp.partsLen = 0
    commitSlice(initU8)
  }

  const finishAdopted = (ok) => {
    wd.stop()
    doneFlag = true
    if (workerInFlight.get(key) === entry) workerInFlight.delete(key)
    if (gen === fetchGen) {
      for (let b = startBlk; b <= endBlk; b++) {
        if (!workerInFlight.has(b)) wasm?.pt_cache_set_inflight?.(b >>> 0, 0)
      }
    }
    settleReady(ok && cursor >= needEnd)
    if (closed || seq !== activeSeq || gen !== fetchGen) return
    if (cursor >= sp.end) {
      const alignedEnd = Math.floor(sp.end / STREAM_BLOCK) * STREAM_BLOCK
      if (alignedEnd > sp.start) {
        seekPartialBlock = startBlk
        seekPartialEndBlock = Math.max(startBlk, Math.floor((alignedEnd - 1) / STREAM_BLOCK))
        seekPartialComplete = true
      }
    }
    if (configured && !eof) {
      const remBlk = Math.floor(cursor / STREAM_BLOCK)
      const remEnd = Math.min(streamLen, (remBlk + 1) * STREAM_BLOCK)
      if (cursor < remEnd) startWorkerTailFetch(remBlk, cursor, remEnd)
      pumpWorkerPrefetch(remBlk)
      if (!bufferedAhead()) schedulePump(0)
    }
  }

  sp.onChunk = commitSlice
  sp.onDone = finishAdopted
  if (sp.done) finishAdopted(true)
  return { readyPromise, burstEnd: sp.end, startBlk, endBlk, isDone: () => doneFlag, isReady: () => resolved }
}

function applyPromotedSeekPrewarm (sp, promotedEnd) {
  lastSeekReadStart = sp.start
  lastSeekReadEnd = promotedEnd
  const startBlk = Math.floor(sp.start / STREAM_BLOCK)
  const alignedEnd = Math.floor(promotedEnd / STREAM_BLOCK) * STREAM_BLOCK
  if (alignedEnd > sp.start) {
    seekPartialBlock = startBlk
    seekPartialEndBlock = Math.max(startBlk, Math.floor((alignedEnd - 1) / STREAM_BLOCK))
    seekPartialComplete = true
  }
  abortSeekPrewarm(false)
}

async function prepareSeekHintData (clusterOff, relPos, seq, preFetch = null) {
  const dropPreFetch = () => {
    if (preFetch) {
      try { preFetch.ctl?.abort?.() } catch {}
      preFetch = null
    }
  }
  const needEnd = Math.min(streamLen, clusterOff + Math.max(64 * 1024, relPos + 8 * 1024))
  const minStreamReadyEnd = Math.min(streamLen, clusterOff + 64 * 1024)
  if (seekPrewarm && clusterOff >= seekPrewarm.start && clusterOff < seekPrewarm.end) {
    const sp = seekPrewarm
    if (sp.ready) {
      dropPreFetch()
      if (sp.streamToPartial && !sp.inRustPrewarm && (sp.cursor || 0) > sp.start) {
        applyPromotedSeekPrewarm(sp, sp.cursor)
        return { aborted: false, activeBurst: null }
      }
      const prewarmEndRaw = wasm.pt_cache_prewarm_end ? Number(wasm.pt_cache_prewarm_end()) : 0
      if (wasm.pt_cache_promote_prewarm?.() === 1) {
        applyPromotedSeekPrewarm(sp, Math.max(prewarmEndRaw, sp.cursor || 0))
        return { aborted: false, activeBurst: null }
      }
    } else if (!sp.ctl.signal.aborted && (!sp.done || sp.cursor >= minStreamReadyEnd)) {
      dropPreFetch()
      const activeBurst = adoptSeekPrewarm(sp, needEnd, seq)
      const readyOk = activeBurst.isReady() ? true : await activeBurst.readyPromise
      if (closed || seq < latestQueuedSeq) return { aborted: true, activeBurst: null }
      if (readyOk || lastSeekReadEnd >= minStreamReadyEnd) {
        return { aborted: false, activeBurst }
      }
    }
  }
  abortSeekPrewarm(true)
  if (clusterOff >= 0 && clusterOff < streamLen && !isRangeCachedInRust(clusterOff, needEnd)) {
    if (useContinuousStreamMode()) {
      lastReadOff = clusterOff
      const fastNeedEnd = Math.min(streamLen, clusterOff + (relPos > 0 ? 16 * 1024 : 8 * 1024))
      const adoptedPreFetch = preFetch
      preFetch = null
      const activeStream = startContinuousStream(clusterOff, { needEnd: fastNeedEnd, exact: true, seq, preFetch: adoptedPreFetch })
      const startBlk = Math.floor(clusterOff / STREAM_BLOCK)
      const nextBlk = startBlk + 1
      if (
        startBlk > 0 &&
        nextBlk < Math.ceil(streamLen / STREAM_BLOCK) &&
        !workerInFlight.has(nextBlk) &&
        !isBlockCompleteInRust(nextBlk)
      ) {
        if (!workerInFlight.has('tail:' + startBlk)) {
          startStripedWorkerBlockFetch(nextBlk)
        } else {
          // Mid-block striping uses 3 sockets total (1 continuous + 2 stripes); pipeline
          // nextBlk on 1 socket concurrently so 4K GOPs spanning the block boundary never stall.
          startWorkerBlockFetch(nextBlk, true)
        }
      }
      await activeStream.readyPromise
      if (closed || seq < latestQueuedSeq) return { aborted: true, activeBurst: null }
      return { aborted: false, activeBurst: { ...activeStream, isContinuous: true, burstEnd: streamLen, startBlk, endBlk: startBlk } }
    }
    dropPreFetch()
    const activeBurst = startSeekBurst(clusterOff, needEnd, seq)
    await activeBurst.readyPromise
    if (closed || seq < latestQueuedSeq) return { aborted: true, activeBurst: null }
    return { aborted: false, activeBurst }
  }
  dropPreFetch()
  return { aborted: false, activeBurst: null }
}

function concatChunks (parts, totalLen) {
  const out = new Uint8Array(totalLen)
  let off = 0
  for (const p of parts) { out.set(p, off); off += p.byteLength }
  return out
}

function startWorkerBlockFetch (idx, isPriority) {
  if (closed || !streamUrl || streamLen <= 0 || workerInFlight.has(idx)) return
  const start = idx * STREAM_BLOCK
  if (start >= streamLen) return
  const expectedLen = Math.min(STREAM_BLOCK, streamLen - start)
  const existingValid = Math.min(expectedLen, blockValidLenInRust(idx))
  if (existingValid >= expectedLen && isBlockCompleteInRust(idx)) return
  const resumeOff = (wasm?.pt_cache_alloc_chunk && wasm?.pt_cache_commit_chunk && existingValid > 0 && existingValid < expectedLen)
    ? existingValid
    : 0
  const reqStart = start + resumeOff
  const end = start + expectedLen - 1
  const seq = activeSeq
  const gen = fetchGen
  const ctl = new AbortController()
  noteViewerRead(reqStart)
  const entry = { idx, ctl, reader: null, startedAt: performance.now(), lastProgressAt: performance.now(), isPriority }
  workerInFlight.set(idx, entry)
  wasm?.pt_cache_set_inflight?.(idx >>> 0, 1)
  const prevRetries = blockRetryCount.get(idx) || 0
  const stallMs = netEst.stallTimeoutMs(prevRetries, isPriority)
  const maxTotalMs = netEst.maxBlockTimeoutMs(expectedLen - resumeOff, prevRetries, isPriority)
  const wd = armStallWatchdog(ctl, entry, stallMs, maxTotalMs)
  entry.wd = wd
  const reqT0 = performance.now()
  const finish = () => {
    wd.stop()
    if (workerInFlight.get(idx) === entry) workerInFlight.delete(idx)
    if (gen === fetchGen && !workerInFlight.has('tail:' + idx)) wasm?.pt_cache_set_inflight?.(idx >>> 0, 0)
  }
  const init = { headers: { Range: 'bytes=' + reqStart + '-' + end }, signal: ctl.signal }
  if (isPriority) init.priority = 'high'
  fetch(streamUrl, init).then(async r => {
    if (closed || seq !== activeSeq || gen !== fetchGen) { finish(); return }
    if (!r || (!r.ok && r.status !== 206)) throw new Error('Block HTTP ' + (r?.status || 0))
    netEst.recordTtfb(performance.now() - reqT0)
    wd.touch()
    const t0 = performance.now()
    let written = resumeOff
    let fetched = 0
    if (r.body && typeof r.body.getReader === 'function' && wasm?.pt_cache_alloc_chunk && wasm?.pt_cache_commit_chunk) {
      const reader = r.body.getReader()
      entry.reader = reader
      let pending = []
      let pendingLen = 0
      const flush = (complete) => {
        if (closed || seq !== activeSeq || gen !== fetchGen) return
        if (pendingLen > 0) {
          const chunk = pending.length === 1 ? pending[0] : concatChunks(pending, pendingLen)
          pending = []
          pendingLen = 0
          const take = Math.min(chunk.byteLength, expectedLen - written)
          if (take > 0) {
            storeChunkInRust(idx, written, take === chunk.byteLength ? chunk : chunk.subarray(0, take), complete)
            written += take
            fetched += take
          }
          if (idx <= prefetchAnchorBlock + 2 && configured && !eof && !bufferedAhead()) schedulePump(0)
          if (idx <= prefetchAnchorBlock + 1 && written >= 256 * 1024 && workerInFlight.size < 2) {
            pumpWorkerPrefetch(prefetchAnchorBlock)
          }
        } else if (complete && written > 0) {
          // Mark block complete if final read returned done with 0 bytes.
          wasm.pt_cache_alloc_chunk(idx >>> 0, 0, 1)
          wasm.pt_cache_commit_chunk(idx >>> 0, written >>> 0, 1)
        }
      }
      while (true) {
        const { done, value } = await reader.read()
        if (closed || seq !== activeSeq || gen !== fetchGen) { try { reader.cancel() } catch {} break }
        if (wd.wasTimedOut() || ctl.signal.aborted) { flush(false); throw new Error('Block stalled') }
        if (value && value.byteLength > 0) {
          wd.touch()
          netEst.recordBytes(value.byteLength)
          pending.push(value)
          pendingLen += value.byteLength
          const threshold = STREAM_CHUNK_FLUSH
          if (pendingLen >= threshold) flush(false)
        }
        if (done) { flush(written + pendingLen >= expectedLen); break }
      }
    } else {
      const ab = await r.arrayBuffer()
      wd.touch()
      if (!closed && seq === activeSeq && gen === fetchGen && ab.byteLength > 0) {
        netEst.recordBytes(ab.byteLength)
        storeBlockInRust(idx, new Uint8Array(ab))
        written = ab.byteLength
        fetched = ab.byteLength
      }
    }
    if (closed || seq !== activeSeq || gen !== fetchGen) { finish(); return }
    if (wd.wasTimedOut() || ctl.signal.aborted || written < expectedLen) throw new Error('Block incomplete')
    blockRetryCount.delete(idx)
    recordThroughput(fetched, performance.now() - t0)
    onFetchHealthy()
    finish()
    if (configured && !eof && !bufferedAhead()) schedulePump(0)
    pumpWorkerPrefetch(prefetchAnchorBlock)
  }).catch(() => {
    finish()
    if (closed || seq !== activeSeq || gen !== fetchGen) return
    if (ctl.signal.aborted && !wd.wasTimedOut()) return
    const retries = (blockRetryCount.get(idx) || 0) + 1
    blockRetryCount.set(idx, retries)
    // Never permanently abandon blocks inside the active playback window.
    const delay = netEst.retryDelayMs(retries)
    setTimeout(() => {
      if (closed || seq !== activeSeq || gen !== fetchGen) return
      if (idx < prefetchAnchorBlock || idx > prefetchAnchorBlock + WORKER_LOOKAHEAD_BLOCKS) return
      pumpWorkerPrefetch(prefetchAnchorBlock)
    }, delay)
  })
}

function pumpWorkerPrefetch (anchorBlock) {
  if (closed || eof || !streamUrl || streamLen <= 0 || !wasm) return
  if (typeof anchorBlock === 'number' && anchorBlock >= 0) prefetchAnchorBlock = anchorBlock
  const anchor = Math.max(0, prefetchAnchorBlock)
  if (useContinuousStreamMode()) {
    if (anchor === 0 || streamLen <= 2 * STREAM_BLOCK) {
      ensureContinuousStreamAt(anchor)
    } else if (continuousStream && !continuousStream.done && !continuousStream.ctl.signal.aborted) {
      const anchorOff = Math.max(0, anchor * STREAM_BLOCK)
      if (anchorOff > lastReadOff) lastReadOff = anchorOff
      resumeContinuousStream()
    }
    pumpParallelAheadBlocks(anchor)
    return
  }
  const totalBlocks = Math.ceil(streamLen / STREAM_BLOCK)
  const endBlock = Math.min(totalBlocks, anchor + WORKER_LOOKAHEAD_BLOCKS + 1)
  let firstIncomplete = -1
  for (let idx = anchor; idx < endBlock; idx++) {
    if (seekPartialComplete && idx >= seekPartialBlock && idx <= seekPartialEndBlock) continue
    if (!isBlockCompleteInRust(idx) && !workerInFlight.has('tail:' + idx) && !isBlockCoveredByActiveTail(idx)) {
      firstIncomplete = idx
      break
    }
  }
  if (firstIncomplete < 0) return
  const maxConc = workerDesiredConcurrency(firstIncomplete, anchor)
  // Always ensure the highest-priority incomplete block is launched first.
  for (let idx = firstIncomplete; idx < endBlock; idx++) {
    if (workerInFlight.size >= maxConc) break
    if (seekPartialComplete && idx >= seekPartialBlock && idx <= seekPartialEndBlock) continue
    if (isBlockCompleteInRust(idx) || workerInFlight.has(idx) || workerInFlight.has('tail:' + idx) || isBlockCoveredByActiveTail(idx)) continue
    startWorkerBlockFetch(idx, idx === firstIncomplete)
  }
}

// Legacy hidden-tab prefetch fallback (used only when WASM lacks pt_cache_block_state).
function pumpHiddenPrefetch () {
  if (!pageHidden || closed || eof || !streamingMode || !streamUrl || streamLen <= 0) return
  if (wasm?.pt_cache_block_state) {
    pumpWorkerPrefetch(prefetchAnchorBlock)
    return
  }
  if (!wasm?.pt_cache_next_hidden_block) return
  while (hiddenPrefetchInFlight.size < 4) {
    const idx = wasm.pt_cache_next_hidden_block(BigInt(streamLen)) | 0
    if (idx < 0) break
    const start = idx * STREAM_BLOCK
    const end = Math.min(streamLen - 1, start + STREAM_BLOCK - 1)
    const ctl = new AbortController()
    hiddenPrefetchInFlight.set(idx, ctl)
    const killTimer = setTimeout(() => { try { ctl.abort() } catch {} }, 6000)
    const seq = activeSeq
    fetch(streamUrl, { headers: { Range: 'bytes=' + start + '-' + end }, signal: ctl.signal })
      .then(r => (r.ok || r.status === 206) ? r.arrayBuffer() : null)
      .then(ab => {
        clearTimeout(killTimer)
        hiddenPrefetchInFlight.delete(idx)
        wasm?.pt_cache_hidden_done?.(idx >>> 0)
        if (!ab || closed || seq !== activeSeq) return
        storeBlockInRust(idx, new Uint8Array(ab))
        if (pageHidden) pumpHiddenPrefetch()
      })
      .catch(() => {
        clearTimeout(killTimer)
        hiddenPrefetchInFlight.delete(idx)
        wasm?.pt_cache_hidden_done?.(idx >>> 0)
        if (!closed && seq === activeSeq && pageHidden) {
          setTimeout(() => { if (!closed && seq === activeSeq && pageHidden) pumpHiddenPrefetch() }, 400)
        }
      })
  }
}
const dec = new TextDecoder()
const enc = new TextEncoder()
const nowWall = () => (self.performance.timeOrigin || 0) + self.performance.now()

function workerMediaTime () {
  return wasm && wasm.pt_ctrl_media_time ? wasm.pt_ctrl_media_time(nowWall()) : 0
}

function storeBlockInRust (idx, u8) {
  if (!wasm || !u8 || u8.byteLength === 0) return -1
  let evicted = -1
  if (wasm.pt_cache_alloc_block && wasm.pt_cache_commit_block) {
    const ptr = wasm.pt_cache_alloc_block(idx >>> 0, u8.byteLength) >>> 0
    if (!ptr) return -1
    new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
    evicted = wasm.pt_cache_commit_block(idx >>> 0, u8.byteLength) | 0
  } else if (wasm.pt_cache_put_block) {
    const ptr = wasm.pt_alloc(u8.byteLength) >>> 0
    if (!ptr) return -1
    new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
    evicted = wasm.pt_cache_put_block(idx >>> 0, ptr, u8.byteLength) | 0
    wasm.pt_free(ptr, u8.byteLength)
  } else {
    return -1
  }
  if (evicted >= 0 && !closed && !workerPrefetch) {
    self.postMessage({ type: 'cacheEvict', seq: activeSeq, block: evicted })
  }
  return evicted
}

function storeHeadInRust (u8) {
  if (!wasm || !u8 || u8.byteLength === 0) return
  if (wasm.pt_cache_alloc_block && wasm.pt_cache_commit_block) {
    const ptr = wasm.pt_cache_alloc_block(0, u8.byteLength) >>> 0
    if (!ptr) return
    new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
    wasm.pt_cache_commit_block(0, u8.byteLength)
    return
  }
  if (!wasm.pt_cache_put_head) return
  const ptr = wasm.pt_alloc(u8.byteLength) >>> 0
  if (!ptr) return
  new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
  wasm.pt_cache_put_head(ptr, u8.byteLength)
  wasm.pt_free(ptr, u8.byteLength)
}

function storePartialInRust (start, u8) {
  if (!wasm || !u8 || u8.byteLength === 0) return
  if (wasm.pt_cache_alloc_partial && wasm.pt_cache_commit_partial) {
    const allocFn = wasm.pt_cache_alloc_partial
    const commitFn = wasm.pt_cache_commit_partial
    const ptr = (allocFn.length >= 2 ? allocFn(BigInt(start), u8.byteLength) : allocFn(u8.byteLength)) >>> 0
    if (ptr) {
      new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
      if (commitFn.length >= 2) commitFn(BigInt(start), u8.byteLength)
      else if (commitFn.length === 1) commitFn(u8.byteLength)
      else commitFn()
      return
    }
  }
  if (!wasm.pt_cache_set_partial) return
  const ptr = wasm.pt_alloc(u8.byteLength) >>> 0
  if (!ptr) return
  new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
  wasm.pt_cache_set_partial(BigInt(start), ptr, u8.byteLength)
  wasm.pt_free(ptr, u8.byteLength)
}

async function fetchTailProbe (url, totalLen, seq) {
  if (!url || totalLen <= STREAM_BLOCK) return null
  const len = Math.min(TAIL_PROBE_BYTES, totalLen)
  const start = totalLen - len
  const ctl = new AbortController()
  const timer = setTimeout(() => { try { ctl.abort() } catch {} }, 1200)
  try {
    const r = await fetch(url, {
      headers: asideHeaders(url, start, totalLen - 1),
      priority: 'high',
      signal: ctl.signal
    })
    if (!r || (!r.ok && r.status !== 206)) return null
    const ab = await r.arrayBuffer()
    if (closed || seq !== activeSeq || !ab || ab.byteLength === 0) return null
    return { start, bytes: new Uint8Array(ab) }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function drainFallbackHead (reader, headChunk, headDone, expectedLen, seq, killTimer) {
  const restParts = headChunk ? [headChunk] : []
  let restLen = headChunk ? headChunk.byteLength : 0
  while (!headDone) {
    const { done, value } = await reader.read()
    if (closed || seq !== activeSeq) {
      clearTimeout(killTimer)
      try { reader.cancel() } catch {}
      return
    }
    if (value && value.byteLength > 0) {
      const take = Math.min(value.byteLength, expectedLen - restLen)
      if (take > 0) {
        restParts.push(take === value.byteLength ? value : value.subarray(0, take))
        restLen += take
      }
    }
    if (done) break
  }
  clearTimeout(killTimer)
  const fullB0 = restLen > 0 ? concatChunks(restParts, restLen) : null
  if (fullB0) storeHeadInRust(fullB0)
}

function computeMkvFastTarget (headParts, clusterOff, headPartsLen, expectedLen, startAt = 0) {
  if (clusterOff < 0) return Math.min(expectedLen, MKV_HEADER_PROBE_MAX)
  // Mid-stream cold starts only need the MKV header + first Cluster tag to open the demuxer;
  // never waste bandwidth downloading Cluster 0's first 4K I-frame when jumping straight to startAt.
  if (startAt > 0) return Math.min(expectedLen, clusterOff + 8192)
  const heavy4k = streamLen >= 500_000_000
  const firstEnd = estimateMkvFirstBlockEnd(headParts, clusterOff, headPartsLen)
  if (firstEnd > 0) {
    const pad = heavy4k ? 256 * 1024 : 128 * 1024
    const floor = heavy4k ? 512 * 1024 : PROBE_FAST_BYTES
    return Math.min(expectedLen, Math.max(floor, firstEnd + pad))
  }
  if (clusterOff > 256 * 1024) {
    const pad = heavy4k ? 384 * 1024 : 256 * 1024
    return Math.min(expectedLen, clusterOff + pad)
  }
  return Math.min(expectedLen, Math.max(PROBE_FAST_BYTES, clusterOff + 256 * 1024))
}

function sliceHeadParts (parts, maxBytes) {
  let total = 0
  for (let i = 0; i < parts.length && total < maxBytes; i++) {
    total += Math.min(parts[i].byteLength, maxBytes - total)
  }
  const out = new Uint8Array(total)
  let off = 0
  for (let i = 0; i < parts.length && off < total; i++) {
    const p = parts[i]
    const take = Math.min(p.byteLength, total - off)
    out.set(take === p.byteLength ? p : p.subarray(0, take), off)
    off += take
  }
  return out
}

function commitProbePartsAcrossBlocks (headParts, headDone) {
  if (!headParts || headParts.length === 0) return 0
  let cur = 0
  for (let i = 0; i < headParts.length && cur < streamLen; i++) {
    const part = headParts[i]
    let pos = 0
    while (pos < part.byteLength && cur < streamLen) {
      const blk = Math.floor(cur / STREAM_BLOCK)
      const blkStart = blk * STREAM_BLOCK
      const blkEnd = Math.min(streamLen, blkStart + STREAM_BLOCK)
      const blkOff = cur - blkStart
      const take = Math.min(part.byteLength - pos, blkEnd - cur)
      const slice = (pos === 0 && take === part.byteLength) ? part : part.subarray(pos, pos + take)
      const nextCur = cur + take
      const blkComplete = nextCur >= blkEnd || (headDone && nextCur >= streamLen)
      storeChunkInRust(blk, blkOff, slice, blkComplete)
      pos += take
      cur = nextCur
    }
  }
  return cur
}

async function probeStream (url, wasmPromise, startAt = 0) {
  abortEarlyStart()
  abortWorkerPrefetch()
  tailProbeBytes = null
  tailProbeStart = 0
  mkvMeta = null
  lastReadOff = 0
  const seq = activeSeq
  const myOpenGen = openGen
  const prewarmed = takePrewarm(url)
  let ctl = prewarmed ? prewarmed.ctl : new AbortController()
  const killTimer = setTimeout(() => { try { ctl.abort() } catch (err) { void err } }, 30000)
  const reqT0 = prewarmed?.startedAt || performance.now()
  let response = null
  try {
    response = prewarmed ? await prewarmed.responsePromise : null
    if (!response || (response.status !== 200 && response.status !== 206)) {
      ctl = new AbortController()
      if (startAt <= 0) noteViewerRead(0)
      response = await fetch(url, {
        // A start in the middle reads only the header here.
        headers: startAt > 0 ? asideHeaders(url, 0, '') : { Range: 'bytes=0-' },
        priority: 'high',
        signal: ctl.signal
      })
    }
  } catch (err) {
    clearTimeout(killTimer)
    wasmPromise?.catch?.(() => {})
    throw err
  }
  if (response.status !== 200 && response.status !== 206) {
    clearTimeout(killTimer)
    wasmPromise?.catch?.(() => {})
    throw new Error('Stream HTTP ' + response.status)
  }
  netEst.recordTtfb(Math.max(1, performance.now() - reqT0))
  const cr = response.headers.get('Content-Range') || ''
  const slash = cr.lastIndexOf('/')
  const cl = Number(response.headers.get('Content-Length') || 0)
  const headerTotal = slash !== -1 ? Number(cr.slice(slash + 1).trim()) : cl
  const canStreamBody = Boolean(
    response.body &&
    typeof response.body.getReader === 'function' &&
    headerTotal > PROBE_FAST_BYTES
  )
  if (!canStreamBody) {
    const bodyT0 = performance.now()
    const tailPromise = (headerTotal > STREAM_BLOCK) ? fetchTailProbe(url, headerTotal, seq) : Promise.resolve(null)
    let bufAb = null
    let tailRes = null
    try {
      ;[bufAb, tailRes] = await Promise.all([response.arrayBuffer(), tailPromise, wasmPromise])
    } finally {
      clearTimeout(killTimer)
    }
    if (closed || seq !== activeSeq) return
    const buf = new Uint8Array(bufAb)
    if (buf.byteLength > 0) {
      netEst.recordBytes(buf.byteLength)
      recordThroughput(buf.byteLength, Math.max(1, performance.now() - bodyT0))
    }
    streamLen = headerTotal > 0 ? headerTotal : buf.byteLength
    wasm?.pt_cache_clear_all?.()
    wasm?.pt_cache_set_stream_len?.(BigInt(streamLen))
    headProbeBytes = buf.byteLength > 0 ? buf.slice(0, Math.min(buf.byteLength, STREAM_BLOCK)) : null
    if (headProbeBytes) {
      storeHeadInRust(headProbeBytes)
      mkvMeta = parseMkvHeaderMeta(headProbeBytes)
    }
    if (tailRes) {
      tailProbeStart = tailRes.start
      tailProbeBytes = tailRes.bytes
      storeTailInRust(tailRes.start, tailRes.bytes)
    }
    return
  }

  streamLen = headerTotal
  let expectedLen = Math.min(STREAM_BLOCK, streamLen)
  let fastTarget = Math.min(expectedLen, PROBE_FAST_BYTES)
  const reader = response.body.getReader()
  const t0 = performance.now()
  let lastChunkAt = t0
  const headParts = []
  let headPartsLen = 0
  let headDone = false
  let readyToProceed = false
  let readinessErr = null
  let tailRes = null
  let tailPromise = null
  let readinessPromise = null
  let isMkv = null
  let mp4Checked = false
  let clusterOff = -1
  let nextReadForBg = null
  let earlyMetaCheckedAt = 0
  let earlyCueStarted = false

  const initReadiness = (skipTail) => {
    // MKV/WebM defers EOF Cues/Tags and front-moov MP4s already have moov at offset 0,
    // so both skip the tail probe RTT; trailing-moov MP4/MOV still fire it in parallel.
    tailPromise = (!skipTail && headerTotal > STREAM_BLOCK) ? fetchTailProbe(url, headerTotal, seq) : Promise.resolve(null)
    readinessPromise = Promise.all([
      wasmPromise,
      skipTail ? Promise.resolve(null) : Promise.race([tailPromise, new Promise(resolve => setTimeout(() => resolve(null), 1200))])
    ]).then(([, tr]) => {
      tailRes = tr
      readyToProceed = true
    }).catch((err) => {
      readinessErr = err
      readyToProceed = true
    })
  }

  const maybeLaunchEarlyMkvStart = () => {
    if (!isMkv || !(startAt > 0) || earlyCueStarted) return
    if (headPartsLen < 4096) return
    if (earlyMetaCheckedAt > 0 && clusterOff < 0 && headPartsLen < earlyMetaCheckedAt * 2) return
    earlyMetaCheckedAt = headPartsLen
    const probeSlice = sliceHeadParts(headParts, Math.min(headPartsLen, 256 * 1024))
    const meta = parseMkvHeaderMeta(probeSlice)
    if (!meta || !(meta.cuesStart > 0 && meta.cuesStart < streamLen)) return
    mkvMeta = meta
    earlyCueStarted = true
    const cuesStart = meta.cuesStart
    const cuesEnd = (meta.cuesEnd > cuesStart && meta.cuesEnd <= streamLen) ? meta.cuesEnd : streamLen
    const cuesSpan = streamLen - cuesStart
    const cueCtl = new AbortController()
    const es = {
      openGen: myOpenGen,
      seq,
      startAt,
      cueCtl,
      cuePromise: null,
      targetCtl: null,
      targetOff: -1,
      targetSplitOff: 0,
      targetStartedAt: 0,
      targetResponsePromise: null,
      earlyTailRes: null,
      cue: null
    }
    earlyStartState = es
    if (cuesSpan > HUGE_CUES_BINARY_SEARCH_MIN) {
      es.cuePromise = binarySearchMkvCue(
        url,
        cuesStart,
        cuesEnd,
        meta.segDataOff || 0,
        meta.tsScaleNs || 1_000_000,
        typeof meta.videoTrackNum === 'number' ? meta.videoTrackNum : 1,
        startAt,
        meta.duration || 0,
        cueCtl.signal
      ).then(cue => {
        if (earlyStartState !== es || closed || myOpenGen !== openGen || seq !== activeSeq || !cue) return null
        es.cue = cue
        launchEarlyTargetFetch(es, url, cue)
        return cue
      }).catch(() => null)
    } else if (cuesSpan > 0 && cuesSpan <= DEFER_TAIL_MAX_SPAN) {
      es.cuePromise = fetch(url, {
        headers: asideHeaders(url, cuesStart, streamLen - 1),
        priority: 'high',
        signal: cueCtl.signal
      }).then(async r => {
        if (!r || (!r.ok && r.status !== 206)) return null
        const ab = await r.arrayBuffer()
        if (earlyStartState !== es || closed || myOpenGen !== openGen || seq !== activeSeq || !ab || ab.byteLength < cuesSpan) return null
        const u8 = new Uint8Array(ab)
        es.earlyTailRes = { start: cuesStart, bytes: u8 }
        const found = parseCuePointsFromSlice(
          u8,
          meta.segDataOff || 0,
          meta.tsScaleNs || 1_000_000,
          typeof meta.videoTrackNum === 'number' ? meta.videoTrackNum : 1,
          streamLen,
          meta.duration || 0
        )
        const cue = pickBestCueAtOrBefore(found, startAt)
        if (cue) {
          es.cue = cue
          launchEarlyTargetFetch(es, url, cue)
        }
        return cue || null
      }).catch(() => null)
    }
  }

  while (!headDone && (headPartsLen < fastTarget || (!readyToProceed && headPartsLen < expectedLen))) {
    const nextRead = reader.read()
    const outcome = (headPartsLen >= fastTarget && readinessPromise)
      ? await Promise.race([
          nextRead.then(r => ({ kind: 'read', r })),
          readinessPromise.then(() => ({ kind: 'ready' }))
        ])
      : { kind: 'read', r: await nextRead }
    if (closed || seq !== activeSeq) {
      clearTimeout(killTimer)
      try { reader.cancel() } catch (err) { void err }
      return
    }
    if (outcome.kind === 'ready') {
      nextReadForBg = nextRead
      break
    }
    const { done, value } = outcome.r
    if (value && value.byteLength > 0) {
      headParts.push(value)
      headPartsLen += value.byteLength
      lastChunkAt = performance.now()
      netEst.recordBytes(value.byteLength, lastChunkAt)
    }
    if (isMkv === null && (headPartsLen >= 4 || done)) {
      const m = peekMagic4(headParts)
      isMkv = Boolean(m && m[0] === 0x1a && m[1] === 0x45 && m[2] === 0xdf && m[3] === 0xa3)
      if (isMkv) initReadiness(true)
    }
    if (isMkv === false && !mp4Checked && (headPartsLen >= 64 || done)) {
      const moovEnd = detectMp4FrontMoovEnd(headParts, headPartsLen)
      if (moovEnd >= 0 || done) mp4Checked = true
      if (moovEnd > 0) {
        // Front-moov MP4: skip tail probe and stream the full moov + 8 KiB BufIo margin in one
        // continuous read (up to 12 MiB) so pt_open parses from RAM with zero serial sync XHRs.
        initReadiness(true)
        if (moovEnd <= MP4_FRONT_MOOV_STREAM_MAX) {
          const target = Math.min(streamLen, moovEnd + 8192)
          fastTarget = Math.max(fastTarget, target)
          expectedLen = Math.max(expectedLen, target)
        }
      } else if (mp4Checked) {
        initReadiness(false)
      }
    }
    if (isMkv) {
      if (clusterOff < 0) clusterOff = findMkvClusterOffset(headParts)
      fastTarget = computeMkvFastTarget(headParts, clusterOff, headPartsLen, expectedLen, startAt)
      maybeLaunchEarlyMkvStart()
    }
    if (done) {
      headDone = true
      break
    }
  }

  if (!readinessPromise) initReadiness(Boolean(isMkv))
  if (!readyToProceed) await readinessPromise
  if (readinessErr) {
    clearTimeout(killTimer)
    try { reader.cancel() } catch (err) { void err }
    throw readinessErr
  }
  if (closed || seq !== activeSeq) {
    clearTimeout(killTimer)
    try { reader.cancel() } catch (err) { void err }
    return
  }

  wasm?.pt_cache_clear_all?.()
  wasm?.pt_cache_set_stream_len?.(BigInt(streamLen))
  const headKeep = Math.min(headPartsLen, STREAM_BLOCK)
  headProbeBytes = headKeep > 0 ? sliceHeadParts(headParts, headKeep) : null
  if (headPartsLen > 0) {
    recordThroughput(headPartsLen, Math.max(1, lastChunkAt - t0))
  }
  if (isMkv && headProbeBytes) mkvMeta = parseMkvHeaderMeta(headProbeBytes) || mkvMeta
  if (isMkv && startAt > 0 && !earlyCueStarted) maybeLaunchEarlyMkvStart()

  if (earlyStartState && earlyStartState.openGen === myOpenGen && earlyStartState.earlyTailRes) {
    const et = earlyStartState.earlyTailRes
    tailProbeStart = et.start
    tailProbeBytes = et.bytes
    storeTailInRust(et.start, et.bytes)
    deferredTailLoaded = true
  } else if (tailRes) {
    tailProbeStart = tailRes.start
    tailProbeBytes = tailRes.bytes
    storeTailInRust(tailRes.start, tailRes.bytes)
  } else if (tailPromise) {
    // If tail arrives slightly after the 1200 ms race, still commit it into Rust for instant seeks.
    tailPromise.then(lateTail => {
      if (lateTail && !closed && seq === activeSeq && wasm) {
        tailProbeStart = lateTail.start
        if (!configured) tailProbeBytes = lateTail.bytes
        storeTailInRust(lateTail.start, lateTail.bytes)
      }
    }).catch(() => {})
  }

  if (!useContinuousStreamMode()) {
    const headChunk = headPartsLen > 0 ? concatChunks(headParts, headPartsLen) : null
    await drainFallbackHead(reader, headChunk, headDone, expectedLen, seq, killTimer)
    return
  }

  clearTimeout(killTimer)
  const written = commitProbePartsAcrossBlocks(headParts, headDone)
  // When cold-starting mid-stream (startAt > 0), stop reading block 0/Cluster 0 immediately so
  // zero bytes and zero HTTP sockets are wasted ahead of the target seek cluster.
  if (startAt > 0) {
    if (!headDone) {
      try { reader.cancel() } catch {}
      try { ctl.abort() } catch {}
    }
    return
  }
  if (headDone) {
    if (written < streamLen && isMkv && clusterOff > 256 * 1024) {
      startContinuousStream(written, { seq })
    }
    return
  }

  // Keep the exact same response.body ReadableStream alive feeding the rest of block 0 and
  // seamlessly continuing across block 1..N with natural flow-control backpressure.
  attachContinuousStream(reader, ctl, written, nextReadForBg, seq)
}
function postReadBlock (bIdx, force) {
  const bOff = (bIdx >>> 0) * STREAM_BLOCK
  if (bOff > lastReadOff) lastReadOff = bOff
  resumeContinuousStream()
  if (wasm && wasm.pt_cache_block_state) {
    pumpWorkerPrefetch(bIdx >>> 0)
    if (!workerPrefetch) self.postMessage({ type: 'readBlock', block: bIdx >>> 0, force })
    return
  }
  if (wasm && wasm.pt_ctrl_prefetch_plan) {
    const packed = BigInt(wasm.pt_ctrl_prefetch_plan(bIdx >>> 0, BigInt(streamLen), STREAM_BLOCK))
    const endBlock = Number((packed >> 32n) & 0xffffffffn)
    const evictBefore = Number(packed & 0xffffffffn)
    const maxInFlight = ABI?.limits?.prefetchInFlight || 6
    self.postMessage({
      type: 'readBlock',
      block: bIdx >>> 0,
      endBlock,
      evictBefore,
      maxInFlight,
      force
    })
  } else {
    self.postMessage({ type: 'readBlock', block: bIdx, force })
  }
}
function flushCacheReadReq () {
  if (!wasm || !wasm.pt_cache_take_read_req) return
  const req = wasm.pt_cache_take_read_req() >>> 0
  if (req & 1) {
    const force = (req & 2) !== 0
    const bIdx = req >>> 2
    if (pageHidden && !useMse) pumpHiddenPrefetch()
    else postReadBlock(bIdx, force)
  }
}
function readAtSync (offset, dstPtr, len) {
  if (offset >= streamLen || len === 0) return 0
  if (!inSeekProbe) flushCacheReadReq()
  const maxLen = Math.min(len, streamLen - offset)
  const bIdx = Math.floor(offset / STREAM_BLOCK)
  const bOff = offset - bIdx * STREAM_BLOCK

  // Inside a synchronous pt_seek/pt_step call, main-thread block messages sit queued until WASM
  // yields. Fetch the full 2 MiB block when streaming starts near the block head (cached once in
  // blockCache), or a forward 512 KiB window cached in partialSync so sequential 64 KiB demux
  // reads never re-download [0..bOff] quadratically.
  if (streamingMode) {
    const streamSockets = (continuousStream && !continuousStream.done && !continuousStream.ctl.signal.aborted) ? 1 : 0
    while (countActiveWorkerSockets() + streamSockets >= 5 && workerInFlight.size > 0) {
      let farKey = null
      let farIdx = -1
      for (const [k, ent] of workerInFlight.entries()) {
        if ((ent.idx | 0) >= farIdx) {
          farIdx = ent.idx | 0
          farKey = k
        }
      }
      if (farKey === null) break
      const ent = workerInFlight.get(farKey)
      workerInFlight.delete(farKey)
      cancelInFlightEntry(ent)
    }
  }
  const blockStart = bIdx * STREAM_BLOCK
  const blockEnd = Math.min(streamLen, blockStart + STREAM_BLOCK)
  const wantFullBlock = !inSeekProbe && streamingMode && bOff <= 262144
  const fetchStart = wantFullBlock ? blockStart : offset
  // Swallow up to 4 MiB in one range read near the tail so multi-megabyte MKV Cues and trailing MP4 moovs don't stall behind 6-8 serial 512 KiB sync XHRs.
  const nearTail = offset >= Math.max(0, streamLen - 8 * 1024 * 1024)
  const probeSpan = nearTail ? 4 * 1024 * 1024 : 1024 * 1024
  const seekSpan = SEEK_PROBE_SPAN
  const span = inSeekProbe
    ? Math.min(Math.max(seekSpan, maxLen), blockEnd - fetchStart)
    : (streamingMode
      ? (blockEnd - fetchStart)
      : Math.min(Math.max(probeSpan, maxLen), streamLen - offset))
  const fetchEnd = Math.min(streamLen - 1, fetchStart + span - 1)
  const deadline = performance.now() + 25000
  let storedFullBlock = false
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0 && performance.now() >= deadline) break
    try {
      const xhr = new XMLHttpRequest()
      xhr.open('GET', streamUrl, false)
      try {
        xhr.timeout = inSeekProbe ? 8000 : (streamingMode ? 10000 : 15000)
      } catch (err) {
        void err
      }
      xhr.responseType = 'arraybuffer'
      // Opening and seeking read the header and the index. The stream at the new place is a read of its own.
      const aside = inSeekProbe || !configured
      const headers = aside
        ? asideHeaders(streamUrl, fetchStart, fetchEnd)
        : { Range: 'bytes=' + fetchStart + '-' + fetchEnd }
      if (!aside) noteViewerRead(fetchStart)
      for (const name in headers) xhr.setRequestHeader(name, headers[name])
      xhr.send()
      if (xhr.status >= 400 && xhr.status < 500) break
      const statusOk = xhr.status === 206 || (xhr.status === 200 && fetchStart === 0)
      if (!statusOk) continue
      const src = new Uint8Array(xhr.response || new ArrayBuffer(0))
      if (src.byteLength === 0) continue
      const activeContinuous = Boolean(
        continuousStream &&
        !continuousStream.done &&
        continuousStream.midBlockIdx === bIdx
      )
      const activeTailBurst = activeContinuous || workerInFlight.has('tail:' + bIdx) || isBlockCoveredByActiveTail(bIdx) || isOffsetCoveredByActiveTail(fetchStart)
      const headerReadDuringMidSeek = Boolean(
        inSeekProbe &&
        fetchStart < STREAM_BLOCK &&
        (
          (continuousStream && !continuousStream.done && continuousStream.midBlockIdx > 0) ||
          lastSeekReadStart >= STREAM_BLOCK
        )
      )
      if (fetchStart === blockStart && src.byteLength >= Math.min(STREAM_BLOCK, streamLen - blockStart)) {
        storeBlockInRust(bIdx, src)
        storedFullBlock = true
      } else if (headerReadDuringMidSeek) {
        // Never overwrite mid-stream partial_data when MKV reopen reads past head_probe near offset 0.
        const takeHead = Math.min(src.byteLength, STREAM_BLOCK - fetchStart)
        if (takeHead > 0) storeChunkInRust(0, fetchStart, takeHead === src.byteLength ? src : src.subarray(0, takeHead), false)
      } else if (inSeekProbe) {
        appendPartialInRust(fetchStart, src)
      } else if (lastSeekReadEnd > 0 && fetchStart === lastSeekReadEnd) {
        appendPartialInRust(fetchStart, src)
        lastSeekReadEnd = fetchStart + src.byteLength
      } else if (!activeTailBurst) {
        storePartialInRust(fetchStart, src)
      }
      if (inSeekProbe && !headerReadDuringMidSeek) {
        if (lastSeekReadStart < 0 || fetchStart < lastSeekReadStart) lastSeekReadStart = fetchStart
        lastSeekReadEnd = fetchStart + src.byteLength
        if (lastSeekReadEnd >= blockEnd) {
          seekPartialBlock = bIdx
          seekPartialEndBlock = bIdx
          seekPartialComplete = true
        }
      }
      const offInSrc = offset - fetchStart
      if (offInSrc >= src.byteLength) {
        if (streamingMode && !closed && !storedFullBlock && !workerPrefetch) {
          self.postMessage({ type: 'cacheEvict', seq: activeSeq, block: bIdx })
        }
        return -1
      }
      const take = Math.min(maxLen, src.byteLength - offInSrc)
      new Uint8Array(wasm.memory.buffer, dstPtr, take).set(src.subarray(offInSrc, offInSrc + take))
      if (streamingMode && prefetchAnchorBlock < 0) {
        prefetchAnchorBlock = bIdx
        lastReadOff = offset
      }
      if (streamingMode && !closed && !storedFullBlock && !workerPrefetch) {
        self.postMessage({ type: 'cacheEvict', seq: activeSeq, block: bIdx })
      }
      return take
    } catch (err) {
      void err
    }
  }
  if (streamingMode && !closed && !storedFullBlock && !workerPrefetch) {
    self.postMessage({ type: 'cacheEvict', seq: activeSeq, block: bIdx })
  }
  return -1
}

function deriveTierUrl (wasmUrl, name) {
  if (!wasmUrl || typeof wasmUrl !== 'string') return null
  const idx = wasmUrl.indexOf('/peartube_web.wasm')
  if (idx < 0) return null
  return wasmUrl.slice(0, idx) + '/peartube_web_' + name + '.wasm' + wasmUrl.slice(idx + '/peartube_web.wasm'.length)
}

function deriveLiteUrl (wasmUrl) {
  return deriveTierUrl(wasmUrl, 'lite')
}

const VIDEO_CODEC_PACKS = new Set(['h264', 'h265', 'vp9', 'av1'])

function deriveCodecUrl (wasmUrl, pack) {
  if (!VIDEO_CODEC_PACKS.has(pack)) return null
  return deriveTierUrl(wasmUrl, pack)
}

function packForTracks (payload, videoStream) {
  const tracks = Array.isArray(payload?.tracks) ? payload.tracks : (payload ? [] : manifestTracks)
  if (!Array.isArray(tracks)) return ''
  const want = typeof videoStream === 'number' ? videoStream : -1
  const track = (want >= 0 ? tracks.find(t => t && t.kind === 'video' && t.stream === want) : null)
    || tracks.find(t => t && t.kind === 'video')
  if (!track) return ''
  const codec = String(track.codec || '').toLowerCase()
  if (codec === 'h264') return 'h264'
  if (codec === 'h265' || codec === 'hevc') return 'h265'
  if (codec === 'vp9' || codec === 'vp8') return 'vp9'
  if (codec === 'av1') return 'av1'
  return ''
}

// Pick the next WASM module for a needsFull result. The engine names the pack in
// `payload.upgrade` when it knows one; otherwise map the selected video track.
function upgradePackFor (payload, videoStream) {
  const hint = typeof payload?.upgrade === 'string' ? payload.upgrade : ''
  let pack = hint === 'full' ? '' : hint
  if (!hint) pack = packForTracks(payload, videoStream)
  if (wasmTier === 'full' && wasmCodecPack && pack === wasmCodecPack) pack = ''
  return pack
}

function refreshSlotViews () {
  if (!wasm || !slotPtr) return false
  const buf = wasm.memory.buffer
  if (buf !== slotBuf) {
    slotBuf = buf
    slotF64 = new Float64Array(buf, slotPtr, 4)
    slotI32 = new Int32Array(buf, slotPtr + 32, 14)
    slotU32 = new Uint32Array(buf, slotPtr + 32, 14)
  }
  return true
}

function activateWasm (exportsObj) {
  wasm = exportsObj
  workerPrefetch = Boolean(wasm?.pt_cache_block_state)
  slotBuf = null
  slotF64 = null
  slotI32 = null
  slotU32 = null
  wasm.pt_abi_json()
  ABI = readJson()
  wasmTier = ABI?.tier || 'full'
  slotPtr = wasm.pt_step_slot_ptr ? (wasm.pt_step_slot_ptr() >>> 0) : 0
  if (slotPtr) refreshSlotViews()
  return wasm
}

function resetTrappedWasm () {
  if (wasm === wasmLite) { wasmLite = null; wasmLiteReady = null }
  if (wasm === wasmFull) { wasmFull = null; wasmFullReady = null; wasmFullUrl = ''; wasmCodecPack = '' }
  wasm = null
  slotPtr = 0
  slotBuf = null
  slotF64 = null
  slotI32 = null
  slotU32 = null
  configured = false
  eof = true
}

function isWasmTrap (err) {
  return Boolean(err && (err.name === 'RuntimeError' || (typeof WebAssembly !== 'undefined' && WebAssembly.RuntimeError && err instanceof WebAssembly.RuntimeError)))
}

async function instantiateWasmUrl (url) {
  const imports = {
    env: {
      host_stream_len: () => BigInt(streamLen),
      host_read_at: (offBig, dstPtr, len) => {
        try {
          const off = Number(offBig)
          const reqLen = len >>> 0
          if (activeSubBackfillSlice && off >= activeSubBackfillSlice.base) {
            const rel = off - activeSubBackfillSlice.base
            const rem = activeSubBackfillSlice.bytes.byteLength - rel
            if (rem > 0) {
              const n = Math.min(reqLen, rem)
              new Uint8Array(wasm.memory.buffer, dstPtr >>> 0, n).set(
                activeSubBackfillSlice.bytes.subarray(rel, rel + n)
              )
              return n
            }
          }
          return readAtSync(off, dstPtr >>> 0, reqLen)
        } catch (err) {
          void err
          return -1
        }
      }
    }
  }
  const resp = await fetch(url)
  const ok = resp && (resp.ok || resp.status === 200 || resp.status === 206)
  if (!ok) throw new Error('WASM HTTP ' + (resp?.status || 'error'))
  let inst = null
  if (WebAssembly.instantiateStreaming && typeof resp.clone === 'function') {
    try {
      inst = (await WebAssembly.instantiateStreaming(resp.clone(), imports)).instance
    } catch (err) {
      void err
    }
  }
  if (!inst) {
    const bytes = await resp.arrayBuffer()
    inst = (await WebAssembly.instantiate(bytes, imports)).instance
  }
  return inst.exports
}

function loadFullWasm (wasmUrl, pack = '') {
  const base = wasmUrl || lastWasmFullUrl
  const url = pack ? (deriveCodecUrl(base, pack) || base) : base
  if (wasmFull && wasmFullUrl === url) return Promise.resolve(activateWasm(wasmFull))
  if (!wasmFullReady || wasmFullUrl !== url) {
    wasmFull = null
    wasmFullUrl = url
    wasmCodecPack = pack
    const requestedUrl = url
    wasmFullReady = instantiateWasmUrl(url)
      .then(exp => {
        if (wasmFullUrl === requestedUrl) wasmFull = exp
        return exp
      })
      .catch(err => {
        if (wasmFullUrl === requestedUrl) {
          wasmFullReady = null
          wasmFullUrl = ''
          wasmCodecPack = ''
        }
        throw err
      })
  }
  return wasmFullReady.then(exp => activateWasm(exp))
}

function ensureWasm (wasmUrl, preferLite = true) {
  if (wasmUrl) lastWasmFullUrl = wasmUrl
  if (!preferLite) return loadFullWasm(wasmUrl)
  if (wasmLite) {
    wasmCodecPack = ''
    return Promise.resolve(activateWasm(wasmLite))
  }
  if (wasmFull) return Promise.resolve(activateWasm(wasmFull))
  const liteUrl = deriveLiteUrl(wasmUrl)
  if (!liteUrl) return loadFullWasm(wasmUrl)
  if (!wasmLiteReady) {
    wasmLiteReady = instantiateWasmUrl(liteUrl)
      .then(exp => {
        wasmLite = exp
        return exp
      })
      .catch(() => {
        wasmLiteReady = null
        return null
      })
  }
  return wasmLiteReady.then(exp => {
    if (exp) {
      wasmCodecPack = ''
      return activateWasm(exp)
    }
    return loadFullWasm(wasmUrl)
  })
}

function refreshContinuousInflight () {
  if (!continuousStream || continuousStream.done || continuousStream.ctl.signal.aborted) return
  if (continuousStream.activeBlock >= 0) wasm?.pt_cache_set_inflight?.(continuousStream.activeBlock >>> 0, 1)
  if (continuousStream.midBlockIdx >= 0) wasm?.pt_cache_set_inflight?.(continuousStream.midBlockIdx >>> 0, 1)
}

function openInActiveWasm (ext) {
  const extBytes = enc.encode(ext || '')
  let ptr = 0
  if (extBytes.length > 0) {
    ptr = wasm.pt_alloc(extBytes.length) >>> 0
    if (ptr) new Uint8Array(wasm.memory.buffer, ptr, extBytes.length).set(extBytes)
  }
  wasm.pt_set_native_dovi_p5?.(nativeDoviP5 ? 1 : 0)
  const rc = wasm.pt_open(ptr, ptr ? extBytes.length : 0)
  if (ptr) wasm.pt_free(ptr, extBytes.length)
  return { rc, payload: readJson() }
}

function readHeadFromWasm (prev) {
  if (!prev || !prev.pt_cache_read_cached || !prev.pt_alloc || !prev.pt_free || streamLen <= 0) return null
  const validLen = prev.pt_cache_block_state ? (prev.pt_cache_block_state(0) & 0x7fffffff) : Math.min(STREAM_BLOCK, streamLen)
  const want = Math.min(validLen, STREAM_BLOCK, streamLen)
  if (want <= 0) return null
  const tmp = prev.pt_alloc(want) >>> 0
  if (!tmp) return null
  try {
    const got = prev.pt_cache_read_cached(0n, tmp, want, 0) >>> 0
    return got > 0 ? new Uint8Array(prev.memory.buffer, tmp, got).slice() : null
  } catch (err) {
    void err
    return null
  } finally {
    prev.pt_free(tmp, want)
  }
}

function syncNetBpsToRust () {
  const linkBps = netEst.effectiveLinkBps()
  if (linkBps > 0 && wasm?.pt_ctrl_set_net_bps) {
    wasm.pt_ctrl_set_net_bps(linkBps)
  }
}

function syncMediaBpsToRust () {
  const mediaBps = netEst.mediaBytesPerSec()
  if (mediaBps > 0 && wasm?.pt_ctrl_set_media_bps) {
    wasm.pt_ctrl_set_media_bps(mediaBps)
  }
  syncNetBpsToRust()
}

async function upgradeToFullWasm (targetPack = '') {
  const targetUrl = targetPack ? (deriveCodecUrl(lastWasmFullUrl, targetPack) || lastWasmFullUrl) : lastWasmFullUrl
  if (wasmTier === 'full' && wasm && wasmFullUrl === targetUrl) return true
  const prevWasm = wasm
  const prevStreaming = streamingMode
  const reads = landingReads
  abortWorkerPrefetch()
  landingReads = reads // the same landing goes on
  configured = false
  streamingMode = false
  let upgradeHead = headProbeBytes
  if (!upgradeHead && prevWasm) {
    upgradeHead = readHeadFromWasm(prevWasm)
  }
  // Load and compile the target WASM module *before* closing the previous instance so concurrent
  // clock/block messages never touch a half-closed module.
  let fullExp
  try {
    fullExp = await loadFullWasm(lastWasmFullUrl, targetPack)
  } catch (err) {
    // A codec pack that fails to load (missing asset, network) falls back to the full engine.
    if (!targetPack) throw err
    fullExp = await loadFullWasm(lastWasmFullUrl)
  }
  if (prevWasm && prevWasm !== fullExp) {
    try { prevWasm.pt_close() } catch (err) { void err }
    prevWasm.pt_cache_clear_all?.()
  }
  wasmLite = null
  wasmLiteReady = null
  wasm.pt_cache_clear_all?.()
  if (streamLen > 0) wasm.pt_cache_set_stream_len?.(BigInt(streamLen))
  if (upgradeHead && upgradeHead.byteLength > 0) {
    const fullB0 = upgradeHead.byteLength >= Math.min(STREAM_BLOCK, streamLen || STREAM_BLOCK)
    if (wasm.pt_cache_alloc_chunk && wasm.pt_cache_commit_chunk && !fullB0) {
      storeChunkInRust(0, 0, upgradeHead, false)
    } else {
      storeHeadInRust(upgradeHead)
    }
  }
  if (tailProbeBytes && tailProbeBytes.byteLength > 0) {
    storeTailInRust(tailProbeStart, tailProbeBytes)
  }
  const { rc, payload } = openInActiveWasm(lastOpenExt)
  streamingMode = prevStreaming
  lastConfiguredKey = ''
  headProbeBytes = null
  tailProbeBytes = null
  if (rc < 0) throw new Error(payload.error || 'Failed to open media in full engine')
  if (Array.isArray(payload?.tracks)) manifestTracks = payload.tracks
  syncMediaBpsToRust()
  return payload
}

function readJson () {
  const ptr = wasm.pt_json_ptr() >>> 0
  const len = wasm.pt_json_len() >>> 0
  if (!len) return {}
  return JSON.parse(dec.decode(new Uint8Array(wasm.memory.buffer, ptr, len)))
}

function copyPooledSlice (pool, ptr, len) {
  let bestIdx = -1
  let bestLen = Infinity
  for (let i = 0; i < pool.length; i++) {
    const bl = pool[i].byteLength
    if (bl >= len && bl < bestLen) {
      bestIdx = i
      bestLen = bl
    }
  }
  const ab = bestIdx >= 0 ? pool.splice(bestIdx, 1)[0] : new ArrayBuffer(len)
  if (len > 0) {
    new Uint8Array(ab, 0, len).set(new Uint8Array(wasm.memory.buffer, ptr, len))
  }
  return { ab, len }
}

function enqueueWebCodecsPacket (ptr, len, pts, dur, isKey) {
  const pktDur = Math.max(0.008, Math.min(0.25, dur || (1 / 24)))
  const counted = pts + 0.025 >= wcMinPts
  const active = wcDecoder ? (counted ? wcInFlight + wcDecoder.decodeQueueSize : wcDecoder.decodeQueueSize) : MAX_WC_ACTIVE
  if (wcPacketQueue.length === 0 && wcDecoder && wcDecoder.state === 'configured' && active < MAX_WC_ACTIVE) {
    // Zero-copy direct handoff: EncodedVideoChunk copies from WASM linear memory synchronously in C++.
    try {
      wcDecoder.decode(new self.EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: Math.round(pts * 1e6),
        duration: Math.round(pktDur * 1e6),
        data: new Uint8Array(wasm.memory.buffer, ptr, len)
      }))
      return
    } catch (err) {
      void err
    }
  }
  const copy = new Uint8Array(len)
  if (len > 0) copy.set(new Uint8Array(wasm.memory.buffer, ptr, len))
  const pkt = { isKey, pts, dur: pktDur, counted, data: copy }
  wcPacketQueue.push(pkt)
  if (pkt.counted) wcQueuedSpanSec += pktDur
  feedWebCodecs()
}

function recyclePool (pool, ab, maxItems) {
  if (ab && ab.byteLength > 0 && pool.length < maxItems) {
    pool.push(ab)
  }
}


function probeCropInRust (u8, sw, sh, w, h, rgba) {
  if (!wasm || !wasm.pt_ctrl_probe_crop || !u8 || u8.byteLength === 0) return
  const ptr = wasm.pt_alloc(u8.byteLength) >>> 0
  if (!ptr) return
  new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
  const changed = wasm.pt_ctrl_probe_crop(ptr, u8.byteLength, sw >>> 0, sh >>> 0, w >>> 0, h >>> 0, rgba ? 1 : 0)
  wasm.pt_free(ptr, u8.byteLength)
  if (changed > 0) {
    self.postMessage({
      type: 'videoCrop',
      seq: activeSeq,
      left: wasm.pt_out_x() | 0,
      top: wasm.pt_out_y() | 0,
      right: wasm.pt_out_w() >>> 0,
      bottom: wasm.pt_out_h() >>> 0,
      full: (wasm.pt_out_cw() >>> 0) !== 0,
      w,
      h
    })
  }
}

function sampleVideoFrame (vf, w, h) {
  if (w > 4096 || h > 2304 || typeof OffscreenCanvas !== 'function') return
  const sw = w >= 1280 ? 160 : 320
  const sh = Math.max(1, Math.round(h * sw / w))
  if (!cropProbe || cropProbe.canvas.width !== sw || cropProbe.canvas.height !== sh) {
    const canvas = new OffscreenCanvas(sw, sh)
    const ctx = w >= 1280
      ? canvas.getContext('2d')
      : canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    cropProbe = { canvas, ctx }
  }
  try {
    cropProbe.ctx.drawImage(vf, 0, 0, sw, sh)
    probeCropInRust(cropProbe.ctx.getImageData(0, 0, sw, sh).data, sw, sh, w, h, true)
  } catch {}
}

function closeWebCodecs () {
  wcPacketQueue.length = 0
  wcQueuedSpanSec = 0
  wcInFlight = 0
  wcFlushAtDrain = false
  if (wcDecoder) {
    try { if (wcDecoder.state !== 'closed') wcDecoder.close() } catch {}
    wcDecoder = null
  }
}
function feedWebCodecs () {
  if (!useWebCodecs || pageHidden || !wcDecoder || wcDecoder.state !== 'configured') return
  const seq = activeSeq
  let drained = false
  while (wcPacketQueue.length > 0) {
    const next = wcPacketQueue[0]
    const active = next.counted ? (wcInFlight + wcDecoder.decodeQueueSize) : wcDecoder.decodeQueueSize
    if (active >= MAX_WC_ACTIVE) break
    wcPacketQueue.shift()
    drained = true
    if (next.counted) wcQueuedSpanSec = Math.max(0, wcQueuedSpanSec - next.dur)
    try {
      wcDecoder.decode(new self.EncodedVideoChunk({
        type: next.isKey ? 'key' : 'delta',
        timestamp: Math.round(next.pts * 1e6),
        duration: Math.round(next.dur * 1e6),
        data: next.data
      }))
    } catch {
      break
    }
  }
  if (wcFlushAtDrain && wcPacketQueue.length === 0 && wcDecoder && wcDecoder.state === 'configured') {
    wcFlushAtDrain = false
    wcDecoder.flush()
      .catch(() => {})
      .finally(() => {
        if (!closed && seq === activeSeq) self.postMessage({ type: 'eof', seq })
      })
    return
  }
  if (drained && configured && !closed && !eof && !bufferedAhead()) schedulePump(0)
}

async function setupWebCodecsIfPossible (hint) {
  closeWebCodecs()
  if (!hint || !hint.codec || typeof self.VideoDecoder !== 'function') return false
  const baseCfg = {
    codec: hint.codec,
    codedWidth: hint.width,
    codedHeight: hint.height
  }
  if (hint.descriptionHex && hint.descriptionHex.length >= 2) {
    const bytes = new Uint8Array(hint.descriptionHex.length >> 1)
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(hint.descriptionHex.slice(i * 2 + 0, i * 2 + 2), 16)
    }
    baseCfg.description = bytes
  }
  const candidates = hint.colorSpace ? [{ ...baseCfg, colorSpace: hint.colorSpace }, baseCfg] : [baseCfg]
  for (const cfg of candidates) {
    try {
      const sup = await self.VideoDecoder.isConfigSupported(cfg)
      if (sup && sup.supported) {
        wcConfig = sup.config || cfg
        return true
      }
    } catch {}
  }
  return false
}

function openWebCodecsInstance (seq, minPts) {
  closeWebCodecs()
  if (!wcConfig || typeof self.VideoDecoder !== 'function') return false
  wcMinPts = minPts
  try {
    const decInst = new self.VideoDecoder({
      output: vf => {
        if (closed || seq !== activeSeq || pageHidden) {
          try { vf.close() } catch {}
          feedWebCodecs()
          return
        }
        const pts = (vf.timestamp || 0) / 1e6
        if (pts + 0.025 < wcMinPts) {
          try { vf.close() } catch {}
          feedWebCodecs()
          return
        }
        wasm?.pt_ctrl_on_video_frame?.(pts)
        wcInFlight++
        const w = vf.displayWidth || vf.codedWidth || 0
        const h = vf.displayHeight || vf.codedHeight || 0
        if (w > 0 && h > 0 && wasm?.pt_ctrl_crop_due?.(w >>> 0)) {
          sampleVideoFrame(vf, w, h)
        }
        self.postMessage({ type: 'videoFrame', seq, pts, w, h, hwFrame: vf }, [vf])
        feedWebCodecs()
      },
      error: () => {
        if (!closed && seq === activeSeq && useWebCodecs) {
          useWebCodecs = false
          closeWebCodecs()
          self.postMessage({ type: 'webCodecsError', seq })
        }
      }
    })
    decInst.configure(wcConfig)
    wcDecoder = decInst
    return true
  } catch {
    return false
  }
}


function setPageHidden (nextHidden) {
  const h = Boolean(nextHidden)
  if (h === pageHidden) return
  pageHidden = h
  if (h) {
    if (useWebCodecs) closeWebCodecs()
    wasm?.pt_set_hidden?.((h && !useMse) ? 1 : 0)
    pumpHiddenPrefetch()
  } else {
    const lastBlk = wasm?.pt_cache_last_posted_block ? (wasm.pt_cache_last_posted_block() | 0) : -1
    if (streamingMode && lastBlk >= 0) {
      postReadBlock(lastBlk, false)
    }
    const now = workerMediaTime()
    wasm?.pt_set_clock?.(now)
    if (useWebCodecs) openWebCodecsInstance(activeSeq, now)
    wasm?.pt_set_hidden?.(0)
  }
}

function bufferedAhead () {
  if (!wasm || !wasm.pt_ctrl_buffered_ahead) return false
  return Boolean(wasm.pt_ctrl_buffered_ahead(nowWall(), wcQueuedSpanSec, wcInFlight))
}

// Yield briefly to the Worker event loop when nearing an uncached 2 MiB boundary so main-thread
// async fetch() blocks already in flight land via postMessage instead of triggering duplicate sync XHRs.
function shouldYieldForNextBlock () {
  if (!wasm || !wasm.pt_cache_should_yield) return false
  const flags = wasm.pt_cache_should_yield(streamingMode ? 1 : 0, (pageHidden && !useMse) ? 1 : 0, BigInt(streamLen), performance.now()) >>> 0
  if (flags & 2) postReadBlock(flags >>> 2, false)
  return (flags & 1) !== 0
}
// Nobody calls the pump when the page goes quiet, so a small worker timer re-checks the decaying
// buffers and keeps decoding. It self-arms while playback runs and dies with the player.
function armWatchdog () {
  if (watchdog !== null) return
  watchdog = setTimeout(() => {
    watchdog = null
    if (closed || eof || !configured) return
    if (clockPlaying) {
      if (!pumping && !bufferedAhead()) schedulePump(0)
      armWatchdog()
    }
  }, 250)
}

function clearScheduledPump () {
  if (pumpTimer !== null) {
    clearTimeout(pumpTimer)
    pumpTimer = null
  }
  pumpQueuedMc = false
  pumping = false
  pumpDelayMs = 0
}

function schedulePump (delay = 0) {
  if (!configured || closed || eof) return
  if (pumping) {
    if (delay === 0 && pumpDelayMs > 0 && pumpTimer !== null) {
      clearTimeout(pumpTimer)
      pumpTimer = null
      pumpDelayMs = 0
      if (pumpChannel) {
        pumpQueuedMc = true
        pumpChannel.port2.postMessage(null)
      } else {
        pumpTimer = setTimeout(pump, 0)
      }
    }
    return
  }
  pumping = true
  pumpDelayMs = delay
  if (delay === 0 && pumpChannel) {
    pumpQueuedMc = true
    pumpChannel.port2.postMessage(null)
  } else {
    pumpTimer = setTimeout(pump, delay)
  }
}

function normalizeBitmapSubRgba (buf, durSec = 0) {
  if (!buf) return
  const data = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  const len = data.byteLength
  if (len < 4) return
  const cHist = new Uint32Array(256)
  const aHist = new Uint32Array(256)
  let cCount = 0
  let aCount = 0
  for (let i = 0; i < len; i += 4) {
    const a = data[i + 3]
    if (a < 128) continue
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const cmax = r > g ? (r > b ? r : b) : (g > b ? g : b)
    if (cmax < 64) continue
    aHist[a]++
    aCount++
    if (a >= 192) {
      cHist[cmax]++
      cCount++
    }
  }
  if (cCount < 16 && aCount >= 16) {
    cHist.fill(0)
    cCount = 0
    for (let i = 0; i < len; i += 4) {
      const a = data[i + 3]
      if (a < 128) continue
      const r = data[i]
      const g = data[i + 1]
      const b = data[i + 2]
      const cmax = r > g ? (r > b ? r : b) : (g > b ? g : b)
      if (cmax >= 64) {
        cHist[cmax]++
        cCount++
      }
    }
  }
  if (cCount < 16) return
  const pct98 = (hist, total) => {
    const target = Math.max(1, Math.ceil(total * 0.98))
    let acc = 0
    for (let v = 0; v < 256; v++) {
      acc += hist[v]
      if (acc >= target) return v
    }
    return 255
  }
  const peak = pct98(cHist, cCount)
  const peakAlpha = aCount >= 16 ? pct98(aHist, aCount) : 255
  let rgbLut = null
  if (peak >= 80 && peak < 235) {
    const scale = Math.min(248 / peak, 1.85)
    rgbLut = new Uint8Array(256)
    for (let v = 0; v < 256; v++) rgbLut[v] = Math.min(255, Math.round(v * scale))
  }
  let alphaLut = null
  if (!(durSec > 0 && durSec < 0.8) && peakAlpha >= 165 && peakAlpha <= 235) {
    const aScale = Math.min(255 / peakAlpha, 1.35)
    alphaLut = new Uint8Array(256)
    for (let v = 0; v < 256; v++) alphaLut[v] = Math.min(255, Math.round(v * aScale))
  }
  if (!rgbLut && !alphaLut) return
  for (let i = 0; i < len; i += 4) {
    const a = data[i + 3]
    if (a === 0) continue
    if (rgbLut) {
      data[i] = rgbLut[data[i]]
      data[i + 1] = rgbLut[data[i + 1]]
      data[i + 2] = rgbLut[data[i + 2]]
    }
    if (alphaLut) data[i + 3] = alphaLut[a]
  }
}

function emitSubBitmap (seq, start, end, x, y, w, h, cw, ch, ab) {
  if (w > 0 && h > 0 && ab && typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
    normalizeBitmapSubRgba(ab, (end || 0) - (start || 0))
    try {
      const imgData = new ImageData(new Uint8ClampedArray(ab), w, h)
      createImageBitmap(imgData).then(bmp => {
        if (closed || seq !== activeSeq) {
          try { bmp.close() } catch (err) { void err }
          return
        }
        self.postMessage({ type: 'subBitmap', seq, start, end, x, y, w, h, cw, ch, bitmap: bmp, normalized: true }, [bmp])
      }).catch(() => {
        if (closed || seq !== activeSeq) return
        self.postMessage({ type: 'subBitmap', seq, start, end, x, y, w, h, cw, ch, buf: ab, normalized: true }, [ab])
      })
      return
    } catch (err) {
      void err
    }
    self.postMessage({ type: 'subBitmap', seq, start, end, x, y, w, h, cw, ch, buf: ab, normalized: true }, [ab])
    return
  }
  self.postMessage({ type: 'subBitmap', seq, start, end, x, y, w, h, cw, ch, buf: ab }, [ab])
}

function dispatchReadReq (req) {
  if (req & 1) {
    const force = (req & 2) !== 0
    const bIdx = req >>> 2
    if (pageHidden && !useMse) pumpHiddenPrefetch()
    else postReadBlock(bIdx, force)
  }
}

function pump () {
  pumping = false
  pumpQueuedMc = false
  pumpTimer = null
  pumpDelayMs = 0
  if (!configured || closed || eof || !wasm) return
  if (bufferedAhead()) return
  const useFast = Boolean(wasm.pt_step_fast && slotPtr)
  if (!useFast && shouldYieldForNextBlock()) {
    schedulePump(8)
    armWatchdog()
    return
  }

  const seq = activeSeq
  const tStart = performance.now()
  const maxSliceMs = 16
  let aheadNow = false
  for (let i = 0; i < 96; i++) {
    if (closed || seq !== activeSeq) return
    let code = 0
    let ptr = 0
    let len = 0
    let pts = 0
    let dur = 0
    let w = 0
    let h = 0
    let x = 0
    let y = 0
    let cw = 0
    let ch = 0
    let rate = 0
    let samples = 0
    let maxEvictCap = 0
    try {
      if (useFast) {
        const nowPerf = performance.now()
        code = wasm.pt_step_fast(
          (self.performance.timeOrigin || 0) + nowPerf,
          clockPlaying ? 1 : 0,
          streamingMode ? 1 : 0,
          (pageHidden && !useMse) ? 1 : 0,
          BigInt(streamLen),
          nowPerf,
          wcQueuedSpanSec,
          wcInFlight >>> 0
        )
        refreshSlotViews()
        const yFlags = slotU32[11]
        if (yFlags & 2) postReadBlock(yFlags >>> 2, false)
        if (code === ABI.step.yieldBlock) {
          schedulePump(8)
          armWatchdog()
          return
        }
        const readReq = slotU32[10]
        if (readReq) dispatchReadReq(readReq)
        pts = slotF64[0]
        dur = slotF64[1]
        maxEvictCap = slotF64[2]
        ptr = slotU32[0]
        len = slotU32[1]
        w = slotU32[2]
        h = slotU32[3]
        x = slotI32[4]
        y = slotI32[5]
        cw = slotU32[6]
        ch = slotU32[7]
        rate = slotU32[8]
        samples = slotU32[9]
        aheadNow = slotU32[12] !== 0
      } else {
        if (i > 0 && shouldYieldForNextBlock()) {
          schedulePump(8)
          armWatchdog()
          return
        }
        if (clockPlaying) wasm.pt_set_clock?.(workerMediaTime())
        code = wasm.pt_step()
        flushCacheReadReq()
      }
    } catch (err) {
      if (isWasmTrap(err)) {
        resetTrappedWasm()
        self.postMessage({ type: 'error', seq, error: 'Decoder trap recovered: ' + (err?.message || 'runtime error') })
        return
      }
      throw err
    }
    if (code === ABI.step.eof) {
      eof = true
      if (useWebCodecs && wcDecoder && wcDecoder.state === 'configured') {
        wcFlushAtDrain = true
        feedWebCodecs()
      } else {
        self.postMessage({ type: 'eof', seq })
      }
      return
    }
    if (code === ABI.step.yield) {
      // Slice budget spent skipping pre-seek TrueHD packets or hidden frames; yield to event loop and pump again.
      break
    }
    if (code < 0) {
      const err = readJson()
      self.postMessage({ type: 'error', seq, error: err.error || 'WASM decode failed' })
      eof = true
      return
    }
    if (!useFast) {
      ptr = wasm.pt_out_ptr() >>> 0
      len = wasm.pt_out_len() >>> 0
      pts = wasm.pt_out_pts()
      dur = wasm.pt_out_dur()
      w = wasm.pt_out_w() >>> 0
      h = wasm.pt_out_h() >>> 0
      x = wasm.pt_out_x() | 0
      y = wasm.pt_out_y() | 0
      cw = wasm.pt_out_cw() >>> 0
      ch = wasm.pt_out_ch() >>> 0
      rate = wasm.pt_out_rate() >>> 0
      samples = wasm.pt_out_samples() >>> 0
    }
    if (code === ABI.step.mseInit) {
      const { ab, len: n } = copyPooledSlice([], ptr, len)
      const exact = n === ab.byteLength ? ab : ab.slice(0, n)
      self.postMessage({ type: 'mseInit', seq, buf: exact }, [exact])
    } else if (code === ABI.step.mseSegment) {
      const { ab, len: n } = copyPooledSlice(freeMsePool, ptr, len)
      const keyPts = w !== 0xffffffff ? (w / 1000) : null
      const cap = useFast ? maxEvictCap : (wasm.pt_ctrl_max_evict_cap ? wasm.pt_ctrl_max_evict_cap(dur, 1.5) : 0)
      const wasmBytes = wasm && wasm.memory ? wasm.memory.buffer.byteLength : 0
      self.postMessage({
        type: 'mseSeg',
        seq,
        start: pts,
        end: dur,
        keyPts,
        maxEvictCap: cap,
        netBps: netEst.effectiveLinkBps(),
        srttMs: netEst.srttMs,
        wasmBytes,
        buf: ab,
        byteLen: n
      }, [ab])
    } else if (code === ABI.step.doviP5Params) {
      const { ab, len: n } = copyPooledSlice([], ptr, len)
      const exact = n === ab.byteLength ? ab : ab.slice(0, n)
      self.postMessage({ type: 'doviP5', seq, buf: exact }, [exact])
    } else if (code === ABI.step.mseAudioInit) {
      const { ab, len: n } = copyPooledSlice([], ptr, len)
      const exact = n === ab.byteLength ? ab : ab.slice(0, n)
      self.postMessage({ type: 'mseAudioInit', seq, rate, buf: exact }, [exact])
    } else if (code === ABI.step.mseAudioSegment) {
      const { ab, len: n } = copyPooledSlice([], ptr, len)
      const exact = n === ab.byteLength ? ab : ab.slice(0, n)
      self.postMessage({ type: 'mseAudioSeg', seq, start: pts, end: dur, rate, samples, buf: exact }, [exact])
    } else if (code === ABI.step.videoPacket) {
      if (useWebCodecs && !pageHidden) {
        enqueueWebCodecsPacket(ptr, len, pts, dur, w !== 0)
      }
    } else if (code === ABI.step.videoRgba || code === ABI.step.videoYuv420) {
      const isYuv = code === ABI.step.videoYuv420
      const matrix = isYuv ? x : 0
      const full = isYuv ? y !== 0 : false
      const { ab, len: n } = copyPooledSlice(freeVideoPool, ptr, len)
      if (isYuv && w > 0 && h > 0 && wasm?.pt_ctrl_crop_due?.(w >>> 0)) {
        probeCropInRust(new Uint8Array(ab, 0, Math.min(n, w * h)), w, h, w, h, false)
      }
      self.postMessage({ type: 'videoFrame', seq, pts, w, h, yuv: isYuv, matrix, full, buf: ab, byteLen: n }, [ab])
    } else if (code === ABI.step.audioPlanarF32) {
      const { ab, len: n } = copyPooledSlice(freeAudioPool, ptr, len)
      self.postMessage({ type: 'audioChunk', seq, pts, rate, samples, buf: ab, byteLen: n }, [ab])
    } else if (code === ABI.step.subText) {
      const text = dec.decode(new Uint8Array(wasm.memory.buffer, ptr, len))
      self.postMessage({ type: 'subText', seq, start: pts, end: dur, text })
    } else if (code === ABI.step.subBitmap) {
      const { ab, len: n } = copyPooledSlice([], ptr, len)
      const exact = n === ab.byteLength ? ab : ab.slice(0, n)
      emitSubBitmap(seq, pts, dur, x, y, w, h, cw, ch, exact)
    }
    if ((useFast ? aheadNow : bufferedAhead()) || (performance.now() - tStart) >= maxSliceMs) break
  }
  if (!(useFast ? aheadNow : bufferedAhead())) schedulePump(0)
  if (wasm?.pt_cache_last_posted_block) {
    const lb = wasm.pt_cache_last_posted_block() | 0
    if (lb >= 0) {
      const lbOff = lb * STREAM_BLOCK
      if (lbOff > lastReadOff) lastReadOff = lbOff
      if (prefetchAnchorBlock < 0) adoptDeferredPrefetchAnchor(lb)
    }
  }
  if (landingReads && seq >= latestQueuedSeq && wasm?.pt_cache_seek_offset) tellPlace(Number(wasm.pt_cache_seek_offset()))
  resumeContinuousStream()
  armWatchdog()
}

function adoptDeferredPrefetchAnchor (lb) {
  prefetchAnchorBlock = lb
  if (closed || eof || !configured) return
  const noActiveStream = !continuousStream || continuousStream.done || continuousStream.ctl.signal.aborted
  if (useContinuousStreamMode() && noActiveStream) {
    const contStart = Math.max(lastReadOff, lb * STREAM_BLOCK)
    if (contStart < streamLen) startContinuousStream(contStart, { exact: true, seq: activeSeq })
  }
  if (wasm?.pt_cache_block_state) pumpWorkerPrefetch(lb)
}

function mergeMkvMetaFromPayload (payload) {
  if (!payload || typeof payload !== 'object') return
  const base = mkvMeta || { segDataOff: 0, tsScaleNs: 1_000_000, videoTrackNum: 0, cuesStart: 0, cuesEnd: 0, duration: 0 }
  const segRaw = typeof payload.mkvSegmentDataOff === 'number' ? payload.mkvSegmentDataOff : payload.segDataOff
  const scaleRaw = typeof payload.mkvTimecodeScaleNs === 'number' ? payload.mkvTimecodeScaleNs : payload.tsScaleNs
  const trackRaw = typeof payload.mkvVideoTrackNum === 'number' ? payload.mkvVideoTrackNum : payload.videoTrackNum
  const next = {
    segDataOff: typeof segRaw === 'number' && segRaw > 0 ? segRaw : base.segDataOff,
    tsScaleNs: typeof scaleRaw === 'number' && scaleRaw > 0 ? scaleRaw : base.tsScaleNs,
    videoTrackNum: typeof trackRaw === 'number' && trackRaw >= 0 ? trackRaw : base.videoTrackNum,
    cuesStart: typeof payload.cuesStart === 'number' && payload.cuesStart > 0 ? payload.cuesStart : (base.cuesStart || deferredTailOffset),
    cuesEnd: typeof payload.cuesEnd === 'number' && payload.cuesEnd > 0 ? payload.cuesEnd : (base.cuesEnd || streamLen),
    duration: typeof payload.duration === 'number' && payload.duration > 0 ? payload.duration : base.duration
  }
  mkvMeta = next
}

// Set once a start configures after open; the engine choice is final from then on.
let startedSinceOpen = false

function isMseTypeAllowed (mseType, autoStart) {
  if (!mseType || autoStart?.preferMse === false) return false
  const list = autoStart?.mseCodecs
  if (!Array.isArray(list)) return true
  if (list.length === 0) return false
  const lower = String(mseType).toLowerCase()
  return list.some(c => {
    const token = String(c || '').toLowerCase().trim()
    return token.length > 0 && (lower === token || lower.includes(token))
  })
}

// Which hardware paths the opened tracks have: MSE (the page's codec list, plus the exact type when the worker has
// MediaSource) and WebCodecs. With MSE the WebCodecs probe runs in the background so MSE starts at once.
async function probeVideoPaths (payload, autoStart) {
  wcSetupHint = payload.webCodecs || null
  wcSetupPromise = null
  const workerMs = self.MediaSource || self.ManagedMediaSource
  const mseAllowed = isMseTypeAllowed(payload.mseType, autoStart) &&
    (typeof workerMs?.isTypeSupported !== 'function' || workerMs.isTypeSupported(payload.mseType))
  if (!mseAllowed) return { mseAllowed, wcSupported: await setupWebCodecsIfPossible(wcSetupHint) }
  if (!wcSetupHint || typeof self.VideoDecoder !== 'function') return { mseAllowed, wcSupported: false }
  wcSetupPromise = setupWebCodecsIfPossible(wcSetupHint)
  return { mseAllowed, wcSupported: true }
}

// Lite has no software video decoders: a default video with neither an MSE nor a WebCodecs path, an undecodable
// default audio track (`payload.needsFull`) or a container lite cannot open all need the full pack at open.
function needsFullPackAtOpen (rc, payload, mseAllowed, wcSupported) {
  if (rc === ABI?.step?.needsFull || payload?.needsFull === true) return true
  if (rc < 0) return false
  return typeof payload?.defaultVideo === 'number' && payload.defaultVideo >= 0 && !mseAllowed && !wcSupported
}

// The engine is fixed at open, so a configure that needs the full pack mid-stream never upgrades. A requested
// WebCodecs retry that could not open reports webCodecsError so the page returns to MSE; any other needsFull reports
// trackNeedsFull so the page can go back to the tracks that played.
function postConfigureError (rc, msg, fallback) {
  if (rc === ABI?.step?.needsFull && msg.allowWebCodecs && hasVideo && !useWebCodecs) {
    self.postMessage({ type: 'webCodecsError', seq: activeSeq })
    return
  }
  if (rc === ABI?.step?.needsFull) {
    self.postMessage({ type: 'trackNeedsFull', seq: activeSeq })
    return
  }
  self.postMessage({ type: 'error', seq: activeSeq, error: readJson().error || fallback })
}

function selectDefaultTracks (payload, autoStart, wcSupported) {
  const cfg = (autoStart && typeof autoStart === 'object') ? autoStart : {}
  const videoStream = typeof cfg.videoStream === 'number'
    ? (cfg.videoStream | 0)
    : (typeof payload?.defaultVideo === 'number' ? (payload.defaultVideo | 0) : -1)
  const audioStream = typeof cfg.audioStream === 'number'
    ? (cfg.audioStream | 0)
    : (typeof payload?.defaultAudio === 'number' ? (payload.defaultAudio | 0) : -1)
  const subStream = typeof cfg.subStream === 'number' ? (cfg.subStream | 0) : -1
  const canUseMse = Boolean(
    payload?.mseType &&
    isMseTypeAllowed(payload.mseType, cfg) &&
    (videoStream >= 0 || audioStream >= 0)
  )
  const canUseMseAudio = Boolean(
    canUseMse &&
    cfg.preferMseAudio &&
    audioStream >= 0 &&
    wasm?.pt_set_audio_mse
  )
  const allowWebCodecs = Boolean(
    !canUseMse &&
    videoStream >= 0 &&
    cfg.allowWebCodecs !== false &&
    wcSupported
  )
  const time = Math.max(0, Number(cfg.time) || 0)
  return {
    time,
    videoStream,
    audioStream,
    subStream,
    useMse: canUseMse,
    ...(canUseMseAudio ? { useMseAudio: true } : {}),
    allowWebCodecs
  }
}

async function runStart (msg, isAutoStart = false) {
  if (msg.seq && msg.seq < latestQueuedSeq) return
  const seq = msg.seq || activeSeq
  activeSeq = seq
  configured = false
  hasVideo = msg.videoStream >= 0
  useMse = Boolean(msg.useMse)
  useMseAudio = Boolean(useMse && msg.useMseAudio && msg.audioStream >= 0 && wasm?.pt_set_audio_mse)
  const startAt = Math.max(0, Number(msg.time) || 0)
  closeWebCodecs()
  if (!useMse && hasVideo && Boolean(msg.allowWebCodecs) && !wcConfig && (wcSetupPromise || wcSetupHint)) {
    await (wcSetupPromise || setupWebCodecsIfPossible(wcSetupHint))
    if (closed || seq < latestQueuedSeq) return
  }
  useWebCodecs = !useMse && hasVideo && Boolean(msg.allowWebCodecs) && openWebCodecsInstance(activeSeq, startAt)
  streamingMode = true
  playerPrimed = false
  mseBufferedAheadSec = 0
  if (startAt > 0) {
    wasm.pt_cache_reset_stream?.()
    if (continuousStream && !continuousStream.done && !continuousStream.ctl.signal.aborted) {
      if (continuousStream.activeBlock >= 0) wasm?.pt_cache_set_inflight?.(continuousStream.activeBlock >>> 0, 1)
      if (continuousStream.midBlockIdx >= 0) wasm?.pt_cache_set_inflight?.(continuousStream.midBlockIdx >>> 0, 1)
    }
  }
  clockPlaying = false
  eof = false
  if (msg.fullPack && wasmTier === 'lite' && !startedSinceOpen) {
    // The page found no hardware path for this video before its first frame (its exact MSE type check is stricter
    // than the codec list the worker had), so the load-time engine choice moves to the full pack here. Once a start
    // has configured, the engine is fixed and fullPack is ignored.
    self.postMessage({ type: 'stage', seq: activeSeq, status: 'Loading full codec pack…' })
    await upgradeToFullWasm(upgradePackFor(null, msg.videoStream))
    if (closed || seq < latestQueuedSeq) return
    refreshContinuousInflight()
  }
  const modeInt = useMse ? ABI.mode.mse : (useWebCodecs ? ABI.mode.webcodecs : ABI.mode.software)
  let rc = wasm.pt_configure(msg.videoStream, msg.audioStream, msg.subStream, modeInt)
  if (rc === ABI?.step?.needsFull && wasmCodecPack && !startedSinceOpen) {
    // A codec pack chosen at load time that cannot configure the selected tracks moves to the full engine before
    // the first frame; the engine is still fixed once a page start has configured.
    self.postMessage({ type: 'stage', seq: activeSeq, status: 'Loading full codec pack…' })
    await upgradeToFullWasm()
    if (closed || seq < latestQueuedSeq) return
    wasm.pt_cache_reset_stream?.()
    refreshContinuousInflight()
    rc = wasm.pt_configure(msg.videoStream, msg.audioStream, msg.subStream, modeInt)
  }
  if (rc < 0) {
    postConfigureError(rc, msg, 'Configure failed')
    return
  }
  // The worker's own auto-start may precede the page's exact MSE check, so only a page start fixes the engine.
  if (!isAutoStart) startedSinceOpen = true
  useMseAudio = Boolean(useMse && msg.useMseAudio && msg.audioStream >= 0 && wasm?.pt_set_audio_mse)
  wasm.pt_set_audio_mse?.(useMseAudio ? 1 : 0)
  syncMediaBpsToRust()
  headProbeBytes = null
  tailProbeBytes = null
  lastConfiguredKey = `${msg.videoStream}:${msg.audioStream}:${msg.subStream}:${modeInt}:${useMseAudio ? 1 : 0}`
  let landedBlock = 0
  let landedOff = 0
  let landedSecs = startAt
  if (startAt > 0) {
    const hadActive = abortWorkerPrefetch() || pendingAbortFlush
    pendingAbortFlush = false
    let earlyCue = null
    let earlyPreFetch = null
    const es = earlyStartState
    if (es && es.openGen === openGen && es.seq === seq && Math.abs(es.startAt - startAt) < 0.05) {
      if (es.cuePromise && !es.cue && !es.earlyTailRes) {
        await es.cuePromise
        if (closed || seq < latestQueuedSeq) { abortEarlyStart(); return }
      }
      earlyCue = es.cue
      if (es.earlyTailRes && !deferredTailLoaded) {
        tailProbeStart = es.earlyTailRes.start
        storeTailInRust(es.earlyTailRes.start, es.earlyTailRes.bytes)
        deferredTailLoaded = true
        wasm?.pt_prepare_mkv_cues?.()
      }
      if (es.targetResponsePromise && earlyCue && es.targetOff === earlyCue.clusterOff) {
        earlyPreFetch = {
          ctl: es.targetCtl,
          responsePromise: es.targetResponsePromise,
          startOff: es.targetOff,
          splitOff: es.targetSplitOff || 0,
          startedAt: es.targetStartedAt
        }
      } else {
        try { es.targetCtl?.abort?.() } catch {}
      }
      earlyStartState = null
    } else {
      abortEarlyStart()
    }
    let binaryCue = null
    const abortEarlyPreFetch = () => { try { earlyPreFetch?.ctl?.abort?.() } catch {} }
    if (deferredTailOffset > 0 && !deferredTailLoaded) {
      if (deferredTailTimer !== null) { clearTimeout(deferredTailTimer); deferredTailTimer = null }
      if (earlyCue && canUseBinaryCueSeek()) {
        injectMkvCueInWasm(earlyCue)
        binaryCue = earlyCue
      } else if (canUseBinaryCueSeek()) {
        binaryCue = await resolveHugeCuesSeek(startAt, seq)
        if (closed || seq < latestQueuedSeq) return abortEarlyPreFetch()
      }
      if (!binaryCue) {
        await Promise.race([startDeferredTailFetch(true), new Promise(r => setTimeout(() => r(false), 10000))])
        if (closed || seq < latestQueuedSeq) return abortEarlyPreFetch()
        wasm?.pt_prepare_mkv_cues?.()
      }
    }
    const hasRustHint = Boolean(wasm?.pt_seek_hint && wasm.pt_seek_hint(startAt) === 1)
    const hasHint = Boolean(binaryCue) || hasRustHint || Boolean(earlyCue)
    if (hadActive && !hasHint) await new Promise(r => setTimeout(r, 0))
    if (closed || seq < latestQueuedSeq) {
      try { earlyPreFetch?.ctl?.abort?.() } catch {}
      return
    }
    lastSeekReadStart = -1
    lastSeekReadEnd = -1
    seekPartialBlock = -1
    seekPartialEndBlock = -1
    seekPartialComplete = false
    let activeBurst = null
    let hintClusterOff = -1
    if (hasHint) {
      if (binaryCue) {
        hintClusterOff = binaryCue.clusterOff
      } else if (hasRustHint) {
        hintClusterOff = wasm.pt_out_dur ? wasm.pt_out_dur() : -1
      } else if (earlyCue) {
        hintClusterOff = earlyCue.clusterOff
      }
      const hintRelPos = binaryCue
        ? (binaryCue.relPos || 0)
        : (hasRustHint ? (wasm.pt_out_w ? (wasm.pt_out_w() >>> 0) : 0) : (earlyCue?.relPos || 0))
      if (hintClusterOff >= 0 && hintClusterOff < streamLen) {
        const prep = await prepareSeekHintData(hintClusterOff, hintRelPos, seq, earlyPreFetch)
        earlyPreFetch = null
        if (prep.aborted) return
        activeBurst = prep.activeBurst
      } else {
        try { earlyPreFetch?.ctl?.abort?.() } catch {}
        earlyPreFetch = null
      }
    } else {
      try { earlyPreFetch?.ctl?.abort?.() } catch {}
      earlyPreFetch = null
    }
    inSeekProbe = true
    try {
      const usedClusterSeek = binaryCue ? callSeekClusterOff(startAt, binaryCue.clusterOff, binaryCue.timeSecs, 0, 1) : false
      if (!usedClusterSeek) wasm.pt_seek(startAt)
      if (usedClusterSeek && wasm.pt_out_pts) {
        const outPts = wasm.pt_out_pts()
        if (Number.isFinite(outPts) && outPts >= 0) landedSecs = outPts
      }
    } finally {
      inSeekProbe = false
    }
    const seekOff = wasm.pt_cache_seek_offset ? Number(wasm.pt_cache_seek_offset()) : (hintClusterOff >= 0 ? hintClusterOff : -1)
    landedOff = seekOff >= 0 ? seekOff : hintClusterOff
    // Discard any stale readBlock request queued during pt_seek so kickPrefetchAfterSeek
    // launches mid-block tail fetch FIRST instead of a redundant full 2 MiB block download.
    wasm.pt_cache_take_read_req?.()
    if (activeBurst && hintClusterOff >= 0 && (seekOff < 0 || (seekOff >= hintClusterOff && seekOff < activeBurst.burstEnd))) {
      landedBlock = Math.floor((seekOff >= 0 ? seekOff : hintClusterOff) / STREAM_BLOCK)
      lastReadOff = seekOff >= 0 ? seekOff : hintClusterOff
      if (activeBurst.isDone()) pumpWorkerPrefetch(activeBurst.endBlk + 1)
      if (!workerPrefetch) self.postMessage({ type: 'readBlock', block: landedBlock >>> 0, force: false })
    } else {
      landedBlock = kickPrefetchAfterSeek(seekOff)
    }
  } else {
    abortEarlyStart()
    if (wasm?.pt_cache_block_state) {
      lastReadOff = 0
      pumpWorkerPrefetch(0)
      if (deferredTailOffset > 0 && !deferredTailLoaded) scheduleDeferredTailFetch(2500)
    }
  }
  prefetchAnchorBlock = landedBlock
  tellPlace(landedOff)
  configured = true
  resumeContinuousStream()
  if (wasm?.pt_cache_block_state) pumpWorkerPrefetch(prefetchAnchorBlock)
  wasm.pt_set_clock?.(landedSecs)
  wasm.pt_set_hidden?.((pageHidden && !useMse) ? 1 : 0)
  if (isAutoStart) {
    clearScheduledPump()
    pump()
  } else {
    schedulePump(0)
  }
  armWatchdog()
}

async function handleCmd (msg) {
  if (msg.cmd === 'warmup') {
    await ensureWasm(msg.wasmUrl, true)
    self.postMessage({ type: 'warm', tier: wasmTier, streamBlock: STREAM_BLOCK, limits: ABI?.limits })
  } else if (msg.cmd === 'open') {
    closed = true
    clearScheduledPump()
    lastMseCtrlPostAt = 0
    lastPostedNetBps = 0
    lastPostedSrttMs = 0
    abortEarlyStart()
    abortCueSearch()
    abortSubBackfill()
    abortSeekPrewarm(true)
    abortHiddenPrefetch()
    abortWorkerPrefetch()
    closeWebCodecs()
    freeVideoPool.length = 0
    freeAudioPool.length = 0
    freeMsePool.length = 0
    if (wasm) {
      try { wasm.pt_close() } catch (err) { void err }
    }
    closed = false
    configured = false
    eof = false
    streamingMode = false
    clockPlaying = false
    pageHidden = false
    playerPrimed = false
    mseBufferedAheadSec = 0
    useMseAudio = false
    mediaDurationSec = 0
    prefetchAnchorBlock = 0
    lastReadOff = 0
    lastSeekReadStart = -1
    lastSeekReadEnd = -1
    seekPartialBlock = -1
    seekPartialEndBlock = -1
    seekPartialComplete = false
    lastConfiguredKey = ''
    wcConfig = null
    wcSetupPromise = null
    wcSetupHint = null
    useWebCodecs = false
    activeSeq = msg.seq || 1
    const myOpenGen = ++openGen
    startedSinceOpen = false
    resetBinaryCueCache()
    mkvMeta = null
    mediaDurationSec = 0
    useMseAudio = false
    if (msg.streamUrl !== streamUrl) netEst.reset()
    streamUrl = msg.streamUrl
    lastOpenExt = msg.ext || ''
    nativeDoviP5 = msg.autoStart?.nativeDoviP5 === true
    abortDeferredTail()
    headProbeBytes = null
    tailProbeBytes = null
    tailProbeStart = 0
    if (!wasm) self.postMessage({ type: 'stage', seq: activeSeq, status: 'Loading player…' })
    // Launch WASM compile/instantiation and the initial byte Range stream 100% in parallel.
    const wasmPromise = ensureWasm(msg.wasmUrl, true)
    self.postMessage({ type: 'stage', seq: activeSeq, status: 'Opening stream…' })
    const openStartAt = Math.max(0, Number(msg.autoStart?.time) || 0)
    await probeStream(streamUrl, wasmPromise, openStartAt)
    if (closed || activeSeq !== (msg.seq || 1)) return
    self.postMessage({ type: 'stage', seq: activeSeq, status: 'Reading tracks…' })
    let { rc, payload } = openInActiveWasm(lastOpenExt)
    // The engine is chosen once, here, before the first frame: the lite pack has no software video decoders, so a
    // video with neither an MSE nor a WebCodecs path needs a codec pack (or the full engine) now. Playback never
    // upgrades mid-stream.
    let paths = rc >= 0 ? await probeVideoPaths(payload, msg.autoStart) : { mseAllowed: false, wcSupported: false }
    if (closed || activeSeq !== (msg.seq || 1) || myOpenGen !== openGen) return
    for (let hop = 0; hop < 2; hop++) {
      // A codec pack already decodes its video codec in software; only its own needsFull moves on to the full engine.
      const needsMore = wasmTier === 'lite'
        ? needsFullPackAtOpen(rc, payload, paths.mseAllowed, paths.wcSupported)
        : Boolean(wasmCodecPack) && (rc === ABI?.step?.needsFull || payload?.needsFull === true)
      if (!needsMore) break
      self.postMessage({ type: 'stage', seq: activeSeq, status: 'Loading full codec pack…' })
      payload = await upgradeToFullWasm(upgradePackFor(payload, payload?.defaultVideo))
      // A close or newer open queues behind this one but bumps openGen on arrival.
      if (closed || activeSeq !== (msg.seq || 1) || myOpenGen !== openGen) return
      rc = 0
      // A container lite could not open had no WebCodecs hint yet; probe the full engine's tracks.
      paths = await probeVideoPaths(payload, msg.autoStart)
      if (closed || activeSeq !== (msg.seq || 1) || myOpenGen !== openGen) return
    }
    const wcSupported = paths.wcSupported
    if (rc < 0) {
      self.postMessage({ type: 'error', seq: msg.seq, error: payload.error || 'Failed to open media' })
      return
    }
    manifestTracks = Array.isArray(payload?.tracks) ? payload.tracks : []
    if (typeof payload.deferredTailOffset === 'number' && payload.deferredTailOffset > 0 && streamLen > payload.deferredTailOffset) {
      deferredTailOffset = payload.deferredTailOffset
      deferredTailLoaded = false
    }
    if (typeof payload.duration === 'number' && payload.duration > 0) {
      mediaDurationSec = payload.duration
    }
    mergeMkvMetaFromPayload(payload)
    syncMediaBpsToRust()
    const autoSelection = msg.autoStart ? selectDefaultTracks(payload, msg.autoStart, wcSupported) : null
    const initNetBps = netEst.effectiveLinkBps()
    const initSrttMs = netEst.srttMs
    const initWasmBytes = wasm && wasm.memory ? wasm.memory.buffer.byteLength : 0
    self.postMessage({
      type: 'manifest',
      seq: msg.seq,
      manifest: payload,
      byteLength: streamLen,
      streamBlock: STREAM_BLOCK,
      limits: ABI?.limits,
      workerPrefetch: Boolean(wasm?.pt_cache_block_state),
      webCodecsSupported: wcSupported,
      ...(initNetBps > 0 ? { netBps: initNetBps } : {}),
      ...(initSrttMs > 0 ? { srttMs: initSrttMs } : {}),
      ...(initWasmBytes > 0 ? { wasmBytes: initWasmBytes } : {}),
      ...(autoSelection ? { autoStarted: autoSelection } : {})
    })
    if (autoSelection) {
      await runStart({ ...autoSelection, seq: activeSeq }, true)
    }
  } else if (msg.cmd === 'start') {
    await runStart(msg, false)
  } else if (msg.cmd === 'seek') {
    // Coalesce scrub storms: skip obsolete seeks queued behind an earlier blocking Range read.
    if (msg.seq && msg.seq < latestQueuedSeq) return
    const seq = msg.seq
    activeSeq = seq
    configured = false
    hasVideo = msg.videoStream >= 0
    useMse = Boolean(msg.useMse)
    useMseAudio = Boolean(useMse && msg.useMseAudio && msg.audioStream >= 0 && wasm?.pt_set_audio_mse)
    abortEarlyStart()
    abortCueSearch()
    abortSubBackfill()
    abortHiddenPrefetch()
    closeWebCodecs()
    const target = Math.max(0, Number(msg.time) || 0)
    if (!useMse && hasVideo && Boolean(msg.allowWebCodecs) && !wcConfig && (wcSetupPromise || wcSetupHint)) {
      await (wcSetupPromise || setupWebCodecsIfPossible(wcSetupHint))
      if (closed || seq < latestQueuedSeq) return
    }
    useWebCodecs = !useMse && hasVideo && Boolean(msg.allowWebCodecs) && openWebCodecsInstance(activeSeq, target)
    streamingMode = true
    playerPrimed = false
    mseBufferedAheadSec = 0
    wasm.pt_cache_reset_stream?.()
    if (continuousStream && !continuousStream.done && !continuousStream.ctl.signal.aborted) {
      if (continuousStream.activeBlock >= 0) wasm?.pt_cache_set_inflight?.(continuousStream.activeBlock >>> 0, 1)
      if (continuousStream.midBlockIdx >= 0) wasm?.pt_cache_set_inflight?.(continuousStream.midBlockIdx >>> 0, 1)
    }
    clockPlaying = false
    eof = false
    const modeInt = useMse ? ABI.mode.mse : (useWebCodecs ? ABI.mode.webcodecs : ABI.mode.software)
    const cfgKey = `${msg.videoStream}:${msg.audioStream}:${msg.subStream}:${modeInt}:${useMseAudio ? 1 : 0}`
    const sameCfg = cfgKey === lastConfiguredKey
    if (!sameCfg) {
      const rc = wasm.pt_configure(msg.videoStream, msg.audioStream, msg.subStream, modeInt)
      if (rc < 0) {
        postConfigureError(rc, msg, 'Seek configure failed')
        return
      }
      lastConfiguredKey = cfgKey
    }
    useMseAudio = Boolean(useMse && msg.useMseAudio && msg.audioStream >= 0 && wasm?.pt_set_audio_mse)
    wasm.pt_set_audio_mse?.(useMseAudio ? 1 : 0)
    const hadActive = abortWorkerPrefetch() || pendingAbortFlush
    pendingAbortFlush = false
    let binaryCue = null
    if (deferredTailOffset > 0 && !deferredTailLoaded) {
      if (deferredTailTimer !== null) { clearTimeout(deferredTailTimer); deferredTailTimer = null }
      if (canUseBinaryCueSeek()) {
        binaryCue = await resolveHugeCuesSeek(target, seq)
        if (closed || seq < latestQueuedSeq) return
      }
      if (!binaryCue) {
        await Promise.race([startDeferredTailFetch(true), new Promise(r => setTimeout(() => r(false), 10000))])
        if (closed || seq < latestQueuedSeq) return
        wasm?.pt_prepare_mkv_cues?.()
      }
    }
    const hasHint = Boolean(binaryCue) || Boolean(wasm?.pt_seek_hint && wasm.pt_seek_hint(target) === 1)
    if (hadActive && !hasHint) await new Promise(r => setTimeout(r, 0))
    if (closed || seq < latestQueuedSeq) return
    lastSeekReadStart = -1
    lastSeekReadEnd = -1
    seekPartialBlock = -1
    seekPartialEndBlock = -1
    seekPartialComplete = false
    let activeBurst = null
    let hintClusterOff = -1
    if (hasHint) {
      hintClusterOff = binaryCue ? binaryCue.clusterOff : (wasm.pt_out_dur ? wasm.pt_out_dur() : -1)
      const relPos = binaryCue ? (binaryCue.relPos || 0) : (wasm.pt_out_w ? (wasm.pt_out_w() >>> 0) : 0)
      const prep = await prepareSeekHintData(hintClusterOff, relPos, seq)
      if (prep.aborted) return
      activeBurst = prep.activeBurst
    } else {
      abortSeekPrewarm(true)
    }
    inSeekProbe = true
    let landedSecs = target
    const snapFlag = msg.snapKeyframe ? 1 : 0
    const emitInit = (msg.reuseSb && sameCfg) ? 0 : 1
    try {
      const usedClusterSeek = binaryCue ? callSeekClusterOff(target, binaryCue.clusterOff, binaryCue.timeSecs, snapFlag, emitInit) : false
      if (usedClusterSeek) {
        const outPts = wasm.pt_out_pts ? wasm.pt_out_pts() : (snapFlag ? binaryCue.timeSecs : target)
        if (Number.isFinite(outPts) && outPts >= 0) landedSecs = outPts
      } else if (wasm.pt_seek_ex) {
        wasm.pt_seek_ex(target, snapFlag, emitInit)
        const outPts = wasm.pt_out_pts ? wasm.pt_out_pts() : target
        if (Number.isFinite(outPts) && outPts >= 0) landedSecs = outPts
      } else {
        wasm.pt_seek(target)
      }
    } finally {
      inSeekProbe = false
    }
    const seekOff = wasm.pt_cache_seek_offset ? Number(wasm.pt_cache_seek_offset()) : (binaryCue ? binaryCue.clusterOff : -1)
    // Discard any stale readBlock request queued during pt_seek so kickPrefetchAfterSeek
    // launches mid-block tail fetch FIRST instead of a redundant full 2 MiB block download.
    wasm.pt_cache_take_read_req?.()
    if (activeBurst && (seekOff < 0 || (seekOff >= hintClusterOff && seekOff < activeBurst.burstEnd))) {
      prefetchAnchorBlock = Math.floor((seekOff >= 0 ? seekOff : hintClusterOff) / STREAM_BLOCK)
      lastReadOff = seekOff >= 0 ? seekOff : hintClusterOff
      if (activeBurst.isDone()) pumpWorkerPrefetch(activeBurst.endBlk + 1)
      if (!workerPrefetch) self.postMessage({ type: 'readBlock', block: prefetchAnchorBlock >>> 0, force: false })
    } else {
      prefetchAnchorBlock = kickPrefetchAfterSeek(seekOff)
    }
    tellPlace(seekOff >= 0 ? seekOff : hintClusterOff)
    configured = true
    if (prefetchAnchorBlock >= 0) {
      resumeContinuousStream()
      if (wasm?.pt_cache_block_state) pumpWorkerPrefetch(prefetchAnchorBlock)
    }
    wasm.pt_set_clock?.(landedSecs)
    wasm.pt_set_hidden?.((pageHidden && !useMse) ? 1 : 0)
    self.postMessage({ type: 'flushed', seq: activeSeq, time: landedSecs })
    // Prewarmed seeks (known cached anchor) pump synchronously for sub-50ms latency;
    // uncached seeks (e.g. MP4 unknown target offset) yield one micro-turn via MessageChannel
    // so rapid back-to-back seeks coalesce cleanly instead of blocking behind the 1st seek.
    if (!activeBurst && prefetchAnchorBlock >= 0) {
      clearScheduledPump()
      pump()
    } else {
      schedulePump(0)
    }
    armWatchdog()
  } else if (msg.cmd === 'clock' || msg.cmd === 'consumed') {
    applyClock(msg)
  } else if (msg.cmd === 'mem') {
    const stats = wasm?.pt_ctrl_crop_stats ? BigInt(wasm.pt_ctrl_crop_stats()) : 0n
    const cropReadbacks = Number((stats >> 32n) & 0xffffffffn)
    const streamCropSame = Number(stats & 0xffffffffn)
    const blocks = wasm?.pt_cache_block_count ? (wasm.pt_cache_block_count() >>> 0) : 0
    self.postMessage({ type: 'mem', tier: wasmTier, wasm: wasm && wasm.memory ? wasm.memory.buffer.byteLength : 0, blocks, videoPool: freeVideoPool.length, audioPool: freeAudioPool.length, msePool: freeMsePool.length, pageHidden, cropReadbacks, streamCropSame })
  } else if (msg.cmd === 'block') {
    if (msg.buf && msg.buf.byteLength > 0) storeBlockInRust(Number(msg.block) || 0, new Uint8Array(msg.buf))
  } else if (msg.cmd === 'close') {
    if (watchdog !== null) { clearTimeout(watchdog); watchdog = null }
    clearScheduledPump()
    lastMseCtrlPostAt = 0
    lastPostedNetBps = 0
    lastPostedSrttMs = 0
    openGen++
    resetBinaryCueCache()
    mkvMeta = null
    abortPrewarm()
    abortEarlyStart()
    abortCueSearch()
    abortSubBackfill()
    abortSeekPrewarm(true)
    abortDeferredTail()
    abortHiddenPrefetch()
    abortWorkerPrefetch()
    closed = true
    eof = true
    clockPlaying = false
    streamingMode = false
    pageHidden = false
    playerPrimed = false
    mseBufferedAheadSec = 0
    useMseAudio = false
    mediaDurationSec = 0
    lastReadOff = 0
    lastSeekReadStart = -1
    lastSeekReadEnd = -1
    seekPartialBlock = -1
    seekPartialEndBlock = -1
    seekPartialComplete = false
    lastConfiguredKey = ''
    headProbeBytes = null
    tailProbeBytes = null
    tailProbeStart = 0
    wcSetupPromise = null
    wcSetupHint = null
    freeVideoPool.length = 0
    freeAudioPool.length = 0
    freeMsePool.length = 0
    closeWebCodecs()
    wasm?.pt_cache_clear_all?.()
    if (wasm) {
      try { wasm.pt_close() } catch (err) { void err }
    }
  }
}

function kickPrefetchAfterSeek (seekOff = -1) {
  const lastBlk = wasm?.pt_cache_last_posted_block ? (wasm.pt_cache_last_posted_block() | 0) : -1
  if (!wasm?.pt_cache_block_state) return Math.max(0, lastBlk)
  // Prefer the exact demuxer landing cursor (`seekOff`) over `lastSeekReadEnd` whenever `seekOff`
  // is known and wasn't already covered contiguously by a forward sync probe in the same block.
  let startOff = -1
  if (seekOff >= 0 && seekOff < streamLen) {
    const seekBlk = Math.floor(seekOff / STREAM_BLOCK)
    const readBlk = lastSeekReadEnd > 0 ? Math.floor((lastSeekReadEnd - 1) / STREAM_BLOCK) : -1
    const coversSeek = lastSeekReadEnd > seekOff && (readBlk === seekBlk || (lastSeekReadStart >= 0 && lastSeekReadStart <= seekOff && readBlk > seekBlk))
    startOff = coversSeek ? lastSeekReadEnd : seekOff
  } else if (lastSeekReadEnd > 0 && lastSeekReadEnd < streamLen) {
    startOff = lastSeekReadEnd
  }
  // When neither seekOff nor lastSeekReadEnd is known (e.g. MP4 in-memory moov seek),
  // do NOT launch prefetch at stale pre-seek block 0 — wait for the first post-seek demux read
  // to reveal the true target byte offset so HTTP/1.1 sockets stay free and never deadlock.
  if (startOff < 0) {
    prefetchAnchorBlock = -1
    lastReadOff = 0
    return -1
  }
  if (useContinuousStreamMode()) {
    const resolvedOff = (startOff >= 0 && startOff < streamLen)
      ? startOff
      : Math.max(0, lastBlk) * STREAM_BLOCK
    const anchor = Math.floor(resolvedOff / STREAM_BLOCK)
    lastReadOff = resolvedOff
    prefetchAnchorBlock = anchor
    const st = continuousStream
    const alreadyCovers = Boolean(
      st && !st.done && !st.ctl.signal.aborted &&
      resolvedOff >= st.startOff &&
      resolvedOff <= st.cursor + 2 * STREAM_BLOCK
    )
    if (!alreadyCovers && resolvedOff < streamLen) {
      startContinuousStream(resolvedOff, { exact: true, seq: activeSeq })
    } else {
      resumeContinuousStream()
    }
    if (!workerPrefetch) self.postMessage({ type: 'readBlock', block: anchor >>> 0, force: false })
    return anchor
  }
  if (startOff >= 0 && startOff < streamLen) {
    const blk = Math.floor(startOff / STREAM_BLOCK)
    const blockStart = blk * STREAM_BLOCK
    const blockEnd = Math.min(streamLen, blockStart + STREAM_BLOCK)
    const blkOff = startOff - blockStart
    const valid = blockValidLenInRust(blk)
    if (!isBlockCompleteInRust(blk) && blkOff > 0 && valid <= blkOff && startOff < blockEnd) {
      // Mid-block seek landing: stream ONLY [startOff..blockEnd) straight into partial_data
      // (zero wasted download of bytes before the seek target!) and pipeline blk + 1 in parallel.
      abortStaleWorkerPrefetch(blk)
      prefetchAnchorBlock = blk
      startWorkerTailFetch(blk, startOff, blockEnd)
      pumpWorkerPrefetch(blk)
      if (!workerPrefetch) self.postMessage({ type: 'readBlock', block: blk >>> 0, force: false })
      return blk
    }
    const nextAnchor = startOff >= blockEnd ? blk + 1 : blk
    abortStaleWorkerPrefetch(nextAnchor)
    pumpWorkerPrefetch(nextAnchor)
    if (!workerPrefetch) self.postMessage({ type: 'readBlock', block: nextAnchor >>> 0, force: false })
    return nextAnchor
  }
  const anchor = Math.max(0, lastBlk)
  abortStaleWorkerPrefetch(anchor)
  pumpWorkerPrefetch(anchor)
  if (!workerPrefetch) self.postMessage({ type: 'readBlock', block: anchor >>> 0, force: false })
  return anchor
}

// The page's clock report: `clock` sets the play state, `consumed` also returns the queue credit it played out.
function applyClock (msg) {
  const isConsumed = msg.cmd === 'consumed'
  const vSec = isConsumed ? (Number(msg.videoSec) || 0) : 0
  const aSec = isConsumed ? (Number(msg.audioSec) || 0) : 0
  if (typeof msg.playing === 'boolean') clockPlaying = msg.playing
  else if (!isConsumed) clockPlaying = Boolean(msg.playing)
  const prevPrimed = playerPrimed
  if (typeof msg.primed === 'boolean') playerPrimed = msg.primed
  if (typeof msg.mseBufferedAhead === 'number' && Number.isFinite(msg.mseBufferedAhead)) {
    mseBufferedAheadSec = msg.mseBufferedAhead
  }
  const t = typeof msg.time === 'number' ? Math.max(0, msg.time) : -1
  if (typeof msg.setAudioQueued === 'number' && wasm && wasm.pt_ctrl_set_audio_queued) {
    wasm.pt_ctrl_set_audio_queued(msg.setAudioQueued)
  }
  if (wasm && wasm.pt_ctrl_apply_clock) {
    wasm.pt_ctrl_apply_clock(t, nowWall(), clockPlaying ? 1 : 0, vSec, aSec)
  }
  syncNetBpsToRust()
  if (useMse && typeof msg.vt === 'number' && wasm && wasm.pt_ctrl_mse_tick) {
    const rc = wasm.pt_ctrl_mse_tick(
      t >= 0 ? t : workerMediaTime(),
      msg.vt,
      typeof msg.b0 === 'number' ? msg.b0 : -1,
      typeof msg.bEnd === 'number' ? msg.bEnd : -1,
      msg.readyState >>> 0,
      msg.mseStalled ? 1 : 0,
      msg.canHardSync ? 1 : 0,
      Number(msg.duration) || 0,
      msg.rebuffering ? 1 : 0,
      Number(msg.mseBufferedAhead) || 0,
      Number(msg.audioQueuedAhead) || 0,
      eof ? 1 : 0
    )
    if (rc > 0) {
      const evictTo = wasm.pt_out_pts()
      const snapTo = wasm.pt_out_dur()
      const rate = (wasm.pt_out_w() >>> 0) / 1000
      const maxEvictCap = (wasm.pt_out_h() >>> 0) / 1000
      const exitRebuffer = (wasm.pt_out_x() | 0) !== 0
      const curNetBps = netEst.effectiveLinkBps()
      const curSrttMs = netEst.srttMs
      const nowPerf = performance.now()
      const isNoop = evictTo === 0 && snapTo < 0 && !exitRebuffer
      const netChanged =
        (curNetBps > 0 && Math.abs(curNetBps - lastPostedNetBps) > Math.max(250_000, lastPostedNetBps * 0.15)) ||
        (curSrttMs > 0 && Math.abs(curSrttMs - lastPostedSrttMs) > Math.max(15, lastPostedSrttMs * 0.25))
      const heartbeatDue = (nowPerf - lastMseCtrlPostAt) >= 1000
      if (!isNoop || netChanged || heartbeatDue) {
        lastMseCtrlPostAt = nowPerf
        if (curNetBps > 0) lastPostedNetBps = curNetBps
        if (curSrttMs > 0) lastPostedSrttMs = curSrttMs
        const wasmBytes = wasm && wasm.memory ? wasm.memory.buffer.byteLength : 0
        self.postMessage({
          type: 'mseCtrl',
          seq: activeSeq,
          evictTo,
          snapTo,
          rate,
          maxEvictCap,
          exitRebuffer,
          ...(curNetBps > 0 ? { netBps: curNetBps } : {}),
          ...(curSrttMs > 0 ? { srttMs: curSrttMs } : {}),
          ...(wasmBytes > 0 ? { wasmBytes } : {})
        })
      }
    }
  }
  if (msg.returnSync && wasm && wasm.pt_ctrl_return_sync) {
    const target = t >= 0 ? t : workerMediaTime()
    const mode = wasm.pt_ctrl_return_sync(
      useMse ? 1 : 0,
      msg.wasHidden ? 1 : 0,
      msg.isAvi ? 1 : 0,
      target,
      typeof msg.vt === 'number' ? msg.vt : 0,
      Number(msg.mseBufferedAtAudio) || 0,
      msg.sbUpdating ? 1 : 0
    ) >>> 0
    self.postMessage({ type: 'returnCtrl', seq: activeSeq, mode, target })
  }
  if (typeof msg.hidden === 'boolean') setPageHidden(msg.hidden)
  if (wasm?.pt_cache_block_state && streamingMode) {
    const lastBlk = wasm.pt_cache_last_posted_block ? (wasm.pt_cache_last_posted_block() | 0) : -1
    if (lastBlk > prefetchAnchorBlock) prefetchAnchorBlock = lastBlk
    if (lastBlk >= 0) {
      const bOff = lastBlk * STREAM_BLOCK
      if (bOff > lastReadOff) lastReadOff = bOff
      resumeContinuousStream()
    }
    if (!prevPrimed && playerPrimed || mseBufferedAheadSec >= 1.5 || lastBlk >= 0) {
      pumpWorkerPrefetch(prefetchAnchorBlock)
    }
  }
  if (!prevPrimed && playerPrimed && deferredTailOffset > 0 && !deferredTailLoaded) {
    if (deferredTailTimer !== null) { clearTimeout(deferredTailTimer); deferredTailTimer = null }
    scheduleDeferredTailFetch(250)
  }
  if (!eof && !bufferedAhead()) schedulePump(0)
  if (clockPlaying) armWatchdog()
}

function drainBackfilledSubtitles (count) {
  if (!wasm || !ABI || closed || !wasm.pt_step) return
  const seq = activeSeq
  const limit = Math.min(count, 64)
  for (let i = 0; i < limit; i++) {
    const code = wasm.pt_step()
    if (code !== ABI.step.subText && code !== ABI.step.subBitmap) break
    const ptr = wasm.pt_out_ptr() >>> 0
    const len = wasm.pt_out_len() >>> 0
    const pts = wasm.pt_out_pts()
    const dur = wasm.pt_out_dur()
    if (code === ABI.step.subText) {
      const text = dec.decode(new Uint8Array(wasm.memory.buffer, ptr, len))
      self.postMessage({ type: 'subText', seq, start: pts, end: dur, text })
    } else {
      const w = wasm.pt_out_w() >>> 0
      const h = wasm.pt_out_h() >>> 0
      const x = wasm.pt_out_x() | 0
      const y = wasm.pt_out_y() | 0
      const cw = wasm.pt_out_cw() >>> 0
      const ch = wasm.pt_out_ch() >>> 0
      const { ab, len: n } = copyPooledSlice([], ptr, len)
      const exact = n === ab.byteLength ? ab : ab.slice(0, n)
      emitSubBitmap(seq, pts, dur, x, y, w, h, cw, ch, exact)
    }
  }
}

let cmdChain = Promise.resolve()
self.onmessage = ev => {
  const msg = ev.data || {}
  if ((msg.cmd === 'open' || msg.cmd === 'start' || msg.cmd === 'seek') && msg.seq) {
    if (msg.seq > latestQueuedSeq) latestQueuedSeq = msg.seq
  }
  // Abort stale fetches synchronously on arrival (before cmdChain) so Chromium tears down old
  // HTTP/1.1 Range streams immediately during rapid scrub storms instead of burning bandwidth.
  if (msg.cmd === 'prewarm') {
    if (msg.wasmUrl && !wasm && !wasmLiteReady && !wasmFullReady) ensureWasm(msg.wasmUrl, true).catch(() => {})
    if (msg.streamUrl) startPrewarm(msg.streamUrl)
    return
  }
  if (msg.cmd === 'prewarmSeek') {
    startSeekPrewarm(Number(msg.time) || 0)
    return
  }
  if (msg.cmd === 'seek' || msg.cmd === 'close' || msg.cmd === 'open') {
    placeCtl?.abort()
    if (msg.cmd === 'close') abortPrewarm()
    if (msg.cmd === 'close' || msg.cmd === 'open') {
      openGen++
      resetBinaryCueCache()
      abortDeferredTail()
      abortSeekPrewarm(true)
    }
    abortCueSearch()
    abortSubBackfill()
    abortHiddenPrefetch()
    abortWorkerPrefetch()
  }
  // Fast lock-free buffer & GPU surface recycling bypasses the async command queue
  if (msg.cmd === 'releaseHwFrame') {
    if (msg.seq === activeSeq) wcInFlight = Math.max(0, wcInFlight - 1)
    feedWebCodecs()
    if (configured && !closed && !eof && !bufferedAhead()) schedulePump(0)
    return
  }
  if (msg.cmd === 'evictCut' && wasm && wasm.pt_ctrl_evict_cut) {
    const cut = wasm.pt_ctrl_evict_cut(Number(msg.now) || 0, Number(msg.keepBehind) || 1.5, Number(msg.b0) || 0, Number(msg.bEnd) || 0)
    const maxEvictCap = wasm.pt_ctrl_max_evict_cap ? wasm.pt_ctrl_max_evict_cap(Number(msg.now) || 0, Number(msg.keepBehind) || 1.5) : 0
    self.postMessage({ type: 'mseCtrl', seq: activeSeq, evictTo: cut, snapTo: -1, rate: 1, maxEvictCap, exitRebuffer: false })
    return
  }
  if (msg.cmd === 'recycleVideo') {
    recyclePool(freeVideoPool, msg.buf, 6)
    return
  }
  if (msg.cmd === 'recycleAudio') {
    recyclePool(freeAudioPool, msg.buf, 32)
    return
  }
  if (msg.cmd === 'recycleMse') {
    const ab = msg.buf
    if (ab && ab.byteLength > 0 && ab.byteLength <= 3 * 1024 * 1024) {
      if (freeMsePool.length < 2) {
        freeMsePool.push(ab)
      } else {
        let minIdx = 0
        if (freeMsePool[1].byteLength < freeMsePool[0].byteLength) minIdx = 1
        if (ab.byteLength > freeMsePool[minIdx].byteLength) freeMsePool[minIdx] = ab
      }
    }
    return
  }
  if (msg.cmd === 'block') {
    if (!closed && msg.buf && msg.buf.byteLength > 0) storeBlockInRust(Number(msg.block) || 0, new Uint8Array(msg.buf))
    if (configured && !closed && !eof && !bufferedAhead()) schedulePump(0)
    return
  }
  if (msg.cmd === 'setSub' && configured && !closed && wasm?.pt_set_sub_stream) {
    if (msg.seq && msg.seq !== activeSeq) return
    abortSubBackfill()
    try {
      const subStream = typeof msg.subStream === 'number' ? (msg.subStream | 0) : -1
      const curTime = Number.isFinite(msg.time) ? Math.max(0, Number(msg.time)) : workerMediaTime()
      const rc = wasm.pt_set_sub_stream(subStream, curTime) | 0
      if (rc === ABI?.step?.needsFull && (wasmTier === 'lite' || wasmCodecPack)) {
        self.postMessage({ type: 'subNeedsFull', seq: activeSeq, subStream })
        return
      }
      if (lastConfiguredKey) {
        const parts = lastConfiguredKey.split(':')
        if (parts.length >= 4) {
          parts[2] = String(subStream)
          lastConfiguredKey = parts.join(':')
        }
      }
      if (rc === ABI?.step?.needBytes && subStream >= 0 && wasm.pt_sub_backfill_offset && wasm.pt_sub_backfill_len) {
        const off = Number(wasm.pt_sub_backfill_offset()) || 0
        const len = wasm.pt_sub_backfill_len() >>> 0
        self.postMessage({ type: 'subReady', seq: activeSeq, subStream, backfilled: 0, backfillPending: true, mseAhead: mseBufferedAheadSec })
        void runAsyncSubBackfill(activeSeq, subStream, curTime, off, len)
        return
      }
      if (rc > 0) drainBackfilledSubtitles(rc)
      self.postMessage({ type: 'subReady', seq: activeSeq, subStream, backfilled: Math.max(0, rc), mseAhead: mseBufferedAheadSec })
    } catch (err) {
      if (isWasmTrap(err)) {
        resetTrappedWasm()
        self.postMessage({ type: 'error', seq: activeSeq, error: 'Decoder trap recovered: ' + (err?.message || 'runtime error') })
      } else {
        self.postMessage({ type: 'error', seq: activeSeq, error: err?.message || String(err) })
      }
    }
    return
  }
  if ((msg.cmd === 'consumed' || msg.cmd === 'clock') && configured && !closed) {
    applyClock(msg)
    return
  }
  cmdChain = cmdChain.then(() => handleCmd(msg)).catch(err => {
    if (isWasmTrap(err)) resetTrappedWasm()
    self.postMessage({ type: 'error', seq: activeSeq, error: err?.message || String(err) })
  })
}
