// Regression tests for standalone web/demo runtime modules:
//   - URL scheme & same-origin relative path validation (validateMediaUrl)
//   - VideoFrame close() & worker credit release on draw errors & stale frames
//   - WebGL context-loss/restore recovery & 2D planar YUV420P->RGBA fallback
//   - MSE bounded QuotaExceededError recovery + one-way fallback
//   - Audio node stop/reset isolation (stale nodes never credit a new session)
import test from 'node:test'
import assert from 'node:assert/strict'
import { formatTrackOption, validateMediaUrl } from '../web/demo/format.js'
import { createVideoQueue } from '../web/demo/video-queue.js'
import { createVideoRenderer, yuv420pToRgba } from '../web/demo/gl-renderer.js'
import { createMseBridge } from '../web/demo/mse-bridge.js'
import { createAudioEngine } from '../web/demo/audio-engine.js'
import { createDemoPlayer } from '../web/demo/player-session.js'

test('validateMediaUrl allows only http/https and same-origin relative paths', () => {
  const base = 'https://demo.peartube.app/demo/index.html'
  for (const bad of [
    '',
    '   ',
    'javascript:alert(1)',
    'data:video/mp4;base64,AAAA',
    'blob:https://demo.peartube.app/1234',
    'file:///etc/passwd',
    'ftp://example.com/a.mkv',
    '//evil.example/hijack.mkv'
  ]) {
    const res = validateMediaUrl(bad, base)
    assert.equal(res.ok, false, `expected reject for ${bad}`)
  }

  assert.deepEqual(validateMediaUrl('https://cdn.example.com/a.mkv', base), {
    ok: true,
    href: 'https://cdn.example.com/a.mkv'
  })
  assert.deepEqual(validateMediaUrl('http://127.0.0.1:8080/b.mp4', base), {
    ok: true,
    href: 'http://127.0.0.1:8080/b.mp4'
  })
  assert.deepEqual(validateMediaUrl('../samples/clip.mkv', base), {
    ok: true,
    href: 'https://demo.peartube.app/samples/clip.mkv'
  })

  const label = formatTrackOption(
    { title: 'Director Commentary', language: 'en', channels: 6, codec: 'ac3' },
    0,
    'audio'
  )
  assert.match(label, /Director Commentary/)
  assert.match(label, /5\.1/)
  assert.match(label, /AC-3/)
})

test('createVideoQueue closes VideoFrame and returns credit even when renderer.draw throws', () => {
  const posted = []
  let closedCount = 0
  let renderErrors = 0
  const makeFrame = (pts, seq = 1) => ({
    pts,
    seq,
    hwFrame: {
      close() {
        closedCount++
      }
    }
  })

  let failNext = false
  const q = createVideoQueue({
    renderer: {
      draw() {
        if (failNext) throw new Error('Simulated GPU fault')
      }
    },
    post: (msg) => posted.push(msg),
    onRenderError: () => {
      renderErrors++
    }
  })

  q.push(makeFrame(0.0, 1), null, null)
  q.push(makeFrame(0.04, 1), null, null)
  failNext = true
  q.step(0.05, null, null)

  assert.equal(renderErrors, 1)
  assert.equal(closedCount, 2, 'every VideoFrame (skipped + thrown) is closed')
  assert.equal(
    posted.filter((m) => m.cmd === 'releaseHwFrame').length,
    2,
    'worker decoder credit returned for both frames'
  )
  assert.equal(q.size(), 0)
})

