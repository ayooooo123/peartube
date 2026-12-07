import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'

function extractAudioHelpers() {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .filter((s) => s.trim())
  const mainScript = scripts.find((s) => s.includes('function trySwitchAudioContext'))
  assert.ok(mainScript, 'found inline script containing Web Audio unlock helpers')

  const startIdx = mainScript.indexOf('function createAudioContext')
  const endIdx = mainScript.indexOf('let primedAudioCtx = null')
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'Web Audio helper block is contiguous')

  const block = mainScript.slice(startIdx, endIdx)
  return new Function(
    `${block}\nreturn { createAudioContext, trySwitchAudioContext, createDecodedAudioBuffer, classifyAudioContextForChunk }`
  )()
}

function makeFakeAudioContext({ sampleRate = 48000, state = 'running', maxRate = 96000 } = {}) {
  const ctx = {
    sampleRate,
    state,
    closed: false,
    onstatechange: () => {},
    close() {
      ctx.closed = true
      ctx.state = 'closed'
    },
    createBuffer(channels, length, rate) {
      if (rate > maxRate || rate < 8000) {
        throw new Error(`NotSupportedError: sampleRate ${rate} out of range`)
      }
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
    }
  }
  return ctx
}

test('web player markup and async play paths wire gesture priming and audio unlock controls', () => {
  assert.ok(page.includes('id="pAudioUnlockBtn"'), 'player stage includes #pAudioUnlockBtn prompt')
  assert.ok(page.includes('function primeAudioGesture'), 'inline script defines primeAudioGesture')
  assert.ok(
    page.includes('function ensureAudioRunning'),
    'inline script defines ensureAudioRunning'
  )

  const playExtIdx = page.indexOf('async function playExternalTitle')
  const playExtSlice = page.slice(playExtIdx, playExtIdx + 240)
  assert.ok(
    playExtSlice.includes('primeAudioGesture()'),
    'playExternalTitle primes audio before awaiting API'
  )

  const seriesIdx = page.indexOf('async function startCatalogSeriesQueue')
  const seriesSlice = page.slice(seriesIdx, seriesIdx + 160)
  assert.ok(
    seriesSlice.includes('primeAudioGesture()'),
    'startCatalogSeriesQueue primes audio before awaiting API'
  )

  const muteIdx = page.indexOf("$('pMuteBtn').onclick")
  const muteSlice = page.slice(muteIdx, muteIdx + 360)
  assert.ok(
    muteSlice.includes('ensureAudioRunning(player)'),
    'unmuting resumes a suspended AudioContext'
  )

  const volIdx = page.indexOf("$('pVol').oninput")
  const volSlice = page.slice(volIdx, volIdx + 260)
  assert.ok(
    volSlice.includes('ensureAudioRunning(player)'),
    'adjusting volume resumes a suspended AudioContext'
  )
})

test('trySwitchAudioContext never closes a running AudioContext without live user activation', () => {
  const { trySwitchAudioContext } = extractAudioHelpers()
  const runningCtx = makeFakeAudioContext({ sampleRate: 48000, state: 'running' })
  let makeCalls = 0
  const p = {
    audioCtx: runningCtx,
    gainNode: { disconnect() {} },
    audioStarted: false,
    audioRateChecked: false
  }

  const switched = trySwitchAudioContext(
    p,
    44100,
    (rate) => {
      makeCalls++
      return {
        audioCtx: makeFakeAudioContext({ sampleRate: rate, state: 'suspended' }),
        gainNode: {}
      }
    },
    false
  )

  assert.equal(switched, false)
  assert.equal(
    makeCalls,
    0,
    'does not construct a replacement AudioContext outside user activation'
  )
  assert.equal(p.audioCtx, runningCtx, 'keeps the original running AudioContext')
  assert.equal(runningCtx.closed, false, 'never closes the running AudioContext')
  assert.equal(p.audioRateChecked, true)
})

test('trySwitchAudioContext rejects a suspended replacement when current context is running', () => {
  const { trySwitchAudioContext } = extractAudioHelpers()
  const runningCtx = makeFakeAudioContext({ sampleRate: 48000, state: 'running' })
  const candidate = makeFakeAudioContext({ sampleRate: 44100, state: 'suspended' })
  const p = {
    audioCtx: runningCtx,
    gainNode: { disconnect() {} },
    audioStarted: false,
    audioRateChecked: false
  }

  const switched = trySwitchAudioContext(
    p,
    44100,
    () => ({ audioCtx: candidate, gainNode: {} }),
    true
  )

  assert.equal(switched, false)
  assert.equal(p.audioCtx, runningCtx, 'keeps running context when replacement starts suspended')
  assert.equal(runningCtx.closed, false)
  assert.equal(candidate.closed, true, 'closes rejected suspended candidate')
})

