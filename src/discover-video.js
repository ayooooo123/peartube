// Grayjay-style External Video Watch, Channel & Stream Controller for PearTube.
// Powers instant video playback (YouTube HD/4K via Virtual Interleaved WebM Range Muxer,
// plus Odysee, PeerTube, Rumble, SoundCloud, and any ubit-supported video URL),
// quality switching, chapters, captions, creator channels, and Up Next related videos.
import { randomBytes } from 'node:crypto'
import b4a from 'b4a'
import { acquireIdFor, buildLibraryMatcher, detectSourceFromInput, sha256Hex } from './discover-feeds.js'
import { fetchYoutubeChannelPage, resolveRumbleVideo } from './discover-channels.js'
import {
  YT_ANDROID_UA,
  extractChaptersFromDescription,
  extractYoutubeVideoId,
  fetchOdyseeChannelItems,
  fetchPeertubeChannelItems,
  fetchYoutubeInnerTubePlayer,
  fetchYoutubeNextMeta,
  resolveOdyseeCreator,
  resolveOdyseeVideo,
  resolvePeertubeCreator,
  resolvePeertubeVideo
} from './discover-platforms.js'
import { createGuardedHttpsAgent } from './external/http-client.js'
import { serveHttpProxiedStream } from './external/http-proxy.js'
import { privateUrlsAllowed } from './ssrf.js'
import { createVirtualWebmSession } from './virtual-webm.js'
import { buildUbitQualities, createHlsTsSession, describeStreamEntry, pickPreferredAudio } from './hls-ts.js'
import { enrichRumbleWatch } from './discover-rumble.js'

const TOKEN_TTL_MS = 4 * 60 * 60 * 1000
const MAX_STREAM_TOKENS = 128
const MAX_SUB_TOKENS = 128
const TOKEN_RE = /^[0-9a-f]{48}$/
const WEBM_VIDEO_ITAGS = new Set([315, 313, 308, 271, 303, 248, 302, 247, 244, 243, 242, 278])
const WEBM_AUDIO_ITAGS = [251, 250, 249]

function isPeertubeVideoUrl (rawUrl) {
  try {
    const u = new URL(rawUrl)
    return /^\/(?:w|videos\/watch|videos\/embed)\/[A-Za-z0-9_-]{6,64}$/i.test(u.pathname)
  } catch { return false }
}

