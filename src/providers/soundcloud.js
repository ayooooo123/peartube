// SoundCloud provider plugin for PearTube relays:
//   - Scrapes a public SoundCloud `client_id` from `https://soundcloud.com` and its `sndcdn.com/assets/*.js` bundles
//     through the relay's SSRF-guarded fetch, caches it in memory (re-scraping once on 401/403), and searches
//     `https://api-v2.soundcloud.com/search/tracks`
//   - Saves chosen tracks' audio via `ubit` (`downloadPage(..., { audio: true })`) into
//     `<staging>/<Artist> - <Album> (<Year>) [SoundCloud]/NN - Title.<ext>`, pinned to an `sc:` release, then scans
//   - Serves result thumbnails through the relay so the owner's browser never contacts SoundCloud's image host
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import b4a from 'b4a'
import { MAX_TITLE, MEDIA_FILE } from '../protocol.js'
import { albumKey } from '../tags.js'
import {
  SOUNDCLOUD_BITRATE,
  SOUNDCLOUD_SEARCH_CAP,
  TRACK_ID,
  extractClientId,
  extractScriptUrls,
  normalizeSoundcloudResults
} from './soundcloud-search.js'
export {
  SOUNDCLOUD_BITRATE,
  SOUNDCLOUD_SEARCH_CAP,
  normalizeSoundcloudResults
} from './soundcloud-search.js'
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

export const NAME = 'soundcloud'
const MAX_TRACKS = 100

// The `sc:` release an album saved from SoundCloud is pinned to: same hash recipe as `album:<hex>` and `yt:<hex>`.
export function soundcloudRelease({ artist, album, year }) {
  return `sc:${createHash('sha256')
    .update(albumKey({ albumArtist: artist, album, year }))
    .digest('hex')
    .slice(0, 20)}`
}

