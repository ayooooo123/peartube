import fs from 'node:fs'
import { SourceModel } from './playback_source_sim.mjs'
import {
  PROFILES,
  WasmEngine,
  readJsonFile,
  runGenerator,
  sha256Bytes
} from './playback_runtime.mjs'
import { PlayerSession } from './playback_session.mjs'
import { sourceCaseMethods } from './playback_driver_cases.mjs'
import { chaosCaseMethods } from './playback_driver_chaos.mjs'

export class PlaybackDriver {
  constructor(plan) {
    this.plan = plan
    this.config = plan.config || {}
    this.faults = new Set(this.config.faults || [])
    this.seed = Number(plan.seed ?? 20261222)
    this.profile = plan.network_profile || 'clean_wan'
    this.vc = 0
    this.reference = null
    this.engine = null
    this.sessionSeq = 0
    this.openFds = new Set()
    this.cancelledSessions = new Set()
    this.audioSinkEvents = []
    this.decodedVideoFrames = 0
    this.decodedAudioChunks = 0
    this.frameHashChecksSeen = 0
    this.frameHashMismatchesSeen = 0
    this.zombieAudioChunks = 0
    this.decoderSessions = 0
    this.activeSessions = new Set()
    this.leakedBuffers = []
    this.videoBytes = null
    this.audioBytes = null
    this.videoFixture = plan.video_fixture
    this.audioFixture = plan.audio_fixture
    this.engineSha256 = null
  }

  loadFixtures() {
    if (this.videoFixture?.path) {
      this.videoBytes = fs.readFileSync(this.videoFixture.path)
      const sha = sha256Bytes(this.videoBytes)
      if (this.videoFixture.sha256 && sha !== this.videoFixture.sha256) {
        throw new Error(`video fixture sha mismatch: ${sha}`)
      }
      this.videoFixture.bytes_actual = this.videoBytes.length
    }
    if (this.audioFixture?.path) {
      this.audioBytes = fs.readFileSync(this.audioFixture.path)
      const sha = sha256Bytes(this.audioBytes)
      if (this.audioFixture.sha256 && sha !== this.audioFixture.sha256) {
        throw new Error(`audio fixture sha mismatch: ${sha}`)
      }
      this.audioFixture.bytes_actual = this.audioBytes.length
    }
  }

  async loadEngine() {
    const wasmBytes = fs.readFileSync(this.plan.wasm_path)
    this.engineSha256 = sha256Bytes(wasmBytes)
    this.engine = new WasmEngine(wasmBytes)
    await this.engine.init()
  }

  loadReference() {
    if (this.plan.reference_path && fs.existsSync(this.plan.reference_path)) {
      const ref = readJsonFile(this.plan.reference_path)
      if (ref.engine_sha256 && this.engineSha256 && ref.engine_sha256 !== this.engineSha256) {
        throw new Error('reference engine sha mismatch')
      }
      if (
        ref.fixture_sha256 &&
        this.videoFixture?.sha256 &&
        ref.fixture_sha256 !== this.videoFixture.sha256
      ) {
        throw new Error('reference fixture sha mismatch')
      }
      this.reference = ref
      return
    }
    this.reference = null
  }

  makeSource(kind, variant, seedOffset = 0) {
    return new SourceModel({
      kind,
      variant,
      profileName: this.profile,
      profiles: PROFILES,
      seed: this.seed + seedOffset,
      videoBytes: this.videoBytes,
      audioBytes: this.audioBytes,
      config: this.config,
      faults: this.faults
    })
  }

  fixturePathFor(source) {
    return source.kind === 'soundcloud'
      ? this.audioFixture?.path || null
      : this.videoFixture?.path || null
  }

  newSession(source) {
    const session = new PlayerSession(this, source, {
      faults: [...this.faults],
      fixturePath: this.fixturePathFor(source)
    })
    this.activeSessions.add(session)
    return session
  }

  closeSession(session, opts = {}) {
    session.close(opts)
    this.activeSessions.delete(session)
  }

  async buildReference() {
    const fixture = this.videoFixture
    const fullSource = this.makeSource('youtube', 'dash', 999)
    fullSource.deliver(0, this.videoBytes.length, this.videoBytes)
    const session = new PlayerSession(this, fullSource, {
      faults: [],
      fixturePath: fixture?.path || null
    })
    this.activeSessions.add(session)
    const openGen = session.open({ cold: true, audioOnly: false, pump: true, stage: 'ref-open' })
    const openRes = runGenerator(this, openGen)
    if (!openRes.done) throw new Error('reference open did not finish')
    const duration = Number(session.manifest?.duration || this.config.duration_s || 12)
    const targets = []
    for (let s = 0; s < Math.max(1, Math.floor(duration)); s++) targets.push(s)
    const frames = {}
    const samples = []
    for (const target of targets) {
      const gen = session.seekTo(target, { stage: 'ref-seek' })
      const r = runGenerator(this, gen)
      if (!r.done) throw new Error('reference seek did not finish')
      const sample = r.value
      frames[String(Math.round(sample.first_video_pts * 1000))] = sample.first_video_hash
      samples.push({
        target_secs: target,
        first_video_pts: sample.first_video_pts,
        first_audio_pts: sample.first_audio_pts,
        hash: sample.first_video_hash
      })
    }
    this.closeSession(session)
    return {
      schema: 'PEARTUBE_PLAYBACK_FRAME_REFERENCE.v1',
      tier: this.engine.abi?.tier || null,
      engine_sha256: this.engineSha256,
      fixture_id: fixture?.id || 'video',
      fixture_sha256: fixture?.sha256 || sha256Bytes(this.videoBytes),
      fixture_bytes: this.videoBytes.length,
      duration_s: duration,
      keyframe_targets: targets,
      frames,
      samples
    }
  }

  async warmup() {
    // Warm Node/wasm/JIT before emitting ready so external telemetry and measured
    // samples start from a stable baseline. Warmup is discarded and fully closed.
    const source = this.makeSource('youtube', 'dash', 991)
    const session = this.newSession(source)
    try {
      const gen = session.open({ cold: true, audioOnly: false, pump: true, stage: 'warmup' })
      const r = runGenerator(this, gen)
      if (!r.done) throw new Error('warmup did not finish')
    } finally {
      this.closeSession(session)
    }
  }

  runCase() {
    const c = this.plan.case
    let result
    if (c.startsWith('source_')) result = this.runSourceCase()
    else if (c === 'seek_latency') result = this.runSeekLatencyCase()
    else if (c === 'chaos_seek_storm') result = this.runChaosSeekStormCase()
    else if (c === 'chaos_open_close') result = this.runChaosOpenCloseCase()
    else if (c === 'network_stall_refresh') result = this.runNetworkStallRefreshCase()
    else throw new Error(`unknown case: ${c}`)
    const resultOut = {
      schema: 'PEARTUBE_PLAYBACK_RESULT.v1',
      case: c,
      arm: 'wasm',
      profile: this.plan.profile || 'playback-pr',
      ok: result.ok,
      errors: result.errors || [],
      metrics: result.metrics || {},
      proof: {
        ...result.proof,
        engine_sha256: this.engineSha256,
        engine_tier: this.engine?.abi?.tier || null,
        engine_bytes: this.engine?.wasmBytes?.length || 0,
        reference_frames: this.reference?.frames ? Object.keys(this.reference.frames).length : 0
      }
    }
    return resultOut
  }
}

Object.assign(PlaybackDriver.prototype, sourceCaseMethods, chaosCaseMethods)
