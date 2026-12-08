// Standalone PearTube WASM browser demo UI wiring: drag-and-drop / file picker,
// ?url= HTTP Range loader, track & chapter selectors, and live telemetry HUD.
import { createDemoPlayer } from './player-session.js'
import { chapterGaps, formatBytes, formatClock, formatTrackOption } from './format.js'

// Optional externally hosted open-license sample clips (kept empty in git; see DEPLOY.md).
const SAMPLES = []

const $ = (id) => document.getElementById(id)

const els = {
  tierPill: $('tierPill'),
  openFileBtn: $('openFileBtn'),
  dropPickBtn: $('dropPickBtn'),
  fileInput: $('fileInput'),
  toggleUrlBtn: $('toggleUrlBtn'),
  urlBar: $('urlBar'),
  urlInput: $('urlInput'),
  fileProtoBanner: $('fileProtoBanner'),
  stageWrap: $('stageWrap'),
  stage: $('stage'),
  video: $('demoVideo'),
  glCanvas: $('demoGlCanvas'),
  canvas2d: $('demoCanvas2d'),
  subCanvas: $('demoSubCanvas'),
  subText: $('demoSubText'),
  statusToast: $('statusToast'),
  audioUnlockBtn: $('audioUnlockBtn'),
  dropzone: $('dropzone'),
  sampleBar: $('sampleBar'),
  seekInput: $('seekInput'),
  seekChapters: $('seekChapters'),
  clockLabel: $('clockLabel'),
  playBtn: $('playBtn'),
  backBtn: $('backBtn'),
  fwdBtn: $('fwdBtn'),
  muteBtn: $('muteBtn'),
  volInput: $('volInput'),
  audioSelect: $('audioSelect'),
  subSelect: $('subSelect'),
  chapterSelect: $('chapterSelect'),
  fsBtn: $('fsBtn'),
  hudTier: $('hudTier'),
  hudTierSub: $('hudTierSub'),
  hudVideo: $('hudVideo'),
  hudVideoSub: $('hudVideoSub'),
  hudAudio: $('hudAudio'),
  hudAudioSub: $('hudAudioSub'),
  hudSub: $('hudSub'),
  hudSubSub: $('hudSubSub'),
  hudLatency: $('hudLatency'),
  hudLatencySub: $('hudLatencySub'),
  hudSource: $('hudSource'),
  hudSourceSub: $('hudSourceSub'),
  dragOverlay: $('dragOverlay')
}

let lastManifestRef = null
let lastDuration = 0
let muted = false
let dragDepth = 0

if (location.protocol === 'file:') {
  els.fileProtoBanner.hidden = false
}

function measuredWasmTransferBytes(tier) {
  if (typeof performance.getEntriesByType !== 'function') return 0
  const needle = tier === 'full' ? '/peartube_web.wasm' : '/peartube_web_lite.wasm'
  const entries = performance.getEntriesByType('resource')
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (typeof e.name === 'string' && e.name.includes(needle) && e.transferSize > 0) {
      return e.transferSize
    }
  }
  return 0
}

function showToast(text, isErr = false) {
  if (!text) {
    els.statusToast.hidden = true
    els.statusToast.classList.remove('is-err')
    els.statusToast.textContent = ''
    return
  }
  els.statusToast.hidden = false
  els.statusToast.classList.toggle('is-err', Boolean(isErr))
  els.statusToast.textContent = text
}

function populateTracks(manifest, state) {
  const tracks = manifest.tracks || []
  const auds = tracks.filter((t) => t.kind === 'audio')
  const subs = tracks.filter((t) => t.kind === 'subtitle')

  els.audioSelect.replaceChildren()
  if (auds.length === 0) {
    const opt = document.createElement('option')
    opt.value = '-1'
    opt.textContent = 'No audio'
    els.audioSelect.append(opt)
    els.audioSelect.disabled = true
  } else {
    auds.forEach((t, idx) => {
      const opt = document.createElement('option')
      opt.value = String(t.stream)
      opt.textContent = formatTrackOption(t, idx, 'audio')
      opt.selected = t.stream === state.audioStream
      els.audioSelect.append(opt)
    })
    els.audioSelect.disabled = auds.length <= 1
  }

  els.subSelect.replaceChildren()
  const offOpt = document.createElement('option')
  offOpt.value = '-1'
  offOpt.textContent = 'Subtitles off'
  els.subSelect.append(offOpt)
  subs.forEach((t, idx) => {
    const opt = document.createElement('option')
    opt.value = String(t.stream)
    opt.textContent = formatTrackOption(t, idx, 'subtitle')
    opt.selected = t.stream === state.subStream
    els.subSelect.append(opt)
  })
  els.subSelect.disabled = subs.length === 0
}

