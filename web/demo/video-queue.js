// PTS-sorted software/WebCodecs video frame queue, session state, and clock-message builder.

export function newSessionState(seq) {
  return {
    seq,
    manifest: null,
    chapters: [],
    duration: 0,
    byteLength: 0,
    videoStream: -1,
    audioStream: -1,
    subStream: -1,
    useMse: false,
    mseSupported: false,
    mseFailed: false,
    webCodecsSupported: false,
    allowWebCodecs: false,
    usingWebCodecs: false,
    lastMseTime: 0,
    lastMseAdvanceWall: 0,
    lastHardSync: 0,
    videoCrop: null,
    freeBaseMedia: 0,
    freeBasePerf: performance.now(),
    primed: false,
    paused: false,
    ended: false,
    rebuffering: false,
    seeking: false,
    eof: false,
    status: 'Opening…',
    consumedVideoSec: 0,
    consumedAudioSec: 0,
    lastRebufCheck: 0,
    lastUiEmit: 0,
    raf: 0,
    creditTimer: 0,
    memTimer: 0
  }
}

export function buildStateSnapshot({ s, time, audioBlocked }) {
  return {
    open: Boolean(s),
    primed: Boolean(s?.primed),
    paused: Boolean(s?.paused),
    ended: Boolean(s?.ended),
    rebuffering: Boolean(s?.rebuffering),
    seeking: Boolean(s?.seeking),
    duration: s?.duration || 0,
    time,
    status: s?.status || '',
    audioBlocked,
    manifest: s?.manifest || null,
    chapters: s?.chapters || [],
    videoStream: s?.videoStream ?? -1,
    audioStream: s?.audioStream ?? -1,
    subStream: s?.subStream ?? -1
  }
}

export function resolveVideoPath(s, renderer) {
  if (!s?.manifest) return 'Idle'
  if (s.videoStream < 0) return 'Audio only'
  if (s.useMse) return 'MSE HW (<video>)'
  if (s.usingWebCodecs) return 'WebCodecs VideoDecoder'
  if (renderer.hasWebGl()) {
    return renderer.isWebGl2() ? 'WASM SIMD SW + WebGL2' : 'WASM SIMD SW + WebGL1'
  }
  return 'WASM SIMD SW + 2D'
}

export function parseVideoCrop(m) {
  return m.full
    ? null
    : { x: m.left, y: m.top, w: m.right - m.left, h: m.bottom - m.top, cw: m.w, ch: m.h }
}

export function buildMseSetupOpts({ s, startAt, getNow }) {
  return {
    startAt,
    mime: s.manifest?.mseType,
    duration: s.duration,
    minPrimeLead: s.manifest?.rules?.minMsePrimeLeadSec ?? 0.04,
    getNow,
    isPrimed: () => Boolean(s?.primed)
  }
}

export function buildTrackCommand(cmd, s, time) {
  return {
    cmd,
    seq: s.seq,
    time,
    videoStream: s.videoStream,
    audioStream: s.audioStream,
    subStream: s.subStream,
    useMse: s.useMse,
    allowWebCodecs: s.allowWebCodecs
  }
}

export function releaseStaleTransferables(m, videoQueue, post) {
  if (m.hwFrame) videoQueue.release(m)
  else if (m.type === 'videoFrame' && m.buf?.byteLength) {
    post({ cmd: 'recycleVideo', buf: m.buf }, [m.buf])
  } else if (m.type === 'audioChunk' && m.buf?.byteLength) {
    post({ cmd: 'recycleAudio', buf: m.buf }, [m.buf])
  }
}

export function buildClockPayload({ s, video, mse, audio, timeSecs, playing, extra }) {
  const pf = performance.now()
  const hasBuf = s.useMse && video.buffered.length > 0
  let b0 = -1
  if (hasBuf) b0 = s.rebuffering ? mse.activeStart(s.freeBaseMedia) : video.buffered.start(0)
  const bEnd = hasBuf ? video.buffered.end(video.buffered.length - 1) : -1
  const mseStalled = Boolean(s.useMse && s.lastMseAdvanceWall && pf - s.lastMseAdvanceWall > 650)
  const canHardSync = Boolean(
    audio.isStarted() && !video.seeking && (s.lastHardSync === 0 || pf - s.lastHardSync > 1200)
  )
  return {
    cmd: 'clock',
    time: timeSecs,
    wallMs: (performance.timeOrigin || 0) + pf,
    playing,
    hidden: document.visibilityState !== 'visible',
    vt: s.useMse ? video.currentTime : undefined,
    b0,
    bEnd,
    readyState: s.useMse ? video.readyState : 0,
    mseStalled,
    canHardSync,
    duration: s.duration || 0,
    primed: Boolean(s.primed),
    rebuffering: Boolean(s.rebuffering),
    mseBufferedAhead: s.useMse ? mse.bufferedAhead(s.freeBaseMedia) : 0,
    audioQueuedAhead: audio.queuedAheadSec(),
    ...extra
  }
}

export function createVideoQueue({ renderer, post, onRenderError }) {
  const frames = []
  let lastPts = null
  let drawn = 0

  function release(f) {
    if (!f) return
    if (f.hwFrame) {
      try {
        f.hwFrame.close()
      } catch (err) {
        void err
      }
      f.hwFrame = null
      post({ cmd: 'releaseHwFrame', seq: f.seq })
    }
    if (f.buf && f.buf.byteLength > 0) {
      post({ cmd: 'recycleVideo', buf: f.buf }, [f.buf])
      f.buf = null
    }
  }

  function clear() {
    while (frames.length > 0) release(frames.shift())
    lastPts = null
    drawn = 0
  }

  return {
    release,
    push(frame, crop, videoColor) {
      let ins = frames.length
      while (ins > 0 && frames[ins - 1].pts > frame.pts) ins--
      frames.splice(ins, 0, frame)
      if (drawn === 0) {
        try {
          renderer.draw(frames[0], crop, videoColor)
          drawn++
        } catch (err) {
          clear()
          onRenderError?.(err)
        }
      }
    },
    step(now, crop, videoColor) {
      let pick = null
      let consumedSec = 0
      while (frames.length > 0 && frames[0].pts <= now + 0.015) {
        const f = frames.shift()
        if (pick) release(pick)
        consumedSec += lastPts !== null ? Math.max(0.01, Math.min(0.2, f.pts - lastPts)) : 1 / 30
        lastPts = f.pts
        pick = f
      }
      if (!pick) return consumedSec
      try {
        renderer.draw(pick, crop, videoColor)
        drawn++
      } catch (err) {
        clear()
        onRenderError?.(err)
      } finally {
        release(pick)
      }
      return consumedSec
    },
    clear,
    size: () => frames.length,
    drawnCount: () => drawn
  }
}
