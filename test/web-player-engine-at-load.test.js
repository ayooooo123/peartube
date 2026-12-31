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

function makeExports(tier, manifest, configure, openRc = 0) {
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
        step: { needsFull: NEEDS_FULL, eof: 1 },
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
      setJson(openRc < 0 ? { error: 'needs full' } : { ...manifest, tier })
      return openRc
    },
    pt_configure: configure,
    pt_step: () => 1,
    pt_close: () => {}
  }
}

// Boots the real player-worker.js with a lite and a full mock engine; the lite one opens `manifest`.
function bootWorker({
  manifest,
  liteConfigure = () => 0,
  mediaSourceSupports = null,
  liteOpenRc = 0,
  fullManifest = manifest,
  fullConfigure = null,
  videoDecoder = null
}) {
  const posted = []
  const wasmFetches = []
  const fullConfigures = []
  const lite = makeExports('lite', manifest, liteConfigure, liteOpenRc)
  // A mid-stream upgrade on main would configure the full engine next; by default it throws so the run ends
  // without timers.
  const full = makeExports('full', fullManifest, (...args) => {
    fullConfigures.push(args)
    if (!fullConfigure) throw new Error('full engine configured mid-stream')
    return fullConfigure(...args)
  })
  const selfObj = {
    performance: { timeOrigin: 0, now: () => Date.now() },
    postMessage: (msg) => posted.push(msg && typeof msg === 'object' ? { ...msg } : msg),
    onmessage: null
  }
  if (mediaSourceSupports) selfObj.MediaSource = { isTypeSupported: mediaSourceSupports }
  if (videoDecoder) selfObj.VideoDecoder = videoDecoder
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
  return { send, posted, wasmFetches, fullConfigures }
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
    w.posted.some((m) => m.type === 'trackNeedsFull'),
    'reports that the tracks need a codec the engine lacks'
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

const MSE_RECOVER_MAX_PROD = Number(/const MSE_RECOVER_MAX = (\d+)/.exec(mainScript())?.[1])

function slice(src, from, to) {
  const start = src.indexOf(from)
  assert.ok(start >= 0, `marker: ${from}`)
  const end = src.indexOf(to, start)
  assert.ok(end > start, `marker: ${to}`)
  return src.slice(start, end)
}

// Runs the player's MSE failure handlers (fallbackSw … video.onerror) against a stub player.
function bootMseErrorPath({ webCodecs, keyframes = [32.032, 36.036, 40.04, 44.044], at = 35.58 }) {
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
    mseKeyframes: keyframes,
    mseRecoverTries: 0,
    mseRecoverAt: 0,
    msUrl: '',
    worker: { postMessage: (m) => workerPosts.push(m) }
  }
  const style = () => ({ display: '' })
  const video = { style: style(), pause() {}, removeAttribute() {}, load() {}, onerror: null }
  let now = at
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
    MSE_RECOVER_MAX: MSE_RECOVER_MAX_PROD,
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

  // A failure right at the resume point skips that keyframe.
  r.setNow(36.036)
  r.video.onerror()
  r.setNow(40.04)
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

test('a page that rejects the exact MSE type loads the codec pack on its first start, before any frame', async () => {
  const w = bootWorker({
    manifest: { ...H264_MANIFEST, mseType: 'video/mp4; codecs="avc1.6e0033"' },
    liteConfigure: (_v, _a, _s, mode) => (mode === 2 ? 0 : NEEDS_FULL),
    fullConfigure: () => NEEDS_FULL
  })
  await w.send({
    cmd: 'open',
    seq: 1,
    streamUrl: 'http://127.0.0.1/blob',
    wasmUrl: WASM_URL,
    autoStart: { mseCodecs: ['avc1'] }
  })
  assert.equal(w.posted.find((m) => m.type === 'manifest')?.manifest?.tier, 'lite')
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
    allowWebCodecs: false,
    fullPack: true
  })
  assert.ok(
    w.wasmFetches.some((u) => u.endsWith('/peartube_web_h264.wasm')),
    'the first start loads the H.264 codec pack'
  )
  assert.equal(w.fullConfigures[0]?.[3], 0, 'the codec pack configures software decode')
  assert.ok(fullPackStage(w.posted), 'posts the full-pack stage')

  const { startNeedsFullPack } = new Function(
    `${slice(mainScript(), 'function startNeedsFullPack (mf, p) {', 'function togglePlay () {')}\nreturn { startNeedsFullPack }`
  )()
  // Worker list ['avc1'] admitted avc1.6e0033; the page's isTypeSupported said no and there is no VideoDecoder.
  const mf = { tier: 'lite', mseType: 'video/mp4; codecs="avc1.6e0033"' }
  assert.equal(
    startNeedsFullPack(mf, { videoStream: 0, useMse: false, allowWebCodecs: false }),
    true
  )
  assert.equal(
    startNeedsFullPack(mf, { videoStream: 0, useMse: true, allowWebCodecs: false }),
    false
  )
  assert.equal(
    startNeedsFullPack(mf, { videoStream: 0, useMse: false, allowWebCodecs: true }),
    false
  )
  assert.equal(
    startNeedsFullPack({ ...mf, tier: 'full' }, { videoStream: 0, useMse: false }),
    false
  )
})

