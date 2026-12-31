// Regression tests for the two-tier WASM media engine, zero-copy cache & fused step ABI,
// Worker trap recovery / non-sticky load retry, and HTTP Brotli + immutable WASM delivery.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { performance } from 'node:perf_hooks'
import vm from 'node:vm'
import zlib from 'node:zlib'
import b4a from 'b4a'
import { createApi } from '../src/http.js'
import { page } from '../src/ui.js'
import { encodeId, encodeUint, encodeVintSize } from '../src/virtual-webm.js'

const el = (id, payload) => b4a.concat([encodeId(id), encodeVintSize(payload.byteLength), payload])
const str = (s) => b4a.from(s, 'utf8')
function f64(v) {
  const b = b4a.alloc(8)
  new DataView(b.buffer, b.byteOffset, 8).setFloat64(0, v)
  return b
}

function tinyVp8Mkv() {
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
  // Minimal VP8 keyframe header (16x16)
  const frame = b4a.from([0x9d, 0x01, 0x2a, 0x10, 0x00, 0x10, 0x00])
  const block = el(
    0xa3,
    b4a.concat([b4a.from([0x81, 0x00, 0x00, 0x80]), b4a.from([0x10, 0x02, 0x00]), frame])
  )
  const cluster = el(0x1f43b675, b4a.concat([el(0xe7, encodeUint(0)), block]))
  const segment = el(0x18538067, b4a.concat([info, el(0x1654ae6b, track), cluster]))
  return b4a.concat([ebml, segment])
}

async function instantiateEngine(fileName, streamBytes = new Uint8Array(0)) {
  const assetUrl = new URL('../web/assets/' + fileName, import.meta.url)
  assert.ok(existsSync(assetUrl), `missing WASM asset: ${fileName}`)
  let wasm = null
  const env = {
    host_stream_len: () => BigInt(streamBytes.byteLength),
    host_read_at: (offBig, dst, len) => {
      const off = Number(offBig)
      if (off >= streamBytes.byteLength) return 0
      const n = Math.min(len, streamBytes.byteLength - off)
      new Uint8Array(wasm.memory.buffer, dst, n).set(streamBytes.subarray(off, off + n))
      return n
    }
  }
  const bin = readFileSync(assetUrl)
  wasm = (await WebAssembly.instantiate(bin, { env })).instance.exports
  const dec = new TextDecoder()
  const readJson = () =>
    JSON.parse(
      dec.decode(
        new Uint8Array(wasm.memory.buffer, wasm.pt_json_ptr() >>> 0, wasm.pt_json_len() >>> 0)
      )
    )
  wasm.pt_abi_json()
  const abi = readJson()
  return { wasm, abi, readJson, bin }
}

function openWithExt(wasm, ext) {
  if (!ext) return wasm.pt_open(0, 0)
  const extBytes = new TextEncoder().encode(ext)
  const ptr = wasm.pt_alloc(extBytes.byteLength) >>> 0
  new Uint8Array(wasm.memory.buffer, ptr, extBytes.byteLength).set(extBytes)
  const rc = wasm.pt_open(ptr, extBytes.byteLength)
  wasm.pt_free(ptr, extBytes.byteLength)
  return rc
}