function populateChapters(chapters, duration) {
  els.seekChapters.replaceChildren()
  const gaps = chapterGaps(chapters, duration)
  for (const frac of gaps) {
    const mark = document.createElement('span')
    mark.style.left = `${frac * 100}%`
    els.seekChapters.append(mark)
  }
  els.chapterSelect.replaceChildren()
  if (chapters.length < 2) {
    els.chapterSelect.hidden = true
    return
  }
  chapters.forEach((ch) => {
    const opt = document.createElement('option')
    opt.value = String(ch.start)
    opt.textContent = `${ch.index + 1}. ${ch.title} (${formatClock(ch.start)})`
    els.chapterSelect.append(opt)
  })
  els.chapterSelect.hidden = false
}

function renderTelemetry(t) {
  const isFull = t.tier === 'full'
  const wireBytes = measuredWasmTransferBytes(t.tier)
  const wireText = wireBytes > 0 ? ` · wire ${formatBytes(wireBytes)}` : ''
  els.tierPill.className = isFull ? 'pill pill-full' : 'pill pill-lite'
  els.tierPill.textContent = isFull ? 'full · 3.36 MB br' : 'lite · 909 KB br'

  els.hudTier.textContent = isFull
    ? `full · 3.36 MB br / 10.44 MB raw${t.upgraded ? ' (lazy)' : ''}`
    : 'lite · 909 KB br / 2.30 MB raw'
  const heapText = t.wasmHeapBytes > 0 ? `Heap ${formatBytes(t.wasmHeapBytes)}` : 'Ready'
  const blockText = t.cachedBlocks > 0 ? ` · ${t.cachedBlocks}×2 MiB cached` : ''
  els.hudTierSub.textContent = `${heapText}${blockText}${wireText}`

  els.hudVideo.textContent = t.videoPath || 'Idle'
  const vMeta = [t.videoCodec, t.resolution, t.colorSignal].filter(Boolean).join(' · ')
  els.hudVideoSub.textContent = vMeta || 'MSE HW → WebCodecs → WASM SIMD WebGL2'

  els.hudAudio.textContent =
    t.audioCodec && t.audioCodec !== 'None'
      ? `${t.audioCodec} → Web Audio`
      : 'Rust/WASM → Web Audio'
  els.hudAudioSub.textContent =
    t.audioDetail || 'AC-3, E-AC-3, DTS, TrueHD, AAC, Opus, FLAC, LPCM'

  const subText = t.subKind ? `${t.subCodec} (${t.subKind})` : t.subCodec || 'Off'
  els.hudSub.textContent = subText
  const cMeta = [t.container, t.byteLength > 0 ? formatBytes(t.byteLength) : '']
    .filter(Boolean)
    .join(' · ')
  els.hudSubSub.textContent = cMeta || 'MKV, WebM, MP4, TS + PGS/VobSub/SRT/ASS'

  const openStr = t.openLatencyMs !== null ? `${t.openLatencyMs} ms` : '—'
  const seekStr = t.lastSeekLatencyMs !== null ? `${t.lastSeekLatencyMs} ms` : '—'
  els.hudLatency.textContent = `Open: ${openStr} · Seek: ${seekStr}`
  els.hudLatencySub.textContent = 'First frame & O(1) byte-range seek timing'

  els.hudSource.textContent = t.sourceName || 'No media loaded'
  if (t.sourceKind === 'local') {
    els.hudSourceSub.textContent = 'Local File slice · 0 bytes uploaded'
  } else if (t.sourceKind === 'http') {
    els.hudSourceSub.textContent = 'HTTP Range 206 stream'
  } else {
    els.hudSourceSub.textContent = '100% local · 0 bytes uploaded'
  }
}

function renderState(st) {
  els.dropzone.hidden = st.open
  els.playBtn.disabled = !st.open
  els.backBtn.disabled = !st.open
  els.fwdBtn.disabled = !st.open
  els.muteBtn.disabled = !st.open
  els.fsBtn.disabled = !st.open
  els.seekInput.disabled = !st.open || !(st.duration > 0)
  els.audioUnlockBtn.hidden = !(st.open && st.primed && !st.paused && st.audioBlocked)

  if (st.ended) els.playBtn.textContent = 'Replay'
  else els.playBtn.textContent = st.paused ? 'Play' : 'Pause'

  lastDuration = st.duration || 0
  if (!st.seeking && lastDuration > 0) {
    els.seekInput.value = String(Math.min(1000, Math.round((st.time / lastDuration) * 1000)))
  }
  els.clockLabel.textContent = `${formatClock(st.time)} / ${formatClock(lastDuration)}`

  if (st.manifest && st.manifest !== lastManifestRef) {
    lastManifestRef = st.manifest
    populateTracks(st.manifest, st)
    populateChapters(st.chapters, lastDuration)
  } else if (!st.open) {
    lastManifestRef = null
    els.audioSelect.disabled = true
    els.subSelect.disabled = true
    els.chapterSelect.hidden = true
    els.seekChapters.replaceChildren()
  }

  if (st.status) showToast(st.status, false)
  else if (!els.statusToast.classList.contains('is-err')) showToast('')
}

