import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const CONTROLLER_RS = readFileSync(new URL('../web/src/controller.rs', import.meta.url), 'utf8')
const ABI_RS = readFileSync(new URL('../web/src/abi.rs', import.meta.url), 'utf8')
const LIB_RS = readFileSync(new URL('../web/src/lib.rs', import.meta.url), 'utf8')

function createWorkerSandbox() {
  const selfObj = {
    performance: { timeOrigin: 0, now: () => 0 },
    postMessage: () => {},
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
    fetch: async () => ({ ok: false, status: 404 }),
    WebAssembly,
    XMLHttpRequest: function MockXhr() {}
  })
  vm.runInContext(WORKER_SRC, ctx)
  return (code) => vm.runInContext(code, ctx)
}

test('netEst.recordBytes excludes backpressure pauses so healthy LAN stays above 1.35x media_bps while true slow links decay accurately', () => {
  const run = createWorkerSandbox()
  // Fast LAN: 2 MB bursts taking 20 ms each separated by 1200 ms backpressure pauses.
  const lanBps = run(`(() => {
    netEst.reset()
    let t = 1000
    for (let burst = 0; burst < 25; burst++) {
      if (burst > 0) {
        t += 1200
        netEst.onBackpressurePause()
      }
      // First chunk after pause resets timing baseline; 20 chunks of 100 KB over 20 ms = 100 MB/s.
      netEst.recordBytes(64 * 1024, t)
      for (let i = 1; i <= 20; i++) {
        t += 1
        netEst.recordBytes(100 * 1024, t)
      }
    }
    return netEst.effectiveLinkBps()
  })()`)
  assert.ok(
    lanBps > 50_000_000,
    `expected LAN effectiveLinkBps > 50 MB/s despite 1.2s backpressure pauses, got ${lanBps}`
  )

  // Real slow link: 64 KB every 400 ms (160 KB/s) with no backpressure pause must still measure ~160 KB/s.
  const slowBps = run(`(() => {
    netEst.reset()
    let t = 1000
    netEst.recordBytes(64 * 1024, t)
    for (let i = 1; i <= 6; i++) {
      t += 400
      netEst.recordBytes(64 * 1024, t)
    }
    return netEst.effectiveLinkBps()
  })()`)
  assert.ok(slowBps > 100_000 && slowBps < 300_000, `expected slow link ~160 KB/s, got ${slowBps}`)
})

test('copyPooledSlice selects best-fit buffer and recycleMse caps pooled ArrayBuffers at 3 MiB', () => {
  const run = createWorkerSandbox()
  const res = run(`(() => {
    wasm = { memory: new WebAssembly.Memory({ initial: 32 }) }
    const pool = [new ArrayBuffer(3 * 1024 * 1024), new ArrayBuffer(1 * 1024 * 1024), new ArrayBuffer(2 * 1024 * 1024)]
    const picked = copyPooledSlice(pool, 0, 1500 * 1024)
    return { pickedSize: picked.ab.byteLength, remaining: pool.map(b => b.byteLength) }
  })()`)
  assert.equal(
    res.pickedSize,
    2 * 1024 * 1024,
    'best-fit must pick 2 MiB buffer over 3 MiB buffer for 1.5 MiB slice'
  )
  assert.deepEqual(Array.from(res.remaining), [3 * 1024 * 1024, 1 * 1024 * 1024])

  // recycleMse drops oversized (> 3 MiB) spike buffers and retains <= 3 MiB buffers.
  const poolLens = run(`(() => {
    freeMsePool.length = 0
    self.onmessage({ data: { cmd: 'recycleMse', buf: new ArrayBuffer(5 * 1024 * 1024) } })
    self.onmessage({ data: { cmd: 'recycleMse', buf: new ArrayBuffer(2 * 1024 * 1024) } })
    self.onmessage({ data: { cmd: 'recycleMse', buf: new ArrayBuffer(3 * 1024 * 1024) } })
    return freeMsePool.map(b => b.byteLength)
  })()`)
  assert.deepEqual(Array.from(poolLens), [2 * 1024 * 1024, 3 * 1024 * 1024])
})

