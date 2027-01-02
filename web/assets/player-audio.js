// Shared Web Audio core helpers, continuous stereo resampler, and AudioBufferSourceNode engine.

export function audioOutTime(ctx) {
  if (!ctx) return 0
  const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null
  return ts && ts.contextTime > 0 ? ts.contextTime : ctx.currentTime
}

export function createAudioContext(AudioCtx, rate) {
  if (!AudioCtx) return null
  if (rate > 0) {
    try { return new AudioCtx({ sampleRate: rate, latencyHint: 'playback' }) }
    catch (err) { console.debug('AudioContext(rate) fallback:', err) }
  }
  try { return new AudioCtx({ latencyHint: 'playback' }) }
  catch (err) { console.debug('AudioContext(playback) fallback:', err) }
  try { return new AudioCtx() }
  catch (err) { console.debug('AudioContext unavailable:', err); return null }
}

export function trySwitchAudioContext(p, targetRate, makeCtx, hasUserActivation) {
  if (!p?.audioCtx || p.audioStarted || p.audioRateChecked) return false
  if (!(targetRate > 0) || targetRate === p.audioCtx.sampleRate) return false
  p.audioRateChecked = true
  const prev = p.audioCtx, prevRunning = prev.state === 'running'
  if (prevRunning && !hasUserActivation) return false
  const next = makeCtx(targetRate)
  if (!next || !next.audioCtx) return false
  if (prevRunning && next.audioCtx.state !== 'running') {
    try { next.audioCtx.close() } catch (err) { console.debug('close rejected audioCtx:', err) }
    return false
  }
  try { prev.onstatechange = null; p.gainNode?.disconnect?.() }
  catch (err) { console.debug('disconnect prev audioCtx:', err) }
  Object.assign(p, next)
  try { prev.close() } catch (err) { console.debug('close prev audioCtx:', err) }
  return true
}

export function createAudioResampler() {
  return { prevL: 0, prevR: 0, phase: 0, srcRate: 0, hasPrev: false }
}

export function resampleStereoContinuous(chans, samples, srcRate, dstRate, state) {
  const [lSub, rSub] = chans
  if (!(samples > 0) || !(srcRate > 0) || !(dstRate > 0)) {
    return { lOut: new Float32Array(0), rOut: new Float32Array(0), outSamples: 0 }
  }
  const st = state || createAudioResampler()
  if (!st.hasPrev || st.srcRate !== srcRate) {
    st.prevL = lSub[0]; st.prevR = rSub[0]; st.phase = 0; st.srcRate = srcRate; st.hasPrev = true
  }
  const step = srcRate / dstRate, maxOut = Math.max(1, Math.ceil((samples + 2) / step) + 2)
  const lOut = new Float32Array(maxOut), rOut = new Float32Array(maxOut)
  let outIdx = 0, phase = st.phase
  const lastIdx = samples - 1
  while (phase <= lastIdx) {
    const i0 = Math.floor(phase), frac = phase - i0
    const l0 = i0 < 0 ? st.prevL : lSub[i0], r0 = i0 < 0 ? st.prevR : rSub[i0]
    const i1 = i0 + 1, l1 = i1 <= lastIdx ? lSub[i1] : lSub[lastIdx], r1 = i1 <= lastIdx ? rSub[i1] : rSub[lastIdx]
    lOut[outIdx] = l0 + (l1 - l0) * frac
    rOut[outIdx] = r0 + (r1 - r0) * frac
    outIdx++
    phase += step
  }
  st.prevL = lSub[lastIdx]; st.prevR = rSub[lastIdx]; st.phase = phase - samples
  return { lOut: outIdx === maxOut ? lOut : lOut.subarray(0, outIdx), rOut: outIdx === maxOut ? rOut : rOut.subarray(0, outIdx), outSamples: outIdx }
}

export function createDecodedAudioBuffer(ctx, f32, samples, rate, resampler) {
  if (!ctx || !(samples > 0)) return null
  const lSub = f32.subarray(0, samples), rSub = f32.subarray(samples, samples * 2)
  const copyStereo = (ab, left, right) => {
    if (ab.copyToChannel) { ab.copyToChannel(left, 0); ab.copyToChannel(right, 1) }
    else { ab.getChannelData(0).set(left); ab.getChannelData(1).set(right) }
    return ab
  }
  const dstRate = ctx.sampleRate || 48000, srcRate = rate > 0 ? rate : dstRate
  const buildResampled = (st) => {
    const res = resampleStereoContinuous([lSub, rSub], samples, srcRate, dstRate, st)
    if (res.outSamples <= 0) return null
    try { return copyStereo(ctx.createBuffer(2, res.outSamples, dstRate), res.lOut, res.rOut) }
    catch (err) { console.debug('createBuffer resampled failed:', err); return null }
  }
  if (resampler) {
    if (srcRate !== dstRate) return buildResampled(resampler)
    resampler.hasPrev = false; resampler.phase = 0; resampler.srcRate = srcRate
  }
  try { return copyStereo(ctx.createBuffer(2, samples, srcRate), lSub, rSub) }
  catch (err) { console.debug('createBuffer direct fallback:', err); return buildResampled(resampler || createAudioResampler()) }
}

