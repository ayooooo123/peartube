import { createHash } from 'node:crypto'
import { BROWSER_UA } from './external/http-client.js'
import b4a from 'b4a'

export const DISCOVER_SOURCES = ['youtube', 'soundcloud', 'rumble', 'odysee', 'peertube']
export const DISCOVER_SOURCE_SET = new Set(DISCOVER_SOURCES)
export const YT_CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/
export const YT_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
export const BROWSER_HEADERS = {
  'user-agent': BROWSER_UA,
  'accept-language': 'en-US,en;q=0.9',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
}

export const httpError = (msg, status) => Object.assign(new Error(msg), { status })
export const sha256Hex = (s) => createHash('sha256').update(String(s)).digest('hex')
export function asText(body) {
  if (typeof body === 'string') return body
  return body ? b4a.toString(body, 'utf8') : ''
}
export function safeJson(body) {
  try {
    return JSON.parse(asText(body))
  } catch {
    return null
  }
}
export function textRuns(node) {
  if (!node) return ''
  if (typeof node.simpleText === 'string') return node.simpleText
  if (Array.isArray(node.runs)) return node.runs.map((r) => r?.text || '').join('')
  return ''
}
export function parseClockToSec(raw) {
  const parts = String(raw || '')
    .trim()
    .split(':')
    .map(Number)
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0))
    return null
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}
export function fixUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  return s.startsWith('//') ? `https:${s}` : s
}
export function parseCompactCount(raw) {
  const token =
    String(raw || '')
      .trim()
      .split(/\s+/)[0] || ''
  const clean = token.replace(/,/g, '')
  const m = /^(\d+(?:\.\d+)?)([KMB])?$/i.exec(clean)
  if (!m) return null
  const mult = m[2] ? { k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] || 1 : 1
  return Math.round(Number(m[1]) * mult)
}
export const normText = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

