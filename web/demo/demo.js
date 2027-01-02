// Standalone PearTube WASM browser demo UI wiring: drag-and-drop / file picker,
// ?url= HTTP Range loader, track & chapter selectors, and live telemetry HUD.
import { createDemoPlayer } from './player-session.js'
import { chapterGaps, formatBytes, formatClock, formatTrackOption, validateMediaUrl } from './format.js'

const SAMPLES = []
const $ = (id) => document.getElementById(id)
const IDS = [
  'tierPill', 'openFileBtn', 'dropPickBtn', 'fileInput', 'toggleUrlBtn', 'urlBar', 'urlInput',
  'fileProtoBanner', 'stageWrap', 'stage', 'statusToast', 'audioUnlockBtn', 'dropzone', 'sampleBar',
  'seekInput', 'seekChapters', 'clockLabel', 'playBtn', 'backBtn', 'fwdBtn', 'muteBtn', 'volInput',
  'audioSelect', 'subSelect', 'chapterSelect', 'fsBtn', 'hudTier', 'hudTierSub', 'hudVideo',
  'hudVideoSub', 'hudAudio', 'hudAudioSub', 'hudSub', 'hudSubSub', 'hudLatency', 'hudLatencySub',
  'hudSource', 'hudSourceSub', 'dragOverlay'
]
const els = Object.fromEntries(IDS.map((id) => [id, $(id)]))
Object.assign(els, {
  video: $('demoVideo'), glCanvas: $('demoGlCanvas'), canvas2d: $('demoCanvas2d'),
  subCanvas: $('demoSubCanvas'), subText: $('demoSubText')
})

let lastManifestRef = null, lastDuration = 0, muted = false, dragDepth = 0
if (location.protocol === 'file:') els.fileProtoBanner.hidden = false

const mkOpt = (value, text, selected = false) => Object.assign(document.createElement('option'), { value: String(value), textContent: text, selected })

function showToast(text, isErr = false) {
  els.statusToast.hidden = !text
  els.statusToast.classList.toggle('is-err', Boolean(text && isErr))
  els.statusToast.textContent = text || ''
}

function populateTracks(manifest, state) {
  const tracks = manifest.tracks || []
  const auds = tracks.filter((t) => t.kind === 'audio')
  const subs = tracks.filter((t) => t.kind === 'subtitle')
  els.audioSelect.replaceChildren(
    ...(auds.length ? auds.map((t, i) => mkOpt(t.stream, formatTrackOption(t, i, 'audio'), t.stream === state.audioStream)) : [mkOpt(-1, 'No audio')])
  )
  els.audioSelect.disabled = auds.length <= 1
  els.subSelect.replaceChildren(
    mkOpt(-1, 'Subtitles off'),
    ...subs.map((t, i) => mkOpt(t.stream, formatTrackOption(t, i, 'subtitle'), t.stream === state.subStream))
  )
  els.subSelect.disabled = subs.length === 0
}

function populateChapters(chapters, duration) {
  els.seekChapters.replaceChildren(
    ...chapterGaps(chapters, duration).map((frac) => {
      const mark = document.createElement('span')
      mark.style.left = `${frac * 100}%`
      return mark
    })
  )
  els.chapterSelect.replaceChildren(
    ...(chapters.length >= 2 ? chapters.map((ch) => mkOpt(ch.start, `${ch.index + 1}. ${ch.title} (${formatClock(ch.start)})`)) : [])
  )
  els.chapterSelect.hidden = chapters.length < 2
}

