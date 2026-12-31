import { join } from 'node:path'
import { MAX_TITLE, MEDIA_FILE } from '../protocol.js'
import {
  SOUNDCLOUD_BITRATE,
  SOUNDCLOUD_SEARCH_CAP,
  TRACK_ID,
  createSoundcloudApi,
  normalizeSoundcloudResults
} from './soundcloud-search.js'
export {
  SOUNDCLOUD_BITRATE,
  SOUNDCLOUD_SEARCH_CAP,
  normalizeSoundcloudResults
} from './soundcloud-search.js'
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

export const NAME = 'soundcloud'
const MAX_TRACKS = 100

export const soundcloudRelease = (album) => providerRelease('sc', album)

export function createSoundcloudPlugin({
  storage,
  stagingRoot = join(storage, 'staging'),
  stagingLabel = 'storage',
  placeAndScan = null,
  download: downloadPage = null,
  fetchBytes = null,
  siteBase = 'https://soundcloud.com',
  apiBase = 'https://api-v2.soundcloud.com',
  searchTracks = null,
  searchTimeoutMs = 20_000,
  onchange = null
}) {
  const canSearch = typeof searchTracks === 'function' || typeof fetchBytes === 'function'
  const canSave = typeof downloadPage === 'function'
  const available = canSearch && canSave
  const base = createProviderBase({ name: NAME, label: 'SoundCloud', storage, canSave, onchange })
  const scApi = createSoundcloudApi({
    getFetch: () => fetchBytes,
    siteBase,
    apiBase,
    defaultTimeoutMs: searchTimeoutMs,
    preserve429: true
  })
  const thumbUrls = new Map()
  let lastSearchAt = null
  let lastResultCount = null
  let lastError = null

  async function search(opts = {}) {
    if (!canSearch) throw base.unavailable()
    const { q, cap, ms } = parseSearchArgs(opts, SOUNDCLOUD_SEARCH_CAP, searchTimeoutMs)
    let candidates
    try {
      const data =
        typeof searchTracks === 'function'
          ? await searchTracks({ query: q, limit: cap + 1, timeoutMs: ms })
          : await scApi.getJson(`/search/tracks?q=${encodeURIComponent(q)}&limit=${cap + 1}`, ms)
      candidates = normalizeSoundcloudResults(data, cap + 1, thumbUrls)
      lastError = null
    } catch (err) {
      lastError = String(err?.message || err).slice(0, 200)
      onchange?.()
      throw httpError(`SoundCloud search failed: ${lastError}`, Number(err?.status) || 502)
    }
    lastSearchAt = Date.now()
    lastResultCount = candidates.length
    onchange?.()
    return {
      candidates: candidates.slice(0, cap),
      cap: SOUNDCLOUD_SEARCH_CAP,
      truncated: candidates.length > cap
    }
  }

  async function mirror(payload = {}, ctx) {
    if (!canSave) throw base.unavailable()
    const isSingle = !Array.isArray(payload.tracks) && typeof payload.url === 'string'
    let artist
    let album
    let raw
    if (isSingle) {
      const singleTitle = safeSegment(payload.title, '').slice(0, 120)
      if (!singleTitle) throw httpError('title is required', 400)
      artist = safeSegment(payload.artist, 'SoundCloud').slice(0, 120)
      album = safeSegment(payload.album || singleTitle, singleTitle).slice(0, 120)
      raw = [
        { trackId: payload.trackId || '', url: payload.url, title: singleTitle, track: 1, disc: 1 }
      ]
    } else {
      artist = safeSegment(payload.artist, '').slice(0, 120)
      album = safeSegment(payload.album, '').slice(0, 120)
      if (!artist || !album) throw httpError('artist and album are required', 400)
      raw = Array.isArray(payload.tracks) ? payload.tracks : []
    }
    if (raw.length > MAX_TRACKS)
      throw httpError(`An album takes at most ${MAX_TRACKS} tracks`, 400)
    const year = parseAlbumYear(payload.year)
    const tracks = []
    const numbers = new Set()
    for (const [i, t] of raw.entries()) {
      const url = typeof t?.url === 'string' ? t.url.trim() : ''
      if (!/^https?:\/\//i.test(url)) throw httpError(`Track ${i + 1} has no valid URL`, 400)
      const title = safeSegment(t.title, '').slice(0, 120)
      if (!title) throw httpError(`Track ${i + 1} has no title`, 400)
      const givenTrack = Math.trunc(Number(t.track))
      const track = givenTrack >= 1 && givenTrack <= 999 ? givenTrack : i + 1
      const givenDisc = Math.trunc(Number(t.disc))
      const disc = givenDisc >= 1 && givenDisc <= 99 ? givenDisc : 1
      const numKey = `${disc}:${track}`
      if (numbers.has(numKey)) throw httpError(`Two tracks are numbered ${track}`, 400)
      numbers.add(numKey)
      tracks.push({ trackId: String(t.trackId || ''), url, title, track, disc })
    }
    if (!tracks.length) throw httpError('tracks must list at least one track', 400)

    const release = soundcloudRelease({ artist, album, year })
    const albumTitle = `${artist} · ${album}`.slice(0, MAX_TITLE)
    const folderName = albumFolderName(artist, album, year, 'SoundCloud')
    const fileOf = (t, ext) => trackFileName(t.track, t.title, ext)
    const job = createQueuedJob({
      id: release,
      title: albumTitle,
      plugin: NAME,
      file: fileOf(tracks[0], '.mp3'),
      fileCount: tracks.length
    })

    return base.enqueue(
      job,
      () =>
        runSaveJob({
          job,
          items: tracks,
          source: NAME,
          label: 'SoundCloud',
          workRoot: base.workRoot,
          stagingRoot,
          folderName,
          fileOf,
          defaultExt: '.mp3',
          mediaFileRe: MEDIA_FILE,
          download: (t, outDir, onProgress) =>
            downloadPage(t.url, outDir, { audio: true, controller: job.controller, onProgress }),
          pin: { release, title: albumTitle, artist },
          noun: 'tracks',
          ctx,
          placeAndScan,
          isClosed: base.isClosed,
          onchange
        }),
      payload.wait
    )
  }

  function info() {
    return {
      status: !available ? 'unavailable' : 'ready',
      message: !available ? 'SoundCloud search needs the relay.' : lastError || '',
      canSave,
      configured: available,
      available,
      activeJobs: base.activeCount(),
      searchCap: SOUNDCLOUD_SEARCH_CAP,
      bitrate: SOUNDCLOUD_BITRATE,
      staging: stagingLabel,
      lastSearchAt,
      lastResultCount
    }
  }

  const thumbnail = createThumbFetcher({
    fetchBytes,
    fetchOpts: { timeoutMs: 8000, maxBytes: 512 * 1024 },
    resolveUrl: (trackId) => {
      const key = String(trackId || '')
      const url = thumbUrls.get(key)
      return TRACK_ID.test(key) && url ? { key, url } : null
    }
  })

  return {
    name: NAME,
    description: 'Finds music on SoundCloud and saves its audio as albums in the staging folder',
    async run(payload = {}, ctx) {
      if (!available) return { skipped: true, status: 'unavailable' }
      if (Array.isArray(payload?.tracks) || typeof payload?.url === 'string')
        return mirror(payload, ctx)
      if (typeof payload?.query === 'string') return search(payload)
      return { ok: true, ...info() }
    },
    search,
    mirror,
    listJobs: base.listJobs,
    getJob: base.getJob,
    cancelJob: base.cancelJob,
    thumbnail,
    status: info,
    info,
    close: base.stop,
    stop: base.stop
  }
}
