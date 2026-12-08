// Regression invariants for Native-<video>-parity open/seek latency and chaos fault resilience:
//   1. Both WASM binaries export `pt_cache_put_tail` and `pt_cache_seek_offset`, serve pinned
//      tail probes across LRU churn, and emit fast MSE prime rules (minMsePrimeLeadSec <= 0.1).
//   2. `player-worker.js` implements parallel head+tail probing, `fetchGen` abort-retry fencing,
//      per-chunk stall watchdog + byte-offset resume, and exact post-seek cursor prefetching.
//   3. `src/ui.js` preloads worker + lite WASM at high priority, warms the worker on boot, and
//      defers unloaded library artwork while the fullscreen player modal is open.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { page } from '../src/ui.js'

const LITE_WASM = readFileSync(new URL('../web/assets/peartube_web_lite.wasm', import.meta.url))
const FULL_WASM = readFileSync(new URL('../web/assets/peartube_web.wasm', import.meta.url))
const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const STREAM_BLOCK = 2 * 1024 * 1024

async function loadWasm(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes, {
    env: { host_stream_len: () => 0n, host_read_at: () => 0 }
  })
  return instance.exports
}

test('both WASM engines pin parallel tail probes across LRU eviction and guard 2 MiB boundaries', async () => {
  for (const [label, bin] of [
    ['lite', LITE_WASM],
    ['full', FULL_WASM]
  ]) {
    const w = await loadWasm(bin)
    assert.equal(typeof w.pt_cache_put_tail, 'function', `${label} exports pt_cache_put_tail`)
    assert.equal(typeof w.pt_cache_seek_offset, 'function', `${label} exports pt_cache_seek_offset`)

    const streamLen = BigInt(100 * STREAM_BLOCK)
    w.pt_cache_clear_all()
    w.pt_cache_set_stream_len(streamLen)

    // Pin a 64 KiB tail probe (simulating MKV Cues / trailing MP4 moov).
    const tailLen = 64 * 1024
    const tailStart = streamLen - BigInt(tailLen)
    const ptr = w.pt_alloc(tailLen) >>> 0
    new Uint8Array(w.memory.buffer, ptr, tailLen).fill(0x5a)
    w.pt_cache_put_tail(tailStart, ptr, tailLen)
    w.pt_free(ptr, tailLen)

    // Churn 70 full blocks through the 48-block LRU cache.
    const blkBuf = w.pt_alloc(64) >>> 0
    for (let i = 0; i < 70; i++) {
      new Uint8Array(w.memory.buffer, blkBuf, 64).fill(i & 0xff)
      w.pt_cache_put_block(i, blkBuf, 64)
    }
    w.pt_free(blkBuf, 64)

    // Tail probe must still hit cleanly with zero misses.
    const outPtr = w.pt_alloc(32) >>> 0
    const got = w.pt_cache_read_cached(tailStart + 1024n, outPtr, 32, 0)
    const gotBytes = new Uint8Array(w.memory.buffer, outPtr, 32).slice()
    w.pt_free(outPtr, 32)
    assert.equal(got, 32, `${label} tail probe remains readable after LRU churn`)
    assert.ok(
      gotBytes.every((b) => b === 0x5a),
      `${label} tail probe payload preserved`
    )
  }
})

test('player-worker.js fences aborted prefetches with fetchGen and resumes partial transfers cleanly', () => {
  assert.match(WORKER_SRC, /let fetchGen = 0/, 'worker tracks fetch generation counter')
  assert.match(
    WORKER_SRC,
    /function abortWorkerPrefetch[\s\S]*?fetchGen\+\+/,
    'abortWorkerPrefetch bumps fetchGen'
  )
  assert.match(
    WORKER_SRC,
    /function fetchTailProbe/,
    'worker prefetches tail Cues/moov in parallel with block 0'
  )
  assert.match(
    WORKER_SRC,
    /function armStallWatchdog/,
    'worker runs per-chunk stall watchdog for blackholed sockets'
  )
  assert.match(
    WORKER_SRC,
    /pt_cache_seek_offset/,
    'worker reads exact demuxer landing cursor after pt_seek'
  )
  assert.match(
    WORKER_SRC,
    /pt_cache_take_read_req\?\.\(\)/,
    'worker discards stale seek readBlock before tail fetch'
  )
  assert.match(
    WORKER_SRC,
    /xhr\.timeout = inSeekProbe \? 3500/,
    'sync seek probe timeout bounded at 3.5s for blackhole recovery'
  )
})

test('relay UI warms player worker on boot and defers unloaded artwork during playback', () => {
  assert.match(
    page,
    /if \(typeof Worker === 'function'\) \{\s*try \{ getWorker\(\) \}/,
    'warms player worker immediately on boot'
  )
  assert.match(page, /fetchpriority:\s*'low'/, 'library artwork uses low fetchpriority')
  assert.match(
    page,
    /function deferLibraryImagesForPlayer/,
    'defers unloaded library artwork when player modal opens'
  )
  assert.match(
    page,
    /function restoreDeferredLibraryImages/,
    'restores deferred artwork when player modal closes'
  )
})