export function parseYoutubeLockup(lm, registerThumb, creator = null) {
  if (!lm || (lm.contentType && lm.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO')) return null
  const vid = String(lm.contentId || '').trim()
  if (!YT_VIDEO_ID.test(vid)) return null
  const meta = lm.metadata?.lockupMetadataViewModel
  const title =
    String(meta?.title?.content || '')
      .trim()
      .slice(0, 300) || vid
  const sources = lm.contentImage?.thumbnailViewModel?.image?.sources || []
  const rawThumb = fixUrl(
    sources[sources.length - 1]?.url || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`
  )
  let durText = '',
    isLive = false,
    viewsText = '',
    publishedText = ''
  for (const ov of lm.contentImage?.thumbnailViewModel?.overlays || []) {
    const badges =
      ov?.thumbnailBottomOverlayViewModel?.badges ||
      ov?.thumbnailOverlayBadgeViewModel?.thumbnailBadges ||
      []
    for (const b of badges) {
      const t = String(b?.thumbnailBadgeViewModel?.text || '').trim()
      if (!durText && /^\d{1,2}:\d{2}(:\d{2})?$/.test(t)) durText = t
      if (/^live$/i.test(t)) isLive = true
    }
  }
  const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows || []
  for (const row of rows) {
    for (const part of row?.metadataParts || []) {
      const txt = String(part?.text?.content || '').trim()
      if (!viewsText && /view|watching/i.test(txt)) {
        viewsText = txt
        if (/watching/i.test(txt)) isLive = true
      } else if (!publishedText && /ago|streamed|premiered|scheduled/i.test(txt))
        publishedText = txt
    }
  }
  const url = `https://www.youtube.com/watch?v=${vid}`
  const base = {
    id: `youtube:${vid}`,
    source: 'youtube',
    kind: 'video',
    itemId: vid,
    title,
    creatorId: creator?.id || '',
    creatorName:
      creator?.name ||
      String(rows[0]?.metadataParts?.[0]?.text?.content || 'YouTube')
        .trim()
        .slice(0, 120),
    creatorUrl: creator?.url || url,
    url,
    thumbnail: registerThumb ? registerThumb(rawThumb) : '',
    duration: parseClockToSec(durText),
    publishedAt: 0,
    acquireId: acquireIdFor('youtube', url),
    audioOnly: false,
    music: null,
    inLibrary: false
  }
  if (!creator) return base
  const parsedCount = parseCompactCount(viewsText)
  return {
    ...base,
    publishedText,
    viewCount: isLive ? null : parsedCount,
    viewsText,
    isLive,
    watchingNow: isLive ? parsedCount : null
  }
}

export function decodeEntities(raw) {
  return String(raw || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const cp = Number(n)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const cp = parseInt(h, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
}

export function xmlTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i')
  const m = re.exec(block)
  return m ? decodeEntities(m[1]).trim() : ''
}

export function xmlAttr(block, tag, attr) {
  const re = new RegExp(`<${tag}[^>]*\\s${attr}=["']([^"']+)["'][^>]*>`, 'i')
  const m = re.exec(block)
  return m ? decodeEntities(m[1]).trim() : ''
}

export function metaContent(html, prop) {
  const p = prop.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const a = new RegExp(
    `<meta[^>]+(?:property|name)=["']${p}["'][^>]+content=["']([^"']+)["']`,
    'i'
  ).exec(html)
  if (a) return decodeEntities(a[1]).trim()
  const b = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${p}["']`,
    'i'
  ).exec(html)
  return b ? decodeEntities(b[1]).trim() : ''
}

export function acquireIdFor(source, url) {
  const hash = sha256Hex(url)
  return source === 'soundcloud' ? `sc:${hash.slice(0, 12)}:s01e01` : `clip:${hash.slice(0, 16)}`
}

export function parseYoutubeFeedXml(xml, creator, registerThumb = null) {
  const text = String(xml || '')
  const feedTitle = xmlTag(text.split('<entry')[0] || '', 'title')
  const items = []
  const seen = new Set()
  for (const part of text.split(/<entry(?:\s[^>]*)?>/i).slice(1)) {
    const entry = part.split(/<\/entry>/i)[0] || ''
    const videoId = xmlTag(entry, 'yt:videoId')
    if (!YT_VIDEO_ID.test(videoId) || seen.has(videoId)) continue
    seen.add(videoId)
    const title = (xmlTag(entry, 'media:title') || xmlTag(entry, 'title') || videoId).slice(0, 300)
    const author = (xmlTag(entry, 'name') || creator?.name || feedTitle || 'YouTube creator').slice(
      0,
      120
    )
    const pubRaw = xmlTag(entry, 'published') || xmlTag(entry, 'updated')
    const pubMs = pubRaw ? Date.parse(pubRaw) : NaN
    const url = `https://www.youtube.com/watch?v=${videoId}`
    const rawThumb =
      xmlAttr(entry, 'media:thumbnail', 'url') || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    const chanId = xmlTag(entry, 'yt:channelId') || creator?.channelId || ''
    items.push({
      id: `youtube:${videoId}`,
      source: 'youtube',
      kind: 'video',
      itemId: videoId,
      title,
      creatorId: creator?.id || (chanId ? `youtube:${chanId}` : ''),
      creatorName: author,
      creatorUrl: creator?.url || (chanId ? `https://www.youtube.com/channel/${chanId}` : ''),
      url,
      thumbnail: registerThumb ? registerThumb(rawThumb) : '',
      duration: null,
      publishedAt: Number.isFinite(pubMs) ? pubMs : 0,
      acquireId: acquireIdFor('youtube', url),
      audioOnly: false,
      music: null,
      inLibrary: false
    })
  }
  return { feedTitle, items }
}

export function parseRssItems(xml, creator, registerThumb) {
  const items = []
  for (const part of String(xml || '')
    .split(/<item(?:\s[^>]*)?>/i)
    .slice(1)) {
    const chunk = part.split(/<\/item>/i)[0] || ''
    const url = xmlTag(chunk, 'link')
    if (!/^https?:\/\//i.test(url)) continue
    const title = (xmlTag(chunk, 'title') || url).slice(0, 300)
    const pubRaw = xmlTag(chunk, 'pubDate')
    const pubMs = pubRaw ? Date.parse(pubRaw) : NaN
    const thumbRaw = xmlAttr(chunk, 'media:thumbnail', 'url') || xmlAttr(chunk, 'enclosure', 'url')
    const itemId = sha256Hex(url).slice(0, 12)
    items.push({
      id: `${creator.source}:${itemId}`,
      source: creator.source,
      kind: 'video',
      itemId,
      title,
      creatorId: creator.id,
      creatorName: creator.name,
      creatorUrl: creator.url,
      url,
      thumbnail: thumbRaw && /^https?:\/\//i.test(thumbRaw) ? registerThumb(thumbRaw) : '',
      duration: null,
      publishedAt: Number.isFinite(pubMs) ? pubMs : 0,
      acquireId: acquireIdFor(creator.source, url),
      audioOnly: false,
      music: null,
      inLibrary: false
    })
  }
  return items
}

export function detectSourceFromInput(rawInput) {
  const trimmed = String(rawInput || '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('@') && !/\s/.test(trimmed))
    return { source: 'youtube', url: `https://www.youtube.com/${trimmed}`, handle: trimmed }
  if (YT_CHANNEL_ID.test(trimmed)) {
    return {
      source: 'youtube',
      url: `https://www.youtube.com/channel/${trimmed}`,
      channelId: trimmed
    }
  }
  let u
  try {
    u = new URL(trimmed)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const host = u.hostname
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/^m\./, '')
  if (host === 'youtube.com' || host === 'youtu.be' || host === 'music.youtube.com')
    return { source: 'youtube', url: u.href, parsed: u }
  if (host === 'soundcloud.com' || host === 'on.soundcloud.com')
    return { source: 'soundcloud', url: u.href, parsed: u }
  if (host === 'rumble.com') return { source: 'rumble', url: u.href, parsed: u }
  if (host === 'odysee.com' || host === 'lbry.tv')
    return { source: 'odysee', url: u.href, parsed: u }
  if (/^\/(?:c|video-channels|a|accounts|w|videos\/watch|videos\/embed)\/[^/?#]+/i.test(u.pathname))
    return { source: 'peertube', url: u.href, parsed: u }
  return null
}

export function extractYoutubeChannelId(html, isWatchPage) {
  if (!isWatchPage) {
    const canonical =
      /<link[^>]+rel=["']canonical["'][^>]+href=["']https?:\/\/(?:www\.)?youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})["']/i.exec(
        html
      )
    if (canonical) return canonical[1]
    const linkChan = /youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})/i.exec(html)
    if (linkChan) return linkChan[1]
    const ext = /"externalId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/.exec(html)
    if (ext) return ext[1]
  }
  const vidChan =
    /"videoDetails"\s*:\s*\{[^}]{0,1200}?"channelId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/.exec(html)
  if (vidChan) return vidChan[1]
  const chan = /"channelId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/.exec(html)
  if (chan) return chan[1]
  const browse = /"browseId"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/.exec(html)
  return browse ? browse[1] : ''
}

export function buildLibraryMatcher(entries) {
  const ids = new Set()
  const titles = new Set()
  for (const e of Array.isArray(entries) ? entries : []) {
    if (typeof e?.id === 'string' && e.id) ids.add(e.id.toLowerCase())
    const title = normText(e?.music?.title || e?.title)
    if (title) titles.add(title)
  }
  return (item) => {
    if (item.acquireId && ids.has(item.acquireId.toLowerCase())) return true
    const t = normText(item.title)
    return Boolean(t && titles.has(t))
  }
}

const SOURCE_FALLBACK_NAMES = {
  youtube: 'YouTube',
  soundcloud: 'SoundCloud',
  odysee: 'Odysee',
  peertube: 'PeerTube'
}

export function browseRowToItem(row, inLib, soundcloudSiteBase) {
  const source = row.source
  const url = String(row.url || '')
  const itemId = String(row.videoId || row.trackId || row.rumbleId || sha256Hex(url).slice(0, 12))
  const title = String(row.title || itemId)
    .trim()
    .slice(0, 300)
  const isAudio = source === 'soundcloud'
  let creatorName = String(row.artist || row.channel || '')
    .trim()
    .slice(0, 120)
  let creatorUrl = ''
  if (source === 'soundcloud') {
    try {
      const seg = new URL(url).pathname.split('/').filter(Boolean)[0]
      if (seg) {
        creatorUrl = `${soundcloudSiteBase.replace(/\/+$/, '')}/${seg}`
        if (!creatorName) creatorName = seg
      }
    } catch {
      creatorUrl = ''
    }
  } else if (source === 'youtube' && url) {
    creatorUrl = url
  }
  const item = {
    id: `${source}:${itemId}`,
    source,
    kind: isAudio ? 'audio' : 'video',
    itemId,
    title,
    creatorId: creatorUrl ? `${source}:${sha256Hex(creatorUrl).slice(0, 12)}` : '',
    creatorName: creatorName || SOURCE_FALLBACK_NAMES[source] || 'Rumble',
    creatorUrl,
    url,
    thumbnail: String(row.thumbnail || ''),
    duration: Number.isFinite(Number(row.length)) ? Number(row.length) : null,
    publishedAt: 0,
    acquireId: acquireIdFor(source, url),
    audioOnly: isAudio,
    music: isAudio ? { title, artist: creatorName || 'SoundCloud' } : null,
    inLibrary: false
  }
  item.inLibrary = inLib(item)
  return item
}

export const THUMB_HEADERS = {
  ...BROWSER_HEADERS,
  accept: 'image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8'
}

export function sniffImageMime(bytes) {
  if (!bytes || bytes.byteLength < 6) return ''
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  )
    return 'image/webp'
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'
  return ''
}
