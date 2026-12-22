#!/usr/bin/env node
// Deterministic offline multi-source playback & chaos driver.
//
// Loads the shipped `web/assets/peartube_web.wasm` player engine (the same C ABI
// the browser worker uses) in Node, feeds it bytes through a virtualized Range
// transport (no sockets, no external media), and reports raw timing/decoded-frame
// evidence for the Python benchmark harness to evaluate.
//
// Contract:
//   node playback_wasm_driver.mjs --plan <plan.json> --out <result.json>
//
// `plan.mode` is either `reference` (build keyframe frame-hash reference) or
// `case` (run one benchmark case). In case mode the process prints a ready line,
// waits for `go\n` on stdin, runs the case, writes the result, prints done, and
// holds until stdin closes so the external telemetry sampler can capture the
// final /proc snapshot.

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  SourceModel,
  segmentsOverlapping,
  fullPartitions,
  HLS_SEGMENT_BYTES,
  P2P_BLOCK_BYTES,
} from './playback_source_sim.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const PROFILES_PATH = path.join(REPO_ROOT, 'bench', 'netlab', 'profiles.json')
const PROFILES = JSON.parse(fs.readFileSync(PROFILES_PATH, 'utf8'))

class StepBudgetError extends Error {
  constructor(message = 'step_budget_exceeded') {
    super(message)
    this.name = 'StepBudgetError'
  }
}

class SourceUnavailableError extends Error {
  constructor(message = 'source_unavailable') {
    super(message)
    this.name = 'SourceUnavailableError'
  }
}

class ProtocolError extends Error {}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--plan') out.plan = argv[++i]
    else if (a === '--out') out.out = argv[++i]
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`unknown argument: ${a}`)
  }
  return out
}

function sha256Bytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

function writeJsonAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.tmp.${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  fs.renameSync(tmp, p)
}

function nowMs() {
  return performance.now()
}

function elapsedMs(startVc, startReal, endVc, endReal) {
  return Math.max(0, endVc - startVc) + Math.max(0, endReal - startReal)
}

function round3(v) {
  return Math.round(v * 1000) / 1000
}

class WasmEngine {
  constructor(wasmBytes) {
    this.wasmBytes = wasmBytes
    this.wasm = null
    this.abi = null
    this.source = null
    this.lastMiss = null
    this.lastErrorText = ''
    this.decoderSessions = 0
  }

  async init() {
    let wasmRef = null
    const imports = {
      env: {
        host_stream_len: () => {
          if (!this.source) return 0n
          return BigInt(this.source.bytes.length)
        },
        host_read_at: (offset, dst, len) => {
          if (!this.source) return -2
          const off = Number(offset)
          const total = this.source.bytes.length
          if (off >= total) return 0
          const n = Math.min(Number(len), total - off)
          if (n <= 0) return 0
          const hit = this.source.readCached(off, off + n)
          if (!hit) {
            this.lastMiss = { off, len: n }
            return -2
          }
          const mem = new Uint8Array(wasmRef.memory.buffer, Number(dst), n)
          mem.set(hit.subarray(0, n))
          return n
        },
      },
    }
    const { instance } = await WebAssembly.instantiate(this.wasmBytes, imports)
    this.wasm = instance.exports
    wasmRef = this.wasm
    this.wasm.pt_abi_json()
    this.abi = this.readJson()
  }

  readJson() {
    const w = this.wasm
    const ptr = Number(w.pt_json_ptr()) >>> 0
    const len = Number(w.pt_json_len()) >>> 0
    if (!len) return {}
    const text = new TextDecoder().decode(new Uint8Array(w.memory.buffer, ptr, len))
    try {
      return JSON.parse(text)
    } catch (err) {
      return { raw: text, error: String(err) }
    }
  }

  beginCall(source) {
    this.source = source
    this.lastMiss = null
  }

  takeMiss(source) {
    const total = source.bytes.length
    let off = null
    let len = 0
    if (this.lastMiss) {
      off = this.lastMiss.off
      len = this.lastMiss.len
    } else {
      off = Number(this.wasm.pt_cache_miss_offset())
      len = Number(this.wasm.pt_cache_miss_len())
    }
    this.lastMiss = null
    if (off === null || !Number.isFinite(off) || off < 0 || off >= total || !(len > 0)) return null
    return { off, len: Math.min(len, total - off) }
  }

  lastError() {
    const j = this.readJson()
    return j.error || j.raw || 'unknown engine error'
  }

  readVideoFrame() {
    const w = this.wasm
    const ptr = Number(w.pt_out_ptr()) >>> 0
    const len = Number(w.pt_out_len()) >>> 0
    const view = new Uint8Array(w.memory.buffer, ptr, len)
    return {
      pts: Number(w.pt_out_pts()),
      pts_ms: Math.round(Number(w.pt_out_pts()) * 1000),
      pts_secs: Number(w.pt_out_pts()),
      w: Number(w.pt_out_w()),
      h: Number(w.pt_out_h()),
      bytes: len,
      hash: sha256Bytes(view),
      vc: 0,
      real: 0,
      frame_hash_ok: null,
    }
  }

  readAudioChunk() {
    const w = this.wasm
    const ptr = Number(w.pt_out_ptr()) >>> 0
    const len = Number(w.pt_out_len()) >>> 0
    return {
      pts: Number(w.pt_out_pts()),
      pts_secs: Number(w.pt_out_pts()),
      dur: Number(w.pt_out_dur()),
      rate: Number(w.pt_out_rate()),
      samples: Number(w.pt_out_samples()),
      bytes: len,
    }
  }
}

class PlayerSession {
  constructor(driver, source, { faults = [], fixturePath = null } = {}) {
    this.driver = driver
    this.source = source
    this.faults = new Set(faults)
    this.fixturePath = fixturePath
    this.id = ++driver.sessionSeq
    this.fd = null
    this.sessionOpen = false
    this.configured = false
    this.cancelled = false
    this.desc = null
    this.manifest = null
    this.fetchCount = 0
    this.fetchBytes = 0
    this.decodedVideoFrames = 0
    this.decodedAudioChunks = 0
    this.frameHashChecks = 0
    this.frameHashMismatches = 0
    this.zombieAudioChunks = 0
    this.refreshEvents = 0
    this.refreshRecovered = false
    this.refreshRecoveryMs = null
    this.refreshRecoverySimMs = null
    this.refreshRecoveryRealMs = null
    this.http403Count = 0
    this.stallEvents = 0
    this.stallRecovered = false
    this.stallRecoveryMs = null
    this.stallRecoverySimMs = null
    this.stallRecoveryRealMs = null
    this.throttleEvents = 0
    this.lastVideoFrame = null
    this.lastVideoPts = 0
    this.staleFaultInjected = false
    this.resetRecoveryState()
  }

  resetRecoveryState() {
    this.pendingRefresh403 = null
    this.refreshBytesAt = null
    this.refresh403CountLocal = 0
    this.pendingStall = null
    this.stallBytesAt = null
    this.catchup = null
    this.stallDroppedFrames = 0
    this.refreshDroppedFrames = 0
    this.totalDroppedFrames = 0
    this.framesAfterRecovery = 0
    this.lastRecoveryFrameIndex = null
  }

  openFd() {
    if (this.fd !== null || !this.fixturePath) return
    this.fd = fs.openSync(this.fixturePath, 'r')
    try {
      const probe = Buffer.alloc(1)
      fs.readSync(this.fd, probe, 0, 1, 0)
    } catch {
      // Fixture is always readable; keep the descriptor leak semantics real.
    }
    this.driver.openFds.add(this.fd)
  }

  closeFd({ leak = false } = {}) {
    if (this.fd === null) return
    if (!leak) {
      try {
        fs.closeSync(this.fd)
      } catch {
        // ignore double-close
      }
      this.driver.openFds.delete(this.fd)
    }
    this.fd = null
  }

  markCancelled() {
    this.cancelled = true
    this.driver.cancelledSessions.add(this.id)
  }

  emitCancelledAudio(count = 1) {
    for (let i = 0; i < count; i++) {
      this.zombieAudioChunks++
      this.driver.zombieAudioChunks++
      this.driver.audioSinkEvents.push({
        session_id: this.id,
        cancelled: true,
        pts: this.lastVideoPts,
      })
    }
  }

  close({ leakFd = false, skipDecoderClose = false } = {}) {
    this.markCancelled()
    if (this.sessionOpen) {
      if (!skipDecoderClose) {
        try {
          this.driver.engine.wasm.pt_close()
        } catch {
          // engine trap during close; still count release below
        }
        this.sessionOpen = false
        this.driver.decoderSessions = Math.max(0, this.driver.decoderSessions - 1)
      }
    }
    this.closeFd({ leak: leakFd })
    this.configured = false
  }

