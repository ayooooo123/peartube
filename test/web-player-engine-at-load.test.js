// The web player picks its engine (lite or full codec pack) once, at open, before the first frame. A mid-stream MSE
// failure recovers on the same engine and never downloads the full pack.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { page } from '../src/ui.js'

const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
const WASM_URL = 'http://127.0.0.1/web/peartube_web.wasm'
const NEEDS_FULL = -7

function makeExports(tier, manifest, configure) {
  const mem = new WebAssembly.Memory({ initial: 4 })
  let nextPtr = 4096
  let json = new Uint8Array(0)
  const setJson = (obj) => {
    json = new TextEncoder().encode(JSON.stringify(obj))
    new Uint8Array(mem.buffer, 512, json.length).set(json)
  }
  return {
    memory: mem,
    pt_alloc: (size) => {
      const at = nextPtr
      nextPtr += Math.max(64, size)
      return at
    },
    pt_free: () => {},
    pt_abi_json: () =>
      setJson({
        tier,
        mode: { software: 0, webcodecs: 1, mse: 2 },
        step: { needsFull: NEEDS_FULL },
        limits: { maxCacheBlocks: 48, prefetchInFlight: 6, prefetchLookahead: 24 }
      }),
    pt_json_ptr: () => 512,
    pt_json_len: () => json.length,
    pt_cache_clear_all: () => {},
    pt_cache_put_head: () => {},
    pt_cache_put_block: () => -1,
    pt_cache_set_partial: () => {},
    pt_cache_reset_stream: () => {},
    pt_cache_take_read_req: () => 0,
    pt_open: () => {
      setJson({ ...manifest, tier })
      return 0
    },
    pt_configure: configure,
    pt_close: () => {}
  }
}

