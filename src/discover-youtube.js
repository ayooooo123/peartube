// YouTube watch for Discover: InnerTube player formats to PearTube qualities, plus the watch reply.
import { acquireIdFor, buildLibraryMatcher } from './discover-feeds.js'
import { normalizeCreatorAvatarUrl } from './discover-store.js'
import {
  YT_ANDROID_UA,
  extractChaptersFromDescription,
  extractYoutubeVideoId,
  fetchYoutubeInnerTubePlayer,
  fetchYoutubeNextMeta
} from './discover-platforms.js'
import { youtubeStoryboardFromPlayer } from './discover-storyboard.js'
import { pickPreferredAudio } from './hls-ts.js'

const WEBM_VIDEO_ITAGS = new Set([315, 313, 308, 271, 303, 248, 302, 247, 244, 243, 242, 278])
const WEBM_AUDIO_ITAGS = [251, 250, 249]

function indexedWebm(f) {
  return f?.url && f.indexRange?.end && Number(f.contentLength) > 0
}

function isM4a(f) {
  return f?.url && (Number(f.itag) === 140 || /^audio\/mp4/i.test(f.mimeType || ''))
}

// Only accept responses that buildYoutubeQualities can turn into the requested stream.
function hasAudio(data) {
  const formats = data?.streamingData?.adaptiveFormats
  return (
    Array.isArray(formats) &&
    formats.some((f) => isM4a(f) || (indexedWebm(f) && WEBM_AUDIO_ITAGS.includes(Number(f.itag))))
  )
}

function hasWatchStream(data) {
  const muxed = data?.streamingData?.formats
  return (Array.isArray(muxed) && muxed.some((f) => f?.url)) || hasAudio(data)
}

export function pickPreferredQuality(qualities, requestedQuality, audioOnly) {
  if (!qualities.length) return null
  if (audioOnly || requestedQuality === 'audio') {
    return qualities.find((q) => q.id === 'audio') || qualities[qualities.length - 1]
  }
  if (requestedQuality) {
    const exact = qualities.find(
      (q) => q.id.toLowerCase() === String(requestedQuality).toLowerCase()
    )
    if (exact) return exact
  }
  // Prefer crisp 1080p default (or highest <= 1080p) so playback starts fast and smooth everywhere.
  const videoOnly = qualities.filter((q) => q.height > 0)
  return videoOnly.find((q) => q.height <= 1080) || videoOnly[0] || qualities[0]
}

export function qualityLabelFor(height, fps, extra = '') {
  if (!height) return extra || 'Audio only'
  const fpsTag = fps && fps >= 50 ? `${fps}` : ''
  const tier = height >= 2160 ? `${height}p${fpsTag} (4K)` : `${height}p${fpsTag}`
  return extra ? `${tier} · ${extra}` : tier
}