test('a page start after the engine is fixed ignores fullPack', async () => {
  const w = bootWorker({
    manifest: H264_MANIFEST,
    liteConfigure: (_v, _a, _s, mode) => (mode === 2 ? 0 : NEEDS_FULL)
  })
  await w.send({ cmd: 'open', seq: 1, streamUrl: 'http://127.0.0.1/blob', wasmUrl: WASM_URL })
  const start = {
    cmd: 'start',
    seq: 1,
    time: 0,
    videoStream: 0,
    audioStream: 1,
    subStream: -1,
    useMseAudio: false,
    allowWebCodecs: false
  }
  await w.send({ ...start, useMse: true })
  w.posted.length = 0
  await w.send({ ...start, time: 40, useMse: false, fullPack: true })
  assert.equal(fullFetched(w.wasmFetches), false, 'no full pack after playback began')
  assert.equal(fullPackStage(w.posted), false)
})

test('a container lite cannot open keeps hardware WebCodecs on the full pack', async () => {
  const VideoDecoder = function VideoDecoder() {}
  VideoDecoder.isConfigSupported = async (cfg) => ({ supported: true, config: cfg })
  const w = bootWorker({
    manifest: H264_MANIFEST,
    liteOpenRc: NEEDS_FULL,
    fullManifest: {
      ...H264_MANIFEST,
      container: 'avi',
      mseType: '',
      webCodecs: { codec: 'avc1.640028', width: 1440, height: 1080 }
    },
    videoDecoder: VideoDecoder
  })
  await w.send({ cmd: 'open', seq: 1, streamUrl: 'http://127.0.0.1/blob', wasmUrl: WASM_URL })
  const manifest = w.posted.find((m) => m.type === 'manifest')
  assert.equal(manifest?.manifest?.tier, 'full')
  assert.equal(manifest?.webCodecsSupported, true, 'WebCodecs probed from the full engine’s tracks')
})

test('a seek whose tracks need the full pack reports trackNeedsFull and never loads the pack', async () => {
  const w = bootWorker({
    manifest: H264_MANIFEST,
    // Audio stream 2 is a codec lite cannot decode.
    liteConfigure: (_v, a, _s, mode) => (mode === 2 && a !== 2 ? 0 : NEEDS_FULL)
  })
  await w.send({ cmd: 'open', seq: 1, streamUrl: 'http://127.0.0.1/blob', wasmUrl: WASM_URL })
  w.posted.length = 0
  await w.send({
    cmd: 'seek',
    seq: 2,
    time: 40,
    videoStream: 0,
    audioStream: 2,
    subStream: -1,
    useMse: true,
    useMseAudio: false,
    allowWebCodecs: false
  })
  assert.equal(fullFetched(w.wasmFetches), false, 'no full pack on a track change')
  assert.equal(fullPackStage(w.posted), false)
  assert.ok(
    w.posted.some((m) => m.type === 'trackNeedsFull'),
    'reports trackNeedsFull'
  )
})

