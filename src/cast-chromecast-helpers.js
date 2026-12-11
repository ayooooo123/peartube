import { APP } from './castv2.js'
import { logger } from '#logger'

const DIRECT_MEDIA_RE = /\.(mp4|m4v|m4a|webm|mkv|ts|m2ts|m3u8|mov|avi|mp3|ogg)(\?|$|&|#)/i

export function failClosedError(picked, profile) {
  const err = new Error(picked.error || 'not playable on this device')
  err.status = 422
  err.formats = picked.formats || []
  err.profile = { id: profile.id, name: profile.name }
  return err
}

export function publicDevice(d) {
  if (!d) return null
  return {
    id: d.id,
    name: d.name,
    host: d.host,
    port: d.port,
    model: d.model,
    profile: d.profile,
    online: Boolean(d.online)
  }
}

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
        return u.href
      }
      return u.href
    } catch (err) {
      logger.debug('makeLanUrl parse failed:', err?.message || err)
      return s
    }
  }
  if (s.startsWith('/') && lanHost && apiPort) {
    return `http://${lanHost}:${apiPort}${s}`
  }
  return s
}

export function parseReceiverStatus(status) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    return { valid: false, app: null }
  }
  const apps = status.applications
  if (!Array.isArray(apps)) return { valid: false, app: null }
  if (
    apps.some(
      (a) =>
        !a ||
        typeof a !== 'object' ||
        Array.isArray(a) ||
        typeof a.appId !== 'string' ||
        !a.appId.trim()
    )
  ) {
    return { valid: false, app: null }
  }
  const app = apps.find((a) => a.appId === APP.DASHCAST) || null
  return { valid: true, app }
}

export function findDashCastApp(status) {
  return parseReceiverStatus(status).app
}

export async function resolveChromecastMedia(
  payload,
  { lanHost, apiPort, getNode, getDiscover, ubitInfo, probeMedia }
) {
  if (Array.isArray(payload.formats) || payload.streamingData || Array.isArray(payload.qualities)) {
    return {
      descriptor: payload,
      title: String(payload.title || 'PearTube Stream'),
      preferRelayUrl: Boolean(payload.qualities)
    }
  }
  if (payload.key) {
    const node = getNode()
    if (!node) throw Object.assign(new Error('Node is not ready'), { status: 503 })
    const entry = await node.findEntry?.(payload.key)
    if (!entry) throw Object.assign(new Error('Library entry not found'), { status: 404 })
    const rawStreamUrl = node.streamUrl(entry)
    const search = new URL(rawStreamUrl).search
    const mediaUrl =
      lanHost && apiPort ? `http://${lanHost}:${apiPort}/v1/blob${search}` : rawStreamUrl
    const probed =
      typeof probeMedia === 'function'
        ? await probeMedia(rawStreamUrl).catch((err) => {
            logger.debug('chromecast probeMedia failed:', err?.message || err)
            return null
          })
        : null
    const descriptor = probed
      ? { url: mediaUrl, media: probed, title: entry.title }
      : {
          url: mediaUrl,
          container: payload.container || '',
          contentType: payload.contentType || '',
          title: entry.title
        }
    return {
      descriptor,
      title: String(payload.title || entry.title || 'PearTube Stream'),
      preferRelayUrl: false
    }
  }

  const rawUrl = String(payload.url || payload.mediaUrl || payload.source || '').trim()
  if (!rawUrl)
    throw Object.assign(new Error('url, mediaUrl, key, or formats is required'), { status: 400 })

  const explicitMeta = Boolean(
    payload.media || payload.container || payload.video || payload.audio || payload.contentType
  )
  if (!explicitMeta) {
    const tokMatch = /\/v1\/discover\/stream\/([0-9a-f]{48})\b/i.exec(rawUrl)
    const tm = tokMatch ? getDiscover()?.describeStreamToken?.(tokMatch[1]) : null
    if (tm) {
      const url = makeLanUrl(tm.hls && tm.url ? tm.url : rawUrl, lanHost, apiPort)
      return {
        descriptor: { ...tm, url },
        title: String(payload.title || 'PearTube Stream'),
        preferRelayUrl: false
      }
    }
  }
  if (explicitMeta || isDirectMediaUrl(rawUrl)) {
    return {
      descriptor: {
        url: makeLanUrl(rawUrl, lanHost, apiPort),
        contentType: payload.contentType,
        container: payload.container,
        video: payload.video,
        audio: payload.audio,
        height: payload.height,
        media: payload.media,
        hls: payload.hls
      },
      title: String(payload.title || rawUrl.split('/').pop() || 'PearTube Stream'),
      preferRelayUrl: false
    }
  }

  if (typeof ubitInfo === 'function') {
    const info = await ubitInfo(rawUrl, { timeoutMs: 25_000 })
    return {
      descriptor: info,
      title: String(payload.title || info?.title || rawUrl),
      preferRelayUrl: false
    }
  }
  const discoverCtrl = getDiscover()
  if (discoverCtrl?.watch) {
    const watched = await discoverCtrl.watch({ url: rawUrl })
    return {
      descriptor: watched,
      title: String(payload.title || watched?.title || rawUrl),
      preferRelayUrl: true
    }
  }
  return {
    descriptor: { url: rawUrl },
    title: String(payload.title || rawUrl),
    preferRelayUrl: false
  }
}
