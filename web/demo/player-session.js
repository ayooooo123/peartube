// Self-contained playback controller for the standalone PearTube WASM browser demo.
// Drives local-worker.js across MSE (<video>), WebCodecs, and WASM SIMD WebGL2 fallback,
// with Web Audio master clock, text/bitmap subtitles, chapters, and live telemetry.
import { createVideoRenderer } from './gl-renderer.js'
import { createAudioEngine } from './audio-engine.js'
import { createMseBridge, isMseSupported } from './mse-bridge.js'
import { createSubtitleOverlay } from './subtitles.js'
import { createTelemetryTracker } from './telemetry.js'
import {
  buildClockPayload,
  buildStateSnapshot,
  createVideoQueue,
  newSessionState,
  resolveVideoPath
} from './video-queue.js'
import { chapterList, fileExt } from './format.js'

export function createDemoPlayer(opts) {
  const { video, glCanvas, canvas2d, subCanvas, subText, workerUrl, wasmUrl, callbacks } = opts
  const renderer = createVideoRenderer(glCanvas, canvas2d)
  const subs = createSubtitleOverlay(subCanvas, subText)
  const telemetry = createTelemetryTracker(callbacks?.onTelemetry)
  const worker = new Worker(workerUrl)

  let seqCounter = 0
  let s = null

  const post = (msg, xfer) => {
    try {
      xfer ? worker.postMessage(msg, xfer) : worker.postMessage(msg)
    } catch (err) {
      void err
    }
  }

  const videoQueue = createVideoQueue({ renderer, post })
  const audio = createAudioEngine({
    onConsumed: (dur) => {
      if (s) s.consumedAudioSec += dur
    },
    onUnlocked: () => {
      if (!s || s.paused || s.rebuffering) return
      syncWorkerClock(currentMediaTime(), true)
      emitState()
    }
  })

  const mse = createMseBridge({
    video,
    onPrimed: (snap) => {
      if (!s) return
      s.lastMseTime = snap
      s.lastHardSync = 0
      tryPrime()
    },
    onFallback: (atSecs) => fallbackSw(atSecs),
    onEvictCut: (now, keepBehind, b0, bEnd) => {
      post({ cmd: 'evictCut', now, keepBehind, b0, bEnd })
    },
    onRebufferCheck: () => {
      if (s?.rebuffering) syncWorkerClock(s.freeBaseMedia, !s.paused)
    }
  })

  const emitState = () => {
    callbacks?.onState?.(
      buildStateSnapshot({ s, time: s ? currentMediaTime() : 0, audioBlocked: audio.isBlocked() })
    )
  }

  const videoPath = () => resolveVideoPath(s, renderer)

  function currentMediaTime() {
    if (!s) return 0
    if (!s.primed || s.paused || s.rebuffering) return s.freeBaseMedia
    if (s.audioStream >= 0) {
      const audioT = audio.sampleClock()
      if (audioT !== null) {
        s.freeBaseMedia = audioT
        s.freeBasePerf = performance.now()
        return audioT
      }
    }
    if (s.useMse && !video.paused && video.readyState >= 2) {
      s.freeBaseMedia = video.currentTime
      s.freeBasePerf = performance.now()
      return video.currentTime
    }
    return s.freeBaseMedia + Math.max(0, (performance.now() - s.freeBasePerf) / 1000)
  }

  function syncWorkerClock(timeSecs, playing, extra = null) {
    if (!s) return
    post(buildClockPayload({ s, video, mse, audio, timeSecs, playing, extra }))
  }

  function tryPrime() {
    if (!s || s.primed || !s.manifest) return
    const rules = s.manifest.rules
    let vReady = s.videoStream < 0 || s.eof
    if (!vReady) {
      vReady = s.useMse
        ? mse.isReady() && video.readyState >= 2
        : videoQueue.drawnCount() >= 1 || videoQueue.size() >= (rules?.minSwPrimeFrames ?? 2)
    }
    const aReady =
      s.audioStream < 0 || audio.pendingSec() >= (rules?.minAudioPrimeSec ?? 0.01) || s.eof
    if (!vReady || !aReady) return
    s.primed = true
    s.status = ''
    s.freeBasePerf = performance.now()
    audio.drainPending(s.freeBaseMedia, s.paused, s.rebuffering, (m) => {
      if (m?.buf?.byteLength) post({ cmd: 'recycleAudio', buf: m.buf }, [m.buf])
    })
    if (s.useMse && !s.paused) {
      s.lastMseTime = video.currentTime
      video.play().catch(() => {})
    }
    syncWorkerClock(currentMediaTime(), !s.paused)
    telemetry.recordFrameLatency()
    post({ cmd: 'mem' })
    emitState()
  }

  function mseSetupOpts(startAt) {
    return {
      startAt,
      mime: s.manifest?.mseType,
      duration: s.duration,
      minPrimeLead: s.manifest?.rules?.minMsePrimeLeadSec ?? 0.04,
      getNow: currentMediaTime,
      isPrimed: () => Boolean(s?.primed)
    }
  }

  function resetMediaOutputs(targetSecs) {
    if (!s) return
    audio.reset(targetSecs)
    videoQueue.clear()
    subs.clear()
    Object.assign(s, {
      primed: false,
      rebuffering: false,
      freeBaseMedia: targetSecs,
      freeBasePerf: performance.now(),
      videoCrop: null,
      lastHardSync: 0,
      consumedVideoSec: 0,
      consumedAudioSec: 0
    })
    if (s.useMse) mse.reuseOrSetup(mseSetupOpts(targetSecs))
  }

  function postTrackCmd(cmd, time) {
    post({
      cmd,
      seq: s.seq,
      time,
      videoStream: s.videoStream,
      audioStream: s.audioStream,
      subStream: s.subStream,
      useMse: s.useMse,
      allowWebCodecs: s.allowWebCodecs
    })
  }

  function fallbackSw(atSecs) {
    if (!s?.useMse) return
    s.useMse = false
    mse.teardown()
    s.allowWebCodecs = Boolean(s.manifest?.webCodecs && s.webCodecsSupported)
    s.usingWebCodecs = s.allowWebCodecs
    telemetry.setVideoPath(videoPath())
    s.seq = ++seqCounter
    resetMediaOutputs(atSecs)
    postTrackCmd('seek', atSecs)
  }

  function enterRebuffer() {
    if (!s || s.rebuffering || !s.primed || s.paused || s.seeking || s.eof || !s.useMse) return
    s.rebuffering = true
    s.freeBaseMedia = video.currentTime > 0 ? video.currentTime : s.freeBaseMedia
    s.freeBasePerf = performance.now()
    video.pause()
    audio.suspend()
    s.status = 'Buffering…'
    syncWorkerClock(s.freeBaseMedia, !s.paused)
    emitState()
  }

  function applyRebufferExit(snapTo) {
    if (!s?.rebuffering) return
    s.rebuffering = false
    s.status = ''
    s.freeBasePerf = performance.now()
    s.lastMseAdvanceWall = s.freeBasePerf
    if (typeof snapTo === 'number' && snapTo >= 0) {
      try {
        video.currentTime = snapTo
        s.freeBaseMedia = snapTo
        s.lastMseTime = snapTo
      } catch (err) {
        void err
      }
    }
    if (!s.paused) {
      audio.resumeAt(s.freeBaseMedia)
      video.play().catch(() => {})
      syncWorkerClock(s.freeBaseMedia, true)
    }
    emitState()
  }

  function tick() {
    if (!s) return
    s.raf = requestAnimationFrame(tick)
    if (!s.primed) tryPrime()
    let now = currentMediaTime()
    const pf = performance.now()
    if (s.eof && s.primed && !s.paused) {
      const drained = !audio.hasActiveNodes() && videoQueue.size() === 0
      if (s.duration > 0 ? now >= s.duration - 0.25 : drained) {
        now = s.duration > 0 ? s.duration : now
        s.paused = true
        s.ended = true
        s.freeBaseMedia = now
        audio.suspend()
        if (s.useMse) video.pause()
        syncWorkerClock(now, false)
        emitState()
      }
    }
    if (s.rebuffering && pf - s.lastRebufCheck >= 100) {
      s.lastRebufCheck = pf
      syncWorkerClock(s.freeBaseMedia, !s.paused)
    }
    if (s.primed && s.useMse && mse.isReady() && !s.paused && !s.rebuffering) {
      const vt = video.currentTime
      if (vt > s.lastMseTime) {
        s.consumedVideoSec += Math.min(1.0, vt - s.lastMseTime)
        s.lastMseTime = vt
        s.lastMseAdvanceWall = pf
      }
    } else if (s.primed && !s.useMse && videoQueue.size() > 0 && !s.paused) {
      s.consumedVideoSec += videoQueue.step(now, s.videoCrop, s.manifest?.videoColor)
    }
    subs.render(now)
    if (pf - s.lastUiEmit >= 200) {
      s.lastUiEmit = pf
      emitState()
    }
  }

  function handleManifest(m) {
    const mf = m.manifest
    Object.assign(s, {
      manifest: mf,
      duration: mf.duration || 0,
      byteLength: m.byteLength || 0,
      chapters: chapterList(mf.chapters, mf.duration || 0),
      videoStream: mf.defaultVideo ?? -1,
      audioStream: mf.defaultAudio ?? -1,
      subStream: -1,
      webCodecsSupported: Boolean(m.webCodecsSupported)
    })
    s.mseSupported = Boolean(
      isMseSupported(mf.mseType) && (s.videoStream >= 0 || mf.defaultAudio >= 0)
    )
    s.useMse = s.mseSupported
    s.allowWebCodecs = Boolean(!s.useMse && s.videoStream >= 0 && s.webCodecsSupported)
    s.usingWebCodecs = s.allowWebCodecs
    if (s.useMse) {
      renderer.hide()
      mse.setup(mseSetupOpts(0))
    } else {
      video.style.display = 'none'
    }
    s.status = 'Starting playback…'
    telemetry.updateTracks(s, videoPath())
    post({ cmd: 'mem' })
    emitState()
    postTrackCmd('start', 0)
  }

  function handleMseCtrl(m) {
    if (m.exitRebuffer && s.rebuffering) applyRebufferExit(m.snapTo)
    if (s.useMse) mse.applySyncCtrl(m, s)
  }

  function handleMediaEvent(m) {
    if (m.type === 'manifest') handleManifest(m)
    else if (m.type === 'mseInit' || m.type === 'mseSeg') mse.enqueue(m.buf, m.maxEvictCap)
    else if (m.type === 'mseCtrl') handleMseCtrl(m)
    else if (m.type === 'webCodecsError') {
      Object.assign(s, {
        webCodecsSupported: false,
        allowWebCodecs: false,
        usingWebCodecs: false,
        useMse: s.mseSupported
      })
      telemetry.setVideoPath(videoPath())
      seek(currentMediaTime(), { forceFull: true })
    } else if (m.type === 'videoFrame') {
      if (m.hwFrame && !s.usingWebCodecs) {
        s.usingWebCodecs = true
        telemetry.setVideoPath(videoPath())
      }
      videoQueue.push(m, s.videoCrop, s.manifest?.videoColor)
      tryPrime()
    } else if (m.type === 'audioChunk' && m.samples > 0) {
      if (!s.primed) {
        audio.queuePending(m)
        tryPrime()
      } else {
        audio.scheduleChunk(m, currentMediaTime(), s.paused, s.rebuffering)
        if (m.buf?.byteLength) post({ cmd: 'recycleAudio', buf: m.buf }, [m.buf])
        if (s.rebuffering) syncWorkerClock(s.freeBaseMedia, !s.paused)
      }
    } else if (m.type === 'subText') subs.pushText(m.start, m.end, m.text)
    else if (m.type === 'subBitmap') subs.pushBitmap(m)
    else if (m.type === 'videoCrop') {
      s.videoCrop = m.full
        ? null
        : { x: m.left, y: m.top, w: m.right - m.left, h: m.bottom - m.top, cw: m.w, ch: m.h }
    } else if (m.type === 'flushed' && s.primed) {
      s.status = ''
      telemetry.recordFrameLatency()
      emitState()
    } else if (m.type === 'eof') {
      s.eof = true
      mse.finalizePrime(true)
      if (s.rebuffering) syncWorkerClock(s.freeBaseMedia, !s.paused)
      tryPrime()
    }
  }

  worker.onmessage = (ev) => {
    const m = ev.data || {}
    if (m.type === 'warm') return telemetry.setTier(m.tier)
    if (m.type === 'mem') return telemetry.setMem(m)
    if (!s || (m.seq && m.seq !== s.seq)) return
    if (m.type === 'stage') {
      if (!s.primed && m.status) {
        s.status = m.status
        emitState()
      }
      if (/full codec/i.test(m.status || '')) {
        telemetry.markUpgraded()
        post({ cmd: 'mem' })
      }
      return
    }
    if (m.type === 'error') {
      s.status = ''
      callbacks?.onError?.(m.error || 'Playback error')
      emitState()
      return
    }
    handleMediaEvent(m)
  }

  worker.onerror = (err) => callbacks?.onError?.('Worker error: ' + (err?.message || 'failed'))
  post({ cmd: 'warmup', wasmUrl })

  video.addEventListener('loadeddata', () => tryPrime())
  video.addEventListener('canplay', () => tryPrime())
  video.addEventListener('error', () => {
    if (s?.useMse) fallbackSw(currentMediaTime())
  })
  video.addEventListener('waiting', () => {
    if (!s?.useMse || video.seeking || mse.hasQueued()) return
    const checkAt = video.currentTime > 0 ? video.currentTime : currentMediaTime()
    for (let i = 0; i < video.buffered.length; i++) {
      if (checkAt >= video.buffered.start(i) && checkAt + 0.25 <= video.buffered.end(i)) return
    }
    enterRebuffer()
  })

  function close() {
    if (!s) return
    cancelAnimationFrame(s.raf)
    clearInterval(s.creditTimer)
    clearInterval(s.memTimer)
    videoQueue.clear()
    audio.reset(0)
    post({ cmd: 'close' })
    mse.teardown()
    renderer.hide()
    subs.clear()
    s = null
    telemetry.clearTimers()
    emitState()
  }

  function startSession(sourceKind, sourceName, openMsg) {
    close()
    audio.init(48000)
    const seq = ++seqCounter
    telemetry.startOpen(sourceKind, sourceName)
    s = newSessionState(seq)
    s.raf = requestAnimationFrame(tick)
    s.creditTimer = setInterval(() => {
      if (!s?.primed) return
      const vSec = s.consumedVideoSec
      const aSec = s.consumedAudioSec
      s.consumedVideoSec = 0
      s.consumedAudioSec = 0
      syncWorkerClock(currentMediaTime(), !s.paused, {
        cmd: 'consumed',
        videoSec: vSec,
        audioSec: aSec
      })
    }, 250)
    s.memTimer = setInterval(() => {
      if (s?.primed) post({ cmd: 'mem' })
    }, 2000)
    emitState()
    post({ ...openMsg, cmd: 'open', seq, wasmUrl })
  }

  function tryInstantSeek(targetSecs) {
    if (!s?.useMse || !s.primed || s.rebuffering) return false
    const rangeEnd = mse.findSeekRangeEnd(targetSecs)
    if (rangeEnd < 0) return false
    if (s.audioStream >= 0 && !audio.canInstantSeek(targetSecs, rangeEnd)) return false
    const queued = s.audioStream >= 0 ? audio.instantSeek(targetSecs) : 0
    Object.assign(s, {
      freeBaseMedia: targetSecs,
      freeBasePerf: performance.now(),
      lastMseTime: targetSecs,
      lastMseAdvanceWall: performance.now(),
      lastHardSync: performance.now()
    })
    try {
      video.currentTime = targetSecs
    } catch (err) {
      void err
    }
    if (!s.paused && video.paused) video.play().catch(() => {})
    syncWorkerClock(targetSecs, !s.paused, { setAudioQueued: queued })
    telemetry.recordFrameLatency()
    emitState()
    return true
  }

  function seek(targetSecs, seekOpts = {}) {
    if (!s?.manifest) return
    audio.unlock()
    if (s.ended) {
      s.ended = false
      s.paused = false
    }
    const clamped = Math.max(0, s.duration > 0 ? Math.min(s.duration, targetSecs) : targetSecs)
    telemetry.startSeek()
    if (!seekOpts.forceFull && tryInstantSeek(clamped)) return
    s.seq = ++seqCounter
    s.eof = false
    s.status = 'Seeking…'
    resetMediaOutputs(clamped)
    emitState()
    postTrackCmd('seek', clamped)
  }

  return {
    openFile(file) {
      if (!file) return
      const virtualUrl = `https://local.peartube.demo/${seqCounter + 1}/${encodeURIComponent(file.name || 'media')}`
      post({ cmd: 'setLocalFile', url: virtualUrl, file })
      startSession('local', file.name || 'Local file', {
        streamUrl: virtualUrl,
        ext: fileExt(file.name)
      })
    },
    openUrl(url, label) {
      if (!url) return
      post({ cmd: 'clearLocalFile' })
      startSession('http', label || url, { streamUrl: url, ext: fileExt(url) })
    },
    togglePlay() {
      if (!s) return
      if (s.ended) {
        s.ended = false
        s.paused = false
        audio.unlock()
        return seek(0)
      }
      const now = currentMediaTime()
      s.paused = !s.paused
      s.freeBaseMedia = now
      s.freeBasePerf = performance.now()
      if (s.paused) {
        audio.suspend()
        if (s.useMse) video.pause()
        syncWorkerClock(now, false)
      } else {
        audio.resumeAt(now)
        if (s.useMse && s.primed) video.play().catch(() => {})
        if (s.primed) syncWorkerClock(now, true)
      }
      emitState()
    },
    seek,
    nudge: (d) => s && seek(currentMediaTime() + d),
    setAudioTrack(idx) {
      if (!s) return
      s.audioStream = Number(idx)
      telemetry.updateTracks(s, videoPath())
      seek(currentMediaTime(), { forceFull: true })
    },
    setSubTrack(idx) {
      if (!s) return
      s.subStream = Number(idx)
      telemetry.updateTracks(s, videoPath())
      seek(currentMediaTime(), { forceFull: true })
    },
    setVolume: (v) => audio.setVolume(v),
    setMuted: (m) => audio.setMuted(m),
    unlockAudio: () => audio.unlock(),
    setSeeking: (f) => {
      if (s) s.seeking = Boolean(f)
    },
    close,
    dispose() {
      close()
      audio.dispose()
      worker.terminate()
    }
  }
}