function renderTelemetry(t) {
  const isFull = t.tier === 'full', encodedBytes = isFull ? t.fullEncodedBytes : t.liteEncodedBytes
  els.tierPill.className = isFull ? 'pill pill-full' : 'pill pill-lite'
  els.tierPill.textContent = isFull ? 'full · 3.36 MB br' : 'lite · 909 KB br'
  els.hudTier.textContent = isFull
    ? `full · Build 3.36 MB br / 10.44 MB raw${t.upgraded ? ' (lazy)' : ''}`
    : 'lite · Build 909 KB br / 2.30 MB raw'
  els.hudTierSub.textContent = [
    isFull ? 'SW video decoders loaded' : '0 SW video decoders',
    t.wasmHeapBytes > 0 ? `Heap ${formatBytes(t.wasmHeapBytes)}` : '',
    t.cachedBlocks > 0 ? `${t.cachedBlocks}×2 MiB cached` : '',
    encodedBytes > 0 ? `Encoded payload ${formatBytes(encodedBytes)}` : ''
  ].filter(Boolean).join(' · ')
  els.hudVideo.textContent = t.videoPath || 'Idle'
  els.hudVideoSub.textContent = [t.videoCodec, t.resolution, t.colorSignal].filter(Boolean).join(' · ') || 'MSE HW → WebCodecs → WASM SIMD WebGL2'
  els.hudAudio.textContent = t.audioCodec && t.audioCodec !== 'None' ? `${t.audioCodec} → Web Audio` : 'Rust/WASM → Web Audio'
  els.hudAudioSub.textContent = t.audioDetail || 'AC-3, E-AC-3, DTS, TrueHD, AAC, Opus, FLAC, LPCM'
  els.hudSub.textContent = t.subKind ? `${t.subCodec} (${t.subKind})` : t.subCodec || 'Off'
  els.hudSubSub.textContent = [t.container, t.byteLength > 0 ? formatBytes(t.byteLength) : ''].filter(Boolean).join(' · ') || 'MKV, WebM, MP4, TS + PGS/VobSub/SRT/ASS'
  els.hudLatency.textContent = `Open: ${t.openLatencyMs !== null ? `${t.openLatencyMs} ms` : '—'} · Seek ready: ${t.lastSeekLatencyMs !== null ? `${t.lastSeekLatencyMs} ms` : '—'}`
  els.hudLatencySub.textContent = 'First frame & seek-to-ready timing'
  els.hudSource.textContent = t.sourceName || 'No media loaded'
  els.hudSourceSub.textContent = t.sourceKind === 'local' ? 'Local File slice · 0 bytes uploaded'
    : t.sourceKind === 'http' ? 'HTTP Range 206 stream' : '100% local · 0 bytes uploaded'
}

function renderState(st) {
  els.dropzone.hidden = st.open
  for (const k of ['playBtn', 'backBtn', 'fwdBtn', 'muteBtn', 'fsBtn']) els[k].disabled = !st.open
  els.seekInput.disabled = !st.open || !(st.duration > 0)
  els.audioUnlockBtn.hidden = !(st.open && st.primed && !st.paused && st.audioBlocked)
  els.playBtn.textContent = st.ended ? 'Replay' : st.paused ? 'Play' : 'Pause'
  lastDuration = st.duration || 0
  if (!st.seeking && lastDuration > 0) els.seekInput.value = String(Math.min(1000, Math.round((st.time / lastDuration) * 1000)))
  els.clockLabel.textContent = `${formatClock(st.time)} / ${formatClock(lastDuration)}`
  if (st.manifest && st.manifest !== lastManifestRef) {
    lastManifestRef = st.manifest
    populateTracks(st.manifest, st)
    populateChapters(st.chapters, lastDuration)
  } else if (!st.open) {
    lastManifestRef = null
    els.audioSelect.disabled = els.subSelect.disabled = els.chapterSelect.hidden = true
    els.seekChapters.replaceChildren()
  }
  if (st.status) showToast(st.status, false)
  else if (!els.statusToast.classList.contains('is-err')) showToast('')
}

const player = createDemoPlayer({
  video: els.video, glCanvas: els.glCanvas, canvas2d: els.canvas2d, subCanvas: els.subCanvas, subText: els.subText,
  workerUrl: new URL('./local-worker.js', import.meta.url).href,
  wasmUrl: new URL('../assets/peartube_web.wasm', import.meta.url).href,
  callbacks: { onState: renderState, onTelemetry: renderTelemetry, onError: (msg) => showToast(msg, true) }
})

const openPickedFile = (file) => { if (file) { showToast('Opening local file…', false); player.openFile(file) } }
function openValidatedUrl(raw, label) {
  const checked = validateMediaUrl(raw, document.baseURI)
  if (!checked.ok) { showToast(checked.error, true); return false }
  showToast(label ? `Opening ${label}…` : 'Opening HTTP Range URL…', false)
  return player.openUrl(checked.href, label)
}