// Boots the real player-worker.js with a lite and a full mock engine; the lite one opens `manifest`.
function bootWorker({ manifest, liteConfigure = () => 0, mediaSourceSupports = null }) {
  const posted = []
  const wasmFetches = []
  const lite = makeExports('lite', manifest, liteConfigure)
  // A mid-stream upgrade on main would configure the full engine next; it throws so the run ends without timers.
  const full = makeExports('full', manifest, () => {
    throw new Error('full engine configured mid-stream')
  })
  const selfObj = {
    performance: { timeOrigin: 0, now: () => Date.now() },
    postMessage: (msg) => posted.push(msg && typeof msg === 'object' ? { ...msg } : msg),
    onmessage: null
  }
  if (mediaSourceSupports) selfObj.MediaSource = { isTypeSupported: mediaSourceSupports }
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
    ArrayBuffer,
    BigInt,
    Map,
    Promise,
    Math,
    Number,
    JSON,
    Error,
    fetch: async (url) => {
      if (String(url).endsWith('.wasm')) {
        wasmFetches.push(String(url))
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new ArrayBuffer(String(url).includes('_lite') ? 1 : 2)
        }
      }
      return {
        status: 206,
        headers: { get: (name) => (name === 'Content-Range' ? 'bytes 0-15/8388608' : null) },
        arrayBuffer: async () => new ArrayBuffer(16)
      }
    },
    WebAssembly: {
      instantiateStreaming: null,
      instantiate: async (bytes) => ({
        instance: { exports: bytes.byteLength === 1 ? lite : full }
      })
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
  vm.runInContext(WORKER_SRC, ctx)
  const send = async (data) => {
    selfObj.onmessage({ data })
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
  return { send, posted, wasmFetches }
}

const H264_MANIFEST = {
  needsFull: false,
  container: 'matroska',
  duration: 1283.658,
  mseType: 'video/mp4; codecs="avc1.640028"',
  defaultVideo: 0,
  defaultAudio: 1,
  tracks: [
    { stream: 0, kind: 'video', codec: 'h264' },
    { stream: 1, kind: 'audio', codec: 'ac3' }
  ]
}

const fullFetched = (fetches) => fetches.some((u) => u.endsWith('/peartube_web.wasm'))
const fullPackStage = (posted) =>
  posted.some((m) => m.type === 'stage' && /full codec pack/.test(m.status || ''))

test('a mid-stream software restart on the lite engine is rejected instead of loading the full pack', async () => {
  const w = bootWorker({
    manifest: H264_MANIFEST,
    // Lite has no software H.264 decoder: only the MSE mode (2) configures.
    liteConfigure: (_v, _a, _s, mode) => (mode === 2 ? 0 : NEEDS_FULL)
  })
  await w.send({ cmd: 'open', seq: 1, streamUrl: 'http://127.0.0.1/blob', wasmUrl: WASM_URL })
  const manifest = w.posted.find((m) => m.type === 'manifest')
  assert.equal(
    manifest?.manifest?.tier,
    'lite',
    'an H.264 file with an MSE path opens on the lite engine'
  )

  w.posted.length = 0
  await w.send({
    cmd: 'start',
    seq: 1,
    time: 0,
    videoStream: 0,
    audioStream: 1,
    subStream: -1,
    useMse: false,
    useMseAudio: false,
    allowWebCodecs: false
  })
  assert.equal(fullPackStage(w.posted), false, 'never posts "Loading full codec pack…" mid-stream')
  assert.equal(fullFetched(w.wasmFetches), false, 'never downloads the full codec pack mid-stream')
  assert.ok(
    w.posted.some((m) => m.type === 'error'),
    'reports a playback error instead'
  )
})

test('a video with no MSE or WebCodecs path loads the full pack at open, before the manifest', async () => {
  const w = bootWorker({
    manifest: { ...H264_MANIFEST, mseType: 'video/mp4; codecs="hvc1.2.4.L153.B0"' },
    mediaSourceSupports: () => false
  })
  await w.send({ cmd: 'open', seq: 1, streamUrl: 'http://127.0.0.1/blob', wasmUrl: WASM_URL })
  const stageIdx = w.posted.findIndex(
    (m) => m.type === 'stage' && m.status === 'Loading full codec pack…'
  )
  const manifestIdx = w.posted.findIndex((m) => m.type === 'manifest')
  assert.ok(stageIdx >= 0, 'posts the full-pack stage at open')
  assert.ok(
    manifestIdx > stageIdx,
    'the full pack loads before the manifest, so before the first frame'
  )
  assert.equal(
    w.posted[manifestIdx].manifest.tier,
    'full',
    'the manifest comes from the full engine'
  )
})

test('a video the browser plays through MSE stays on the lite engine at open', async () => {
  const w = bootWorker({ manifest: H264_MANIFEST, mediaSourceSupports: () => true })
  await w.send({ cmd: 'open', seq: 1, streamUrl: 'http://127.0.0.1/blob', wasmUrl: WASM_URL })
  assert.equal(fullFetched(w.wasmFetches), false)
  assert.equal(w.posted.find((m) => m.type === 'manifest')?.manifest?.tier, 'lite')
})

function mainScript() {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  const main = scripts.find((s) => s.includes('function openPlayer ('))
  assert.ok(main, 'main inline player script')
  return main
}

function slice(src, from, to) {
  const start = src.indexOf(from)
  assert.ok(start >= 0, `marker: ${from}`)
  const end = src.indexOf(to, start)
  assert.ok(end > start, `marker: ${to}`)
  return src.slice(start, end)
}

// Runs the player's MSE failure handlers (fallbackSw … video.onerror) against a stub player.
function bootMseErrorPath({ webCodecs }) {
  const src = slice(mainScript(), '  function fallbackSw (atSecs) {', '  function updateBadge () {')
  const workerPosts = []
  const seeks = []
  const statuses = []
  const p = {
    useMse: true,
    useMseAudio: false,
    videoStream: 0,
    audioStream: 1,
    subStream: -1,
    manifest: { webCodecs: webCodecs ? { codec: 'avc1.640028' } : null },
    webCodecsSupported: webCodecs,
    mseQueue: [],
    mseAudioQueue: [],
    mseKeyframes: [32.032, 36.036, 40.04, 44.044],
    mseRecoverTries: 0,
    mseRecoverAt: 0,
    msUrl: '',
    worker: { postMessage: (m) => workerPosts.push(m) }
  }
  const style = () => ({ display: '' })
  const video = { style: style(), pause() {}, removeAttribute() {}, load() {}, onerror: null }
  let now = 35.58
  const stubs = {
    p,
    player: p,
    video,
    canvas: { style: style() },
    glCanvas: { style: style() },
    currentMediaTime: () => now,
    seekTo: (t, opts) => seeks.push({ t, opts }),
    stopDoviP5() {},
    ensureFallbackAudio() {},
    syncFrameTimer() {},
    updateBadge() {},
    resetMediaOutputs() {},
    showStatus: (text, isErr) => statuses.push({ text, isErr }),
    $: () => ({ textContent: '' }),
    rampAndSuspendAudio() {},
    syncWorkerClock() {},
    MSE_RECOVER_MAX: 3,
    openCounter: 1,
    URL: { revokeObjectURL() {} }
  }
  const names = Object.keys(stubs)
  // eslint-disable-next-line no-new-func
  new Function(...names, src)(...names.map((n) => stubs[n]))
  return {
    p,
    video,
    workerPosts,
    seeks,
    statuses,
    setNow: (t) => {
      now = t
    }
  }
}

test('an MSE decode error without VideoDecoder rebuilds MSE at the next keyframe, at most 3 times', () => {
  const r = bootMseErrorPath({ webCodecs: false })
  r.video.onerror()
  assert.deepEqual(r.workerPosts, [], 'no software (full-pack) restart is sent to the worker')
  assert.equal(r.p.useMse, true, 'stays on the MSE engine')
  assert.deepEqual(
    r.seeks,
    [{ t: 36.036, opts: { forceFull: true, snapKeyframe: true } }],
    'resumes at the next keyframe'
  )

  r.setNow(36.5)
  r.video.onerror()
  r.video.onerror()
  assert.deepEqual(
    r.seeks.map((s) => s.t),
    [36.036, 40.04, 44.044],
    'each retry moves to a later keyframe'
  )

  r.video.onerror()
  assert.equal(r.seeks.length, 3, 'a fourth failure does not retry')
  assert.ok(
    r.statuses.some((s) => s.isErr && /Playback error/.test(s.text)),
    'shows a clear error after the bound'
  )
  assert.deepEqual(r.workerPosts, [], 'still never asks the worker for a software restart')
})

test('an MSE decode error with WebCodecs available retries on hardware WebCodecs', () => {
  const r = bootMseErrorPath({ webCodecs: true })
  r.video.onerror()
  assert.equal(r.workerPosts.length, 1)
  assert.equal(r.workerPosts[0].useMse, false)
  assert.equal(
    r.workerPosts[0].allowWebCodecs,
    true,
    'the restart uses WebCodecs, which downloads no pack'
  )
})

test('the first frame after a full-pack load clears the "Loading full codec pack…" stage text', () => {
  const src = mainScript()
  const statusFns = slice(src, 'let pStatusTimer = 0', 'const SKIP_INTRO_RE')
  const drawHead = slice(src, '  function drawSwFrame (f) {', '    const r = (f.yuv')
  const status = {
    textContent: '',
    style: { display: '' },
    dataset: {},
    classList: { toggle() {}, remove() {} }
  }
  const $ = (id) => (id === 'pStatus' ? status : undefined)
  const p = { lastDrawWall: 0 }
  // eslint-disable-next-line no-new-func
  const { showStatus, drawSwFrame } = new Function(
    '$',
    'p',
    'player',
    `${statusFns}\n${drawHead}}\nreturn { showStatus, drawSwFrame }`
  )($, p, p)
  showStatus('Loading full codec pack…')
  assert.equal(status.style.display, 'inline-flex')
  drawSwFrame({})
  assert.equal(status.style.display, 'none', 'stage text hides once frames resume')
})
