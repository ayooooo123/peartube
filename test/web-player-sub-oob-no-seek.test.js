import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const ABI_RS = readFileSync(new URL('../web/src/abi.rs', import.meta.url), 'utf8')

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker)
  assert.ok(s >= 0, `missing start marker: ${startMarker}`)
  const e = src.indexOf(endMarker, s)
  assert.ok(e > s, `missing end marker: ${endMarker}`)
  return src.slice(s, e)
}

test('subReady never calls seekTo on 0 backfilled cues so enabling PGS during a loud scene never pauses or crackles audio', () => {
  const subReadyBlock = sliceBetween(
    UI_SRC,
    "    } else if (m.type === 'subReady') {",
    "    } else if (m.type === 'readBlock') {"
  )
  const seekCalls = []
  const p = { seq: 7, subStream: 3, lastSubReadyAt: 0, subBackfillRetryKey: '' }
  const runHandler = (m) => {
    const ctx = vm.createContext({
      m,
      p,
      performance: { now: () => 1234 },
      currentMediaTime: () => 420.5,
      seekTo: (...args) => seekCalls.push(args),
      Boolean
    })
    vm.runInContext(`if (false) {\n${subReadyBlock}\n}`, ctx)
  }

  // Simulate enabling PGS during a loud action scene (backfilled=0, mseAhead=4.5s) and OOB pending.
  runHandler({ type: 'subReady', seq: 7, subStream: 3, backfilled: 0, mseAhead: 4.5 })
  runHandler({
    type: 'subReady',
    seq: 7,
    subStream: 3,
    backfilled: 0,
    backfillPending: true,
    mseAhead: 4.5
  })
  assert.deepEqual(
    seekCalls,
    [],
    'subReady must never call seekTo (pausing <video>/aborting audioSb causes max-volume crackle)'
  )
  assert.equal(p.subBackfillPending, true, 'subReady records backfillPending state')

  runHandler({
    type: 'subReady',
    seq: 7,
    subStream: 3,
    backfilled: 1,
    backfillPending: false,
    mseAhead: 4.5
  })
  assert.equal(
    p.subBackfillPending,
    false,
    'subReady clears backfillPending once OOB backfill finishes'
  )
  assert.deepEqual(seekCalls, [], 'completing OOB backfill never triggers seekTo')
})

test('worker runs async out-of-band Range backfill on STEP_NEED_BYTES during setSub without touching playback or StreamCache', async () => {
  assert.match(
    WORKER_SRC,
    /async function runAsyncSubBackfill\s*\(/,
    'player-worker.js defines async out-of-band subtitle backfill helper'
  )
  assert.match(
    ABI_RS,
    /pub extern "C" fn pt_sub_backfill_offset\(/,
    'abi.rs exports pt_sub_backfill_offset'
  )
  assert.match(
    ABI_RS,
    /pub extern "C" fn pt_sub_backfill_len\(/,
    'abi.rs exports pt_sub_backfill_len'
  )
  assert.match(
    ABI_RS,
    /pub unsafe extern "C" fn pt_backfill_sub_range\(/,
    'abi.rs exports pt_backfill_sub_range'
  )

  // Execute runAsyncSubBackfill directly in a minimal sandboxed VM to verify exact Range header,
  // WASM alloc/copy/free lifecycle, subtitle drain, and non-disruptive subReady completion.
  const startIdx = WORKER_SRC.indexOf('function abortSubBackfill (')
  assert.ok(startIdx >= 0, 'abortSubBackfill must exist')
  const endIdx = WORKER_SRC.indexOf('function ensureBinaryCueCache (', startIdx)
  assert.ok(endIdx > startIdx, 'runAsyncSubBackfill slice bounds must exist')
  const helperSrc =
    sliceBetween(WORKER_SRC, 'function asideHeaders (', 'function startDeferredTailFetch (') +
    WORKER_SRC.slice(startIdx, endIdx)

  const posted = []
  const drained = []
  const fetchCalls = []
  const backfillCalls = []
  const freed = []
  const mem = new WebAssembly.Memory({ initial: 1 })
  const payload = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x99, 0x42])

  const ctx = vm.createContext({
    AbortController,
    Uint8Array,
    Number,
    Math,
    subBackfillCtl: null,
    streamUrl: 'http://relay.local/v1/stream/test.mkv',
    closed: false,
    activeSeq: 9,
    mseBufferedAheadSec: 4.2,
    self: { postMessage: (msg) => posted.push({ ...msg }) },
    drainBackfilledSubtitles: (n) => drained.push(n),
    fetch: async (url, init) => {
      fetchCalls.push({ url, headers: init?.headers ? { ...init.headers } : {} })
      return {
        ok: true,
        status: 206,
        arrayBuffer: async () => payload.buffer.slice(0)
      }
    },
    wasm: {
      memory: mem,
      pt_alloc: () => 256,
      pt_free: (ptr, len) => freed.push([ptr, len]),
      pt_backfill_sub_range: (subStream, curTime, off, ptr, len) => {
        const copied = Array.from(new Uint8Array(mem.buffer, ptr, len))
        backfillCalls.push({ subStream, curTime, off, copied })
        return 2
      }
    }
  })
  vm.runInContext(helperSrc, ctx)

  await ctx.runAsyncSubBackfill(9, 3, 120.5, 50_000_000, 6_000_000)
  assert.deepEqual(fetchCalls, [
    {
      url: 'http://relay.local/v1/stream/test.mkv',
      headers: { Range: 'bytes=50000000-55999999' }
    }
  ])
  assert.deepEqual(backfillCalls, [
    {
      subStream: 3,
      curTime: 120.5,
      off: 50_000_000,
      copied: [0x1a, 0x45, 0xdf, 0xa3, 0x99, 0x42]
    }
  ])
  assert.deepEqual(freed, [[256, 6]], 'WASM scratch allocation freed in finally')
  assert.deepEqual(drained, [2], 'drains 2 backfilled subtitle items')
  assert.deepEqual(posted, [
    {
      type: 'subReady',
      seq: 9,
      subStream: 3,
      backfilled: 2,
      backfillPending: false,
      mseAhead: 4.2
    }
  ])
})
