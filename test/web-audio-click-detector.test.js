import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { page } from '../src/ui.js'

function getMainScript() {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  const main = scripts.find((s) => s.includes('function scheduleAudioChunk ('))
  assert.ok(main, 'found inline script containing scheduleAudioChunk')
  return main
}

function sliceBetween(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker)
  assert.ok(s >= 0, `start marker not found: ${startMarker}`)
  const e = src.indexOf(endMarker, s)
  assert.ok(e > s, `end marker not found: ${endMarker}`)
  return src.slice(s, e)
}

function createAudioParam(initialValue = 1) {
  const events = [{ kind: 'set', time: 0, value: initialValue }]
  const param = {
    get value() {
      return param._lastVal
    },
    set value(v) {
      param._lastVal = v
      events.length = 0
      events.push({ kind: 'set', time: 0, value: v })
    },
    _lastVal: initialValue,
    cancelScheduledValues(t) {
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i].time >= t) events.splice(i, 1)
      }
    },
    setValueAtTime(v, t) {
      param._lastVal = v
      events.push({ kind: 'set', time: t, value: v })
    },
    linearRampToValueAtTime(v, t) {
      param._lastVal = v
      events.push({ kind: 'linear', time: t, value: v })
    },
    setTargetAtTime(target, startTime, tc) {
      param._lastVal = target
      events.push({ kind: 'target', time: startTime, value: target, tc })
    },
    evalAt(t) {
      let val = initialValue
      let prevTime = 0
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]
        if (ev.kind === 'set') {
          if (t < ev.time) return val
          val = ev.value
          prevTime = ev.time
        } else if (ev.kind === 'linear') {
          if (t < ev.time) {
            const span = Math.max(1e-9, ev.time - prevTime)
            const frac = Math.max(0, Math.min(1, (t - prevTime) / span))
            return val + (ev.value - val) * frac
          }
          val = ev.value
          prevTime = ev.time
        } else if (ev.kind === 'target') {
          if (t < ev.time) return val
          const nextEv = events[i + 1]
          const evalEnd = nextEv && t >= nextEv.time ? nextEv.time : t
          const dt = Math.max(0, evalEnd - ev.time)
          val = ev.value + (val - ev.value) * Math.exp(-dt / Math.max(1e-6, ev.tc))
          prevTime = evalEnd
          if (evalEnd === t) return val
        }
      }
      return val
    }
  }
  return param
}

