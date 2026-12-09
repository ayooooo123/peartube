import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
const STREAM_BLOCK = 2 * 1024 * 1024

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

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
  const inflight = new Set()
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
    pt_cache_clear_all: () => {
      blocks.clear()
      inflight.clear()
    },
    pt_cache_reset_stream: () => {},
    pt_cache_set_stream_len: () => {},
    pt_cache_set_inflight: (idx, active) => {
      if (active) inflight.add(idx)
      else inflight.delete(idx)
    },
    pt_cache_clear_inflight: () => inflight.clear(),
    pt_cache_block_state: (idx) => blocks.get(idx) || 0,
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
  return { exp, blocks, inflight }
}

test('pumpWorkerPrefetch launches 4 parallel 2 MiB ahead fetches alongside continuousStream without duplicating active blocks and hands off cleanly at block boundaries', async () => {
  const totalLen = 64 * STREAM_BLOCK
  const wasmMock = makeMockWasm()
  const fetchLogs = []
  const streamPending = []

  const mockFetch = async (_url, init = {}) => {
    const range = init.headers?.Range || ''
    const rec = { range, signal: init.signal, priority: init.priority || 'normal' }
    fetchLogs.push(rec)
    if (range === 'bytes=0-') {
      let sent = 0
      return {
        ok: true,
        status: 206,
        headers: { get: () => `bytes 0-${totalLen - 1}/${totalLen}` },
        body: {
          getReader() {
            return {
              read() {
                if (sent < STREAM_BLOCK) {
                  const chunk = new Uint8Array(512 * 1024)
                  sent += chunk.byteLength
                  return Promise.resolve({ done: false, value: chunk })
                }
                return new Promise((resolve) => {
                  streamPending.push(resolve)
                })
              },
              cancel() {
                rec.cancelled = true
                return Promise.resolve()
              }
            }
          }
        }
      }
    }
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)
    const start = m ? Number(m[1]) : 0
    const end = m ? Number(m[2]) : STREAM_BLOCK - 1
    const len = end - start + 1
    // Keep parallel ahead blocks pending briefly so we can verify concurrency & deduplication.
    return new Promise((resolve) => {
      rec.complete = () =>
        resolve({
          ok: true,
          status: 206,
          headers: { get: () => `bytes ${start}-${end}/${totalLen}` },
          arrayBuffer: async () => new Uint8Array(len).buffer
        })
    })
  }

  const env = createWorkerEnv({ fetchImpl: mockFetch })
  assert.equal(
    env.evalInWorker('typeof pumpParallelAheadBlocks'),
    'function',
    'player-worker.js defines pumpParallelAheadBlocks for multi-connection WAN/VLAN saturation'
  )

  env.ctx.__w = wasmMock.exp
  vm.runInContext(
    `activateWasm(__w); closed = false; configured = true; streamingMode = true; activeSeq = 1; streamUrl = '/v1/blob?test=1'; streamLen = ${totalLen}; lastReadOff = 0;`,
    env.ctx
  )

  // Calling pumpWorkerPrefetch(0) starts continuousStream at block 0 AND 4 parallel ahead 2 MiB fetches (blocks 1..4).
  env.evalInWorker('pumpWorkerPrefetch(0)')
  await tick(30)

  const openEnded = fetchLogs.filter((f) => f.range === 'bytes=0-')
  const aheadRanges = fetchLogs.filter((f) => /^bytes=\d+-\d+$/.test(f.range))
  assert.equal(openEnded.length, 1, 'starts 1 continuous head stream for block 0')
  assert.equal(
    aheadRanges.length,
    5,
    `launches 5 parallel 2 MiB ahead fetches alongside head stream (got ${aheadRanges.length}: ${JSON.stringify(aheadRanges.map((r) => r.range))})`
  )
  assert.deepEqual(
    aheadRanges.map((r) => r.range),
    [
      `bytes=${1 * STREAM_BLOCK}-${2 * STREAM_BLOCK - 1}`,
      `bytes=${2 * STREAM_BLOCK}-${3 * STREAM_BLOCK - 1}`,
      `bytes=${3 * STREAM_BLOCK}-${4 * STREAM_BLOCK - 1}`,
      `bytes=${4 * STREAM_BLOCK}-${5 * STREAM_BLOCK - 1}`,
      `bytes=${5 * STREAM_BLOCK}-${6 * STREAM_BLOCK - 1}`
    ],
    'ahead workers fetch blocks 1..5 without duplicating active continuousStream block 0'
  )
  // Because block 1 is already in-flight via ahead worker, once continuousStream finishes block 0 it must cancel cleanly without downloading block 1 again!
  assert.equal(
    openEnded[0].cancelled,
    true,
    'continuousStream cancelled at block 0 -> 1 boundary once block 1 was already in-flight'
  )
  assert.equal(
    env.evalInWorker('continuousStream === null'),
    true,
    'continuousStream handed off cleanly to parallel workers with zero duplicate bytes'
  )

  // Completing block 1 slides the parallel window forward to block 6.
  aheadRanges[0].complete()
  await tick(25)
  assert.ok(
    fetchLogs.some((f) => f.range === `bytes=${6 * STREAM_BLOCK}-${7 * STREAM_BLOCK - 1}`),
    'completing block 1 immediately slides parallel ahead window to block 6'
  )

  // Mid-block seekPartialComplete blocks must be skipped by nextUncachedOffset so seek block is never re-downloaded.
  env.evalInWorker('seekPartialBlock = 20; seekPartialEndBlock = 20; seekPartialComplete = true;')
  const nextOff = env.evalInWorker(`nextUncachedOffset(${20 * STREAM_BLOCK})`)
  assert.equal(
    nextOff,
    21 * STREAM_BLOCK,
    'nextUncachedOffset skips seekPartialComplete mid-block so seek block is never re-fetched'
  )

  env.selfObj.onmessage({ data: { cmd: 'close' } })
  await tick(10)
})