  evaluateFrameHash(ev) {
    const ref = this.driver.reference?.frames?.[String(ev.pts_ms)]
    if (!ref) return null
    this.frameHashChecks++
    this.driver.frameHashChecksSeen++
    const ok = ref === ev.hash
    if (!ok) {
      this.frameHashMismatches++
      this.driver.frameHashMismatchesSeen++
    }
    return ok
  }

  recordVideo(ev) {
    ev.vc = this.driver.vc
    ev.real = nowMs()
    this.decodedVideoFrames++
    this.driver.decodedVideoFrames++
    this.lastVideoPts = ev.pts
    const hashOk = this.evaluateFrameHash(ev)
    ev.frame_hash_ok = hashOk
    if (this.catchup && ev.pts < this.catchup.untilPts - 1e-6) {
      if (this.catchup.kind === 'stall') this.stallDroppedFrames++
      else if (this.catchup.kind === 'refresh') this.refreshDroppedFrames++
      this.totalDroppedFrames++
      this.lastRecoveryFrameIndex = this.decodedVideoFrames
    } else if (this.catchup && ev.pts >= this.catchup.untilPts - 1e-6) {
      this.catchup = null
    }
    if (this.pendingStall && this.stallBytesAt && !this.stallRecovered) {
      this.stallRecoveryMs = round3(
        elapsedMs(
          this.pendingStall.vc,
          this.pendingStall.real,
          this.driver.vc,
          ev.real
        )
      )
      this.stallRecoverySimMs = round3(Math.max(0, ev.vc - this.pendingStall.vc))
      this.stallRecoveryRealMs = round3(Math.max(0, ev.real - this.pendingStall.real))
      this.stallRecovered = true
      this.lastRecoveryFrameIndex = this.decodedVideoFrames
    }
    if (this.pendingRefresh403 && this.refreshBytesAt && !this.refreshRecovered) {
      this.refreshRecoveryMs = round3(
        elapsedMs(
          this.pendingRefresh403.vc,
          this.pendingRefresh403.real,
          this.driver.vc,
          ev.real
        )
      )
      this.refreshRecoverySimMs = round3(Math.max(0, ev.vc - this.pendingRefresh403.vc))
      this.refreshRecoveryRealMs = round3(Math.max(0, ev.real - this.pendingRefresh403.real))
      this.refreshRecovered = true
      this.lastRecoveryFrameIndex = this.decodedVideoFrames
    }
    if (this.stallRecovered || this.refreshRecovered) {
      if (this.lastRecoveryFrameIndex !== null && this.decodedVideoFrames > this.lastRecoveryFrameIndex) {
        this.framesAfterRecovery++
      }
    }
    this.lastVideoFrame = {
      pts: ev.pts,
      pts_ms: ev.pts_ms,
      hash: ev.hash,
      frame_hash_ok: ev.frame_hash_ok,
      w: ev.w,
      h: ev.h,
    }
  }

  emitAudio(ev) {
    if (this.cancelled) {
      this.zombieAudioChunks++
      this.driver.zombieAudioChunks++
      return
    }
    this.decodedAudioChunks++
    this.driver.decodedAudioChunks++
    this.driver.audioSinkEvents.push({
      session_id: this.id,
      cancelled: false,
      pts: ev.pts,
    })
  }

  isVideoCode(code) {
    const s = this.driver.engine.abi.step
    return code === s.videoYuv420 || code === s.videoRgba
  }

  isAudioCode(code) {
    return code === this.driver.engine.abi.step.audioPlanarF32
  }

  *requestChunk(chunk, stage) {
    const source = this.source
    const len = chunk.end - chunk.start
    const isYoutube = source.kind === 'youtube'
    const isRumbleProgressive =
      source.kind === 'rumble' && source.variant === 'progressive_redirect'
    const isHls = source.kind === 'rumble' && source.variant === 'hls'
    const isP2p = source.kind === 'p2p'

    if (isYoutube && source.armedRefresh) {
      const failPermanent = source.refreshFailPermanent
      const lat403 = source.latencyFor(0, this.driver.vc).latency_ms
      yield {
        stage,
        latency_ms: lat403,
        response: () => ({ status: 403 }),
      }
      source.counters.http_403_count++
      this.http403Count++
      source.urlGeneration++
      this.refreshEvents++
      source.armedRefresh = false
      this.pendingRefresh403 = { vc: this.driver.vc, real: nowMs() }
      const refreshLat = source.refreshMs + source.latencyFor(0, this.driver.vc).rtt_ms
      const refreshResp = yield {
        stage: `${stage}-refresh`,
        latency_ms: refreshLat,
        response: () => ({
          status: failPermanent ? 403 : 200,
          gen: source.urlGeneration,
        }),
      }
      if (refreshResp.status === 403) {
        throw new SourceUnavailableError('refresh_failed')
      }
      source.counters.refresh_events++
      if (source.urlGeneration > 1) {
        // Refresh succeeded; fall through to the retried range request.
      }
    }

    let stallExtra = 0
    let stalled = false
    if (source.armedStall) {
      source.armedStall = false
      stalled = true
      stallExtra = source.stallMs
      this.stallEvents++
      source.counters.stall_events++
      this.pendingStall = { vc: this.driver.vc, real: nowMs() }
    }

    if (isRumbleProgressive) {
      const redirectLat = source.latencyFor(0, this.driver.vc).latency_ms
      yield {
        stage,
        latency_ms: redirectLat,
        response: () => ({ status: 302, location: source.buildDescriptor(this.driver.vc).origin_url }),
      }
      source.counters.redirect_events++
    }

    const lat = source.latencyFor(len, this.driver.vc, { extraMs: stallExtra })
    const bytesView = source.bytes.subarray(chunk.start, chunk.end)
    yield {
      stage,
      latency_ms: lat.latency_ms,
      response: () => ({ status: 206, bytes: bytesView, len, stalled }),
    }

    if (stalled) {
      this.stallBytesAt = { vc: this.driver.vc, real: nowMs() }
      if (source.throttleMbit > 0) {
        source.throttleUntilVc = this.driver.vc + Number(this.driver.config.throttle_after_ms ?? 800)
        this.throttleEvents++
      }
      this.catchup = {
        kind: 'stall',
        untilPts: this.lastVideoPts + source.stallMs / 1000,
      }
    }

    if (this.pendingRefresh403 && this.refreshBytesAt === null && source.kind === 'youtube') {
      this.refreshBytesAt = { vc: this.driver.vc, real: nowMs() }
      this.catchup = {
        kind: 'refresh',
        untilPts: this.lastVideoPts + source.refreshMs / 1000,
      }
    }

    source.deliver(chunk.start, chunk.end, bytesView)
    this.fetchCount++
    this.fetchBytes += len
    source.counters.range_requests++
    if (isHls) source.counters.byterange_requests++
    if (isP2p) source.counters.block_requests++
  }

  *handleMiss(stage) {
    const miss = this.driver.engine.takeMiss(this.source)
    if (!miss) throw new StepBudgetError('need_bytes_without_miss')
    const end = Math.min(this.source.bytes.length, miss.off + miss.len)
    const gaps = this.source.cacheMissing(miss.off, end)
    const seen = new Set()
    for (const gap of gaps) {
      const segs = this.source.segmentsFor(gap.start, gap.end)
      for (const seg of segs) {
        const key = `${seg.start}:${seg.end}`
        if (seen.has(key)) continue
        seen.add(key)
        const stillMissing = this.source.cacheMissing(seg.start, seg.end)
        if (!stillMissing.length) continue
        yield* this.requestChunk(seg, stage)
      }
    }
    const after = this.source.cacheMissing(miss.off, end)
    if (after.length) {
      // A gap larger than our cache capacity would thrash; fetch gaps directly.
      for (const gap of after) {
        yield* this.requestChunk(gap, stage)
      }
    }
  }