const player = createDemoPlayer({
  video: els.video,
  glCanvas: els.glCanvas,
  canvas2d: els.canvas2d,
  subCanvas: els.subCanvas,
  subText: els.subText,
  workerUrl: new URL('./local-worker.js', import.meta.url).href,
  wasmUrl: new URL('../assets/peartube_web.wasm', import.meta.url).href,
  callbacks: {
    onState: renderState,
    onTelemetry: renderTelemetry,
    onError: (msg) => showToast(msg, true)
  }
})

function openPickedFile(file) {
  if (!file) return
  showToast('Opening local file…', false)
  player.openFile(file)
}

els.openFileBtn.addEventListener('click', () => els.fileInput.click())
els.dropPickBtn.addEventListener('click', () => els.fileInput.click())
els.fileInput.addEventListener('change', () => {
  const file = els.fileInput.files?.[0]
  els.fileInput.value = ''
  openPickedFile(file)
})

els.toggleUrlBtn.addEventListener('click', () => {
  const nextHidden = !els.urlBar.hidden
  els.urlBar.hidden = nextHidden
  els.toggleUrlBtn.setAttribute('aria-expanded', String(!nextHidden))
  if (!nextHidden) els.urlInput.focus()
})

els.urlBar.addEventListener('submit', (ev) => {
  ev.preventDefault()
  const raw = els.urlInput.value.trim()
  if (!raw) return
  showToast('Opening HTTP Range URL…', false)
  player.openUrl(raw)
})

els.playBtn.addEventListener('click', () => player.togglePlay())
els.backBtn.addEventListener('click', () => player.nudge(-10))
els.fwdBtn.addEventListener('click', () => player.nudge(10))
els.audioUnlockBtn.addEventListener('click', () => player.unlockAudio())

els.muteBtn.addEventListener('click', () => {
  muted = !muted
  els.muteBtn.textContent = muted ? 'Unmute' : 'Mute'
  player.setMuted(muted)
  if (!muted) player.unlockAudio()
})

els.volInput.addEventListener('input', () => {
  muted = false
  els.muteBtn.textContent = 'Mute'
  player.setVolume(Number(els.volInput.value) / 100)
  player.unlockAudio()
})

els.seekInput.addEventListener('pointerdown', () => player.setSeeking(true))
els.seekInput.addEventListener('change', () => {
  player.setSeeking(false)
  if (lastDuration > 0) {
    player.seek((Number(els.seekInput.value) / 1000) * lastDuration)
  }
})

els.audioSelect.addEventListener('change', () => {
  player.setAudioTrack(Number(els.audioSelect.value))
})

els.subSelect.addEventListener('change', () => {
  player.setSubTrack(Number(els.subSelect.value))
})

els.chapterSelect.addEventListener('change', () => {
  player.seek(Number(els.chapterSelect.value))
})

els.fsBtn.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
  else els.stageWrap.requestFullscreen?.().catch(() => {})
})

els.stage.addEventListener('click', (ev) => {
  if (ev.target.closest('#dropzone, #audioUnlockBtn')) return
  player.togglePlay()
})

window.addEventListener('dragenter', (ev) => {
  if (!ev.dataTransfer?.types?.includes('Files')) return
  ev.preventDefault()
  dragDepth++
  els.dragOverlay.hidden = false
})

window.addEventListener('dragover', (ev) => {
  if (!ev.dataTransfer?.types?.includes('Files')) return
  ev.preventDefault()
  ev.dataTransfer.dropEffect = 'copy'
})

window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) els.dragOverlay.hidden = true
})

window.addEventListener('drop', (ev) => {
  ev.preventDefault()
  dragDepth = 0
  els.dragOverlay.hidden = true
  const file = ev.dataTransfer?.files?.[0]
  openPickedFile(file)
})

window.addEventListener('keydown', (ev) => {
  if (ev.altKey || ev.ctrlKey || ev.metaKey) return
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(ev.target?.tagName || '')) return
  if (ev.key === ' ') {
    ev.preventDefault()
    player.togglePlay()
  } else if (ev.key === 'ArrowLeft') {
    ev.preventDefault()
    player.nudge(-10)
  } else if (ev.key === 'ArrowRight') {
    ev.preventDefault()
    player.nudge(10)
  } else if (ev.key === 'm' || ev.key === 'M') {
    ev.preventDefault()
    els.muteBtn.click()
  } else if (ev.key === 'f' || ev.key === 'F') {
    ev.preventDefault()
    els.fsBtn.click()
  }
})

if (SAMPLES.length > 0) {
  els.sampleBar.hidden = false
  for (const sample of SAMPLES) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'btn btn-subtle'
    btn.textContent = sample.label
    btn.addEventListener('click', () => {
      showToast(`Opening ${sample.label}…`, false)
      player.openUrl(sample.url, sample.label)
    })
    els.sampleBar.append(btn)
  }
}

const queryUrl = new URLSearchParams(location.search).get('url')
if (queryUrl) {
  els.urlInput.value = queryUrl
  player.openUrl(queryUrl)
}
