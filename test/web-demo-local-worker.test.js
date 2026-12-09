// Unit & integration checks for web/demo/local-worker.js using real Fetch primitives
// (Request, URL, Headers, Blob, ReadableStream, Response) and a strict no-network guard.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import b4a from 'b4a'
import { encodeId, encodeUint, encodeVintSize } from '../src/virtual-webm.js'

const SHIM_SRC = readFileSync(new URL('../web/demo/local-worker.js', import.meta.url), 'utf8')
const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const LITE_WASM = readFileSync(new URL('../web/assets/peartube_web_lite.wasm', import.meta.url))

function makeSlowBlob(bytes, onPull) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return {
    size: u8.byteLength,
    _bytes: u8,
    slice(start = 0, end = u8.byteLength) {
      return makeSlowBlob(u8.subarray(start, end), onPull)
    },
    stream() {
      let sent = false
      return new ReadableStream({
        async pull(controller) {
          if (sent) {
            controller.close()
            return
          }
          sent = true
          if (onPull) await onPull()
          if (u8.byteLength > 0) controller.enqueue(u8.slice())
          controller.close()
        }
      })
    },
    async arrayBuffer() {
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
    }
  }
}

class MockFileReaderSync {
  readAsArrayBuffer(blob) {
    if (blob._bytes) {
      const u8 = blob._bytes
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
    }
    throw new Error('Unexpected blob type in MockFileReaderSync')
  }
}

