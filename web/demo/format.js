// Formatting and pure chapter-boundary helpers for the PearTube WASM browser demo.

const CODEC_LABELS = {
  h264: 'H.264',
  hevc: 'HEVC',
  h265: 'HEVC',
  av1: 'AV1',
  vp9: 'VP9',
  vp8: 'VP8',
  mpeg4: 'MPEG-4',
  mpeg4video: 'MPEG-4',
  mpeg2video: 'MPEG-2',
  vc1: 'VC-1',
  wmv3: 'WMV3',
  eac3: 'E-AC-3',
  ac3: 'AC-3',
  truehd: 'TrueHD',
  mlp: 'MLP',
  dts: 'DTS',
  aac: 'AAC',
  opus: 'Opus',
  flac: 'FLAC',
  mp3: 'MP3',
  vorbis: 'Vorbis',
  pcm_bluray: 'LPCM (BD)',
  pcm_dvd: 'LPCM (DVD)',
  pcm_s16le: 'PCM',
  hdmv_pgs_subtitle: 'PGS',
  pgs: 'PGS',
  dvd_subtitle: 'VobSub',
  dvdsub: 'VobSub',
  dvb_subtitle: 'DVB',
  subrip: 'SRT',
  srt: 'SRT',
  ass: 'ASS',
  ssa: 'SSA',
  webvtt: 'WebVTT',
  mov_text: 'tx3g'
}

export function formatCodec(id) {
  if (!id) return ''
  return CODEC_LABELS[String(id).toLowerCase()] || String(id).toUpperCase()
}

export function formatClock(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0
  const t = Math.floor(sec)
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const s = String(t % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

export function formatChannels(ch) {
  if (ch === 1) return 'Mono'
  if (ch === 2) return 'Stereo'
  if (ch === 6) return '5.1'
  if (ch === 8) return '7.1'
  return ch ? `${ch}ch` : ''
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function languageName(code) {
  if (!code || code === 'und') return ''
  try {
    return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code
  } catch (err) {
    void err
    return code
  }
}

export function formatTrackOption(track, idx, kind) {
  const fallback = kind === 'audio' ? `Audio ${idx + 1}` : `Subtitle ${idx + 1}`
  const title = String(track.title || track.name || '').trim()
  const lang = languageName(track.language) || (!title ? fallback : '')
  const layout = kind === 'audio' ? formatChannels(track.channels) : ''
  const codec = formatCodec(track.codec)
  return [title, lang, layout, codec].filter(Boolean).join(' · ')
}

export function validateMediaUrl(raw, baseHref) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return { ok: false, error: 'Enter a media URL.' }
  let parsed
  try {
    parsed = new URL(trimmed, baseHref)
  } catch (err) {
    void err
    return { ok: false, error: 'Invalid media URL.' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `Unsupported URL scheme (${parsed.protocol}). Only http:// and https:// URLs are allowed.`
    }
  }
  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  if (!hasExplicitScheme && baseHref) {
    try {
      const base = new URL(baseHref)
      if (parsed.origin !== base.origin) {
        return { ok: false, error: 'Relative media paths must resolve to the same origin.' }
      }
    } catch (err) {
      void err
      return { ok: false, error: 'Invalid base origin for relative URL.' }
    }
  }
  return { ok: true, href: parsed.href }
}

export function formatColorSignal(vc) {
  if (!vc || typeof vc !== 'object') return 'SDR'
  const tr = String(vc.transfer || '').toLowerCase()
  const pr = String(vc.primaries || '').toLowerCase()
  if (vc.dovi || vc.dolbyVision) return 'Dolby Vision'
  if (tr === 'pq' || tr === 'smpte2084') return 'HDR10 (PQ)'
  if (tr === 'hlg' || tr === 'arib-std-b67') return 'HLG'
  if (pr === 'bt2020') return 'BT.2020'
  return 'SDR'
}

export function chapterList(chapters, durSec) {
  const raw = []
  for (const ch of Array.isArray(chapters) ? chapters : []) {
    if (!ch || typeof ch !== 'object') continue
    const start = Number(ch.start ?? ch.startSec ?? ch.start_sec)
    if (!Number.isFinite(start) || start < 0 || (durSec > 0 && start >= durSec)) continue
    raw.push({
      title: String(ch.title || ch.name || '').trim(),
      start,
      end: Number(ch.end ?? ch.endSec ?? ch.end_sec)
    })
  }
  raw.sort((a, b) => a.start - b.start)
  const kept = raw.filter((ch, i) => i === 0 || ch.start > raw[i - 1].start)
  const out = []
  for (let i = 0; i < kept.length; i++) {
    const ch = kept[i]
    const nextStart = i + 1 < kept.length ? kept[i + 1].start : Infinity
    const limit = Math.min(nextStart, durSec > 0 ? durSec : Infinity)
    const end = Number.isFinite(ch.end) && ch.end > ch.start ? Math.min(ch.end, limit) : limit
    if (!(end > ch.start)) continue
    out.push({
      index: out.length,
      title: ch.title || `Chapter ${out.length + 1}`,
      start: ch.start,
      end
    })
  }
  return out
}

export function chapterGaps(list, durSec) {
  if (!(durSec > 0) || list.length < 2) return []
  const at = []
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]
    if (ch.start > 0) at.push(ch.start / durSec)
    const next = list[i + 1]
    if (ch.end < durSec && (!next || ch.end < next.start)) at.push(ch.end / durSec)
  }
  return at
}

export function fileExt(nameOrUrl) {
  const clean = String(nameOrUrl || '').split('?')[0].split('#')[0]
  const dot = clean.lastIndexOf('.')
  if (dot < 0) return ''
  const ext = clean.slice(dot + 1).toLowerCase()
  return ext.length <= 5 ? ext : ''
}
