import { THUMB_HEADERS, sha256Hex, sniffImageMime } from './discover-feeds.js'

const THUMB_MAX_BYTES = 4 * 1024 * 1024
const THUMB_URLS_MAX = 2048
const THUMB_CACHE_MAX = 512
const THUMB_TOKEN = /^[0-9a-f]{20}$/
const IMAGE_MIME = /^image\/(jpe?g|png|webp|gif)\b/i

export function createDiscoverThumbs(fetchBytes) {
  const thumbUrls = new Map()
  const thumbCache = new Map()

  function registerThumb(rawUrl) {
    if (typeof rawUrl !== 'string') return ''
    let clean = rawUrl.trim()
    if (clean.startsWith('//')) clean = `https:${clean}`
    if (!/^https?:\/\//i.test(clean)) return ''
    const token = sha256Hex(clean).slice(0, 20)
    thumbUrls.set(token, clean)
    while (thumbUrls.size > THUMB_URLS_MAX) thumbUrls.delete(thumbUrls.keys().next().value)
    return `/v1/discover/thumb/${token}`
  }

  async function thumb(token) {
    if (!THUMB_TOKEN.test(String(token || ''))) return null
    const cached = thumbCache.get(token)
    if (cached) return cached
    const url = thumbUrls.get(token)
    if (!url || typeof fetchBytes !== 'function') return null
    let res
    try {
      res = await fetchBytes(url, {
        timeoutMs: 8000,
        maxBytes: THUMB_MAX_BYTES,
        headers: THUMB_HEADERS
      })
    } catch {
      return null
    }
    if (
      !res ||
      res.status !== 200 ||
      !res.body ||
      res.body.byteLength === 0 ||
      res.body.byteLength > THUMB_MAX_BYTES
    )
      return null
    const rawType = String(res.headers?.['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    const normalized = rawType === 'image/jpg' ? 'image/jpeg' : rawType
    const mime = IMAGE_MIME.test(normalized) ? normalized : sniffImageMime(res.body)
    if (!mime) return null
    const entry = { type: mime, bytes: res.body }
    thumbCache.set(token, entry)
    while (thumbCache.size > THUMB_CACHE_MAX) thumbCache.delete(thumbCache.keys().next().value)
    return entry
  }

  function clearThumbs() {
    thumbUrls.clear()
    thumbCache.clear()
  }

  return { registerThumb, thumb, clearThumbs }
}
