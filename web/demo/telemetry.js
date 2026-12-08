// Live telemetry model for the PearTube WASM browser demo HUD.
import { formatChannels, formatCodec, formatColorSignal } from './format.js'

export function createTelemetryTracker(onTelemetry) {
  const data = {
    tier: 'lite',
    upgraded: false,
    sourceKind: 'idle',
    sourceName: '',
    container: '',
    byteLength: 0,
    videoPath: 'Idle',
    videoCodec: '',
    resolution: '',
    colorSignal: '',
    audioCodec: '',
    audioDetail: '',
    subCodec: 'Off',
    subKind: '',
    wasmHeapBytes: 0,
    cachedBlocks: 0,
    liteEncodedBytes: 0,
    fullEncodedBytes: 0,
    openLatencyMs: null,
    lastSeekLatencyMs: null
  }
  let openT0 = 0
  let seekT0 = 0

  function emit() {
    onTelemetry?.({ ...data })
  }

  function setTier(nextTier) {
    if (!nextTier) return
    if (nextTier === 'full' && data.tier === 'lite') data.upgraded = true
    data.tier = nextTier
  }

  return {
    emit,
    setTier(nextTier) {
      setTier(nextTier)
      emit()
    },
    markUpgraded() {
      data.tier = 'full'
      data.upgraded = true
      emit()
    },
    setMem(mem) {
      if (mem.tier) setTier(mem.tier)
      data.wasmHeapBytes = mem.wasm || 0
      data.cachedBlocks = mem.blocks || 0
      emit()
    },
    setWasmTiming(timing) {
      if (timing.liteEncodedBytes > 0) data.liteEncodedBytes = timing.liteEncodedBytes
      if (timing.fullEncodedBytes > 0) data.fullEncodedBytes = timing.fullEncodedBytes
      emit()
    },
    startOpen(sourceKind, sourceName) {
      openT0 = performance.now()
      seekT0 = 0
      Object.assign(data, {
        sourceKind,
        sourceName,
        container: '',
        byteLength: 0,
        videoPath: 'Opening…',
        videoCodec: '',
        resolution: '',
        colorSignal: '',
        audioCodec: '',
        audioDetail: '',
        subCodec: 'Off',
        subKind: '',
        openLatencyMs: null,
        lastSeekLatencyMs: null
      })
      emit()
    },
    startSeek() {
      seekT0 = performance.now()
    },
    clearTimers() {
      openT0 = 0
      seekT0 = 0
    },
    recordFrameLatency() {
      const now = performance.now()
      if (openT0 > 0) {
        data.openLatencyMs = Math.max(1, Math.round(now - openT0))
        openT0 = 0
      }
      if (seekT0 > 0) {
        data.lastSeekLatencyMs = Math.max(1, Math.round(now - seekT0))
        seekT0 = 0
      }
      emit()
    },
    setVideoPath(path) {
      data.videoPath = path
      emit()
    },
    updateTracks(session, videoPath) {
      if (!session?.manifest) return
      const mf = session.manifest
      const tracks = mf.tracks || []
      const vt = tracks.find((t) => t.stream === session.videoStream)
      const at = tracks.find((t) => t.stream === session.audioStream)
      const st = tracks.find((t) => t.stream === session.subStream)
      if (mf.tier) setTier(mf.tier)
      data.container = mf.container || ''
      data.byteLength = session.byteLength || data.byteLength
      data.videoPath = videoPath
      data.videoCodec = vt ? formatCodec(vt.codec) : 'None'
      const w = vt?.width || mf.width || 0
      const h = vt?.height || mf.height || 0
      data.resolution = w > 0 && h > 0 ? `${w}×${h}` : ''
      data.colorSignal = vt ? formatColorSignal(mf.videoColor) : ''
      data.audioCodec = at ? formatCodec(at.codec) : 'None'
      const ch = at ? formatChannels(at.channels) : ''
      const hz = at?.sampleRate
        ? `${(at.sampleRate / 1000).toFixed(at.sampleRate % 1000 ? 1 : 0)} kHz`
        : ''
      data.audioDetail = at ? [ch, hz].filter(Boolean).join(' · ') : ''
      data.subCodec = st ? formatCodec(st.codec) : 'Off'
      data.subKind = !st ? '' : /pgs|dvd|dvb|bitmap/i.test(st.codec || '') ? 'bitmap' : 'text'
      emit()
    }
  }
}