test('yuv420pToRgba converts limited/full YUV420P accurately and 2D fallback handles WebGL context loss/restore', () => {
  // 2x2 white (Y=235, U=128, V=128 in limited range -> 255,255,255,255)
  const yuvWhite = new Uint8Array([235, 235, 235, 235, 128, 128])
  const rgba = new Uint8ClampedArray(2 * 2 * 4)
  assert.equal(yuv420pToRgba({ src: yuvWhite, width: 2, height: 2, matrix: 0, dst: rgba }), true)
  assert.deepEqual([...rgba.slice(0, 4)], [255, 255, 255, 255])

  // 2x2 black (Y=16, U=128, V=128 in limited range -> 0,0,0,255)
  const yuvBlack = new Uint8Array([16, 16, 16, 16, 128, 128])
  assert.equal(yuv420pToRgba({ src: yuvBlack, width: 2, height: 2, matrix: 1, dst: rgba }), true)
  assert.deepEqual([...rgba.slice(0, 4)], [0, 0, 0, 255])

  // Renderer handles already-lost WebGL context, falls back to 2D YUV420P (even with oversized pooled ArrayBuffer),
  // and recovers cleanly on webglcontextrestored.
  const listeners = new Map()
  let glLost = true
  let glInitCount = 0
  const makeMockGl = () => {
    glInitCount++
    return {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      HIGH_FLOAT: 5,
      ARRAY_BUFFER: 6,
      STATIC_DRAW: 7,
      FLOAT: 8,
      UNPACK_ALIGNMENT: 9,
      TEXTURE0: 10,
      TEXTURE_2D: 11,
      TEXTURE_MIN_FILTER: 12,
      TEXTURE_MAG_FILTER: 13,
      TEXTURE_WRAP_S: 14,
      TEXTURE_WRAP_T: 15,
      LINEAR: 16,
      CLAMP_TO_EDGE: 17,
      LUMINANCE: 18,
      UNSIGNED_BYTE: 19,
      TRIANGLE_STRIP: 20,
      isContextLost: () => glLost,
      createShader: () => ({}),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      getShaderPrecisionFormat: () => ({ precision: 23 }),
      createProgram: () => ({}),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      useProgram: () => {},
      createBuffer: () => ({}),
      bindBuffer: () => {},
      bufferData: () => {},
      getAttribLocation: () => 0,
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      pixelStorei: () => {},
      activeTexture: () => {},
      createTexture: () => ({}),
      bindTexture: () => {},
      texParameteri: () => {},
      getUniformLocation: () => ({}),
      uniform1i: () => {},
      uniform4f: () => {},
      viewport: () => {},
      texImage2D: () => {},
      texSubImage2D: () => {},
      drawArrays: () => {}
    }
  }

  let putCalls = 0
  let lastImgData = null
  const glCanvas = {
    style: { display: '' },
    width: 0,
    height: 0,
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    getContext: () => makeMockGl()
  }
  const canvas2d = {
    style: { display: '' },
    width: 0,
    height: 0,
    getContext: () => ({
      createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (img) => {
        putCalls++
        lastImgData = img
      }
    })
  }

  const renderer = createVideoRenderer(glCanvas, canvas2d)
  // Oversized pooled buffer (128 bytes) carrying a 2x2 YUV420P frame (6 valid bytes)
  const pooledBuf = new ArrayBuffer(128)
  new Uint8Array(pooledBuf, 0, 6).set(yuvWhite)
  renderer.draw({ w: 2, h: 2, yuv: true, buf: pooledBuf, byteLen: 6 }, null, null)
  assert.equal(putCalls, 1, 'fell back to 2D canvas while WebGL context was lost')
  assert.equal(canvas2d.style.display, 'block')
  assert.deepEqual([...lastImgData.data.slice(0, 4)], [255, 255, 255, 255])

  // Restore context -> next draw reinitializes WebGL and switches back to glCanvas
  glLost = false
  listeners.get('webglcontextrestored')()
  renderer.draw({ w: 2, h: 2, yuv: true, buf: pooledBuf, byteLen: 6 }, null, null)
  assert.equal(glCanvas.style.display, 'block')
  assert.ok(glInitCount >= 2, 'reinitialized WebGL after context restore')
})

