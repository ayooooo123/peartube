// YouTube provider plugin for PearTube relays:
//   - Searches YouTube through `ubit` (`info ytsearch:<query>`), one page, no account, no cookies
//   - Saves chosen videos' audio as the tracks of an album the caller names, into
//     `<staging>/<Artist> - <Album> (<Year>) [YouTube]/NN - Title.m4a`, pinned to a `yt:` release, then triggers a scan
//   - Every copy is lossy (AAC about 128 kbps, stream-copied, never re-wrapped): rows say so, and the `yt:` id keeps a
//     saved album from answering for an `mb:`/`discogs:`/`album:` release
//   - Jobs use the Soulseek provider's shape (`/v1/jobs`), without a peer, a queue place or a total size
// `info` and `download` are the relay's `ubitInfo` and `downloadPage` (src/identify.js), passed in: a host without
// them (the apps' worklet cannot run ubit) reports `unavailable`.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { MAX_TITLE, MEDIA_FILE } from '../protocol.js'
import { albumKey } from '../tags.js'
import {
  createSaveJobs,
  downloadProgress,
  failSave,
  finishSave,
  placeFiles,
  removeScratch,
  skippedNote
} from './save-jobs.js'
import { safeSegment } from './staging.js'

// One page of results is all `ubit` returns.
export const YOUTUBE_SEARCH_CAP = 20
// Nominal rate of the AAC stream `ubit get -a` copies (itag 140; measured 129.5 kbps).
export const YOUTUBE_BITRATE = 128
const MAX_TRACKS = 100
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
// Empty answers in a row before the provider says the extractor may be out of date: when YouTube changes its result
// layout, `ubit` finds nothing and that cannot be told from a query with no results.
const EMPTY_STREAK = 3
// YouTube's refusal of a whole network exit. Its age gate ("Sign in to confirm your age") is one video's refusal
// and must not match.
const BOT_CHECK = /not a bot/i