export function createDiscoverYoutube({
  fetchBytes,
  registerThumb,
  getEntries,
  youtubeApiBase,
  registerStream,
  registerSub,
  isFollowed
}) {
  function buildYoutubeQualities(playerData, chapters, videoId) {
    const sd = playerData?.streamingData || {}
    const adaptive = Array.isArray(sd.adaptiveFormats) ? sd.adaptiveFormats : []
    const muxed = Array.isArray(sd.formats) ? sd.formats : []
    const headers = { 'user-agent': playerData?._ytUserAgent || YT_ANDROID_UA }

    const bestAudioWebm = WEBM_AUDIO_ITAGS.map((id) =>
      pickPreferredAudio(adaptive.filter((f) => Number(f?.itag) === id && indexedWebm(f)))
    ).find(Boolean)
    const bestAudioM4a =
      pickPreferredAudio(adaptive.filter((f) => Number(f?.itag) === 140 && f?.url)) ||
      pickPreferredAudio(adaptive.filter(isM4a))

    const qualities = []
    const seenHeights = new Set()
    const seenMp4Heights = new Set()

    if (bestAudioWebm) {
      const webmVideos = adaptive
        .filter((f) => WEBM_VIDEO_ITAGS.has(Number(f?.itag)) && indexedWebm(f))
        .sort(
          (a, b) =>
            (Number(b.height) || 0) - (Number(a.height) || 0) ||
            (Number(b.fps) || 0) - (Number(a.fps) || 0)
        )
      for (const vf of webmVideos) {
        const h = Number(vf.height) || 0
        if (!h || seenHeights.has(h)) continue
        seenHeights.add(h)
        qualities.push({
          id: `${h}p`,
          label: qualityLabelFor(h, Number(vf.fps) || 0),
          height: h,
          codec: 'vp9+opus',
          streamUrl: registerStream({
            kind: 'virtual-webm',
            videoId,
            videoItag: Number(vf.itag),
            audioItag: Number(bestAudioWebm.itag),
            videoUrl: vf.url,
            videoSize: Number(vf.contentLength),
            videoIndexEnd: Number(vf.indexRange.end),
            audioUrl: bestAudioWebm.url,
            audioSize: Number(bestAudioWebm.contentLength),
            audioIndexEnd: Number(bestAudioWebm.indexRange.end),
            chapters,
            headers,
            height: h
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
        id,
        label: qualityLabelFor(h, Number(mf.fps) || 0, 'MP4'),
        height: h,
        codec: 'h264+aac',
        directUrl: mf.url,
        streamUrl: registerStream({
          kind: 'http',
          resolved: {
            url: mf.url,
            filename: `${videoId || 'video'}.mp4`,
            sizeBytes: Number(mf.contentLength) || 0
          },
          contentType: 'video/mp4',
          headers,
          height: h,
          directUrl: mf.url
        })
      })
    }

    const audioPick = bestAudioM4a || bestAudioWebm
    if (audioPick?.url) {
      const isWebm = /webm/i.test(audioPick.mimeType || '')
      qualities.push({
        id: 'audio',
        label: 'Audio only',
        height: 0,
        codec: isWebm ? 'opus' : 'aac',
        directUrl: audioPick.url,
        streamUrl: registerStream({
          kind: 'http',
          resolved: {
            url: audioPick.url,
            filename: isWebm ? 'audio.webm' : 'audio.m4a',
            sizeBytes: Number(audioPick.contentLength) || 0
          },
          contentType: isWebm ? 'audio/webm' : 'audio/mp4',
          headers,
          directUrl: audioPick.url
        })
      })
    }
    return qualities
  }

  async function watchYoutube(rawUrl, { quality = '', audioOnly = false } = {}) {
    const videoId = extractYoutubeVideoId(rawUrl)
    if (!videoId)
      throw Object.assign(new Error('Could not find a YouTube video ID in that link'), {
        status: 400
      })
    const [playerData, nextMeta] = await Promise.all([
      fetchYoutubeInnerTubePlayer(videoId, fetchBytes, {
        apiBase: youtubeApiBase,
        preferSeekable: true,
        acceptStreams: audioOnly || quality === 'audio' ? hasAudio : hasWatchStream
      }),
      fetchYoutubeNextMeta(videoId, fetchBytes, registerThumb, { apiBase: youtubeApiBase })
    ])
    const vd = playerData.videoDetails || {}
    const duration = Number(vd.lengthSeconds) > 0 ? Math.round(Number(vd.lengthSeconds)) : null
    const description = String(vd.shortDescription || '').slice(0, 8000)
    const chapters = extractChaptersFromDescription(description, duration || 0)
    const qualities = buildYoutubeQualities(playerData, chapters, videoId)
    const storyboard = youtubeStoryboardFromPlayer(playerData, duration || 0, registerThumb)
    const picked = pickPreferredQuality(qualities, quality, audioOnly)
    if (!picked)
      throw Object.assign(new Error('No playable stream formats found for this YouTube video'), {
        status: 502
      })

    const rawCaps = playerData?.captions?.playerCaptionsTracklistRenderer?.captionTracks || []
    const subtitles = rawCaps
      .slice(0, 12)
      .map((c) => {
        const baseUrl = String(c?.baseUrl || '').trim()
        let vttUrl = ''
        if (baseUrl) vttUrl = baseUrl.includes('fmt=') ? baseUrl : `${baseUrl}&fmt=vtt`
        return {
          lang: String(c?.languageCode || 'und'),
          name: String(
            c?.name?.simpleText || c?.name?.runs?.[0]?.text || c?.languageCode || 'Captions'
          ),
          auto: c?.kind === 'asr',
          url: registerSub(vttUrl)
        }
      })
      .filter((s) => s.url)

    const thumbs = vd?.thumbnail?.thumbnails || []
    const rawThumb =
      thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    const chanId = String(vd.channelId || '')
    const chanUrl = chanId ? `https://www.youtube.com/channel/${chanId}` : ''
    const webpageUrl = `https://www.youtube.com/watch?v=${videoId}`
    const creatorId = chanId ? `youtube:${chanId}` : ''
    const creatorAvatarUrl = normalizeCreatorAvatarUrl(nextMeta.avatarUrl)
    const entries = await Promise.resolve(getEntries()).catch(() => [])
    const inLib = buildLibraryMatcher(entries)
    const acquireId = acquireIdFor('youtube', webpageUrl)

    return {
      id: `youtube:${videoId}`,
      source: 'youtube',
      title: String(vd.title || videoId).slice(0, 300),
      description,
      duration,
      uploadDate: String(playerData?.microformat?.playerMicroformatRenderer?.publishDate || ''),
      viewCount: Number(vd.viewCount) >= 0 ? Number(vd.viewCount) : null,
      isLive: Boolean(vd.isLiveContent && !duration),
      thumbnail: registerThumb(rawThumb),
      webpageUrl,
      creator: {
        id: creatorId,
        source: 'youtube',
        name: String(vd.author || 'YouTube').slice(0, 120),
        handle: '',
        url: chanUrl,
        channelId: chanId,
        avatar: creatorAvatarUrl ? registerThumb(creatorAvatarUrl) : '',
        avatarUrl: creatorAvatarUrl,
        subscriberText: nextMeta.subscriberText,
        followed: isFollowed('youtube', chanUrl, creatorId)
      },
      selectedQuality: picked.id,
      streamUrl: picked.streamUrl,
      ...(picked.directUrl ? { directUrl: picked.directUrl } : {}),
      qualities,
      chapters,
      subtitles,
      ...(storyboard ? { storyboard } : {}),
      related: nextMeta.related.map((r) => ({ ...r, inLibrary: inLib(r) })),
      acquireId,
      inLibrary: inLib({ acquireId, title: vd.title || '' })
    }
  }

  return { watchYoutube }
}