test('createMseBridge keeps single head buffer, bounds QuotaExceededError retries, and triggers fallback', () => {
  const prevWindow = globalThis.window
  const prevUrl = globalThis.URL
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1

  try {
    let sourceOpenCb = null
    let appendCount = 0
    let fallbackCount = 0
    const mockSb = {
      mode: '',
      updating: false,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      addEventListener: () => {},
      remove: () => {},
      abort: () => {},
      appendBuffer: () => {
        appendCount++
        const err = new Error('Quota exceeded')
        err.name = 'QuotaExceededError'
        throw err
      }
    }
    class MockMS {
      constructor() {
        this.readyState = 'open'
      }
      static isTypeSupported() {
        return true
      }
      addSourceBuffer() {
        return mockSb
      }
      addEventListener(ev, fn) {
        if (ev === 'sourceopen') sourceOpenCb = fn
      }
    }
    globalThis.window = { MediaSource: MockMS }
    globalThis.URL = Object.assign(class extends prevUrl {}, {
      createObjectURL: () => 'blob:mock',
      revokeObjectURL: () => {}
    })
    globalThis.setTimeout = (fn) => {
      const id = nextTimerId++
      timers.set(id, fn)
      return id
    }
    globalThis.clearTimeout = (id) => timers.delete(id)

    const video = {
      style: { display: '' },
      playbackRate: 1,
      currentTime: 0,
      pause: () => {},
      removeAttribute: () => {},
      load: () => {}
    }
    const mse = createMseBridge({
      video,
      onFallback: () => {
        fallbackCount++
      }
    })
    mse.setup({
      startAt: 0,
      mime: 'video/mp4; codecs="avc1.4d401f"',
      duration: 60,
      isPrimed: () => true,
      getNow: () => 10
    })
    sourceOpenCb()
    mse.enqueue(new ArrayBuffer(16), 0)

    // Drain scheduled retry timers; retries MUST terminate cleanly and invoke onFallback once.
    let guard = 0
    while (timers.size > 0 && guard++ < 20) {
      const [id, fn] = timers.entries().next().value
      timers.delete(id)
      fn()
    }
    assert.equal(fallbackCount, 1, 'bounded quota retries trigger fallback once')
    assert.equal(appendCount, 7, 'initial attempt + 6 bounded retries before fallback')
    assert.equal(timers.size, 0, 'no leaked retry timers after fallback')
    mse.teardown()

    // Burst during transient QuotaExceededError must NOT bypass armed retry timer or burn budget
    let transientFail = true
    let burstAppends = 0
    let burstFallbacks = 0
    const appendedBytes = []
    let burstUpdateEnd = null
    mockSb.addEventListener = (ev, fn) => {
      if (ev === 'updateend') burstUpdateEnd = fn
    }
    mockSb.appendBuffer = (buf) => {
      burstAppends++
      if (transientFail) {
        const err = new Error('Transient quota')
        err.name = 'QuotaExceededError'
        throw err
      }
      appendedBytes.push(buf.byteLength)
    }
    const mseBurst = createMseBridge({
      video,
      onFallback: () => {
        burstFallbacks++
      }
    })
    mseBurst.setup({
      startAt: 0,
      mime: 'video/mp4; codecs="avc1.4d401f"',
      duration: 60,
      isPrimed: () => true,
      getNow: () => 10
    })
    sourceOpenCb()
    // Enqueue 5 segments in a burst while retry timer is armed
    for (const sz of [10, 20, 30, 40, 50]) mseBurst.enqueue(new ArrayBuffer(sz), 0)
    assert.equal(burstAppends, 1, 'burst enqueues did not bypass armed retry timer')
    assert.equal(burstFallbacks, 0, 'retry budget preserved during burst')
    assert.equal(timers.size, 1, 'single retry timer armed')

    // Transient quota clears -> retry timer fires and drains all 5 queued segments cleanly
    transientFail = false
    const [tid, tfn] = timers.entries().next().value
    timers.delete(tid)
    tfn()
    let drainSteps = 0
    while (appendedBytes.length < 5 && drainSteps++ < 4) burstUpdateEnd()
    assert.deepEqual(appendedBytes, [10, 20, 30, 40, 50])
    assert.equal(burstFallbacks, 0)
    mseBurst.teardown()
  } finally {
    globalThis.window = prevWindow
    globalThis.URL = prevUrl
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  }
})