// The `yt:` release an album saved from YouTube is pinned to: the same hash the importer gives an untagged folder as
// `album:<hex>`, so the two name one album without sharing an id.
export function youtubeRelease({ artist, album, year }) {
  return `yt:${createHash('sha256')
    .update(albumKey({ albumArtist: artist, album, year }))
    .digest('hex')
    .slice(0, 20)}`
}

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
      // `ubit` gives no uploader for search results today, so this is null until it does.
      channel:
        String(e.author || e.channel || e.uploader || '')
          .trim()
          .slice(0, 120) || null,
      // Served by this relay (`thumbnail()` below), so the owner's browser never contacts YouTube's image host.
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
  // `(place, ctx, { cancelled }) => scan result`: the host runs `place` once no other import holds the folder and
  // imports in the same step. Without it (a bare plugin) the files are only placed.
  placeAndScan = null,
  info: ubitInfo = null,
  download: downloadPage = null,
  // `(url) => Promise<{ status, headers, body: bytes }>`: the relay's guarded fetch, for result pictures.
  fetchBytes = null,
  searchTimeoutMs = 20_000,
  onchange: notify = null
}) {
  const available = typeof ubitInfo === 'function' && typeof downloadPage === 'function'
  const saveJobs = createSaveJobs({ onchange: notify, storage, name: 'youtube' })
  const { publicJob, listJobs, getJob, cancelJob, changed: onchange } = saveJobs
  const workRoot = join(storage, 'youtube-work')
  // Whatever a killed relay left half-downloaded.
  if (available) removeScratch(workRoot, 'youtube')
  let closed = false
  // `ubit` holds one connection at a time, so saves run one after another across jobs.
  let chain = Promise.resolve()
  let lastSearchAt = null
  let lastResultCount = null
  let emptyStreak = 0
  let lastError = null
  // YouTube's bot check refuses every download from a network exit it distrusts (hosting ranges, some VPNs) while
  // search keeps working. It is the network's state, not one video's: set by a refused save, cleared by a saved one.
  let savesBlocked = false

  const unavailable = () =>
    Object.assign(new Error('YouTube is not available on this device'), { status: 503 })

  async function search({ query, limit = YOUTUBE_SEARCH_CAP, timeoutMs = searchTimeoutMs } = {}) {
    if (!available) throw unavailable()
    const q = String(query || '')
      .trim()
      .slice(0, 200)
    if (!q) throw Object.assign(new Error('query is required'), { status: 400 })
    const cap = Math.max(
      1,
      Math.min(YOUTUBE_SEARCH_CAP, Math.trunc(Number(limit)) || YOUTUBE_SEARCH_CAP)
    )
    let candidates
    try {
      // One row past the cap, to know whether rows were left out.
      candidates = normalizeYoutubeResults(
        await ubitInfo(`ytsearch:${q}`, {
          timeoutMs: Math.max(1000, Math.min(45_000, Number(timeoutMs) || searchTimeoutMs))
        }),
        cap + 1
      )
      lastError = null
    } catch (err) {
      if (!/no youtube results/i.test(String(err?.message))) {
        lastError = String(err?.message || err).slice(0, 200)
        onchange?.()
        throw Object.assign(new Error(`YouTube search failed: ${lastError}`), {
          status: Number(err?.status) || 502
        })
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

  // Artist and album come from the caller: a video title is not album metadata, and guessing it here would file
  // albums under whatever an uploader typed. `resumed` (`{ jobId, created }`): a job that a restart runs again.
  async function mirror(payload = {}, ctx, resumed = null) {
    if (!available) throw unavailable()
    const artist = safeSegment(payload.artist, '').slice(0, 120)
    const album = safeSegment(payload.album, '').slice(0, 120)
    if (!artist || !album)
      throw Object.assign(new Error('artist and album are required'), { status: 400 })
    const yearMatch = /^(1[89]\d{2}|20\d{2})$/.exec(String(payload.year ?? '').trim())
    const year = yearMatch ? yearMatch[1] : ''
    const raw = Array.isArray(payload.tracks) ? payload.tracks : []
    if (raw.length > MAX_TRACKS)
      throw Object.assign(new Error(`An album takes at most ${MAX_TRACKS} tracks`), { status: 400 })
    const tracks = []
    const numbers = new Set()
    for (const [i, t] of raw.entries()) {
      const videoId = String(t?.videoId || '')
      if (!VIDEO_ID.test(videoId))
        throw Object.assign(new Error(`Track ${i + 1} has no valid video id`), { status: 400 })
      const title = safeSegment(t.title, '').slice(0, 120)
      if (!title) throw Object.assign(new Error(`Track ${i + 1} has no title`), { status: 400 })
      const given = Math.trunc(Number(t.track))
      const track = given >= 1 && given <= 999 ? given : i + 1
      if (numbers.has(track))
        throw Object.assign(new Error(`Two tracks are numbered ${track}`), { status: 400 })
      numbers.add(track)
      tracks.push({ videoId, title, track })
    }
    if (!tracks.length)
      throw Object.assign(new Error('tracks must list at least one video'), { status: 400 })

    const release = youtubeRelease({ artist, album, year })
    const albumTitle = `${artist} · ${album}`.slice(0, MAX_TITLE)
    // Its own folder, never the one a lossless copy of the same album sits in: the pin would re-file those tracks
    // under `yt:`. The name is cut before the marker, so a long one cannot lose it and land on the other folder.
    const folderName = `${safeSegment(`${artist} - ${album}${year ? ` (${year})` : ''}`, 'Album')
      .slice(0, 128)
      .trimEnd()} [YouTube]`
    const fileOf = (t, ext) =>
      safeSegment(
        `${String(t.track).padStart(2, '0')} - ${t.title}`,
        String(t.track).padStart(2, '0')
      ) + ext
    const jobId = resumed?.jobId || randomUUID()
    const job = {
      jobId,
      id: release,
      title: albumTitle,
      plugin: 'youtube',
      source: 'youtube',
      channel: true,
      private: false,
      // 'queued' (behind another save) | 'transferring' | 'announcing' | 'done' | 'failed' | 'cancelled'
      status: 'queued',
      phase: 'queued',
      created: resumed?.created || Date.now(),
      peer: null,
      queuePlace: null,
      file: fileOf(tracks[0], '.m4a'),
      fileIndex: 1,
      fileCount: tracks.length,
      speed: 0,
      bytes: 0,
      // YouTube does not state a size before the download, so there is never a percentage for the album.
      total: null,
      error: null,
      // Tracks that could not be saved while the rest of the album was: `[{ track, title, error }]`.
      skipped: [],
      note: null,
      progressAt: Date.now(),
      controller: { aborted: false, onabort: null }
    }
    saveJobs.add(job, payload)

    const run = async () => {
      let workDir = null
      try {
        if (job.controller.aborted || closed) throw new Error('Cancelled')
        mkdirSync(workRoot, { recursive: true })
        workDir = mkdtempSync(join(workRoot, 'job-'))
        // Tracks wait in the work folder until the last one is in: a cancelled save leaves nothing to import.
        const got = []
        let doneBytes = 0
        let refused = null
        for (const [i, t] of tracks.entries()) {
          if (job.controller.aborted || closed) throw new Error('Cancelled')
          if (refused) {
            // Every other track would be refused the same way; asking again only deepens the block.
            job.skipped.push({ track: t.track, title: t.title, error: refused })
            continue
          }
          Object.assign(job, {
            status: 'transferring',
            phase: 'downloading',
            file: fileOf(t, '.m4a'),
            fileIndex: i + 1,
            speed: 0,
            progressAt: Date.now()
          })
          onchange?.()
          const outDir = join(workDir, String(i + 1))
          mkdirSync(outDir)
          try {
            const dl = await downloadPage(`https://www.youtube.com/watch?v=${t.videoId}`, outDir, {
              audio: true,
              controller: job.controller,
              onProgress: downloadProgress(job, doneBytes, onchange)
            })
            const ext = extname(dl.path).toLowerCase()
            if (!MEDIA_FILE.test(`x${ext}`))
              throw new Error(
                `YouTube sent a file this relay does not import (${ext || 'no extension'})`
              )
            const size = statSync(dl.path).size
            if (!size) throw new Error('YouTube sent an empty file')
            got.push({ item: t, path: dl.path, ext })
            doneBytes += size
            job.bytes = doneBytes
            savesBlocked = false
          } catch (err) {
            if (job.controller.aborted || closed) throw new Error('Cancelled')
            const reason = String(err?.message || err).slice(0, 200)
            if (BOT_CHECK.test(reason)) {
              savesBlocked = true
              refused = 'YouTube is refusing downloads from this network'
            }
            // One video YouTube will not hand over (removed, age-gated, blocked here) does not lose the album.
            job.skipped.push({ track: t.track, title: t.title, error: refused || reason })
          }
        }
        if (!got.length) {
          const first = job.skipped[0]
          throw refused
            ? Object.assign(
                new Error(
                  "YouTube is refusing downloads from this relay's network (its bot check). Search still works; saving needs another network."
                ),
                { status: 503 }
              )
            : Object.assign(
                new Error(
                  tracks.length === 1
                    ? `YouTube did not send “${first.title}”: ${first.error}`
                    : `YouTube sent none of the ${tracks.length} tracks. First reason: ${first.error}`
                ),
                { status: 502 }
              )
        }
        if (job.skipped.length) job.note = skippedNote(job, tracks.length, 'tracks')
        const finalDir = join(stagingRoot, folderName)
        const placed = new Set()
        // Runs only once no other import holds the folder (`placeAndScan`), in one step with this album's own
        // import: until then nothing is in the import folder, so a save that is cancelled or gives up while it waits
        // leaves nothing for a later scan to add.
        const place = () => {
          // Only a folder this album's own pin already names, or an empty one, is taken.
          const pin = { release, title: albumTitle, artist }
          const files = got.map((g) => ({
            path: g.path,
            name: fileOf(g.item, g.ext),
            sidecar: null
          }))
          // Saved before the first file moves: a restart never runs a job again that may have placed files. A failed
          // save fails the job here, before any move.
          saveJobs.beforePlacing(job)
          notify?.()
          placeFiles({ finalDir, folderName, pin, files, placed })
        }
        // 'waiting' (for another import to finish; Cancel still works) then 'importing' (this album's own files).
        Object.assign(job, {
          status: 'announcing',
          phase: 'waiting',
          speed: 0,
          progressAt: Date.now()
        })
        onchange?.()
        let scan = { scanned: 0, ingested: 0, items: [] }
        if (placeAndScan)
          scan = await placeAndScan(place, ctx, {
            cancelled: () => closed || job.controller.aborted
          })
        else place()
        const count = tracks.length
        return finishSave({
          job,
          scan,
          placed,
          folderName,
          got,
          fileOf,
          doneBytes,
          count,
          noun: 'tracks',
          onchange
        })
      } catch (err) {
        throw failSave(job, err, job.controller.aborted || closed, onchange)
      } finally {
        if (workDir) removeScratch(workDir, 'youtube')
      }
    }

    const result = chain.then(run)
    chain = result.catch(() => {})
    if (payload.wait === true) return result
    result.catch(() => {})
    return { queued: true, job: publicJob(job) }
  }

  function info() {
    const degraded = savesBlocked || emptyStreak >= EMPTY_STREAK
    const activeJobs = saveJobs.activeCount()
    return {
      status: !available ? 'unavailable' : degraded ? 'degraded' : 'ready',
      message: !available
        ? 'YouTube search needs the relay.'
        : savesBlocked
          ? 'YouTube is refusing downloads from this network. Search still works.'
          : degraded
            ? `YouTube search returned nothing ${emptyStreak} times; it may be out of date.`
            : lastError || '',
      // false = a save was refused by YouTube's bot check on this network and none has worked since.
      canSave: available && !savesBlocked,
      configured: available,
      available,
      activeJobs,
      searchCap: YOUTUBE_SEARCH_CAP,
      bitrate: YOUTUBE_BITRATE,
      staging: stagingLabel,
      lastSearchAt,
      lastResultCount,
      emptyStreak
    }
  }

  // A result's picture, fetched by the relay so the owner's browser never contacts YouTube's image host. A few are
  // kept in memory; null when there is none.
  const thumbs = new Map()
  async function thumbnail(videoId) {
    if (!fetchBytes || !VIDEO_ID.test(String(videoId))) return null
    if (!thumbs.has(videoId)) {
      const pending = fetchBytes(`https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`).then(
        (res) =>
          res.status === 200 &&
          res.body.byteLength &&
          /^image\/(jpeg|webp|png)$/.test(String(res.headers['content-type'] || ''))
            ? { type: res.headers['content-type'], bytes: res.body }
            : null,
        // A failed request is not "no picture": forget it, so the next look asks again.
        () => {
          if (thumbs.get(videoId) === pending) thumbs.delete(videoId)
          return null
        }
      )
      thumbs.set(videoId, pending)
      while (thumbs.size > 64) thumbs.delete(thumbs.keys().next().value)
    }
    return thumbs.get(videoId)
  }

  async function stop() {
    closed = true
    saveJobs.abortAll()
    // Each job above ends at its next step (a killed download, the wait's next check), so this is short; it keeps
    // a job from writing after the host has closed.
    await chain
  }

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
    listJobs,
    getJob,
    cancelJob,
    // Runs the jobs that the last close interrupted again (`createSaveJobs`).
    resumePersisted(ctx) {
      saveJobs.resume((request, resumed) => mirror(request, ctx, resumed))
    },
    thumbnail,
    stop,
    info
  }
}