function createOfflineAudioHarness({ sampleRate = 48000, initialState = 'running' } = {}) {
  let currentFrame = 0
  let wallMs = 0
  let nextTimerId = 1
  const timers = new Map()
  const activeSources = []
  const outputL = []
  const outputR = []

  const scheduleTimer = (fn, ms) => {
    const id = nextTimerId++
    timers.set(id, { at: wallMs + Math.max(0, Number(ms) || 0), fn })
    return id
  }
  const cancelTimer = (id) => {
    timers.delete(id)
  }

  const flushDueTimers = () => {
    while (true) {
      let soonest = null
      for (const [id, t] of timers.entries()) {
        if (t.at <= wallMs && (!soonest || t.at < soonest.at)) {
          soonest = { id, ...t }
        }
      }
      if (!soonest) break
      timers.delete(soonest.id)
      soonest.fn()
    }
  }

  const ctx = {
    sampleRate,
    state: initialState,
    onstatechange: null,
    destination: { _isDest: true },
    get currentTime() {
      return currentFrame / sampleRate
    },
    createGain() {
      const node = {
        gain: createAudioParam(1),
        _dest: null,
        connect(dest) {
          node._dest = dest
        },
        disconnect() {
          node._dest = null
        }
      }
      return node
    },
    createBuffer(channels, length, rate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length))
      return {
        numberOfChannels: channels,
        length,
        sampleRate: rate,
        duration: length / rate,
        copyToChannel(src, ch) {
          data[ch].set(src)
        },
        getChannelData(ch) {
          return data[ch]
        }
      }
    },
    createBufferSource() {
      const src = {
        buffer: null,
        onended: null,
        _dest: null,
        _started: false,
        _ended: false,
        _startTime: 0,
        _offset: 0,
        _stopTime: Infinity,
        connect(dest) {
          src._dest = dest
        },
        disconnect() {
          src._dest = null
        },
        start(when = 0, offset = 0) {
          src._started = true
          src._startTime = Math.max(when, ctx.currentTime)
          src._offset = offset
          const dur = src.buffer ? Math.max(0, src.buffer.duration - offset) : 0
          src._stopTime = Math.min(src._stopTime, src._startTime + dur)
          activeSources.push(src)
        },
        stop(when) {
          const t = typeof when === 'number' ? when : ctx.currentTime
          src._stopTime = Math.min(src._stopTime, t)
        }
      }
      return src
    },
    suspend() {
      ctx.state = 'suspended'
      return Promise.resolve()
    },
    resume() {
      ctx.state = 'running'
      ctx.onstatechange?.()
      return Promise.resolve()
    },
    close() {
      ctx.state = 'closed'
      return Promise.resolve()
    }
  }

  const computeChainGain = (dest, t) => {
    let g = 1
    let cur = dest
    while (cur && !cur._isDest) {
      if (cur.gain) g *= cur.gain.evalAt(t)
      cur = cur._dest
    }
    return cur && cur._isDest ? g : 0
  }

  const renderFrames = (count) => {
    for (let i = 0; i < count; i++) {
      const t = currentFrame / sampleRate
      let l = 0
      let r = 0
      for (let sIdx = activeSources.length - 1; sIdx >= 0; sIdx--) {
        const s = activeSources[sIdx]
        if (t >= s._stopTime - 1e-9) {
          activeSources.splice(sIdx, 1)
          if (!s._ended) {
            s._ended = true
            s.onended?.()
          }
          continue
        }
        if (t < s._startTime - 1e-9 || !s.buffer || !s._dest) continue
        const gain = computeChainGain(s._dest, t)
        if (gain === 0) continue
        const pos = (t - s._startTime) * s.buffer.sampleRate + s._offset * s.buffer.sampleRate
        const idx = Math.floor(pos + 1e-6)
        if (idx >= 0 && idx < s.buffer.length) {
          l += s.buffer.getChannelData(0)[idx] * gain
          r += s.buffer.getChannelData(1)[idx] * gain
        }
      }
      outputL.push(l)
      outputR.push(r)
      currentFrame++
    }
  }

  const advanceMs = (ms) => {
    const endWall = wallMs + ms
    while (wallMs < endWall - 1e-6) {
      let nextStepMs = endWall
      for (const t of timers.values()) {
        if (t.at > wallMs && t.at < nextStepMs) nextStepMs = t.at
      }
      const deltaMs = nextStepMs - wallMs
      wallMs = nextStepMs
      if (ctx.state === 'running') {
        const targetFrame = currentFrame + Math.round((deltaMs / 1000) * sampleRate)
        renderFrames(Math.max(0, targetFrame - currentFrame))
      }
      flushDueTimers()
    }
  }

  return {
    ctx,
    outputL,
    outputR,
    getWallMs: () => wallMs,
    setTimeout: scheduleTimer,
    clearTimeout: cancelTimer,
    advanceMs,
    renderFrames,
    flushDueTimers
  }
}