test('worker prefetch limits align with 7-block StreamCache and Rust releases tail_probe and drops old mse_seg_buf before realloc', () => {
  const run = createWorkerSandbox()
  assert.ok(
    run('CONTINUOUS_BACKPRESSURE_BYTES') <= 8 * 1024 * 1024,
    'continuous backpressure <= 8 MiB'
  )
  assert.ok(run('WORKER_LOOKAHEAD_BLOCKS') <= 4, 'worker lookahead <= 4 blocks')
  assert.ok(run('PARALLEL_LOOKAHEAD_BLOCKS') <= 4, 'parallel lookahead <= 4 blocks')
  assert.ok(
    run('WORKER_LOOKAHEAD_BLOCKS >= PARALLEL_LOOKAHEAD_BLOCKS'),
    'abortStaleWorkerPrefetch keep window must cover PARALLEL_LOOKAHEAD_BLOCKS'
  )
  assert.ok(run('PARALLEL_AHEAD_CONCURRENCY') <= 3, 'parallel ahead concurrency <= 3 sockets')

  assert.match(
    CONTROLLER_RS,
    /pub const PREFETCH_LOOKAHEAD_BLOCKS: usize = 4;/,
    'Rust prefetch lookahead aligned to 4 blocks'
  )
  assert.match(
    CONTROLLER_RS,
    /const MAX_PARTIAL_BYTES: usize = 6 \* 1024 \* 1024;/,
    'partial_data capped at 6 MiB'
  )
  assert.match(
    ABI_RS,
    /clear_tail_probe\(\)\);\s*\n\s*st\.json_buf = manifest\.into_bytes\(\);/,
    'pt_open clears open-time tail_probe once headers are parsed'
  )
  assert.match(
    LIB_RS,
    /out = Vec::new\(\);\s*\n\s*out\.reserve_exact\(total_bytes - out\.len\(\)\);/,
    'build_fmp4_segment_into drops old Vec before reserve_exact to prevent overlapping wasm memory.grow'
  )
  assert.match(
    LIB_RS,
    /fn effective_mse_min_emit\(/,
    'steady-state MSE segment window enforces 1.5 MiB byte budget'
  )
})

test('large OOB subtitle backfill (>512 KiB) uses host-backed slice with ptr=0 so WASM memory never ratchets', async () => {
  const startIdx = WORKER_SRC.indexOf('function abortSubBackfill (')
  const endIdx = WORKER_SRC.indexOf('function ensureBinaryCueCache (', startIdx)
  assert.ok(startIdx >= 0 && endIdx > startIdx)
  const headersIdx = WORKER_SRC.indexOf('function asideHeaders (')
  const helperSrc =
    WORKER_SRC.slice(headersIdx, WORKER_SRC.indexOf('function startDeferredTailFetch (')) +
    WORKER_SRC.slice(startIdx, endIdx)

  let allocCalls = 0
  const backfillCalls = []
  let sliceDuringCall = null
  const bigPayload = new Uint8Array(2 * 1024 * 1024)
  bigPayload[0] = 0x1f
  bigPayload[bigPayload.length - 1] = 0x43

  const ctx = vm.createContext({
    AbortController,
    Uint8Array,
    Number,
    Math,
    subBackfillCtl: null,
    activeSubBackfillSlice: null,
    streamUrl: 'http://relay.local/v1/stream/4k.mkv',
    closed: false,
    activeSeq: 4,
    mseBufferedAheadSec: 3.1,
    self: { postMessage: () => {} },
    drainBackfilledSubtitles: () => {},
    fetch: async () => ({
      ok: true,
      status: 206,
      arrayBuffer: async () => bigPayload.buffer.slice(0)
    }),
    wasm: {
      memory: new WebAssembly.Memory({ initial: 1 }),
      pt_alloc: () => {
        allocCalls++
        return 128
      },
      pt_free: () => {},
      pt_backfill_sub_range: (subStream, curTime, off, ptr, len) => {
        sliceDuringCall = ctx.activeSubBackfillSlice
        backfillCalls.push({ subStream, curTime, off, ptr, len })
        return 1
      }
    }
  })
  vm.runInContext(helperSrc, ctx)

  await ctx.runAsyncSubBackfill(4, 16, 12.5, 100_000_000, 2 * 1024 * 1024)
  assert.equal(allocCalls, 0, 'large OOB backfill must not call wasm.pt_alloc')
  assert.deepEqual(backfillCalls, [
    { subStream: 16, curTime: 12.5, off: 100_000_000, ptr: 0, len: 2 * 1024 * 1024 }
  ])
  assert.ok(
    sliceDuringCall &&
      sliceDuringCall.base === 100_000_000 &&
      sliceDuringCall.bytes.byteLength === 2 * 1024 * 1024
  )
  assert.equal(
    ctx.activeSubBackfillSlice,
    null,
    'activeSubBackfillSlice cleared immediately in finally for GC'
  )
  assert.match(
    ABI_RS,
    /ExtraSlice::HostRange \{ base, len \}/,
    'abi.rs supports zero-WASM-growth host-backed backfill when ptr is null'
  )
  assert.match(
    WORKER_SRC,
    /activeSubBackfillSlice && off >= activeSubBackfillSlice\.base/,
    'host_read_at serves activeSubBackfillSlice directly from JS memory'
  )
})
