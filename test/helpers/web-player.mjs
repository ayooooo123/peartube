import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import b4a from 'b4a'
import { encodeId, encodeUint, encodeVintSize } from '../../src/virtual-webm.js'

export const WORKER_SRC = readFileSync(
  new URL('../../web/assets/player-worker.js', import.meta.url),
  'utf8'
)
export const UI_SRC = readFileSync(new URL('../../src/ui.js', import.meta.url), 'utf8')
export const STREAM_BLOCK = 2 * 1024 * 1024

export const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

export function makeMockXhr() {
  return function MockXhr() {
    this.open = () => {}
    this.setRequestHeader = () => {}
    this.send = () => {
      this.status = 404
      this.response = new ArrayBuffer(0)
    }
  }
}

export function createWorkerSandbox({
  fetchImpl,
  instantiateImpl,
  webAssembly,
  xhrFactory,
  perfNow,
  location,
  selfExtras = {},
  ctxExtras = {},
  recordTransfer = false,
  clonePosted = false
} = {}) {
  const posted = []
  const selfObj = {
    ...(location ? { location } : {}),
    ...(perfNow ? { performance: { timeOrigin: 0, now: perfNow } } : {}),
    postMessage: (msg, transfer) => {
      if (recordTransfer) {
        posted.push({ msg, transfer: transfer || [] })
      } else if (clonePosted) {
        posted.push(msg && typeof msg === 'object' ? { ...msg } : msg)
      } else {
        posted.push(msg)
      }
    },
    onmessage: null,
    ...selfExtras
  }
  const wasmGlobal =
    webAssembly ||
    (instantiateImpl
      ? {
          RuntimeError: WebAssembly.RuntimeError,
          instantiateStreaming: null,
          instantiate: instantiateImpl
        }
      : WebAssembly)
  const ctx = vm.createContext({
    self: selfObj,
    performance: selfObj.performance || performance,
    URL,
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
    Boolean,
    String,
    JSON,
    Error,
    TypeError,
    console,
    fetch: fetchImpl || (async () => ({ ok: false, status: 404 })),
    WebAssembly: wasmGlobal,
    XMLHttpRequest: xhrFactory || makeMockXhr(),
    ...ctxExtras
  })
  vm.runInContext(WORKER_SRC, ctx)
  return {
    selfObj,
    ctx,
    posted,
    evalInWorker: (code) => vm.runInContext(code, ctx)
  }
}

export function makeMockStreamCacheWasm({ initialPages = 128, extraExports = {} } = {}) {
  const memory = new WebAssembly.Memory({ initial: initialPages })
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
    pt_cache_append_partial: () => {},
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
    },
    ...extraExports
  }
  return { exp, blocks, inflight }
}