function isPeertubeChannelUrl (rawUrl) {
  try {
    const u = new URL(rawUrl)
    return /^\/(?:c|video-channels|a|accounts)\/[^/?#]+/i.test(u.pathname) && !/youtube\.com|rumble\.com|odysee\.com|soundcloud\.com/i.test(u.hostname)
  } catch { return false }
}

function pickPreferredQuality (qualities, requestedQuality, audioOnly) {
  if (!qualities.length) return null
  if (audioOnly || requestedQuality === 'audio') {
    return qualities.find(q => q.id === 'audio') || qualities[qualities.length - 1]
  }
  if (requestedQuality) {
    const exact = qualities.find(q => q.id.toLowerCase() === String(requestedQuality).toLowerCase())
    if (exact) return exact
  }
  // Prefer crisp 1080p default (or highest <= 1080p) so playback starts fast and smooth everywhere.
  const videoOnly = qualities.filter(q => q.height > 0)
  return videoOnly.find(q => q.height <= 1080) || videoOnly[0] || qualities[0]
}

function qualityLabelFor (height, fps, extra = '') {
  if (!height) return extra || 'Audio only'
  const fpsTag = fps && fps >= 50 ? `${fps}` : ''
  const tier = height >= 2160 ? `${height}p${fpsTag} (4K)` : `${height}p${fpsTag}`
  return extra ? `${tier} · ${extra}` : tier
}

export function createDiscoverVideo ({
  fetchBytes,
  ubitInfo = null,
  registerThumb = () => '',
  getEntries = () => [],
  getFollowedCreators = () => [],
  fetchCreatorItems = null,
  resolveYoutubeCreator = null,
  resolveRumbleCreator = null,
  resolveSoundcloudCreator = null,
  youtubeApiBase = 'https://www.youtube.com',
  odyseeApiBase = 'https://api.na-backend.odysee.com/api/v1/proxy',
  rumbleSiteOrigin = 'https://rumble.com',
  allowPrivateUrls = privateUrlsAllowed()
}) {
  const streamTokens = new Map()
  const subTokens = new Map()
  let ytDirectFailedAt = 0

  function trimMap (map, max) {
    const now = Date.now()
    for (const [k, v] of map) {
      if (now - v.at > TOKEN_TTL_MS || map.size >= max) {
        map.delete(k)
        if (map.size < max * 0.8) break
      }
    }
  }

  function registerStream (entry) {
    trimMap(streamTokens, MAX_STREAM_TOKENS)
    const token = b4a.toString(randomBytes(24), 'hex')
    streamTokens.set(token, { ...entry, at: Date.now(), sessionPromise: null })
    return `/v1/discover/stream/${token}`
  }

  function registerSub (url) {
    if (!url || !/^https?:\/\//i.test(url)) return ''
    trimMap(subTokens, MAX_SUB_TOKENS)
    const token = b4a.toString(randomBytes(24), 'hex')
    subTokens.set(token, { url, at: Date.now() })
    return `/v1/discover/sub/${token}`
  }

  function isFollowed (source, url, id) {
    const list = typeof getFollowedCreators === 'function' ? getFollowedCreators() : []
    const lowUrl = String(url || '').toLowerCase()
    return list.some(c => (id && c.id === id) || (lowUrl && String(c.url || '').toLowerCase() === lowUrl) || (c.source === source && id && c.channelId && id.endsWith(c.channelId)))
  }

  function buildYoutubeQualities (playerData, chapters, videoId) {
    const sd = playerData?.streamingData || {}
    const adaptive = Array.isArray(sd.adaptiveFormats) ? sd.adaptiveFormats : []
    const muxed = Array.isArray(sd.formats) ? sd.formats : []
    const headers = { 'user-agent': YT_ANDROID_UA }

    const bestAudioWebm = WEBM_AUDIO_ITAGS
      .map(id => pickPreferredAudio(adaptive.filter(f => Number(f?.itag) === id && f?.url && f?.indexRange?.end && Number(f?.contentLength) > 0)))
      .find(Boolean)
    const bestAudioM4a = pickPreferredAudio(adaptive.filter(f => Number(f?.itag) === 140 && f?.url)) ||
      pickPreferredAudio(adaptive.filter(f => /^audio\/mp4/i.test(f?.mimeType || '') && f?.url))

    const qualities = []
    const seenHeights = new Set()
    const seenMp4Heights = new Set()

    if (bestAudioWebm) {
      const webmVideos = adaptive
        .filter(f => WEBM_VIDEO_ITAGS.has(Number(f?.itag)) && f?.url && f?.indexRange?.end && Number(f?.contentLength) > 0)
        .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0) || (Number(b.fps) || 0) - (Number(a.fps) || 0))
      for (const vf of webmVideos) {
        const h = Number(vf.height) || 0
        if (!h || seenHeights.has(h)) continue
        seenHeights.add(h)
        qualities.push({
          id: `${h}p`, label: qualityLabelFor(h, Number(vf.fps) || 0), height: h, codec: 'vp9+opus',
          streamUrl: registerStream({
            kind: 'virtual-webm', videoId, videoItag: Number(vf.itag), audioItag: Number(bestAudioWebm.itag),
            videoUrl: vf.url, videoSize: Number(vf.contentLength), videoIndexEnd: Number(vf.indexRange.end),
            audioUrl: bestAudioWebm.url, audioSize: Number(bestAudioWebm.contentLength), audioIndexEnd: Number(bestAudioWebm.indexRange.end),
            chapters, headers, height: h
          })
        })
      }
    }

    for (const mf of muxed) {
      if (!mf?.url) continue
      const h = Number(mf.height) || 360
      if (seenMp4Heights.has(h)) continue
      seenMp4Heights.add(h)
      const id = seenHeights.has(h) ? `${h}p-mp4` : `${h}p`
      seenHeights.add(h)
      qualities.push({
        id, label: qualityLabelFor(h, Number(mf.fps) || 0, 'MP4'), height: h, codec: 'h264+aac', directUrl: mf.url,
        streamUrl: registerStream({
          kind: 'http', resolved: { url: mf.url, filename: `${videoId || 'video'}.mp4`, sizeBytes: Number(mf.contentLength) || 0 },
          contentType: 'video/mp4', headers, height: h, directUrl: mf.url
        })
      })
    }

    const audioPick = bestAudioM4a || bestAudioWebm
    if (audioPick?.url) {
      const isWebm = /webm/i.test(audioPick.mimeType || '')
      qualities.push({
        id: 'audio', label: 'Audio only', height: 0, codec: isWebm ? 'opus' : 'aac', directUrl: audioPick.url,
        streamUrl: registerStream({
          kind: 'http', resolved: { url: audioPick.url, filename: isWebm ? 'audio.webm' : 'audio.m4a', sizeBytes: Number(audioPick.contentLength) || 0 },
          contentType: isWebm ? 'audio/webm' : 'audio/mp4', headers, directUrl: audioPick.url
        })
      })
    }
    return qualities
  }

  async function refreshYoutubeVirtualUrls (entry) {
    if (!entry.videoId) return null
    const fmts = (ytDirectFailedAt && typeof ubitInfo === 'function')
      ? (await ubitInfo(`https://www.youtube.com/watch?v=${entry.videoId}`, { timeoutMs: 25_000 }))?.formats || []
      : (await fetchYoutubeInnerTubePlayer(entry.videoId, fetchBytes, { apiBase: youtubeApiBase }))?.streamingData?.adaptiveFormats || []
    const vf = fmts.find(f => Number(f?.itag ?? f?.id) === entry.videoItag && f?.url)
    const af = pickPreferredAudio(fmts.filter(f => Number(f?.itag ?? f?.id) === entry.audioItag && f?.url))
    if (vf?.url) entry.videoUrl = vf.url
    if (af?.url) entry.audioUrl = af.url
    return { videoUrl: entry.videoUrl, audioUrl: entry.audioUrl }
  }

  async function watchYoutube (rawUrl, { quality = '', audioOnly = false } = {}) {
    const videoId = extractYoutubeVideoId(rawUrl)
    if (!videoId) throw Object.assign(new Error('Could not find a YouTube video ID in that link'), { status: 400 })
    const [playerData, nextMeta] = await Promise.all([
      fetchYoutubeInnerTubePlayer(videoId, fetchBytes, { apiBase: youtubeApiBase }),
      fetchYoutubeNextMeta(videoId, fetchBytes, registerThumb, { apiBase: youtubeApiBase })
    ])
    const vd = playerData.videoDetails || {}
    const duration = Number(vd.lengthSeconds) > 0 ? Math.round(Number(vd.lengthSeconds)) : null
    const description = String(vd.shortDescription || '').slice(0, 8000)
    const chapters = extractChaptersFromDescription(description, duration || 0)
    const qualities = buildYoutubeQualities(playerData, chapters, videoId)
    const picked = pickPreferredQuality(qualities, quality, audioOnly)
    if (!picked) throw Object.assign(new Error('No playable stream formats found for this YouTube video'), { status: 502 })

    const rawCaps = playerData?.captions?.playerCaptionsTracklistRenderer?.captionTracks || []
    const subtitles = rawCaps.slice(0, 12).map(c => {
      const baseUrl = String(c?.baseUrl || '').trim()
      let vttUrl = ''
      if (baseUrl) vttUrl = baseUrl.includes('fmt=') ? baseUrl : `${baseUrl}&fmt=vtt`
      return {
        lang: String(c?.languageCode || 'und'),
        name: String(c?.name?.simpleText || c?.name?.runs?.[0]?.text || c?.languageCode || 'Captions'),
        auto: c?.kind === 'asr',
        url: registerSub(vttUrl)
      }
    }).filter(s => s.url)

    const thumbs = vd?.thumbnail?.thumbnails || []
    const rawThumb = thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    const chanId = String(vd.channelId || '')
    const chanUrl = chanId ? `https://www.youtube.com/channel/${chanId}` : ''
    const webpageUrl = `https://www.youtube.com/watch?v=${videoId}`
    const creatorId = chanId ? `youtube:${chanId}` : ''
    const entries = await Promise.resolve(getEntries()).catch(() => [])
    const inLib = buildLibraryMatcher(entries)
    const acquireId = acquireIdFor('youtube', webpageUrl)

    return {
      id: `youtube:${videoId}`, source: 'youtube', title: String(vd.title || videoId).slice(0, 300),
      description, duration, uploadDate: String(playerData?.microformat?.playerMicroformatRenderer?.publishDate || ''),
      viewCount: Number(vd.viewCount) >= 0 ? Number(vd.viewCount) : null, isLive: Boolean(vd.isLiveContent && !duration),
      thumbnail: registerThumb(rawThumb), webpageUrl,
      creator: {
        id: creatorId, source: 'youtube', name: String(vd.author || 'YouTube').slice(0, 120), handle: '',
        url: chanUrl, channelId: chanId, avatar: nextMeta.avatarUrl ? registerThumb(nextMeta.avatarUrl) : '',
        subscriberText: nextMeta.subscriberText, followed: isFollowed('youtube', chanUrl, creatorId)
      },
      selectedQuality: picked.id, streamUrl: picked.streamUrl,
      ...(picked.directUrl ? { directUrl: picked.directUrl } : {}),
      qualities, chapters, subtitles,
      related: nextMeta.related.map(r => ({ ...r, inLibrary: inLib(r) })),
      acquireId, inLibrary: inLib({ acquireId, title: vd.title || '' })
    }
  }

  async function watchViaUbit (rawUrl, sourceHint, { quality = '', audioOnly = false } = {}) {
    if (typeof ubitInfo !== 'function') {
      throw Object.assign(new Error('External video playback requires ubit on this device'), { status: 503 })
    }
    const info = await ubitInfo(rawUrl, { timeoutMs: 25_000 })
    const qualities = buildUbitQualities(info, registerStream, qualityLabelFor)
    const picked = pickPreferredQuality(qualities, quality, audioOnly)
    if (!picked) throw Object.assign(new Error(`No direct playable video streams found for ${info?.site || 'this page'}`), { status: 502 })
    const src = sourceHint || String(info.site || 'web').toLowerCase()
    const webpageUrl = String(info.webpageURL || rawUrl)
    const acquireId = acquireIdFor(src, webpageUrl)
    const entries = await Promise.resolve(getEntries()).catch(() => [])
    const inLib = buildLibraryMatcher(entries)
    const chapters = Array.isArray(info.chapters) && info.chapters.length
      ? info.chapters.map(c => ({ title: String(c.title || ''), startSec: Number(c.startTime ?? c.start_time ?? 0), endSec: Number(c.endTime ?? c.end_time) || null }))
      : extractChaptersFromDescription(info.description, Number(info.duration) || 0)
    const subtitles = (Array.isArray(info.subtitles) ? info.subtitles : []).slice(0, 12).map(s => ({
      lang: String(s.lang || 'und'), name: String(s.name || s.lang || 'Captions'), auto: Boolean(s.isAutoGenerated), url: registerSub(s.url)
    })).filter(s => s.url)
    const itemId = info.id || sha256Hex(webpageUrl).slice(0, 12)
    const baseAuthor = String(info.author || info.site || src).slice(0, 120)
    const enriched = src === 'rumble'
      ? await enrichRumbleWatch({ rawUrl, webpageUrl, itemId, baseAuthor, siteOrigin: rumbleSiteOrigin, fetchBytes, ubitInfo, registerThumb, isFollowed, inLib })
      : { creator: { id: '', source: src, name: baseAuthor, handle: '', url: '', channelId: '', avatar: '', subscriberText: '', followed: false }, related: [] }
    return {
      id: `${src}:${itemId}`, source: src, title: String(info.title || webpageUrl).slice(0, 300),
      description: String(info.description || '').slice(0, 8000),
      duration: Number(info.duration) > 0 ? Math.round(Number(info.duration)) : null,
      uploadDate: String(info.uploadDate || ''), viewCount: null, isLive: Boolean(info.isLive),
      thumbnail: info.thumbnail ? registerThumb(info.thumbnail) : '', webpageUrl, creator: enriched.creator,
      selectedQuality: picked.id, streamUrl: picked.streamUrl,
      ...(picked.directUrl ? { directUrl: picked.directUrl } : {}),
      qualities, chapters, subtitles, related: enriched.related,
      acquireId, inLibrary: inLib({ acquireId, title: info.title || '' })
    }
  }

  async function finalizeDirectWatch (raw, { quality = '', audioOnly = false } = {}) {
    const qualities = (raw.streams || []).map(s => ({
      id: s.id,
      label: s.label,
      height: s.height,
      codec: s.codec,
      directUrl: s.url,
      streamUrl: registerStream({
        kind: 'http',
        resolved: { url: s.url, filename: s.filename, sizeBytes: s.sizeBytes || 0 },
        contentType: 'video/mp4',
        headers: {},
        height: s.height,
        directUrl: s.url
      })
    }))
    const picked = pickPreferredQuality(qualities, quality, audioOnly)
    if (!picked) throw Object.assign(new Error('No playable streams available for this video'), { status: 502 })
    const entries = await Promise.resolve(getEntries()).catch(() => [])
    const inLib = buildLibraryMatcher(entries)
    const acquireId = acquireIdFor(raw.source, raw.webpageUrl)
    return {
      id: raw.id, source: raw.source, title: raw.title, description: raw.description,
      duration: raw.duration, uploadDate: raw.uploadDate, viewCount: raw.viewCount, isLive: raw.isLive,
      thumbnail: raw.thumbnailUrl ? registerThumb(raw.thumbnailUrl) : '', webpageUrl: raw.webpageUrl,
      creator: {
        ...raw.creator,
        avatar: raw.creator?.avatarUrl ? registerThumb(raw.creator.avatarUrl) : '',
        subscriberText: raw.creator?.subscriberText || '',
        followed: isFollowed(raw.source, raw.creator?.url, raw.creator?.id)
      },
      selectedQuality: picked.id, streamUrl: picked.streamUrl, qualities,
      chapters: raw.chapters || [],
      subtitles: (raw.subtitles || []).map(s => ({ ...s, url: registerSub(s.url) })).filter(s => s.url),
      related: (raw.related || []).map(r => ({ ...r, inLibrary: inLib(r) })),
      acquireId, inLibrary: inLib({ acquireId, title: raw.title })
    }
  }

  async function watch (payload = {}) {
    const rawUrl = String(payload.url || '').trim()
    if (!rawUrl) throw Object.assign(new Error('url is required'), { status: 400 })
    const opts = { quality: String(payload.quality || '').trim(), audioOnly: Boolean(payload.audioOnly) }
    const detected = detectSourceFromInput(rawUrl)
    const source = String(payload.source || detected?.source || '').toLowerCase()
    if (source === 'youtube' || extractYoutubeVideoId(rawUrl)) {
      const preferUbitYt = !allowPrivateUrls && youtubeApiBase === 'https://www.youtube.com'
      if (preferUbitYt && typeof ubitInfo === 'function') {
        // ast-grep-ignore: js-no-empty-catch -- fall back to InnerTube if ubit fails
        try { return await watchViaUbit(rawUrl, 'youtube', opts) } catch {}
      }
      if (typeof ubitInfo === 'function' && Date.now() - ytDirectFailedAt < 1_800_000) return watchViaUbit(rawUrl, 'youtube', opts)
      try { return await watchYoutube(rawUrl, opts) } catch (err) {
        if (typeof ubitInfo === 'function') { ytDirectFailedAt = Date.now(); return watchViaUbit(rawUrl, 'youtube', opts) }
        throw err
      }
    }
    if (source === 'rumble' || /rumble\.com/i.test(rawUrl)) {
      const customOrigin = rumbleSiteOrigin !== 'https://rumble.com'
      if (!customOrigin && typeof ubitInfo === 'function') {
        // ast-grep-ignore: js-no-empty-catch -- fall back to direct Rumble resolver if ubit fails
        try { return await watchViaUbit(rawUrl, 'rumble', opts) } catch {}
      }
      try {
        const raw = await resolveRumbleVideo(rawUrl, fetchBytes, { siteOrigin: rumbleSiteOrigin })
        return finalizeDirectWatch(raw, opts)
      } catch (err) {
        if (customOrigin && typeof ubitInfo === 'function') return watchViaUbit(rawUrl, 'rumble', opts)
        throw err
      }
    }
    if (source === 'odysee' || /odysee\.com|lbry\.tv/i.test(rawUrl)) {
      const raw = await resolveOdyseeVideo(rawUrl, fetchBytes, registerThumb, { apiBase: odyseeApiBase })
      return finalizeDirectWatch(raw, opts)
    }
    if (source === 'peertube' || isPeertubeVideoUrl(rawUrl)) {
      const raw = await resolvePeertubeVideo(rawUrl, fetchBytes, registerThumb)
      return finalizeDirectWatch(raw, opts)
    }
    return watchViaUbit(rawUrl, source || 'web', opts)
  }

  async function channel (payload = {}) {
    const rawUrl = String(payload.url || '').trim()
    const explicitSource = String(payload.source || '').trim().toLowerCase()
    const cid = String(payload.creatorId || '').trim()
    const followed = typeof getFollowedCreators === 'function' ? getFollowedCreators() : []
    const existing = cid ? followed.find(c => c.id === cid) : null
    let fallbackUrl = ''
    if (cid.startsWith('youtube:UC')) {
      fallbackUrl = `https://www.youtube.com/channel/${cid.slice(8)}`
    } else if (/^rumble:(c|user)\//i.test(cid)) {
      fallbackUrl = `${rumbleSiteOrigin.replace(/\/+$/, '')}/${cid.slice(7)}`
    }
    const targetUrl = rawUrl || existing?.url || fallbackUrl
    if (!targetUrl) throw Object.assign(new Error('channel url or creatorId is required'), { status: 400 })
    const detected = detectSourceFromInput(targetUrl)
    const src = explicitSource || existing?.source || detected?.source || (isPeertubeChannelUrl(targetUrl) ? 'peertube' : '')
    if (src === 'youtube' && typeof fetchBytes === 'function') {
      const refs = [...new Set([existing?.channelId, targetUrl, existing?.url, existing?.handle].map(s => String(s || '').trim()).filter(Boolean))]
      for (const ref of refs) {
        try {
          const yt = await fetchYoutubeChannelPage(ref, fetchBytes, registerThumb, { apiBase: youtubeApiBase, tab: payload.tab || '', cursor: payload.cursor || '' })
          if (yt?.creator && (yt.items.length || payload.cursor || payload.tab)) {
            const inLib = buildLibraryMatcher(await Promise.resolve(getEntries()).catch(() => []))
            return {
              creator: { ...yt.creator, avatar: yt.creator.avatarUrl ? registerThumb(yt.creator.avatarUrl) : '', banner: yt.creator.bannerUrl ? registerThumb(yt.creator.bannerUrl) : '', followed: isFollowed('youtube', yt.creator.url, yt.creator.id) },
              items: yt.items.map(it => ({ ...it, inLibrary: inLib(it) })),
              nextCursor: yt.nextCursor || null, hasMore: Boolean(yt.hasMore), totalItems: null, tabs: yt.tabs || ['videos'], errors: []
            }
          }
        } catch (err) { void err }
      }
    }
    let record = existing
    if (!record) {
      if (src === 'odysee') record = await resolveOdyseeCreator(targetUrl, fetchBytes, { apiBase: odyseeApiBase })
      else if (src === 'peertube') record = await resolvePeertubeCreator(targetUrl, fetchBytes)
      else if (src === 'youtube' && resolveYoutubeCreator) record = await resolveYoutubeCreator(detected || { source: 'youtube', url: targetUrl, parsed: new URL(targetUrl) }, payload.name || '')
      else if (src === 'rumble' && resolveRumbleCreator) record = await resolveRumbleCreator(detected || { source: 'rumble', url: targetUrl, parsed: new URL(targetUrl) }, payload.name || '')
      else if (src === 'soundcloud' && resolveSoundcloudCreator) record = await resolveSoundcloudCreator(detected || { source: 'soundcloud', url: targetUrl, parsed: new URL(targetUrl) }, payload.name || '')
      else throw Object.assign(new Error('Unsupported channel URL'), { status: 400 })
    }
    let items = []
    const errors = []
    try {
      if (record.source === 'odysee') items = await fetchOdyseeChannelItems(record, fetchBytes, registerThumb, { apiBase: odyseeApiBase })
      else if (record.source === 'peertube') items = await fetchPeertubeChannelItems(record, fetchBytes, registerThumb)
      else if (typeof fetchCreatorItems === 'function') items = await fetchCreatorItems(record)
    } catch (err) {
      errors.push({ creatorId: record.id, source: record.source, name: record.name, message: String(err?.message || err).slice(0, 200) })
    }
    const entries = await Promise.resolve(getEntries()).catch(() => [])
    const inLib = buildLibraryMatcher(entries)
    return {
      creator: {
        id: record.id,
        source: record.source,
        handle: record.handle || '',
        name: record.name || record.handle || record.id,
        url: record.url,
        channelId: record.channelId || '',
        avatar: record.avatarUrl ? registerThumb(record.avatarUrl) : (record.avatar || ''),
        banner: record.bannerUrl ? registerThumb(record.bannerUrl) : '',
        description: record.description || '',
        subscriberText: record.subscriberText || '',
        followed: isFollowed(record.source, record.url, record.id)
      },
      items: items.map(it => ({ ...it, inLibrary: inLib(it) })),
      errors
    }
  }

  async function serveStream (token, req, res, cors = {}) {
    if (!TOKEN_RE.test(String(token || ''))) {
      res.writeHead(404, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Stream not found' }))
      return
    }
    const entry = streamTokens.get(token)
    if (!entry || Date.now() - entry.at > TOKEN_TTL_MS) {
      streamTokens.delete(token)
      res.writeHead(404, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Stream expired' }))
      return
    }
    entry.at = Date.now()
    if (entry.kind === 'virtual-webm') {
      try {
        if (!entry.sessionPromise) {
          entry.sessionPromise = createVirtualWebmSession({
            videoUrl: entry.videoUrl, videoSize: entry.videoSize, videoIndexEnd: entry.videoIndexEnd,
            audioUrl: entry.audioUrl, audioSize: entry.audioSize, audioIndexEnd: entry.audioIndexEnd,
            chapters: entry.chapters, headers: entry.headers, allowPrivate: allowPrivateUrls,
            onRefresh: entry.videoId ? () => refreshYoutubeVirtualUrls(entry) : null
          })
        }
        const session = await entry.sessionPromise
        return session.serve(req, res, cors)
      } catch (err) {
        entry.sessionPromise = null
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(Number(err?.status) || 502, { ...cors, 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: String(err?.message || err) }))
        }
        return
      }
    }
    if (entry.kind === 'hls-ts') {
      try {
        if (!entry.sessionPromise) {
          entry.sessionPromise = createHlsTsSession({ playlistUrl: entry.playlistUrl, headers: entry.headers, allowPrivate: allowPrivateUrls })
        }
        const session = await entry.sessionPromise
        return session.serve(req, res, cors)
      } catch (err) {
        entry.sessionPromise = null
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(Number(err?.status) || 502, { ...cors, 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: String(err?.message || err) }))
        }
        return
      }
    }
    if (!entry.agent) entry.agent = createGuardedHttpsAgent(allowPrivateUrls)
    return serveHttpProxiedStream({
      resolved: entry.resolved, req, res, cors, allowPrivateUrls,
      opts: { contentType: entry.contentType || 'video/mp4', agent: entry.agent }
    })
  }

  async function serveSubtitle (token, req, res, cors = {}) {
    if (!TOKEN_RE.test(String(token || ''))) { res.writeHead(404, cors); res.end(); return }
    const entry = subTokens.get(token)
    if (!entry || Date.now() - entry.at > TOKEN_TTL_MS) {
      subTokens.delete(token)
      res.writeHead(404, cors)
      res.end()
      return
    }
    try {
      const r = await fetchBytes(entry.url, { timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024 })
      if (r.status < 200 || r.status >= 300) { res.writeHead(502, cors); res.end(); return }
      res.writeHead(200, { ...cors, 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'private, max-age=3600' })
      res.end(req.method === 'HEAD' ? undefined : r.body)
    } catch {
      if (!res.headersSent) { res.writeHead(502, cors); res.end() }
    }
  }

  function describeStreamToken (token) {
    if (!TOKEN_RE.test(String(token || ''))) return null
    const entry = streamTokens.get(token)
    if (!entry || Date.now() - entry.at > TOKEN_TTL_MS) return null
    return describeStreamEntry(entry, token)
  }

  return { watch, channel, serveStream, serveSubtitle, describeStreamToken }
}
