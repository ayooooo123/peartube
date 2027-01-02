import { logger } from '#logger'

const DIRECT_MEDIA_RE = /\.(mp4|m4v|m4a|webm|mkv|ts|m2ts|m3u8|mov|avi|mp3|ogg)(\?|$|&|#)/i

export function isDirectMediaUrl(rawUrl) {
  const s = String(rawUrl || '').trim()
  if (DIRECT_MEDIA_RE.test(s)) return true
  try {
    const p = new URL(s, 'http://localhost').pathname
    return (
      p.startsWith('/v1/blob') || p.startsWith('/v1/discover/stream/') || p.startsWith('/media/')
    )
  } catch (err) {
    logger.debug('isDirectMediaUrl parse failed:', err?.message || err)
    return false
  }
}

export function makeLanUrl(rawUrl, lanHost, apiPort) {
  const s = String(rawUrl || '').trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s)
      if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && lanHost) {
        u.hostname = lanHost
        if (apiPort && !u.port) u.port = String(apiPort)
      }
      return u.href
    } catch (err) {
      logger.debug('makeLanUrl parse failed:', err?.message || err)
      return s
    }
  }
  return s.startsWith('/') && lanHost && apiPort ? `http://${lanHost}:${apiPort}${s}` : s
}
