import fs from 'node:fs'
import {
  StepBudgetError,
  SourceUnavailableError,
  elapsedMs,
  nowMs,
  round3
} from './playback_runtime.mjs'
import { sessionFlowMethods } from './playback_session_flow.mjs'

export class PlayerSession {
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
        pts: this.lastVideoPts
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
        elapsedMs(this.pendingStall.vc, this.pendingStall.real, this.driver.vc, ev.real)
      )
      this.stallRecoverySimMs = round3(Math.max(0, ev.vc - this.pendingStall.vc))
      this.stallRecoveryRealMs = round3(Math.max(0, ev.real - this.pendingStall.real))
      this.stallRecovered = true
      this.lastRecoveryFrameIndex = this.decodedVideoFrames
    }
    if (this.pendingRefresh403 && this.refreshBytesAt && !this.refreshRecovered) {
      this.refreshRecoveryMs = round3(
        elapsedMs(this.pendingRefresh403.vc, this.pendingRefresh403.real, this.driver.vc, ev.real)
      )
      this.refreshRecoverySimMs = round3(Math.max(0, ev.vc - this.pendingRefresh403.vc))
      this.refreshRecoveryRealMs = round3(Math.max(0, ev.real - this.pendingRefresh403.real))
      this.refreshRecovered = true
      this.lastRecoveryFrameIndex = this.decodedVideoFrames
    }
    if (this.stallRecovered || this.refreshRecovered) {
      if (
        this.lastRecoveryFrameIndex !== null &&
        this.decodedVideoFrames > this.lastRecoveryFrameIndex
      ) {
        this.framesAfterRecovery++
      }
    }
    this.lastVideoFrame = {
      pts: ev.pts,
      pts_ms: ev.pts_ms,
      hash: ev.hash,
      frame_hash_ok: ev.frame_hash_ok,
      w: ev.w,
      h: ev.h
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
      pts: ev.pts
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
        response: () => ({ status: 403 })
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
          gen: source.urlGeneration
        })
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
        response: () => ({
          status: 302,
          location: source.buildDescriptor(this.driver.vc).origin_url
        })
      }
      source.counters.redirect_events++
    }

    const lat = source.latencyFor(len, this.driver.vc, { extraMs: stallExtra })
    const bytesView = source.bytes.subarray(chunk.start, chunk.end)
    yield {
      stage,
      latency_ms: lat.latency_ms,
      response: () => ({ status: 206, bytes: bytesView, len, stalled })
    }

    if (stalled) {
      this.stallBytesAt = { vc: this.driver.vc, real: nowMs() }
      if (source.throttleMbit > 0) {
        source.throttleUntilVc =
          this.driver.vc + Number(this.driver.config.throttle_after_ms ?? 800)
        this.throttleEvents++
      }
      this.catchup = {
        kind: 'stall',
        untilPts: this.lastVideoPts + source.stallMs / 1000
      }
    }

    if (this.pendingRefresh403 && this.refreshBytesAt === null && source.kind === 'youtube') {
      this.refreshBytesAt = { vc: this.driver.vc, real: nowMs() }
      this.catchup = {
        kind: 'refresh',
        untilPts: this.lastVideoPts + source.refreshMs / 1000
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
        response: () => source.buildDescriptor(this.driver.vc)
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
          response: () => ({ status: 200, kind: 'dash_manifest' })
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
          response: () => ({ status: 200, kind: 'hls_master' })
        }
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(mediaLen, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'hls_media' })
        }
      } else if (source.kind === 'rumble' && source.variant === 'progressive_redirect') {
        source.counters.header_requests += 2
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(0, this.driver.vc).latency_ms,
          response: () => ({ status: 302, location: desc.origin_url })
        }
        source.counters.redirect_events++
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(512, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'progressive_head' })
        }
      } else if (source.kind === 'soundcloud') {
        source.counters.header_requests++
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(512, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'audio_head' })
        }
      } else if (source.kind === 'p2p') {
        source.counters.header_requests++
        yield {
          stage: 'headers',
          latency_ms: source.latencyFor(512, this.driver.vc).latency_ms,
          response: () => ({ status: 200, kind: 'loopback_metadata' })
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
      headers_ms: round3(headersSim + headersReal)
    }
  }
}

Object.assign(PlayerSession.prototype, sessionFlowMethods)