test('createAudioEngine clears onended & disconnects stopped nodes so old sessions cannot credit new sessions', () => {
  const prevWindow = globalThis.window
  const prevNav = globalThis.navigator
  try {
    const createdNodes = []
    class MockAudioCtx {
      constructor() {
        this.state = 'running'
        this.sampleRate = 48000
        this.currentTime = 1
        this.destination = {}
      }
      createGain() {
        return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} }
      }
      createBuffer(ch, len, rate) {
        return {
          duration: len / rate,
          copyToChannel: () => {}
        }
      }
      createBufferSource() {
        const rec = {
          buffer: null,
          onended: null,
          disconnected: false,
          stopped: false,
          connect: () => {},
          disconnect() {
            this.disconnected = true
          },
          stop() {
            this.stopped = true
            // Simulate a browser queuing onended even if stop() was called (must already be cleared)
            if (typeof this.onended === 'function') this.onended()
          },
          start: () => {}
        }
        createdNodes.push(rec)
        return rec
      }
      resume() {
        return Promise.resolve()
      }
      close() {}
    }
    globalThis.window = { AudioContext: MockAudioCtx }
    Object.defineProperty(globalThis, 'navigator', {
      value: { userActivation: { isActive: false } },
      configurable: true
    })

    let credited = 0
    const engine = createAudioEngine({
      onConsumed: (dur) => {
        credited += dur
      }
    })
    engine.init(48000)
    const pcm = new Float32Array(4800 * 2)
    engine.scheduleChunk({ samples: 4800, rate: 48000, pts: 0, buf: pcm.buffer }, 0, false, false)
    assert.equal(createdNodes.length, 1)
    const oldNode = createdNodes[0]
    const savedOnEnded = oldNode.onended

    // Resetting session must clear onended, disconnect, and stop without crediting
    engine.reset(0)
    assert.equal(oldNode.onended, null)
    assert.equal(oldNode.disconnected, true)
    assert.equal(oldNode.stopped, true)
    assert.equal(credited, 0)

    // Even if a stale queued callback fires later, activeNodes membership prevents crediting
    savedOnEnded()
    assert.equal(credited, 0, 'stale node callback never credits after reset')
    engine.dispose()
  } finally {
    globalThis.window = prevWindow
    Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true })
  }
})

