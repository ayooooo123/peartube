import { StepBudgetError, round3, runGenerator, runUntilStage } from './playback_runtime.mjs'

export const sourceCaseMethods = {
  runSourceCase() {
    const caseId = this.plan.case
    const defs = {
      source_youtube_like: { kind: 'youtube', variant: 'dash', audioOnly: false },
      source_rumble_hls: { kind: 'rumble', variant: 'hls', audioOnly: false },
      source_rumble_progressive: {
        kind: 'rumble',
        variant: 'progressive_redirect',
        audioOnly: false
      },
      source_soundcloud_like: { kind: 'soundcloud', variant: 'range_audio', audioOnly: true },
      source_p2p_hyperblob: { kind: 'p2p', variant: 'hyperblob_loopback', audioOnly: false }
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
            stopWhen: (s) => s.refreshRecovered && s.framesAfterRecovery >= 2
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
            pumped_video_frames: pumpRes.value ?? 0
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
          frame_hash_mismatches: samples.reduce((n, s) => n + (s.frame_hash_mismatches || 0), 0)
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
            refresh_events: counts.refresh_events
          },
          midstream_refresh: midstreamRefresh
        }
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
          source_variant: def.variant
        },
        proof: {
          engine_sha256: this.engineSha256,
          open_samples: samples,
          failure: String(err?.stack || err)
        }
      }
    }
  },

  runSeekLatencyCase() {
    const source = this.makeSource('youtube', 'dash', 31)
    const session = this.newSession(source)
    const samples = []
    try {
      const openGen = session.open({ cold: true, audioOnly: false, pump: true })
      const openRes = runGenerator(this, openGen)
      if (!openRes.done) throw new Error('seek-latency open did not finish')
      const targets = this.config.seek_targets || [
        5.5, 5.75, 10.5, 10.25, 3.0, 2.75, 0.5, 0.75, 11.0, 10.75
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
          redirect_events: source.counters.redirect_events
        },
        proof: {
          engine_sha256: this.engineSha256,
          video_fixture_sha256: this.videoFixture?.sha256 || null,
          seek_samples: samples,
          range_requests: source.counters.range_requests
        }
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
          stale_frame_bleed_count: samples.filter((s) => s.stale_frame_bleed).length
        },
        proof: {
          engine_sha256: this.engineSha256,
          seek_samples: samples,
          failure: String(err?.stack || err)
        }
      }
    } finally {
      this.closeSession(session)
    }
  },

  buildSeekStormTargets(count, duration) {
    const nearEof = Math.max(0.2, duration - 0.6)
    const finalTarget = this.config.chaos_final_target ?? 3.2
    const seq = [5.0, nearEof, 0.0, 2.0, 8.0, 0.0, 11.0, 1.0, nearEof, 4.0, 0.0, 9.0]
    const rng = new (class {
      constructor(seed) {
        this.x = seed >>> 0 || 1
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
  },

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
      const openGen = session.open({
        cold: true,
        audioOnly: false,
        pump: true,
        stage: 'first-frame'
      })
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
          this.x = seed >>> 0 || 7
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
          if (sample.target_secs === 0 && Math.abs(sample.first_video_pts) < 0.15) {
            returnedToZero = true
          }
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
          refresh_events: source.counters.refresh_events
        },
        proof: {
          engine_sha256: this.engineSha256,
          video_fixture_sha256: this.videoFixture?.sha256 || null,
          seek_samples: samples,
          targets,
          intervals_ms: intervals,
          final_target_secs: finalTarget,
          range_requests: source.counters.range_requests
        }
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
          decoded_audio_chunks: session.decodedAudioChunks
        },
        proof: {
          engine_sha256: this.engineSha256,
          failure: String(err?.stack || err),
          seek_samples: samples
        }
      }
    } finally {
      this.closeSession(session)
    }
  }
}
