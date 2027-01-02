import {
  YT_VIDEO_ID,
  acquireIdFor,
  asText,
  fixUrl,
  httpError,
  parseClockToSec,
  parseCompactCount,
  parseYoutubeFeedXml,
  parseYoutubeLockup,
  safeJson,
  textRuns
} from './discover-feeds.js'
import { BROWSER_UA } from './external/http-client.js'
import { extractYoutubeVideoId, fetchYoutubeInnerTubePlayer } from './discover-platforms.js'
import { logger } from '#logger'

const YT_WEB_UA = BROWSER_UA
const YT_WEB_CLIENT = { clientName: 'WEB', clientVersion: '2.20260101.00.00', hl: 'en', gl: 'US' }
const YT_TAB_PARAMS = {
  videos: 'EgZ2aWRlb3PyBgQKAjoA',
  streams: 'EgdzdHJlYW1z8gYECgJ6AA==',
  live: 'EgdzdHJlYW1z8gYECgJ6AA==',
  livestreams: 'EgdzdHJlYW1z8gYECgJ6AA==',
  shorts: 'EgZzaG9ydHPyBgUKA5oBAA=='
}
const TIMEOUT_MS = 12_000
const RUMBLE_CF_MSG =
  'Rumble search and channel pages are gated by a Cloudflare challenge. Paste or share any Rumble video link to play it directly.'
const YT_CHAN_RE = /^UC[A-Za-z0-9_-]{20,30}$/

export function isCloudflareChallenge(res) {
  if (!res || Number(res.status) !== 403) return false
  const hdr = String(res.headers?.['cf-mitigated'] || '').toLowerCase()
  if (hdr.includes('challenge')) return true
  return /Just a moment|challenges\.cloudflare\.com|_cf_chl_opt/i.test(
    asText(res.body).slice(0, 2048)
  )
}

export const RUMBLE_CHALLENGE_ERROR = RUMBLE_CF_MSG

async function ytPost(endpoint, payload, fetchBytes, apiBase = 'https://www.youtube.com') {
  const url = `${apiBase.replace(/\/+$/, '')}/youtubei/v1/${endpoint}?prettyPrint=false`
  const body = JSON.stringify({ ...payload, context: { client: YT_WEB_CLIENT } })
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    let res
    try {
      res = await fetchBytes(url, {
        method: 'POST',
        body,
        timeoutMs: TIMEOUT_MS,
        maxBytes: 4 * 1024 * 1024,
        headers: {
          'content-type': 'application/json',
          'user-agent': YT_WEB_UA,
          origin: 'https://www.youtube.com'
        }
      })
    } catch (err) {
      lastErr = err
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        continue
      }
      throw err
    }
    if (res.status >= 200 && res.status < 300) {
      const data = safeJson(res.body)
      if (!data) throw httpError(`YouTube ${endpoint} returned invalid JSON`, 502)
      return data
    }
    lastErr = httpError(`YouTube ${endpoint} answered ${res.status}`, 502)
    if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      continue
    }
    throw lastErr
  }
  throw lastErr || httpError(`YouTube ${endpoint} failed`, 502)
}

function parseYtChannelRenderer(c, registerThumb) {
  const cid = String(c?.channelId || '').trim()
  if (!YT_CHAN_RE.test(cid)) return null
  const name = textRuns(c.title).trim().slice(0, 120) || cid
  const base = String(c?.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl || '').trim()
  const subCountText = textRuns(c.subscriberCountText).trim()
  let handle = ''
  if (base.startsWith('/@')) handle = base.slice(1)
  else if (subCountText.startsWith('@')) handle = subCountText
  const subRaw = textRuns(c.videoCountText).trim() || subCountText
  let subscriberText = ''
  if (/subscriber/i.test(subRaw)) subscriberText = subRaw
  else if (/subscriber/i.test(subCountText)) subscriberText = subCountText
  const thumbs = c?.thumbnail?.thumbnails || []
  const rawAvatar = fixUrl(thumbs[thumbs.length - 1]?.url || '')
  const verified =
    Array.isArray(c?.ownerBadges) &&
    c.ownerBadges.some((b) => /VERIFIED/i.test(String(b?.metadataBadgeRenderer?.style || '')))
  return {
    id: `youtube:${cid}`,
    source: 'youtube',
    handle,
    name,
    url: `https://www.youtube.com/channel/${cid}`,
    channelId: cid,
    avatar: rawAvatar && registerThumb ? registerThumb(rawAvatar) : '',
    subscriberText,
    verified,
    followedAt: 0,
    followed: false
  }
}