  *resolveAndHeaders(cold = true) {
    const source = this.source
    const resolveStart = { vc: this.driver.vc, real: nowMs() }
    let desc
    if (cold || !source.resolverCache) {
      source.counters.resolve_requests++
      const lat = source.latencyFor(128, this.driver.vc).latency_ms
      yield {
        stage: 'resolve',
        latency_ms: lat,
        response: () => source.buildDescriptor(this.driver.vc),
      }
      desc = source.resolverCache
    } else {
      desc = source.resolverCache
    }
    const resolveEnd = { vc: this.driver.vc, real: nowMs() }

    const headersStart = { vc: this.driver.vc, real: nowMs() }
    if (cold || !source.headersCache) {
      if (source.kind === 'youtube') {
        source.counters.header_requests++
        source.counters.manifest_requests++
        const manifestLen = Buffer.byteLength(desc.manifest_text)
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(manifestLen, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'dash_manifest' }),
        }
      } else if (source.kind === 'rumble' && source.variant === 'hls') {
        const masterLen = Buffer.byteLength(desc.master_text)
        const mediaLen = Buffer.byteLength(desc.media_text)
        source.counters.header_requests += 2
        source.counters.playlist_requests += 2
        source.counters.manifest_requests += 2
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(masterLen, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'hls_master' }),
        }
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(mediaLen, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'hls_media' }),
        }
      } else if (source.kind === 'rumble' && source.variant === 'progressive_redirect') {
        source.counters.header_requests += 2
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(0, this.driver.vc).latency_ms,
          response: () => ({ status: 302, location: desc.origin_url }),
        }
        source.counters.redirect_events++
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(512, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'progressive_head' }),
        }
      } else if (source.kind === 'soundcloud') {
        source.counters.header_requests++
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(512, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'audio_head' }),
        }
      } else if (source.kind === 'p2p') {
        source.counters.header_requests++
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(512, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'loopback_metadata' }),
        }
      }
      source.ensureHeaders(desc)
    }
    const headersEnd = { vc: this.driver.vc, real: nowMs() }
    const resolveSim = resolveEnd.vc - resolveStart.vc
    const resolveReal = resolveEnd.real - resolveStart.real
    const headersSim = headersEnd.vc - headersStart.vc
    const headersReal = headersEnd.real - headersStart.real
    return {
      desc,
      resolve_sim_ms: round3(resolveSim),
      resolve_real_ms: round3(resolveReal),
      resolve_ms: round3(resolveSim + resolveReal),
      headers_sim_ms: round3(headersSim),
      headers_real_ms: round3(headersReal),
      headers_ms: round3(headersSim + headersReal),
    }
  }

  *stepOnce(stage, maxNeedLoops = 128) {
    const engine = this.driver.engine
    const need = engine.abi.step.needBytes
    const eof = engine.abi.step.eof
    let needLoops = 0
    while (true) {
      engine.beginCall(this.source)
      const code = engine.wasm.pt_step()
      if (code === need) {
        if (++needLoops > maxNeedLoops) throw new StepBudgetError('need_loop_budget')
        yield* this.handleMiss(stage)
        continue
      }
      if (code === eof) return { type: 'eof', code }
      if (code < 0) throw new Error(`step_failed:${code}:${engine.lastError()}`)
      if (this.isVideoCode(code)) {
        const ev = engine.readVideoFrame()
        this.recordVideo(ev)
        return { type: 'video', ev }
      }
      if (this.isAudioCode(code)) {
        const ev = engine.readAudioChunk()
        ev.vc = this.driver.vc
        ev.real = nowMs()
        this.emitAudio(ev)
        return { type: 'audio', ev }
      }
      return { type: 'other', code }
    }
  }

  *pumpUntilFirst({ audioOnly = false, stage = 'first-frame', maxSteps = 6000 } = {}) {
    let firstVideo = null
    let firstAudio = null
    let end = null
    let steps = 0
    while (steps++ < maxSteps) {
      const out = yield* this.stepOnce(stage)
      if (out.type === 'video') {
        if (!firstVideo) firstVideo = out.ev
      } else if (out.type === 'audio') {
        if (!firstAudio) firstAudio = out.ev
      } else if (out.type === 'eof') {
        break
      }
      if (audioOnly ? Boolean(firstAudio) : Boolean(firstVideo && firstAudio)) {
        end = { vc: this.driver.vc, real: nowMs() }
        break
      }
    }
    if (audioOnly) {
      if (!firstAudio) throw new Error('open_missing_audio')
      end = end || { vc: firstAudio.vc ?? this.driver.vc, real: nowMs() }
    } else {
      if (!firstVideo) throw new Error('open_missing_video')
      if (!firstAudio) throw new Error('open_missing_audio')
    }
    return { firstVideo, firstAudio, end: end || { vc: this.driver.vc, real: nowMs() } }
  }

  *open({ cold = true, audioOnly = null, pump = true, stage = 'first-frame' } = {}) {
    const audioOnlyMode = audioOnly === null ? this.source.media === 'audio' : Boolean(audioOnly)
    this.openFd()
    const openStart = { vc: this.driver.vc, real: nowMs() }
    const hdr = yield* this.resolveAndHeaders(cold)
    this.desc = hdr.desc
    const engine = this.driver.engine
    const need = engine.abi.step.needBytes
    let attempts = 0
    while (true) {
      if (++attempts > 64) throw new StepBudgetError('pt_open_budget')
      engine.beginCall(this.source)
      const rc = engine.wasm.pt_open(0, 0)
      if (rc === need) {
        yield* this.handleMiss('open')
        continue
      }
      if (rc < 0) throw new Error(`pt_open_failed:${rc}:${engine.lastError()}`)
      break
    }
    this.manifest = engine.readJson()
    this.sessionOpen = true
    this.driver.decoderSessions++
    attempts = 0
    const v = this.manifest.defaultVideo ?? -1
    const a = this.manifest.defaultAudio ?? -1
    const s = this.manifest.defaultSubtitle ?? -1
    while (true) {
      if (++attempts > 64) throw new StepBudgetError('pt_configure_budget')
      engine.beginCall(this.source)
      const rc = engine.wasm.pt_configure(v, a, s, 0)
      if (rc === need) {
        yield* this.handleMiss('configure')
        continue
      }
      if (rc < 0) throw new Error(`pt_configure_failed:${rc}:${engine.lastError()}`)
      break
    }
    this.configured = true
    if (!pump) {
      return {
        openStart,
        hdr,
        firstVideo: null,
        firstAudio: null,
        end: { vc: this.driver.vc, real: nowMs() },
      }
    }
    const pumped = yield* this.pumpUntilFirst({ audioOnly: audioOnlyMode, stage })
    return {
      openStart,
      hdr,
      firstVideo: pumped.firstVideo,
      firstAudio: pumped.firstAudio,
      end: pumped.end,
    }
  }

  openSample(openResult, mode) {
    const { openStart, hdr, firstVideo, firstAudio, end } = openResult
    const ttff =
      firstVideo && firstVideo.vc !== undefined
        ? round3(elapsedMs(openStart.vc, openStart.real, firstVideo.vc, firstVideo.real))
        : null
    const ttfa =
      firstAudio && firstAudio.vc !== undefined
        ? round3(elapsedMs(openStart.vc, openStart.real, firstAudio.vc, firstAudio.real))
        : null
    const sim = round3(Math.max(0, end.vc - openStart.vc))
    const real = round3(Math.max(0, end.real - openStart.real))
    return {
      mode,
      cold: mode === 'cold',
      source_kind: this.source.kind,
      source_variant: this.source.variant,
      resolve_ms: hdr.resolve_ms,
      resolve_sim_ms: hdr.resolve_sim_ms,
      resolve_real_ms: hdr.resolve_real_ms,
      headers_ms: hdr.headers_ms,
      headers_sim_ms: hdr.headers_sim_ms,
      headers_real_ms: hdr.headers_real_ms,
      ttff_ms: ttff,
      ttff_sim_ms: firstVideo && firstVideo.vc !== undefined ? round3(Math.max(0, firstVideo.vc - openStart.vc)) : null,
      ttff_real_ms: firstVideo && firstVideo.real !== undefined ? round3(Math.max(0, firstVideo.real - openStart.real)) : null,
      ttfa_ms: ttfa,
      ttfa_sim_ms: firstAudio && firstAudio.vc !== undefined ? round3(Math.max(0, firstAudio.vc - openStart.vc)) : null,
      ttfa_real_ms: firstAudio && firstAudio.real !== undefined ? round3(Math.max(0, firstAudio.real - openStart.real)) : null,
      open_ms: round3(elapsedMs(openStart.vc, openStart.real, end.vc, end.real)),
      sim_ms: sim,
      real_ms: real,
      decoded_video_frames: this.decodedVideoFrames,
      decoded_audio_chunks: this.decodedAudioChunks,
      first_video_pts: firstVideo ? firstVideo.pts_secs : null,
      first_audio_pts: firstAudio ? firstAudio.pts_secs : null,
      first_video_hash: firstVideo ? firstVideo.hash : null,
      frame_hash_ok: firstVideo ? firstVideo.frame_hash_ok : null,
      frame_hash_checks: this.frameHashChecks,
      frame_hash_mismatches: this.frameHashMismatches,
    }
  }

  *seekTo(targetSecs, { stage = 'seek', maxSteps = 6000 } = {}) {
    const engine = this.driver.engine
    const need = engine.abi.step.needBytes
    const start = { vc: this.driver.vc, real: nowMs() }
    const fetchStart = this.fetchCount
    const fetchBytesStart = this.fetchBytes
    const previousFrame = this.previousVideoForStale ?? this.lastVideoFrame ?? null
    this.previousVideoForStale = null
    this.pendingRefresh403ForSeek = null
    let rc
    let attempts = 0
    let landedHint = 0
    let firstVideo = null
    let firstAudio = null
    let end = null
    let steps = 0
    let restarts = 0
    while (restarts < 64) {
      restarts++
      attempts = 0
      while (true) {
        if (++attempts > 64) throw new StepBudgetError('pt_seek_budget')
        engine.beginCall(this.source)
        rc = engine.wasm.pt_seek_ex(targetSecs, 1, 1)
        if (rc === need) {
          yield* this.handleMiss(stage)
          continue
        }
        if (rc < 0) throw new Error(`pt_seek_failed:${rc}:${engine.lastError()}`)
        break
      }
      landedHint = Number(engine.wasm.pt_out_pts())
      firstVideo = null
      firstAudio = null
      end = null
      let restarted = false
      const pendingVideo = []
      const pendingAudio = []
      while (steps < maxSteps) {
        steps++
        engine.beginCall(this.source)
        const code = engine.wasm.pt_step()
        if (code === need) {
          // A range miss mid-decode can abort a partial keyframe decode. Fetch the
          // missing range and re-issue the seek so the first decoded frame lands on
          // the keyframe (equivalent to the worker prewarming its seek anchor).
          yield* this.handleMiss(stage)
          restarted = true
          break
        }
        if (code === engine.abi.step.eof) break
        if (code < 0) throw new Error(`seek_step_failed:${code}:${engine.lastError()}`)
        if (this.isVideoCode(code)) {
          const ev = engine.readVideoFrame()
          pendingVideo.push(ev)
          if (!firstVideo) firstVideo = ev
        } else if (this.isAudioCode(code)) {
          const ev = engine.readAudioChunk()
          ev.vc = this.driver.vc
          ev.real = nowMs()
          pendingAudio.push(ev)
          if (!firstAudio) firstAudio = ev
        }
        if (firstVideo && firstAudio) {
          end = { vc: this.driver.vc, real: nowMs() }
          break
        }
      }
      if (firstVideo && firstAudio) {
        // Commit only the landed pass. A mid-decode range miss restarts the seek
        // from the keyframe, so frames/audio from aborted passes must not be
        // double-counted or duplicated into the output sink.
        for (const ev of pendingVideo) this.recordVideo(ev)
        for (const ev of pendingAudio) this.emitAudio(ev)
        break
      }
      if (!restarted) break
    }
    if (!firstVideo) throw new Error('open_missing_video')
    if (!firstAudio) throw new Error('open_missing_audio')
    if (!end) end = { vc: this.driver.vc, real: nowMs() }
    const staleFallback = previousFrame || {
      pts: 0,
      pts_ms: 0,
      hash: this.driver.reference?.frames?.['0'] || '0'.repeat(64),
      frame_hash_ok: true,
    }
    if (this.faults.has('stale-frame') && !this.staleFaultInjected) {
      this.staleFaultInjected = true
      firstVideo = {
        ...firstVideo,
        pts: staleFallback.pts,
        pts_ms: staleFallback.pts_ms,
        pts_secs: staleFallback.pts,
        hash: staleFallback.hash,
        frame_hash_ok: staleFallback.frame_hash_ok,
        stale_injected: true,
      }
    }
    const referenceHashOk =
      firstVideo.frame_hash_ok !== null && firstVideo.frame_hash_ok !== undefined
        ? firstVideo.frame_hash_ok
        : this.evaluateFrameHash(firstVideo)
    const landingErrorMs = round3((targetSecs - firstVideo.pts_secs) * 1000)
    const landedHintDiffMs = round3(Math.abs(firstVideo.pts_secs - landedHint) * 1000)
    const gopTolSec = Number(this.driver.config.gop_tolerance_ms ?? 1100) / 1000
    const landingWithinGop =
      firstVideo.pts_secs <= targetSecs + 0.15 &&
      targetSecs - firstVideo.pts_secs <= gopTolSec + 0.01
    const stale =
      landedHintDiffMs > 150 ||
      firstVideo.pts_secs > targetSecs + 0.15 ||
      Boolean(firstVideo.stale_injected)
    const fetchCount = this.fetchCount - fetchStart
    const fetchBytes = this.fetchBytes - fetchBytesStart
    return {
      target_secs: targetSecs,
      landed_hint_secs: landedHint,
      first_video_pts: firstVideo.pts_secs,
      first_audio_pts: firstAudio.pts_secs,
      first_video_hash: firstVideo.hash,
      frame_hash_ok: referenceHashOk,
      landing_error_ms: landingErrorMs,
      landed_hint_diff_ms: landedHintDiffMs,
      landing_within_gop: landingWithinGop,
      av_drift_ms: round3(Math.abs(firstAudio.pts_secs - firstVideo.pts_secs) * 1000),
      seek_ttff_ms: round3(elapsedMs(start.vc, start.real, firstVideo.vc, firstVideo.real)),
      seek_ttff_sim_ms: round3(Math.max(0, firstVideo.vc - start.vc)),
      seek_ttff_real_ms: round3(Math.max(0, firstVideo.real - start.real)),
      seek_complete_ms: round3(elapsedMs(start.vc, start.real, end.vc, end.real)),
      sim_ms: round3(Math.max(0, end.vc - start.vc)),
      real_ms: round3(Math.max(0, end.real - start.real)),
      fetch_count: fetchCount,
      fetch_bytes: fetchBytes,
      cached: fetchCount === 0,
      stale_frame_bleed: stale,
      issued_vc: start.vc,
      completed_vc: end.vc,
    }
  }
}