test('two-tier WASM engine: raw size budget, fast warm open, needsFull handoff, and pt_step_fast parity', async () => {
  const mkv = tinyVp8Mkv()
  const liteUrl = new URL('../web/assets/peartube_web_lite.wasm', import.meta.url)
  const fullUrl = new URL('../web/assets/peartube_web.wasm', import.meta.url)
  assert.ok(existsSync(liteUrl), 'peartube_web_lite.wasm must exist')
  assert.ok(existsSync(fullUrl), 'peartube_web.wasm must exist')
  for (const pack of ['h264', 'h265', 'vp9', 'av1']) {
    const packUrl = new URL(`../web/assets/peartube_web_${pack}.wasm`, import.meta.url)
    assert.ok(existsSync(packUrl), `peartube_web_${pack}.wasm must exist`)
    assert.ok(
      readFileSync(packUrl).byteLength < 4_500_000,
      `peartube_web_${pack}.wasm exceeds 4.5 MB budget`
    )
  }
  const liteRaw = readFileSync(liteUrl)
  const fullRaw = readFileSync(fullUrl)
  assert.ok(
    liteRaw.byteLength < 2_600_000,
    `lite raw WASM exceeds 2.6 MB budget: ${liteRaw.byteLength}`
  )
  assert.ok(
    fullRaw.byteLength < 11_000_000,
    `full raw WASM exceeds 11.0 MB budget: ${fullRaw.byteLength}`
  )

  const lite = await instantiateEngine('peartube_web_lite.wasm', mkv)
  assert.equal(lite.abi.tier, 'lite')
  assert.equal(lite.abi.step.needsFull, -2)
  assert.ok(lite.wasm.pt_step_slot_ptr() >>> 0 > 0, 'lite exports StepSlot pointer')

  // Stage head bytes via zero-copy block 0 slot
  const b0Ptr = lite.wasm.pt_cache_alloc_block(0, mkv.byteLength) >>> 0
  assert.ok(b0Ptr > 0)
  new Uint8Array(lite.wasm.memory.buffer, b0Ptr, mkv.byteLength).set(mkv)
  lite.wasm.pt_cache_commit_block(0, mkv.byteLength)
  assert.equal(lite.wasm.pt_cache_block_count(), 1)

  // Open primary MKV in lite tier
  assert.equal(openWithExt(lite.wasm, 'mkv'), 0)
  const manifest = lite.readJson()
  assert.equal(manifest.tier, 'lite')
  assert.equal(manifest.container, 'matroska')
  assert.equal(manifest.needsFull, false)

  // Software video decode in lite must explicitly signal STEP_NEEDS_FULL (-2)
  const swRc = lite.wasm.pt_configure(manifest.defaultVideo, -1, -1, lite.abi.mode.software)
  assert.equal(swRc, -2, 'lite must return -2 when software video decode is requested')
  assert.equal(lite.readJson().needsFull, true)

  // WebCodecs mode works natively in lite and emits identical output via pt_step_fast and pt_step
  assert.equal(lite.wasm.pt_configure(manifest.defaultVideo, -1, -1, lite.abi.mode.webcodecs), 0)
  const slotPtr = lite.wasm.pt_step_slot_ptr() >>> 0
  const fastCode = lite.wasm.pt_step_fast(0, 0, 0, 0, BigInt(mkv.byteLength), 0, 0, 0)
  assert.equal(fastCode, lite.abi.step.videoPacket)
  const slotU32 = new Uint32Array(lite.wasm.memory.buffer, slotPtr + 32, 14)
  const slotF64 = new Float64Array(lite.wasm.memory.buffer, slotPtr, 4)
  assert.equal(slotU32[0], lite.wasm.pt_out_ptr() >>> 0)
  assert.equal(slotU32[1], lite.wasm.pt_out_len() >>> 0)
  assert.equal(slotF64[0], lite.wasm.pt_out_pts())
  assert.ok(slotU32[1] > 0, 'WebCodecs packet payload is non-empty')
  lite.wasm.pt_close()

  // Warm open stays sub-5ms (typically <0.5ms)
  const t0 = performance.now()
  assert.equal(openWithExt(lite.wasm, 'mkv'), 0)
  const warmMs = performance.now() - t0
  assert.ok(warmMs < 5, `warm open regressed: ${warmMs.toFixed(2)} ms`)
  lite.wasm.pt_close()

  // Full-only RIFF AVI header triggers immediate STEP_NEEDS_FULL (-2) in lite
  const fakeAvi = b4a.from(
    'RIFF\x24\x00\x00\x00AVI LIST\x10\x00\x00\x00hdrlavih\x00\x00\x00\x00',
    'binary'
  )
  const liteAvi = await instantiateEngine('peartube_web_lite.wasm', fakeAvi)
  const aviRc = openWithExt(liteAvi.wasm, 'avi')
  assert.equal(aviRc, -2, 'lite must signal needsFull for AVI container')
  assert.equal(liteAvi.readJson().needsFull, true)

  // Full engine exports tier=full and opens the same MKV cleanly
  const full = await instantiateEngine('peartube_web.wasm', mkv)
  assert.equal(full.abi.tier, 'full')
  assert.equal(openWithExt(full.wasm, 'mkv'), 0)
  assert.equal(full.readJson().tier, 'full')
  full.wasm.pt_close()
})

