import { StepBudgetError, elapsedMs, nowMs, round3 } from './playback_runtime.mjs'

export const sessionFlowMethods = {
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
  },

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
  },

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
        end: { vc: this.driver.vc, real: nowMs() }
      }
    }
    const pumped = yield* this.pumpUntilFirst({ audioOnly: audioOnlyMode, stage })
    return {
      openStart,
      hdr,
      firstVideo: pumped.firstVideo,
      firstAudio: pumped.firstAudio,
      end: pumped.end
    }
  },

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
      ttff_sim_ms:
        firstVideo && firstVideo.vc !== undefined
          ? round3(Math.max(0, firstVideo.vc - openStart.vc))
          : null,
      ttff_real_ms:
        firstVideo && firstVideo.real !== undefined
          ? round3(Math.max(0, firstVideo.real - openStart.real))
          : null,
      ttfa_ms: ttfa,
      ttfa_sim_ms:
        firstAudio && firstAudio.vc !== undefined
          ? round3(Math.max(0, firstAudio.vc - openStart.vc))
          : null,
      ttfa_real_ms:
        firstAudio && firstAudio.real !== undefined
          ? round3(Math.max(0, firstAudio.real - openStart.real))
          : null,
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
      frame_hash_mismatches: this.frameHashMismatches
    }
  },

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
      frame_hash_ok: true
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
        stale_injected: true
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
      completed_vc: end.vc
    }
  },

  *pumpFrames({ minVideoFrames = 1, stage = 'playback', maxSteps = 40000, stopWhen = null } = {}) {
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
}