function createRealAudioPlayer({
  sampleRate = 48000,
  initialState = 'running',
  useMse = true
} = {}) {
  const script = getMainScript()
  const helpersSrc = sliceBetween(
    script,
    'function createAudioContext',
    'let primedAudioCtx = null'
  )
  const schedSrc = sliceBetween(
    script,
    '  function bindAudioContextEvents (ctx)',
    '  function pendingAudioSec ()'
  )
  const seekSrc = sliceBetween(
    script,
    '  function canInstantInBufferSeek (targetSecs)',
    '  function reuseOrSetupMse (startAt)'
  )

  const harness = createOfflineAudioHarness({ sampleRate, initialState })
  const gainNode = harness.ctx.createGain()
  gainNode.gain.value = 1
  gainNode.connect(harness.ctx.destination)

  const recycled = []
  let unlockShown = false
  const video = {
    currentTime: 0,
    paused: false,
    play() {
      video.paused = false
      return Promise.resolve()
    },
    pause() {
      video.paused = true
    }
  }
  const p = {
    audioCtx: harness.ctx,
    gainNode,
    audioGenGain: null,
    audioFadeGen: 0,
    audioResampler: null,
    audioCreatedAt: 0,
    audioRateChecked: false,
    audioUnlockTimer: 0,
    pendingAudio: [],
    audioNodes: [],
    audioRing: [],
    lastAudioPts: 0,
    nextAudioFrame: 0,
    nextAudioCtxTime: 0,
    audioBaseMedia: 0,
    audioBaseCtx: 0,
    audioStarted: false,
    audioStream: 1,
    freeBaseMedia: 0,
    freeBasePerf: 0,
    consumedAudioSec: 0,
    primed: true,
    paused: false,
    rebuffering: false,
    useMse,
    pendingClearAll: false,
    ms: { readyState: 'open' },
    sb: {
      updating: false,
      buffered: { length: 1, start: () => 0, end: () => 600 }
    }
  }

  const ctx = vm.createContext({
    p,
    player: p,
    video,
    navigator: { userActivation: { isActive: false } },
    worker: {
      postMessage(msg) {
        if (msg.cmd === 'recycleAudio') recycled.push(msg.buf)
      }
    },
    performance: { now: () => harness.getWallMs() },
    setTimeout: harness.setTimeout,
    clearTimeout: harness.clearTimeout,
    Math,
    Float32Array,
    ArrayBuffer,
    makeAudio: () => ({ audioCtx: harness.ctx, gainNode }),
    currentMediaTime: () => p.freeBaseMedia,
    syncWorkerClock: () => {},
    hideStatus: () => {},
    showAudioUnlockPrompt: () => {
      unlockShown = true
    },
    hideAudioUnlockPrompt: () => {
      unlockShown = false
    }
  })
  assert.ok(
    helpersSrc.includes('function createAudioResampler'),
    'src/ui.js must define stateful continuous createAudioResampler'
  )
  vm.runInContext(
    `${helpersSrc}\np.audioResampler = createAudioResampler()\n${schedSrc}\n${seekSrc}`,
    ctx
  )
  assert.equal(
    typeof ctx.rampAndSuspendAudio,
    'function',
    'src/ui.js must define rampAndSuspendAudio'
  )
  assert.equal(
    typeof ctx.resumeAndRampAudio,
    'function',
    'src/ui.js must define resumeAndRampAudio'
  )
  return { harness, p, ctx, recycled, isUnlockShown: () => unlockShown }
}

function makeSineChunk({ freq = 440, rate = 48000, samples = 1536, startSample = 0, amp = 0.9 }) {
  const f32 = new Float32Array(samples * 2)
  const w = (2 * Math.PI * freq) / rate
  for (let i = 0; i < samples; i++) {
    const v = amp * Math.sin(w * (startSample + i))
    f32[i] = v
    f32[samples + i] = v
  }
  return {
    pts: startSample / rate,
    rate,
    samples,
    buf: f32.buffer
  }
}

function maxAbs(arr, start = 0, end = arr.length) {
  let peak = 0
  for (let i = Math.max(0, start); i < end; i++) {
    const a = Math.abs(arr[i])
    if (a > peak) peak = a
  }
  return peak
}

function maxFirstDiff(arr, start = 1, end = arr.length) {
  let worst = 0
  for (let i = Math.max(1, start); i < end; i++) {
    const d = Math.abs(arr[i] - arr[i - 1])
    if (d > worst) worst = d
  }
  return worst
}