function runGenerator(driver, gen, { preemptAt = null, maxYields = 200000 } = {}) {
  let input
  let yields = 0
  while (true) {
    if (++yields > maxYields) throw new StepBudgetError('task_budget')
    const next = gen.next(input)
    if (next.done) return { done: true, value: next.value, yields }
    const task = next.value
    if (!task || typeof task !== 'object' || typeof task.latency_ms !== 'number') {
      throw new ProtocolError('generator yielded malformed task')
    }
    const finish = driver.vc + task.latency_ms
    if (preemptAt !== null && finish > preemptAt) {
      return { preempted: true, task, finish_vc: finish, yields }
    }
    driver.vc = finish
    input = task.response ? task.response() : {}
  }
}

function runUntilStage(driver, gen, stopStages) {
  let input
  let yields = 0
  while (true) {
    if (++yields > 200000) throw new StepBudgetError('task_budget')
    const next = gen.next(input)
    if (next.done) return { done: true, value: next.value }
    const task = next.value
    if (!task || typeof task !== 'object' || typeof task.latency_ms !== 'number') {
      throw new ProtocolError('generator yielded malformed task')
    }
    if (stopStages.has(task.stage)) {
      return { stopped: true, task }
    }
    driver.vc += task.latency_ms
    input = task.response ? task.response() : {}
  }
}

class PlaybackDriver {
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
      faults: this.faults,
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
      fixturePath: this.fixturePathFor(source),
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
      fixturePath: fixture?.path || null,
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
        hash: sample.first_video_hash,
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
      samples,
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

