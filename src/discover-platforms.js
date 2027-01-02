import {
  YT_VIDEO_ID,
  acquireIdFor,
  fixUrl,
  httpError,
  parseClockToSec,
  parseYoutubeLockup,
  safeJson,
  sha256Hex,
  textRuns
} from './discover-feeds.js'
import { buildRangeRequestTarget } from './discover-formats.js'
import { BROWSER_UA } from './external/http-client.js'
import { logger } from '#logger'

export const YT_VISIONOS_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
export const YT_ANDROID_UA = 'com.google.android.youtube/20.10.38 (Linux; U; Android 15) gzip'
export const YT_IOS_UA =
  'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)'
const YT_WEB_UA = BROWSER_UA
const TIMEOUT_MS = 20_000
const YT_VISIONOS_CLIENT = {
  nameId: '101',
  ua: YT_VISIONOS_UA,
  client: {
    clientName: 'VISIONOS',
    clientVersion: '1.02',
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
    osName: 'visionOS',
    osVersion: '26.5.23O471',
    hl: 'en',
    gl: 'US'
  }
}
const YT_INNERTUBE_CLIENTS = [
  {
    nameId: '3',
    ua: YT_ANDROID_UA,
    client: {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      androidSdkVersion: 35,
      hl: 'en',
      gl: 'US'
    }
  },
  {
    nameId: '5',
    ua: YT_IOS_UA,
    client: {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US'
    }
  }
]
const YT_SEEKABLE_CLIENTS = [YT_VISIONOS_CLIENT, ...YT_INNERTUBE_CLIENTS]
const YT_VISITOR_TTL_MS = 6 * 60 * 60 * 1000
const YT_PLAYER_CACHE_TTL_MS = 60_000
const YT_PLAYER_CACHE_MAX = 16
// googlevideo refuses (403) ranges past ~1 min for flagged visitors; playback mints probe 1 KiB at 90 s.
const YT_LATE_PROBE_MS = 90_000
const YT_LATE_PROBE_BYTES = 1024
const YT_LATE_PROBE_TIMEOUT_MS = 5_000
const YT_FRESH_VISITOR_TRIES = 3
let cachedYtVisitorData = ''
let cachedYtVisitorAt = 0
const ytPlayerCache = new Map()

export function resetYoutubeInnerTubeStateForTest() {
  cachedYtVisitorData = ''
  cachedYtVisitorAt = 0
  ytPlayerCache.clear()
}

const YT_ID_RE = /(?:[?&]v=|youtu\.be\/|youtube\.com\/(?:shorts|embed|live)\/)([A-Za-z0-9_-]{11})/i

export function extractYoutubeVideoId(rawUrl) {
  const s = String(rawUrl || '').trim()
  if (YT_VIDEO_ID.test(s)) return s
  const m = YT_ID_RE.exec(s)
  return m ? m[1] : ''
}

export async function fetchJsonOk(
  fetchBytes,
  url,
  label,
  { timeoutMs = TIMEOUT_MS, maxBytes = 2 * 1024 * 1024 } = {}
) {
  const res = await fetchBytes(url, {
    timeoutMs,
    maxBytes,
    headers: { accept: 'application/json' }
  })
  if (res.status < 200 || res.status >= 300) throw httpError(`${label} answered ${res.status}`, 502)
  return safeJson(res.body)
}

export function extractChaptersFromDescription(description, durationSec = 0) {
  const lines = String(description || '').split(/\r?\n/)
  const raw = []
  const re = /^\s*(?:\[)?(\d{1,2}:)?(\d{1,2}):(\d{2})(?:\])?\s*[-–—|:\s]+(.{1,120})$/
  for (const line of lines) {
    const m = re.exec(line)
    if (!m) continue
    const hrs = m[1] ? Number(m[1].replace(':', '')) : 0
    const mins = Number(m[2])
    const secs = Number(m[3])
    if (mins >= 60 || secs >= 60) continue
    const startSec = hrs * 3600 + mins * 60 + secs
    const title = m[4]
      .trim()
      .replace(/^[-–—|:\s]+/, '')
      .slice(0, 100)
    if (title) raw.push({ title, startSec })
  }
  if (raw.length < 2) return []
  raw.sort((a, b) => a.startSec - b.startSec)
  const dedup = []
  for (const ch of raw) {
    if (!dedup.length || ch.startSec > dedup[dedup.length - 1].startSec) dedup.push(ch)
  }
  return dedup.map((ch, idx) => {
    let endSec = null
    if (idx + 1 < dedup.length) endSec = dedup[idx + 1].startSec
    else if (durationSec > ch.startSec) endSec = durationSec
    return { title: ch.title, startSec: ch.startSec, endSec }
  })
}