test('software H.264 decode runs in the h264 codec pack, not the full engine', async () => {
  const mp4 = readFileSync(new URL('../bench/fixtures/synthetic_av.mp4', import.meta.url))
  const stage = (engine) => {
    const ptr = engine.wasm.pt_cache_alloc_block(0, mp4.byteLength) >>> 0
    assert.ok(ptr > 0)
    new Uint8Array(engine.wasm.memory.buffer, ptr, mp4.byteLength).set(mp4)
    engine.wasm.pt_cache_commit_block(0, mp4.byteLength)
  }

  const lite = await instantiateEngine('peartube_web_lite.wasm', mp4)
  stage(lite)
  assert.equal(openWithExt(lite.wasm, 'mp4'), 0)
  const liteManifest = lite.readJson()
  assert.equal(liteManifest.needsFull, false)
  assert.equal(
    lite.wasm.pt_configure(
      liteManifest.defaultVideo,
      liteManifest.defaultAudio,
      -1,
      lite.abi.mode.software
    ),
    -2,
    'lite must hand software H.264 decode to the h264 pack'
  )
  assert.equal(lite.readJson().needsFull, true)
  lite.wasm.pt_close()

  const pack = await instantiateEngine('peartube_web_h264.wasm', mp4)
  assert.equal(pack.abi.tier, 'full')
  stage(pack)
  assert.equal(openWithExt(pack.wasm, 'mp4'), 0)
  const manifest = pack.readJson()
  assert.equal(manifest.tier, 'full')
  assert.equal(manifest.needsFull, false)
  assert.equal(manifest.tracks.find((t) => t.kind === 'video')?.codec, 'h264')
  assert.equal(
    pack.wasm.pt_configure(
      manifest.defaultVideo,
      manifest.defaultAudio,
      -1,
      pack.abi.mode.software
    ),
    0
  )
  let decoded = false
  for (let i = 0; i < 240; i++) {
    const code = pack.wasm.pt_step()
    if (code === pack.abi.step.videoYuv420 || code === pack.abi.step.videoRgba) {
      decoded = true
      assert.ok(pack.wasm.pt_out_len() >>> 0 > 0, 'decoded frame must have output bytes')
      assert.ok(pack.wasm.pt_out_pts() >= 0, 'decoded frame must have a non-negative PTS')
      break
    }
    if (code === pack.abi.step.eof) break
  }
  assert.ok(decoded, 'h264 pack must emit a decoded software video frame')
  pack.wasm.pt_close()
})

// Cold codecs leave the instant-start lite engine: the worker loads their pack on demand. Each pack
// must decode every frame of a real stream to the same pixels as the full engine it replaces.
test('cold codec packs load on demand and decode the same frames as the full engine', async () => {
  const decodeAll = async (fileName, bytes, ext) => {
    const engine = await instantiateEngine(fileName, bytes)
    const ptr = engine.wasm.pt_cache_alloc_block(0, bytes.byteLength) >>> 0
    assert.ok(ptr > 0)
    new Uint8Array(engine.wasm.memory.buffer, ptr, bytes.byteLength).set(bytes)
    engine.wasm.pt_cache_commit_block(0, bytes.byteLength)
    assert.equal(openWithExt(engine.wasm, ext), 0, `${fileName} opens the ${ext} stream`)
    const manifest = engine.readJson()
    const rc = engine.wasm.pt_configure(manifest.defaultVideo, -1, -1, engine.abi.mode.software)
    const frames = []
    if (rc === 0) {
      for (let i = 0; i < 1000; i++) {
        const code = engine.wasm.pt_step()
        if (code === engine.abi.step.videoYuv420 || code === engine.abi.step.videoRgba) {
          const out = new Uint8Array(
            engine.wasm.memory.buffer,
            engine.wasm.pt_out_ptr() >>> 0,
            engine.wasm.pt_out_len() >>> 0
          )
          frames.push(createHash('sha256').update(out).digest('hex'))
        }
        if (code === engine.abi.step.eof || code < 0) break
      }
    }
    const codec = manifest.tracks.find((t) => t.kind === 'video')?.codec
    engine.wasm.pt_close()
    return { rc, codec, frames }
  }

  // SHA-256 over the hex SHA-256 of each I420 picture that FFmpeg's libdav1d decodes from tiny_av1.webm.
  const dav1dPictures = '07edd8b2088e7c3302633cf61282ac2d93f107f11cfee99bab4e577456fa48a5'

  for (const [fixture, ext, codec, pack] of [
    ['tiny_vp9.webm', 'webm', 'vp9', 'vp9'],
    ['tiny_av1.webm', 'webm', 'av1', 'av1'],
    ['tiny_h265.mp4', 'mp4', 'h265', 'h265']
  ]) {
    const packUrl = new URL(`../web/assets/peartube_web_${pack}.wasm`, import.meta.url)
    assert.ok(existsSync(packUrl), `peartube_web_${pack}.wasm must exist`)
    const bytes = readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url))
    const lite = await decodeAll('peartube_web_lite.wasm', bytes, ext)
    assert.equal(lite.codec, codec)
    assert.equal(lite.rc, -2, `lite must hand software ${codec} decode to a codec pack`)
    const fromPack = await decodeAll(`peartube_web_${pack}.wasm`, bytes, ext)
    assert.equal(fromPack.rc, 0, `${pack} pack must configure software ${codec} decode`)
    assert.equal(fromPack.frames.length, 6, `${pack} pack must decode all 6 ${codec} frames`)
    const fromFull = await decodeAll('peartube_web.wasm', bytes, ext)
    assert.deepEqual(
      fromPack.frames,
      fromFull.frames,
      `${pack} pack frames must match the full engine`
    )
    if (codec === 'av1') {
      const pictures = createHash('sha256').update(fromPack.frames.join('')).digest('hex')
      assert.equal(pictures, dav1dPictures, 'av1 pictures must be the ones that dav1d decodes')
    }
  }
})