test('a WebCodecs retry the worker cannot open sends the page back to MSE', async () => {
  const w = bootWorker({
    manifest: H264_MANIFEST,
    liteConfigure: (_v, _a, _s, mode) => (mode === 2 ? 0 : NEEDS_FULL)
  })
  await w.send({ cmd: 'open', seq: 1, streamUrl: 'http://127.0.0.1/blob', wasmUrl: WASM_URL })
  w.posted.length = 0
  await w.send({
    cmd: 'start',
    seq: 1,
    time: 40,
    videoStream: 0,
    audioStream: 1,
    subStream: -1,
    useMse: false,
    useMseAudio: false,
    allowWebCodecs: true
  })
  assert.ok(
    w.posted.some((m) => m.type === 'webCodecsError'),
    'posts webCodecsError'
  )
  assert.equal(fullFetched(w.wasmFetches), false)
})

// Runs one branch of the page's worker.onmessage chain with stubs.
function runMessageBranch(fromMarker, toMarker, stubs, m) {
  const body = slice(mainScript(), fromMarker, toMarker)
  const names = Object.keys(stubs)
  new Function('m', ...names, `if (false) {\n${body}}`)(m, ...names.map((n) => stubs[n]))
}

test('switching to an audio track lite cannot decode goes back to the previous track', () => {
  const src = mainScript()
  const sels = { pAudioSel: { value: '2' }, pSubSel: { value: '-1' } }
  const statuses = []
  const seeks = []
  const p = {
    audioStream: 1,
    subStream: -1,
    useMse: true,
    mseAudioSupported: false,
    currentMediaTime: () => 41
  }
  const $ = (id) => sels[id] || { textContent: '' }
  new Function(
    'player',
    '$',
    'seekTo',
    slice(src, "$('pAudioSel').onchange = () => {", "$('pSubSel').onchange")
  )(p, $, (t, o) => seeks.push({ t, o }))
  sels.pAudioSel.onchange()
  assert.equal(p.audioStream, 2)
  runMessageBranch(
    "    } else if (m.type === 'trackNeedsFull') {",
    "    } else if (m.type === 'subReady') {",
    {
      p,
      player: p,
      $,
      seekTo: (t, o) => seeks.push({ t, o }),
      showStatus: (text, isErr) => statuses.push({ text, isErr }),
      currentMediaTime: () => 41
    },
    { type: 'trackNeedsFull' }
  )
  assert.equal(p.audioStream, 1, 'plays the previous audio track again')
  assert.equal(sels.pAudioSel.value, '1', 'the menu shows the previous track')
  assert.deepEqual(seeks.at(-1), { t: 41, o: { forceFull: true } })
  assert.ok(statuses.some((s) => /audio track can.t play here/.test(s.text) && !s.isErr))
})

test('unsupported subtitles turn off without a seek', () => {
  const seeks = []
  const statuses = []
  const p = { subStream: 3 }
  const sub = { value: '3' }
  runMessageBranch(
    "    } else if (m.type === 'subNeedsFull') {",
    "    } else if (m.type === 'subReady') {",
    {
      p,
      player: p,
      $: () => sub,
      seekTo: (t, o) => seeks.push({ t, o }),
      showStatus: (text) => statuses.push(text),
      currentMediaTime: () => 10
    },
    { type: 'subNeedsFull' }
  )
  assert.deepEqual(seeks, [], 'no seek and no engine restart')
  assert.equal(p.subStream, -1)
  assert.equal(sub.value, '-1')
  assert.ok(statuses.some((s) => /subtitles cannot play here/.test(s)))
})

