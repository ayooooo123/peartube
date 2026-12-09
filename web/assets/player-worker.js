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
let lastWasmFullUrl = ''
let lastOpenExt = ''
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
let closed = true
let configured = false
let activeSeq = 0

// Speaker-locked monotonic clock interpolated smoothly at Worker VSync rate
let clockPlaying = false
let pageHidden = false
let ABI = null

let cropProbe = null
const freeVideoPool = []
const freeAudioPool = []

// 2 MiB block cache bytes, head probe, partial sync window, LRU eviction, and read-ahead yield
// are owned inside WASM linear memory by Rust's `StreamCache` (`pt_cache_*` in `web/src/controller.rs`).
const STREAM_BLOCK = 2 * 1024 * 1024
const PROBE_FAST_BYTES = 256 * 1024
const TAIL_PROBE_BYTES = 256 * 1024
const SEEK_PROBE_SPAN = 512 * 1024
const STREAM_CHUNK_FLUSH = 64 * 1024
const STARTUP_CHUNK_FLUSH = 16 * 1024
const WORKER_LOOKAHEAD_BLOCKS = 36
let prewarmCache = null
let seekPrewarm = null
const hiddenPrefetchInFlight = new Map()
const workerInFlight = new Map()
const blockRetryCount = new Map()
let prefetchAnchorBlock = 0
let playerPrimed = false
let mseBufferedAheadSec = 0
let ewmaBytesPerSec = 0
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
let deferredTailOffset = 0
let deferredTailLoaded = false
let deferredTailPromise = null
let deferredTailTimer = null
let deferredTailCtl = null

function abortPrewarm () {
  if (!prewarmCache) return
  clearTimeout(prewarmCache.timer)
  try { prewarmCache.ctl.abort() } catch {}
  prewarmCache = null
}

