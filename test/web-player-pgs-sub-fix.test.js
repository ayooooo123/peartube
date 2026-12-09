// Regression tests for P0 BigInt WASM crash in drainBackfilledSubtitles() and setSub resilience.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { page } from '../src/ui.js'

const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const LITE_WASM_BYTES = readFileSync(
  new URL('../web/assets/peartube_web_lite.wasm', import.meta.url)
)

async function instantiateRealLiteWasm() {
  const { instance } = await WebAssembly.instantiate(LITE_WASM_BYTES, {
    env: {
      host_stream_len: () => 0n,
      host_read_at: () => 0
    }
  })
  return instance.exports
}

async function loadWorkerWithRealWasm({ queue = [], setSubImpl } = {}) {
  const realWasm = await instantiateRealLiteWasm()
  const posted = []
  const timers = []
  let stepFastCalls = 0
  let stepCalls = 0
  let currentItem = null
  const pending = [...queue]

  const allocBytes = (bytes) => {
    const ptr = realWasm.pt_alloc(bytes.length) >>> 0
    new Uint8Array(realWasm.memory.buffer, ptr, bytes.length).set(bytes)
    return { ptr, len: bytes.length }
  }

  const wasmExports = {
    memory: realWasm.memory,
    pt_abi_json: () => realWasm.pt_abi_json(),
    pt_json_ptr: () => realWasm.pt_json_ptr(),
    pt_json_len: () => realWasm.pt_json_len(),
    pt_step_slot_ptr: () => realWasm.pt_step_slot_ptr(),
    pt_alloc: (n) => realWasm.pt_alloc(n),
    pt_free: (p, n) => realWasm.pt_free(p, n),
    pt_step_fast: (...args) => {
      stepFastCalls++
      // Invoke the real 8-arg WebAssembly export directly so passing BigInt as arg 0
      // throws the exact real WebAssembly TypeError ("Cannot convert a BigInt value to a number").
      return realWasm.pt_step_fast(...args)
    },
    pt_step: (...args) => {
      stepCalls++
      assert.equal(args.length, 0, 'pt_step must be invoked with zero arguments')
      if (pending.length === 0) {
        currentItem = null
        return 0
      }
      currentItem = pending.shift()
      return currentItem.code
    },
    pt_out_ptr: () => currentItem?.ptr ?? 0,
    pt_out_len: () => currentItem?.len ?? 0,
    pt_out_pts: () => currentItem?.pts ?? 0,
    pt_out_dur: () => currentItem?.dur ?? 0,
    pt_out_w: () => currentItem?.w ?? 0,
    pt_out_h: () => currentItem?.h ?? 0,
    pt_out_x: () => currentItem?.x ?? 0,
    pt_out_y: () => currentItem?.y ?? 0,
    pt_out_cw: () => currentItem?.cw ?? 0,
    pt_out_ch: () => currentItem?.ch ?? 0,
    pt_set_sub_stream: (subStream, curTime) => {
      if (setSubImpl) return setSubImpl(subStream, curTime)
      return pending.length
    },
    pt_ctrl_buffered_ahead: () => 0
  }

  const selfObj = {
    performance: { timeOrigin: 0, now: () => 1000 },
    postMessage: (m, transfer) => posted.push({ msg: m, transfer }),
    onmessage: null
  }

  const sandbox = {
    self: selfObj,
    performance: selfObj.performance,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Int32Array,
    Uint32Array,
    Float64Array,
    ArrayBuffer,
    BigInt,
    Map,
    Set,
    Promise,
    Math,
    Number,
    Boolean,
    String,
    Error,
    TypeError,
    AbortController,
    WebAssembly,
    fetch: () =>
      Promise.resolve({
        ok: true,
        status: 206,
        headers: { get: () => '' },
        arrayBuffer: async () => new ArrayBuffer(0)
      }),
    XMLHttpRequest: function () {},
    setTimeout: (fn, ms) => {
      const id = timers.length + 1
      timers.push({ id, fn, ms, cleared: false })
      return id
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id)
      if (t) t.cleared = true
    }
  }

  vm.createContext(sandbox)
  vm.runInContext(WORKER_SRC, sandbox)
  vm.runInContext(
    'activateWasm(__wasm); wasmFull = __wasm; closed = false; configured = true; streamingMode = true; streamLen = 2 * 1024 * 1024 * 1024; activeSeq = 7; mseBufferedAheadSec = 4.25;',
    Object.assign(sandbox, { __wasm: wasmExports })
  )

  return {
    realWasm,
    sandbox,
    selfObj,
    posted,
    allocBytes,
    pushQueue: (...items) => pending.push(...items),
    getStepFastCalls: () => stepFastCalls,
    getStepCalls: () => stepCalls,
    evalInWorker: (code) => vm.runInContext(code, sandbox)
  }
}