function hasPlayableYoutubeUrl(data) {
  const sd = data?.streamingData
  if (!sd) return false
  const hasDirect = (list) => Array.isArray(list) && list.some((f) => Boolean(f?.url))
  return hasDirect(sd.adaptiveFormats) || hasDirect(sd.formats) || Boolean(sd.hlsManifestUrl)
}

async function fetchYoutubeVisitorId(cleanBase, fetchBytes) {
  const endpoint = `${cleanBase}/youtubei/v1/visitor_id?prettyPrint=false`
  let res
  try {
    res = await fetchBytes(endpoint, {
      method: 'POST',
      body: JSON.stringify({ context: { client: YT_VISIONOS_CLIENT.client } }),
      timeoutMs: 10_000,
      maxBytes: 256 * 1024,
      headers: {
        'content-type': 'application/json',
        'user-agent': YT_VISIONOS_CLIENT.ua,
        'x-youtube-client-name': YT_VISIONOS_CLIENT.nameId,
        'x-youtube-client-version': YT_VISIONOS_CLIENT.client.clientVersion
      }
    })
  } catch {
    return ''
  }
  if (!res || res.status < 200 || res.status >= 300) return ''
  return String(safeJson(res.body)?.responseContext?.visitorData || '').trim()
}

async function tryYoutubePlayerLadder({
  endpoint,
  videoId,
  fetchBytes,
  clients,
  initialVisitor,
  requireStreams,
  acceptStreams
}) {
  let activeVisitor = initialVisitor
  let lastErr = null
  for (const profile of clients) {
    const client = activeVisitor
      ? { ...profile.client, visitorData: activeVisitor }
      : profile.client
    let res
    try {
      res = await fetchBytes(endpoint, {
        method: 'POST',
        body: JSON.stringify({
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
          context: { client }
        }),
        timeoutMs: TIMEOUT_MS,
        maxBytes: 4 * 1024 * 1024,
        headers: {
          'content-type': 'application/json',
          'user-agent': profile.ua,
          'x-youtube-client-name': profile.nameId,
          'x-youtube-client-version': profile.client.clientVersion,
          ...(activeVisitor ? { 'x-goog-visitor-id': activeVisitor } : {})
        }
      })
    } catch (err) {
      lastErr = err
      continue
    }
    if (res.status < 200 || res.status >= 300) {
      lastErr = httpError(`YouTube player answered ${res.status}`, 502)
      continue
    }
    const data = safeJson(res.body)
    if (!data) {
      lastErr = httpError('YouTube returned invalid JSON', 502)
      continue
    }
    const nextVisitor = String(data?.responseContext?.visitorData || '').trim()
    if (nextVisitor) activeVisitor = nextVisitor
    const pStatus = data?.playabilityStatus?.status
    if (pStatus && pStatus !== 'OK') {
      const reason = String(data?.playabilityStatus?.reason || pStatus).slice(0, 180)
      lastErr = httpError(`YouTube video unavailable: ${reason}`, 403)
      continue
    }
    if (requireStreams && !acceptStreams(data)) {
      lastErr = httpError('No playable stream formats found for this YouTube video', 502)
      continue
    }
    return { ok: true, result: { ...data, _ytUserAgent: profile.ua }, visitor: activeVisitor }
  }
  return { ok: false, err: lastErr || httpError('YouTube player unavailable', 502) }
}