function asText(body) {
  if (typeof body === 'string') return body
  return body ? b4a.toString(body, 'utf8') : ''
}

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
  onchange: notify = null
}) {
  const canSearch = typeof searchTracks === 'function' || typeof fetchBytes === 'function'
  const canSave = typeof downloadPage === 'function'
  const available = canSearch && canSave
  const saveJobs = createSaveJobs({ onchange: notify, storage, name: NAME })
  const { publicJob, listJobs, getJob, cancelJob, changed: onchange } = saveJobs
  const thumbUrls = new Map()
  const thumbs = new Map()
  const workRoot = join(storage, 'soundcloud-work')
  // Whatever a killed relay left half-downloaded.
  if (canSave) removeScratch(workRoot, NAME)
  let closed = false
  let chain = Promise.resolve()
  let cachedClientId = null
  let lastSearchAt = null
  let lastResultCount = null
  let lastError = null

  const unavailable = () =>
    Object.assign(new Error('SoundCloud is not available on this device'), { status: 503 })

  async function scrapeClientId(timeoutMs) {
    const pageRes = await fetchBytes(siteBase, {
      timeoutMs,
      maxBytes: 4 * 1024 * 1024,
      headers: { accept: 'text/html' }
    })
    if (pageRes.status < 200 || pageRes.status >= 300) {
      throw Object.assign(new Error(`SoundCloud homepage answered ${pageRes.status}`), {
        status: 502
      })
    }
    const html = asText(pageRes.body)
    const inline = extractClientId(html)
    if (inline) return inline
    const scripts = extractScriptUrls(html, siteBase).slice(-8).reverse()
    for (const src of scripts) {
      try {
        const res = await fetchBytes(src, { timeoutMs, maxBytes: 6 * 1024 * 1024 })
        if (res.status !== 200) continue
        const found = extractClientId(asText(res.body))
        if (found) return found
      } catch {
        continue
      }
    }
    throw Object.assign(new Error('Could not find a SoundCloud client_id'), { status: 502 })
  }

  async function queryApi(q, limit, timeoutMs) {
    if (typeof searchTracks === 'function') return searchTracks({ query: q, limit, timeoutMs })
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!cachedClientId) cachedClientId = await scrapeClientId(timeoutMs)
      const url = `${apiBase.replace(/\/+$/, '')}/search/tracks?q=${encodeURIComponent(q)}&client_id=${encodeURIComponent(cachedClientId)}&limit=${limit}`
      const res = await fetchBytes(url, {
        timeoutMs,
        maxBytes: 2 * 1024 * 1024,
        headers: { accept: 'application/json' }
      })
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        cachedClientId = null
        continue
      }
      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(new Error(`SoundCloud API answered ${res.status}`), {
          status: res.status === 429 ? 429 : 502
        })
      }
      try {
        return JSON.parse(asText(res.body))
      } catch {
        throw Object.assign(new Error('SoundCloud returned invalid JSON'), { status: 502 })
      }
    }
    throw Object.assign(new Error('SoundCloud refused the client_id'), { status: 502 })
  }

  async function search({
    query,
    limit = SOUNDCLOUD_SEARCH_CAP,
    timeoutMs = searchTimeoutMs
  } = {}) {
    if (!canSearch) throw unavailable()
    const q = String(query || '')
      .trim()
      .slice(0, 200)
    if (!q) throw Object.assign(new Error('query is required'), { status: 400 })
    const cap = Math.max(
      1,
      Math.min(SOUNDCLOUD_SEARCH_CAP, Math.trunc(Number(limit)) || SOUNDCLOUD_SEARCH_CAP)
    )
    const ms = Math.max(1000, Math.min(45_000, Number(timeoutMs) || searchTimeoutMs))
    let candidates
    try {
      const data = await queryApi(q, cap + 1, ms)
      candidates = normalizeSoundcloudResults(data, cap + 1, thumbUrls)
      lastError = null
    } catch (err) {
      lastError = String(err?.message || err).slice(0, 200)
      onchange?.()
      throw Object.assign(new Error(`SoundCloud search failed: ${lastError}`), {
        status: Number(err?.status) || 502
      })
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

  // `resumed` (`{ jobId, created }`): a job that a restart runs again.
  async function mirror(payload = {}, ctx, resumed = null) {
    if (!canSave) throw unavailable()
    const isSingle = !Array.isArray(payload.tracks) && typeof payload.url === 'string'
    let artist
    let album
    let raw
    if (isSingle) {
      const singleTitle = safeSegment(payload.title, '').slice(0, 120)
      if (!singleTitle) throw Object.assign(new Error('title is required'), { status: 400 })
      artist = safeSegment(payload.artist, 'SoundCloud').slice(0, 120)
      album = safeSegment(payload.album || singleTitle, singleTitle).slice(0, 120)
      raw = [
        { trackId: payload.trackId || '', url: payload.url, title: singleTitle, track: 1, disc: 1 }
      ]
    } else {
      artist = safeSegment(payload.artist, '').slice(0, 120)
      album = safeSegment(payload.album, '').slice(0, 120)
      if (!artist || !album)
        throw Object.assign(new Error('artist and album are required'), { status: 400 })
      raw = Array.isArray(payload.tracks) ? payload.tracks : []
    }
    if (raw.length > MAX_TRACKS)
      throw Object.assign(new Error(`An album takes at most ${MAX_TRACKS} tracks`), { status: 400 })
    const yearMatch = /^(1[89]\d{2}|20\d{2})$/.exec(String(payload.year ?? '').trim())
    const year = yearMatch ? yearMatch[1] : ''
    const tracks = []
    const numbers = new Set()
    for (const [i, t] of raw.entries()) {
      const url = typeof t?.url === 'string' ? t.url.trim() : ''
      if (!/^https?:\/\//i.test(url))
        throw Object.assign(new Error(`Track ${i + 1} has no valid URL`), { status: 400 })
      const title = safeSegment(t.title, '').slice(0, 120)
      if (!title) throw Object.assign(new Error(`Track ${i + 1} has no title`), { status: 400 })
      const givenTrack = Math.trunc(Number(t.track))
      const track = givenTrack >= 1 && givenTrack <= 999 ? givenTrack : i + 1
      const givenDisc = Math.trunc(Number(t.disc))
      const disc = givenDisc >= 1 && givenDisc <= 99 ? givenDisc : 1
      const numKey = `${disc}:${track}`
      if (numbers.has(numKey))
        throw Object.assign(new Error(`Two tracks are numbered ${track}`), { status: 400 })
      numbers.add(numKey)
      tracks.push({ trackId: String(t.trackId || ''), url, title, track, disc })
    }
    if (!tracks.length)
      throw Object.assign(new Error('tracks must list at least one track'), { status: 400 })

    const release = soundcloudRelease({ artist, album, year })
    const albumTitle = `${artist} · ${album}`.slice(0, MAX_TITLE)
    const folderName = `${safeSegment(`${artist} - ${album}${year ? ` (${year})` : ''}`, 'Album')
      .slice(0, 128)
      .trimEnd()} [SoundCloud]`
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
      plugin: NAME,
      source: NAME,
      channel: true,
      private: false,
      status: 'queued',
      phase: 'queued',
      created: resumed?.created || Date.now(),
      peer: null,
      queuePlace: null,
      file: fileOf(tracks[0], '.mp3'),
      fileIndex: 1,
      fileCount: tracks.length,
      speed: 0,
      bytes: 0,
      total: null,
      error: null,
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
        const got = []
        let doneBytes = 0
        for (const [i, t] of tracks.entries()) {
          if (job.controller.aborted || closed) throw new Error('Cancelled')
          Object.assign(job, {
            status: 'transferring',
            phase: 'downloading',
            file: fileOf(t, '.mp3'),
            fileIndex: i + 1,
            speed: 0,
            progressAt: Date.now()
          })
          onchange?.()
          const outDir = join(workDir, String(i + 1))
          mkdirSync(outDir)
          try {
            const dl = await downloadPage(t.url, outDir, {
              audio: true,
              controller: job.controller,
              onProgress: downloadProgress(job, doneBytes, onchange)
            })
            const ext = extname(dl.path).toLowerCase()
            if (!MEDIA_FILE.test(`x${ext}`))
              throw new Error(
                `SoundCloud sent a file this relay does not import (${ext || 'no extension'})`
              )
            const size = statSync(dl.path).size
            if (!size) throw new Error('SoundCloud sent an empty file')
            got.push({ item: t, path: dl.path, ext })
            doneBytes += size
            job.bytes = doneBytes
          } catch (err) {
            if (job.controller.aborted || closed) throw new Error('Cancelled')
            const reason = String(err?.message || err).slice(0, 200)
            job.skipped.push({ track: t.track, title: t.title, error: reason })
          }
        }
        if (!got.length) {
          const first = job.skipped[0]
          throw Object.assign(
            new Error(
              tracks.length === 1
                ? `SoundCloud did not send “${first.title}”: ${first.error}`
                : `SoundCloud sent none of the ${tracks.length} tracks. First reason: ${first.error}`
            ),
            { status: 502 }
          )
        }
        if (job.skipped.length) job.note = skippedNote(job, tracks.length, 'tracks')
        const finalDir = join(stagingRoot, folderName)
        const placed = new Set()
        const place = () => {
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
        if (workDir) removeScratch(workDir, NAME)
      }
    }

    const result = chain.then(run)
    chain = result.catch(() => {})
    if (payload.wait === true) return result
    result.catch(() => {})
    return { queued: true, job: publicJob(job) }
  }

  function info() {
    const activeJobs = saveJobs.activeCount()
    return {
      status: !available ? 'unavailable' : 'ready',
      message: !available ? 'SoundCloud search needs the relay.' : lastError || '',
      canSave,
      configured: available,
      available,
      activeJobs,
      searchCap: SOUNDCLOUD_SEARCH_CAP,
      bitrate: SOUNDCLOUD_BITRATE,
      staging: stagingLabel,
      lastSearchAt,
      lastResultCount
    }
  }

  async function thumbnail(trackId) {
    const id = String(trackId || '')
    const artUrl = thumbUrls.get(id)
    if (!fetchBytes || !TRACK_ID.test(id) || !artUrl) return null
    if (!thumbs.has(id)) {
      const pending = fetchBytes(artUrl, { timeoutMs: 8000, maxBytes: 512 * 1024 }).then(
        (res) =>
          res.status === 200 &&
          res.body.byteLength &&
          /^image\/(jpeg|webp|png|gif)/i.test(String(res.headers['content-type'] || ''))
            ? { type: String(res.headers['content-type']).split(';')[0], bytes: res.body }
            : null,
        () => {
          if (thumbs.get(id) === pending) thumbs.delete(id)
          return null
        }
      )
      thumbs.set(id, pending)
      while (thumbs.size > 64) thumbs.delete(thumbs.keys().next().value)
    }
    return thumbs.get(id)
  }

  async function stop() {
    closed = true
    saveJobs.abortAll()
    await chain
  }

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
    listJobs,
    getJob,
    cancelJob,
    // Runs the jobs that the last close interrupted again (`createSaveJobs`).
    resumePersisted(ctx) {
      saveJobs.resume((request, resumed) => mirror(request, ctx, resumed))
    },
    thumbnail,
    status: info,
    info,
    close: stop,
    stop
  }
}