test('real WASM pt_step_fast rejects BigInt arg0 while drainBackfilledSubtitles uses pt_step() and emits subText + subBitmap', async () => {
  const realWasm = await instantiateRealLiteWasm()
  assert.equal(realWasm.pt_step_fast.length, 8, 'real WASM pt_step_fast must take 8 arguments')
  assert.equal(realWasm.pt_step.length, 0, 'real WASM pt_step must take 0 arguments')
  assert.throws(
    () => realWasm.pt_step_fast(BigInt(1024), 1000),
    { name: 'TypeError', message: /Cannot convert a BigInt value to a number/ },
    'calling real WASM pt_step_fast with (BigInt(streamLen), nowWall) throws BigInt TypeError'
  )

  const env = await loadWorkerWithRealWasm()
  const abi = env.evalInWorker('ABI')
  assert.ok(env.evalInWorker('slotPtr') > 0, 'real WASM provides a non-zero StepSlot pointer')

  const textPayload = new TextEncoder().encode('Hello PGS/SRT backfill')
  const textAlloc = env.allocBytes(textPayload)
  const bmpPayload = new Uint8Array([0x11, 0x22, 0x33, 0xff, 0x44, 0x55, 0x66, 0xee])
  const bmpAlloc = env.allocBytes(bmpPayload)

  env.pushQueue(
    {
      code: abi.step.subText,
      ptr: textAlloc.ptr,
      len: textAlloc.len,
      pts: 12.5,
      dur: 15.25
    },
    {
      code: abi.step.subBitmap,
      ptr: bmpAlloc.ptr,
      len: bmpAlloc.len,
      pts: 16.0,
      dur: 19.5,
      w: 2,
      h: 1,
      x: 120,
      y: 940,
      cw: 1920,
      ch: 1080
    }
  )

  let caughtErr = null
  try {
    env.evalInWorker('drainBackfilledSubtitles(2)')
  } catch (err) {
    caughtErr = err
  }
  assert.equal(
    caughtErr,
    null,
    `drainBackfilledSubtitles(2) must not throw (got: ${caughtErr?.name}: ${caughtErr?.message})`
  )
  assert.equal(env.getStepFastCalls(), 0, 'drainBackfilledSubtitles must never invoke pt_step_fast')
  assert.equal(env.getStepCalls(), 2, 'drainBackfilledSubtitles must drain via pt_step()')

  assert.equal(env.posted.length, 2, 'emits both backfilled subtitle messages')
  assert.deepEqual(
    { ...env.posted[0].msg },
    {
      type: 'subText',
      seq: 7,
      start: 12.5,
      end: 15.25,
      text: 'Hello PGS/SRT backfill'
    }
  )

  const bmpMsg = env.posted[1].msg
  assert.equal(bmpMsg.type, 'subBitmap')
  assert.equal(bmpMsg.seq, 7)
  assert.equal(bmpMsg.start, 16.0)
  assert.equal(bmpMsg.end, 19.5)
  assert.equal(bmpMsg.x, 120)
  assert.equal(bmpMsg.y, 940)
  assert.equal(bmpMsg.w, 2)
  assert.equal(bmpMsg.h, 1)
  assert.equal(bmpMsg.cw, 1920)
  assert.equal(bmpMsg.ch, 1080)
  assert.deepEqual(Array.from(new Uint8Array(bmpMsg.buf)), Array.from(bmpPayload))
  assert.deepEqual([...env.posted[1].transfer], [bmpMsg.buf])
})

