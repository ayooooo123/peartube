// Grayjay-style External Video Watch, Channel & Stream Controller for PearTube.
// Powers instant video playback (YouTube HD/4K via Virtual Interleaved WebM Range Muxer,
// plus Odysee, PeerTube, Rumble, SoundCloud, and any ubit-supported video URL),
// quality switching, chapters, captions, creator channels, and Up Next related videos.
import { randomBytes } from 'node:crypto'
import b4a from 'b4a'
import {
  acquireIdFor,
  buildLibraryMatcher,
  detectSourceFromInput,
  sha256Hex
} from './discover-feeds.js'
import { resolveRumbleVideo } from './discover-channels.js'
import {
  extractChaptersFromDescription,
  extractYoutubeVideoId,
  fetchYoutubeInnerTubePlayer,
  resolveOdyseeVideo,
  resolvePeertubeVideo
} from './discover-platforms.js'
import { createGuardedHttpsAgent } from './external/http-client.js'
import { serveHttpProxiedStream } from './external/http-proxy.js'
import { privateUrlsAllowed } from './ssrf.js'
import { createVirtualWebmSession } from './virtual-webm.js'
import {
  buildDirectQualities,
  buildUbitQualities,
  createHlsTsSession,
  describeStreamEntry,
  pickPreferredAudio
} from './hls-ts.js'
import { enrichRumbleWatch } from './discover-rumble.js'
import { createYoutubeStoryboardLookup } from './discover-storyboard.js'
import { createDiscoverYoutube, pickPreferredQuality, qualityLabelFor } from './discover-youtube.js'
import { createDiscoverChannel } from './discover-video-channel.js'