function maxSecondDiff(arr, start = 2, end = arr.length) {
  let worst = 0
  for (let i = Math.max(2, start); i < end; i++) {
    const d = Math.abs(arr[i] - 2 * arr[i - 1] + arr[i - 2])
    if (d > worst) worst = d
  }
  return worst
}

test('zero silent gaps under startup prime stress (chunk 1 = 32 ms, chunk 2 arrives 45 ms later)', () => {
  const { harness, ctx } = createRealAudioPlayer({ sampleRate: 48000 })
  const samples = 1536 // 32 ms at 48 kHz

  // Chunk 1 scheduled at t = 0 (starts at 35 ms, ends at 67 ms).
  ctx.scheduleAudioChunk(makeSineChunk({ rate: 48000, samples, startSample: 0 }))
  // Advance 45 ms -> nowCtx = 0.045; nextAudioCtxTime = 0.067 > nowCtx + 0.002.
  harness.advanceMs(45)
  ctx.scheduleAudioChunk(makeSineChunk({ rate: 48000, samples, startSample: samples }))
  // Advance another 40 ms -> nowCtx = 0.085; nextAudioCtxTime = 0.099 (14 ms ahead: old nowCtx+0.02 clamp popped here!).
  harness.advanceMs(40)
  ctx.scheduleAudioChunk(makeSineChunk({ rate: 48000, samples, startSample: samples * 2 }))
  // Advance past chunk 1->2 and 2->3 joins, staying inside the scheduled 3-chunk span [0.035..0.131s].
  harness.advanceMs(42)

  const maxDy = maxFirstDiff(harness.outputL, 1, Math.round(0.128 * 48000))
  assert.ok(
    maxDy < 0.08,
    `expected click-free startup prime continuation (max |y[n]-y[n-1]| < 0.08), got ${maxDy.toFixed(5)}`
  )
  // Verify audio stayed continuous across chunk 1->2 and 2->3 joins (no zero-run gap).
  const startIdx = Math.round(0.04 * 48000)
  const endIdx = Math.round(0.125 * 48000)
  let maxZeroRun = 0
  let curZeroRun = 0
  for (let i = startIdx; i < endIdx; i++) {
    if (Math.abs(harness.outputL[i]) < 1e-6) {
      curZeroRun++
      if (curZeroRun > maxZeroRun) maxZeroRun = curZeroRun
    } else {
      curZeroRun = 0
    }
  }
  assert.ok(
    maxZeroRun <= 2,
    `expected zero silence gaps between chunks, got ${maxZeroRun} zero samples`
  )
})

test('zero single-sample gaps or double-amplitude overlaps across 10,000 AC-3 (1536) and Opus (960) chunks', () => {
  for (const [codec, frameLen] of [
    ['AC-3', 1536],
    ['Opus', 960]
  ]) {
    const { harness, p, ctx } = createRealAudioPlayer({ sampleRate: 48000, useMse: false })
    const totalChunks = 10000
    const firstChunk = makeSineChunk({ rate: 48000, samples: frameLen, startSample: 0, amp: 0.9 })
    ctx.scheduleAudioChunk(firstChunk)
    const baseFrame = p.nextAudioFrame - frameLen
    let prevEndFrame = p.nextAudioFrame

    for (let c = 1; c < totalChunks; c++) {
      const m = makeSineChunk({
        rate: 48000,
        samples: frameLen,
        startSample: c * frameLen,
        amp: 0.9
      })
      ctx.scheduleAudioChunk(m)
      assert.equal(
        p.nextAudioFrame - prevEndFrame,
        frameLen,
        `${codec} chunk ${c}: exact integer frame increment`
      )
      const rec = p.audioNodes[p.audioNodes.length - 1]
      assert.equal(
        Math.round(rec.startCtx * 48000),
        prevEndFrame,
        `${codec} chunk ${c}: exact sample-contiguous startCtx`
      )
      prevEndFrame = p.nextAudioFrame
      // Periodically render a window of chunks and verify waveform continuity & no double-amplitude overlap.
      if (c === 12 || c === totalChunks - 1) {
        const beforeLen = harness.outputL.length
        harness.advanceMs((frameLen * 10 * 1000) / 48000)
        const sliceDy = maxFirstDiff(harness.outputL, beforeLen + 1, harness.outputL.length)
        assert.ok(sliceDy < 0.08, `${codec} window at chunk ${c}: max |dy|=${sliceDy.toFixed(5)}`)
        const peak = maxAbs(harness.outputL, beforeLen, harness.outputL.length)
        assert.ok(
          peak <= 0.905,
          `${codec} window at chunk ${c}: no overlap peak (${peak.toFixed(4)})`
        )
      } else if (p.audioNodes.length > 64) {
        p.audioNodes.splice(0, 32)
      }
    }
    assert.equal(
      p.nextAudioFrame,
      baseFrame + totalChunks * frameLen,
      `${codec}: exact integer sample counter after 10,000 chunks`
    )
  }
})

