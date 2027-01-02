// Shared MSE bridge and standalone demo playback session controller.
import { createAudioEngine } from './player-audio.js'
import { chapterList, createSubtitleOverlay, createVideoQueue, createVideoRenderer, fileExt, validateMediaUrl } from './player-media.js'

export function isMseSupported(mime) {
  const MS = window.MediaSource || window.ManagedMediaSource
  return Boolean(mime && MS && MS.isTypeSupported(mime))
}

export function sbBufferedAhead(sb, atTime) {
  if (!sb) return 0
  let best = 0
  for (let i = 0; i < sb.buffered.length; i++) {
    const bs = sb.buffered.start(i), be = sb.buffered.end(i)
    if (atTime + 0.35 >= bs && atTime <= be + 0.05) best = Math.max(best, be - Math.max(atTime, bs))
  }
  return best
}

export function createMseBridge({ video, onPrimed, onFallback, onEvictCut, onRebufferCheck }) {
  let ms = null, msUrl = '', sb = null, queue = [], ready = false, startAt = 0
  let pendingClearAll = false, pendingEvictTo = 0, pendingEvictRemove = false
  let rustMaxEvictCap = 0, minPrimeLead = 0.04, quotaRetries = 0, retryTimer = 0, gen = 0
  let getNow = () => startAt, isPrimed = () => false

  const clearRetryTimer = () => { if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0 } }
  const revokeUrl = () => {
    if (!msUrl) return
    try { URL.revokeObjectURL(msUrl) } catch (err) { console.debug('revokeObjectURL:', err) }
    msUrl = ''
  }

  function applyEvict(cut) {
    if (!sb || ms?.readyState !== 'open' || sb.updating || sb.buffered.length === 0 || !(cut > 0)) return false
    const b0 = sb.buffered.start(0), bEnd = sb.buffered.end(sb.buffered.length - 1)
    if (cut <= b0 + 0.2) return false
    const now = isPrimed() ? getNow() : startAt
    if (video.currentTime < cut + 0.5) {
      try { video.currentTime = Math.min(Math.max(b0, bEnd - 0.25), Math.max(cut + 0.5, now - 0.5)) }
      catch (err) { console.debug('mse evict currentTime:', err) }
    }
    try { sb.remove(0, cut); pendingEvictRemove = true; return true }
    catch (err) { console.debug('mse evict remove:', err); return false }
  }

  function handleAppendError(err) {
    if (err?.name !== 'QuotaExceededError' || ++quotaRetries > 6) {
      clearRetryTimer(); onFallback?.(getNow()); return
    }
    if (sb && sb.buffered.length > 0) {
      const now = isPrimed() ? getNow() : startAt, keepBehind = Math.max(1.5, 5 - quotaRetries)
      const b0 = sb.buffered.start(0), bEnd = sb.buffered.end(sb.buffered.length - 1)
      onEvictCut?.(now, keepBehind, b0, bEnd)
      const maxSafe = rustMaxEvictCap > 0 ? rustMaxEvictCap : now - Math.max(keepBehind, 10)
      const cut = Math.min(bEnd - 0.5, now - keepBehind, maxSafe)
      if (cut > b0 + 0.2 && applyEvict(cut)) return
    }
    if (!retryTimer) {
      const myGen = gen
      retryTimer = setTimeout(() => { retryTimer = 0; if (gen === myGen) drain() }, 250)
    }
  }

  function drain() {
    if (!sb || ms?.readyState !== 'open' || sb.updating || pendingClearAll || pendingEvictRemove || retryTimer) return
    if (pendingEvictTo > 0) {
      const cut = pendingEvictTo; pendingEvictTo = 0
      if (applyEvict(cut)) return
    }
    if (queue.length === 0) return
    try { sb.appendBuffer(queue[0]); queue.shift(); quotaRetries = 0; clearRetryTimer() }
    catch (err) { handleAppendError(err) }
  }

  function finalizePrime(eof) {
    if (ready || !sb || ms?.readyState !== 'open' || sb.buffered.length === 0) return
    const bStart = sb.buffered.start(0), bEnd = sb.buffered.end(sb.buffered.length - 1)
    if (bEnd >= startAt + minPrimeLead || (eof && !sb.updating && queue.length === 0)) {
      ready = true
      const snap = Math.max(bStart, Math.min(startAt, bEnd > bStart + 0.02 ? bEnd - 0.02 : bStart))
      video.currentTime = snap; onPrimed?.(snap)
    }
  }

  function setup(opts) {
    const myGen = ++gen
    clearRetryTimer()
    startAt = opts.startAt || 0; minPrimeLead = opts.minPrimeLead ?? 0.04
    getNow = opts.getNow || (() => startAt); isPrimed = opts.isPrimed || (() => false)
    quotaRetries = rustMaxEvictCap = pendingEvictTo = 0
    queue = []; sb = null; ready = pendingClearAll = pendingEvictRemove = false
    video.pause(); video.playbackRate = 1
    video.muted = video.playsInline = video.disableRemotePlayback = true
    revokeUrl()
    const MS = window.MediaSource || window.ManagedMediaSource
    if (!MS || !opts.mime || !MS.isTypeSupported(opts.mime)) return onFallback?.(startAt)
    const nextMs = new MS()
    ms = nextMs; msUrl = URL.createObjectURL(nextMs)
    video.style.display = 'block'; video.src = msUrl
    nextMs.addEventListener('sourceopen', () => {
      if (gen !== myGen || ms !== nextMs) return
      try {
        const nextSb = nextMs.addSourceBuffer(opts.mime)
        nextSb.mode = 'segments'; sb = nextSb
        nextSb.addEventListener('updateend', () => {
          if (gen !== myGen || sb !== nextSb || ms?.readyState !== 'open') return
          if (pendingClearAll) pendingClearAll = false
          if (pendingEvictRemove) { pendingEvictRemove = false; clearRetryTimer() }
          finalizePrime(false); onRebufferCheck?.(); drain()
        })
        drain()
      } catch (err) { console.debug('mse sourceopen:', err); onFallback?.(getNow()) }
    }, { once: true })
  }

  return {
    setup, drain, finalizePrime,
    isReady: () => ready,
    hasQueued: () => queue.length > 0,
    bufferedAhead: (atTime) => sbBufferedAhead(sb, atTime),
    reuseOrSetup(opts) {
      clearRetryTimer(); quotaRetries = rustMaxEvictCap = 0
      if (ms?.readyState === 'open' && sb) {
        try {
          video.pause(); video.playbackRate = 1; queue = []; ready = pendingEvictRemove = false
          startAt = opts.startAt || 0; pendingEvictTo = 0
          if (sb.updating) sb.abort()
          if (sb.buffered.length > 0) {
            pendingClearAll = true
            sb.remove(0, Math.max(opts.duration || 0, sb.buffered.end(sb.buffered.length - 1) + 10))
          } else pendingClearAll = false
          return
        } catch (err) { console.debug('mse reuse fallback:', err); pendingClearAll = false }
      }
      setup(opts)
    },
    enqueue(buf, maxEvictCap) {
      if (typeof maxEvictCap === 'number' && maxEvictCap > 0) rustMaxEvictCap = maxEvictCap
      queue.push(buf); drain()
    },
    applySyncCtrl(m, s) {
      if (typeof m.maxEvictCap === 'number' && m.maxEvictCap > 0) rustMaxEvictCap = m.maxEvictCap
      if (m.evictTo > 0 && !applyEvict(m.evictTo)) pendingEvictTo = m.evictTo
      if (!s.primed || s.paused || s.rebuffering || video.seeking) return
      if (m.snapTo >= 0) {
        drain(); s.lastHardSync = s.lastMseAdvanceWall = performance.now(); s.lastMseTime = m.snapTo
        try { video.currentTime = m.snapTo } catch (err) { console.debug('mse snapTo:', err) }
        if (video.paused) video.play().catch((err) => console.debug('mse play:', err))
      } else if (typeof m.rate === 'number' && m.rate > 0 && Math.abs(video.playbackRate - m.rate) > 0.005) {
        video.playbackRate = m.rate
      }
    },
    hasBufferedAt(atTime) {
      for (let i = 0; i < video.buffered.length; i++) {
        if (atTime >= video.buffered.start(i) && atTime + 0.25 <= video.buffered.end(i)) return true
      }
      return false
    },
    activeStart(atTime) {
      if (!sb || sb.buffered.length === 0) return -1
      for (let i = 0; i < sb.buffered.length; i++) {
        const bs = sb.buffered.start(i)
        if (atTime + 0.35 >= bs && atTime <= sb.buffered.end(i) + 0.05) return bs
      }
      return sb.buffered.start(0)
    },
    findSeekRangeEnd(targetSecs) {
      if (!sb || ms?.readyState !== 'open' || sb.updating || pendingClearAll) return -1
      for (let i = 0; i < sb.buffered.length; i++) {
        const be = sb.buffered.end(i)
        if (targetSecs >= sb.buffered.start(i) && targetSecs <= be - 0.15) return be
      }
      return -1
    },
    teardown() {
      gen++; clearRetryTimer(); quotaRetries = rustMaxEvictCap = pendingEvictTo = 0
      sb = ms = null; queue = []; ready = pendingClearAll = pendingEvictRemove = false
      video.pause(); video.removeAttribute('src'); video.load(); video.style.display = 'none'; revokeUrl()
    }
  }
}

