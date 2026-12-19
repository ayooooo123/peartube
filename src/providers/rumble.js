// Rumble provider plugin for PearTube relays:
//   - Searches Rumble via `https://rumble.com/search/video?q=<query>` through the relay's SSRF-guarded fetch
//   - Parses video result cards (permalink, title, channel, duration, thumbnail URL cached internally)
//   - Saves chosen videos via `ubit` (`downloadPage`) into `<staging>/<Title> [Rumble]/`, or with `audio: true` into
//     `<staging>/<Artist> - <Album> [Rumble]/NN - Title.<ext>` pinned to an `rmb:` release, then triggers a scan
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import b4a from 'b4a'
import { MAX_TITLE, MEDIA_FILE } from '../protocol.js'
import { albumKey } from '../tags.js'
import { RUMBLE_SEARCH_CAP, parseRumbleSearchHtml } from './rumble-search.js'
export { RUMBLE_SEARCH_CAP, parseRumbleDuration, parseRumbleSearchHtml } from './rumble-search.js'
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

export const NAME = 'rumble'
const MAX_TRACKS = 100
const RUMBLE_ID = /^v[a-z0-9]{2,32}$/i

export function rumbleRelease({ artist, album, year }) {
  return `rmb:${createHash('sha256')
    .update(albumKey({ albumArtist: artist, album, year }))
    .digest('hex')
    .slice(0, 20)}`
}