test('fallible pt_alloc returns 0 on OOM without trapping and StreamCache partial reads return available bytes', async () => {
  for (const binName of ['peartube_web_lite.wasm', 'peartube_web.wasm']) {
    const { wasm } = await instantiateEngine(binName)
    // Exceeds wasm32 isize::MAX (2 GiB): Vec::try_reserve_exact must return 0 cleanly instead of trapping.
    let oomPtr = -1
    assert.doesNotThrow(() => {
      oomPtr = wasm.pt_alloc(0x8000_0000) >>> 0
    }, `${binName}: oversized allocation must not trap`)
    assert.equal(oomPtr, 0, `${binName}: oversized allocation must return null, not trap`)

    // Engine remains healthy after failed allocation
    const okPtr = wasm.pt_alloc(4096) >>> 0
    assert.ok(okPtr > 0, `${binName}: normal allocation succeeds after OOM`)
    wasm.pt_free(okPtr, 4096)

    // Partial-window read returns available trailing bytes even when caller asks for more
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
    const srcPtr = wasm.pt_alloc(payload.byteLength) >>> 0
    new Uint8Array(wasm.memory.buffer, srcPtr, payload.byteLength).set(payload)
    wasm.pt_cache_set_partial(4096n, srcPtr, payload.byteLength)
    wasm.pt_free(srcPtr, payload.byteLength)

    const dstPtr = wasm.pt_alloc(64) >>> 0
    const got = wasm.pt_cache_read_cached(4096n, dstPtr, 64, 0) >>> 0
    assert.equal(
      got,
      16,
      `${binName}: partial read must return all 16 available bytes when 64 requested`
    )
    const out = new Uint8Array(wasm.memory.buffer, dstPtr, 16)
    assert.deepEqual([...out], [...payload])
    wasm.pt_free(dstPtr, 64)
  }
})

function makeMockEngine({ tier, onOpen, onConfigure, onStepFast } = {}) {
  const mem = new WebAssembly.Memory({ initial: 4 })
  const abiJson = JSON.stringify({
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
  })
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
    pt_close: () => {}
  }
  return exports
}

function createWorkerHarness({ fetchImpl, instantiateImpl }) {
  const workerSrc = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
  const posted = []
  const selfObj = {
    performance: { timeOrigin: 0, now: () => performance.now() },
    postMessage: (msg) => posted.push(msg && typeof msg === 'object' ? { ...msg } : msg),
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
    Float64Array,
    Int32Array,
    Uint32Array,
    ArrayBuffer,
    BigInt,
    Map,
    Promise,
    Math,
    Number,
    JSON,
    Error,
    fetch: fetchImpl,
    WebAssembly: {
      RuntimeError: WebAssembly.RuntimeError,
      instantiateStreaming: null,
      instantiate: instantiateImpl
    },
    XMLHttpRequest: function MockXhr() {
      this.open = () => {}
      this.setRequestHeader = () => {}
      this.send = () => {
        this.status = 404
        this.response = new ArrayBuffer(0)
      }
    }
  })
  vm.runInContext(workerSrc, ctx)
  return { selfObj, posted }
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))

