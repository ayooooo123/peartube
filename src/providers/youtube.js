import { join } from 'node:path'
import { MAX_TITLE, MEDIA_FILE } from '../protocol.js'
import {
  albumFolderName,
  createProviderBase,
  createQueuedJob,
  createThumbFetcher,
  httpError,
  parseAlbumYear,
  parseSearchArgs,
  providerRelease,
  runSaveJob,
  trackFileName
} from './save-jobs.js'
import { safeSegment } from './staging.js'

export const YOUTUBE_SEARCH_CAP = 20
export const YOUTUBE_BITRATE = 128
const MAX_TRACKS = 100
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const EMPTY_STREAK = 3
const BOT_CHECK = /not a bot/i

export const youtubeRelease = (album) => providerRelease('yt', album)

export function normalizeYoutubeResults(info, limit = YOUTUBE_SEARCH_CAP) {
  const rows = []
  const seen = new Set()
  for (const e of Array.isArray(info?.entries) ? info.entries : []) {
    const videoId = typeof e?.id === 'string' ? e.id : ''
    if (!VIDEO_ID.test(videoId) || seen.has(videoId)) continue
    seen.add(videoId)
    const length = Number(e.duration)
    rows.push({
      title:
        String(e.title || '')
          .trim()
          .slice(0, 300) || videoId,
      length: Number.isFinite(length) && length > 0 ? Math.round(length) : null,
      size: null,
      bitrate: YOUTUBE_BITRATE,
      sample_rate: null,
      bit_depth: null,
      lossy: true,
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      channel:
        String(e.author || e.channel || e.uploader || '')
          .trim()
          .slice(0, 120) || null,
      thumbnail: `/v1/providers/youtube/thumb/${videoId}`
    })
    if (rows.length >= limit) break
  }
  return rows
}

