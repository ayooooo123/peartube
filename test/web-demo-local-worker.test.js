// Unit & integration checks for web/demo/local-worker.js:
//   - Byte-range slicing via fetch() -> Response(206/200/416) + AbortSignal
//   - Sync XMLHttpRequest + FileReaderSync reads + getResponseHeader()
//   - setLocalFile / clearLocalFile interception without leaking to player-worker.js
//   - Stale local URL 404 fencing and non-local URL passthrough
//   - Real peartube_web_lite.wasm manifest open through local-worker.js + player-worker.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import b4a from 'b4a'
import { encodeId, encodeUint, encodeVintSize } from '../src/virtual-webm.js'

const SHIM_SRC = readFileSync(new URL('../web/demo/local-worker.js', import.meta.url), 'utf8')
const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const LITE_WASM = readFileSync(new URL('../web/assets/peartube_web_lite.wasm', import.meta.url))

function makeFakeFile(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return {
    size: u8.byteLength,
    _bytes: u8,
    slice(start = 0, end = u8.byteLength) {
      const sub = u8.subarray(start, end)
      return makeFakeFile(sub)
    },
    async arrayBuffer() {
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
    }
  }
}

class MockFileReaderSync {
  readAsArrayBuffer(blob) {
    const u8 = blob._bytes
    return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
  }
}

class MockResponse {
  constructor(body, init = {}) {
    this.status = init.status ?? 200
    this.ok = this.status >= 200 && this.status < 300
    this._body = body
    const map = new Map()
    for (const [k, v] of Object.entries(init.headers || {})) {
      map.set(k.toLowerCase(), String(v))
    }
    this.headers = {
      get: (k) => map.get(String(k).toLowerCase()) ?? null
    }
  }

  async arrayBuffer() {
    if (!this._body) return new ArrayBuffer(0)
    if (this._body instanceof ArrayBuffer) return this._body
    if (typeof this._body.arrayBuffer === 'function') return this._body.arrayBuffer()
    return new ArrayBuffer(0)
  }
}

function bootShim({ innerWorker = false, nativeFetch, nativeXhr } = {}) {
  const forwarded = []
  const posted = []
  const nativeFetchCalls = []
  const nativeXhrCalls = []

  const defaultFetch =
    nativeFetch ||
    (async (url, init) => {
      nativeFetchCalls.push({ url, init })
      return new MockResponse(new ArrayBuffer(4), { status: 200 })
    })

  function DefaultXhr() {
    this.open = (method, url, asyncFlag) => {
      this._req = { method, url, asyncFlag, headers: {} }
    }
    this.setRequestHeader = (k, v) => {
      this._req.headers[k] = v
    }
    this.getResponseHeader = () => null
    this.abort = () => {}
    this.send = () => {
      nativeXhrCalls.push(this._req)
      this.status = 200
      this.readyState = 4
      this.response = new ArrayBuffer(2)
    }
  }

  const ctx = vm.createContext({
    performance: { timeOrigin: 0, now: () => performance.now() },
    postMessage: (m) => posted.push(m),
    onmessage: null,
    fetch: defaultFetch,
    XMLHttpRequest: nativeXhr || DefaultXhr,
    FileReaderSync: MockFileReaderSync,
    importScripts(scriptPath) {
      assert.equal(scriptPath, '../assets/player-worker.js')
      if (innerWorker) {
        vm.runInContext(WORKER_SRC, ctx)
      } else {
        ctx.onmessage = (ev) => forwarded.push(ev.data)
      }
    },
    Response: MockResponse,
    DOMException,
    AbortController,
    AbortSignal,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Float64Array,
    Int32Array,
    Uint32Array,
    ArrayBuffer,
    BigInt,
    Map,
    Set,
    Promise,
    Math,
    Number,
    JSON,
    Error,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    WebAssembly
  })
  ctx.self = ctx

  vm.runInContext(SHIM_SRC, ctx)
  return { selfObj: ctx, forwarded, posted, nativeFetchCalls, nativeXhrCalls }
}