test('player-worker: automatic lite->full upgrade without re-fetching stream head, retry after HTTP 503, and trap self-healing', async () => {
  // 1) Lite returns needsFull on open -> upgrades to full without fetching stream URL a second time
  let streamFetches = 0
  const fetchedUrls = []
  const liteNeedsFull = makeMockEngine({
    tier: 'lite',
    onOpen: (writeJson) => {
      writeJson({ error: 'Container requires full codec engine', needsFull: true })
      return -2
    }
  })
  let fullTrappedOnce = false
  let fullInstantiations = 0
  const makeFullEngine = () => {
    fullInstantiations++
    return makeMockEngine({
      tier: 'full',
      onOpen: (writeJson) => {
        writeJson({
          tier: 'full',
          needsFull: false,
          container: 'avi',
          duration: 10,
          tracks: [],
          defaultVideo: 0,
          defaultAudio: -1
        })
        return 0
      },
      onStepFast: () => {
        if (!fullTrappedOnce) {
          fullTrappedOnce = true
          throw new WebAssembly.RuntimeError('unreachable')
        }
        return 0
      }
    })
  }

  let failWasmFetchesRemaining = 2
  const { selfObj, posted } = createWorkerHarness({
    fetchImpl: async (url) => {
      fetchedUrls.push(url)
      if (url.startsWith('/stream/')) {
        streamFetches++
        return {
          ok: true,
          status: 206,
          headers: { get: (n) => (n === 'Content-Range' ? 'bytes 0-15/1024' : null) },
          arrayBuffer: async () => new Uint8Array(16).buffer
        }
      }
      if (failWasmFetchesRemaining > 0) {
        failWasmFetchesRemaining--
        return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) }
      }
      const tag = url.includes('peartube_web_lite.wasm') ? 1 : 2
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([tag]).buffer }
    },
    instantiateImpl: async (bytes) => {
      const tag = new Uint8Array(bytes)[0]
      return { instance: { exports: tag === 1 ? liteNeedsFull : makeFullEngine() } }
    }
  })

  // Open #1 hits HTTP 503 on both lite and full -> fails cleanly without caching rejected promises
  selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 1,
      streamUrl: '/stream/video.avi',
      ext: 'avi',
      wasmUrl: '/web/peartube_web.wasm?v=test'
    }
  })
  await tick(40)
  const err1 = posted.find((m) => m.type === 'error' && m.seq === 1)
  assert.ok(err1, 'open #1 reports HTTP 503 error cleanly')
  assert.equal(streamFetches, 1, 'open #1 started parallel stream probe while WASM loaded')

  // Open #2 retries fresh (non-sticky failure!), loads lite -> gets needsFull (-2) -> auto-upgrades to full without re-fetching stream head
  selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 2,
      streamUrl: '/stream/video.avi',
      ext: 'avi',
      wasmUrl: '/web/peartube_web.wasm?v=test'
    }
  })
  await tick(40)
  const opened2 = posted.find((m) => m.type === 'manifest' && m.seq === 2)
  assert.ok(opened2, 'open #2 recovered after 503 and auto-upgraded lite->full')
  assert.equal(opened2.manifest.tier, 'full')
  assert.equal(
    streamFetches,
    2,
    'lite->full upgrade reused cached head bytes without extra stream fetch'
  )

  // Trigger a WASM trap during start/pump -> worker reports error and resets poisoned WASM instance
  selfObj.onmessage({
    data: {
      cmd: 'start',
      seq: 2,
      videoStream: 0,
      audioStream: -1,
      subStream: -1,
      useMse: false,
      allowWebCodecs: false
    }
  })
  await tick(40)
  const trapErr = posted.find((m) => m.type === 'error' && m.seq === 2)
  assert.ok(trapErr, 'WASM RuntimeError trap surfaced cleanly as worker error')

  // Open #3 re-instantiates fresh WASM (self-heals after trap!) and upgrades lite->full cleanly
  selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 3,
      streamUrl: '/stream/video2.avi',
      ext: 'avi',
      wasmUrl: '/web/peartube_web.wasm?v=test'
    }
  })
  await tick(40)
  const opened3 = posted.find((m) => m.type === 'manifest' && m.seq === 3)
  assert.ok(opened3, 'worker self-healed after WASM trap and opened next stream')
  assert.equal(opened3.manifest.tier, 'full')
  assert.equal(streamFetches, 3, 'second lite->full upgrade also reused cached head bytes')
  assert.equal(
    fullInstantiations,
    2,
    'trapped full WASM instance was discarded and freshly instantiated'
  )
})