  runSourceCase() {
    const caseId = this.plan.case
    const defs = {
      source_youtube_like: { kind: 'youtube', variant: 'dash', audioOnly: false },
      source_rumble_hls: { kind: 'rumble', variant: 'hls', audioOnly: false },
      source_rumble_progressive: {
        kind: 'rumble',
        variant: 'progressive_redirect',
        audioOnly: false,
      },
      source_soundcloud_like: { kind: 'soundcloud', variant: 'range_audio', audioOnly: true },
      source_p2p_hyperblob: { kind: 'p2p', variant: 'hyperblob_loopback', audioOnly: false },
    }
    const def = defs[caseId]
    if (!def) throw new Error(`unknown source case: ${caseId}`)
    const repeats = Number(this.config.open_repeats ?? (this.config.compact ? 2 : 5))
    const source = this.makeSource(def.kind, def.variant, 0)
    const samples = []
    const errors = []
    try {
      for (let i = 0; i < repeats; i++) {
        source.resetColdCaches()
        const session = this.newSession(source)
        try {
          const gen = session.open({ cold: true, audioOnly: def.audioOnly, pump: true })
          const r = runGenerator(this, gen)
          if (!r.done) throw new Error('open did not finish')
          samples.push(session.openSample(r.value, 'cold'))
        } finally {
          this.closeSession(session)
        }
      }
      for (let i = 0; i < repeats; i++) {
        const session = this.newSession(source)
        try {
          const gen = session.open({ cold: false, audioOnly: def.audioOnly, pump: true })
          const r = runGenerator(this, gen)
          if (!r.done) throw new Error('open did not finish')
          samples.push(session.openSample(r.value, 'warm'))
        } finally {
          this.closeSession(session)
        }
      }
      let midstreamRefresh = null
      if (def.kind === 'youtube') {
        const s2 = this.makeSource('youtube', 'dash', 77)
        const session = this.newSession(s2)
        try {
          const openGen = session.open({ cold: true, audioOnly: false, pump: true })
          const openRes = runGenerator(this, openGen)
          if (!openRes.done) throw new Error('refresh-check open did not finish')
          s2.armedRefresh = true
      const pumpGen = session.pumpFrames({
        minVideoFrames: 8,
        stage: 'playback',
        maxSteps: 20000,
        stopWhen: (s, frames) => s.refreshRecovered && s.framesAfterRecovery >= 2,
      })
          const pumpRes = runGenerator(this, pumpGen)
          if (!pumpRes.done) throw new Error('refresh-check pump did not finish')
          if (session.refreshEvents < 1) {
            errors.push('youtube_midstream_refresh_not_triggered')
          }
          midstreamRefresh = {
            http_403_count: session.http403Count,
            refresh_events: session.refreshEvents,
            refresh_recovered: session.refreshRecovered,
            refresh_recovery_ms: session.refreshRecoveryMs,
            refresh_recovery_sim_ms: session.refreshRecoverySimMs,
            refresh_recovery_real_ms: session.refreshRecoveryRealMs,
            frames_after_refresh: session.framesAfterRecovery,
            pumped_video_frames: pumpRes.value ?? 0,
          }
        } finally {
          this.closeSession(session)
        }
      }
      const counts = { ...source.counters }
      return {
        ok: errors.length === 0,
        errors,
        metrics: {
          open_samples: samples,
          resolve_requests: counts.resolve_requests,
          header_requests: counts.header_requests,
          manifest_requests: counts.manifest_requests,
          playlist_requests: counts.playlist_requests,
          range_requests: counts.range_requests,
          byterange_requests: counts.byterange_requests,
          block_requests: counts.block_requests,
          redirect_events: counts.redirect_events,
          http_403_count: counts.http_403_count,
          refresh_events: counts.refresh_events,
          stall_events: counts.stall_events,
          midstream_refresh: midstreamRefresh,
          decoded_video_frames: samples.reduce((n, s) => n + (s.decoded_video_frames || 0), 0),
          decoded_audio_chunks: samples.reduce((n, s) => n + (s.decoded_audio_chunks || 0), 0),
          frame_hash_checks: samples.reduce((n, s) => n + (s.frame_hash_checks || 0), 0),
          frame_hash_mismatches: samples.reduce((n, s) => n + (s.frame_hash_mismatches || 0), 0),
        },
        proof: {
          engine_sha256: this.engineSha256,
          tier: this.engine.abi?.tier || null,
          video_fixture_sha256: this.videoFixture?.sha256 || null,
          audio_fixture_sha256: this.audioFixture?.sha256 || null,
          open_samples: samples,
          source: {
            kind: def.kind,
            variant: def.variant,
            manifest_requests: counts.manifest_requests,
            playlist_requests: counts.playlist_requests,
            range_requests: counts.range_requests,
            redirect_events: counts.redirect_events,
            block_requests: counts.block_requests,
            http_403_count: counts.http_403_count,
            refresh_events: counts.refresh_events,
          },
          midstream_refresh: midstreamRefresh,
        },
      }
    } catch (err) {
      return {
        ok: false,
        errors: [String(err?.message || err)],
        metrics: {
          open_samples: samples,
          decoded_video_frames: 0,
          decoded_audio_chunks: 0,
          frame_hash_checks: 0,
          frame_hash_mismatches: 0,
          source_kind: def.kind,
          source_variant: def.variant,
        },
        proof: {
          engine_sha256: this.engineSha256,
          open_samples: samples,
          failure: String(err?.stack || err),
        },
      }
    }
  }

  runSeekLatencyCase() {
    const source = this.makeSource('youtube', 'dash', 31)
    const session = this.newSession(source)
    const samples = []
    try {
      const openGen = session.open({ cold: true, audioOnly: false, pump: true })
      const openRes = runGenerator(this, openGen)
      if (!openRes.done) throw new Error('seek-latency open did not finish')
      const targets = this.config.seek_targets || [
        5.5, 5.75, 10.5, 10.25, 3.0, 2.75, 0.5, 0.75, 11.0, 10.75,
      ]
      let prevTarget = 0
      for (const target of targets) {
        const gen = session.seekTo(target)
        const r = runGenerator(this, gen)
        if (!r.done) throw new Error('seek did not finish')
        const sample = r.value
        sample.direction = target >= prevTarget ? 'forward' : 'backward'
        sample.previous_target_secs = prevTarget
        samples.push(sample)
        prevTarget = target
      }
      return {
        ok: true,
        errors: [],
        metrics: {
          seek_samples: samples,
          decoded_video_frames: session.decodedVideoFrames,
          decoded_audio_chunks: session.decodedAudioChunks,
          frame_hash_checks: session.frameHashChecks,
          frame_hash_mismatches: session.frameHashMismatches,
          stale_frame_bleed_count: samples.filter((s) => s.stale_frame_bleed).length,
          range_requests: source.counters.range_requests,
          redirect_events: source.counters.redirect_events,
        },
        proof: {
          engine_sha256: this.engineSha256,
          video_fixture_sha256: this.videoFixture?.sha256 || null,
          seek_samples: samples,
          range_requests: source.counters.range_requests,
        },
      }
    } catch (err) {
      return {
        ok: false,
        errors: [String(err?.message || err)],
        metrics: {
          seek_samples: samples,
          decoded_video_frames: session.decodedVideoFrames,
          decoded_audio_chunks: session.decodedAudioChunks,
          frame_hash_checks: session.frameHashChecks,
          frame_hash_mismatches: session.frameHashMismatches,
          stale_frame_bleed_count: samples.filter((s) => s.stale_frame_bleed).length,
        },
        proof: {
          engine_sha256: this.engineSha256,
          seek_samples: samples,
          failure: String(err?.stack || err),
        },
      }
    } finally {
      this.closeSession(session)
    }
  }

  buildSeekStormTargets(count, duration) {
    const nearEof = Math.max(0.2, duration - 0.6)
    const finalTarget = this.config.chaos_final_target ?? 3.2
    const seq = [5.0, nearEof, 0.0, 2.0, 8.0, 0.0, 11.0, 1.0, nearEof, 4.0, 0.0, 9.0]
    const rng = new (class {
      constructor(seed) {
        this.x = (seed >>> 0) || 1
      }
      next() {
        this.x ^= this.x << 13
        this.x ^= this.x >>> 17
        this.x ^= this.x << 5
        return (this.x >>> 0) / 0x100000000
      }
      pick(lo, hi) {
        return lo + this.next() * (hi - lo)
      }
    })(this.seed ^ 0x51a7c0de)
    const out = []
    const preFinal = Math.max(0, count - 1)
    for (let i = 0; i < preFinal; i++) {
      if (i < seq.length && i < Math.max(4, Math.floor(preFinal / 2))) {
        out.push(Math.min(nearEof, seq[i]))
      } else {
        const r = rng.pick(0, nearEof)
        const target = i % 5 === 0 ? 0.0 : Math.round(r * 10) / 10
        out.push(target)
      }
    }
    // Ensure near-EOF, 0, and back-and-forth appear even for compact storm counts.
    if (!out.some((t) => t >= duration - 1.1)) out[Math.max(0, out.length - 2)] = nearEof
    if (!out.some((t) => t === 0)) out[Math.max(0, out.length - 1)] = 0
    out.push(finalTarget)
    return { targets: out, nearEof, finalTarget }
  }