test('zero chunk-edge clicks when resampling 44.1 kHz and 192 kHz sine waves into 48 kHz AudioContext', () => {
  for (const [srcRate, chunkSamples] of [
    [44100, 1024],
    [192000, 4096]
  ]) {
    const { harness, ctx } = createRealAudioPlayer({ sampleRate: 48000, useMse: false })
    const numChunks = 24
    for (let c = 0; c < numChunks; c++) {
      ctx.scheduleAudioChunk(
        makeSineChunk({
          freq: 440,
          rate: srcRate,
          samples: chunkSamples,
          startSample: c * chunkSamples
        })
      )
    }
    const totalMs = Math.ceil(((numChunks * chunkSamples) / srcRate) * 1000) + 50
    harness.advanceMs(totalMs)

    // Measure after initial 35 ms start + 4 ms fade-in settles, up to just before final buffer ends.
    const startIdx = Math.round(0.045 * 48000)
    const endIdx = Math.round((0.035 + (numChunks * chunkSamples) / srcRate - 0.01) * 48000)
    const maxD2 = maxSecondDiff(harness.outputL, startIdx, endIdx)
    const maxD2R = maxSecondDiff(harness.outputR, startIdx, endIdx)
    assert.ok(
      maxD2 < 0.02 && maxD2R < 0.02,
      `${srcRate} Hz -> 48 kHz: expected smooth chunk joins (max |d2y| < 0.02), got L=${maxD2.toFixed(5)} R=${maxD2R.toFixed(5)}`
    )
  }
})

test('smooth gain ramps on pause/resume, rebuffer enter/exit, and instant in-buffer seek mid-sine-peak', () => {
  const { harness, p, ctx } = createRealAudioPlayer({ sampleRate: 48000, useMse: true })
  const samples = 2400 // 50 ms per chunk
  // Pre-schedule 120 chunks (6 seconds) of continuous 440 Hz sine wave.
  for (let c = 0; c < 120; c++) {
    ctx.scheduleAudioChunk(
      makeSineChunk({ freq: 440, rate: 48000, samples, startSample: c * samples })
    )
  }

  // Advance into steady playback right onto a sine peak (~0.2505 s).
  harness.advanceMs(250)
  // 1. Pause ramp-down + suspend + resume ramp-up
  ctx.rampAndSuspendAudio(p)
  harness.advanceMs(12)
  assert.equal(harness.ctx.state, 'suspended', 'audioCtx suspends after 6 ms ramp-down')
  ctx.resumeAndRampAudio(p, 1)
  harness.advanceMs(30)
  assert.equal(harness.ctx.state, 'running', 'audioCtx resumes smoothly')

  // 2. Rebuffer enter + exit mid-sine
  ctx.rampAndSuspendAudio(p)
  harness.advanceMs(12)
  ctx.resumeAndRampAudio(p, 1)
  harness.advanceMs(30)

  // 3. Instant in-buffer seek mid-sine-peak jumping to an opposite-phase sine peak (1.5011 s)
  const targetSecs = 1.501136 // odd quarter-cycle at 440 Hz (near negative peak!)
  p.freeBaseMedia = 0.35
  const ok = ctx.tryInstantInBufferSeek(targetSecs)
  assert.equal(ok, true, 'tryInstantInBufferSeek succeeded')
  harness.advanceMs(80)

  const maxDy = maxFirstDiff(harness.outputL)
  assert.ok(
    maxDy < 0.08,
    `expected click-free pause/resume/rebuffer/in-buffer-seek transitions (max |dy| < 0.08), got ${maxDy.toFixed(5)}`
  )
})