test('player-worker: software video select upgrades to the matching codec pack, not the full engine', async () => {
  let streamFetches = 0
  const fetchedWasm = []
  const tracks = [{ stream: 0, kind: 'video', codec: 'h264', language: null }]
  const liteEngine = makeMockEngine({
    tier: 'lite',
    onOpen: (writeJson) => {
      writeJson({
        tier: 'lite',
        needsFull: false,
        container: 'mp4',
        duration: 10,
        tracks,
        defaultVideo: 0,
        defaultAudio: -1
      })
      return 0
    },
    onConfigure: (writeJson) => {
      writeJson({ error: 'Selected tracks require full codec engine', needsFull: true })
      return -2
    }
  })
  const h264Engine = makeMockEngine({
    tier: 'full',
    onOpen: (writeJson) => {
      writeJson({
        tier: 'full',
        needsFull: false,
        container: 'mp4',
        duration: 10,
        tracks,
        defaultVideo: 0,
        defaultAudio: -1
      })
      return 0
    }
  })
  const fullEngine = makeMockEngine({
    tier: 'full',
    onOpen: (writeJson) => {
      writeJson({
        tier: 'full',
        needsFull: false,
        container: 'mp4',
        duration: 10,
        tracks,
        defaultVideo: 0,
        defaultAudio: -1
      })
      return 0
    }
  })
  const { selfObj, posted } = createWorkerHarness({
    fetchImpl: async (url) => {
      if (url.startsWith('/stream/')) {
        streamFetches++
        return {
          ok: true,
          status: 206,
          headers: { get: (n) => (n === 'Content-Range' ? 'bytes 0-15/1024' : null) },
          arrayBuffer: async () => new Uint8Array(16).buffer
        }
      }
      fetchedWasm.push(url)
      const tag = url.includes('peartube_web_lite.wasm')
        ? 1
        : url.includes('peartube_web_h264.wasm')
          ? 2
          : 3
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([tag]).buffer }
    },
    instantiateImpl: async (bytes) => {
      const tag = new Uint8Array(bytes)[0]
      return { instance: { exports: tag === 1 ? liteEngine : tag === 2 ? h264Engine : fullEngine } }
    }
  })

  selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 1,
      streamUrl: '/stream/video.mp4',
      ext: 'mp4',
      wasmUrl: '/web/peartube_web.wasm?v=test'
    }
  })
  await tick(40)
  assert.ok(
    posted.find((m) => m.type === 'manifest' && m.seq === 1),
    'lite opened the MP4'
  )
  selfObj.onmessage({
    data: {
      cmd: 'start',
      seq: 1,
      videoStream: 0,
      audioStream: -1,
      subStream: -1,
      useMse: false,
      allowWebCodecs: false,
      time: 0
    }
  })
  await tick(60)
  assert.ok(
    fetchedWasm.includes('/web/peartube_web_h264.wasm?v=test'),
    'software H.264 upgrade must load the h264 codec pack'
  )
  assert.ok(
    !fetchedWasm.includes('/web/peartube_web.wasm?v=test'),
    'software H.264 upgrade must not load the full engine'
  )
  assert.equal(
    posted.find((m) => m.type === 'error' && m.seq === 1),
    undefined
  )
  assert.equal(streamFetches, 1, 'codec pack upgrade must reuse the cached stream head')
})

test('player-worker: codec pack falls back to full when it cannot handle the stream', async () => {
  const fetchedWasm = []
  const tracks = [{ stream: 0, kind: 'video', codec: 'h264', language: null }]
  const liteEngine = makeMockEngine({
    tier: 'lite',
    onOpen: (writeJson) => {
      writeJson({
        tier: 'lite',
        needsFull: true,
        upgrade: 'h264',
        container: 'mp4',
        duration: 10,
        tracks,
        defaultVideo: 0,
        defaultAudio: -1
      })
      return 0
    }
  })
  const h264Engine = makeMockEngine({
    tier: 'full',
    onOpen: (writeJson) => {
      writeJson({
        tier: 'full',
        needsFull: true,
        upgrade: 'full',
        container: 'mp4',
        duration: 10,
        tracks,
        defaultVideo: 0,
        defaultAudio: -1
      })
      return 0
    }
  })
  const fullEngine = makeMockEngine({
    tier: 'full',
    onOpen: (writeJson) => {
      writeJson({
        tier: 'full',
        needsFull: false,
        container: 'mp4',
        duration: 10,
        tracks,
        defaultVideo: 0,
        defaultAudio: -1
      })
      return 0
    }
  })
  const { selfObj, posted } = createWorkerHarness({
    fetchImpl: async (url) => {
      if (url.startsWith('/stream/')) {
        return {
          ok: true,
          status: 206,
          headers: { get: (n) => (n === 'Content-Range' ? 'bytes 0-15/1024' : null) },
          arrayBuffer: async () => new Uint8Array(16).buffer
        }
      }
      const tag = url.includes('peartube_web_lite.wasm')
        ? 1
        : url.includes('peartube_web_h264.wasm')
          ? 2
          : 3
      if (tag > 1) fetchedWasm.push(url)
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([tag]).buffer }
    },
    instantiateImpl: async (bytes) => {
      const tag = new Uint8Array(bytes)[0]
      return { instance: { exports: tag === 1 ? liteEngine : tag === 2 ? h264Engine : fullEngine } }
    }
  })

  selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 1,
      streamUrl: '/stream/video.mp4',
      ext: 'mp4',
      wasmUrl: '/web/peartube_web.wasm?v=test'
    }
  })
  await tick(80)
  const manifest = posted.find((m) => m.type === 'manifest' && m.seq === 1)
  assert.ok(manifest, 'open succeeded after falling back to full')
  assert.equal(manifest.manifest.tier, 'full')
  assert.deepEqual(fetchedWasm, [
    '/web/peartube_web_h264.wasm?v=test',
    '/web/peartube_web.wasm?v=test'
  ])
})