test('recovery after a seek back resumes at the next keyframe after the error, not past the old target', () => {
  const kfs = []
  for (let i = 0; i < 28; i++) kfs.push(Number((i * 4.004).toFixed(3)))
  const r = bootMseErrorPath({ webCodecs: false, keyframes: kfs, at: 99 })
  r.video.onerror()
  assert.equal(r.seeks.at(-1)?.t, 100.1)
  // The user seeks back to 20 s; the next error lands at 20.5 s.
  r.setNow(20.5)
  r.video.onerror()
  assert.equal(r.seeks.at(-1)?.t, 24.024, 'resumes at the keyframe after 20.5 s')

  // A short seek back keeps the try count but still resumes after the error, not past the old target.
  const near = bootMseErrorPath({ webCodecs: false, keyframes: kfs, at: 99 })
  near.video.onerror()
  near.setNow(80.5)
  near.video.onerror()
  assert.equal(near.seeks.at(-1)?.t, 84.084, 'resumes at the keyframe after 80.5 s')
  assert.equal(near.p.mseRecoverTries, 2)
})

test('a user seek resets the MSE recovery budget', () => {
  const src = mainScript()
  const p = { manifest: {}, duration: 1283, mseRecoverTries: 2, tryInstantInBufferSeek: () => true }
  const seekTo = new Function(
    'player',
    'ensureAudioRunning',
    `${slice(src, 'function seekTo (targetSecs, opts = {}) {', '  const curTime = player.currentMediaTime')}}\nreturn seekTo`
  )(p, () => {})
  seekTo(20, { forceFull: true })
  assert.equal(p.mseRecoverTries, 2, 'a recovery seek keeps the budget')
  seekTo(20)
  assert.equal(p.mseRecoverTries, 0, 'a user seek starts a fresh budget')
})

test('a non-quota appendBuffer error recovers MSE in place', () => {
  const src = slice(
    mainScript(),
    '  function drainMseQueue () {',
    '  p.drainMseQueue = drainMseQueue'
  )
  const calls = []
  const item = { buf: new ArrayBuffer(4) }
  let taken = false
  const p = {
    sb: {
      updating: false,
      buffered: { length: 0 },
      appendBuffer: () => {
        throw new Error('append failed')
      }
    },
    ms: { readyState: 'open' },
    mseQueue: [item],
    pendingEvictTo: 0,
    primed: false,
    seq: 1
  }
  const stubs = {
    p,
    player: p,
    takeMseBatch: () => {
      if (taken) return null
      taken = true
      return { item, batch: [item] }
    },
    currentMediaTime: () => 50.8,
    recoverMse: (t) => calls.push(['recoverMse', t]),
    fallbackSw: (t) => calls.push(['fallbackSw', t]),
    applyMseEvict: () => false,
    evictMseVideoRange: () => false,
    safeMseEvictCut: () => 0,
    clearStaleMseRangeIfSafe: () => false,
    syncWorkerClock() {}
  }
  const names = Object.keys(stubs)
  new Function(...names, `${src}\ndrainMseQueue()`)(...names.map((n) => stubs[n]))
  assert.deepEqual(calls, [['recoverMse', 50.8]])
})

test('the playing event clears the "Loading full codec pack…" stage text', () => {
  const src = mainScript()
  const statusFns = slice(src, 'let pStatusTimer = 0', 'const SKIP_INTRO_RE')
  const listener = slice(
    src,
    "    vid.addEventListener('playing', () => {",
    '{ signal: p.domAbort.signal })'
  )
  const status = {
    textContent: '',
    style: { display: '' },
    dataset: {},
    classList: { toggle() {}, remove() {} }
  }
  const handlers = {}
  const vid = {
    addEventListener: (k, fn) => {
      handlers[k] = fn
    }
  }
  const p = { rebuffering: false, domAbort: { signal: null } }
  const showStatus = new Function(
    '$',
    'p',
    'player',
    'vid',
    `${statusFns}\n${listener}{ signal: p.domAbort.signal })\nreturn showStatus`
  )((id) => (id === 'pStatus' ? status : undefined), p, p, vid)
  showStatus('Loading full codec pack…')
  handlers.playing()
  assert.equal(status.style.display, 'none')
})