function bootShim({ innerWorker = false, nativeFetch, nativeXhr, resourceEntries = [] } = {}) {
  const forwarded = []
  const posted = []
  const nativeFetchCalls = []
  const nativeXhrCalls = []

  const defaultFetch =
    nativeFetch ||
    (async (...args) => {
      const first = args[0]
      const url = typeof first === 'string' ? first : first?.href || first?.url || ''
      assert.ok(
        !url.startsWith('https://local.peartube.demo/'),
        `local virtual URL escaped to native fetch: ${url}`
      )
      nativeFetchCalls.push(args)
      return new Response(new Uint8Array([9, 8, 7, 6]), { status: 200 })
    })

  function DefaultXhr() {
    this.open = (method, url, asyncFlag) => {
      const u = typeof url === 'string' ? url : url?.href || ''
      assert.ok(
        !u.startsWith('https://local.peartube.demo/'),
        `local virtual URL escaped to native XHR: ${u}`
      )
      this._req = { method, url: u, asyncFlag, headers: {} }
    }
    this.setRequestHeader = (k, v) => {
      this._req.headers[k] = v
    }
    this.getResponseHeader = () => null
    this.abort = () => {
      this._aborted = true
    }
    this.send = () => {
      nativeXhrCalls.push(this._req)
      this.status = 200
      this.readyState = 4
      this.response = new ArrayBuffer(2)
    }
  }

  const ctx = vm.createContext({
    performance: {
      timeOrigin: 0,
      now: () => performance.now(),
      getEntriesByType: (kind) => (kind === 'resource' ? resourceEntries : [])
    },
    postMessage: (m) => posted.push(m && typeof m === 'object' ? { ...m } : m),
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
    URL,
    Headers,
    Request,
    Response,
    Blob,
    ReadableStream,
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

test('local-worker handles URL/Request/Headers/Blob inputs, Range edge cases, init.headers override, and exact WASM timing', async () => {
  const { selfObj, forwarded, posted, nativeFetchCalls } = bootShim({
    resourceEntries: [
      { name: 'https://demo.test/assets/peartube_web_lite.wasm', encodedBodySize: 908829 },
      { name: 'https://unrelated.example/cache/peartube_web_lite.wasm', encodedBodySize: 12345 },
      { name: 'https://unrelated.example/cache/peartube_web.wasm', encodedBodySize: 54321 }
    ]
  })
  const payload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  const url = 'https://local.peartube.demo/1/clip.mkv'
  const blob = makeSlowBlob(payload)

  selfObj.onmessage({
    data: { cmd: 'warmup', wasmUrl: 'https://demo.test/assets/peartube_web.wasm' }
  })
  selfObj.onmessage({ data: { cmd: 'setLocalFile', url, file: blob } })
  selfObj.onmessage({ data: { cmd: 'wasmTiming' } })
  selfObj.onmessage({ data: { cmd: 'open', streamUrl: url, seq: 1 } })
  assert.deepEqual(forwarded, [
    { cmd: 'warmup', wasmUrl: 'https://demo.test/assets/peartube_web.wasm' },
    { cmd: 'open', streamUrl: url, seq: 1 }
  ])
  assert.deepEqual(posted, [{ type: 'wasmTiming', liteEncodedBytes: 908829, fullEncodedBytes: 0 }])

  // URL object input matches active local virtual URL (never escapes to native fetch)
  const rUrl = await selfObj.fetch(new URL(url), { headers: new Headers({ Range: 'bytes=0-0' }) })
  assert.equal(rUrl.status, 206)
  assert.equal(rUrl.headers.get('Content-Range'), 'bytes 0-0/10')
  assert.deepEqual([...new Uint8Array(await rUrl.arrayBuffer())], [0])

  // Request object with Range header + explicit init.headers={} must NOT inherit Request's Range
  const reqWithRange = new Request(url, { headers: { Range: 'bytes=2-3' } })
  const rOverride = await selfObj.fetch(reqWithRange, { headers: {} })
  assert.equal(rOverride.status, 200)
  assert.equal(rOverride.headers.get('Content-Length'), '10')
  assert.equal((await rOverride.arrayBuffer()).byteLength, 10)

  // Request.signal is honored when init.signal is omitted OR explicitly undefined
  const reqAbort = new AbortController()
  reqAbort.abort()
  const abortedReq = new Request(url, { signal: reqAbort.signal })
  await assert.rejects(
    () => selfObj.fetch(abortedReq),
    (err) => err?.name === 'AbortError'
  )
  await assert.rejects(
    () => selfObj.fetch(abortedReq, { signal: undefined }),
    (err) => err?.name === 'AbortError'
  )

  // Range edge cases: 0-, clamped, suffix, reversed, -0, multi-range
  const rOpen = await selfObj.fetch(url, { headers: { Range: 'bytes=0-' } })
  assert.equal(rOpen.status, 206)
  assert.equal(rOpen.headers.get('Content-Range'), 'bytes 0-9/10')
  assert.equal((await rOpen.arrayBuffer()).byteLength, 10)

  const rSuffix = await selfObj.fetch(url, { headers: { Range: 'bytes=-3' } })
  assert.equal(rSuffix.status, 206)
  assert.deepEqual([...new Uint8Array(await rSuffix.arrayBuffer())], [7, 8, 9])

  for (const bad of ['bytes=5-2', 'bytes=-0', 'bytes=0-1, 2-3', 'bytes=10-12', 'items=0-1']) {
    const rBad = await selfObj.fetch(url, { headers: { Range: bad } })
    assert.equal(rBad.status, 416, `expected 416 for Range: ${bad}`)
    assert.equal(rBad.headers.get('Content-Range'), 'bytes */10')
  }

  // Empty file handling (200 without Range, 416 with Range)
  const emptyUrl = 'https://local.peartube.demo/2/empty.mkv'
  selfObj.onmessage({ data: { cmd: 'setLocalFile', url: emptyUrl, file: makeSlowBlob([]) } })
  const rEmpty200 = await selfObj.fetch(emptyUrl)
  assert.equal(rEmpty200.status, 200)
  assert.equal(rEmpty200.headers.get('Content-Length'), '0')
  assert.equal((await rEmpty200.arrayBuffer()).byteLength, 0)
  const rEmpty416 = await selfObj.fetch(emptyUrl, { headers: { Range: 'bytes=0-0' } })
  assert.equal(rEmpty416.status, 416)

  // Stale URL object does NOT escape to native fetch
  const rStale = await selfObj.fetch(new URL(url))
  assert.equal(rStale.status, 404)
  assert.equal(nativeFetchCalls.length, 0)

  // External HTTP Range URL delegates untouched arguments
  const extInit = { headers: { Range: 'bytes=0-1023' } }
  await selfObj.fetch('https://cdn.example.com/sample.mkv', extInit)
  assert.equal(nativeFetchCalls.length, 1)
  assert.equal(nativeFetchCalls[0][0], 'https://cdn.example.com/sample.mkv')
  assert.strictEqual(nativeFetchCalls[0][1], extInit)
})

test('local-worker aborts in-flight streams on AbortSignal, File A->B swap, and File->HTTP clear', async () => {
  const { selfObj } = bootShim()
  let releasePull = null
  const slowBlob = makeSlowBlob(new Uint8Array([1, 2, 3, 4]), () => {
    return new Promise((resolve) => {
      releasePull = resolve
    })
  })
  const urlA = 'https://local.peartube.demo/10/a.mkv'
  selfObj.onmessage({ data: { cmd: 'setLocalFile', url: urlA, file: slowBlob } })

  // 1) Mid-body AbortSignal cancels active reader cleanly
  const ctl = new AbortController()
  const resp1 = await selfObj.fetch(urlA, {
    headers: { Range: 'bytes=0-3' },
    signal: ctl.signal
  })
  const reader1 = resp1.body.getReader()
  const readPromise1 = reader1.read()
  ctl.abort()
  releasePull?.()
  await assert.rejects(
    () => readPromise1,
    (err) => err?.name === 'AbortError'
  )

  // 2) File A -> File B hot-swap aborts in-flight read from File A
  let releasePull2 = null
  const slowBlob2 = makeSlowBlob(new Uint8Array([5, 6, 7, 8]), () => {
    return new Promise((resolve) => {
      releasePull2 = resolve
    })
  })
  selfObj.onmessage({ data: { cmd: 'setLocalFile', url: urlA, file: slowBlob2 } })
  const resp2 = await selfObj.fetch(urlA, { headers: { Range: 'bytes=0-3' } })
  const reader2 = resp2.body.getReader()
  const readPromise2 = reader2.read()
  const urlB = 'https://local.peartube.demo/11/b.mkv'
  selfObj.onmessage({ data: { cmd: 'setLocalFile', url: urlB, file: makeSlowBlob([9, 9]) } })
  releasePull2?.()
  await assert.rejects(
    () => readPromise2,
    (err) => err?.name === 'AbortError'
  )

  // 3) File -> HTTP (clearLocalFile) aborts in-flight read cleanly
  let releasePull3 = null
  const slowBlob3 = makeSlowBlob(new Uint8Array([4, 4, 4]), () => {
    return new Promise((resolve) => {
      releasePull3 = resolve
    })
  })
  selfObj.onmessage({ data: { cmd: 'setLocalFile', url: urlB, file: slowBlob3 } })
  const resp3 = await selfObj.fetch(urlB, { headers: { Range: 'bytes=0-2' } })
  const reader3 = resp3.body.getReader()
  const readPromise3 = reader3.read()
  selfObj.onmessage({ data: { cmd: 'clearLocalFile' } })
  releasePull3?.()
  await assert.rejects(
    () => readPromise3,
    (err) => err?.name === 'AbortError'
  )
})

test('local-worker sync XHR fences fileGen between open() and send(), handles 200/416, and resets on abort()', () => {
  const { selfObj, nativeXhrCalls } = bootShim()
  const urlA = 'https://local.peartube.demo/20/a.mkv'
  const urlB = 'https://local.peartube.demo/21/b.mkv'
  selfObj.onmessage({
    data: { cmd: 'setLocalFile', url: urlA, file: makeSlowBlob([10, 20, 30, 40, 50]) }
  })

  // Normal 206 read
  const xhr206 = new selfObj.XMLHttpRequest()
  xhr206.open('GET', urlA, false)
  xhr206.responseType = 'arraybuffer'
  xhr206.setRequestHeader('Range', 'bytes=1-3')
  xhr206.send()
  assert.equal(xhr206.status, 206)
  assert.equal(xhr206.readyState, 4)
  assert.equal(xhr206.getResponseHeader('Content-Range'), 'bytes 1-3/5')
  assert.equal(xhr206.getResponseHeader('Content-Length'), '3')
  assert.equal(xhr206.getResponseHeader('Accept-Ranges'), 'bytes')
  assert.deepEqual([...new Uint8Array(xhr206.response)], [20, 30, 40])

  // abort() resets state to native XHR semantics
  xhr206.abort()
  assert.equal(xhr206.readyState, 0)
  assert.equal(xhr206.status, 0)
  assert.equal(xhr206.response, null)
  assert.equal(xhr206.getResponseHeader('Content-Range'), null)

  // Full 200 and 416
  const xhr200 = new selfObj.XMLHttpRequest()
  xhr200.open('GET', urlA, false)
  xhr200.send()
  assert.equal(xhr200.status, 200)
  assert.equal(xhr200.response.byteLength, 5)

  const xhr416 = new selfObj.XMLHttpRequest()
  xhr416.open('GET', urlA, false)
  xhr416.setRequestHeader('Range', 'bytes=99-100')
  xhr416.send()
  assert.equal(xhr416.status, 416)
  assert.equal(xhr416.getResponseHeader('Content-Range'), 'bytes */5')

  // Open on File A, then hot-swap to File B BEFORE send() -> must return 404 (fenced by fileGen!)
  const xhrStale = new selfObj.XMLHttpRequest()
  xhrStale.open('GET', urlA, false)
  xhrStale.setRequestHeader('Range', 'bytes=0-2')
  selfObj.onmessage({
    data: { cmd: 'setLocalFile', url: urlB, file: makeSlowBlob([99, 98, 97]) }
  })
  xhrStale.send()
  assert.equal(xhrStale.status, 404)
  assert.equal(xhrStale.readyState, 4)
  assert.equal(xhrStale.response.byteLength, 0)

  // External HTTP XHR passes through cleanly
  const ext = new selfObj.XMLHttpRequest()
  ext.open('GET', 'https://cdn.example.com/clip.mkv', false)
  ext.setRequestHeader('Range', 'bytes=0-100')
  ext.send()
  assert.equal(nativeXhrCalls.length, 1)
  assert.equal(nativeXhrCalls[0].headers.Range, 'bytes=0-100')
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
        return new Response(
          LITE_WASM.buffer.slice(LITE_WASM.byteOffset, LITE_WASM.byteOffset + LITE_WASM.byteLength),
          { status: 200, headers: { 'Content-Type': 'application/wasm' } }
        )
      }
      return new Response(null, { status: 404 })
    }
  })

  selfObj.onmessage({ data: { cmd: 'setLocalFile', url: localUrl, file: makeSlowBlob(mkv) } })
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