// Lite opens an H.264 MP4 but cannot software-decode it; `pack` is the h264 pack engine
// (null makes its URL answer 404). Returns the wasm URLs fetched, what the worker posted,
// and how many times the full engine configured the stream successfully.
async function softwareSelectThroughPack({ pack }) {
  const fetchedWasm = []
  let fullConfigured = 0
  const tracks = [{ stream: 0, kind: 'video', codec: 'h264', language: null }]
  const openOk = (tier) => (writeJson) => {
    writeJson({
      tier,
      needsFull: false,
      container: 'mp4',
      duration: 10,
      tracks,
      defaultVideo: 0,
      defaultAudio: -1
    })
    return 0
  }
  const needsFull = (writeJson) => {
    writeJson({ error: 'Selected tracks require full codec engine', needsFull: true })
    return -2
  }
  const liteEngine = makeMockEngine({
    tier: 'lite',
    onOpen: openOk('lite'),
    onConfigure: needsFull
  })
  const fullEngine = makeMockEngine({
    tier: 'full',
    onOpen: openOk('full'),
    onConfigure: () => {
      fullConfigured++
      return 0
    }
  })
  const { selfObj, posted } = createWorkerHarness({
    fetchImpl: async (url) => {
      if (url.startsWith('/stream/')) {
        return {
          ok: true,
          status: 206,
          headers: { get: (n) => (n === 'Content-Range' ? 'bytes 0-15/1024' : null) },
          arrayBuffer: async () => new Uint8Array(16).buffer
        }
      }
      const tag = url.includes('peartube_web_lite.wasm')
        ? 1
        : url.includes('peartube_web_h264.wasm')
          ? 2
          : 3
      if (tag > 1) fetchedWasm.push(url)
      if (tag === 2 && !pack)
        return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([tag]).buffer }
    },
    instantiateImpl: async (bytes) => {
      const tag = new Uint8Array(bytes)[0]
      return { instance: { exports: tag === 1 ? liteEngine : tag === 2 ? pack : fullEngine } }
    }
  })
  selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 1,
      streamUrl: '/stream/video.mp4',
      ext: 'mp4',
      wasmUrl: '/web/peartube_web.wasm?v=test'
    }
  })
  await tick(40)
  assert.ok(
    posted.find((m) => m.type === 'manifest' && m.seq === 1),
    'lite opened the MP4'
  )
  selfObj.onmessage({
    data: {
      cmd: 'start',
      seq: 1,
      videoStream: 0,
      audioStream: -1,
      subStream: -1,
      useMse: false,
      allowWebCodecs: false,
      time: 0
    }
  })
  await tick(80)
  return { fetchedWasm, posted, fullConfigured: () => fullConfigured }
}

test('player-worker: a codec pack that fails to load (HTTP 404) falls back to the full engine', async () => {
  const { fetchedWasm, posted, fullConfigured } = await softwareSelectThroughPack({ pack: null })
  assert.deepEqual(fetchedWasm, [
    '/web/peartube_web_h264.wasm?v=test',
    '/web/peartube_web.wasm?v=test'
  ])
  assert.equal(fullConfigured(), 1, 'the full engine must configure the stream after the pack 404')
  assert.equal(
    posted.find((m) => m.type === 'error'),
    undefined,
    'a missing codec pack must not surface as a playback error'
  )
})

test('player-worker: a close during the codec pack fallback stops the stale open from posting a manifest', async () => {
  const tracks = [{ stream: 0, kind: 'video', codec: 'h264', language: null }]
  const opened =
    (tier, extra = {}) =>
    (writeJson) => {
      writeJson({
        tier,
        needsFull: false,
        container: 'mp4',
        duration: 10,
        tracks,
        defaultVideo: 0,
        defaultAudio: -1,
        ...extra
      })
      return 0
    }
  const liteEngine = makeMockEngine({
    tier: 'lite',
    onOpen: opened('lite', { needsFull: true, upgrade: 'h264' })
  })
  const fullEngine = makeMockEngine({ tier: 'full', onOpen: opened('full') })
  let releasePack
  const packGate = new Promise((resolve) => {
    releasePack = resolve
  })
  const { selfObj, posted } = createWorkerHarness({
    fetchImpl: async (url) => {
      if (url.startsWith('/stream/')) {
        return {
          ok: true,
          status: 206,
          headers: { get: (n) => (n === 'Content-Range' ? 'bytes 0-15/1024' : null) },
          arrayBuffer: async () => new Uint8Array(16).buffer
        }
      }
      if (url.includes('peartube_web_h264.wasm')) {
        await packGate
        return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
      }
      const tag = url.includes('peartube_web_lite.wasm') ? 1 : 3
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([tag]).buffer }
    },
    instantiateImpl: async (bytes) => ({
      instance: { exports: new Uint8Array(bytes)[0] === 1 ? liteEngine : fullEngine }
    })
  })
  selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 1,
      streamUrl: '/stream/video.mp4',
      ext: 'mp4',
      wasmUrl: '/web/peartube_web.wasm?v=test'
    }
  })
  await tick(40)
  assert.ok(
    posted.some((m) => m.type === 'stage' && m.status === 'Loading full codec pack…'),
    'the open is waiting on the h264 pack'
  )
  selfObj.onmessage({ data: { cmd: 'close' } })
  releasePack()
  await tick(80)
  assert.equal(
    posted.find((m) => m.type === 'manifest'),
    undefined,
    'a closed open must not post its manifest after the pack fallback'
  )
})