test('cold-start suspended AudioContext defers chunks instead of dropping them and flushes on running', () => {
  const { harness, p, ctx, recycled } = createRealAudioPlayer({
    sampleRate: 48000,
    initialState: 'suspended',
    useMse: false
  })
  // Override resume() to simulate async browser unlock settling 80 ms later.
  let resolveResume = null
  harness.ctx.resume = () =>
    new Promise((resolve) => {
      resolveResume = () => {
        harness.ctx.state = 'running'
        harness.ctx.onstatechange?.()
        resolve()
      }
    })

  const samples = 1536
  for (let c = 0; c < 4; c++) {
    ctx.scheduleAudioChunk(makeSineChunk({ rate: 48000, samples, startSample: c * samples }))
    harness.advanceMs(20)
  }

  assert.equal(p.pendingAudio.length, 4, 'all 4 cold-start chunks deferred in pendingAudio')
  assert.equal(p.audioNodes.length, 0, 'no chunks dropped or scheduled while suspended')
  assert.equal(recycled.length, 0, 'deferred chunk buffers were not prematurely recycled')

  // Browser unlocks AudioContext at 80 ms -> onstatechange flushes all 4 deferred chunks seamlessly.
  resolveResume()
  assert.equal(p.pendingAudio.length, 0, 'pendingAudio flushed completely on running')
  assert.equal(p.audioNodes.length, 4, 'all 4 deferred chunks scheduled')

  // Render across all 4 chunks ([0.035..0.163s]), staying inside the scheduled audio span.
  harness.advanceMs(158)
  const maxDy = maxFirstDiff(harness.outputL, 1, Math.round(0.158 * 48000))
  assert.ok(
    maxDy < 0.08,
    `expected click-free playback after cold-start flush (max |dy| < 0.08), got ${maxDy.toFixed(5)}`
  )
})

test('true underrun recovery applies 4 ms raised-cosine fade-in without clicking', () => {
  const { harness, ctx } = createRealAudioPlayer({ sampleRate: 48000, useMse: false })
  const samples = 1536 // 32 ms
  ctx.scheduleAudioChunk(makeSineChunk({ freq: 440, rate: 48000, samples, startSample: 0 }))
  // Advance 120 ms -> chunk 1 has long finished (true underrun).
  harness.advanceMs(120)
  const recoveryStart = harness.outputL.length
  // Chunk 2 begins right at a peak of the 440 Hz sine wave (~quarter cycle).
  const peakOffset = Math.round(48000 / (440 * 4))
  ctx.scheduleAudioChunk(
    makeSineChunk({ freq: 440, rate: 48000, samples, startSample: peakOffset })
  )
  harness.advanceMs(60)
  const recoveryDy = maxFirstDiff(
    harness.outputL,
    recoveryStart + 1,
    recoveryStart + Math.round(0.058 * 48000)
  )
  assert.ok(
    recoveryDy < 0.08,
    `expected smooth 4 ms fade-in on underrun recovery (max |dy| < 0.08), got ${recoveryDy.toFixed(5)}`
  )
})
