// Live telemetry model for the PearTube WASM browser demo HUD.
import { formatChannels, formatCodec, formatColorSignal } from './format.js'

const RESET_FIELDS = {
  container: '', byteLength: 0, videoPath: 'Opening…', videoCodec: '', resolution: '',
  colorSignal: '', audioCodec: '', audioDetail: '', subCodec: 'Off', subKind: '',
  openLatencyMs: null, lastSeekLatencyMs: null
}

export function createTelemetryTracker(onTelemetry) {
  const data = {
    tier: 'lite', upgraded: false, sourceKind: 'idle', sourceName: '', ...RESET_FIELDS,
    videoPath: 'Idle', wasmHeapBytes: 0, cachedBlocks: 0, liteEncodedBytes: 0, fullEncodedBytes: 0
  }
  let openT0 = 0, seekT0 = 0
  const emit = () => onTelemetry?.({ ...data })
  const applyTier = (nextTier) => {
    if (!nextTier) return
    if (nextTier === 'full' && data.tier === 'lite') data.upgraded = true
    data.tier = nextTier
  }

  return {
    emit,
    setTier(nextTier) { applyTier(nextTier); emit() },
    markUpgraded() { data.tier = 'full'; data.upgraded = true; emit() },
    setMem(mem) {
      if (mem.tier) applyTier(mem.tier)
      data.wasmHeapBytes = mem.wasm || 0
      data.cachedBlocks = mem.blocks || 0
      emit()
    },
    setWasmTiming(t) {
      if (t.liteEncodedBytes > 0) data.liteEncodedBytes = t.liteEncodedBytes
      if (t.fullEncodedBytes > 0) data.fullEncodedBytes = t.fullEncodedBytes
      emit()
    },
    startOpen(sourceKind, sourceName) {
      openT0 = performance.now(); seekT0 = 0
      Object.assign(data, RESET_FIELDS, { sourceKind, sourceName })
      emit()
    },
    startSeek() { seekT0 = performance.now() },
    clearTimers() { openT0 = seekT0 = 0 },
    recordFrameLatency() {
      const now = performance.now()
      if (openT0 > 0) { data.openLatencyMs = Math.max(1, Math.round(now - openT0)); openT0 = 0 }
      if (seekT0 > 0) { data.lastSeekLatencyMs = Math.max(1, Math.round(now - seekT0)); seekT0 = 0 }
      emit()
    },
    setVideoPath(path) { data.videoPath = path; emit() },
    updateTracks(session, videoPath) {
      const mf = session?.manifest
      if (!mf) return
      const tracks = mf.tracks || []
      const vt = tracks.find((t) => t.stream === session.videoStream)
      const at = tracks.find((t) => t.stream === session.audioStream)
      const st = tracks.find((t) => t.stream === session.subStream)
      if (mf.tier) applyTier(mf.tier)
      const w = vt?.width || mf.width || 0, h = vt?.height || mf.height || 0
      const hz = at?.sampleRate ? `${(at.sampleRate / 1000).toFixed(at.sampleRate % 1000 ? 1 : 0)} kHz` : ''
      Object.assign(data, {
        container: mf.container || '', byteLength: session.byteLength || data.byteLength, videoPath,
        videoCodec: vt ? formatCodec(vt.codec) : 'None', resolution: w > 0 && h > 0 ? `${w}×${h}` : '',
        colorSignal: vt ? formatColorSignal(mf.videoColor) : '', audioCodec: at ? formatCodec(at.codec) : 'None',
        audioDetail: at ? [formatChannels(at.channels), hz].filter(Boolean).join(' · ') : '',
        subCodec: st ? formatCodec(st.codec) : 'Off',
        subKind: !st ? '' : /pgs|dvd|dvb|bitmap/i.test(st.codec || '') ? 'bitmap' : 'text'
      })
      emit()
    }
  }
}