test('createDemoPlayer closes stale VideoFrames, enforces one-way MSE->WebCodecs->SW fallback, and preserves session on bad URL', () => {
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  const prevWorker = globalThis.Worker
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevUrl = globalThis.URL
  try {
    let workerInst = null
    const workerSent = []
    class MockWorker {
      constructor() {
        workerInst = this
      }
      postMessage(msg) {
        workerSent.push(msg)
      }
      terminate() {}
    }
    class FailingMse {
      constructor() {
        this.readyState = 'open'
      }
      static isTypeSupported() {
        return true
      }
      addSourceBuffer() {
        throw new Error('MSE codec rejected')
      }
      addEventListener(ev, fn) {
        if (ev === 'sourceopen') fn()
      }
    }

    globalThis.window = { MediaSource: FailingMse }
    globalThis.document = {
      baseURI: 'https://demo.peartube.app/demo/index.html',
      visibilityState: 'visible'
    }
    globalThis.Worker = MockWorker
    globalThis.requestAnimationFrame = () => 1
    globalThis.cancelAnimationFrame = () => {}
    globalThis.URL = Object.assign(class extends prevUrl {}, {
      createObjectURL: () => 'blob:mock-mse',
      revokeObjectURL: () => {}
    })

    const errors = []
    const states = []
    const video = {
      style: { display: '' },
      buffered: { length: 0 },
      readyState: 0,
      paused: true,
      currentTime: 0,
      playbackRate: 1,
      pause: () => {},
      play: () => Promise.resolve(),
      removeAttribute: () => {},
      load: () => {},
      addEventListener: () => {}
    }
    const blankCanvas = {
      style: { display: '' },
      width: 0,
      height: 0,
      addEventListener: () => {},
      getContext: () => ({
        clearRect: () => {},
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: () => {}
      })
    }

    const player = createDemoPlayer({
      video,
      glCanvas: { ...blankCanvas, getContext: () => null },
      canvas2d: blankCanvas,
      subCanvas: blankCanvas,
      subText: { textContent: '' },
      workerUrl: './local-worker.js',
      wasmUrl: 'https://demo.peartube.app/assets/peartube_web.wasm',
      callbacks: {
        onState: (st) => states.push(st),
        onError: (e) => errors.push(e)
      }
    })

    // 1) Open valid URL, then attempt invalid javascript: URL -> active session must stay open!
    assert.equal(player.openUrl('https://cdn.example.com/movie.mkv'), true)
    assert.equal(player.openUrl('javascript:alert(1)'), false)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /Unsupported URL scheme/)
    assert.equal(states.at(-1).open, true, 'invalid URL did not close active session')

    // 1b) Failed warmup (seq: 0) or unscoped error must NOT close/clear an active session (seq >= 1)
    const beforeWarmupErrLen = workerSent.length
    workerInst.onmessage({ data: { type: 'error', seq: 0, error: 'Warmup fetch failed' } })
    workerInst.onmessage({ data: { type: 'error', error: 'Unscoped worker error' } })
    assert.equal(states.at(-1).open, true, 'seq: 0 warmup error did not close active session')
    assert.equal(
      workerSent.length,
      beforeWarmupErrLen,
      'warmup error sent neither close nor clearLocalFile'
    )
    assert.equal(errors.length, 1, 'warmup error did not surface fatal error over active session')

    // 2) Manifest arrives with MSE + WebCodecs; FailingMse triggers fallbackSw -> WebCodecs
    workerInst.onmessage({
      data: {
        type: 'manifest',
        seq: 1,
        byteLength: 1000,
        webCodecsSupported: true,
        manifest: {
          tier: 'lite',
          container: 'matroska',
          duration: 10,
          mseType: 'video/mp4; codecs="avc1.4d401f"',
          webCodecs: { codec: 'avc1.4d401f', width: 320, height: 240 },
          tracks: [{ stream: 0, kind: 'video', codec: 'h264', width: 320, height: 240 }],
          defaultVideo: 0,
          defaultAudio: -1
        }
      }
    })
    const seekAfterMseFail = workerSent.find((m) => m.cmd === 'seek')
    assert.ok(seekAfterMseFail, 'MSE failure issued fallback seek')
    assert.equal(seekAfterMseFail.useMse, false)
    assert.equal(seekAfterMseFail.allowWebCodecs, true)

    // 3) Stale VideoFrame from old seq=1 arrives -> MUST be closed and releaseHwFrame posted!
    let staleClosed = false
    workerInst.onmessage({
      data: {
        type: 'videoFrame',
        seq: 1,
        pts: 0.1,
        hwFrame: {
          close() {
            staleClosed = true
          }
        }
      }
    })
    assert.equal(staleClosed, true, 'stale VideoFrame was closed immediately')
    assert.ok(
      workerSent.some((m) => m.cmd === 'releaseHwFrame' && m.seq === 1),
      'worker credit released for stale VideoFrame'
    )

    // 4) WebCodecs now fails -> one-way fallback must keep useMse=false and advance to SW decode!
    workerInst.onmessage({ data: { type: 'webCodecsError', seq: seekAfterMseFail.seq } })
    const seeks = workerSent.filter((m) => m.cmd === 'seek')
    const swSeek = seeks.at(-1)
    assert.equal(swSeek.useMse, false, 'one-way fallback never re-enters failed MSE')
    assert.equal(swSeek.allowWebCodecs, false, 'advances cleanly to SW decode')

    // 5) Fatal worker error routes through close() + clearLocalFile before surfacing error
    const beforeErrLen = workerSent.length
    workerInst.onmessage({ data: { type: 'error', seq: swSeek.seq, error: 'Corrupt stream' } })
    const afterErrCmds = workerSent.slice(beforeErrLen).map((m) => m.cmd)
    assert.deepEqual(afterErrCmds.slice(0, 2), ['close', 'clearLocalFile'])
    assert.equal(states.at(-1).open, false, 'fatal worker error closed session cleanly')

    // 6) openFile hot-swap sends close + clearLocalFile BEFORE setLocalFile + open
    player.openFile({ name: 'a.mkv', size: 10, slice: () => ({}) })
    const mark = workerSent.length
    player.openFile({ name: 'b.mkv', size: 10, slice: () => ({}) })
    const swapCmds = workerSent.slice(mark).map((m) => m.cmd)
    assert.deepEqual(swapCmds, ['close', 'clearLocalFile', 'setLocalFile', 'open'])

    player.dispose()
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDoc
    globalThis.Worker = prevWorker
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    globalThis.URL = prevUrl
  }
})