export function createYoutubePlugin({
  storage,
  stagingRoot = join(storage, 'staging'),
  stagingLabel = 'storage',
  placeAndScan = null,
  info: ubitInfo = null,
  download: downloadPage = null,
  fetchBytes = null,
  searchTimeoutMs = 20_000,
  onchange = null
}) {
  const available = typeof ubitInfo === 'function' && typeof downloadPage === 'function'
  const base = createProviderBase({
    name: 'youtube',
    label: 'YouTube',
    storage,
    canSave: available,
    onchange
  })
  let lastSearchAt = null
  let lastResultCount = null
  let emptyStreak = 0
  let lastError = null
  let savesBlocked = false
  const pending = new Map()

  async function search(opts = {}) {
    if (!available) throw base.unavailable()
    const { q, cap, ms } = parseSearchArgs(opts, YOUTUBE_SEARCH_CAP, searchTimeoutMs)
    let candidates
    try {
      candidates = normalizeYoutubeResults(
        await ubitInfo(`ytsearch:${q}`, { timeoutMs: ms }),
        cap + 1
      )
      lastError = null
    } catch (err) {
      if (!/no youtube results/i.test(String(err?.message))) {
        lastError = String(err?.message || err).slice(0, 200)
        onchange?.()
        throw httpError(`YouTube search failed: ${lastError}`, Number(err?.status) || 502)
      }
      candidates = []
      lastError = null
    }
    lastSearchAt = Date.now()
    lastResultCount = candidates.length
    emptyStreak = candidates.length || q.length <= 3 ? 0 : emptyStreak + 1
    onchange?.()
    return {
      candidates: candidates.slice(0, cap),
      cap: YOUTUBE_SEARCH_CAP,
      truncated: candidates.length > cap
    }
  }

  async function mirror(payload = {}, ctx) {
    if (!available) throw base.unavailable()
    const artist = safeSegment(payload.artist, '').slice(0, 120)
    const album = safeSegment(payload.album, '').slice(0, 120)
    if (!artist || !album) throw httpError('artist and album are required', 400)
    const year = parseAlbumYear(payload.year)
    const raw = Array.isArray(payload.tracks) ? payload.tracks : []
    if (raw.length > MAX_TRACKS) throw httpError(`An album takes at most ${MAX_TRACKS} tracks`, 400)
    const tracks = []
    const numbers = new Set()
    for (const [i, t] of raw.entries()) {
      const videoId = String(t?.videoId || '')
      if (!VIDEO_ID.test(videoId)) throw httpError(`Track ${i + 1} has no valid video id`, 400)
      const title = safeSegment(t.title, '').slice(0, 120)
      if (!title) throw httpError(`Track ${i + 1} has no title`, 400)
      const given = Math.trunc(Number(t.track))
      const track = given >= 1 && given <= 999 ? given : i + 1
      if (numbers.has(track)) throw httpError(`Two tracks are numbered ${track}`, 400)
      numbers.add(track)
      tracks.push({ videoId, title, track })
    }
    if (!tracks.length) throw httpError('tracks must list at least one video', 400)

    // A release can have different track selections. Only coalesce the same normalized save.
    const key = JSON.stringify([artist, album, year, tracks])
    const existing = pending.get(key)
    if (existing && !existing.controller.aborted) {
      if (payload.wait === true) throw httpError('This YouTube save is already in progress', 409)
      return { queued: true, job: base.publicJob(existing) }
    }

    const release = youtubeRelease({ artist, album, year })
    const albumTitle = `${artist} · ${album}`.slice(0, MAX_TITLE)
    const folderName = albumFolderName(artist, album, year, 'YouTube')
    const fileOf = (t, ext) => trackFileName(t.track, t.title, ext)
    const job = createQueuedJob({
      id: release,
      title: albumTitle,
      plugin: 'youtube',
      file: fileOf(tracks[0], '.m4a'),
      fileCount: tracks.length
    })

    pending.set(key, job)
    let refused = null
    return base.enqueue(
      job,
      () =>
        runSaveJob({
          job,
          items: tracks,
          source: 'youtube',
          label: 'YouTube',
          workRoot: base.workRoot,
          stagingRoot,
          folderName,
          fileOf,
          defaultExt: '.m4a',
          mediaFileRe: MEDIA_FILE,
          download: (t, outDir, onProgress) =>
            downloadPage(`https://www.youtube.com/watch?v=${t.videoId}`, outDir, {
              audio: true,
              controller: job.controller,
              onProgress
            }),
          pin: { release, title: albumTitle, artist },
          noun: 'tracks',
          ctx,
          placeAndScan,
          isClosed: base.isClosed,
          onchange,
          shouldSkipItem: () => refused,
          onDownloadOk: () => {
            savesBlocked = false
          },
          onDownloadError: (reason) => {
            if (BOT_CHECK.test(reason)) {
              savesBlocked = true
              refused = 'YouTube is refusing downloads from this network'
            }
            return refused || reason
          },
          allFailedError: () =>
            refused
              ? httpError(
                  "YouTube is refusing downloads from this relay's network (its bot check). Search still works; saving needs another network.",
                  503
                )
              : null
        }).finally(() => {
          if (pending.get(key) === job) pending.delete(key)
        }),
      payload.wait
    )
  }

  function info() {
    const degraded = savesBlocked || emptyStreak >= EMPTY_STREAK
    let status = 'ready'
    let message = lastError || ''
    if (!available) {
      status = 'unavailable'
      message = 'YouTube search needs the relay.'
    } else if (savesBlocked) {
      status = 'degraded'
      message = 'YouTube is refusing downloads from this network. Search still works.'
    } else if (degraded) {
      status = 'degraded'
      message = `YouTube search returned nothing ${emptyStreak} times; it may be out of date.`
    }
    return {
      status,
      message,
      canSave: available && !savesBlocked,
      configured: available,
      available,
      activeJobs: base.activeCount(),
      searchCap: YOUTUBE_SEARCH_CAP,
      bitrate: YOUTUBE_BITRATE,
      staging: stagingLabel,
      lastSearchAt,
      lastResultCount,
      emptyStreak
    }
  }

  const thumbnail = createThumbFetcher({
    fetchBytes,
    contentTypeRe: /^image\/(jpeg|webp|png)$/,
    splitContentType: false,
    resolveUrl: (videoId) =>
      VIDEO_ID.test(String(videoId))
        ? { key: videoId, url: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg` }
        : null
  })

  return {
    name: 'youtube',
    description:
      'Finds music on YouTube and saves its audio (AAC, lossy) as albums in the staging folder',
    async run(payload = {}, ctx) {
      if (!available) return { skipped: true, status: 'unavailable' }
      if (Array.isArray(payload?.tracks)) return mirror(payload, ctx)
      if (typeof payload?.query === 'string') return search(payload)
      return { ok: true, ...info() }
    },
    search,
    mirror,
    listJobs: base.listJobs,
    getJob: base.getJob,
    cancelJob: base.cancelJob,
    thumbnail,
    stop: base.stop,
    info
  }
}
