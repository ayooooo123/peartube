import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
const LIB_RS = readFileSync(new URL('../web/src/lib.rs', import.meta.url), 'utf8')

function extractFn(src, name) {
  const start = src.indexOf(`function ${name} (`)
  assert.ok(start >= 0, `expected function ${name} in src/ui.js`)
  const bodyStart = src.indexOf('{', start)
  let depth = 0
  for (let i = bodyStart; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`unclosed function ${name}`)
}

test('enforceMseAvSync backs off hard-sync cooldown when video fails to advance and resets streak on progress', () => {
  const fnSrc = extractFn(UI_SRC, 'enforceMseAvSync')
  let nowMs = 5000
  let audioTime = 1535.0
  const currentTimeWrites = []
  const video = {
    _ct: 1534.0,
    get currentTime() {
      return this._ct
    },
    set currentTime(v) {
      currentTimeWrites.push({ t: nowMs, v })
      this._ct = v
    },
    seeking: false,
    paused: false,
    readyState: 4,
    playbackRate: 1,
    play: () => Promise.resolve()
  }
  const p = {
    useMse: true,
    primed: true,
    primedAt: 1000,
    paused: false,
    rebuffering: false,
    eof: false,
    audioStream: 1,
    audioStarted: true,
    audioCtx: { state: 'running' },
    lastHardSync: 0,
    lastHardSyncVt: undefined,
    hardSyncStreak: 0,
    lastAudioResyncWall: 0,
    lastMseTime: 1534.0,
    lastMseAdvanceWall: 1000
  }
  const sandbox = {
    p,
    video,
    document: { hidden: false, hasFocus: () => true },
    Math,
    Number,
    performance: { now: () => nowMs },
    effectiveHidden: () => false,
    currentMediaTime: () => audioTime,
    mseActiveRange: () => ({ b0: 1521.0, bEnd: 1550.0 }),
    enterRebuffer: () => {},
    resyncAudioToVideo: () => false
  }
  vm.runInNewContext(`this.enforceMseAvSync = ${fnSrc}`, sandbox)

  // 1st hard sync at t=5000 (drift = +1.0s): fires immediately, streak stays 0.
  sandbox.enforceMseAvSync()
  assert.equal(currentTimeWrites.length, 1, '1st hard sync should fire')
  assert.equal(p.hardSyncStreak, 0)

  // Video stays stuck at 1535.0; audio moves to 1536.3 at t=6300 (+1300 ms > 1200 ms): 2nd sync fires and bumps streak to 1.
  nowMs = 6300
  audioTime = 1536.3
  sandbox.enforceMseAvSync()
  assert.equal(currentTimeWrites.length, 2, '2nd hard sync fires after 1200 ms cooldown')
  assert.equal(p.hardSyncStreak, 1, 'stuck video increments hardSyncStreak to 1')

  // At t=7700 (+1400 ms < 2500 ms backoff): MUST NOT interrupt decoder while streak === 1!
  nowMs = 7700
  audioTime = 1537.7
  sandbox.enforceMseAvSync()
  assert.equal(
    currentTimeWrites.length,
    2,
    'hard-sync must back off to 2500 ms when video stayed stuck after prior hard-sync'
  )

  // At t=8900 (+2600 ms > 2500 ms): 3rd sync fires and bumps streak to 2 (4000 ms backoff).
  nowMs = 8900
  audioTime = 1538.9
  sandbox.enforceMseAvSync()
  assert.equal(currentTimeWrites.length, 3, '3rd hard sync fires after 2500 ms backoff')
  assert.equal(p.hardSyncStreak, 2, 'continued stall increments hardSyncStreak to 2')

  // Once video advances >= 0.25s smoothly, streak resets to 0.
  nowMs = 9500
  video._ct = 1539.4
  audioTime = 1539.42
  sandbox.enforceMseAvSync()
  assert.equal(p.hardSyncStreak, 0, 'smooth video progress resets hardSyncStreak to 0')
})

test('PGS bitmap pipeline pre-decodes ImageBitmap, uses dirty-rect drawImage, auto-hides canvas between cues, and backfills huge-Cues MKVs from RAM', () => {
  assert.match(
    UI_SRC,
    /m\.type === 'subBitmap'[\s\S]{0,600}createImageBitmap\(/,
    'subBitmap pre-decodes GPU ImageBitmap asynchronously off the rAF path'
  )
  assert.match(
    UI_SRC,
    /subCtx\.drawImage\(activeBmp\.bitmap,\s*activeBmp\.x,\s*activeBmp\.y\)/,
    'rAF draws PGS subtitle via GPU drawImage(ImageBitmap) instead of synchronous putImageData'
  )
  assert.match(
    UI_SRC,
    /subCtx\.clearRect\(p\.lastSubRect\.x,\s*p\.lastSubRect\.y,\s*p\.lastSubRect\.w,\s*p\.lastSubRect\.h\)/,
    'rAF clears only the previous dirty subtitle bounding box instead of full 1920x1080'
  )
  assert.match(
    UI_SRC,
    /subCanvas\.style\.visibility !== 'hidden'\) subCanvas\.style\.visibility = 'hidden'/,
    'rAF hides #pSubCanvas between cues so GPU video overlay is restored'
  )
  assert.match(
    LIB_RS,
    /fn backfill_subtitles_from_cache[\s\S]{0,5000}find_earliest_cached_mkv_cluster[\s\S]{0,2000}SyntheticOverlay::new/,
    'backfill_subtitles_from_cache uses cached MKV cluster fallback + SyntheticOverlay for huge-Cues MKVs so enabling PGS never forces a mid-playback seek'
  )
})

test('createAudioContext requests latencyHint playback to avoid 2.67ms interactive CoreAudio hardware underruns', () => {
  const fnSrc = extractFn(UI_SRC, 'createAudioContext')
  const createAudioContext = vm.runInNewContext(`(${fnSrc})`, {})
  const seenOpts = []
  class MockAudioContext {
    constructor(opts) {
      seenOpts.push(opts)
      this.sampleRate = opts?.sampleRate || 48000
      this.state = 'running'
    }
  }
  const ctx = createAudioContext(MockAudioContext, 48000)
  assert.ok(ctx)
  assert.equal(seenOpts.length, 1)
  assert.equal(seenOpts[0]?.sampleRate, 48000)
  assert.equal(seenOpts[0]?.latencyHint, 'playback')
})