test('createDemoPlayer handles fatal draw fault inside tick() without null-session crash', () => {
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  const prevWorker = globalThis.Worker
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  try {
    let workerInst = null
    const workerSent = []
    let rafCb = null
    class MockWorker {
      constructor() {
        workerInst = this
      }
      postMessage(msg) {
        workerSent.push(msg)
      }
      terminate() {}
    }
    globalThis.window = {}
    globalThis.document = {
      baseURI: 'https://demo.peartube.app/demo/index.html',
      visibilityState: 'visible'
    }
    globalThis.Worker = MockWorker
    globalThis.requestAnimationFrame = (cb) => {
      rafCb = cb
      return 1
    }
    globalThis.cancelAnimationFrame = () => {}

    let drawCalls = 0
    const errors = []
    const states = []
    const video = {
      style: { display: '' },
      buffered: { length: 0 },
      readyState: 0,
      paused: true,
      currentTime: 0,
      playbackRate: 1,
      pause: () => {},
      play: () => Promise.resolve(),
      removeAttribute: () => {},
      load: () => {},
      addEventListener: () => {}
    }
    const canvas2d = {
      style: { display: '' },
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage() {
          drawCalls++
          if (drawCalls >= 2) throw new Error('Simulated canvas draw fault in tick')
        },
        clearRect: () => {}
      })
    }
    const blankCanvas = {
      style: { display: '' },
      width: 0,
      height: 0,
      addEventListener: () => {},
      getContext: () => ({ clearRect: () => {} })
    }

    const player = createDemoPlayer({
      video,
      glCanvas: { ...blankCanvas, getContext: () => null },
      canvas2d,
      subCanvas: blankCanvas,
      subText: { textContent: '' },
      workerUrl: './local-worker.js',
      wasmUrl: 'https://demo.peartube.app/assets/peartube_web.wasm',
      callbacks: {
        onState: (st) => states.push(st),
        onError: (e) => errors.push(e)
      }
    })

    player.openFile({ name: 'clip.mkv', size: 100, slice: () => ({}) })
    workerInst.onmessage({
      data: {
        type: 'manifest',
        seq: 1,
        byteLength: 100,
        webCodecsSupported: true,
        manifest: {
          tier: 'lite',
          container: 'matroska',
          duration: 10,
          mseType: null,
          webCodecs: { codec: 'avc1.4d401f', width: 16, height: 16 },
          tracks: [{ stream: 0, kind: 'video', codec: 'h264', width: 16, height: 16 }],
          defaultVideo: 0,
          defaultAudio: -1
        }
      }
    })

    let closed = 0
    // Initial push draws frame 0 (succeeds) and primes the session
    workerInst.onmessage({
      data: {
        type: 'videoFrame',
        seq: 1,
        pts: 0.0,
        w: 16,
        h: 16,
        hwFrame: {
          displayWidth: 16,
          displayHeight: 16,
          close() {
            closed++
          }
        }
      }
    })
    assert.equal(states.at(-1).primed, true)

    // Now invoke tick() -> videoQueue.step() draws frame 0 a second time -> throws -> closes s synchronously!
    assert.doesNotThrow(() => rafCb(), 'tick() must return cleanly after fatal render close()')
    assert.equal(closed, 1, 'VideoFrame was closed on draw fault inside tick()')
    assert.equal(states.at(-1).open, false, 'session closed cleanly after tick draw fault')
    assert.equal(errors.length, 1)
    assert.match(errors[0], /Video render error/)
    assert.ok(
      workerSent.some((m) => m.cmd === 'releaseHwFrame' && m.seq === 1),
      'worker decoder credit released after tick draw fault'
    )

    player.dispose()
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDoc
    globalThis.Worker = prevWorker
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})