test('trySwitchAudioContext swaps when replacement runs under active gesture or old context is suspended', () => {
  const { trySwitchAudioContext } = extractAudioHelpers()

  // Case 1: Active gesture and replacement starts running.
  let disconnected = false
  const prevRunning = makeFakeAudioContext({ sampleRate: 48000, state: 'running' })
  const nextRunning = makeFakeAudioContext({ sampleRate: 44100, state: 'running' })
  const p1 = {
    audioCtx: prevRunning,
    gainNode: {
      disconnect() {
        disconnected = true
      }
    },
    audioStarted: false,
    audioRateChecked: false
  }
  assert.equal(
    trySwitchAudioContext(p1, 44100, () => ({ audioCtx: nextRunning, gainNode: {} }), true),
    true
  )
  assert.equal(p1.audioCtx, nextRunning)
  assert.equal(prevRunning.closed, true)
  assert.equal(prevRunning.onstatechange, null)
  assert.equal(disconnected, true)

  // Case 2: Old context was already suspended, so switching to native rate loses nothing.
  const prevSuspended = makeFakeAudioContext({ sampleRate: 48000, state: 'suspended' })
  const nextSuspended = makeFakeAudioContext({ sampleRate: 44100, state: 'suspended' })
  const p2 = {
    audioCtx: prevSuspended,
    gainNode: { disconnect() {} },
    audioStarted: false,
    audioRateChecked: false
  }
  assert.equal(
    trySwitchAudioContext(p2, 44100, () => ({ audioCtx: nextSuspended, gainNode: {} }), false),
    true
  )
  assert.equal(p2.audioCtx, nextSuspended)
  assert.equal(prevSuspended.closed, true)
})

test('classifyAudioContextForChunk separates autoplay-blocked playback from pause and rebuffer', () => {
  const { classifyAudioContextForChunk } = extractAudioHelpers()

  assert.equal(classifyAudioContextForChunk(null, false, false), 'drop')
  assert.equal(classifyAudioContextForChunk({ state: 'closed' }, false, false), 'drop')
  assert.equal(classifyAudioContextForChunk({ state: 'suspended' }, false, false), 'blocked')
  assert.equal(classifyAudioContextForChunk({ state: 'interrupted' }, false, false), 'blocked')
  assert.equal(classifyAudioContextForChunk({ state: 'running' }, false, false), 'schedule')
  assert.equal(classifyAudioContextForChunk({ state: 'suspended' }, false, true), 'schedule')
  assert.equal(classifyAudioContextForChunk({ state: 'suspended' }, true, false), 'schedule')
})

test('createDecodedAudioBuffer copies stereo PCM and resamples out-of-range sample rates safely', () => {
  const { createDecodedAudioBuffer } = extractAudioHelpers()
  const ctx = makeFakeAudioContext({ sampleRate: 48000, state: 'running', maxRate: 96000 })

  // Standard 44.1 kHz planar stereo chunk.
  const samples44 = 4
  const pcm44 = new Float32Array([0.1, 0.2, 0.3, 0.4, -0.1, -0.2, -0.3, -0.4])
  const ab44 = createDecodedAudioBuffer(ctx, pcm44, samples44, 44100)
  assert.ok(ab44)
  assert.equal(ab44.sampleRate, 44100)
  assert.equal(ab44.length, 4)
  assert.ok(Math.abs(ab44.getChannelData(0)[2] - 0.3) < 1e-6)
  assert.ok(Math.abs(ab44.getChannelData(1)[3] - -0.4) < 1e-6)

  // 192 kHz chunk rejected by createBuffer -> resamples cleanly to 48 kHz (4:1).
  const samples192 = 8
  const pcm192 = new Float32Array(samples192 * 2)
  for (let i = 0; i < samples192; i++) {
    pcm192[i] = 0.5
    pcm192[samples192 + i] = -0.25
  }
  const ab192 = createDecodedAudioBuffer(ctx, pcm192, samples192, 192000)
  assert.ok(ab192, 'falls back to resampling instead of throwing')
  assert.equal(ab192.sampleRate, 48000)
  assert.equal(ab192.length, 2)
  assert.ok(Math.abs(ab192.getChannelData(0)[0] - 0.5) < 1e-6)
  assert.ok(Math.abs(ab192.getChannelData(1)[1] - -0.25) < 1e-6)
})

test('createAudioContext falls back to default options when sampleRate option throws', () => {
  const { createAudioContext } = extractAudioHelpers()
  let attempts = 0
  class FlakyAudioContext {
    constructor(opts) {
      attempts++
      if (opts && opts.sampleRate) throw new Error('sampleRate unsupported')
      this.sampleRate = 48000
      this.state = 'running'
    }
  }
  const ctx = createAudioContext(FlakyAudioContext, 44100)
  assert.ok(ctx)
  assert.equal(attempts, 2)
  assert.equal(ctx.sampleRate, 48000)
})