test('setSub drains backfilled subtitles without BigInt crash, posts subReady with mseAhead, and catches WASM traps', async () => {
  const env = await loadWorkerWithRealWasm()
  const abi = env.evalInWorker('ABI')

  const bmpPayload = new Uint8Array([0xaa, 0xbb, 0xcc, 0xff])
  const bmpAlloc = env.allocBytes(bmpPayload)
  env.pushQueue({
    code: abi.step.subBitmap,
    ptr: bmpAlloc.ptr,
    len: bmpAlloc.len,
    pts: 42.0,
    dur: 45.0,
    w: 1,
    h: 1,
    x: 10,
    y: 20,
    cw: 3840,
    ch: 2160
  })

  let caughtSetSubErr = null
  try {
    env.selfObj.onmessage({
      data: { cmd: 'setSub', seq: 7, subStream: 3, time: 42.0 }
    })
  } catch (err) {
    caughtSetSubErr = err
  }
  assert.equal(
    caughtSetSubErr,
    null,
    `setSub must not throw (got: ${caughtSetSubErr?.name}: ${caughtSetSubErr?.message})`
  )
  assert.equal(env.getStepFastCalls(), 0, 'setSub must not call pt_step_fast')

  const subBitmaps = env.posted.filter((p) => p.msg.type === 'subBitmap')
  const subReadies = env.posted.filter((p) => p.msg.type === 'subReady')
  assert.equal(subBitmaps.length, 1, 'setSub emitted backfilled PGS subBitmap')
  assert.equal(subReadies.length, 1, 'setSub posted subReady')
  assert.deepEqual(
    { ...subReadies[0].msg },
    {
      type: 'subReady',
      seq: 7,
      subStream: 3,
      backfilled: 1,
      mseAhead: 4.25
    }
  )

  // When 4K RAM cache evicted currentTime (backfilled === 0), subReady still reports mseAhead so UI can resync-seek.
  env.posted.length = 0
  let caughtEvictedErr = null
  try {
    env.selfObj.onmessage({
      data: { cmd: 'setSub', seq: 7, subStream: 4, time: 180.0 }
    })
  } catch (err) {
    caughtEvictedErr = err
  }
  assert.equal(
    caughtEvictedErr,
    null,
    `setSub with 0 backfilled items must not throw (got: ${caughtEvictedErr?.message})`
  )
  assert.deepEqual(
    { ...env.posted[0]?.msg },
    {
      type: 'subReady',
      seq: 7,
      subStream: 4,
      backfilled: 0,
      mseAhead: 4.25
    }
  )

  // A WASM trap during setSub must be caught cleanly inside self.onmessage and reset the trapped WASM instance.
  const trapEnv = await loadWorkerWithRealWasm({
    setSubImpl: () => {
      throw new WebAssembly.RuntimeError('unreachable')
    }
  })
  let caughtTrapErr = null
  try {
    trapEnv.selfObj.onmessage({
      data: { cmd: 'setSub', seq: 7, subStream: 2, time: 10.0 }
    })
  } catch (err) {
    caughtTrapErr = err
  }
  assert.equal(
    caughtTrapErr,
    null,
    `setSub must catch WASM traps cleanly (got: ${caughtTrapErr?.name}: ${caughtTrapErr?.message})`
  )
  assert.equal(trapEnv.evalInWorker('wasm'), null, 'resetTrappedWasm clears wasm after trap')
  assert.equal(
    trapEnv.evalInWorker('configured'),
    false,
    'resetTrappedWasm clears configured after trap'
  )
  const errMsg = trapEnv.posted.find((p) => p.msg.type === 'error')?.msg
  assert.ok(errMsg, 'setSub posts an error message on WASM trap')
  assert.match(errMsg.error, /Decoder trap recovered:/)
})

test('relay UI exposes Sources/Soulseek, wires /v1/discover/watch playback, retries evicted PGS backfill, and removes Primary channel key UX', () => {
  assert.match(
    page,
    /<a href="#search" data-tab="search"><svg[^>]*>[\s\S]*?<\/svg>Sources<\/a>/,
    'top nav exposes Sources tab on desktop and mobile without narrow-only'
  )
  assert.match(
    page,
    /async function openDiscoverWatch\s*\(/,
    'relay UI wires YouTube-style openDiscoverWatch() playback'
  )
  assert.match(
    page,
    /id="pQualSel"/,
    'player modal includes #pQualSel quality switcher for external streams'
  )
  assert.match(page, /title:\s*'Soulseek'/, 'Settings explicitly labels Soulseek account group')
  assert.doesNotMatch(
    page,
    /Primary channel key/,
    'Primary channel key setting is removed from user-facing Settings UI'
  )
  assert.match(
    page,
    /\(S\.settings\.restartNeeded \|\| \[\]\)\.filter\(k => k !== 'channel'\)/,
    'spurious channel-only restart warnings are filtered out of header and Settings'
  )
  assert.match(
    page,
    /p\.subBackfillPending/,
    'subReady tracks non-disruptive out-of-band subtitle backfill without seeking or pausing audio'
  )
})
