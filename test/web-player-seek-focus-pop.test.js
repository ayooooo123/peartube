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
  const partialWrites = []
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
    pt_cache_append_partial: (start, _ptr, len) => {
      partialWrites.push({ start: Number(start), len })
    },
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
  return { exp, blocks, partialWrites }
}

test('mid-block seek continuousStream hands off cleanly when a network chunk crosses the block boundary into an in-flight parallel block', async () => {
  const totalLen = 64 * STREAM_BLOCK
  const seekOff = 10 * STREAM_BLOCK + STREAM_BLOCK - 24 * 1024 // 24 KiB before block 11
  const wasmMock = makeMockWasm()
  const fetchLogs = []

  const mockFetch = async (_url, init = {}) => {
    const range = init.headers?.Range || ''
    const rec = { range, signal: init.signal, cancelled: false }
    fetchLogs.push(rec)
    if (range === `bytes=${seekOff}-`) {
      let sent = 0
      return {
        ok: true,
        status: 206,
        headers: { get: () => `bytes ${seekOff}-${totalLen - 1}/${totalLen}` },
        body: {
          getReader() {
            return {
              read() {
                if (sent === 0) {
                  // Single 64 KiB network chunk straddling the block 10 -> block 11 boundary!
                  // (24 KiB in block 10 + 40 KiB in block 11, so cursor % STREAM_BLOCK !== 0 if not stopped!)
                  sent++
                  return Promise.resolve({ done: false, value: new Uint8Array(64 * 1024) })
                }
                return new Promise(() => {})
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
    // Keep parallel block 11 in-flight until aborted
    return new Promise((_res, rej) => {
      init.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true })
    })
  }

  const env = createWorkerEnv({ fetchImpl: mockFetch })
  env.ctx.__w = wasmMock.exp
  vm.runInContext(
    `activateWasm(__w); closed = false; configured = true; streamingMode = true; activeSeq = 1; streamUrl = '/v1/blob?seek=1'; streamLen = ${totalLen}; lastReadOff = ${seekOff}; prefetchAnchorBlock = 10;`,
    env.ctx
  )

  try {
    // Start block 11 as an in-flight parallel worker, then start mid-block seek continuousStream at 24 KiB before block 11.
    env.evalInWorker('startWorkerBlockFetch(11, true)')
    env.evalInWorker(`startContinuousStream(${seekOff}, { exact: true, seq: 1 })`)
    await tick(30)

    const streamReq = fetchLogs.find((f) => f.range === `bytes=${seekOff}-`)
    assert.ok(streamReq, 'started mid-block seek continuousStream')
    assert.equal(
      streamReq.cancelled,
      true,
      'continuousStream cancelled immediately when 64 KiB chunk crossed into in-flight block 11'
    )
    assert.equal(
      env.evalInWorker('continuousStream === null'),
      true,
      'continuousStream handed off to parallel block 11 with zero overlap'
    )
    assert.equal(
      wasmMock.blocks.get(11) || 0,
      0,
      'continuousStream did NOT overwrite in-flight parallel block 11'
    )
  } finally {
    env.selfObj.onmessage({ data: { cmd: 'close' } })
    await tick(10)
  }
})

test('enforceMseAvSync skips unfocused/occluded/paused windows, never drags audio backwards to loop, and applyRebufferExit resumes existing audioNodes without backward overlap', () => {
  const syncIdx = UI_SRC.indexOf('function enforceMseAvSync () {')
  const exitIdx = UI_SRC.indexOf('function applyRebufferExit (', syncIdx)
  const primeIdx = UI_SRC.indexOf('function tryPrime ()', exitIdx)
  assert.ok(syncIdx > 0 && exitIdx > syncIdx && primeIdx > exitIdx, 'found sync & rebuffer fns')

  const syncSrc = UI_SRC.slice(syncIdx, exitIdx)
  const exitSrc = UI_SRC.slice(exitIdx, primeIdx)

  assert.match(
    syncSrc,
    /document\.hidden\s*\|\|\s*effectiveHidden\(\)\s*\|\|\s*video\.paused/,
    'enforceMseAvSync bails out when tab is hidden, window is occluded, or video is paused'
  )
  assert.match(
    syncSrc,
    /!document\.hasFocus\(\)/,
    'enforceMseAvSync bails out when browser window loses focus so background audio never loops'
  )
  assert.doesNotMatch(
    syncSrc,
    /drift\s*>\s*0\.45[\s\S]{0,80}resyncAudioToVideo/,
    'enforceMseAvSync never calls resyncAudioToVideo backwards when audio leads video (drift > 0)'
  )
  assert.match(
    exitSrc,
    /p\.audioNodes\.length\s*===\s*0\s*&&\s*resyncAudioToVideo\(Math\.max\(resumeAt,\s*curA\)\)/,
    'applyRebufferExit only reschedules from audioRing when audioNodes is empty and never jumps backwards'
  )

  const retIdx = UI_SRC.indexOf("} else if (m.type === 'returnCtrl') {")
  const retEnd = UI_SRC.indexOf("} else if (m.type === 'videoPrimed') {", retIdx)
  assert.ok(retIdx > 0 && retEnd > retIdx, 'found returnCtrl handler')
  const retSrc = UI_SRC.slice(retIdx, retEnd)
  assert.match(
    retSrc,
    /lastReturnSeekWall/,
    'returnCtrl throttles MSE mode-3 fallback seeks so focus/occlusion flicker cannot loop audio'
  )
})

test('setPageHidden keeps MSE video demux and async prefetch yielding active when window loses focus or is occluded', async () => {
  const hiddenCalls = []
  const yieldCalls = []
  const wasmMock = makeMockWasm()
  wasmMock.exp.pt_set_hidden = (h) => hiddenCalls.push(h)
  wasmMock.exp.pt_cache_should_yield = (_s, h) => {
    yieldCalls.push(h)
    return 0
  }

  const env = createWorkerEnv({
    fetchImpl: async (_url, init = {}) =>
      new Promise((_res, rej) => {
        init.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true })
      })
  })
  env.ctx.__w = wasmMock.exp
  vm.runInContext(
    `activateWasm(__w); closed = false; configured = true; streamingMode = true; useMse = true; activeSeq = 1; streamUrl = '/v1/blob?mse=1'; streamLen = ${64 * STREAM_BLOCK};`,
    env.ctx
  )

  try {
    env.evalInWorker('setPageHidden(true); shouldYieldForNextBlock();')
    assert.deepEqual(
      hiddenCalls,
      [0],
      'MSE mode never calls pt_set_hidden(1) on blur/occlusion so video segments keep arriving and returnSync never loops'
    )
    assert.deepEqual(
      yieldCalls,
      [0],
      'MSE mode keeps should_yield_for_next_block active while hidden/occluded so async prefetch never falls into sync XHR stalls'
    )

    // Non-MSE software mode still passes hidden=1 to save CPU decode while occluded.
    env.evalInWorker(
      'setPageHidden(false); useMse = false; setPageHidden(true); shouldYieldForNextBlock();'
    )
    assert.equal(
      hiddenCalls.at(-1),
      1,
      'non-MSE software mode still hides video decode when occluded'
    )
    assert.equal(yieldCalls.at(-1), 1, 'non-MSE mode passes hidden=1 to shouldYieldForNextBlock')
  } finally {
    env.selfObj.onmessage({ data: { cmd: 'close' } })
    await tick(10)
  }
})

test('startStripedWorkerBlockFetch stripes an unprimed immediate seek block across 4 parallel 512 KiB ranges and commits out-of-order completions contiguously', async () => {
  const totalLen = 64 * STREAM_BLOCK
  const blockIdx = 12
  const blockStart = blockIdx * STREAM_BLOCK
  const wasmMock = makeMockWasm()
  const commits = []
  const origCommit = wasmMock.exp.pt_cache_commit_chunk
  wasmMock.exp.pt_cache_commit_chunk = (idx, newValid, complete) => {
    commits.push({ idx, newValid, complete })
    return origCommit(idx, newValid, complete)
  }

  const resolvers = new Map()
  const rangesRequested = []
  const mockFetch = async (_url, init = {}) => {
    const range = init.headers?.Range || ''
    rangesRequested.push(range)
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)
    const len = Number(m[2]) - Number(m[1]) + 1
    return await new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      resolvers.set(range, () => {
        resolve({
          ok: true,
          status: 206,
          headers: { get: () => `bytes ${m[1]}-${m[2]}/${totalLen}` },
          arrayBuffer: async () => new Uint8Array(len).buffer
        })
      })
    })
  }

  const env = createWorkerEnv({ fetchImpl: mockFetch })
  env.ctx.__w = wasmMock.exp
  wasmMock.blocks.set(11, STREAM_BLOCK | 0x80000000)
  vm.runInContext(
    `activateWasm(__w); closed = false; configured = true; playerPrimed = false; streamingMode = true; activeSeq = 1; streamUrl = '/v1/blob?stripe=1'; streamLen = ${totalLen}; prefetchAnchorBlock = 11;`,
    env.ctx
  )

  try {
    // pumpParallelAheadBlocks launches 4 parallel 512 KiB stripes for immediate seek block 12 and holds lookahead blocks 13..15.
    env.evalInWorker('pumpParallelAheadBlocks(11)')
    await tick(10)

    assert.equal(
      rangesRequested.length,
      4,
      'launched 4 parallel 512 KiB stripes for immediate seek block'
    )
    assert.equal(rangesRequested[0], `bytes=${blockStart}-${blockStart + 512 * 1024 - 1}`)
    assert.equal(
      rangesRequested[3],
      `bytes=${blockStart + 1536 * 1024}-${blockStart + STREAM_BLOCK - 1}`
    )

    // Complete stripes 3, 2, 1 BEFORE stripe 0 — none should commit prematurely before stripe 0 finishes.
    resolvers.get(rangesRequested[3])()
    resolvers.get(rangesRequested[2])()
    resolvers.get(rangesRequested[1])()
    await tick(15)
    assert.equal(
      commits.length,
      0,
      'out-of-order stripes 1..3 wait for stripe 0 so cached prefix stays contiguous'
    )

    // Completing stripe 0 commits all 4 stripes contiguously and marks block 12 complete.
    resolvers.get(rangesRequested[0])()
    await tick(20)
    assert.deepEqual(
      commits.map((c) => [c.newValid, c.complete]),
      [
        [512 * 1024, 0],
        [1024 * 1024, 0],
        [1536 * 1024, 0],
        [STREAM_BLOCK, 1]
      ],
      'all 4 stripes committed in exact contiguous offset order with final block marked complete'
    )
    assert.equal(
      env.evalInWorker(`isBlockCompleteInRust(${blockIdx})`),
      true,
      'block 12 is complete in Rust cache'
    )
  } finally {
    env.selfObj.onmessage({ data: { cmd: 'close' } })
    await tick(10)
  }
})