export function createDemoPlayer({ video, glCanvas, canvas2d, subCanvas, subText, workerUrl, wasmUrl, callbacks, telemetry }) {
  const renderer = createVideoRenderer(glCanvas, canvas2d)
  const subs = createSubtitleOverlay(subCanvas, subText)
  const worker = new Worker(workerUrl)
  let seqCounter = 0, s = null

  const post = (msg, xfer) => {
    try { xfer ? worker.postMessage(msg, xfer) : worker.postMessage(msg) }
    catch (err) { console.debug('worker postMessage:', err) }
  }
  const videoQueue = createVideoQueue({
    renderer, post,
    onRenderError: (err) => { close(); callbacks?.onError?.('Video render error: ' + (err?.message || 'failed')) }
  })
  const audio = createAudioEngine({
    onConsumed: (dur) => { if (s) s.consumedAudioSec += dur },
    onUnlocked: () => { if (s && !s.paused && !s.rebuffering) { syncWorkerClock(currentMediaTime(), true); emitState() } }
  })
  const mse = createMseBridge({
    video,
    onPrimed: (snap) => { if (s) { s.lastMseTime = snap; s.lastHardSync = 0; tryPrime() } },
    onFallback: (atSecs) => fallbackSw(atSecs),
    onEvictCut: (now, keepBehind, b0, bEnd) => post({ cmd: 'evictCut', now, keepBehind, b0, bEnd }),
    onRebufferCheck: () => s?.rebuffering && syncWorkerClock(s.freeBaseMedia, !s.paused)
  })

  const emitState = () => callbacks?.onState?.({
    open: Boolean(s), primed: Boolean(s?.primed), paused: Boolean(s?.paused), ended: Boolean(s?.ended),
    rebuffering: Boolean(s?.rebuffering), seeking: Boolean(s?.seeking), duration: s?.duration || 0,
    time: s ? currentMediaTime() : 0, status: s?.status || '', audioBlocked: audio.isBlocked(),
    manifest: s?.manifest || null, chapters: s?.chapters || [],
    videoStream: s?.videoStream ?? -1, audioStream: s?.audioStream ?? -1, subStream: s?.subStream ?? -1
  })
  const videoPath = () => !s?.manifest ? 'Idle' : s.videoStream < 0 ? 'Audio only' : s.useMse ? 'MSE HW (<video>)'
    : s.usingWebCodecs ? 'WebCodecs VideoDecoder'
    : renderer.hasWebGl() ? (renderer.isWebGl2() ? 'WASM SIMD SW + WebGL2' : 'WASM SIMD SW + WebGL1') : 'WASM SIMD SW + 2D'

  function currentMediaTime() {
    if (!s) return 0
    if (!s.primed || s.paused || s.rebuffering) return s.freeBaseMedia
    if (s.audioStream >= 0) {
      const audioT = audio.sampleClock()
      if (audioT !== null) { s.freeBaseMedia = audioT; s.freeBasePerf = performance.now(); return audioT }
    }
    if (s.useMse && !video.paused && video.readyState >= 2) {
      s.freeBaseMedia = video.currentTime; s.freeBasePerf = performance.now(); return video.currentTime
    }
    return s.freeBaseMedia + Math.max(0, (performance.now() - s.freeBasePerf) / 1000)
  }

  function syncWorkerClock(timeSecs, playing, extra = null) {
    if (!s) return
    const pf = performance.now(), hasBuf = s.useMse && video.buffered.length > 0
    post({
      cmd: 'clock', time: timeSecs, wallMs: (performance.timeOrigin || 0) + pf, playing,
      hidden: document.visibilityState !== 'visible', vt: s.useMse ? video.currentTime : undefined,
      b0: hasBuf ? (s.rebuffering ? mse.activeStart(s.freeBaseMedia) : video.buffered.start(0)) : -1,
      bEnd: hasBuf ? video.buffered.end(video.buffered.length - 1) : -1,
      readyState: s.useMse ? video.readyState : 0,
      mseStalled: Boolean(s.useMse && s.lastMseAdvanceWall && pf - s.lastMseAdvanceWall > 650),
      canHardSync: Boolean(audio.isStarted() && !video.seeking && (s.lastHardSync === 0 || pf - s.lastHardSync > 1200)),
      duration: s.duration || 0, primed: Boolean(s.primed), rebuffering: Boolean(s.rebuffering),
      mseBufferedAhead: s.useMse ? mse.bufferedAhead(s.freeBaseMedia) : 0, audioQueuedAhead: audio.queuedAheadSec(), ...extra
    })
  }

  const mseSetupOpts = (startAt) => ({
    startAt, mime: s.manifest?.mseType, duration: s.duration,
    minPrimeLead: s.manifest?.rules?.minMsePrimeLeadSec ?? 0.04, getNow: currentMediaTime, isPrimed: () => Boolean(s?.primed)
  })
  const postTrackCmd = (cmd, time) => post({
    cmd, seq: s.seq, time, videoStream: s.videoStream, audioStream: s.audioStream,
    subStream: s.subStream, useMse: s.useMse, allowWebCodecs: s.allowWebCodecs
  })

  function tryPrime() {
    if (!s || s.primed || !s.manifest) return
    const rules = s.manifest.rules
    const vReady = s.videoStream < 0 || s.eof ||
      (s.useMse ? mse.isReady() && video.readyState >= 2 : videoQueue.drawnCount() >= 1 || videoQueue.size() >= (rules?.minSwPrimeFrames ?? 2))
    if (!vReady || (s.audioStream >= 0 && audio.pendingSec() < (rules?.minAudioPrimeSec ?? 0.01) && !s.eof)) return
    s.primed = true; s.status = ''; s.freeBasePerf = performance.now()
    audio.drainPending(s.freeBaseMedia, s.paused, s.rebuffering, (m) => { if (m?.buf?.byteLength) post({ cmd: 'recycleAudio', buf: m.buf }, [m.buf]) })
    if (s.useMse && !s.paused) { s.lastMseTime = video.currentTime; video.play().catch((err) => console.debug('demo video play:', err)) }
    syncWorkerClock(currentMediaTime(), !s.paused)
    telemetry?.recordFrameLatency(); post({ cmd: 'mem' }); post({ cmd: 'wasmTiming' }); emitState()
  }

  function resetMediaOutputs(targetSecs) {
    if (!s) return
    audio.reset(targetSecs); videoQueue.clear(); subs.clear()
    Object.assign(s, {
      primed: false, rebuffering: false, freeBaseMedia: targetSecs, freeBasePerf: performance.now(),
      videoCrop: null, lastHardSync: 0, consumedVideoSec: 0, consumedAudioSec: 0
    })
    if (s.useMse) mse.reuseOrSetup(mseSetupOpts(targetSecs))
  }

  function fallbackSw(atSecs) {
    if (!s?.useMse) return
    s.mseFailed = true; s.mseSupported = s.useMse = false; mse.teardown()
    s.allowWebCodecs = s.usingWebCodecs = Boolean(s.manifest?.webCodecs && s.webCodecsSupported)
    telemetry?.setVideoPath(videoPath())
    s.seq = ++seqCounter; resetMediaOutputs(atSecs); postTrackCmd('seek', atSecs)
  }

  function setRebufferState(active, snapTo) {
    if (!s || s.rebuffering === active || (active && (!s.primed || s.paused || s.seeking || s.eof || !s.useMse))) return
    s.rebuffering = active; s.status = active ? 'Buffering…' : ''; s.freeBasePerf = performance.now()
    if (active) {
      s.freeBaseMedia = video.currentTime > 0 ? video.currentTime : s.freeBaseMedia
      video.pause(); audio.suspend(); syncWorkerClock(s.freeBaseMedia, !s.paused)
    } else {
      s.lastMseAdvanceWall = s.freeBasePerf
      if (typeof snapTo === 'number' && snapTo >= 0) {
        try { video.currentTime = s.freeBaseMedia = s.lastMseTime = snapTo } catch (err) { console.debug('rebuffer snapTo:', err) }
      }
      if (!s.paused) {
        audio.resumeAt(s.freeBaseMedia); video.play().catch((err) => console.debug('rebuffer play:', err))
        syncWorkerClock(s.freeBaseMedia, true)
      }
    }
    emitState()
  }

  function tick() {
    const cur = s
    if (!cur) return
    cur.raf = requestAnimationFrame(tick)
    if (!cur.primed) tryPrime()
    if (s !== cur) return
    let now = currentMediaTime()
    const pf = performance.now()
    if (cur.eof && cur.primed && !cur.paused && (cur.duration > 0 ? now >= cur.duration - 0.25 : !audio.hasActiveNodes() && videoQueue.size() === 0)) {
      now = cur.duration > 0 ? cur.duration : now
      cur.paused = cur.ended = true; cur.freeBaseMedia = now
      audio.suspend(); if (cur.useMse) video.pause()
      syncWorkerClock(now, false); emitState()
    }
    if (cur.rebuffering && pf - cur.lastRebufCheck >= 100) { cur.lastRebufCheck = pf; syncWorkerClock(cur.freeBaseMedia, !cur.paused) }
    if (cur.primed && cur.useMse && mse.isReady() && !cur.paused && !cur.rebuffering) {
      const vt = video.currentTime
      if (vt > cur.lastMseTime) { cur.consumedVideoSec += Math.min(1.0, vt - cur.lastMseTime); cur.lastMseTime = vt; cur.lastMseAdvanceWall = pf }
    } else if (cur.primed && !cur.useMse && videoQueue.size() > 0 && !cur.paused) {
      const stepSec = videoQueue.step(now, cur.videoCrop, cur.manifest?.videoColor)
      if (s !== cur) return
      cur.consumedVideoSec += stepSec
    }
    subs.render(now)
    if (pf - cur.lastUiEmit >= 200) { cur.lastUiEmit = pf; emitState() }
  }

  worker.onmessage = (ev) => {
    const m = ev.data || {}
    if (m.type === 'warm') { telemetry?.setTier(m.tier); return post({ cmd: 'wasmTiming' }) }
    if (m.type === 'mem') return telemetry?.setMem(m)
    if (m.type === 'wasmTiming') return telemetry?.setWasmTiming(m)
    if (!s || (m.seq !== undefined && m.seq !== s.seq)) {
      if (m.hwFrame) videoQueue.release(m)
      else if (m.type === 'videoFrame' && m.buf?.byteLength) post({ cmd: 'recycleVideo', buf: m.buf }, [m.buf])
      else if (m.type === 'audioChunk' && m.buf?.byteLength) post({ cmd: 'recycleAudio', buf: m.buf }, [m.buf])
      return
    }
    if (m.type === 'stage') {
      if (!s.primed && m.status) { s.status = m.status; emitState() }
      if (/full codec/i.test(m.status || '')) { telemetry?.markUpgraded(); post({ cmd: 'mem' }); post({ cmd: 'wasmTiming' }) }
    } else if (m.type === 'error') {
      if (m.seq === s.seq) { close(); callbacks?.onError?.(m.error || 'Playback error') }
    } else if (m.type === 'manifest') {
      const mf = m.manifest
      Object.assign(s, {
        manifest: mf, duration: mf.duration || 0, byteLength: m.byteLength || 0,
        chapters: chapterList(mf.chapters, mf.duration || 0),
        videoStream: mf.defaultVideo ?? -1, audioStream: mf.defaultAudio ?? -1, subStream: -1,
        webCodecsSupported: Boolean(m.webCodecsSupported)
      })
      s.mseSupported = s.useMse = Boolean(!s.mseFailed && isMseSupported(mf.mseType) && (s.videoStream >= 0 || mf.defaultAudio >= 0))
      s.allowWebCodecs = s.usingWebCodecs = Boolean(!s.useMse && s.videoStream >= 0 && s.webCodecsSupported)
      if (s.useMse) { renderer.hide(); mse.setup(mseSetupOpts(0)) } else video.style.display = 'none'
      s.status = 'Starting playback…'; telemetry?.updateTracks(s, videoPath())
      post({ cmd: 'mem' }); post({ cmd: 'wasmTiming' }); emitState(); postTrackCmd('start', 0)
    } else if (m.type === 'mseInit' || m.type === 'mseSeg') mse.enqueue(m.buf, m.maxEvictCap)
    else if (m.type === 'mseCtrl') {
      if (m.exitRebuffer && s.rebuffering) setRebufferState(false, m.snapTo)
      if (s.useMse) mse.applySyncCtrl(m, s)
    } else if (m.type === 'webCodecsError') {
      Object.assign(s, { webCodecsSupported: false, allowWebCodecs: false, usingWebCodecs: false, useMse: Boolean(s.mseSupported && !s.mseFailed) })
      telemetry?.setVideoPath(videoPath()); seek(currentMediaTime(), { forceFull: true })
    } else if (m.type === 'videoFrame') {
      const cur = s
      if (m.hwFrame && !cur.usingWebCodecs) { cur.usingWebCodecs = true; telemetry?.setVideoPath(videoPath()) }
      videoQueue.push(m, cur.videoCrop, cur.manifest?.videoColor)
      if (s === cur) tryPrime()
    } else if (m.type === 'audioChunk' && m.samples > 0) {
      if (!s.primed) { audio.queuePending(m); tryPrime() }
      else {
        audio.scheduleChunk(m, currentMediaTime(), s.paused, s.rebuffering)
        if (m.buf?.byteLength) post({ cmd: 'recycleAudio', buf: m.buf }, [m.buf])
        if (s.rebuffering) syncWorkerClock(s.freeBaseMedia, !s.paused)
      }
    } else if (m.type === 'subText') subs.pushText(m.start, m.end, m.text)
    else if (m.type === 'subBitmap') subs.pushBitmap(m)
    else if (m.type === 'videoCrop') s.videoCrop = m.full ? null : { x: m.left, y: m.top, w: m.right - m.left, h: m.bottom - m.top, cw: m.w, ch: m.h }
    else if (m.type === 'flushed' && s.primed) { s.status = ''; emitState() }
    else if (m.type === 'eof') { s.eof = true; mse.finalizePrime(true); if (s.rebuffering) syncWorkerClock(s.freeBaseMedia, !s.paused); tryPrime() }
  }
  worker.onerror = (err) => { close(); callbacks?.onError?.('Worker error: ' + (err?.message || 'failed')) }
  post({ cmd: 'warmup', wasmUrl })

  video.addEventListener('loadeddata', tryPrime)
  video.addEventListener('canplay', tryPrime)
  video.addEventListener('error', () => s?.useMse && fallbackSw(currentMediaTime()))
  video.addEventListener('waiting', () => {
    if (!s?.useMse || video.seeking || mse.hasQueued()) return
    if (!mse.hasBufferedAt(video.currentTime > 0 ? video.currentTime : currentMediaTime())) setRebufferState(true)
  })

  function close() {
    if (!s) return
    cancelAnimationFrame(s.raf); clearInterval(s.creditTimer); clearInterval(s.memTimer)
    videoQueue.clear(); audio.reset(0); post({ cmd: 'close' }); post({ cmd: 'clearLocalFile' })
    mse.teardown(); renderer.hide(); subs.clear(); s = null; telemetry?.clearTimers(); emitState()
  }

  function startSession(sourceKind, sourceName, openMsg, beforeOpen) {
    close(); beforeOpen?.(); audio.init(48000)
    const seq = ++seqCounter
    telemetry?.startOpen(sourceKind, sourceName)
    s = {
      seq, manifest: null, chapters: [], duration: 0, byteLength: 0, videoStream: -1, audioStream: -1, subStream: -1,
      useMse: false, mseSupported: false, mseFailed: false, webCodecsSupported: false, allowWebCodecs: false, usingWebCodecs: false,
      lastMseTime: 0, lastMseAdvanceWall: 0, lastHardSync: 0, videoCrop: null, freeBaseMedia: 0, freeBasePerf: performance.now(),
      primed: false, paused: false, ended: false, rebuffering: false, seeking: false, eof: false, status: 'Opening…',
      consumedVideoSec: 0, consumedAudioSec: 0, lastRebufCheck: 0, lastUiEmit: 0, raf: 0, creditTimer: 0, memTimer: 0
    }
    s.raf = requestAnimationFrame(tick)
    s.creditTimer = setInterval(() => {
      if (!s?.primed) return
      const extra = { cmd: 'consumed', videoSec: s.consumedVideoSec, audioSec: s.consumedAudioSec }
      s.consumedVideoSec = s.consumedAudioSec = 0
      syncWorkerClock(currentMediaTime(), !s.paused, extra)
    }, 250)
    s.memTimer = setInterval(() => s?.primed && post({ cmd: 'mem' }), 2000)
    emitState(); post({ ...openMsg, cmd: 'open', seq, wasmUrl })
  }

  function seek(targetSecs, seekOpts = {}) {
    if (!s?.manifest) return
    audio.unlock()
    if (s.ended) s.ended = s.paused = false
    const clamped = Math.max(0, s.duration > 0 ? Math.min(s.duration, targetSecs) : targetSecs)
    telemetry?.startSeek()
    if (!seekOpts.forceFull && s.useMse && s.primed && !s.rebuffering) {
      const rangeEnd = mse.findSeekRangeEnd(clamped)
      if (rangeEnd >= 0 && (s.audioStream < 0 || audio.canInstantSeek(clamped, rangeEnd))) {
        const queued = s.audioStream >= 0 ? audio.instantSeek(clamped) : 0, nowPerf = performance.now()
        Object.assign(s, { freeBaseMedia: clamped, freeBasePerf: nowPerf, lastMseTime: clamped, lastMseAdvanceWall: nowPerf, lastHardSync: nowPerf })
        try { video.currentTime = clamped } catch (err) { console.debug('instant seek currentTime:', err) }
        if (!s.paused && video.paused) video.play().catch((err) => console.debug('instant seek play:', err))
        syncWorkerClock(clamped, !s.paused, { setAudioQueued: queued })
        telemetry?.recordFrameLatency(); emitState(); return
      }
    }
    s.seq = ++seqCounter; s.eof = false; s.status = 'Seeking…'
    resetMediaOutputs(clamped); emitState(); postTrackCmd('seek', clamped)
  }

  const switchTrack = (field, idx) => {
    if (!s) return
    s[field] = Number(idx); telemetry?.updateTracks(s, videoPath()); seek(currentMediaTime(), { forceFull: true })
  }

  return {
    openFile(file) {
      if (!file) return
      const url = `https://local.peartube.demo/${seqCounter + 1}/${encodeURIComponent(file.name || 'media')}`
      startSession('local', file.name || 'Local file', { streamUrl: url, ext: fileExt(file.name) }, () => post({ cmd: 'setLocalFile', url, file }))
    },
    openUrl(rawUrl, label) {
      const checked = validateMediaUrl(rawUrl, typeof document !== 'undefined' ? document.baseURI : undefined)
      if (!checked.ok) { callbacks?.onError?.(checked.error); return false }
      startSession('http', label || checked.href, { streamUrl: checked.href, ext: fileExt(checked.href) }, () => post({ cmd: 'clearLocalFile' }))
      return true
    },
    togglePlay() {
      if (!s) return
      if (s.ended) { s.ended = s.paused = false; audio.unlock(); return seek(0) }
      const now = currentMediaTime()
      s.paused = !s.paused; s.freeBaseMedia = now; s.freeBasePerf = performance.now()
      if (s.paused) { audio.suspend(); if (s.useMse) video.pause(); syncWorkerClock(now, false) }
      else {
        audio.resumeAt(now)
        if (s.useMse && s.primed) video.play().catch((err) => console.debug('resume play:', err))
        if (s.primed) syncWorkerClock(now, true)
      }
      emitState()
    },
    seek, nudge: (d) => s && seek(currentMediaTime() + d),
    setAudioTrack: (idx) => switchTrack('audioStream', idx),
    setSubTrack: (idx) => switchTrack('subStream', idx),
    setVolume: (v) => audio.setVolume(v),
    setMuted: (m) => audio.setMuted(m),
    unlockAudio: () => audio.unlock(),
    setSeeking: (f) => { if (s) s.seeking = Boolean(f) },
    close, dispose: () => { close(); audio.dispose(); worker.terminate() }
  }
}