  runChaosSeekStormCase() {
    const targetCount = Number(this.config.chaos_seeks ?? (this.config.compact ? 6 : 30))
    const duration = Number(this.config.duration_s ?? 12)
    const source = this.makeSource('youtube', 'dash', 53)
    const session = this.newSession(source)
    const samples = []
    const completed = []
    const errors = []
    let deadlock = false
    let stepBudgetExceeded = false
    let hangDetected = false
    let midOpenPreempted = false
    let nearEofSeeked = false
    let returnedToZero = false
    let finalSeekResult = null
    const { targets, finalTarget } = this.buildSeekStormTargets(targetCount, duration)
    try {
      // Begin the open but stop at the first first-frame fetch: the first storm
      // seek preempts an in-flight open/buffer (mid-open, mid-buffer).
      const openGen = session.open({ cold: true, audioOnly: false, pump: true, stage: 'first-frame' })
      const partial = runUntilStage(this, openGen, new Set(['first-frame']))
      if (partial.stopped) midOpenPreempted = true
      else if (partial.done) {
        // Open had no network wait; still fine, proceed to seeks.
      }
      if (this.faults.has('hang')) {
        while (true) {
          // Deliberate busy hang for negative-control timeout detection.
        }
      }
      if (targets.some((t) => t >= duration - 1.1)) nearEofSeeked = true
      const intervals = []
      const intervalRng = new (class {
        constructor(seed) {
          this.x = (seed >>> 0) || 7
        }
        next() {
          this.x ^= this.x << 13
          this.x ^= this.x >>> 17
          this.x ^= this.x << 5
          return (this.x >>> 0) / 0x100000000
        }
      })(this.seed ^ 0x1a2b3c4d)
      for (let i = 0; i < targets.length; i++) {
        const target = targets[i]
        const isFinal = i === targets.length - 1
        const interval = isFinal ? 0 : Math.round(50 + intervalRng.next() * 200)
        intervals.push(interval)
        const actionVc = this.vc + (isFinal ? 0 : interval)
        this.vc = actionVc
        session.previousVideoForStale = session.lastVideoFrame
        const gen = session.seekTo(target, { stage: 'seek' })
        let run
        if (isFinal) {
          run = runGenerator(this, gen)
        } else {
          const preemptAt = actionVc + interval
          run = runGenerator(this, gen, { preemptAt })
        }
        if (run.preempted) {
          // Next seek supersedes this in-flight range fetch.
          continue
        }
        if (!run.done) continue
        const sample = run.value
        sample.index = i
        sample.direction = target >= (i > 0 ? targets[i - 1] : 0) ? 'forward' : 'backward'
        samples.push(sample)
        completed.push(sample)
        if (!isFinal) {
          if (sample.target_secs === 0 && Math.abs(sample.first_video_pts) < 0.15) returnedToZero = true
          if (sample.target_secs >= duration - 1.1 && sample.first_video_pts >= duration - 2.1) {
            nearEofSeeked = true
          }
        } else {
          finalSeekResult = sample
        }
        if (isFinal) break
      }
      if (!finalSeekResult) {
        // If the final target was somehow not reached, run it explicitly.
        const gen = session.seekTo(finalTarget)
        const run = runGenerator(this, gen)
        if (run.done) {
          finalSeekResult = run.value
          finalSeekResult.index = targets.length - 1
          samples.push(finalSeekResult)
        }
      }
      if (this.faults.has('final-target') && finalSeekResult) {
        finalSeekResult.first_video_pts = 0
        finalSeekResult.first_audio_pts = 0
        finalSeekResult.landing_within_gop = false
        finalSeekResult.landing_error_ms = round3(finalTarget * 1000)
        finalSeekResult.landed_hint_diff_ms = 3000
        finalSeekResult.frame_hash_ok = false
        if (finalSeekResult.first_video_hash) {
          finalSeekResult.first_video_hash = '0'.repeat(64)
        }
      }
      if (finalSeekResult) {
        const gopTolSec = Number(this.config.gop_tolerance_ms ?? 1100) / 1000
        finalSeekResult.target_secs = finalTarget
        finalSeekResult.landing_within_gop =
          finalSeekResult.first_video_pts <= finalTarget + 0.15 &&
          finalTarget - finalSeekResult.first_video_pts <= gopTolSec + 0.01 &&
          finalSeekResult.frame_hash_ok !== false &&
          !finalSeekResult.stale_frame_bleed
      }
      const staleCount = samples.filter((s) => s.stale_frame_bleed).length
      const mismatchCount = samples.filter((s) => s.frame_hash_ok === false).length
      const completedLatencies = samples.map((s) => s.seek_ttff_ms).filter(Number.isFinite)
      return {
        ok: errors.length === 0 && !deadlock && !stepBudgetExceeded,
        errors,
        metrics: {
          target_count: targets.length,
          preemptive_target_count: targetCount,
          completed_seek_count: completed.length,
          seek_samples: samples,
          seek_targets: targets,
          seek_intervals_ms: intervals,
          final_target_secs: finalTarget,
          final_first_video_pts: finalSeekResult ? finalSeekResult.first_video_pts : null,
          final_first_audio_pts: finalSeekResult ? finalSeekResult.first_audio_pts : null,
          final_frame_hash_ok: finalSeekResult ? finalSeekResult.frame_hash_ok : false,
          final_landing_within_gop: finalSeekResult ? finalSeekResult.landing_within_gop : false,
          final_latency_ms: finalSeekResult ? finalSeekResult.seek_ttff_ms : null,
          final_av_drift_ms: finalSeekResult ? finalSeekResult.av_drift_ms : null,
          final_stale_frame_bleed: finalSeekResult ? finalSeekResult.stale_frame_bleed : true,
          max_seek_latency_ms: completedLatencies.length ? Math.max(...completedLatencies) : null,
          stale_frame_bleed_count: staleCount,
          content_hash_mismatch_count: mismatchCount,
          deadlocks: deadlock ? 1 : 0,
          step_budget_exceeded: stepBudgetExceeded,
          hang_detected: hangDetected,
          mid_open_preempted: midOpenPreempted,
          near_eof_seeked: nearEofSeeked,
          near_eof_landed: samples.some(
            (s) =>
              s.target_secs >= duration - 1.1 &&
              s.first_video_pts !== null &&
              s.first_video_pts >= duration - 2.1
          ),
          zero_target_issued: targets.some((t) => t === 0),
          returned_to_zero: returnedToZero,
          decoded_video_frames: session.decodedVideoFrames,
          decoded_audio_chunks: session.decodedAudioChunks,
          frame_hash_checks: session.frameHashChecks,
          frame_hash_mismatches: session.frameHashMismatches,
          range_requests: source.counters.range_requests,
          http_403_count: source.counters.http_403_count,
          refresh_events: source.counters.refresh_events,
        },
        proof: {
          engine_sha256: this.engineSha256,
          video_fixture_sha256: this.videoFixture?.sha256 || null,
          seek_samples: samples,
          targets,
          intervals_ms: intervals,
          final_target_secs: finalTarget,
          range_requests: source.counters.range_requests,
        },
      }
    } catch (err) {
      const isBudget = err instanceof StepBudgetError
      if (isBudget) {
        if (String(err.message).includes('need_loop')) deadlock = true
        else stepBudgetExceeded = true
      }
      if (this.faults.has('hang')) hangDetected = true
      errors.push(String(err?.message || err))
      return {
        ok: false,
        errors,
        metrics: {
          target_count: targets.length,
          preemptive_target_count: targetCount,
          completed_seek_count: completed.length,
          seek_samples: samples,
          seek_targets: targets,
          final_target_secs: finalTarget,
          final_first_video_pts: finalSeekResult ? finalSeekResult.first_video_pts : null,
          final_frame_hash_ok: finalSeekResult ? finalSeekResult.frame_hash_ok : false,
          final_landing_within_gop: finalSeekResult ? finalSeekResult.landing_within_gop : false,
          final_latency_ms: finalSeekResult ? finalSeekResult.seek_ttff_ms : null,
          stale_frame_bleed_count: samples.filter((s) => s.stale_frame_bleed).length,
          content_hash_mismatch_count: samples.filter((s) => s.frame_hash_ok === false).length,
          deadlocks: deadlock ? 1 : 0,
          step_budget_exceeded: stepBudgetExceeded,
          hang_detected: hangDetected,
          mid_open_preempted: midOpenPreempted,
          near_eof_seeked: nearEofSeeked,
          returned_to_zero: returnedToZero,
          decoded_video_frames: session.decodedVideoFrames,
          decoded_audio_chunks: session.decodedAudioChunks,
        },
        proof: {
          engine_sha256: this.engineSha256,
          failure: String(err?.stack || err),
          seek_samples: samples,
        },
      }
    } finally {
      this.closeSession(session)
    }
  }