async function lateRangeRefused(data, fetchBytes) {
  const sd = data?.streamingData || {}
  const listedMs = Number(data?.videoDetails?.lengthSeconds) * 1000
  const sized = [sd.adaptiveFormats, sd.formats]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .filter(
      (f) =>
        f?.url &&
        Number(f.contentLength) > YT_LATE_PROBE_BYTES &&
        (Number(f.approxDurationMs) || listedMs) > 0
    )
  const f = sized.find((x) => /^audio\//i.test(x.mimeType || '')) || sized[0]
  if (!f) return false
  const size = Number(f.contentLength)
  const durMs = Number(f.approxDurationMs) || listedMs
  const start = Math.min(
    size - YT_LATE_PROBE_BYTES,
    Math.floor((size * Math.min(YT_LATE_PROBE_MS, durMs)) / durMs)
  )
  const { url, useQueryRange } = buildRangeRequestTarget(
    f.url,
    start,
    start + YT_LATE_PROBE_BYTES - 1
  )
  if (!useQueryRange) return false
  try {
    const res = await fetchBytes(url, {
      method: 'GET',
      headers: { 'user-agent': data._ytUserAgent },
      timeoutMs: YT_LATE_PROBE_TIMEOUT_MS,
      maxBytes: 64 * 1024
    })
    return res.status === 403
  } catch {
    return false
  }
}

export async function fetchYoutubeInnerTubePlayer(
  videoId,
  fetchBytes,
  {
    apiBase = 'https://www.youtube.com',
    forceRefresh = false,
    requireStreams = true,
    acceptStreams = hasPlayableYoutubeUrl,
    preferSeekable = false
  } = {}
) {
  const cleanBase = apiBase.replace(/\/+$/, '')
  const cacheKey = `${cleanBase}|${videoId}`
  const now = Date.now()
  if (!forceRefresh) {
    const cached = ytPlayerCache.get(cacheKey)
    if (
      cached &&
      now - cached.at < YT_PLAYER_CACHE_TTL_MS &&
      (!requireStreams || acceptStreams(cached.data)) &&
      (!preferSeekable || cached.seekable)
    ) {
      return cached.data
    }
  }
  const endpoint = `${cleanBase}/youtubei/v1/player?prettyPrint=false`
  const clients = preferSeekable ? YT_SEEKABLE_CLIENTS : YT_INNERTUBE_CLIENTS
  const savedVisitor =
    cachedYtVisitorData && now - cachedYtVisitorAt < YT_VISITOR_TTL_MS ? cachedYtVisitorData : ''
  const initialVisitor =
    preferSeekable && !savedVisitor
      ? await fetchYoutubeVisitorId(cleanBase, fetchBytes)
      : savedVisitor

  const ladder = (visitor) =>
    tryYoutubePlayerLadder({
      endpoint,
      videoId,
      fetchBytes,
      clients,
      initialVisitor: visitor,
      requireStreams,
      acceptStreams
    })

  let outcome = await ladder(initialVisitor)
  if (!outcome.ok && preferSeekable && savedVisitor) {
    const freshVisitor = await fetchYoutubeVisitorId(cleanBase, fetchBytes)
    if (freshVisitor) {
      const retry = await ladder(freshVisitor)
      if (retry.ok) outcome = retry
    }
  }
  if (!outcome.ok) throw outcome.err

  let refused = preferSeekable && (await lateRangeRefused(outcome.result, fetchBytes))
  if (refused) {
    cachedYtVisitorData = ''
    cachedYtVisitorAt = 0
  }
  for (let tries = 0; refused && tries < YT_FRESH_VISITOR_TRIES; tries++) {
    const freshVisitor = await fetchYoutubeVisitorId(cleanBase, fetchBytes)
    if (!freshVisitor) break
    const retry = await ladder(freshVisitor)
    if (!retry.ok) break
    outcome = retry
    refused = await lateRangeRefused(outcome.result, fetchBytes)
  }

  if (outcome.visitor && !refused) {
    cachedYtVisitorData = outcome.visitor
    cachedYtVisitorAt = Date.now()
  }
  if (hasPlayableYoutubeUrl(outcome.result) && !refused) {
    ytPlayerCache.set(cacheKey, { at: Date.now(), data: outcome.result, seekable: preferSeekable })
    while (ytPlayerCache.size > YT_PLAYER_CACHE_MAX) {
      ytPlayerCache.delete(ytPlayerCache.keys().next().value)
    }
  }
  return outcome.result
}

function parseCompactVideoRenderer(v, registerThumb) {
  const videoId = String(v?.videoId || '').trim()
  if (!YT_VIDEO_ID.test(videoId)) return null
  const title = textRuns(v.title).trim().slice(0, 300) || videoId
  const author = (textRuns(v.longBylineText) || textRuns(v.shortBylineText) || 'YouTube')
    .trim()
    .slice(0, 120)
  const browseId =
    v?.longBylineText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId ||
    v?.shortBylineText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId ||
    ''
  const thumbList = v?.thumbnail?.thumbnails || []
  const rawThumb = fixUrl(
    thumbList[thumbList.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
  )
  const url = `https://www.youtube.com/watch?v=${videoId}`
  return {
    id: `youtube:${videoId}`,
    source: 'youtube',
    kind: 'video',
    itemId: videoId,
    title,
    creatorId: browseId ? `youtube:${browseId}` : '',
    creatorName: author,
    creatorUrl: browseId ? `https://www.youtube.com/channel/${browseId}` : url,
    url,
    thumbnail: registerThumb ? registerThumb(rawThumb) : '',
    duration: parseClockToSec(textRuns(v.lengthText)),
    publishedAt: 0,
    acquireId: acquireIdFor('youtube', url),
    audioOnly: false,
    music: null,
    inLibrary: false
  }
}

export async function fetchYoutubeNextMeta(
  videoId,
  fetchBytes,
  registerThumb,
  { apiBase = 'https://www.youtube.com' } = {}
) {
  const out = { avatarUrl: '', subscriberText: '', related: [] }
  try {
    const res = await fetchBytes(
      `${apiBase.replace(/\/+$/, '')}/youtubei/v1/next?prettyPrint=false`,
      {
        method: 'POST',
        body: JSON.stringify({
          videoId,
          context: {
            client: { clientName: 'WEB', clientVersion: '2.20250101.00.00', hl: 'en', gl: 'US' }
          }
        }),
        timeoutMs: 8000,
        maxBytes: 4 * 1024 * 1024,
        headers: {
          'content-type': 'application/json',
          'user-agent': YT_WEB_UA,
          origin: 'https://www.youtube.com'
        }
      }
    )
    if (res.status < 200 || res.status >= 300) return out
    const data = safeJson(res.body)
    const twoCol = data?.contents?.twoColumnWatchNextResults
    for (const block of twoCol?.results?.results?.contents || []) {
      const owner = block?.videoSecondaryInfoRenderer?.owner?.videoOwnerRenderer
      if (!owner) continue
      const thumbs = owner?.thumbnail?.thumbnails || []
      out.avatarUrl = thumbs[thumbs.length - 1]?.url || ''
      out.subscriberText = textRuns(owner?.subscriberCountText).trim()
      break
    }
    const seen = new Set([videoId])
    for (const entry of twoCol?.secondaryResults?.secondaryResults?.results || []) {
      const item =
        parseCompactVideoRenderer(entry?.compactVideoRenderer, registerThumb) ||
        parseYoutubeLockup(entry?.lockupViewModel, registerThumb)
      if (!item || seen.has(item.itemId)) continue
      seen.add(item.itemId)
      out.related.push(item)
      if (out.related.length >= 16) break
    }
  } catch (err) {
    logger.debug('youtube next metadata fetch failed:', err?.message || err)
  }
  return out
}

const ODYSEE_SEARCH_BASE = 'https://lighthouse.odysee.tv/search'
const ODYSEE_API_BASE = 'https://api.na-backend.odysee.com/api/v1/proxy'
const ODYSEE_SITE = 'https://odysee.com'

export async function odyseeRpc(method, params, fetchBytes, apiBase = ODYSEE_API_BASE) {
  const res = await fetchBytes(`${apiBase}?m=${encodeURIComponent(method)}`, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    timeoutMs: TIMEOUT_MS,
    maxBytes: 3 * 1024 * 1024,
    headers: { 'content-type': 'application/json', accept: 'application/json' }
  })
  if (res.status < 200 || res.status >= 300)
    throw httpError(`Odysee API answered ${res.status}`, 502)
  const data = safeJson(res.body)
  if (!data || data.error) throw httpError(data?.error?.message || 'Odysee API error', 502)
  return data.result
}

function odyseeClaimToItem(claim, registerThumb, siteOrigin = ODYSEE_SITE) {
  const claimId = String(claim?.claim_id || '').trim()
  const name = String(claim?.name || '').trim()
  if (!claimId || !name) return null
  const val = claim.value || {}
  const ch = claim.signing_channel || null
  const chName = String(ch?.value?.title || ch?.name || 'Odysee')
    .trim()
    .slice(0, 120)
  const chHandle = String(ch?.name || '').trim()
  const chId = String(ch?.claim_id || '').trim()
  const chSlug = chHandle && chId ? `${chHandle}:${chId.slice(0, 1)}` : ''
  const url = chSlug
    ? `${siteOrigin}/${encodeURIComponent(chSlug)}/${encodeURIComponent(name)}:${claimId.slice(0, 1)}`
    : `${siteOrigin}/${encodeURIComponent(name)}:${claimId}`
  const creatorUrl = chHandle && chId ? `${siteOrigin}/${encodeURIComponent(chHandle)}:${chId}` : ''
  const rawThumb = String(val?.thumbnail?.url || '').trim()
  const dur = Number(val?.video?.duration ?? val?.audio?.duration)
  const relSec = Number(val?.release_time || claim?.timestamp || 0)
  return {
    id: `odysee:${claimId}`,
    source: 'odysee',
    kind: 'video',
    itemId: claimId,
    title: String(val?.title || name)
      .trim()
      .slice(0, 300),
    creatorId: chId ? `odysee:${chId}` : '',
    creatorName: chName,
    creatorUrl,
    url,
    thumbnail: rawThumb && registerThumb ? registerThumb(rawThumb) : '',
    duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : null,
    publishedAt: Number.isFinite(relSec) && relSec > 0 ? relSec * 1000 : 0,
    acquireId: acquireIdFor('odysee', url),
    audioOnly: false,
    music: null,
    inLibrary: false
  }
}

export async function searchOdysee(
  query,
  fetchBytes,
  registerThumb,
  { limit = 12, searchBase = ODYSEE_SEARCH_BASE, apiBase = ODYSEE_API_BASE } = {}
) {
  const url = `${searchBase}?s=${encodeURIComponent(query)}&size=${Math.min(20, Math.max(1, limit))}&from=0&claimType=file&mediaType=video`
  const hits = await fetchJsonOk(fetchBytes, url, 'Odysee search', { maxBytes: 1024 * 1024 })
  if (!Array.isArray(hits) || !hits.length) return []
  const uris = hits.filter((h) => h?.name && h?.claimId).map((h) => `lbry://${h.name}#${h.claimId}`)
  if (!uris.length) return []
  const resolved = await odyseeRpc('resolve', { urls: uris }, fetchBytes, apiBase)
  return uris.map((uri) => odyseeClaimToItem(resolved?.[uri], registerThumb)).filter(Boolean)
}

export function odyseeUrlToLbryUri(rawUrl) {
  const u = new URL(rawUrl)
  const path = decodeURIComponent(u.pathname)
    .replace(/^\/+|\/+$/g, '')
    .replace(/:/g, '#')
  return path ? `lbry://${path}` : ''
}

export async function resolveOdyseeCreator(
  rawUrl,
  fetchBytes,
  { apiBase = ODYSEE_API_BASE, siteOrigin = ODYSEE_SITE } = {}
) {
  const lbryUri = odyseeUrlToLbryUri(rawUrl)
  if (!lbryUri) throw httpError('Invalid Odysee channel URL', 400)
  const resolved = await odyseeRpc('resolve', { urls: [lbryUri] }, fetchBytes, apiBase)
  const first = Object.values(resolved || {})[0]
  const ch = first?.value_type === 'channel' ? first : first?.signing_channel
  if (!ch?.claim_id) throw httpError('Could not resolve Odysee channel', 400)
  const handle = String(ch.name || '').trim()
  const val = ch.value || {}
  return {
    id: `odysee:${ch.claim_id}`,
    source: 'odysee',
    handle,
    name: String(val.title || handle || ch.claim_id)
      .trim()
      .slice(0, 120),
    url: `${siteOrigin}/${encodeURIComponent(handle)}:${ch.claim_id}`,
    channelId: ch.claim_id,
    avatarUrl: String(val.thumbnail?.url || '').trim(),
    bannerUrl: String(val.cover?.url || '').trim(),
    description: String(val.description || '')
      .trim()
      .slice(0, 2000)
  }
}

export async function fetchOdyseeChannelItems(
  creator,
  fetchBytes,
  registerThumb,
  { limit = 15, apiBase = ODYSEE_API_BASE } = {}
) {
  const res = await odyseeRpc(
    'claim_search',
    {
      channel_ids: [creator.channelId],
      claim_type: ['stream'],
      stream_types: ['video'],
      order_by: ['release_time'],
      page_size: Math.min(25, Math.max(1, limit)),
      page: 1
    },
    fetchBytes,
    apiBase
  )
  const list = Array.isArray(res?.items) ? res.items : []
  return list.map((c) => odyseeClaimToItem(c, registerThumb)).filter(Boolean)
}

export async function resolveOdyseeVideo(
  rawUrl,
  fetchBytes,
  registerThumb,
  { apiBase = ODYSEE_API_BASE, siteOrigin = ODYSEE_SITE } = {}
) {
  const lbryUri = odyseeUrlToLbryUri(rawUrl)
  if (!lbryUri) throw httpError('Invalid Odysee video URL', 400)
  const resolved = await odyseeRpc('resolve', { urls: [lbryUri] }, fetchBytes, apiBase)
  const claim = Object.values(resolved || {})[0]
  if (!claim?.claim_id || !claim?.name) throw httpError('Odysee video not found', 404)
  const val = claim.value || {}
  const ch = claim.signing_channel || null
  const chId = String(ch?.claim_id || '').trim()
  const chHandle = String(ch?.name || '').trim()
  const chName = String(ch?.value?.title || chHandle || 'Odysee')
    .trim()
    .slice(0, 120)
  const dur = Number(val?.video?.duration ?? val?.audio?.duration)
  const relSec = Number(val?.release_time || claim?.timestamp || 0)
  const streamUrl = `https://player.odycdn.com/api/v3/streams/free/${encodeURIComponent(claim.name)}/${claim.claim_id}/stream.mp4`
  let related = []
  if (chId) {
    try {
      related = await fetchOdyseeChannelItems({ channelId: chId }, fetchBytes, registerThumb, {
        limit: 10,
        apiBase
      })
    } catch (err) {
      logger.debug('odysee related fetch failed:', err?.message || err)
    }
  }
  return {
    id: `odysee:${claim.claim_id}`,
    source: 'odysee',
    title: String(val.title || claim.name)
      .trim()
      .slice(0, 300),
    description: String(val.description || '')
      .trim()
      .slice(0, 8000),
    duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : null,
    uploadDate: relSec > 0 ? new Date(relSec * 1000).toISOString().slice(0, 10) : '',
    viewCount: null,
    isLive: false,
    thumbnailUrl: String(val.thumbnail?.url || '').trim(),
    webpageUrl: rawUrl,
    creator: {
      id: chId ? `odysee:${chId}` : '',
      source: 'odysee',
      name: chName,
      handle: chHandle,
      url: chId && chHandle ? `${siteOrigin}/${encodeURIComponent(chHandle)}:${chId}` : '',
      channelId: chId,
      avatarUrl: String(ch?.value?.thumbnail?.url || '').trim()
    },
    streams: [
      {
        id: 'direct',
        label: Number(val?.video?.height) > 0 ? `${val.video.height}p` : 'Original MP4',
        height: Number(val?.video?.height) || 720,
        codec: 'mp4',
        url: streamUrl,
        filename: `${claim.claim_id}.mp4`,
        sizeBytes: Number(val?.source?.size) || 0
      }
    ],
    chapters: extractChaptersFromDescription(val.description, Number.isFinite(dur) ? dur : 0),
    subtitles: [],
    related
  }
}

const SEPIA_SEARCH_BASE = 'https://sepiasearch.org/api/v1/search/videos'

function peertubeVideoToItem(v, registerThumb, fallbackOrigin = '') {
  const uuid = String(v?.uuid || v?.shortUUID || '').trim()
  const rawUrl = String(v?.url || '').trim()
  if (!uuid || !/^https?:\/\//i.test(rawUrl)) return null
  let origin = fallbackOrigin
  try {
    origin = new URL(rawUrl).origin
  } catch {
    origin = fallbackOrigin
  }
  const ch = v.channel || v.account || {}
  const chName = String(ch.displayName || ch.name || 'PeerTube')
    .trim()
    .slice(0, 120)
  const chUrl = String(ch.url || (origin && ch.name ? `${origin}/c/${ch.name}` : '')).trim()
  const chHost = String(ch.host || (origin ? new URL(origin).host : '')).trim()
  const thumbRaw = String(
    v.thumbnailUrl || (origin && v.thumbnailPath ? `${origin}${v.thumbnailPath}` : '')
  ).trim()
  const pubMs = v.publishedAt ? Date.parse(v.publishedAt) : NaN
  const dur = Number(v.duration)
  return {
    id: `peertube:${chHost || sha256Hex(origin).slice(0, 8)}:${uuid}`,
    source: 'peertube',
    kind: 'video',
    itemId: uuid,
    title: String(v.name || uuid)
      .trim()
      .slice(0, 300),
    creatorId: chHost && ch.name ? `peertube:${chHost}/${ch.name}` : '',
    creatorName: chName,
    creatorUrl: chUrl,
    url: rawUrl,
    thumbnail: thumbRaw && registerThumb ? registerThumb(thumbRaw) : '',
    duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : null,
    publishedAt: Number.isFinite(pubMs) ? pubMs : 0,
    acquireId: acquireIdFor('peertube', rawUrl),
    audioOnly: false,
    music: null,
    inLibrary: false
  }
}

export async function searchPeertube(
  query,
  fetchBytes,
  registerThumb,
  { limit = 12, searchBase = SEPIA_SEARCH_BASE } = {}
) {
  const url = `${searchBase}?search=${encodeURIComponent(query)}&count=${Math.min(20, Math.max(1, limit))}&sort=-match`
  const data = await fetchJsonOk(fetchBytes, url, 'PeerTube search')
  const rows = Array.isArray(data?.data) ? data.data : []
  return rows.map((v) => peertubeVideoToItem(v, registerThumb)).filter(Boolean)
}

export async function resolvePeertubeCreator(rawUrl, fetchBytes) {
  const u = new URL(rawUrl)
  const origin = u.origin
  const chanM = /^\/(?:c|video-channels)\/([^/?#]+)/i.exec(u.pathname)
  const acctM = /^\/(?:a|accounts)\/([^/?#]+)/i.exec(u.pathname)
  let kind = ''
  if (chanM) kind = 'video-channels'
  else if (acctM) kind = 'accounts'
  const slug = chanM?.[1] || acctM?.[1] || ''
  if (!kind || !slug)
    throw httpError('Use a PeerTube channel link like https://instance.example/c/<channel>', 400)
  const data = await fetchJsonOk(
    fetchBytes,
    `${origin}/api/v1/${kind}/${encodeURIComponent(slug)}`,
    'PeerTube instance',
    { maxBytes: 1024 * 1024 }
  )
  if (!data?.name) throw httpError('PeerTube channel not found', 404)
  const avatarPath = data?.avatars?.[0]?.path || data?.avatar?.path || ''
  const bannerPath = data?.banners?.[0]?.path || ''
  return {
    id: `peertube:${u.host}/${data.name}`,
    source: 'peertube',
    handle: data.name,
    name: String(data.displayName || data.name)
      .trim()
      .slice(0, 120),
    url: data.url || `${origin}/${kind === 'accounts' ? 'a' : 'c'}/${data.name}`,
    channelId: `${u.host}/${kind}/${data.name}`,
    avatarUrl: avatarPath ? `${origin}${avatarPath}` : '',
    bannerUrl: bannerPath ? `${origin}${bannerPath}` : '',
    description: String(data.description || '')
      .trim()
      .slice(0, 2000),
    subscriberText: Number(data.followersCount) > 0 ? `${data.followersCount} followers` : ''
  }
}

export async function fetchPeertubeChannelItems(
  creator,
  fetchBytes,
  registerThumb,
  { limit = 15 } = {}
) {
  const u = new URL(creator.url)
  const origin = u.origin
  const parts = String(creator.channelId || '').split('/')
  const kind = parts.length >= 3 ? parts[1] : 'video-channels'
  const slug =
    parts.length >= 3
      ? parts.slice(2).join('/')
      : creator.handle || u.pathname.split('/').filter(Boolean).pop() || ''
  const data = await fetchJsonOk(
    fetchBytes,
    `${origin}/api/v1/${kind}/${encodeURIComponent(slug)}/videos?count=${Math.min(25, Math.max(1, limit))}&sort=-publishedAt`,
    'PeerTube channel feed'
  )
  const rows = Array.isArray(data?.data) ? data.data : []
  return rows.map((v) => peertubeVideoToItem(v, registerThumb, origin)).filter(Boolean)
}

export async function resolvePeertubeVideo(rawUrl, fetchBytes, registerThumb) {
  const u = new URL(rawUrl)
  const origin = u.origin
  const m = /^\/(?:w|videos\/watch|videos\/embed)\/([^/?#]+)/i.exec(u.pathname)
  if (!m) throw httpError('Invalid PeerTube video URL', 400)
  const v = await fetchJsonOk(
    fetchBytes,
    `${origin}/api/v1/videos/${encodeURIComponent(m[1])}`,
    'PeerTube video'
  )
  if (!v?.uuid) throw httpError('PeerTube video not found', 404)
  const allFiles = [
    ...(Array.isArray(v.files) ? v.files : []),
    ...(Array.isArray(v.streamingPlaylists)
      ? v.streamingPlaylists.flatMap((p) => (Array.isArray(p?.files) ? p.files : []))
      : [])
  ]
  const seenRes = new Set()
  const streams = []
  for (const f of allFiles) {
    const fileUrl = String(f?.fileDownloadUrl || f?.fileUrl || '').trim()
    if (!/^https?:\/\//i.test(fileUrl)) continue
    const height = Number(f?.resolution?.id) || 0
    const key = height || fileUrl
    if (seenRes.has(key)) continue
    seenRes.add(key)
    streams.push({
      id: height ? `${height}p` : `f${streams.length}`,
      label: String(f?.resolution?.label || (height ? `${height}p` : 'Video')),
      height,
      codec: 'mp4',
      url: fileUrl,
      filename: `${v.uuid}.mp4`,
      sizeBytes: Number(f?.size) || 0
    })
  }
  streams.sort((a, b) => b.height - a.height)
  const ch = v.channel || v.account || {}
  const avPath = ch?.avatars?.[0]?.path || ch?.avatar?.path || ''
  const chUrl = ch.url || (ch.name ? `${origin}/c/${ch.name}` : '')
  let related = []
  if (chUrl) {
    try {
      related = await fetchPeertubeChannelItems(
        { url: chUrl, channelId: `${u.host}/video-channels/${ch.name}`, handle: ch.name },
        fetchBytes,
        registerThumb,
        { limit: 10 }
      )
    } catch (err) {
      logger.debug('peertube related fetch failed:', err?.message || err)
    }
  }
  return {
    id: `peertube:${u.host}:${v.uuid}`,
    source: 'peertube',
    title: String(v.name || v.uuid)
      .trim()
      .slice(0, 300),
    description: String(v.description || '')
      .trim()
      .slice(0, 8000),
    duration: Number(v.duration) > 0 ? Math.round(Number(v.duration)) : null,
    uploadDate: typeof v.publishedAt === 'string' ? v.publishedAt.slice(0, 10) : '',
    viewCount: Number(v.views) >= 0 ? Number(v.views) : null,
    isLive: Boolean(v.isLive),
    thumbnailUrl: v.thumbnailPath ? `${origin}${v.thumbnailPath}` : '',
    webpageUrl: v.url || rawUrl,
    creator: {
      id: ch.name ? `peertube:${u.host}/${ch.name}` : '',
      source: 'peertube',
      name: String(ch.displayName || ch.name || 'PeerTube')
        .trim()
        .slice(0, 120),
      handle: String(ch.name || ''),
      url: chUrl,
      channelId: ch.name ? `${u.host}/video-channels/${ch.name}` : '',
      avatarUrl: avPath ? `${origin}${avPath}` : ''
    },
    streams,
    chapters: extractChaptersFromDescription(v.description, Number(v.duration) || 0),
    subtitles: [],
    related
  }
}