const TOKEN_TTL_MS = 4 * 60 * 60 * 1000
const MAX_STREAM_TOKENS = 128
const MAX_SUB_TOKENS = 128
const TOKEN_RE = /^[0-9a-f]{48}$/
// Upstream Retry-After values the relay passes on with a caption 429: delta-seconds or an HTTP date.
const RETRY_AFTER = /^(?:\d{1,6}|[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT)$/

// Captions are optional clearnet egress: while a privacy mode is on, a watch reply offers none.
export function withoutSubtitles(reply) {
  return reply?.subtitles?.length ? { ...reply, subtitles: [] } : reply
}

function isPeertubeVideoUrl(rawUrl) {
  try {
    const u = new URL(rawUrl)
    return /^\/(?:w|videos\/watch|videos\/embed)\/[A-Za-z0-9_-]{6,64}$/i.test(u.pathname)
  } catch {
    return false
  }
}

export function createDiscoverVideo({
  fetchBytes,
  ubitInfo = null,
  registerThumb = () => '',
  getEntries = () => [],
  getFollowedCreators = () => [],
  lockRound = () => 0,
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

  function trimMap(map, max) {
    const now = Date.now()
    for (const [k, v] of map) {
      if (now - v.at > TOKEN_TTL_MS || map.size >= max) {
        map.delete(k)
        if (map.size < max * 0.8) break
      }
    }
  }

  function registerStream(entry) {
    trimMap(streamTokens, MAX_STREAM_TOKENS)
    const token = b4a.toString(randomBytes(24), 'hex')
    streamTokens.set(token, { ...entry, at: Date.now(), sessionPromise: null })
    return `/v1/discover/stream/${token}`
  }

  function registerSub(url) {
    if (!url || !/^https?:\/\//i.test(url)) return ''
    trimMap(subTokens, MAX_SUB_TOKENS)
    const token = b4a.toString(randomBytes(24), 'hex')
    subTokens.set(token, { url, at: Date.now() })
    return `/v1/discover/sub/${token}`
  }

  function isFollowed(source, url, id) {
    const list = typeof getFollowedCreators === 'function' ? getFollowedCreators() : []
    const lowUrl = String(url || '').toLowerCase()
    return list.some(
      (c) =>
        (id && c.id === id) ||
        (lowUrl && String(c.url || '').toLowerCase() === lowUrl) ||
        (c.source === source && id && c.channelId && id.endsWith(c.channelId))
    )
  }

  const { watchYoutube } = createDiscoverYoutube({
    fetchBytes,
    registerThumb,
    getEntries,
    youtubeApiBase,
    registerStream,
    registerSub,
    isFollowed
  })
  const youtubeStoryboard = createYoutubeStoryboardLookup({
    fetchPlayer: (id) =>
      fetchYoutubeInnerTubePlayer(id, fetchBytes, {
        apiBase: youtubeApiBase,
        requireStreams: false
      }),
    videoIdOf: extractYoutubeVideoId,
    registerThumb
  })
  const { channel } = createDiscoverChannel({
    fetchBytes,
    registerThumb,
    getEntries,
    getFollowedCreators,
    lockRound,
    fetchCreatorItems,
    resolveYoutubeCreator,
    resolveRumbleCreator,
    resolveSoundcloudCreator,
    youtubeApiBase,
    odyseeApiBase,
    rumbleSiteOrigin,
    isFollowed
  })

  async function refreshYoutubeVirtualUrls(entry) {
    if (!entry.videoId) return null
    let fmts = []
    if (
      ytDirectFailedAt &&
      Date.now() - ytDirectFailedAt < 300_000 &&
      typeof ubitInfo === 'function'
    ) {
      fmts =
        (
          await ubitInfo(`https://www.youtube.com/watch?v=${entry.videoId}`, {
            timeoutMs: 25_000
          }).catch(() => null)
        )?.formats || []
    }
    if (!fmts.length) {
      const player = await fetchYoutubeInnerTubePlayer(entry.videoId, fetchBytes, {
        apiBase: youtubeApiBase,
        forceRefresh: true,
        preferSeekable: true
      }).catch(() => null)
      if (player?._ytUserAgent && entry.headers) {
        Object.assign(entry.headers, { 'user-agent': player._ytUserAgent })
      }
      fmts = player?.streamingData?.adaptiveFormats || []
    }
    if (!fmts.length && typeof ubitInfo === 'function') {
      fmts =
        (
          await ubitInfo(`https://www.youtube.com/watch?v=${entry.videoId}`, {
            timeoutMs: 25_000
          }).catch(() => null)
        )?.formats || []
    }
    const vf = fmts.find((f) => Number(f?.itag ?? f?.id) === entry.videoItag && f?.url)
    const af = pickPreferredAudio(
      fmts.filter((f) => Number(f?.itag ?? f?.id) === entry.audioItag && f?.url)
    )
    if (vf?.url) entry.videoUrl = vf.url
    if (af?.url) entry.audioUrl = af.url
    return { videoUrl: entry.videoUrl, audioUrl: entry.audioUrl }
  }

  async function watchViaUbit(rawUrl, sourceHint, { quality = '', audioOnly = false } = {}) {
    if (typeof ubitInfo !== 'function') {
      throw Object.assign(new Error('External video playback requires ubit on this device'), {
        status: 503
      })
    }
    const info = await ubitInfo(rawUrl, { timeoutMs: 25_000 })
    const qualities = buildUbitQualities(info, registerStream, qualityLabelFor)
    const picked = pickPreferredQuality(qualities, quality, audioOnly)
    const needsAudio = sourceHint === 'youtube' && (audioOnly || quality === 'audio')
    if (!picked || (needsAudio && picked.id !== 'audio'))
      throw Object.assign(
        new Error(`No direct playable video streams found for ${info?.site || 'this page'}`),
        { status: 502 }
      )
    const src = sourceHint || String(info.site || 'web').toLowerCase()
    const webpageUrl = String(info.webpageURL || rawUrl)
    const acquireId = acquireIdFor(src, webpageUrl)
    const entries = await Promise.resolve(getEntries()).catch(() => [])
    const inLib = buildLibraryMatcher(entries)
    const chapters =
      Array.isArray(info.chapters) && info.chapters.length
        ? info.chapters.map((c) => ({
            title: String(c.title || ''),
            startSec: Number(c.startTime ?? c.start_time ?? 0),
            endSec: Number(c.endTime ?? c.end_time) || null
          }))
        : extractChaptersFromDescription(info.description, Number(info.duration) || 0)
    const subtitles = (Array.isArray(info.subtitles) ? info.subtitles : [])
      .slice(0, 12)
      .map((s) => ({
        lang: String(s.lang || 'und'),
        name: String(s.name || s.lang || 'Captions'),
        auto: Boolean(s.isAutoGenerated),
        url: registerSub(s.url)
      }))
      .filter((s) => s.url)
    const itemId = info.id || sha256Hex(webpageUrl).slice(0, 12)
    const baseAuthor = String(info.author || info.site || src).slice(0, 120)
    const enriched =
      src === 'rumble'
        ? await enrichRumbleWatch({
            rawUrl,
            webpageUrl,
            itemId,
            baseAuthor,
            siteOrigin: rumbleSiteOrigin,
            fetchBytes,
            ubitInfo,
            registerThumb,
            inLib
          })
        : {
            creator: {
              id: '',
              source: src,
              name: baseAuthor,
              handle: '',
              url: '',
              channelId: '',
              avatar: '',
              subscriberText: ''
            },
            related: []
          }
    return {
      id: `${src}:${itemId}`,
      source: src,
      title: String(info.title || webpageUrl).slice(0, 300),
      description: String(info.description || '').slice(0, 8000),
      duration: Number(info.duration) > 0 ? Math.round(Number(info.duration)) : null,
      uploadDate: String(info.uploadDate || ''),
      viewCount: null,
      isLive: Boolean(info.isLive),
      thumbnail: info.thumbnail ? registerThumb(info.thumbnail) : '',
      webpageUrl,
      // Read after the last wait: a lock in between must not leave a private "followed" in the answer.
      creator: {
        ...enriched.creator,
        followed: isFollowed(src, enriched.creator.url, enriched.creator.id)
      },
      selectedQuality: picked.id,
      streamUrl: picked.streamUrl,
      ...(picked.directUrl ? { directUrl: picked.directUrl } : {}),
      qualities,
      chapters,
      subtitles,
      related: enriched.related,
      acquireId,
      inLibrary: inLib({ acquireId, title: info.title || '' })
    }
  }

  async function finalizeDirectWatch(raw, { quality = '', audioOnly = false } = {}) {
    const qualities = buildDirectQualities(raw.streams, registerStream)
    const picked = pickPreferredQuality(qualities, quality, audioOnly)
    if (!picked)
      throw Object.assign(new Error('No playable streams available for this video'), {
        status: 502
      })
    const entries = await Promise.resolve(getEntries()).catch(() => [])
    const inLib = buildLibraryMatcher(entries)
    const acquireId = acquireIdFor(raw.source, raw.webpageUrl)
    return {
      id: raw.id,
      source: raw.source,
      title: raw.title,
      description: raw.description,
      duration: raw.duration,
      uploadDate: raw.uploadDate,
      viewCount: raw.viewCount,
      isLive: raw.isLive,
      thumbnail: raw.thumbnailUrl ? registerThumb(raw.thumbnailUrl) : '',
      webpageUrl: raw.webpageUrl,
      creator: {
        ...raw.creator,
        avatar: raw.creator?.avatarUrl ? registerThumb(raw.creator.avatarUrl) : '',
        subscriberText: raw.creator?.subscriberText || '',
        followed: isFollowed(raw.source, raw.creator?.url, raw.creator?.id)
      },
      selectedQuality: picked.id,
      streamUrl: picked.streamUrl,
      ...(picked.directUrl ? { directUrl: picked.directUrl } : {}),
      qualities,
      chapters: raw.chapters || [],
      subtitles: (raw.subtitles || [])
        .map((s) => ({ ...s, url: registerSub(s.url) }))
        .filter((s) => s.url),
      related: (raw.related || []).map((r) => ({ ...r, inLibrary: inLib(r) })),
      acquireId,
      inLibrary: inLib({ acquireId, title: raw.title })
    }
  }

  async function watch(payload = {}) {
    const rawUrl = String(payload.url || '').trim()
    if (!rawUrl) throw Object.assign(new Error('url is required'), { status: 400 })
    const opts = {
      quality: String(payload.quality || '').trim(),
      audioOnly: Boolean(payload.audioOnly)
    }
    const detected = detectSourceFromInput(rawUrl)
    const source = String(payload.source || detected?.source || '').toLowerCase()
    if (source === 'youtube' || extractYoutubeVideoId(rawUrl)) {
      // Chapter frames come in a separate, later request so the watch reply never waits for them.
      if (payload.storyboardOnly) return { storyboard: await youtubeStoryboard(rawUrl) }
      if (typeof ubitInfo === 'function' && Date.now() - ytDirectFailedAt < 300_000) {
        const viaUbit = await watchViaUbit(rawUrl, 'youtube', opts).catch(() => null)
        if (viaUbit) return viaUbit
        ytDirectFailedAt = 0
      }
      try {
        return await watchYoutube(rawUrl, opts)
      } catch (err) {
        if (typeof ubitInfo === 'function') {
          const viaUbit = await watchViaUbit(rawUrl, 'youtube', opts).catch(() => null)
          if (viaUbit) {
            ytDirectFailedAt = Date.now()
            return viaUbit
          }
        }
        throw err
      }
    }
    if (source === 'rumble' || /rumble\.com/i.test(rawUrl)) {
      const customOrigin = rumbleSiteOrigin !== 'https://rumble.com'
      if (!customOrigin && typeof ubitInfo === 'function') {
        // Fall back to the direct Rumble resolver if ubit fails.
        const viaUbit = await watchViaUbit(rawUrl, 'rumble', opts).catch(() => null)
        if (viaUbit) return viaUbit
      }
      try {
        const raw = await resolveRumbleVideo(rawUrl, fetchBytes, { siteOrigin: rumbleSiteOrigin })
        return finalizeDirectWatch(raw, opts)
      } catch (err) {
        if (customOrigin && typeof ubitInfo === 'function')
          return watchViaUbit(rawUrl, 'rumble', opts)
        throw err
      }
    }
    if (source === 'odysee' || /odysee\.com|lbry\.tv/i.test(rawUrl)) {
      const raw = await resolveOdyseeVideo(rawUrl, fetchBytes, registerThumb, {
        apiBase: odyseeApiBase
      })
      return finalizeDirectWatch(raw, opts)
    }
    if (source === 'peertube' || isPeertubeVideoUrl(rawUrl)) {
      const raw = await resolvePeertubeVideo(rawUrl, fetchBytes, registerThumb)
      return finalizeDirectWatch(raw, opts)
    }
    return watchViaUbit(rawUrl, source || 'web', opts)
  }

  async function serveStream(token, req, res, cors = {}) {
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
            videoUrl: entry.videoUrl,
            videoSize: entry.videoSize,
            videoIndexEnd: entry.videoIndexEnd,
            audioUrl: entry.audioUrl,
            audioSize: entry.audioSize,
            audioIndexEnd: entry.audioIndexEnd,
            chapters: entry.chapters,
            headers: entry.headers,
            allowPrivate: allowPrivateUrls,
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
          entry.sessionPromise = createHlsTsSession({
            playlistUrl: entry.playlistUrl,
            headers: entry.headers,
            allowPrivate: allowPrivateUrls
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
    if (!entry.agent) entry.agent = createGuardedHttpsAgent(allowPrivateUrls)
    return serveHttpProxiedStream({
      resolved: entry.resolved,
      req,
      res,
      cors,
      allowPrivateUrls,
      opts: { contentType: entry.contentType || 'video/mp4', agent: entry.agent }
    })
  }

  async function serveSubtitle(token, req, res, cors = {}) {
    if (!TOKEN_RE.test(String(token || ''))) {
      res.writeHead(404, cors)
      res.end()
      return
    }
    const entry = subTokens.get(token)
    if (!entry || Date.now() - entry.at > TOKEN_TTL_MS) {
      subTokens.delete(token)
      res.writeHead(404, cors)
      res.end()
      return
    }
    try {
      const r = await fetchBytes(entry.url, { timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024 })
      // A rate limit is not a missing track: the player keeps playing and asks again later.
      if (r.status === 429) {
        const retryAfter = String(r.headers?.['retry-after'] || '').trim()
        res.writeHead(
          429,
          RETRY_AFTER.test(retryAfter) ? { ...cors, 'retry-after': retryAfter } : cors
        )
        res.end()
        return
      }
      if (r.status < 200 || r.status >= 300) {
        res.writeHead(502, cors)
        res.end()
        return
      }
      res.writeHead(200, {
        ...cors,
        'content-type': 'text/vtt; charset=utf-8',
        'cache-control': 'private, max-age=3600'
      })
      res.end(req.method === 'HEAD' ? undefined : r.body)
    } catch {
      if (!res.headersSent) {
        res.writeHead(502, cors)
        res.end()
      }
    }
  }

  function describeStreamToken(token) {
    if (!TOKEN_RE.test(String(token || ''))) return null
    const entry = streamTokens.get(token)
    if (!entry || Date.now() - entry.at > TOKEN_TTL_MS) return null
    return describeStreamEntry(entry, token)
  }

  return { watch, channel, serveStream, serveSubtitle, describeStreamToken, isFollowed }
}