function asText(body) {
  if (typeof body === 'string') return body
  return body ? b4a.toString(body, 'utf8') : ''
}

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
  onchange: notify = null
}) {
  const canSearch = typeof fetchBytes === 'function'
  const canSave = typeof downloadPage === 'function'
  const available = canSearch && canSave
  const saveJobs = createSaveJobs({ onchange: notify, storage, name: NAME })
  const { publicJob, listJobs, getJob, cancelJob, changed: onchange } = saveJobs
  const thumbUrls = new Map()
  const thumbs = new Map()
  const workRoot = join(storage, 'rumble-work')
  // Whatever a killed relay left half-downloaded.
  if (canSave) removeScratch(workRoot, NAME)
  let closed = false
  let chain = Promise.resolve()
  let lastSearchAt = null
  let lastResultCount = null
  let lastError = null

  const unavailable = () =>
    Object.assign(new Error('Rumble is not available on this device'), { status: 503 })

  async function search({ query, limit = RUMBLE_SEARCH_CAP, timeoutMs = searchTimeoutMs } = {}) {
    if (!canSearch) throw unavailable()
    const q = String(query || '')
      .trim()
      .slice(0, 200)
    if (!q) throw Object.assign(new Error('query is required'), { status: 400 })
    const cap = Math.max(
      1,
      Math.min(RUMBLE_SEARCH_CAP, Math.trunc(Number(limit)) || RUMBLE_SEARCH_CAP)
    )
    const ms = Math.max(1000, Math.min(45_000, Number(timeoutMs) || searchTimeoutMs))
    let candidates
    try {
      const sep = searchBase.includes('?') ? '&' : '?'
      const url = `${searchBase}${sep}q=${encodeURIComponent(q)}`
      // The relay's own TLS client is refused by Rumble's Cloudflare gate; ubit's is not.
      candidates = []
      if (typeof ubitInfo === 'function') {
        try {
          const m = await ubitInfo(url, { timeoutMs: ms })
          candidates = (Array.isArray(m?.entries) ? m.entries : [])
            .slice(0, cap + 1)
            .map((e) => {
              const rumbleId = String(e.id || '').toLowerCase()
              if (thumbUrls && e.thumbnail) thumbUrls.set(rumbleId, e.thumbnail)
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
        if (res.status < 200 || res.status >= 300) {
          throw Object.assign(new Error(`Rumble answered ${res.status}`), {
            status: res.status === 429 ? 429 : 502
          })
        }
        candidates = parseRumbleSearchHtml(asText(res.body), {
          limit: cap + 1,
          siteOrigin,
          thumbUrls
        })
      }
      lastError = null
    } catch (err) {
      lastError = String(err?.message || err).slice(0, 200)
      onchange?.()
      throw Object.assign(new Error(`Rumble search failed: ${lastError}`), {
        status: Number(err?.status) || 502
      })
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

  // `resumed` (`{ jobId, created }`): a job that a restart runs again.
  async function mirror(payload = {}, ctx, resumed = null) {
    if (!canSave) throw unavailable()
    const audio = Boolean(payload.audio)
    const yearMatch = /^(1[89]\d{2}|20\d{2})$/.exec(String(payload.year ?? '').trim())
    const year = yearMatch ? yearMatch[1] : ''
    let rawItems
    let artist = ''
    let album = ''
    let title = ''
    let entryId = ''
    let folderName = ''

    if (audio) {
      const hasTracks = Array.isArray(payload.tracks)
      if (hasTracks) {
        artist = safeSegment(payload.artist, '').slice(0, 120)
        album = safeSegment(payload.album, '').slice(0, 120)
        if (!artist || !album)
          throw Object.assign(new Error('artist and album are required'), { status: 400 })
        rawItems = payload.tracks
      } else {
        const rawTitle = safeSegment(payload.title, '').slice(0, 120)
        if (!rawTitle) throw Object.assign(new Error('title is required'), { status: 400 })
        artist = safeSegment(payload.artist, 'Rumble').slice(0, 120)
        album = safeSegment(payload.album || rawTitle, rawTitle).slice(0, 120)
        rawItems = [{ title: rawTitle, url: payload.url, rumbleId: payload.rumbleId, track: 1 }]
      }
      if (rawItems.length > MAX_TRACKS)
        throw Object.assign(new Error(`An album takes at most ${MAX_TRACKS} tracks`), {
          status: 400
        })
      entryId = rumbleRelease({ artist, album, year })
      title = `${artist} · ${album}`.slice(0, MAX_TITLE)
      folderName = `${safeSegment(`${artist} - ${album}${year ? ` (${year})` : ''}`, 'Album')
        .slice(0, 128)
        .trimEnd()} [Rumble]`
    } else {
      rawItems =
        Array.isArray(payload.tracks) && payload.tracks.length
          ? payload.tracks
          : [{ title: payload.title, url: payload.url, rumbleId: payload.rumbleId }]
      const primaryTitle = safeSegment(payload.title || rawItems[0]?.title, '').slice(0, 120)
      if (!primaryTitle) throw Object.assign(new Error('title is required'), { status: 400 })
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
      if (!url)
        throw Object.assign(new Error(`Item ${i + 1} has no valid URL or rumbleId`), {
          status: 400
        })
      const itemTitle = safeSegment(t?.title || title, '').slice(0, 120)
      if (!itemTitle) throw Object.assign(new Error(`Item ${i + 1} has no title`), { status: 400 })
      const given = Math.trunc(Number(t?.track))
      const track = given >= 1 && given <= 999 ? given : i + 1
      if (audio) {
        if (numbers.has(track))
          throw Object.assign(new Error(`Two tracks are numbered ${track}`), { status: 400 })
        numbers.add(track)
      }
      const rid = String(t?.rumbleId || '')
        .trim()
        .toLowerCase()
      items.push({ url, title: itemTitle, track, rumbleId: RUMBLE_ID.test(rid) ? rid : '' })
    }
    if (!items.length)
      throw Object.assign(new Error('At least one video is required'), { status: 400 })

    const fileOf = (item, ext) =>
      audio
        ? safeSegment(
            `${String(item.track).padStart(2, '0')} - ${item.title}`,
            String(item.track).padStart(2, '0')
          ) + ext
        : safeSegment(item.title, 'Video') + ext
    const defaultExt = audio ? '.m4a' : '.mp4'
    const jobId = resumed?.jobId || randomUUID()
    const job = {
      jobId,
      id: entryId,
      title,
      plugin: NAME,
      source: NAME,
      audio,
      channel: true,
      private: false,
      status: 'queued',
      phase: 'queued',
      created: resumed?.created || Date.now(),
      peer: null,
      queuePlace: null,
      file: fileOf(items[0], defaultExt),
      fileIndex: 1,
      fileCount: items.length,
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
        for (const [i, item] of items.entries()) {
          if (job.controller.aborted || closed) throw new Error('Cancelled')
          Object.assign(job, {
            status: 'transferring',
            phase: 'downloading',
            file: fileOf(item, defaultExt),
            fileIndex: i + 1,
            speed: 0,
            progressAt: Date.now()
          })
          onchange?.()
          const outDir = join(workDir, String(i + 1))
          mkdirSync(outDir)
          try {
            const dl = await downloadPage(item.url, outDir, {
              audio,
              controller: job.controller,
              onProgress: downloadProgress(job, doneBytes, onchange)
            })
            const ext = extname(dl.path).toLowerCase()
            if (!MEDIA_FILE.test(`x${ext}`))
              throw new Error(
                `Rumble sent a file this relay does not import (${ext || 'no extension'})`
              )
            const size = statSync(dl.path).size
            if (!size) throw new Error('Rumble sent an empty file')
            got.push({ item, path: dl.path, ext })
            doneBytes += size
            job.bytes = doneBytes
          } catch (err) {
            if (job.controller.aborted || closed) throw new Error('Cancelled')
            const reason = String(err?.message || err).slice(0, 200)
            job.skipped.push({ track: item.track, title: item.title, error: reason })
          }
        }
        if (!got.length) {
          const first = job.skipped[0]
          throw Object.assign(
            new Error(
              items.length === 1
                ? `Rumble did not send “${first.title}”: ${first.error}`
                : `Rumble sent none of the ${items.length} items. First reason: ${first.error}`
            ),
            { status: 502 }
          )
        }
        if (job.skipped.length) job.note = skippedNote(job, items.length, 'items')
        const finalDir = join(stagingRoot, folderName)
        const placed = new Set()
        const place = () => {
          // Audio is an album, pinned to its release. A video is one file, with its id in a `<file>.json` sidecar.
          const pin = audio ? { release: entryId, title, artist } : null
          const sidecarOf = (item) =>
            JSON.stringify({
              id: item.rumbleId ? `rmb:${item.rumbleId}` : entryId,
              title: item.title
            }) + '\n'
          const files = got.map((g) => ({
            path: g.path,
            name: fileOf(g.item, g.ext),
            sidecar: audio ? null : sidecarOf(g.item)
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
        const count = items.length
        return finishSave({
          job,
          scan,
          placed,
          folderName,
          got,
          fileOf,
          doneBytes,
          count,
          noun: 'items',
          saved: 'media',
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
      message: !available ? 'Rumble search needs the relay.' : lastError || '',
      canSave,
      configured: available,
      available,
      activeJobs,
      searchCap: RUMBLE_SEARCH_CAP,
      staging: stagingLabel,
      lastSearchAt,
      lastResultCount
    }
  }

  async function thumbnail(rumbleId) {
    const id = String(rumbleId || '').toLowerCase()
    const thumbUrl = thumbUrls.get(id)
    if (!fetchBytes || !RUMBLE_ID.test(id) || !thumbUrl) return null
    if (!thumbs.has(id)) {
      const pending = fetchBytes(thumbUrl, { timeoutMs: 8000, maxBytes: 512 * 1024 }).then(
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