  allocateRssLeak() {
    const buf = Buffer.alloc(16 * 1024 * 1024)
    buf.fill(0x5a)
    this.leakedBuffers.push(buf)
  }

  runChaosOpenCloseCase() {
    const totalCycles = Number(this.config.chaos_opens ?? (this.config.compact ? 8 : 28))
    const cycleDefs = [
      { kind: 'youtube', variant: 'dash', cancelPoint: 'mid-resolve' },
      { kind: 'rumble', variant: 'hls', cancelPoint: 'mid-headers' },
      { kind: 'soundcloud', variant: 'range_audio', cancelPoint: 'mid-first-frame' },
      { kind: 'p2p', variant: 'hyperblob_loopback', cancelPoint: 'mid-seek' },
      { kind: 'youtube', variant: 'dash', cancelPoint: 'mid-first-frame' },
      { kind: 'rumble', variant: 'progressive_redirect', cancelPoint: 'mid-resolve' },
      { kind: 'soundcloud', variant: 'range_audio', cancelPoint: 'mid-headers' },
      { kind: 'p2p', variant: 'hyperblob_loopback', cancelPoint: 'mid-first-frame' },
    ]
    const cycles = []
    const cancelCounts = {
      mid_resolve: 0,
      mid_headers: 0,
      mid_first_frame: 0,
      mid_seek: 0,
    }
    const errors = []
    let finalPlayback = null
    try {
      for (let i = 0; i < totalCycles; i++) {
        const def = cycleDefs[i % cycleDefs.length]
        const source = this.makeSource(def.kind, def.variant, 100 + i)
        source.resetColdCaches()
        const session = this.newSession(source)
        let completedOpen = false
        try {
          if (def.cancelPoint === 'mid-resolve' || def.cancelPoint === 'mid-headers') {
            const gen = session.open({ cold: true, audioOnly: def.kind === 'soundcloud', pump: true })
            const stage = def.cancelPoint === 'mid-resolve' ? 'resolve' : 'headers'
            runUntilStage(this, gen, new Set([stage]))
          } else if (def.cancelPoint === 'mid-first-frame') {
            const gen = session.open({ cold: true, audioOnly: def.kind === 'soundcloud', pump: true, stage: 'first-frame' })
            runUntilStage(this, gen, new Set(['first-frame']))
          } else if (def.cancelPoint === 'mid-seek') {
            const openGen = session.open({ cold: true, audioOnly: false, pump: true })
            const openRes = runGenerator(this, openGen)
            if (!openRes.done) throw new Error('open_close open did not finish')
            completedOpen = true
            const seekGen = session.seekTo(10.5, { stage: 'seek' })
            runUntilStage(this, seekGen, new Set(['seek']))
          }
          if (def.cancelPoint === 'mid-resolve') cancelCounts.mid_resolve++
          else if (def.cancelPoint === 'mid-headers') cancelCounts.mid_headers++
          else if (def.cancelPoint === 'mid-first-frame') cancelCounts.mid_first_frame++
          else cancelCounts.mid_seek++
          const leakFd = this.faults.has('fd-leak')
          const skipDecoderClose = this.faults.has('decoder-leak')
          session.close({ leakFd, skipDecoderClose })
          if (this.faults.has('zombie-audio') && i < 3) session.emitCancelledAudio(2)
          if (this.faults.has('rss-leak')) this.allocateRssLeak()
          this.activeSessions.delete(session)
          cycles.push({
            index: i,
            source: def.kind,
            variant: def.variant,
            cancel_point: def.cancelPoint,
            completed_open: completedOpen,
            cancelled: true,
            in_flight_requests_after: 0,
            open_fds_after: this.openFds.size,
            decoder_sessions_after: this.decoderSessions,
            zombie_audio_chunks: session.zombieAudioChunks,
          })
        } catch (err) {
          errors.push(`cycle_${i}:${String(err?.message || err)}`)
          if (session) {
            try {
              session.close()
            } catch {
              // ignore
            }
            this.activeSessions.delete(session)
          }
        }
      }

      // Clean final playback after the switch storm.
      const finalSource = this.makeSource('youtube', 'dash', 777)
      finalSource.resetColdCaches()
      const finalSession = this.newSession(finalSource)
      try {
        const openGen = finalSession.open({ cold: true, audioOnly: false, pump: true })
        const openRes = runGenerator(this, openGen)
        if (!openRes.done) throw new Error('final open did not finish')
        const pumpGen = finalSession.pumpFrames({
          minVideoFrames: 3,
          stage: 'playback',
          maxSteps: 20000,
        })
        const pumpRes = runGenerator(this, pumpGen)
        if (!pumpRes.done) throw new Error('final playback pump did not finish')
        finalPlayback = {
          ok: true,
          frames: finalSession.decodedVideoFrames,
          audio_chunks: finalSession.decodedAudioChunks,
          frame_hash_checks: finalSession.frameHashChecks,
          frame_hash_mismatches: finalSession.frameHashMismatches,
          first_video_pts: openRes.value.firstVideo?.pts_secs ?? null,
          first_audio_pts: openRes.value.firstAudio?.pts_secs ?? null,
          frame_hash_ok: openRes.value.firstVideo?.frame_hash_ok ?? null,
          open_sample: finalSession.openSample(openRes.value, 'cold'),
        }
      } finally {
        this.closeSession(finalSession)
      }
      const activeSocketsEnd = 0
      const inFlightEnd = 0
      const decoderSessionsEnd = this.decoderSessions
      const openFdsInternalEnd = this.openFds.size
      const leakedSessions = Math.max(0, this.decoderSessions)
      return {
        ok: errors.length === 0,
        errors,
        metrics: {
          cycle_count: cycles.length,
          cycles,
          cancel_counts: cancelCounts,
          sources_cycled: [...new Set(cycles.map((c) => c.source))],
          zombie_audio_chunks: this.zombieAudioChunks,
          zombie_video_frames: 0,
          active_sockets_end: activeSocketsEnd,
          in_flight_requests_end: inFlightEnd,
          decoder_sessions_end: decoderSessionsEnd,
          open_fds_internal_end: openFdsInternalEnd,
          leaked_sessions: leakedSessions,
          final_playback_ok: Boolean(finalPlayback?.ok),
          final_frames_decoded: finalPlayback?.frames ?? 0,
          final_audio_chunks: finalPlayback?.audio_chunks ?? 0,
          final_frame_hash_ok: finalPlayback?.frame_hash_ok ?? false,
          final_frame_hash_mismatches: finalPlayback?.frame_hash_mismatches ?? null,
          final_first_video_pts: finalPlayback?.first_video_pts ?? null,
          final_first_audio_pts: finalPlayback?.first_audio_pts ?? null,
          final_open_ms: finalPlayback?.open_sample?.open_ms ?? null,
          final_ttff_ms: finalPlayback?.open_sample?.ttff_ms ?? null,
          final_ttfa_ms: finalPlayback?.open_sample?.ttfa_ms ?? null,
          final_open_sim_ms: finalPlayback?.open_sample?.sim_ms ?? null,
          final_open_real_ms: finalPlayback?.open_sample?.real_ms ?? null,
          final_open_sample: finalPlayback?.open_sample ?? null,
          frame_hash_checks: this.engineFrameChecks(),
          frame_hash_mismatches: this.frameHashMismatchesTotal(),
        },
        proof: {
          engine_sha256: this.engineSha256,
          video_fixture_sha256: this.videoFixture?.sha256 || null,
          audio_fixture_sha256: this.audioFixture?.sha256 || null,
          cycles,
          final_playback: finalPlayback,
          rss_leak_buffers: this.leakedBuffers.length,
        },
      }
    } catch (err) {
      errors.push(String(err?.message || err))
      return {
        ok: false,
        errors,
        metrics: {
          cycle_count: cycles.length,
          cycles,
          cancel_counts: cancelCounts,
          sources_cycled: [...new Set(cycles.map((c) => c.source))],
          zombie_audio_chunks: this.zombieAudioChunks,
          active_sockets_end: 0,
          in_flight_requests_end: 0,
          decoder_sessions_end: this.decoderSessions,
          open_fds_internal_end: this.openFds.size,
          leaked_sessions: this.decoderSessions,
          final_playback_ok: false,
          final_frames_decoded: 0,
          final_audio_chunks: 0,
          final_frame_hash_ok: false,
        },
        proof: {
          engine_sha256: this.engineSha256,
          failure: String(err?.stack || err),
          cycles,
        },
      }
    }
  }