els.openFileBtn.addEventListener('click', () => els.fileInput.click())
els.dropPickBtn.addEventListener('click', () => els.fileInput.click())
els.fileInput.addEventListener('change', () => { const f = els.fileInput.files?.[0]; els.fileInput.value = ''; openPickedFile(f) })
els.toggleUrlBtn.addEventListener('click', () => {
  const nextHidden = !els.urlBar.hidden
  els.urlBar.hidden = nextHidden
  els.toggleUrlBtn.setAttribute('aria-expanded', String(!nextHidden))
  if (!nextHidden) els.urlInput.focus()
})
els.urlBar.addEventListener('submit', (ev) => { ev.preventDefault(); openValidatedUrl(els.urlInput.value) })
els.playBtn.addEventListener('click', () => player.togglePlay())
els.backBtn.addEventListener('click', () => player.nudge(-10))
els.fwdBtn.addEventListener('click', () => player.nudge(10))
els.audioUnlockBtn.addEventListener('click', () => player.unlockAudio())
els.muteBtn.addEventListener('click', () => {
  muted = !muted; els.muteBtn.textContent = muted ? 'Unmute' : 'Mute'; player.setMuted(muted)
  if (!muted) player.unlockAudio()
})
els.volInput.addEventListener('input', () => {
  muted = false; els.muteBtn.textContent = 'Mute'; player.setVolume(Number(els.volInput.value) / 100); player.unlockAudio()
})
els.seekInput.addEventListener('pointerdown', () => player.setSeeking(true))
els.seekInput.addEventListener('change', () => {
  player.setSeeking(false)
  if (lastDuration > 0) player.seek((Number(els.seekInput.value) / 1000) * lastDuration)
})
els.audioSelect.addEventListener('change', () => player.setAudioTrack(Number(els.audioSelect.value)))
els.subSelect.addEventListener('change', () => player.setSubTrack(Number(els.subSelect.value)))
els.chapterSelect.addEventListener('change', () => player.seek(Number(els.chapterSelect.value)))
els.fsBtn.addEventListener('click', () => {
  const p = document.fullscreenElement ? document.exitFullscreen() : els.stageWrap.requestFullscreen?.()
  p?.catch((err) => console.debug('fullscreen toggle:', err))
})
els.stage.addEventListener('click', (ev) => { if (!ev.target.closest('#dropzone, #audioUnlockBtn')) player.togglePlay() })

window.addEventListener('dragenter', (ev) => {
  if (!ev.dataTransfer?.types?.includes('Files')) return
  ev.preventDefault(); dragDepth++; els.dragOverlay.hidden = false
})
window.addEventListener('dragover', (ev) => {
  if (!ev.dataTransfer?.types?.includes('Files')) return
  ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'
})
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (dragDepth === 0) els.dragOverlay.hidden = true })
window.addEventListener('drop', (ev) => { ev.preventDefault(); dragDepth = 0; els.dragOverlay.hidden = true; openPickedFile(ev.dataTransfer?.files?.[0]) })
window.addEventListener('keydown', (ev) => {
  if (ev.altKey || ev.ctrlKey || ev.metaKey || /^(INPUT|SELECT|TEXTAREA)$/.test(ev.target?.tagName || '')) return
  const keyActions = { ' ': () => player.togglePlay(), ArrowLeft: () => player.nudge(-10), ArrowRight: () => player.nudge(10), m: () => els.muteBtn.click(), M: () => els.muteBtn.click(), f: () => els.fsBtn.click(), F: () => els.fsBtn.click() }
  if (keyActions[ev.key]) { ev.preventDefault(); keyActions[ev.key]() }
})
window.addEventListener('pagehide', (ev) => { if (!ev.persisted) player.dispose() })

if (SAMPLES.length > 0) {
  els.sampleBar.hidden = false
  for (const sample of SAMPLES) {
    const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'btn btn-subtle', textContent: sample.label })
    btn.addEventListener('click', () => openValidatedUrl(sample.url, sample.label))
    els.sampleBar.append(btn)
  }
}
const queryUrl = new URLSearchParams(location.search).get('url')
if (queryUrl) { els.urlInput.value = queryUrl; openValidatedUrl(queryUrl) }
