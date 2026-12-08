// Web Audio master clock + AudioBufferSourceNode scheduler with >96 kHz WebKit resampling
// and a bounded 30-45 s AudioBuffer ring for instant in-buffer seeks.

function getAudioContextCtor() {
  return window.AudioContext || window.webkitAudioContext || null
}

function createAudioContext(rate) {
  const Ctor = getAudioContextCtor()
  if (!Ctor) return null
  if (rate > 0) {
    try {
      return new Ctor({ sampleRate: rate })
    } catch (err) {
      void err
    }
  }
  try {
    return new Ctor()
  } catch (err) {
    void err
    return null
  }
}

function copyStereoChannels(ab, left, right) {
  if (ab.copyToChannel) {
    ab.copyToChannel(left, 0)
    ab.copyToChannel(right, 1)
  } else {
    ab.getChannelData(0).set(left)
    ab.getChannelData(1).set(right)
  }
  return ab
}

function createDecodedAudioBuffer(ctx, f32, samples, rate) {
  if (!ctx || !(samples > 0)) return null
  const left = f32.subarray(0, samples)
  const right = f32.subarray(samples, samples * 2)
  try {
    return copyStereoChannels(ctx.createBuffer(2, samples, rate), left, right)
  } catch (err) {
    void err
  }
  // Fallback for sample rates rejected by WebKit's createBuffer range (e.g., 192 kHz TrueHD/FLAC).
  const dstRate = ctx.sampleRate || 48000
  const srcRate = rate > 0 ? rate : dstRate
  const outSamples = Math.max(1, Math.round(samples * (dstRate / srcRate)))
  const lOut = new Float32Array(outSamples)
  const rOut = new Float32Array(outSamples)
  const step = samples / outSamples
  for (let i = 0; i < outSamples; i++) {
    const pos = i * step
    const i0 = Math.min(samples - 1, Math.floor(pos))
    const i1 = Math.min(samples - 1, i0 + 1)
    const frac = pos - i0
    lOut[i] = left[i0] + (left[i1] - left[i0]) * frac
    rOut[i] = right[i0] + (right[i1] - right[i0]) * frac
  }
  try {
    return copyStereoChannels(ctx.createBuffer(2, outSamples, dstRate), lOut, rOut)
  } catch (err) {
    void err
    return null
  }
}

function audioOutTime(ctx) {
  if (!ctx) return 0
  const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null
  return ts && ts.contextTime > 0 ? ts.contextTime : ctx.currentTime
}