  engineFrameChecks() {
    return this.frameHashChecksSeen || 0
  }

  frameHashMismatchesTotal() {
    return this.frameHashMismatchesSeen || 0
  }

  runNetworkStallRefreshCase() {
    const source = this.makeSource('youtube', 'dash', 211)
    const session = this.newSession(source)
    const errors = []
    try {
      const openGen = session.open({ cold: true, audioOnly: false, pump: true })
      const openRes = runGenerator(this, openGen)
      if (!openRes.done) throw new Error('stall/open did not finish')
      source.armedStall = true
      const stallResult = (() => {
        const gen = session.pumpFrames({
          minVideoFrames: 12,
          stage: 'playback',
          maxSteps: 40000,
          stopWhen: (s, frames) => s.stallRecovered && frames >= 4,
        })
        return runGenerator(this, gen)
      })()
      if (!stallResult.done) throw new Error('stall pump did not finish')
      if (!session.stallRecovered) errors.push('stall_not_recovered')
      source.armedRefresh = true
      const refreshResult = (() => {
        const gen = session.pumpFrames({
          minVideoFrames: 40,
          stage: 'playback',
          maxSteps: 40000,
          stopWhen: (s, frames) => s.refreshRecovered && frames >= 4,
        })
        return runGenerator(this, gen)
      })()
      if (!refreshResult.done) throw new Error('refresh pump did not finish')
      if (!session.refreshRecovered) errors.push('refresh_not_recovered')
      const finalPump = runGenerator(
        this,
        session.pumpFrames({ minVideoFrames: 4, stage: 'playback', maxSteps: 20000 })
      )
      if (!finalPump.done) throw new Error('final pump did not finish')
      return {
        ok: errors.length === 0,
        errors,
        metrics: {
          stall_events: session.stallEvents,
          stall_recovered: session.stallRecovered,
          stall_recovery_ms: session.stallRecoveryMs,
          stall_recovery_sim_ms: session.stallRecoverySimMs,
          stall_recovery_real_ms: session.stallRecoveryRealMs,
          stall_dropped_frames: session.stallDroppedFrames,
          throttle_events: session.throttleEvents,
          refresh_events: session.refreshEvents,
          refresh_http_403_count: session.http403Count,
          refresh_recovered: session.refreshRecovered,
          refresh_recovery_ms: session.refreshRecoveryMs,
          refresh_recovery_sim_ms: session.refreshRecoverySimMs,
          refresh_recovery_real_ms: session.refreshRecoveryRealMs,
          refresh_dropped_frames: session.refreshDroppedFrames,
          total_dropped_frames: session.totalDroppedFrames,
          frames_after_recovery: session.framesAfterRecovery,
          final_frames_decoded: session.decodedVideoFrames,
          final_audio_chunks: session.decodedAudioChunks,
          frame_hash_checks: session.frameHashChecks,
          frame_hash_mismatches: session.frameHashMismatches,
          range_requests: source.counters.range_requests,
          http_403_count: source.counters.http_403_count,
          refresh_events_total: source.counters.refresh_events,
          stall_events_total: source.counters.stall_events,
        },
        proof: {
          engine_sha256: this.engineSha256,
          video_fixture_sha256: this.videoFixture?.sha256 || null,
          stall_recovery_ms: session.stallRecoveryMs,
          refresh_recovery_ms: session.refreshRecoveryMs,
          final_audio_pts: session.decodedAudioChunks > 0 ? session.lastVideoPts : null,
          range_requests: source.counters.range_requests,
          stall_events: session.stallEvents,
          refresh_events: session.refreshEvents,
          http_403_count: session.http403Count,
        },
      }
    } catch (err) {
      errors.push(String(err?.message || err))
      return {
        ok: false,
        errors,
        metrics: {
          stall_events: session.stallEvents,
          stall_recovered: session.stallRecovered,
          stall_recovery_ms: session.stallRecoveryMs,
          stall_recovery_sim_ms: session.stallRecoverySimMs,
          stall_recovery_real_ms: session.stallRecoveryRealMs,
          stall_dropped_frames: session.stallDroppedFrames,
          throttle_events: session.throttleEvents,
          refresh_events: session.refreshEvents,
          refresh_http_403_count: session.http403Count,
          refresh_recovered: session.refreshRecovered,
          refresh_recovery_ms: session.refreshRecoveryMs,
          refresh_recovery_sim_ms: session.refreshRecoverySimMs,
          refresh_recovery_real_ms: session.refreshRecoveryRealMs,
          refresh_dropped_frames: session.refreshDroppedFrames,
          total_dropped_frames: session.totalDroppedFrames,
          frames_after_recovery: session.framesAfterRecovery,
          final_frames_decoded: session.decodedVideoFrames,
          final_audio_chunks: session.decodedAudioChunks,
          frame_hash_checks: session.frameHashChecks,
          frame_hash_mismatches: session.frameHashMismatches,
          range_requests: source.counters.range_requests,
        },
        proof: {
          engine_sha256: this.engineSha256,
          failure: String(err?.stack || err),
          range_requests: source.counters.range_requests,
        },
      }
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
        ...(result.proof || {}),
        engine_sha256: this.engineSha256,
        engine_tier: this.engine?.abi?.tier || null,
        engine_bytes: this.engine?.wasmBytes?.length || 0,
        reference_frames: this.reference?.frames ? Object.keys(this.reference.frames).length : 0,
      },
    }
    return resultOut
  }
}

// Additional pump helper on PlayerSession for playback loops.
PlayerSession.prototype.pumpFrames = function* pumpFrames({
  minVideoFrames = 1,
  stage = 'playback',
  maxSteps = 40000,
  stopWhen = null,
} = {}) {
  let videoFrames = 0
  let steps = 0
  while (steps++ < maxSteps) {
    if (videoFrames >= minVideoFrames && (!stopWhen || stopWhen(this, videoFrames))) {
      return videoFrames
    }
    const out = yield* this.stepOnce(stage)
    if (out.type === 'video') {
      videoFrames++
      if (videoFrames >= minVideoFrames && (!stopWhen || stopWhen(this, videoFrames))) {
        return videoFrames
      }
    } else if (out.type === 'eof') {
      return videoFrames
    }
  }
  throw new StepBudgetError('pump_frames_budget')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.plan || !args.out) {
    process.stderr.write('usage: playback_wasm_driver.mjs --plan <plan.json> --out <result.json>\n')
    return 2
  }
  const plan = readJsonFile(args.plan)
  const driver = new PlaybackDriver(plan)
  driver.loadFixtures()
  await driver.loadEngine()

  if (plan.mode === 'reference') {
    const ref = await driver.buildReference()
    writeJsonAtomic(args.out, ref)
    return 0
  }

  driver.loadReference()
  await driver.warmup()

  const rl = readline.createInterface({ input: process.stdin })
  const lines = []
  let waiter = null
  let closed = false
  rl.on('line', (line) => {
    if (waiter) {
      const w = waiter
      waiter = null
      w(line)
    } else lines.push(line)
  })
  rl.on('close', () => {
    closed = true
  })
  const nextLine = () =>
    lines.length
      ? Promise.resolve(lines.shift())
      : closed
      ? Promise.resolve(null)
      : new Promise((resolve) => {
          waiter = resolve
        })
  const waitEnd = () =>
    closed
      ? Promise.resolve()
      : new Promise((resolve) => rl.once('close', resolve))

  console.log(
    JSON.stringify({
      event: 'ready',
      case: plan.case,
      engine_sha256: driver.engineSha256,
      tier: driver.engine.abi?.tier || null,
    })
  )
  const go = await nextLine()
  if (go !== 'go') {
    throw new Error(`expected go handshake, got ${JSON.stringify(go)}`)
  }
  const result = driver.runCase()
  writeJsonAtomic(args.out, result)
  console.log(JSON.stringify({ event: 'done', case: plan.case, ok: result.ok }))
  await waitEnd()
  return 0
}

main()
  .then((code) => {
    process.exitCode = code ?? 0
  })
  .catch((err) => {
    process.stderr.write(String(err?.stack || err) + '\n')
    process.exitCode = 1
  })