function storePrewarmInRust (start, u8) {
  if (!wasm || !wasm.pt_cache_set_prewarm || !u8 || u8.byteLength === 0) return
  const ptr = wasm.pt_alloc(u8.byteLength) >>> 0
  if (!ptr) return
  new Uint8Array(wasm.memory.buffer, ptr, u8.byteLength).set(u8)
  wasm.pt_cache_set_prewarm(BigInt(start), ptr, u8.byteLength)
  wasm.pt_free(ptr, u8.byteLength)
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

function startSeekPrewarm (targetSecs) {
  if (!configured || closed || !streamingMode || !streamUrl || streamLen <= 0) return
  if ((clockPlaying && mseBufferedAheadSec < 0.35) || !wasm?.pt_seek_hint || !wasm?.pt_cache_set_prewarm) return
  if (wasm.pt_seek_hint(targetSecs) !== 1) return
  const clusterOff = wasm.pt_out_dur ? wasm.pt_out_dur() : -1
  if (!Number.isFinite(clusterOff) || clusterOff < 0 || clusterOff >= streamLen) return
  if (seekPrewarm && clusterOff >= seekPrewarm.start && clusterOff < seekPrewarm.end - 64 * 1024) return
  if (isRangeCachedInRust(clusterOff, Math.min(streamLen, clusterOff + 256 * 1024))) return
  abortSeekPrewarm(true)
  // Yield excess far-lookahead sockets so hover prewarm lands in <250 ms on LAN without starving playback.
  if (mseBufferedAheadSec >= 4.0) {
    for (const [k, ent] of workerInFlight.entries()) {
      if (ent.idx > prefetchAnchorBlock + 1 && !ent.isTail) {
        try { ent.reader?.cancel?.().catch?.(() => {}) } catch {}
        try { ent.ctl.abort() } catch {}
        workerInFlight.delete(k)
        wasm?.pt_cache_set_inflight?.(ent.idx >>> 0, 0)
      }
    }
  }
  const isHeavy4k = streamLen >= 10_000_000_000
  const blocksAhead = isHeavy4k ? 3 : 2
  const prewarmCap = isHeavy4k ? Math.round(6.0 * 1024 * 1024) : Math.round(4.0 * 1024 * 1024)
  const alignedEnd = Math.ceil((clusterOff + blocksAhead * STREAM_BLOCK) / STREAM_BLOCK) * STREAM_BLOCK
  const cappedEnd = Math.min(alignedEnd, clusterOff + prewarmCap)
  const end = Math.min(streamLen - 1, cappedEnd - 1)
  const ctl = new AbortController()
  const myOpenGen = openGen
  const sp = {
    ctl,
    reader: null,
    start: clusterOff,
    end: end + 1,
    cursor: clusterOff,
    parts: [],
    partsLen: 0,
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

function pushPrewarmChunk (sp, u8) {
  if (sp.adopted && sp.onChunk) {
    sp.onChunk(u8)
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
      headers: { Range: 'bytes=' + clusterOff + '-' + end },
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
    if (!sp.adopted && seekPrewarm === sp && sp.partsLen > 0) {
      const u8 = sp.parts.length === 1 ? sp.parts[0] : concatChunks(sp.parts, sp.partsLen)
      sp.parts = []
      sp.partsLen = 0
      storePrewarmInRust(clusterOff, u8)
      sp.ready = true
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
    headers: { Range: 'bytes=0-' + (STREAM_BLOCK - 1) },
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
        const wd = armStallWatchdog(attemptCtl, entry, 3500, highPriority ? 12000 : 25000)
        try {
          const r = await fetch(streamUrl, {
            headers: { Range: 'bytes=' + offset + '-' + end },
            priority: 'high',
            signal: attemptCtl.signal
          })
          if (!r || (!r.ok && r.status !== 206)) continue
          wd.touch()
          const u8 = await readResponseWithWatchdog(r, wd, entry, myOpenGen)
          if (closed || myOpenGen !== openGen) return false
          if (wd.wasTimedOut() || attemptCtl.signal.aborted || !u8 || u8.byteLength < expectedLen) continue
          tailProbeStart = offset
          tailProbeBytes = u8
          storeTailInRust(tailProbeStart, tailProbeBytes)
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
  deferredTailTimer = setTimeout(() => {
    deferredTailTimer = null
    if (!closed && myOpenGen === openGen) startDeferredTailFetch(false)
  }, delayMs)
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

function abortWorkerPrefetch () {
  fetchGen++
  const hadAny = workerInFlight.size > 0
  if (hadAny) pendingAbortFlush = true
  for (const entry of workerInFlight.values()) {
    try { entry.reader?.cancel?.().catch?.(() => {}) } catch {}
    try { entry.ctl.abort() } catch {}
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
      try { entry.reader?.cancel?.().catch?.(() => {}) } catch {}
      try { entry.ctl.abort() } catch {}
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
    if (evicted >= 0 && !closed) {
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
  if (bytes <= 0 || elapsedMs <= 0) return
  const bps = (bytes * 1000) / elapsedMs
  ewmaBytesPerSec = ewmaBytesPerSec > 0 ? (ewmaBytesPerSec * 0.65 + bps * 0.35) : bps
}

function storeTailInRust (start, u8) {
  if (!wasm || !u8 || u8.byteLength === 0) return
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
  // Give the immediate uncached playback/seek block a fast 256 KiB head start at conc=1 so its
  // first GOP never starves behind lookahead blocks, then ramp to 3-4 while leaving 2 HTTP/1.1 sockets free.
  if (workerInFlight.has('tail:' + anchor) || isBlockCoveredByActiveTail(anchor) || hasActiveTailInFlight()) {
    return (streamLen >= 10_000_000_000 || (playerPrimed && mseBufferedAheadSec < 6.0)) ? 4 : 3
  }
  const firstValid = blockValidLenInRust(firstIncomplete)
  if (!playerPrimed && firstIncomplete <= anchor + 1 && firstValid < 256 * 1024) {
    return 1
  }
  if (!playerPrimed) return streamLen >= 10_000_000_000 ? 4 : 3
  // Briefly yield bandwidth to background MKV Cues or active hover seek prewarm once >= 3 s is buffered.
  if ((deferredTailPromise || (seekPrewarm && !seekPrewarm.ready)) && mseBufferedAheadSec >= 3.0) return 1
  if (deferredTailPromise && mseBufferedAheadSec >= 2.0) return 2
  if (mseBufferedAheadSec < 6.0 || (ewmaBytesPerSec > 0 && ewmaBytesPerSec < 8_000_000)) return 4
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
  const entry = { idx, endBlk: idx, startOff: tailStart, endOff: blockEnd, isTail: true, ctl, reader: null, startedAt: performance.now(), lastProgressAt: performance.now(), isPriority: true }
  workerInFlight.set(key, entry)
  wasm?.pt_cache_set_inflight?.(idx >>> 0, 1)
  const wd = armStallWatchdog(ctl, entry, 3500, 25000)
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
    if (retries <= 6) {
      const delay = Math.min(800, 80 * (1 << (retries - 1)))
      setTimeout(() => {
        if (!closed && seq === activeSeq && gen === fetchGen && cursor < blockEnd) {
          startWorkerTailFetch(idx, cursor, blockEnd)
        }
      }, delay)
    }
  })
}

function startSeekBurst (clusterOff, needEnd, seq) {
  const burstEnd = Math.min(streamLen, Math.ceil((clusterOff + STREAM_BLOCK) / STREAM_BLOCK) * STREAM_BLOCK)
  const startBlk = Math.floor(clusterOff / STREAM_BLOCK)
  const endBlk = Math.max(startBlk, Math.floor((burstEnd - 1) / STREAM_BLOCK))
  const key = 'tail:' + startBlk
  const gen = fetchGen
  const ctl = new AbortController()
  const entry = { idx: startBlk, endBlk, startOff: clusterOff, endOff: burstEnd, isTail: true, ctl, reader: null, startedAt: performance.now(), lastProgressAt: performance.now(), isPriority: true }
  workerInFlight.set(key, entry)
  for (let b = startBlk; b <= endBlk; b++) wasm?.pt_cache_set_inflight?.(b >>> 0, 1)
  const wd = armStallWatchdog(ctl, entry, 3500, 25000)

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
    const lookaheadThreshold = streamLen >= 10_000_000_000 ? 64 * 1024 : 256 * 1024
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
  const wd = armStallWatchdog(sp.ctl, entry, 3500, 25000)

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
    const lookaheadThreshold = streamLen >= 10_000_000_000 ? 64 * 1024 : 256 * 1024
    if (!lookaheadStarted && total >= lookaheadThreshold && !closed && seq === activeSeq && gen === fetchGen) {
      lookaheadStarted = true
      pumpWorkerPrefetch(endBlk + 1)
    }
  }

  if (sp.partsLen > 0) {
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

async function prepareSeekHintData (clusterOff, relPos, seq) {
  const needEnd = Math.min(streamLen, clusterOff + Math.max(64 * 1024, relPos + 8 * 1024))
  const minStreamReadyEnd = Math.min(streamLen, clusterOff + 64 * 1024)
  if (seekPrewarm && clusterOff >= seekPrewarm.start && clusterOff < seekPrewarm.end) {
    const sp = seekPrewarm
    if (sp.ready) {
      const prewarmEndRaw = wasm.pt_cache_prewarm_end ? Number(wasm.pt_cache_prewarm_end()) : 0
      if (wasm.pt_cache_promote_prewarm?.() === 1) {
        const promotedEnd = Math.max(prewarmEndRaw, sp.cursor || 0)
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
        return { aborted: false, activeBurst: null }
      }
    } else if (!sp.ctl.signal.aborted && (!sp.done || sp.cursor >= minStreamReadyEnd)) {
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
    const activeBurst = startSeekBurst(clusterOff, needEnd, seq)
    await activeBurst.readyPromise
    if (closed || seq < latestQueuedSeq) return { aborted: true, activeBurst: null }
    return { aborted: false, activeBurst }
  }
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
  const entry = { idx, ctl, reader: null, startedAt: performance.now(), lastProgressAt: performance.now(), isPriority }
  workerInFlight.set(idx, entry)
  wasm?.pt_cache_set_inflight?.(idx >>> 0, 1)
  const wd = armStallWatchdog(ctl, entry, isPriority ? 3500 : 7000, isPriority ? 25000 : 35000)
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
        storeBlockInRust(idx, new Uint8Array(ab))
        written = ab.byteLength
        fetched = ab.byteLength
      }
    }
    if (closed || seq !== activeSeq || gen !== fetchGen) { finish(); return }
    if (wd.wasTimedOut() || ctl.signal.aborted || written < expectedLen) throw new Error('Block incomplete')
    blockRetryCount.delete(idx)
    recordThroughput(fetched, performance.now() - t0)
    finish()
    if (configured && !eof && !bufferedAhead()) schedulePump(0)
    pumpWorkerPrefetch(prefetchAnchorBlock)
  }).catch(() => {
    finish()
    if (closed || seq !== activeSeq || gen !== fetchGen) return
    if (ctl.signal.aborted && !wd.wasTimedOut()) return
    const retries = (blockRetryCount.get(idx) || 0) + 1
    blockRetryCount.set(idx, retries)
    if (retries <= 6) {
      const delay = Math.min(800, 80 * (1 << (retries - 1)))
      setTimeout(() => { if (!closed && seq === activeSeq && gen === fetchGen) pumpWorkerPrefetch(prefetchAnchorBlock) }, delay)
    }
  })
}

function pumpWorkerPrefetch (anchorBlock) {
  if (closed || eof || !streamUrl || streamLen <= 0 || !wasm) return
  if (typeof anchorBlock === 'number' && anchorBlock >= 0) prefetchAnchorBlock = anchorBlock
  const anchor = Math.max(0, prefetchAnchorBlock)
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
  if (evicted >= 0 && !closed) {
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
  if (!wasm || !wasm.pt_cache_set_partial || !u8 || u8.byteLength === 0) return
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
      headers: { Range: 'bytes=' + start + '-' + (totalLen - 1) },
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

async function probeStream (url, wasmPromise) {
  abortWorkerPrefetch()
  tailProbeBytes = null
  tailProbeStart = 0
  const seq = activeSeq
  const prewarmed = takePrewarm(url)
  let ctl = prewarmed ? prewarmed.ctl : new AbortController()
  const killTimer = setTimeout(() => { try { ctl.abort() } catch {} }, 30000)
  let response = prewarmed ? await prewarmed.responsePromise : null
  if (!response || (response.status !== 200 && response.status !== 206)) {
    ctl = new AbortController()
    response = await fetch(url, {
      headers: { Range: 'bytes=0-' + (STREAM_BLOCK - 1) },
      priority: 'high',
      signal: ctl.signal
    })
  }
  if (response.status !== 200 && response.status !== 206) {
    clearTimeout(killTimer)
    throw new Error('Stream HTTP ' + response.status)
  }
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
    const tailPromise = (headerTotal > STREAM_BLOCK) ? fetchTailProbe(url, headerTotal, seq) : Promise.resolve(null)
    const [bufAb, tailRes] = await Promise.all([response.arrayBuffer(), tailPromise, wasmPromise])
    clearTimeout(killTimer)
    if (closed || seq !== activeSeq) return
    const buf = new Uint8Array(bufAb)
    streamLen = headerTotal > 0 ? headerTotal : buf.byteLength
    wasm?.pt_cache_clear_all?.()
    wasm?.pt_cache_set_stream_len?.(BigInt(streamLen))
    headProbeBytes = buf.byteLength > 0 ? buf : null
    if (headProbeBytes) storeHeadInRust(headProbeBytes)
    if (tailRes) {
      tailProbeStart = tailRes.start
      tailProbeBytes = tailRes.bytes
      storeTailInRust(tailRes.start, tailRes.bytes)
    }
    return
  }

  streamLen = headerTotal
  const expectedLen = Math.min(STREAM_BLOCK, streamLen)
  let fastTarget = Math.min(expectedLen, PROBE_FAST_BYTES)
  const reader = response.body.getReader()
  const t0 = performance.now()
  let written = 0
  const headParts = []
  let headPartsLen = 0
  let headDone = false
  let readyToProceed = false
  let tailRes = null
  let tailPromise = null
  let readinessPromise = null
  let isMkv = null
  let clusterOff = -1
  let nextReadForBg = null

  const initReadiness = (mkv) => {
    // MKV/WebM defers EOF Cues/Tags during open() so frame 0 renders with zero tail RTTs;
    // non-MKV streams (e.g. trailing-moov MP4/MOV) still fire the parallel tail probe.
    tailPromise = (!mkv && headerTotal > STREAM_BLOCK) ? fetchTailProbe(url, headerTotal, seq) : Promise.resolve(null)
    readinessPromise = Promise.all([
      wasmPromise,
      mkv ? Promise.resolve(null) : Promise.race([tailPromise, new Promise(resolve => setTimeout(() => resolve(null), 1200))])
    ]).then(([, tr]) => {
      tailRes = tr
      readyToProceed = true
    })
  }

  while (!headDone && (headPartsLen < fastTarget || !readyToProceed)) {
    const nextRead = reader.read()
    const outcome = (headPartsLen >= fastTarget && readinessPromise)
      ? await Promise.race([
          nextRead.then(r => ({ kind: 'read', r })),
          readinessPromise.then(() => ({ kind: 'ready' }))
        ])
      : { kind: 'read', r: await nextRead }
    if (closed || seq !== activeSeq) {
      clearTimeout(killTimer)
      try { reader.cancel() } catch {}
      return
    }
    if (outcome.kind === 'ready') {
      nextReadForBg = nextRead
      break
    }
    const { done, value } = outcome.r
    if (value && value.byteLength > 0) {
      const take = Math.min(value.byteLength, expectedLen - headPartsLen)
      if (take > 0) {
        const slice = take === value.byteLength ? value : value.subarray(0, take)
        headParts.push(slice)
        headPartsLen += slice.byteLength
      }
    }
    if (isMkv === null && (headPartsLen >= 4 || done)) {
      const m = peekMagic4(headParts)
      isMkv = Boolean(m && m[0] === 0x1a && m[1] === 0x45 && m[2] === 0xdf && m[3] === 0xa3)
      initReadiness(isMkv)
    }
    if (isMkv) {
      if (clusterOff < 0) clusterOff = findMkvClusterOffset(headParts)
      if (clusterOff >= 0) {
        // Keep enough of Cluster 0 in RAM before pt_open() so decode_order::wrap peek_packets
        // never triggers a blocking 1 MiB sync XHR; prewarmed opens already have block 0 in RAM (<60ms TTFF).
        if (clusterOff > 256 * 1024) {
          fastTarget = expectedLen
        } else {
          const firstEnd = estimateMkvFirstBlockEnd(headParts, clusterOff, headPartsLen)
          const minNeeded = firstEnd > 0
            ? Math.max(PROBE_FAST_BYTES, firstEnd + 192 * 1024)
            : Math.max(PROBE_FAST_BYTES, clusterOff + 256 * 1024)
          fastTarget = Math.min(expectedLen, minNeeded)
        }
      } else {
        fastTarget = Math.min(expectedLen, 1024 * 1024)
      }
    }
    if (done || headPartsLen >= expectedLen) {
      headDone = true
      if (!done) { try { reader.cancel() } catch {} }
      break
    }
  }

  if (!readinessPromise) initReadiness(Boolean(isMkv))
  if (!readyToProceed) await readinessPromise
  if (closed || seq !== activeSeq) {
    clearTimeout(killTimer)
    try { reader.cancel() } catch {}
    return
  }

  wasm?.pt_cache_clear_all?.()
  wasm?.pt_cache_set_stream_len?.(BigInt(streamLen))
  const headChunk = headPartsLen > 0 ? concatChunks(headParts, headPartsLen) : null
  headProbeBytes = headChunk ? headChunk.subarray(0, Math.min(headChunk.byteLength, STREAM_BLOCK)) : null

  if (tailRes) {
    tailProbeStart = tailRes.start
    tailProbeBytes = tailRes.bytes
    storeTailInRust(tailRes.start, tailRes.bytes)
  } else {
    // If tail arrives slightly after the 450 ms race, still commit it into Rust for instant seeks.
    tailPromise.then(lateTail => {
      if (lateTail && !closed && seq === activeSeq && wasm) {
        tailProbeStart = lateTail.start
        tailProbeBytes = lateTail.bytes
        storeTailInRust(lateTail.start, lateTail.bytes)
      }
    }).catch(() => {})
  }

  const useProgressiveRust = Boolean(wasm?.pt_cache_alloc_chunk && wasm?.pt_cache_commit_chunk)
  if (!useProgressiveRust) {
    await drainFallbackHead(reader, headChunk, headDone, expectedLen, seq, killTimer)
    return
  }

  if (headChunk && headChunk.byteLength > 0) {
    storeChunkInRust(0, 0, headChunk, headDone)
    written = headChunk.byteLength
  }
  if (headDone) {
    clearTimeout(killTimer)
    recordThroughput(written, performance.now() - t0)
    if (isMkv && clusterOff > 256 * 1024 && streamLen > STREAM_BLOCK) {
      startWorkerBlockFetch(1, true)
    }
    return
  }

  const gen = fetchGen
  const entry = { idx: 0, ctl, reader, startedAt: t0, lastProgressAt: performance.now(), isPriority: true }
  workerInFlight.set(0, entry)
  wasm?.pt_cache_set_inflight?.(0, 1)

  // Drain the remainder of block 0 (256 KiB .. 2 MiB) asynchronously in the background while
  // pt_open() parses headers and start() decodes the first GOP from the 256 KiB already in RAM.
  ;(async () => {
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
          storeChunkInRust(0, written, take === chunk.byteLength ? chunk : chunk.subarray(0, take), complete)
          written += take
        }
        if (configured && !eof && !bufferedAhead()) schedulePump(0)
      } else if (complete && written > 0) {
        wasm?.pt_cache_alloc_chunk?.(0, 0, 1)
        wasm?.pt_cache_commit_chunk?.(0, written >>> 0, 1)
      }
    }
    try {
      let pendingRead = nextReadForBg
      while (true) {
        const { done, value } = pendingRead ? await pendingRead : await reader.read()
        pendingRead = null
        if (closed || seq !== activeSeq || gen !== fetchGen) { try { reader.cancel() } catch {} break }
        if (value && value.byteLength > 0) {
          entry.lastProgressAt = performance.now()
          pending.push(value)
          pendingLen += value.byteLength
          const flushThresh = playerPrimed ? STREAM_CHUNK_FLUSH : STARTUP_CHUNK_FLUSH
          if (pendingLen >= flushThresh) flush(false)
        }
        if (done) { flush(true); break }
      }
      recordThroughput(written, performance.now() - t0)
    } catch {
      // Fall back cleanly on abort/network hiccup; pumpWorkerPrefetch will resume block 0 if needed.
    } finally {
      clearTimeout(killTimer)
      if (workerInFlight.get(0)?.ctl === ctl) {
        workerInFlight.delete(0)
        if (gen === fetchGen) wasm?.pt_cache_set_inflight?.(0, 0)
      }
      if (!closed && seq === activeSeq && gen === fetchGen && streamingMode) {
        if (configured && !eof && !bufferedAhead()) schedulePump(0)
        pumpWorkerPrefetch(prefetchAnchorBlock)
      }
    }
  })()
}
function postReadBlock (bIdx, force) {
  if (wasm && wasm.pt_cache_block_state) {
    pumpWorkerPrefetch(bIdx >>> 0)
    self.postMessage({ type: 'readBlock', block: bIdx >>> 0, force })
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
    if (pageHidden) pumpHiddenPrefetch()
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
      xhr.setRequestHeader('Range', 'bytes=' + fetchStart + '-' + fetchEnd)
      xhr.send()
      if (xhr.status >= 400 && xhr.status < 500) break
      const statusOk = xhr.status === 206 || (xhr.status === 200 && fetchStart === 0)
      if (!statusOk) continue
      const src = new Uint8Array(xhr.response || new ArrayBuffer(0))
      if (src.byteLength === 0) continue
      const activeTailBurst = workerInFlight.has('tail:' + bIdx) || isBlockCoveredByActiveTail(bIdx) || isOffsetCoveredByActiveTail(fetchStart)
      if (fetchStart === blockStart && src.byteLength >= Math.min(STREAM_BLOCK, streamLen - blockStart)) {
        storeBlockInRust(bIdx, src)
        storedFullBlock = true
      } else if (inSeekProbe) {
        appendPartialInRust(fetchStart, src)
      } else if (lastSeekReadEnd > 0 && fetchStart === lastSeekReadEnd) {
        appendPartialInRust(fetchStart, src)
        lastSeekReadEnd = fetchStart + src.byteLength
      } else if (!activeTailBurst) {
        storePartialInRust(fetchStart, src)
      }
      if (inSeekProbe) {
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
        if (streamingMode && !closed && !storedFullBlock) {
          self.postMessage({ type: 'cacheEvict', seq: activeSeq, block: bIdx })
        }
        return -1
      }
      const take = Math.min(maxLen, src.byteLength - offInSrc)
      new Uint8Array(wasm.memory.buffer, dstPtr, take).set(src.subarray(offInSrc, offInSrc + take))
      if (streamingMode && !closed && !storedFullBlock) {
        self.postMessage({ type: 'cacheEvict', seq: activeSeq, block: bIdx })
      }
      return take
    } catch (err) {
      void err
    }
  }
  if (streamingMode && !closed && !storedFullBlock) {
    self.postMessage({ type: 'cacheEvict', seq: activeSeq, block: bIdx })
  }
  return -1
}

function deriveLiteUrl (wasmUrl) {
  if (!wasmUrl || typeof wasmUrl !== 'string') return null
  const idx = wasmUrl.indexOf('/peartube_web.wasm')
  if (idx < 0) return null
  return wasmUrl.slice(0, idx) + '/peartube_web_lite.wasm' + wasmUrl.slice(idx + '/peartube_web.wasm'.length)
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
  if (wasm === wasmFull) { wasmFull = null; wasmFullReady = null }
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
          return readAtSync(Number(offBig), dstPtr >>> 0, len >>> 0)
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

function loadFullWasm (wasmUrl) {
  const url = wasmUrl || lastWasmFullUrl
  if (wasmFull) return Promise.resolve(activateWasm(wasmFull))
  if (!wasmFullReady) {
    wasmFullReady = instantiateWasmUrl(url)
      .then(exp => {
        wasmFull = exp
        return exp
      })
      .catch(err => {
        wasmFullReady = null
        throw err
      })
  }
  return wasmFullReady.then(exp => activateWasm(exp))
}

function ensureWasm (wasmUrl, preferLite = true) {
  if (wasmUrl) lastWasmFullUrl = wasmUrl
  if (!preferLite) return loadFullWasm(wasmUrl)
  if (wasmLite) return Promise.resolve(activateWasm(wasmLite))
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
  return wasmLiteReady.then(exp => (exp ? activateWasm(exp) : loadFullWasm(wasmUrl)))
}

function openInActiveWasm (ext) {
  const extBytes = enc.encode(ext || '')
  let ptr = 0
  if (extBytes.length > 0) {
    ptr = wasm.pt_alloc(extBytes.length) >>> 0
    if (ptr) new Uint8Array(wasm.memory.buffer, ptr, extBytes.length).set(extBytes)
  }
  const rc = wasm.pt_open(ptr, ptr ? extBytes.length : 0)
  if (ptr) wasm.pt_free(ptr, extBytes.length)
  return { rc, payload: readJson() }
}

async function upgradeToFullWasm () {
  if (wasmTier === 'full' && wasm) return true
  const prevWasm = wasm
  const prevStreaming = streamingMode
  abortWorkerPrefetch()
  configured = false
  streamingMode = false
  // Load and compile full WASM *before* closing the previous instance so concurrent clock/block
  // messages never touch a half-closed module.
  const fullExp = await loadFullWasm(lastWasmFullUrl)
  if (prevWasm && prevWasm !== fullExp) {
    try { prevWasm.pt_close() } catch (err) { void err }
    prevWasm.pt_cache_clear_all?.()
  }
  wasmLite = null
  wasmLiteReady = null
  wasm.pt_cache_clear_all?.()
  if (streamLen > 0) wasm.pt_cache_set_stream_len?.(BigInt(streamLen))
  if (headProbeBytes && headProbeBytes.byteLength > 0) {
    const fullB0 = headProbeBytes.byteLength >= Math.min(STREAM_BLOCK, streamLen || STREAM_BLOCK)
    if (wasm.pt_cache_alloc_chunk && wasm.pt_cache_commit_chunk && !fullB0) {
      storeChunkInRust(0, 0, headProbeBytes, false)
    } else {
      storeHeadInRust(headProbeBytes)
    }
  }
  if (tailProbeBytes && tailProbeBytes.byteLength > 0) {
    storeTailInRust(tailProbeStart, tailProbeBytes)
  }
  const { rc, payload } = openInActiveWasm(lastOpenExt)
  streamingMode = prevStreaming
  lastConfiguredKey = ''
  if (rc < 0) throw new Error(payload.error || 'Failed to open media in full engine')
  if (wasmTier === 'full') {
    headProbeBytes = null
    tailProbeBytes = null
  }
  return payload
}

function readJson () {
  const ptr = wasm.pt_json_ptr() >>> 0
  const len = wasm.pt_json_len() >>> 0
  if (!len) return {}
  return JSON.parse(dec.decode(new Uint8Array(wasm.memory.buffer, ptr, len)))
}

function copyPooledSlice (pool, ptr, len) {
  let ab = null
  for (let i = 0; i < pool.length; i++) {
    if (pool[i].byteLength >= len) {
      ab = pool.splice(i, 1)[0]
      break
    }
  }
  if (!ab) ab = new ArrayBuffer(len)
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
    wasm?.pt_set_hidden?.(1)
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
  const flags = wasm.pt_cache_should_yield(streamingMode ? 1 : 0, pageHidden ? 1 : 0, BigInt(streamLen), performance.now()) >>> 0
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

function schedulePump (delay = 0) {
  if (!configured || closed || eof) return
  if (pumping) {
    if (delay === 0 && pumpDelayMs > 0 && pumpTimer !== null) {
      clearTimeout(pumpTimer)
      pumpDelayMs = 0
      pumpTimer = setTimeout(pump, 0)
    }
    return
  }
  pumping = true
  pumpDelayMs = delay
  pumpTimer = setTimeout(pump, delay)
}

function dispatchReadReq (req) {
  if (req & 1) {
    const force = (req & 2) !== 0
    const bIdx = req >>> 2
    if (pageHidden) pumpHiddenPrefetch()
    else postReadBlock(bIdx, force)
  }
}

function pump () {
  pumping = false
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
          pageHidden ? 1 : 0,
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
      const { ab, len: n } = copyPooledSlice([], ptr, len)
      const exact = n === ab.byteLength ? ab : ab.slice(0, n)
      const keyPts = w !== 0xffffffff ? (w / 1000) : null
      const cap = useFast ? maxEvictCap : (wasm.pt_ctrl_max_evict_cap ? wasm.pt_ctrl_max_evict_cap(dur, 1.5) : 0)
      self.postMessage({ type: 'mseSeg', seq, start: pts, end: dur, keyPts, maxEvictCap: cap, buf: exact }, [exact])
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
      self.postMessage({
        type: 'subBitmap',
        seq,
        start: pts,
        end: dur,
        x,
        y,
        w,
        h,
        cw,
        ch,
        buf: exact
      }, [exact])
    }
    if ((useFast ? aheadNow : bufferedAhead()) || (performance.now() - tStart) >= maxSliceMs) break
  }
  if (!(useFast ? aheadNow : bufferedAhead())) schedulePump(0)
  armWatchdog()
}

async function handleCmd (msg) {
  if (msg.cmd === 'warmup') {
    await ensureWasm(msg.wasmUrl, true)
    self.postMessage({ type: 'warm', tier: wasmTier, streamBlock: STREAM_BLOCK, limits: ABI?.limits })
  } else if (msg.cmd === 'open') {
    closed = true
    if (pumpTimer !== null) { clearTimeout(pumpTimer); pumpTimer = null }
    pumping = false
    pumpDelayMs = 0
    abortSeekPrewarm(true)
    abortHiddenPrefetch()
    abortWorkerPrefetch()
    closeWebCodecs()
    freeVideoPool.length = 0
    freeAudioPool.length = 0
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
    prefetchAnchorBlock = 0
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
    openGen++
    streamUrl = msg.streamUrl
    lastOpenExt = msg.ext || ''
    abortDeferredTail()
    headProbeBytes = null
    tailProbeBytes = null
    tailProbeStart = 0
    if (!wasm) self.postMessage({ type: 'stage', seq: activeSeq, status: 'Loading player…' })
    await ensureWasm(msg.wasmUrl, true)
    if (closed || activeSeq !== (msg.seq || 1)) return
    self.postMessage({ type: 'stage', seq: activeSeq, status: 'Opening stream…' })
    await probeStream(streamUrl, Promise.resolve())
    if (closed || activeSeq !== (msg.seq || 1)) return
    self.postMessage({ type: 'stage', seq: activeSeq, status: 'Reading tracks…' })
    let { rc, payload } = openInActiveWasm(lastOpenExt)
    if (wasmTier === 'lite' && (rc === ABI?.step?.needsFull || payload?.needsFull === true)) {
      self.postMessage({ type: 'stage', seq: activeSeq, status: 'Loading full codec pack…' })
      payload = await upgradeToFullWasm()
      rc = 0
    }
    if (rc < 0) {
      self.postMessage({ type: 'error', seq: msg.seq, error: payload.error || 'Failed to open media' })
      return
    }
    if (typeof payload.deferredTailOffset === 'number' && payload.deferredTailOffset > 0 && streamLen > payload.deferredTailOffset) {
      deferredTailOffset = payload.deferredTailOffset
      deferredTailLoaded = false
    }
    wcSetupHint = payload.webCodecs || null
    // Do not block manifest on WebCodecs probing when MSE is available; run it in background so
    // MSE starts immediately while WebCodecs fallback stays ready if MSE later yields.
    let wcSupported = false
    if (payload.mseType) {
      if (wcSetupHint && typeof self.VideoDecoder === 'function') {
        wcSetupPromise = setupWebCodecsIfPossible(wcSetupHint)
        wcSupported = true
      }
    } else {
      wcSupported = await setupWebCodecsIfPossible(wcSetupHint)
    }
    self.postMessage({
      type: 'manifest',
      seq: msg.seq,
      manifest: payload,
      byteLength: streamLen,
      streamBlock: STREAM_BLOCK,
      limits: ABI?.limits,
      workerPrefetch: Boolean(wasm?.pt_cache_block_state),
      webCodecsSupported: wcSupported
    })
  } else if (msg.cmd === 'start') {
    if (msg.seq && msg.seq < latestQueuedSeq) return
    const seq = msg.seq || activeSeq
    activeSeq = seq
    configured = false
    hasVideo = msg.videoStream >= 0
    useMse = Boolean(msg.useMse)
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
    wasm.pt_cache_reset_stream?.()
    clockPlaying = false
    eof = false
    const modeInt = useMse ? ABI.mode.mse : (useWebCodecs ? ABI.mode.webcodecs : ABI.mode.software)
    let rc = wasm.pt_configure(msg.videoStream, msg.audioStream, msg.subStream, modeInt)
    if (rc === ABI?.step?.needsFull && wasmTier === 'lite') {
      self.postMessage({ type: 'stage', seq: activeSeq, status: 'Loading full codec pack…' })
      await upgradeToFullWasm()
      if (closed || seq < latestQueuedSeq) return
      wasm.pt_cache_reset_stream?.()
      rc = wasm.pt_configure(msg.videoStream, msg.audioStream, msg.subStream, modeInt)
    }
    if (rc < 0) {
      self.postMessage({ type: 'error', seq: activeSeq, error: readJson().error || 'Configure failed' })
      return
    }
    if (wasmTier === 'full') {
      headProbeBytes = null
      tailProbeBytes = null
    }
    lastConfiguredKey = `${msg.videoStream}:${msg.audioStream}:${msg.subStream}:${modeInt}`
    let landedBlock = 0
    if (startAt > 0) {
      const hadActive = abortWorkerPrefetch() || pendingAbortFlush
      pendingAbortFlush = false
      if (hadActive) await new Promise(r => setTimeout(r, 0))
      if (closed || seq < latestQueuedSeq) return
      if (deferredTailOffset > 0 && !deferredTailLoaded) {
        if (deferredTailTimer !== null) { clearTimeout(deferredTailTimer); deferredTailTimer = null }
        await Promise.race([startDeferredTailFetch(true), new Promise(r => setTimeout(() => r(false), 10000))])
        if (closed || seq < latestQueuedSeq) return
        wasm?.pt_prepare_mkv_cues?.()
      }
      lastSeekReadStart = -1
      lastSeekReadEnd = -1
      seekPartialBlock = -1
      seekPartialEndBlock = -1
      seekPartialComplete = false
      inSeekProbe = true
      try { wasm.pt_seek(startAt) } finally { inSeekProbe = false }
      const seekOff = wasm.pt_cache_seek_offset ? Number(wasm.pt_cache_seek_offset()) : -1
      // Discard any stale readBlock request queued during pt_seek so kickPrefetchAfterSeek
      // launches mid-block tail fetch FIRST instead of a redundant full 2 MiB block download.
      wasm.pt_cache_take_read_req?.()
      landedBlock = kickPrefetchAfterSeek(seekOff)
    } else if (wasm?.pt_cache_block_state) {
      pumpWorkerPrefetch(0)
      if (deferredTailOffset > 0 && !deferredTailLoaded) scheduleDeferredTailFetch(2500)
    }
    prefetchAnchorBlock = landedBlock
    configured = true
    wasm.pt_set_clock?.(startAt)
    wasm.pt_set_hidden?.((pageHidden && !useMse) ? 1 : 0)
    schedulePump(0)
    armWatchdog()
  } else if (msg.cmd === 'seek') {
    // Coalesce scrub storms: skip obsolete seeks queued behind an earlier blocking Range read.
    if (msg.seq && msg.seq < latestQueuedSeq) return
    const seq = msg.seq
    activeSeq = seq
    configured = false
    hasVideo = msg.videoStream >= 0
    useMse = Boolean(msg.useMse)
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
    clockPlaying = false
    eof = false
    const modeInt = useMse ? ABI.mode.mse : (useWebCodecs ? ABI.mode.webcodecs : ABI.mode.software)
    const cfgKey = `${msg.videoStream}:${msg.audioStream}:${msg.subStream}:${modeInt}`
    const sameCfg = cfgKey === lastConfiguredKey
    if (!sameCfg) {
      let rc = wasm.pt_configure(msg.videoStream, msg.audioStream, msg.subStream, modeInt)
      if (rc === ABI?.step?.needsFull && wasmTier === 'lite') {
        self.postMessage({ type: 'stage', seq: activeSeq, status: 'Loading full codec pack…' })
        await upgradeToFullWasm()
        if (closed || seq < latestQueuedSeq) return
        wasm.pt_cache_reset_stream?.()
        rc = wasm.pt_configure(msg.videoStream, msg.audioStream, msg.subStream, modeInt)
      }
      if (rc < 0) {
        self.postMessage({ type: 'error', seq: activeSeq, error: readJson().error || 'Seek configure failed' })
        return
      }
      lastConfiguredKey = cfgKey
    }
    const hadActive = abortWorkerPrefetch() || pendingAbortFlush
    pendingAbortFlush = false
    if (deferredTailOffset > 0 && !deferredTailLoaded) {
      if (deferredTailTimer !== null) { clearTimeout(deferredTailTimer); deferredTailTimer = null }
      await Promise.race([startDeferredTailFetch(true), new Promise(r => setTimeout(() => r(false), 10000))])
      if (closed || seq < latestQueuedSeq) return
      wasm?.pt_prepare_mkv_cues?.()
    }
    const hasHint = Boolean(wasm?.pt_seek_hint && wasm.pt_seek_hint(target) === 1)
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
      hintClusterOff = wasm.pt_out_dur ? wasm.pt_out_dur() : -1
      const relPos = wasm.pt_out_w ? (wasm.pt_out_w() >>> 0) : 0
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
      if (wasm.pt_seek_ex) {
        wasm.pt_seek_ex(target, snapFlag, emitInit)
        const outPts = wasm.pt_out_pts ? wasm.pt_out_pts() : target
        if (Number.isFinite(outPts) && outPts >= 0) landedSecs = outPts
      } else {
        wasm.pt_seek(target)
      }
    } finally {
      inSeekProbe = false
    }
    const seekOff = wasm.pt_cache_seek_offset ? Number(wasm.pt_cache_seek_offset()) : -1
    // Discard any stale readBlock request queued during pt_seek so kickPrefetchAfterSeek
    // launches mid-block tail fetch FIRST instead of a redundant full 2 MiB block download.
    wasm.pt_cache_take_read_req?.()
    if (activeBurst && (seekOff < 0 || (seekOff >= hintClusterOff && seekOff < activeBurst.burstEnd))) {
      prefetchAnchorBlock = Math.floor((seekOff >= 0 ? seekOff : hintClusterOff) / STREAM_BLOCK)
      if (activeBurst.isDone()) pumpWorkerPrefetch(activeBurst.endBlk + 1)
      self.postMessage({ type: 'readBlock', block: prefetchAnchorBlock >>> 0, force: false })
    } else {
      prefetchAnchorBlock = kickPrefetchAfterSeek(seekOff)
    }
    configured = true
    wasm.pt_set_clock?.(landedSecs)
    wasm.pt_set_hidden?.((pageHidden && !useMse) ? 1 : 0)
    self.postMessage({ type: 'flushed', seq: activeSeq, time: landedSecs })
    if (!activeBurst) {
      if (pumpTimer !== null) { clearTimeout(pumpTimer); pumpTimer = null }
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
    self.postMessage({ type: 'mem', tier: wasmTier, wasm: wasm && wasm.memory ? wasm.memory.buffer.byteLength : 0, blocks, videoPool: freeVideoPool.length, audioPool: freeAudioPool.length, pageHidden, cropReadbacks, streamCropSame })
  } else if (msg.cmd === 'block') {
    if (msg.buf && msg.buf.byteLength > 0) storeBlockInRust(Number(msg.block) || 0, new Uint8Array(msg.buf))
  } else if (msg.cmd === 'close') {
    if (watchdog !== null) { clearTimeout(watchdog); watchdog = null }
    if (pumpTimer !== null) { clearTimeout(pumpTimer); pumpTimer = null }
    pumping = false
    pumpDelayMs = 0
    openGen++
    abortPrewarm()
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
    if (coversSeek) {
      startOff = lastSeekReadEnd
    } else {
      startOff = seekOff
    }
  } else if (lastSeekReadEnd > 0 && lastSeekReadEnd < streamLen) {
    startOff = lastSeekReadEnd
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
      self.postMessage({ type: 'readBlock', block: blk >>> 0, force: false })
      return blk
    }
    const nextAnchor = startOff >= blockEnd ? blk + 1 : blk
    abortStaleWorkerPrefetch(nextAnchor)
    pumpWorkerPrefetch(nextAnchor)
    self.postMessage({ type: 'readBlock', block: nextAnchor >>> 0, force: false })
    return nextAnchor
  }
  const anchor = Math.max(0, lastBlk)
  abortStaleWorkerPrefetch(anchor)
  pumpWorkerPrefetch(anchor)
  self.postMessage({ type: 'readBlock', block: anchor >>> 0, force: false })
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
      self.postMessage({ type: 'mseCtrl', seq: activeSeq, evictTo, snapTo, rate, maxEvictCap, exitRebuffer })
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
      self.postMessage({ type: 'subBitmap', seq, start: pts, end: dur, x, y, w, h, cw, ch, buf: exact }, [exact])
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
    if (msg.cmd === 'close') abortPrewarm()
    if (msg.cmd === 'close' || msg.cmd === 'open') {
      openGen++
      abortDeferredTail()
      abortSeekPrewarm(true)
    }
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
  if (msg.cmd === 'block') {
    if (!closed && msg.buf && msg.buf.byteLength > 0) storeBlockInRust(Number(msg.block) || 0, new Uint8Array(msg.buf))
    if (configured && !closed && !eof && !bufferedAhead()) schedulePump(0)
    return
  }
  if (msg.cmd === 'setSub' && configured && !closed && wasm?.pt_set_sub_stream) {
    if (msg.seq && msg.seq !== activeSeq) return
    try {
      const subStream = typeof msg.subStream === 'number' ? (msg.subStream | 0) : -1
      const curTime = Number.isFinite(msg.time) ? Math.max(0, Number(msg.time)) : workerMediaTime()
      const rc = wasm.pt_set_sub_stream(subStream, curTime) | 0
      if (rc === ABI?.step?.needsFull && wasmTier === 'lite') {
        self.postMessage({ type: 'subNeedsFull', seq: activeSeq, subStream })
        return
      }
      if (lastConfiguredKey) {
        const parts = lastConfiguredKey.split(':')
        if (parts.length === 4) {
          parts[2] = String(subStream)
          lastConfiguredKey = parts.join(':')
        }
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
