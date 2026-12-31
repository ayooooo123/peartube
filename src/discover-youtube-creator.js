// Turns a YouTube link or @handle into the record of the creator behind it.
import {
  BROWSER_HEADERS,
  asText,
  extractYoutubeChannelId,
  metaContent,
  parseYoutubeFeedXml
} from './discover-feeds.js'

export async function resolveYoutubeCreatorRecord({
  info,
  fallbackName,
  siteBase,
  feedBase,
  fetch,
  timeoutMs,
  now
}) {
  let channelId = info.channelId || ''
  let handle = info.handle || ''
  let name = fallbackName || ''
  let avatarUrl = ''
  const pathMatch = info.parsed?.pathname?.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})/)
  if (pathMatch) channelId = pathMatch[1]
  const handleMatch = info.parsed?.pathname?.match(/^\/(@[^/?#]+)/)
  if (handleMatch) handle = handleMatch[1]

  if (!channelId) {
    const target = info.url.startsWith('http')
      ? info.url
      : `${siteBase.replace(/\/+$/, '')}/${handle}`
    const isWatch = /\/watch\b|youtu\.be\//i.test(target)
    const res = await fetch(target, {
      timeoutMs,
      maxBytes: 4 * 1024 * 1024,
      headers: BROWSER_HEADERS
    })
    if (res.status < 200 || res.status >= 300)
      throw Object.assign(new Error(`YouTube answered ${res.status}`), { status: 502 })
    const html = asText(res.body)
    channelId = extractYoutubeChannelId(html, isWatch)
    if (!channelId)
      throw Object.assign(new Error('Could not find a YouTube channel ID for that link'), {
        status: 400
      })
    if (!isWatch) {
      name = metaContent(html, 'og:title') || name
      avatarUrl = metaContent(html, 'og:image') || avatarUrl
    } else {
      const authorMatch = /"videoDetails"\s*:\s*\{[^}]{0,1200}?"author"\s*:\s*"([^"]+)"/.exec(html)
      if (authorMatch) name = authorMatch[1]
    }
  }
  if (!name) {
    try {
      const res = await fetch(`${feedBase}?channel_id=${encodeURIComponent(channelId)}`, {
        timeoutMs,
        maxBytes: 1024 * 1024
      })
      if (res.status >= 200 && res.status < 300) {
        const parsed = parseYoutubeFeedXml(asText(res.body), null, null)
        if (parsed.feedTitle) name = parsed.feedTitle
      }
    } catch {
      name = handle || channelId
    }
  }
  return {
    id: `youtube:${channelId}`,
    source: 'youtube',
    handle,
    name: (name || handle || channelId).slice(0, 120),
    url: `${siteBase.replace(/\/+$/, '')}/channel/${channelId}`,
    channelId,
    avatarUrl,
    followedAt: now()
  }
}