export function classifyAudioContextForChunk(ctx, paused, rebuffering) {
  if (!ctx || ctx.state === 'closed') return 'drop'
  return !paused && !rebuffering && ctx.state !== 'running' ? 'blocked' : 'schedule'
}

export function createAudioEngine({ onConsumed, onUnlocked }) {
  const st = { audioCtx: null, gainNode: null, audioStarted: false, audioRateChecked: false }
  let volume = 1, muted = false, nextCtxTime = 0, baseMedia = 0, baseCtx = 0, lastAudioPts = 0
  const nodes = [], activeNodes = new Set(), ring = [], pending = []

  const applyGain = () => { if (st.gainNode) st.gainNode.gain.value = muted ? 0 : volume }
  const makeCtx = (rate) => {
    const ctx = createAudioContext(window.AudioContext || window.webkitAudioContext || null, rate)
    if (!ctx) return null
    const gainNode = ctx.createGain()
    gainNode.gain.value = muted ? 0 : volume
    gainNode.connect(ctx.destination)
    ctx.onstatechange = () => { if (st.audioCtx === ctx && ctx.state === 'running') onUnlocked?.() }
    return { audioCtx: ctx, gainNode }
  }
  const stopNodes = () => {
    for (const rec of nodes) {
      activeNodes.delete(rec)
      try { rec.node.onended = null; rec.node.disconnect(); rec.node.stop() }
      catch (err) { console.debug('stop audio node:', err) }
    }
    nodes.length = 0
  }
  const scheduleBuffer = (buf, pts, offsetInBuf, startCtx) => {
    const dur = buf.duration - offsetInBuf
    if (dur <= 0.005) return 0
    const node = st.audioCtx.createBufferSource()
    node.buffer = buf; node.connect(st.gainNode)
    const rec = { node, startCtx, endCtx: startCtx + dur, pts: pts + offsetInBuf, dur }
    activeNodes.add(rec); nodes.push(rec)
    node.onended = () => {
      if (!activeNodes.has(rec)) return
      activeNodes.delete(rec)
      const idx = nodes.indexOf(rec)
      if (idx !== -1) nodes.splice(idx, 1)
      try { node.onended = null; node.disconnect() } catch (err) { console.debug('disconnect audio node:', err) }
      onConsumed?.(rec.dur)
    }
    node.start(startCtx, offsetInBuf)
    return dur
  }

  function scheduleChunk(msg, nowMedia, paused, rebuffering) {
    if (msg.samples > 0 && msg.rate > 0) {
      trySwitchAudioContext(st, msg.rate, makeCtx, Boolean(navigator.userActivation?.isActive))
    }
    if (!st.audioCtx || !st.gainNode || msg.samples <= 0) return 'dropped'
    const mode = classifyAudioContextForChunk(st.audioCtx, paused, rebuffering)
    if (mode !== 'schedule') {
      if (mode === 'blocked') {
        st.audioCtx.resume?.().catch((err) => console.debug('audio resume:', err))
        onConsumed?.(msg.samples / (msg.rate || 48000))
        return 'blocked'
      }
      return 'dropped'
    }
    const ab = createDecodedAudioBuffer(st.audioCtx, new Float32Array(msg.buf, 0, msg.samples * 2), msg.samples, msg.rate)
    if (!ab) return 'dropped'
    const endPts = msg.pts + ab.duration
    if (endPts > lastAudioPts) lastAudioPts = endPts
    ring.push({ pts: msg.pts, endPts, buf: ab })
    const ringFloor = nowMedia - 30
    while (ring.length > 1 && (ring[0].endPts < ringFloor || lastAudioPts - ring[0].pts > 45)) ring.shift()
    const nowCtx = st.audioCtx.currentTime
    const startCtx = Math.max(nowCtx + 0.02, nextCtxTime || nowCtx + 0.03)
    nextCtxTime = startCtx + scheduleBuffer(ab, msg.pts, 0, startCtx)
    if (!st.audioStarted || (nodes.length === 1 && !rebuffering)) {
      st.audioStarted = true; baseMedia = msg.pts; baseCtx = startCtx
    }
    return 'scheduled'
  }

  return {
    init(rate = 48000) {
      if (st.audioCtx && st.audioCtx.state !== 'closed') {
        st.audioCtx.resume?.().catch((err) => console.debug('audio resume:', err))
        applyGain()
        return
      }
      const created = makeCtx(rate)
      if (!created) return
      Object.assign(st, created)
      st.audioCtx.resume?.().catch((err) => console.debug('audio resume:', err))
    },
    unlock: () => st.audioCtx?.state === 'suspended' && st.audioCtx.resume?.().catch((err) => console.debug('audio unlock:', err)),
    suspend: () => st.audioCtx?.suspend?.().catch((err) => console.debug('audio suspend:', err)),
    resumeAt: (mediaSec) => st.audioCtx?.resume().then(() => { baseMedia = mediaSec; baseCtx = st.audioCtx.currentTime }).catch((err) => console.debug('audio resumeAt:', err)),
    setVolume(val) { volume = Math.max(0, Math.min(1, Number(val) || 0)); if (volume > 0) muted = false; applyGain() },
    setMuted(nextMuted) { muted = Boolean(nextMuted); applyGain() },
    isBlocked: () => Boolean(st.audioCtx && st.audioCtx.state !== 'running' && st.audioCtx.state !== 'closed'),
    queuePending: (msg) => pending.push(msg),
    pendingSec: () => pending.reduce((sum, m) => sum + m.samples / (m.rate || 48000), 0),
    drainPending(nowMedia, paused, rebuffering, recycle) {
      while (pending.length > 0) { const m = pending.shift(); scheduleChunk(m, nowMedia, paused, rebuffering); recycle(m) }
    },
    scheduleChunk,
    queuedAheadSec: () => (!st.audioCtx || nodes.length === 0 ? 0 : Math.max(0, nodes[nodes.length - 1].endCtx - st.audioCtx.currentTime)),
    hasActiveNodes: () => nodes.length > 0,
    isStarted: () => st.audioStarted,
    sampleClock() {
      if (!st.audioCtx || !st.audioStarted || st.audioCtx.state !== 'running' || nodes.length === 0) return null
      const outT = audioOutTime(st.audioCtx)
      for (const a of nodes) {
        if (outT >= a.startCtx && outT <= a.endCtx) { baseMedia = a.pts + (outT - a.startCtx); baseCtx = outT; break }
      }
      return outT >= baseCtx && outT <= nodes[nodes.length - 1].endCtx + 0.08 ? baseMedia + (outT - baseCtx) : null
    },
    canInstantSeek(targetSec, rangeEnd) {
      if (!st.audioCtx || ring.length === 0) return false
      const first = ring[0], last = ring[ring.length - 1]
      return targetSec >= first.pts - 0.06 && last.endPts >= Math.min(targetSec + 0.35, rangeEnd - 0.15) && last.endPts >= lastAudioPts - 0.5
    },
    instantSeek(targetSec) {
      stopNodes(); pending.length = 0
      if (!st.audioCtx || !st.gainNode) return 0
      let cursorCtx = st.audioCtx.currentTime + 0.015, firstStart = cursorCtx, scheduledAny = false, queued = 0
      for (const seg of ring) {
        if (seg.endPts <= targetSec + 0.005) continue
        const dur = scheduleBuffer(seg.buf, seg.pts, Math.max(0, targetSec - seg.pts), cursorCtx)
        if (dur <= 0) continue
        if (!scheduledAny) { firstStart = cursorCtx; scheduledAny = true }
        cursorCtx += dur; queued += dur
      }
      nextCtxTime = cursorCtx; st.audioStarted = scheduledAny; baseMedia = targetSec; baseCtx = firstStart
      return queued
    },
    reset(targetSec) {
      stopNodes(); ring.length = 0; pending.length = 0
      lastAudioPts = nextCtxTime = baseCtx = 0
      st.audioStarted = st.audioRateChecked = false
      baseMedia = targetSec
    },
    dispose() {
      stopNodes(); ring.length = 0; pending.length = 0
      if (st.audioCtx) {
        try { st.audioCtx.onstatechange = null; st.gainNode?.disconnect?.(); st.audioCtx.close() }
        catch (err) { console.debug('dispose audioCtx:', err) }
      }
      st.audioCtx = st.gainNode = null
    }
  }
}