export function makeMockEngine({
  tier,
  abi,
  onOpen,
  onConfigure,
  onStepFast,
  extraExports = {}
} = {}) {
  const mem = new WebAssembly.Memory({ initial: 4 })
  const abiJson = JSON.stringify(
    abi || {
      tier,
      step: {
        needsFull: -2,
        eof: 0,
        mseInit: 1,
        mseSegment: 2,
        videoRgba: 3,
        audioPlanarF32: 4,
        subText: 5,
        subBitmap: 6,
        videoYuv420: 7,
        videoPacket: 8,
        yield: 9,
        yieldBlock: 10
      },
      mode: { software: 0, mse: 1, webcodecs: 2 },
      limits: { maxCacheBlocks: 48, prefetchInFlight: 6, prefetchLookahead: 24 }
    }
  )
  let nextPtr = 4096
  let lastJson = new Uint8Array(0)
  const writeJson = (obj) => {
    lastJson = new TextEncoder().encode(typeof obj === 'string' ? obj : JSON.stringify(obj))
    new Uint8Array(mem.buffer, 512, lastJson.length).set(lastJson)
  }
  const exports = {
    memory: mem,
    pt_alloc: (size) => {
      const p = nextPtr
      nextPtr += Math.max(64, size)
      return p
    },
    pt_free: () => {},
    pt_abi_json: () => {
      writeJson(abiJson)
    },
    pt_step_slot_ptr: () => 256,
    pt_json_ptr: () => 512,
    pt_json_len: () => lastJson.length,
    pt_cache_clear_all: () => {},
    pt_cache_put_head: () => {},
    pt_cache_alloc_block: (_idx, size) => exports.pt_alloc(size),
    pt_cache_commit_block: () => -1,
    pt_cache_put_block: () => -1,
    pt_cache_set_partial: () => {},
    pt_cache_reset_stream: () => {},
    pt_cache_take_read_req: () => 0,
    pt_ctrl_apply_clock: () => {},
    pt_ctrl_media_time: () => 0,
    pt_ctrl_buffered_ahead: () => 0,
    pt_open: () =>
      onOpen
        ? onOpen(writeJson)
        : (writeJson({
            tier,
            needsFull: false,
            duration: 10,
            tracks: [],
            defaultVideo: 0,
            defaultAudio: -1
          }),
          0),
    pt_configure: (...args) => (onConfigure ? onConfigure(writeJson, ...args) : 0),
    pt_step_fast: (...args) => (onStepFast ? onStepFast(writeJson, ...args) : 0),
    pt_step: () => 0,
    pt_close: () => {},
    ...extraExports
  }
  return exports
}

export function tinyVp8Mkv() {
  const el = (id, payload) =>
    b4a.concat([encodeId(id), encodeVintSize(payload.byteLength), payload])
  const str = (s) => b4a.from(s, 'utf8')
  const f64 = (v) => {
    const b = b4a.alloc(8)
    new DataView(b.buffer, b.byteOffset, 8).setFloat64(0, v)
    return b
  }
  const ebml = el(
    0x1a45dfa3,
    b4a.concat([el(0x4286, encodeUint(1)), el(0x4282, str('matroska')), el(0x4287, encodeUint(4))])
  )
  const info = el(
    0x1549a966,
    b4a.concat([el(0x2ad7b1, encodeUint(1_000_000)), el(0x4489, f64(2000))])
  )
  const video = el(0xe0, b4a.concat([el(0xb0, encodeUint(16)), el(0xba, encodeUint(16))]))
  const track = el(
    0xae,
    b4a.concat([
      el(0xd7, encodeUint(1)),
      el(0x73c5, encodeUint(1)),
      el(0x83, encodeUint(1)),
      el(0x86, str('V_VP8')),
      video
    ])
  )
  const frame = b4a.from([0x9d, 0x01, 0x2a, 0x10, 0x00, 0x10, 0x00])
  const block = el(
    0xa3,
    b4a.concat([b4a.from([0x81, 0x00, 0x00, 0x80]), b4a.from([0x10, 0x02, 0x00]), frame])
  )
  const cluster = el(0x1f43b675, b4a.concat([el(0xe7, encodeUint(0)), block]))
  const segment = el(0x18538067, b4a.concat([info, el(0x1654ae6b, track), cluster]))
  return b4a.concat([ebml, segment])
}

export function findFunctionSource(src, name) {
  let start = src.indexOf(`function ${name} (`)
  if (start < 0) start = src.indexOf(`function ${name}(`)
  if (start < 0) return null
  const paramsClose = src.indexOf(')', start)
  if (paramsClose <= start) return null
  const braceStart = src.indexOf('{', paramsClose)
  if (braceStart <= paramsClose) return null
  let depth = 0
  let inStr = null
  let esc = false
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === inStr) inStr = null
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      i = nl >= 0 ? nl : src.length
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
  return null
}

export function makeTimeRanges(arr) {
  return {
    length: arr.length,
    start: (i) => arr[i][0],
    end: (i) => arr[i][1]
  }
}
