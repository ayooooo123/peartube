import b4a from 'b4a'

export const SOUNDCLOUD_SEARCH_CAP = 20
export const SOUNDCLOUD_BITRATE = 128
export const TRACK_ID = /^[A-Za-z0-9_-]{1,64}$/
const CLIENT_ID_PATTERNS = [
  /client_id\s*[:=]\s*["']([A-Za-z0-9_-]{16,64})["']/,
  /client_id=([A-Za-z0-9_-]{16,64})/
]

function asText(body) {
  if (typeof body === 'string') return body
  return body ? b4a.toString(body, 'utf8') : ''
}
const httpErr = (msg, status) => Object.assign(new Error(msg), { status })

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
    if (!/sndcdn\.com\/assets\/|\/assets\/[^/]+\.js/i.test(resolved) || seen.has(resolved)) continue
    seen.add(resolved)
    urls.push(resolved)
  }
  return urls
}

export function scArtwork(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) return ''
  return /sndcdn\.com/i.test(raw)
    ? raw.replace(/-large\.(jpg|jpeg|png|webp)$/i, '-t300x300.$1')
    : raw
}

export function createSoundcloudApi({
  getFetch,
  siteBase = 'https://soundcloud.com',
  apiBase = 'https://api-v2.soundcloud.com',
  defaultTimeoutMs = 20_000,
  preserve429 = false
}) {
  let cachedClientId = null

  async function scrapeClientId(timeoutMs) {
    const fetchBytes = getFetch()
    const pageRes = await fetchBytes(siteBase, {
      timeoutMs,
      maxBytes: 4 * 1024 * 1024,
      headers: { accept: 'text/html' }
    })
    if (pageRes.status < 200 || pageRes.status >= 300)
      throw httpErr(`SoundCloud homepage answered ${pageRes.status}`, 502)
    const html = asText(pageRes.body)
    const inline = extractClientId(html)
    if (inline) return inline
    for (const src of extractScriptUrls(html, siteBase).slice(-8).reverse()) {
      try {
        const res = await fetchBytes(src, { timeoutMs, maxBytes: 6 * 1024 * 1024 })
        if (res.status !== 200) continue
        const found = extractClientId(asText(res.body))
        if (found) return found
      } catch {
        continue
      }
    }
    throw httpErr('Could not find a SoundCloud client_id', 502)
  }

  async function getJson(pathAndQuery, timeoutMs = defaultTimeoutMs) {
    const fetchBytes = getFetch()
    const base = apiBase.replace(/\/+$/, '')
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!cachedClientId) cachedClientId = await scrapeClientId(timeoutMs)
      const sep = pathAndQuery.includes('?') ? '&' : '?'
      const url = `${base}${pathAndQuery}${sep}client_id=${encodeURIComponent(cachedClientId)}`
      const res = await fetchBytes(url, {
        timeoutMs,
        maxBytes: 2 * 1024 * 1024,
        headers: { accept: 'application/json' }
      })
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        cachedClientId = null
        continue
      }
      if (res.status < 200 || res.status >= 300)
        throw httpErr(
          `SoundCloud API answered ${res.status}`,
          preserve429 && res.status === 429 ? 429 : 502
        )
      try {
        return JSON.parse(asText(res.body))
      } catch {
        throw httpErr('SoundCloud returned invalid JSON', 502)
      }
    }
    throw httpErr('SoundCloud refused the client_id', 502)
  }

  return { getJson }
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
  const rows = []
  const seen = new Set()
  for (const e of trackListFrom(data)) {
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
    const art = scArtwork(e?.artwork_url) || scArtwork(e?.user?.avatar_url)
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
      length: trackLengthFor(e),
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
