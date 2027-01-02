import test from 'node:test'
import assert from 'node:assert/strict'
import { formatTrackOption, validateMediaUrl } from '../web/demo/format.js'
import { createVideoQueue } from '../web/demo/video-queue.js'
import { createVideoRenderer, yuv420pToRgba } from '../web/demo/gl-renderer.js'
import { createMseBridge } from '../web/demo/mse-bridge.js'
import { createAudioEngine } from '../web/demo/audio-engine.js'
import { createDemoPlayer } from '../web/demo/player-session.js'

function withRestoredGlobals(keys, fn) {
  const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
  try {
    return fn()
  } finally {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, k, desc)
      else delete globalThis[k]
    }
  }
}

function makeMockVideo() {
  return {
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
}

function makeBlankCanvas(ctxOverrides = {}) {
  return {
    style: { display: '' },
    width: 0,
    height: 0,
    addEventListener: () => {},
    getContext: () => ({
      clearRect: () => {},
      createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => {},
      ...ctxOverrides
    })
  }
}

function setupDemoPlayerHarness({ windowVal = {}, canvas2d = null, onRaf = null } = {}) {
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
  globalThis.window = windowVal
  globalThis.document = {
    baseURI: 'https://demo.peartube.app/demo/index.html',
    visibilityState: 'visible'
  }
  globalThis.Worker = MockWorker
  globalThis.requestAnimationFrame = (cb) => {
    onRaf?.(cb)
    return 1
  }
  globalThis.cancelAnimationFrame = () => {}

  const errors = []
  const states = []
  const blank = makeBlankCanvas()
  const player = createDemoPlayer({
    video: makeMockVideo(),
    glCanvas: { ...blank, getContext: () => null },
    canvas2d: canvas2d || blank,
    subCanvas: blank,
    subText: { textContent: '' },
    workerUrl: './local-worker.js',
    wasmUrl: 'https://demo.peartube.app/assets/peartube_web.wasm',
    callbacks: {
      onState: (st) => states.push(st),
      onError: (e) => errors.push(e)
    }
  })
  return { player, workerSent, errors, states, getWorker: () => workerInst }
}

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
  const yuvWhite = new Uint8Array([235, 235, 235, 235, 128, 128])
  const rgba = new Uint8ClampedArray(2 * 2 * 4)
  assert.equal(yuv420pToRgba({ src: yuvWhite, width: 2, height: 2, matrix: 0, dst: rgba }), true)
  assert.deepEqual([...rgba.slice(0, 4)], [255, 255, 255, 255])

  const yuvBlack = new Uint8Array([16, 16, 16, 16, 128, 128])
  assert.equal(yuv420pToRgba({ src: yuvBlack, width: 2, height: 2, matrix: 1, dst: rgba }), true)
  assert.deepEqual([...rgba.slice(0, 4)], [0, 0, 0, 255])

  const listeners = new Map()
  let glLost = true
  let glInitCount = 0
  const noop = () => {}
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
      shaderSource: noop,
      compileShader: noop,
      getShaderParameter: () => true,
      getShaderPrecisionFormat: () => ({ precision: 23 }),
      createProgram: () => ({}),
      attachShader: noop,
      linkProgram: noop,
      getProgramParameter: () => true,
      useProgram: noop,
      createBuffer: () => ({}),
      bindBuffer: noop,
      bufferData: noop,
      getAttribLocation: () => 0,
      enableVertexAttribArray: noop,
      vertexAttribPointer: noop,
      pixelStorei: noop,
      activeTexture: noop,
      createTexture: () => ({}),
      bindTexture: noop,
      texParameteri: noop,
      getUniformLocation: () => ({}),
      uniform1i: noop,
      uniform4f: noop,
      viewport: noop,
      texImage2D: noop,
      texSubImage2D: noop,
      drawArrays: noop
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
  const canvas2d = makeBlankCanvas({
    putImageData: (img) => {
      putCalls++
      lastImgData = img
    }
  })

  const renderer = createVideoRenderer(glCanvas, canvas2d)
  const pooledBuf = new ArrayBuffer(128)
  new Uint8Array(pooledBuf, 0, 6).set(yuvWhite)
  renderer.draw({ w: 2, h: 2, yuv: true, buf: pooledBuf, byteLen: 6 }, null, null)
  assert.equal(putCalls, 1, 'fell back to 2D canvas while WebGL context was lost')
  assert.equal(canvas2d.style.display, 'block')
  assert.deepEqual([...lastImgData.data.slice(0, 4)], [255, 255, 255, 255])

  glLost = false
  listeners.get('webglcontextrestored')()
  renderer.draw({ w: 2, h: 2, yuv: true, buf: pooledBuf, byteLen: 6 }, null, null)
  assert.equal(glCanvas.style.display, 'block')
  assert.ok(glInitCount >= 2, 'reinitialized WebGL after context restore')
})