test('local-worker shim intercepts setLocalFile, serves Range 206/200/416/abort, and sync XHR', async () => {
  const { selfObj, forwarded, nativeFetchCalls, nativeXhrCalls } = bootShim()
  const payload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  const url = 'https://local.peartube.demo/1/clip.mkv'

  selfObj.onmessage({ data: { cmd: 'setLocalFile', url, file: makeFakeFile(payload) } })
  selfObj.onmessage({ data: { cmd: 'open', streamUrl: url, seq: 1 } })
  assert.deepEqual(forwarded, [{ cmd: 'open', streamUrl: url, seq: 1 }])

  // Closed range
  const r1 = await selfObj.fetch(url, { headers: { Range: 'bytes=2-5' } })
  assert.equal(r1.status, 206)
  assert.equal(r1.headers.get('Content-Range'), 'bytes 2-5/10')
  assert.equal(r1.headers.get('Content-Length'), '4')
  assert.equal(r1.headers.get('Accept-Ranges'), 'bytes')
  assert.deepEqual([...new Uint8Array(await r1.arrayBuffer())], [2, 3, 4, 5])

  // Open-ended range + clamping past EOF
  const r2 = await selfObj.fetch(url, { headers: { Range: 'bytes=7-' } })
  assert.equal(r2.status, 206)
  assert.equal(r2.headers.get('Content-Range'), 'bytes 7-9/10')
  assert.deepEqual([...new Uint8Array(await r2.arrayBuffer())], [7, 8, 9])

  const rClamp = await selfObj.fetch(url, { headers: { Range: 'bytes=8-999' } })
  assert.equal(rClamp.status, 206)
  assert.equal(rClamp.headers.get('Content-Range'), 'bytes 8-9/10')
  assert.deepEqual([...new Uint8Array(await rClamp.arrayBuffer())], [8, 9])

  // Suffix range
  const rSuffix = await selfObj.fetch(url, { headers: { Range: 'bytes=-3' } })
  assert.equal(rSuffix.status, 206)
  assert.equal(rSuffix.headers.get('Content-Range'), 'bytes 7-9/10')
  assert.deepEqual([...new Uint8Array(await rSuffix.arrayBuffer())], [7, 8, 9])

  // Full 200 without Range
  const rFull = await selfObj.fetch(url)
  assert.equal(rFull.status, 200)
  assert.equal(rFull.headers.get('Content-Length'), '10')
  assert.equal((await rFull.arrayBuffer()).byteLength, 10)

  // Invalid / out-of-range -> 416
  const rBad = await selfObj.fetch(url, { headers: { Range: 'bytes=50-60' } })
  assert.equal(rBad.status, 416)
  assert.equal(rBad.headers.get('Content-Range'), 'bytes */10')

  // Aborted AbortSignal rejects with AbortError
  const ctl = new AbortController()
  ctl.abort()
  await assert.rejects(
    () => selfObj.fetch(url, { headers: { Range: 'bytes=0-3' }, signal: ctl.signal }),
    (err) => err?.name === 'AbortError'
  )

  // Synchronous XMLHttpRequest + FileReaderSync
  const xhr = new selfObj.XMLHttpRequest()
  xhr.open('GET', url, false)
  xhr.responseType = 'arraybuffer'
  xhr.setRequestHeader('Range', 'bytes=4-7')
  xhr.send()
  assert.equal(xhr.status, 206)
  assert.equal(xhr.readyState, 4)
  assert.equal(xhr.getResponseHeader('Content-Range'), 'bytes 4-7/10')
  assert.equal(xhr.getResponseHeader('Content-Length'), '4')
  assert.equal(xhr.getResponseHeader('Accept-Ranges'), 'bytes')
  assert.deepEqual([...new Uint8Array(xhr.response)], [4, 5, 6, 7])

  // Non-local URLs pass through to native fetch / XMLHttpRequest
  await selfObj.fetch('https://cdn.example.com/peartube_web_lite.wasm')
  assert.equal(nativeFetchCalls.length, 1)
  assert.equal(nativeFetchCalls[0].url, 'https://cdn.example.com/peartube_web_lite.wasm')

  const extXhr = new selfObj.XMLHttpRequest()
  extXhr.open('GET', 'https://cdn.example.com/sample.mkv', false)
  extXhr.send()
  assert.equal(nativeXhrCalls.length, 1)
  assert.equal(nativeXhrCalls[0].url, 'https://cdn.example.com/sample.mkv')

  // Hot-swap / clearLocalFile fences stale virtual URLs locally (404, zero network leakage)
  selfObj.onmessage({ data: { cmd: 'clearLocalFile' } })
  assert.equal(forwarded.length, 1)
  const rStale = await selfObj.fetch(url, { headers: { Range: 'bytes=0-1' } })
  assert.equal(rStale.status, 404)
  assert.equal(nativeFetchCalls.length, 1)
})

function tinyVp8Mkv() {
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

test('local-worker shim + real player-worker.js opens a local MKV File in peartube_web_lite.wasm', async () => {
  const mkv = tinyVp8Mkv()
  const wasmUrl = 'https://demo.local/assets/peartube_web.wasm'
  const localUrl = 'https://local.peartube.demo/1/tiny.mkv'
  const fetchedWasmUrls = []

  const { selfObj, posted } = bootShim({
    innerWorker: true,
    nativeFetch: async (url) => {
      fetchedWasmUrls.push(url)
      if (url.endsWith('/peartube_web_lite.wasm')) {
        return new MockResponse(
          LITE_WASM.buffer.slice(LITE_WASM.byteOffset, LITE_WASM.byteOffset + LITE_WASM.byteLength),
          { status: 200, headers: { 'Content-Type': 'application/wasm' } }
        )
      }
      return new MockResponse(null, { status: 404 })
    }
  })

  selfObj.onmessage({ data: { cmd: 'setLocalFile', url: localUrl, file: makeFakeFile(mkv) } })
  selfObj.onmessage({
    data: { cmd: 'open', seq: 1, streamUrl: localUrl, wasmUrl, ext: 'mkv' }
  })

  const deadline = Date.now() + 5000
  let manifestMsg = null
  while (Date.now() < deadline) {
    manifestMsg = posted.find((m) => m?.type === 'manifest' || m?.type === 'error')
    if (manifestMsg) break
    await new Promise((r) => setTimeout(r, 15))
  }

  assert.ok(manifestMsg, 'worker produced a response')
  assert.equal(manifestMsg.type, 'manifest', `unexpected error: ${manifestMsg.error || ''}`)
  assert.equal(manifestMsg.manifest.tier, 'lite')
  assert.equal(manifestMsg.manifest.container, 'matroska')
  assert.equal(manifestMsg.byteLength, mkv.byteLength)
  assert.deepEqual(fetchedWasmUrls, ['https://demo.local/assets/peartube_web_lite.wasm'])
})
