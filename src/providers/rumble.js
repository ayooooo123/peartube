import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { MAX_TITLE, MEDIA_FILE } from '../protocol.js'
import { RUMBLE_SEARCH_CAP, parseRumbleSearchHtml } from './rumble-search.js'
export { RUMBLE_SEARCH_CAP, parseRumbleDuration, parseRumbleSearchHtml } from './rumble-search.js'
import {
  albumFolderName,
  asUtf8,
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

export const NAME = 'rumble'
const MAX_TRACKS = 100
const RUMBLE_ID = /^v[a-z0-9]{2,32}$/i

export const rumbleRelease = (album) => providerRelease('rmb', album)

export function createRumblePlugin({
  storage,
  stagingRoot = join(storage, 'staging'),
  stagingLabel = 'storage',
  placeAndScan = null,
  download: downloadPage = null,
  fetchBytes = null,
  ubitInfo = null,
  searchBase = 'https://rumble.com/search/video',
  siteOrigin = 'https://rumble.com',
  searchTimeoutMs = 20_000,
  onchange = null
}) {
  const canSearch = typeof fetchBytes === 'function'
  const canSave = typeof downloadPage === 'function'
  const available = canSearch && canSave
  const base = createProviderBase({ name: NAME, label: 'Rumble', storage, canSave, onchange })
  const thumbUrls = new Map()
  let lastSearchAt = null
  let lastResultCount = null
  let lastError = null

  async function search(opts = {}) {
    if (!canSearch) throw base.unavailable()
    const { q, cap, ms } = parseSearchArgs(opts, RUMBLE_SEARCH_CAP, searchTimeoutMs)
    let candidates = []
    try {
      const sep = searchBase.includes('?') ? '&' : '?'
      const url = `${searchBase}${sep}q=${encodeURIComponent(q)}`
      if (typeof ubitInfo === 'function') {
        try {
          const m = await ubitInfo(url, { timeoutMs: ms })
          candidates = (Array.isArray(m?.entries) ? m.entries : [])
            .slice(0, cap + 1)
            .map((e) => {
              const rumbleId = String(e.id || '').toLowerCase()
              if (e.thumbnail) thumbUrls.set(rumbleId, e.thumbnail)
              return {
                title: e.title || rumbleId,
                channel: e.author || null,
                length: e.duration ? Math.round(e.duration) : null,
                uploadDate: e.uploadDate || null,
                rumbleId,
                url: e.url,
                thumbnail: `/v1/providers/rumble/thumb/${rumbleId}`,
                video: true
              }
            })
            .filter((c) => RUMBLE_ID.test(c.rumbleId))
        } catch {
          candidates = []
        }
      }
      if (!candidates.length) {
        const res = await fetchBytes(url, {
          timeoutMs: ms,
          maxBytes: 4 * 1024 * 1024,
          headers: { accept: 'text/html' }
        })
        if (res.status < 200 || res.status >= 300)
          throw httpError(`Rumble answered ${res.status}`, res.status === 429 ? 429 : 502)
        candidates = parseRumbleSearchHtml(asUtf8(res.body), {
          limit: cap + 1,
          siteOrigin,
          thumbUrls
        })
      }
      lastError = null
    } catch (err) {
      lastError = String(err?.message || err).slice(0, 200)
      onchange?.()
      throw httpError(`Rumble search failed: ${lastError}`, Number(err?.status) || 502)
    }
    lastSearchAt = Date.now()
    lastResultCount = candidates.length
    onchange?.()
    return {
      candidates: candidates.slice(0, cap),
      cap: RUMBLE_SEARCH_CAP,
      truncated: candidates.length > cap
    }
  }

  function resolveItemUrl(item) {
    if (typeof item?.url === 'string' && /^https?:\/\//i.test(item.url.trim()))
      return item.url.trim()
    const rid = String(item?.rumbleId || '').trim()
    if (RUMBLE_ID.test(rid)) return `${siteOrigin.replace(/\/+$/, '')}/${rid.toLowerCase()}.html`
    return ''
  }

  async function mirror(payload = {}, ctx) {
    if (!canSave) throw base.unavailable()
    const audio = Boolean(payload.audio)
    const year = parseAlbumYear(payload.year)
    let rawItems
    let artist = ''
    let album = ''
    let title = ''
    let entryId = ''
    let folderName = ''

    if (audio) {
      if (Array.isArray(payload.tracks)) {
        artist = safeSegment(payload.artist, '').slice(0, 120)
        album = safeSegment(payload.album, '').slice(0, 120)
        if (!artist || !album) throw httpError('artist and album are required', 400)
        rawItems = payload.tracks
      } else {
        const rawTitle = safeSegment(payload.title, '').slice(0, 120)
        if (!rawTitle) throw httpError('title is required', 400)
        artist = safeSegment(payload.artist, 'Rumble').slice(0, 120)
        album = safeSegment(payload.album || rawTitle, rawTitle).slice(0, 120)
        rawItems = [{ title: rawTitle, url: payload.url, rumbleId: payload.rumbleId, track: 1 }]
      }
      if (rawItems.length > MAX_TRACKS)
        throw httpError(`An album takes at most ${MAX_TRACKS} tracks`, 400)
      entryId = rumbleRelease({ artist, album, year })
      title = `${artist} · ${album}`.slice(0, MAX_TITLE)
      folderName = albumFolderName(artist, album, year, 'Rumble')
    } else {
      rawItems =
        Array.isArray(payload.tracks) && payload.tracks.length
          ? payload.tracks
          : [{ title: payload.title, url: payload.url, rumbleId: payload.rumbleId }]
      const primaryTitle = safeSegment(payload.title || rawItems[0]?.title, '').slice(0, 120)
      if (!primaryTitle) throw httpError('title is required', 400)
      title = primaryTitle.slice(0, MAX_TITLE)
      const rid = String(payload.rumbleId || rawItems[0]?.rumbleId || '')
        .trim()
        .toLowerCase()
      entryId = RUMBLE_ID.test(rid)
        ? `rmb:${rid}`
        : `clip:${createHash('sha256')
            .update(resolveItemUrl(rawItems[0]) || title)
            .digest('hex')
            .slice(0, 12)}`
      folderName = `${safeSegment(primaryTitle, 'Video').slice(0, 128).trimEnd()} [Rumble]`
    }

    const items = []
    const numbers = new Set()
    for (const [i, t] of rawItems.entries()) {
      const url = resolveItemUrl(t)
      if (!url) throw httpError(`Item ${i + 1} has no valid URL or rumbleId`, 400)
      const itemTitle = safeSegment(t?.title || title, '').slice(0, 120)
      if (!itemTitle) throw httpError(`Item ${i + 1} has no title`, 400)
      const given = Math.trunc(Number(t?.track))
      const track = given >= 1 && given <= 999 ? given : i + 1
      if (audio) {
        if (numbers.has(track)) throw httpError(`Two tracks are numbered ${track}`, 400)
        numbers.add(track)
      }
      const rid = String(t?.rumbleId || '')
        .trim()
        .toLowerCase()
      items.push({ url, title: itemTitle, track, rumbleId: RUMBLE_ID.test(rid) ? rid : '' })
    }
    if (!items.length) throw httpError('At least one video is required', 400)

    const fileOf = (item, ext) =>
      audio ? trackFileName(item.track, item.title, ext) : safeSegment(item.title, 'Video') + ext
    const defaultExt = audio ? '.m4a' : '.mp4'
    const job = createQueuedJob({
      id: entryId,
      title,
      plugin: NAME,
      file: fileOf(items[0], defaultExt),
      fileCount: items.length,
      extra: { audio }
    })

    return base.enqueue(
      job,
      () =>
        runSaveJob({
          job,
          items,
          source: NAME,
          label: 'Rumble',
          workRoot: base.workRoot,
          stagingRoot,
          folderName,
          fileOf,
          defaultExt,
          mediaFileRe: MEDIA_FILE,
          download: (item, outDir, onProgress) =>
            downloadPage(item.url, outDir, { audio, controller: job.controller, onProgress }),
          pin: audio ? { release: entryId, title, artist } : null,
          sidecarOf: audio
            ? null
            : (item) =>
                JSON.stringify({
                  id: item.rumbleId ? `rmb:${item.rumbleId}` : entryId,
                  title: item.title
                }) + '\n',
          noun: 'items',
          saved: 'media',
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
      message: !available ? 'Rumble search needs the relay.' : lastError || '',
      canSave,
      configured: available,
      available,
      activeJobs: base.activeCount(),
      searchCap: RUMBLE_SEARCH_CAP,
      staging: stagingLabel,
      lastSearchAt,
      lastResultCount
    }
  }

  const thumbnail = createThumbFetcher({
    fetchBytes,
    fetchOpts: { timeoutMs: 8000, maxBytes: 512 * 1024 },
    resolveUrl: (rumbleId) => {
      const key = String(rumbleId || '').toLowerCase()
      const url = thumbUrls.get(key)
      return RUMBLE_ID.test(key) && url ? { key, url } : null
    }
  })

  return {
    name: NAME,
    description: 'Finds videos on Rumble and saves video or audio into the staging folder',
    async run(payload = {}, ctx) {
      if (!available) return { skipped: true, status: 'unavailable' }
      if (
        Array.isArray(payload?.tracks) ||
        typeof payload?.url === 'string' ||
        typeof payload?.rumbleId === 'string'
      )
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