test('createMseBridge keeps single head buffer, bounds QuotaExceededError retries, and triggers fallback', () => {
  const prevUrl = globalThis.URL
  withRestoredGlobals(['window', 'URL', 'setTimeout', 'clearTimeout'], () => {
    const timers = new Map()
    let nextTimerId = 1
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

    const video = makeMockVideo()
    const setupOpts = {
      startAt: 0,
      mime: 'video/mp4; codecs="avc1.4d401f"',
      duration: 60,
      isPrimed: () => true,
      getNow: () => 10
    }
    const mse = createMseBridge({
      video,
      onFallback: () => {
        fallbackCount++
      }
    })
    mse.setup(setupOpts)
    sourceOpenCb()
    mse.enqueue(new ArrayBuffer(16), 0)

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
    mseBurst.setup(setupOpts)
    sourceOpenCb()
    for (const sz of [10, 20, 30, 40, 50]) mseBurst.enqueue(new ArrayBuffer(sz), 0)
    assert.equal(burstAppends, 1, 'burst enqueues did not bypass armed retry timer')
    assert.equal(burstFallbacks, 0, 'retry budget preserved during burst')
    assert.equal(timers.size, 1, 'single retry timer armed')

    transientFail = false
    const [tid, tfn] = timers.entries().next().value
    timers.delete(tid)
    tfn()
    let drainSteps = 0
    while (appendedBytes.length < 5 && drainSteps++ < 4) burstUpdateEnd()
    assert.deepEqual(appendedBytes, [10, 20, 30, 40, 50])
    assert.equal(burstFallbacks, 0)
    mseBurst.teardown()
  })
})

test('createAudioEngine clears onended & disconnects stopped nodes so old sessions cannot credit new sessions', () => {
  withRestoredGlobals(['window', 'navigator'], () => {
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
        return { duration: len / rate, copyToChannel: () => {} }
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

    engine.reset(0)
    assert.equal(oldNode.onended, null)
    assert.equal(oldNode.disconnected, true)
    assert.equal(oldNode.stopped, true)
    assert.equal(credited, 0)

    savedOnEnded()
    assert.equal(credited, 0, 'stale node callback never credits after reset')
    engine.dispose()
  })
})

test('createDemoPlayer closes stale VideoFrames, enforces one-way MSE->WebCodecs->SW fallback, and preserves session on bad URL', () => {
  const prevUrl = globalThis.URL
  withRestoredGlobals(
    ['window', 'document', 'Worker', 'requestAnimationFrame', 'cancelAnimationFrame', 'URL'],
    () => {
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
      globalThis.URL = Object.assign(class extends prevUrl {}, {
        createObjectURL: () => 'blob:mock-mse',
        revokeObjectURL: () => {}
      })
      const { player, workerSent, errors, states, getWorker } = setupDemoPlayerHarness({
        windowVal: { MediaSource: FailingMse }
      })

      assert.equal(player.openUrl('https://cdn.example.com/movie.mkv'), true)
      assert.equal(player.openUrl('javascript:alert(1)'), false)
      assert.equal(errors.length, 1)
      assert.match(errors[0], /Unsupported URL scheme/)
      assert.equal(states.at(-1).open, true, 'invalid URL did not close active session')

      const workerInst = getWorker()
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

      workerInst.onmessage({ data: { type: 'webCodecsError', seq: seekAfterMseFail.seq } })
      const seeks = workerSent.filter((m) => m.cmd === 'seek')
      const swSeek = seeks.at(-1)
      assert.equal(swSeek.useMse, false, 'one-way fallback never re-enters failed MSE')
      assert.equal(swSeek.allowWebCodecs, false, 'advances cleanly to SW decode')

      const beforeErrLen = workerSent.length
      workerInst.onmessage({ data: { type: 'error', seq: swSeek.seq, error: 'Corrupt stream' } })
      const afterErrCmds = workerSent.slice(beforeErrLen).map((m) => m.cmd)
      assert.deepEqual(afterErrCmds.slice(0, 2), ['close', 'clearLocalFile'])
      assert.equal(states.at(-1).open, false, 'fatal worker error closed session cleanly')

      player.openFile({ name: 'a.mkv', size: 10, slice: () => ({}) })
      const mark = workerSent.length
      player.openFile({ name: 'b.mkv', size: 10, slice: () => ({}) })
      const swapCmds = workerSent.slice(mark).map((m) => m.cmd)
      assert.deepEqual(swapCmds, ['close', 'clearLocalFile', 'setLocalFile', 'open'])

      player.dispose()
    }
  )
})

test('createDemoPlayer handles fatal draw fault inside tick() without null-session crash', () => {
  withRestoredGlobals(
    ['window', 'document', 'Worker', 'requestAnimationFrame', 'cancelAnimationFrame'],
    () => {
      let rafCb = null
      let drawCalls = 0
      const canvas2d = makeBlankCanvas({
        drawImage() {
          drawCalls++
          if (drawCalls >= 2) throw new Error('Simulated canvas draw fault in tick')
        }
      })
      const { player, workerSent, errors, states, getWorker } = setupDemoPlayerHarness({
        canvas2d,
        onRaf: (cb) => {
          rafCb = cb
        }
      })

      player.openFile({ name: 'clip.mkv', size: 100, slice: () => ({}) })
      const workerInst = getWorker()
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
    }
  )
})