test('player-worker: a codec pack that cannot configure the selected track upgrades to the full engine', async () => {
  // The pack opens the file but returns needsFull on configure with no upgrade hint, so the
  // worker maps the track to the same h264 pack; it must go to the full engine instead.
  const tracks = [{ stream: 0, kind: 'video', codec: 'h264', language: null }]
  const pack = makeMockEngine({
    tier: 'full',
    onOpen: (writeJson) => {
      writeJson({
        tier: 'full',
        needsFull: false,
        container: 'mp4',
        duration: 10,
        tracks,
        defaultVideo: 0,
        defaultAudio: -1
      })
      return 0
    },
    onConfigure: (writeJson) => {
      writeJson({ error: 'Selected tracks require full codec engine', needsFull: true })
      return -2
    }
  })
  const { fetchedWasm, posted, fullConfigured } = await softwareSelectThroughPack({ pack })
  assert.deepEqual(fetchedWasm, [
    '/web/peartube_web_h264.wasm?v=test',
    '/web/peartube_web.wasm?v=test'
  ])
  assert.equal(fullConfigured(), 1, 'the full engine must configure the stream the pack could not')
  assert.equal(
    posted.find((m) => m.type === 'error'),
    undefined
  )
})

test('HTTP server serves Brotli > Gzip > Raw for lite & full WASM and immutable caching only with ?v=', async (t) => {
  const api = createApi({
    node: {
      status: () => ({ peers: 0 }),
      findEntry: async () => null,
      entryHealth: () => ({}),
      streamUrl: () => '',
      heldBytes: async () => 0
    },
    acquirer: null,
    cast: null,
    apiToken: null,
    settings: null,
    mirror: null
  })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const { port } = api.address()

  const getRaw = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path, headers }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
        )
      })
      req.on('error', reject)
      req.end()
    })

  for (const route of [
    '/web/peartube_web_lite.wasm',
    '/web/peartube_web.wasm',
    '/web/peartube_web_h264.wasm',
    '/web/peartube_web_h265.wasm',
    '/web/peartube_web_vp9.wasm',
    '/web/peartube_web_av1.wasm'
  ]) {
    const brRes = await getRaw(route + '?v=abc123', { 'accept-encoding': 'gzip, deflate, br' })
    assert.equal(brRes.status, 200)
    assert.equal(brRes.headers['content-type'], 'application/wasm')
    assert.equal(brRes.headers['content-encoding'], 'br')
    assert.equal(brRes.headers['cache-control'], 'public, max-age=31536000, immutable')
    assert.equal(brRes.headers.vary, 'accept-encoding')
    const decodedBr = zlib.brotliDecompressSync(brRes.body)
    assert.deepEqual(
      [...decodedBr.subarray(0, 4)],
      [0x00, 0x61, 0x73, 0x6d],
      `${route} br decompresses to valid WASM magic`
    )

    const gzRes = await getRaw(route + '?v=abc123', { 'accept-encoding': 'gzip' })
    assert.equal(gzRes.status, 200)
    assert.equal(gzRes.headers['content-encoding'], 'gzip')
    const decodedGz = zlib.gunzipSync(gzRes.body)
    assert.deepEqual(
      [...decodedGz.subarray(0, 4)],
      [0x00, 0x61, 0x73, 0x6d],
      `${route} gz decompresses to valid WASM magic`
    )

    const rawRes = await getRaw(route, { 'accept-encoding': 'identity' })
    assert.equal(rawRes.status, 200)
    assert.equal(rawRes.headers['content-encoding'], undefined)
    assert.equal(
      rawRes.headers['cache-control'],
      'no-cache',
      `${route} without ?v= must not be immutable`
    )
    assert.deepEqual([...rawRes.body.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d])
  }

  // Page embeds content-hashed ASSET_VER query & WebGL context-loss recovery
  assert.match(page, /const ASSET_VER = "\?v=[0-9a-f]{12,}"/)
  assert.ok(
    page.includes("'/web/peartube_web.wasm' + ASSET_VER"),
    'page appends content-hashed ASSET_VER to WASM URL'
  )
  assert.ok(
    page.includes('webglcontextlost'),
    'page handles WebGL context loss on software video canvas'
  )
})