function parseYtVideoRenderer(v, registerThumb, fallbackCreator = null) {
  const vid = String(v?.videoId || '').trim()
  if (!YT_VIDEO_ID.test(vid)) return null
  const title = textRuns(v.title).trim().slice(0, 300) || vid
  const ownerRun =
    v?.ownerText?.runs?.[0] || v?.longBylineText?.runs?.[0] || v?.shortBylineText?.runs?.[0] || null
  const cid = String(
    ownerRun?.navigationEndpoint?.browseEndpoint?.browseId || fallbackCreator?.channelId || ''
  ).trim()
  const author = String(ownerRun?.text || fallbackCreator?.name || 'YouTube')
    .trim()
    .slice(0, 120)
  const thumbs = v?.thumbnail?.thumbnails || []
  const rawThumb = fixUrl(
    thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`
  )
  const url = `https://www.youtube.com/watch?v=${vid}`
  const creatorUrl = YT_CHAN_RE.test(cid)
    ? `https://www.youtube.com/channel/${cid}`
    : fallbackCreator?.url || url
  const viewsText = textRuns(v.shortViewCountText || v.viewCountText).trim()
  const publishedText = textRuns(v.publishedTimeText).trim()
  const isLive =
    /watching/i.test(viewsText) ||
    (Array.isArray(v.badges) &&
      v.badges.some((b) => /LIVE/i.test(String(b?.metadataBadgeRenderer?.style || ''))))
  return {
    id: `youtube:${vid}`,
    source: 'youtube',
    kind: 'video',
    itemId: vid,
    title,
    creatorId: cid ? `youtube:${cid}` : fallbackCreator?.id || '',
    creatorName: author,
    creatorUrl,
    url,
    thumbnail: registerThumb ? registerThumb(rawThumb) : '',
    duration: parseClockToSec(textRuns(v.lengthText)),
    publishedAt: 0,
    publishedText,
    viewCount: parseCompactCount(viewsText),
    viewsText,
    isLive,
    acquireId: acquireIdFor('youtube', url),
    audioOnly: false,
    music: null,
    inLibrary: false
  }
}

export async function searchYoutubeInnerTube(
  query,
  fetchBytes,
  registerThumb,
  { limit = 12, apiBase = 'https://www.youtube.com' } = {}
) {
  const data = await ytPost('search', { query }, fetchBytes, apiBase)
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer
      ?.contents || []
  const creators = []
  const items = []
  const seenCh = new Set()
  const seenVid = new Set()
  for (const sec of sections) {
    for (const entry of sec?.itemSectionRenderer?.contents || []) {
      if (entry?.channelRenderer) {
        const ch = parseYtChannelRenderer(entry.channelRenderer, registerThumb)
        if (ch && !seenCh.has(ch.channelId)) {
          seenCh.add(ch.channelId)
          creators.push(ch)
        }
      } else if (entry?.videoRenderer && items.length < limit) {
        const it = parseYtVideoRenderer(entry.videoRenderer, registerThumb)
        if (it && !seenVid.has(it.itemId)) {
          seenVid.add(it.itemId)
          items.push(it)
        }
      }
    }
  }
  return { creators: creators.slice(0, 8), items }
}

export async function resolveYoutubeChannelIdInnerTube(
  rawInput,
  fetchBytes,
  { apiBase = 'https://www.youtube.com' } = {}
) {
  const s = String(rawInput || '').trim()
  if (YT_CHAN_RE.test(s)) return s
  const direct = /\/channel\/(UC[A-Za-z0-9_-]{20,30})/i.exec(s)
  if (direct) return direct[1]
  const vid = extractYoutubeVideoId(s)
  if (vid) {
    const player = await fetchYoutubeInnerTubePlayer(vid, fetchBytes, { apiBase })
    const cid = String(player?.videoDetails?.channelId || '').trim()
    if (YT_CHAN_RE.test(cid)) return cid
  }
  const base = apiBase.replace(/\/+$/, '')
  let targetUrl = s
  if (s.startsWith('@')) targetUrl = `${base}/${s}`
  else if (!s.includes('://') && !s.includes('/')) targetUrl = `${base}/@${s}`
  try {
    const resolved = await ytPost('navigation/resolve_url', { url: targetUrl }, fetchBytes, apiBase)
    const cid = String(resolved?.endpoint?.browseEndpoint?.browseId || '').trim()
    if (YT_CHAN_RE.test(cid)) return cid
  } catch (err) {
    logger.debug('youtube resolve_url fallback:', err?.message || err)
  }
  if (/^https?:\/\//i.test(targetUrl)) {
    try {
      const res = await fetchBytes(targetUrl, {
        timeoutMs: TIMEOUT_MS,
        maxBytes: 2 * 1024 * 1024,
        headers: { 'user-agent': YT_WEB_UA, 'accept-language': 'en-US,en;q=0.9' }
      })
      if (res && res.status >= 200 && res.status < 300) {
        const m =
          /"(?:channelId|browseId)"\s*:\s*"(UC[A-Za-z0-9_-]{20,30})"|\/channel\/(UC[A-Za-z0-9_-]{20,30})/i.exec(
            asText(res.body)
          )
        const cid = m && (m[1] || m[2])
        if (cid) return cid
      }
    } catch (err) {
      logger.debug('youtube channel html fallback failed:', err?.message || err)
    }
  }
  throw httpError('Could not resolve YouTube channel ID', 400)
}

function extractPageHeaderMeta(data) {
  const ph = data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel || {}
  const bannerSources = ph?.banner?.imageBannerViewModel?.image?.sources || []
  const bannerUrl = fixUrl(bannerSources[bannerSources.length - 1]?.url || '')
  let handle = '',
    subscriberText = ''
  for (const row of ph?.metadata?.contentMetadataViewModel?.metadataRows || []) {
    for (const part of row?.metadataParts || []) {
      const txt = String(part?.text?.content || '').trim()
      if (!handle && txt.startsWith('@')) handle = txt
      if (!subscriberText && /subscriber/i.test(txt)) subscriberText = txt
    }
  }
  return { bannerUrl, handle, subscriberText }
}

export async function fetchYoutubeChannelPage(
  rawInput,
  fetchBytes,
  registerThumb,
  { limit = 30, apiBase = 'https://www.youtube.com', tab = '', cursor = '' } = {}
) {
  const channelId = await resolveYoutubeChannelIdInnerTube(rawInput, fetchBytes, { apiBase })
  const params =
    YT_TAB_PARAMS[
      String(tab || '')
        .trim()
        .toLowerCase()
    ] || YT_TAB_PARAMS.videos
  const reqBody = String(cursor || '').trim()
    ? { continuation: String(cursor).trim() }
    : { browseId: channelId, params }
  const data = await ytPost('browse', reqBody, fetchBytes, apiBase)
  const meta = data?.metadata?.channelMetadataRenderer || {}
  const hdr = extractPageHeaderMeta(data)
  const handle = hdr.handle || /@[^/?#]+/.exec(String(meta.vanityChannelUrl || ''))?.[0] || ''
  const avatarList = meta?.avatar?.thumbnails || []
  const creator = {
    id: `youtube:${channelId}`,
    source: 'youtube',
    handle,
    name: String(meta.title || handle || channelId)
      .trim()
      .slice(0, 120),
    url: `https://www.youtube.com/channel/${channelId}`,
    channelId,
    avatarUrl: fixUrl(avatarList[avatarList.length - 1]?.url || ''),
    bannerUrl: hdr.bannerUrl,
    description: String(meta.description || '')
      .trim()
      .slice(0, 2000),
    subscriberText: hdr.subscriberText
  }
  const items = []
  const seen = new Set()
  let nextCursor = null
  const collect = (grid) => {
    for (const entry of grid) {
      const tok = String(
        entry?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token || ''
      ).trim()
      if (tok) {
        nextCursor = tok
        continue
      }
      const c = entry?.richItemRenderer?.content
      const item =
        parseYoutubeLockup(c?.lockupViewModel, registerThumb, creator) ||
        parseYtVideoRenderer(c?.videoRenderer || c?.gridVideoRenderer, registerThumb, creator)
      if (!item || seen.has(item.itemId)) continue
      seen.add(item.itemId)
      if (items.length < limit) items.push(item)
    }
  }
  for (const act of data?.onResponseReceivedActions || []) {
    collect(act?.appendContinuationItemsAction?.continuationItems || [])
  }
  if (!items.length) {
    for (const t of data?.contents?.twoColumnBrowseResultsRenderer?.tabs || []) {
      collect(t?.tabRenderer?.content?.richGridRenderer?.contents || [])
      if (items.length) break
    }
  }
  return {
    creator,
    items,
    nextCursor,
    hasMore: Boolean(nextCursor),
    tabs: ['videos', 'streams', 'shorts']
  }
}

export async function resolveRumbleVideo(
  rawUrl,
  fetchBytes,
  { siteOrigin = 'https://rumble.com' } = {}
) {
  const origin = siteOrigin.replace(/\/+$/, '')
  let embedId = (/\/embed\/(v[a-z0-9]+)/i.exec(String(rawUrl || ''))?.[1] || '').trim()
  let oembed = null
  if (!embedId) {
    const oeRes = await fetchBytes(
      `${origin}/api/Media/oembed.json?url=${encodeURIComponent(rawUrl)}`,
      { timeoutMs: TIMEOUT_MS, maxBytes: 512 * 1024, headers: { accept: 'application/json' } }
    )
    if (isCloudflareChallenge(oeRes)) throw httpError(RUMBLE_CF_MSG, 403)
    if (oeRes.status < 200 || oeRes.status >= 300)
      throw httpError(`Rumble oEmbed answered ${oeRes.status}`, oeRes.status === 404 ? 404 : 502)
    oembed = safeJson(oeRes.body)
    embedId = (/\/embed\/(v[a-z0-9]+)/i.exec(String(oembed?.html || ''))?.[1] || '').trim()
  }
  if (!embedId) throw httpError('Could not find a Rumble embed ID for that link', 404)
  const res = await fetchBytes(
    `${origin}/embedJS/u3/?request=video&ver=2&v=${encodeURIComponent(embedId)}`,
    { timeoutMs: TIMEOUT_MS, maxBytes: 2 * 1024 * 1024, headers: { accept: 'application/json' } }
  )
  if (isCloudflareChallenge(res)) throw httpError(RUMBLE_CF_MSG, 403)
  if (res.status < 200 || res.status >= 300)
    throw httpError(`Rumble video API answered ${res.status}`, 502)
  const data = safeJson(res.body)
  if (!data || typeof data !== 'object') throw httpError('Rumble video not found', 404)

  const streams = []
  const seen = new Set()
  const seenHls = new Set()
  const addStream = (entry, labelHeight, isHls) => {
    const url = fixUrl(entry?.url)
    if (!/^https?:\/\//i.test(url)) return
    const h = Number(entry?.meta?.h) || Number(labelHeight) || Number(data.h) || (isHls ? 720 : 480)
    if (isHls ? seenHls.has(h) : seen.has(h)) return
    if (isHls) seenHls.add(h)
    const id = isHls && seen.has(h) ? `${h}p-hls` : `${h}p`
    seen.add(h)
    streams.push({
      id,
      label: h >= 2160 ? `${h}p (4K)` : `${h}p`,
      height: h,
      codec: isHls ? 'mpegts' : 'mp4',
      url,
      ...(isHls
        ? { hls: true }
        : { filename: `${embedId}_${h}p.mp4`, sizeBytes: Number(entry?.meta?.size) || 0 })
    })
  }
  const uaMp4 = data?.ua?.mp4
  if (uaMp4 && typeof uaMp4 === 'object') {
    for (const [k, v] of Object.entries(uaMp4)) addStream(v, Number(k) || 0, false)
  }
  if (data?.u?.mp4) addStream(data.u.mp4, Number(data.h) || 0, false)
  const uaHls = data?.ua?.hls
  if (uaHls && typeof uaHls === 'object') {
    for (const [k, v] of Object.entries(uaHls)) {
      if (k.toLowerCase() !== 'auto') addStream(v, Number(k) || 0, true)
    }
    if (!seenHls.size && uaHls.auto) addStream(uaHls.auto, Number(data.h) || 720, true)
  }
  if (!seenHls.size && data?.u?.hls) addStream(data.u.hls, Number(data.h) || 720, true)
  streams.sort((a, b) => b.height - a.height)
  if (!streams.length) throw httpError('No playable streams available for this Rumble video', 502)

  const subtitles = []
  if (data.cc && typeof data.cc === 'object') {
    for (const [lang, track] of Object.entries(data.cc)) {
      const path = String(track?.path || '').trim()
      if (/^https?:\/\//i.test(path))
        subtitles.push({ lang, name: String(track?.language || lang), auto: false, url: path })
    }
  }
  const authorName = String(data?.author?.name || oembed?.author_name || 'Rumble')
    .trim()
    .slice(0, 120)
  const authorUrl = String(data?.author?.url || oembed?.author_url || '').trim()
  const dur = Number(data.duration)
  const liveFlag = Number(data.live) || 0
  return {
    id: `rumble:${embedId}`,
    source: 'rumble',
    title: String(data.title || oembed?.title || embedId)
      .trim()
      .slice(0, 300),
    description: '',
    duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : null,
    uploadDate: typeof data.pubDate === 'string' ? data.pubDate.slice(0, 10) : '',
    viewCount: null,
    isLive: Boolean(liveFlag === 2 || (liveFlag > 0 && !(Number.isFinite(dur) && dur > 0))),
    thumbnailUrl: String(data.i || oembed?.thumbnail_url || '').trim(),
    webpageUrl: String(data.share_url || rawUrl),
    creator: {
      id: authorUrl ? `rumble:${authorName.toLowerCase()}` : '',
      source: 'rumble',
      name: authorName,
      handle: '',
      url: authorUrl,
      channelId: '',
      avatarUrl: ''
    },
    streams,
    chapters: [],
    subtitles,
    related: []
  }
}

async function fetchYoutubeRssItems(creator, fetchBytes, registerThumb, feedBase, timeoutMs) {
  const cid = String(creator?.channelId || '').trim()
  if (!YT_CHAN_RE.test(cid)) return { items: [], err: null }
  const url = `${feedBase}?channel_id=${encodeURIComponent(cid)}`
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    let res
    try {
      res = await fetchBytes(url, { timeoutMs, maxBytes: 1024 * 1024 })
    } catch (err) {
      lastErr = err
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 180))
        continue
      }
      return { items: [], err: lastErr }
    }
    if (res.status >= 200 && res.status < 300) {
      const items = parseYoutubeFeedXml(asText(res.body), creator, registerThumb).items
      return items.length
        ? { items, err: null }
        : { items: [], err: new Error('YouTube feed returned no videos') }
    }
    lastErr = new Error(`YouTube feed answered ${res.status}`)
    if (attempt === 0 && (res.status === 404 || res.status === 429 || res.status >= 500)) {
      await new Promise((resolve) => setTimeout(resolve, 180))
      continue
    }
    return { items: [], err: lastErr }
  }
  return { items: [], err: lastErr }
}

export async function fetchYoutubeCreatorItems(
  creator,
  fetchBytes,
  registerThumb,
  { feedBase, apiBase = 'https://www.youtube.com', timeoutMs = TIMEOUT_MS } = {}
) {
  const rss = await fetchYoutubeRssItems(creator, fetchBytes, registerThumb, feedBase, timeoutMs)
  if (rss.items.length) return rss.items
  const refs = [
    ...new Set(
      [creator?.channelId, creator?.url, creator?.handle]
        .map((s) => String(s || '').trim())
        .filter(Boolean)
    )
  ]
  for (const ref of refs) {
    try {
      const yt = await fetchYoutubeChannelPage(ref, fetchBytes, registerThumb, {
        limit: 30,
        apiBase
      })
      if (yt?.items?.length) return yt.items
    } catch (err) {
      logger.debug('youtube channel fallback failed:', err?.message || err)
    }
  }
  throw rss.err || new Error('Could not load YouTube channel videos')
}