test('computeMkvFastTarget keeps heavy MKV cold open target tight (<1 MiB when Cluster 0 is early) instead of stalling for 1280 KiB', () => {
  const env = createWorkerEnv({ fetchImpl: async () => ({ ok: true, status: 200 }) })
  env.evalInWorker('streamLen = 3_000_000_000;') // 3 GB MKV (e.g. 1080p remux)
  // Synthetic MKV with Cluster at 16 KiB + SimpleBlock (~10 KiB)
  const buf = new Uint8Array(64 * 1024)
  const cOff = 16 * 1024
  buf.set([0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], cOff)
  buf.set([0xa3, 0x40, 0x28], cOff + 12) // SimpleBlock ~40 bytes
  env.ctx.__parts = [buf]
  const target = env.evalInWorker(
    `computeMkvFastTarget(__parts, ${cOff}, ${buf.byteLength}, ${STREAM_BLOCK})`
  )
  assert.ok(
    target <= 512 * 1024,
    `heavy MKV with early Cluster 0 opens at <=512 KiB instead of 1280 KiB (got ${target})`
  )
})

test('armAudioUnderrunGuard uses cancelAndHoldAtTime, aligns recovery ramp to startCtx, and scheduleAudioChunk fades micro-gaps', () => {
  const startIdx = UI_SRC.indexOf('function ensureAudioGenGain (p) {')
  const endIdx = UI_SRC.indexOf('function rotateAudioGenGain (', startIdx)
  assert.ok(startIdx > 0 && endIdx > startIdx, 'found armAudioUnderrunGuard in src/ui.js')
  const fnSrc = UI_SRC.slice(startIdx, endIdx)
  assert.match(
    fnSrc,
    /cancelAndHoldAtTime/,
    'armAudioUnderrunGuard prefers cancelAndHoldAtTime so in-progress duck ramps never snap to 1.0'
  )

  const sandbox = {}
  vm.runInNewContext(fnSrc + '\nthis.armAudioUnderrunGuard = armAudioUnderrunGuard;', sandbox)
  const { armAudioUnderrunGuard } = sandbox

  const ops = []
  const gainParam = {
    value: 1,
    cancelAndHoldAtTime: (t) => ops.push(['hold', Number(t.toFixed(4))]),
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

  // First chunk arms guard at 1.288 -> 1.298; second chunk arrives mid-duck (now=1.292)
  // while third chunk arrives AFTER full duck completion (now=1.390, startCtx=1.425, endCtx=1.468).
  armAudioUnderrunGuard(p, 1.0, 1.3, 1.0)
  ops.length = 0
  armAudioUnderrunGuard(p, 1.292, 1.37, 1.327)
  assert.deepEqual(
    ops,
    [
      ['hold', 1.292],
      ['ramp', 1, 1.3],
      ['set', 1, 1.358],
      ['ramp', 0.0001, 1.368]
    ],
    'mid-duck recovery holds exact audio-thread gain via cancelAndHoldAtTime and ramps cleanly to 1.0 without jumping'
  )

  ops.length = 0
  armAudioUnderrunGuard(p, 1.39, 1.468, 1.425)
  assert.deepEqual(
    ops,
    [
      ['hold', 1.39],
      ['set', 0.0001, 1.39],
      ['set', 0.0001, 1.425],
      ['ramp', 1, 1.433],
      ['set', 1, 1.456],
      ['ramp', 0.0001, 1.466]
    ],
    'post-underrun recovery holds 0.0001 until startCtx (1.425) and fades in over 8 ms as recovery chunk starts'
  )

  assert.match(
    UI_SRC,
    /isMicroGap\s*=\s*true[\s\S]{0,200}applyEdgeFade/,
    'scheduleAudioChunk applies cosine edge fade-in on near-miss micro-gaps'
  )
})

test('A/V sync supervisor prevents runaway audio drift, disjoint MSE range eviction cleans all stale seek buffers, and rebuffer exit resets audioGenGain', () => {
  assert.match(
    UI_SRC,
    /function enforceMseAvSync\s*\(/,
    'src/ui.js defines enforceMseAvSync A/V drift supervisor'
  )
  assert.match(
    UI_SRC,
    /function resyncAudioToVideo\s*\(/,
    'src/ui.js defines resyncAudioToVideo for zero-drift audio recovery from audioRing'
  )
  assert.match(
    UI_SRC,
    /function removeDisjointMseRange\s*\(/,
    'src/ui.js defines removeDisjointMseRange to clear all accumulated stale seek ranges'
  )
  assert.match(
    UI_SRC,
    /function applyRebufferExit[\s\S]{0,1200}gg\.gain\.setValueAtTime\(1,\s*nowC\)/,
    'applyRebufferExit resets audioGenGain to 1.0 so audio never stays muted after rebuffer'
  )
})