export function createAudioEngine({ onConsumed, onUnlocked }) {
  let ctx = null
  let gainNode = null
  let volume = 1
  let muted = false
  let rateChecked = false
  let started = false
  let nextCtxTime = 0
  let baseMedia = 0
  let baseCtx = 0
  let lastAudioPts = 0
  const nodes = []
  const activeNodes = new Set()
  const ring = []
  const pending = []

  function applyGain() {
    if (gainNode) gainNode.gain.value = muted ? 0 : volume
  }

  function bindContext(nextCtx) {
    if (!nextCtx) return
    nextCtx.onstatechange = () => {
      if (ctx !== nextCtx || nextCtx.state !== 'running') return
      onUnlocked?.()
    }
  }

  function init(rate = 48000) {
    if (ctx && ctx.state !== 'closed') {
      ctx.resume?.().catch(() => {})
      applyGain()
      return
    }
    ctx = createAudioContext(rate)
    if (!ctx) return
    gainNode = ctx.createGain()
    applyGain()
    gainNode.connect(ctx.destination)
    bindContext(ctx)
    ctx.resume?.().catch(() => {})
  }

  function maybeSwitchRate(rate) {
    if (!ctx || started || rateChecked || !(rate > 0) || rate === ctx.sampleRate) return
    rateChecked = true
    const prevRunning = ctx.state === 'running'
    if (prevRunning && !navigator.userActivation?.isActive) return
    const nextCtx = createAudioContext(rate)
    if (!nextCtx) return
    if (prevRunning && nextCtx.state !== 'running') {
      try {
        nextCtx.close()
      } catch (err) {
        void err
      }
      return
    }
    const oldCtx = ctx
    const oldGain = gainNode
    ctx = nextCtx
    gainNode = nextCtx.createGain()
    applyGain()
    gainNode.connect(nextCtx.destination)
    bindContext(nextCtx)
    try {
      oldCtx.onstatechange = null
      oldGain?.disconnect?.()
      oldCtx.close()
    } catch (err) {
      void err
    }
  }

  function stopNodes() {
    for (const rec of nodes) {
      activeNodes.delete(rec)
      try {
        rec.node.onended = null
        rec.node.disconnect()
        rec.node.stop()
      } catch (err) {
        void err
      }
    }
    nodes.length = 0
  }

  function scheduleBuffer(buf, pts, offsetInBuf, startCtx) {
    const dur = buf.duration - offsetInBuf
    if (dur <= 0.005) return 0
    const node = ctx.createBufferSource()
    node.buffer = buf
    node.connect(gainNode)
    const rec = { node, startCtx, endCtx: startCtx + dur, pts: pts + offsetInBuf, dur }
    activeNodes.add(rec)
    nodes.push(rec)
    node.onended = () => {
      if (!activeNodes.has(rec)) return
      activeNodes.delete(rec)
      const idx = nodes.indexOf(rec)
      if (idx !== -1) nodes.splice(idx, 1)
      try {
        node.onended = null
        node.disconnect()
      } catch (err) {
        void err
      }
      onConsumed?.(rec.dur)
    }
    node.start(startCtx, offsetInBuf)
    return dur
  }

  function scheduleChunk(msg, nowMedia, paused, rebuffering) {
    if (msg.samples > 0 && msg.rate > 0) maybeSwitchRate(msg.rate)
    if (!ctx || !gainNode || msg.samples <= 0 || ctx.state === 'closed') return 'dropped'
    if (!paused && !rebuffering && ctx.state !== 'running') {
      ctx.resume?.().catch(() => {})
      onConsumed?.(msg.samples / (msg.rate || 48000))
      return 'blocked'
    }
    const f32 = new Float32Array(msg.buf, 0, msg.samples * 2)
    const ab = createDecodedAudioBuffer(ctx, f32, msg.samples, msg.rate)
    if (!ab) return 'dropped'
    const endPts = msg.pts + ab.duration
    if (endPts > lastAudioPts) lastAudioPts = endPts
    ring.push({ pts: msg.pts, endPts, buf: ab })
    const ringFloor = nowMedia - 30
    while (ring.length > 1 && (ring[0].endPts < ringFloor || lastAudioPts - ring[0].pts > 45)) {
      ring.shift()
    }
    const nowCtx = ctx.currentTime
    const startCtx = Math.max(nowCtx + 0.02, nextCtxTime || nowCtx + 0.03)
    const dur = scheduleBuffer(ab, msg.pts, 0, startCtx)
    nextCtxTime = startCtx + dur
    if (!started || (nodes.length === 1 && !rebuffering)) {
      started = true
      baseMedia = msg.pts
      baseCtx = startCtx
    }
    return 'scheduled'
  }

  return {
    init,
    unlock() {
      if (ctx && ctx.state === 'suspended') {
        ctx.resume?.().catch(() => {})
      }
    },
    suspend() {
      ctx?.suspend?.().catch(() => {})
    },
    resumeAt(mediaSec) {
      if (!ctx) return
      ctx
        .resume()
        .then(() => {
          baseMedia = mediaSec
          baseCtx = ctx.currentTime
        })
        .catch(() => {})
    },
    setVolume(val) {
      volume = Math.max(0, Math.min(1, Number(val) || 0))
      if (volume > 0) muted = false
      applyGain()
    },
    setMuted(nextMuted) {
      muted = Boolean(nextMuted)
      applyGain()
    },
    isBlocked() {
      return Boolean(ctx && ctx.state !== 'running' && ctx.state !== 'closed')
    },
    queuePending(msg) {
      pending.push(msg)
    },
    pendingSec() {
      let s = 0
      for (const m of pending) s += m.samples / (m.rate || 48000)
      return s
    },
    drainPending(nowMedia, paused, rebuffering, recycle) {
      while (pending.length > 0) {
        const m = pending.shift()
        scheduleChunk(m, nowMedia, paused, rebuffering)
        recycle(m)
      }
    },
    scheduleChunk,
    queuedAheadSec() {
      if (!ctx || nodes.length === 0) return 0
      return Math.max(0, nodes[nodes.length - 1].endCtx - ctx.currentTime)
    },
    hasActiveNodes() {
      return nodes.length > 0
    },
    isStarted() {
      return started
    },
    sampleClock() {
      if (!ctx || !started || ctx.state !== 'running' || nodes.length === 0) return null
      const outT = audioOutTime(ctx)
      for (const a of nodes) {
        if (outT >= a.startCtx && outT <= a.endCtx) {
          baseMedia = a.pts + (outT - a.startCtx)
          baseCtx = outT
          break
        }
      }
      const lastEnd = nodes[nodes.length - 1].endCtx
      if (outT >= baseCtx && outT <= lastEnd + 0.08) {
        return baseMedia + (outT - baseCtx)
      }
      return null
    },
    canInstantSeek(targetSec, rangeEnd) {
      if (!ctx || ring.length === 0) return false
      const first = ring[0]
      const last = ring[ring.length - 1]
      if (targetSec < first.pts - 0.06) return false
      if (last.endPts < Math.min(targetSec + 0.35, rangeEnd - 0.15)) return false
      return last.endPts >= lastAudioPts - 0.5
    },
    instantSeek(targetSec) {
      stopNodes()
      pending.length = 0
      if (!ctx || !gainNode) return 0
      let cursorCtx = ctx.currentTime + 0.015
      let firstStart = cursorCtx
      let scheduledAny = false
      let queued = 0
      for (const seg of ring) {
        if (seg.endPts <= targetSec + 0.005) continue
        const off = Math.max(0, targetSec - seg.pts)
        const dur = scheduleBuffer(seg.buf, seg.pts, off, cursorCtx)
        if (dur <= 0) continue
        if (!scheduledAny) {
          firstStart = cursorCtx
          scheduledAny = true
        }
        cursorCtx += dur
        queued += dur
      }
      nextCtxTime = cursorCtx
      started = scheduledAny
      baseMedia = targetSec
      baseCtx = firstStart
      return queued
    },
    reset(targetSec) {
      stopNodes()
      ring.length = 0
      pending.length = 0
      lastAudioPts = 0
      nextCtxTime = 0
      started = false
      rateChecked = false
      baseMedia = targetSec
      baseCtx = 0
    },
    dispose() {
      stopNodes()
      ring.length = 0
      pending.length = 0
      if (ctx) {
        try {
          ctx.onstatechange = null
          gainNode?.disconnect?.()
          ctx.close()
        } catch (err) {
          void err
        }
      }
      ctx = null
      gainNode = null
    }
  }
}
