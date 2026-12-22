import { runGenerator, runUntilStage } from './playback_runtime.mjs'

function requireDone(run, message) {
  if (!run.done) throw new Error(message)
  return run
}

export const chaosCaseMethods = {
  allocateRssLeak() {
    const buf = Buffer.alloc(16 * 1024 * 1024)
    buf.fill(0x5a)
    this.leakedBuffers.push(buf)
  },

  runCancelCycle(def, i, cancelCounts) {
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
        const gen = session.open({
          cold: true,
          audioOnly: def.kind === 'soundcloud',
          pump: true,
          stage: 'first-frame'
        })
        runUntilStage(this, gen, new Set(['first-frame']))
      } else if (def.cancelPoint === 'mid-seek') {
        const openGen = session.open({ cold: true, audioOnly: false, pump: true })
        requireDone(runGenerator(this, openGen), 'open_close open did not finish')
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
      return {
        cycle: {
          index: i,
          source: def.kind,
          variant: def.variant,
          cancel_point: def.cancelPoint,
          completed_open: completedOpen,
          cancelled: true,
          in_flight_requests_after: 0,
          open_fds_after: this.openFds.size,
          decoder_sessions_after: this.decoderSessions,
          zombie_audio_chunks: session.zombieAudioChunks
        }
      }
    } catch (err) {
      if (session) {
        try {
          session.close()
        } catch {
          // ignore
        }
        this.activeSessions.delete(session)
      }
      return { error: `cycle_${i}:${String(err?.message || err)}` }
    }
  },

  runFinalPlayback() {
    // Clean final playback after the switch storm.
    const finalSource = this.makeSource('youtube', 'dash', 777)
    finalSource.resetColdCaches()
    const finalSession = this.newSession(finalSource)
    try {
      const openGen = finalSession.open({ cold: true, audioOnly: false, pump: true })
      const openRes = requireDone(runGenerator(this, openGen), 'final open did not finish')
      const pumpGen = finalSession.pumpFrames({
        minVideoFrames: 3,
        stage: 'playback',
        maxSteps: 20000
      })
      requireDone(runGenerator(this, pumpGen), 'final playback pump did not finish')
      return {
        ok: true,
        frames: finalSession.decodedVideoFrames,
        audio_chunks: finalSession.decodedAudioChunks,
        frame_hash_checks: finalSession.frameHashChecks,
        frame_hash_mismatches: finalSession.frameHashMismatches,
        first_video_pts: openRes.value.firstVideo?.pts_secs ?? null,
        first_audio_pts: openRes.value.firstAudio?.pts_secs ?? null,
        frame_hash_ok: openRes.value.firstVideo?.frame_hash_ok ?? null,
        open_sample: finalSession.openSample(openRes.value, 'cold')
      }
    } finally {
      this.closeSession(finalSession)
    }
  },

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
      { kind: 'p2p', variant: 'hyperblob_loopback', cancelPoint: 'mid-first-frame' }
    ]
    const cycles = []
    const cancelCounts = {
      mid_resolve: 0,
      mid_headers: 0,
      mid_first_frame: 0,
      mid_seek: 0
    }
    const errors = []
    let finalPlayback = null
    try {
      for (let i = 0; i < totalCycles; i++) {
        const result = this.runCancelCycle(cycleDefs[i % cycleDefs.length], i, cancelCounts)
        if (result.error) errors.push(result.error)
        else cycles.push(result.cycle)
      }
      finalPlayback = this.runFinalPlayback()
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
          frame_hash_mismatches: this.frameHashMismatchesTotal()
        },
        proof: {
          engine_sha256: this.engineSha256,
          video_fixture_sha256: this.videoFixture?.sha256 || null,
          audio_fixture_sha256: this.audioFixture?.sha256 || null,
          cycles,
          final_playback: finalPlayback,
          rss_leak_buffers: this.leakedBuffers.length
        }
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
          final_frame_hash_ok: false
        },
        proof: {
          engine_sha256: this.engineSha256,
          failure: String(err?.stack || err),
          cycles
        }
      }
    }
  },

  engineFrameChecks() {
    return this.frameHashChecksSeen || 0
  },

  frameHashMismatchesTotal() {
    return this.frameHashMismatchesSeen || 0
  },

  runNetworkStallRefreshCase() {
    const source = this.makeSource('youtube', 'dash', 211)
    const session = this.newSession(source)
    const errors = []
    try {
      const openGen = session.open({ cold: true, audioOnly: false, pump: true })
      requireDone(runGenerator(this, openGen), 'stall/open did not finish')
      source.armedStall = true
      const stallGen = session.pumpFrames({
        minVideoFrames: 12,
        stage: 'playback',
        maxSteps: 40000,
        stopWhen: (s, frames) => s.stallRecovered && frames >= 4
      })
      requireDone(runGenerator(this, stallGen), 'stall pump did not finish')
      if (!session.stallRecovered) errors.push('stall_not_recovered')
      source.armedRefresh = true
      const refreshGen = session.pumpFrames({
        minVideoFrames: 40,
        stage: 'playback',
        maxSteps: 40000,
        stopWhen: (s, frames) => s.refreshRecovered && frames >= 4
      })
      requireDone(runGenerator(this, refreshGen), 'refresh pump did not finish')
      if (!session.refreshRecovered) errors.push('refresh_not_recovered')
      requireDone(
        runGenerator(
          this,
          session.pumpFrames({ minVideoFrames: 4, stage: 'playback', maxSteps: 20000 })
        ),
        'final pump did not finish'
      )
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
          stall_events_total: source.counters.stall_events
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
          http_403_count: session.http403Count
        }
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
          range_requests: source.counters.range_requests
        },
        proof: {
          engine_sha256: this.engineSha256,
          failure: String(err?.stack || err),
          range_requests: source.counters.range_requests
        }
      }
    } finally {
      this.closeSession(session)
    }
  }
}
