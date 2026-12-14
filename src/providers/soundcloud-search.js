// SoundCloud search parsing: the public `client_id` in the SoundCloud homepage or its script bundles, and the rows of
// a `search/tracks` answer.

export const SOUNDCLOUD_SEARCH_CAP = 20
export const SOUNDCLOUD_BITRATE = 128
export const TRACK_ID = /^[A-Za-z0-9_-]{1,64}$/
const CLIENT_ID_PATTERNS = [
  /client_id\s*[:=]\s*["']([A-Za-z0-9_-]{16,64})["']/,
  /client_id=([A-Za-z0-9_-]{16,64})/
]

export function extractClientId(text) {
  for (const re of CLIENT_ID_PATTERNS) {
    const m = re.exec(text)
    if (m && m[1]) return m[1]
  }
  return null
}

export function extractScriptUrls(html, siteBase) {
  const urls = []
  const seen = new Set()
  const re = /<script[^>]+src=["']([^"']+\.js(?:\?[^"']*)?)["']/gi
  let m
  while ((m = re.exec(html)) !== null) {
    let resolved
    try {
      resolved = new URL(m[1], siteBase).href
    } catch {
      continue
    }
    if (!/sndcdn\.com\/assets\/|\/assets\/[^/]+\.js/i.test(resolved)) continue
    if (seen.has(resolved)) continue
    seen.add(resolved)
    urls.push(resolved)
  }
  return urls
}

function artworkUrlFor(e) {
  let raw = null
  if (typeof e?.artwork_url === 'string' && /^https?:\/\//i.test(e.artwork_url)) {
    raw = e.artwork_url
  } else if (typeof e?.user?.avatar_url === 'string' && /^https?:\/\//i.test(e.user.avatar_url)) {
    raw = e.user.avatar_url
  }
  if (!raw) return null
  return /sndcdn\.com/i.test(raw)
    ? raw.replace(/-large\.(jpg|jpeg|png|webp)$/i, '-t300x300.$1')
    : raw
}

function trackListFrom(data) {
  if (Array.isArray(data?.collection)) return data.collection
  if (Array.isArray(data?.tracks)) return data.tracks
  return Array.isArray(data) ? data : []
}

function trackUrlFor(e) {
  if (typeof e?.permalink_url === 'string' && /^https?:\/\//i.test(e.permalink_url))
    return e.permalink_url
  if (typeof e?.url === 'string' && /^https?:\/\//i.test(e.url)) return e.url
  return ''
}

function trackLengthFor(e) {
  const rawSec = Number(e?.length)
  if (Number.isFinite(rawSec) && rawSec > 0) return Math.round(rawSec)
  const rawMs = Number(e?.duration ?? e?.full_duration)
  if (Number.isFinite(rawMs) && rawMs > 0) return Math.round(rawMs / 1000)
  return null
}

export function normalizeSoundcloudResults(data, limit = SOUNDCLOUD_SEARCH_CAP, thumbUrls = null) {
  const list = trackListFrom(data)
  const rows = []
  const seen = new Set()
  for (const e of list) {
    const trackId = String(e?.id ?? e?.trackId ?? '').trim()
    if (!TRACK_ID.test(trackId) || seen.has(trackId)) continue
    const url = trackUrlFor(e)
    if (!url) continue
    seen.add(trackId)
    const artist =
      String(
        e?.user?.username || e?.user?.full_name || e?.artist || e?.publisher_metadata?.artist || ''
      )
        .trim()
        .slice(0, 120) || null
    const length = trackLengthFor(e)
    const art = artworkUrlFor(e)
    if (thumbUrls && art) {
      thumbUrls.set(trackId, art)
      while (thumbUrls.size > 256) thumbUrls.delete(thumbUrls.keys().next().value)
    }
    rows.push({
      title:
        String(e?.title || '')
          .trim()
          .slice(0, 300) || trackId,
      artist,
      length,
      size: null,
      bitrate: SOUNDCLOUD_BITRATE,
      sample_rate: null,
      bit_depth: null,
      lossy: true,
      trackId,
      url,
      channel: artist,
      thumbnail: `/v1/providers/soundcloud/thumb/${trackId}`
    })
    if (rows.length >= limit) break
  }
  return rows
}
