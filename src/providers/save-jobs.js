import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { basename, extname, join } from 'node:path'
import b4a from 'b4a'
import { logger } from '#logger'
import { albumKey } from '../tags.js'
import { ALBUM_PIN, freePaths, noteMirrored, pinnedRelease, safeSegment } from './staging.js'

export const httpError = (message, status) => Object.assign(new Error(message), { status })

export function asUtf8(body) {
  if (typeof body === 'string') return body
  return body ? b4a.toString(body, 'utf8') : ''
}

export function providerRelease(prefix, { artist, album, year }) {
  return `${prefix}:${createHash('sha256')
    .update(albumKey({ albumArtist: artist, album, year }))
    .digest('hex')
    .slice(0, 20)}`
}

export function parseSearchArgs({ query, limit, timeoutMs } = {}, maxCap, defaultTimeoutMs) {
  const q = String(query || '')
    .trim()
    .slice(0, 200)
  if (!q) throw httpError('query is required', 400)
  const cap = Math.max(1, Math.min(maxCap, Math.trunc(Number(limit)) || maxCap))
  const ms = Math.max(1000, Math.min(45_000, Number(timeoutMs) || defaultTimeoutMs))
  return { q, cap, ms }
}

export function parseAlbumYear(raw) {
  const m = /^(1[89]\d{2}|20\d{2})$/.exec(String(raw ?? '').trim())
  return m ? m[1] : ''
}

export function albumFolderName(artist, album, year, tag) {
  return `${safeSegment(`${artist} - ${album}${year ? ` (${year})` : ''}`, 'Album')
    .slice(0, 128)
    .trimEnd()} [${tag}]`
}

export function trackFileName(track, title, ext) {
  const n = String(track).padStart(2, '0')
  return safeSegment(`${n} - ${title}`, n) + ext
}

export function createThumbFetcher({
  fetchBytes,
  resolveUrl,
  fetchOpts = undefined,
  contentTypeRe = /^image\/(jpeg|webp|png|gif)/i,
  splitContentType = true
}) {
  const thumbs = new Map()
  return async function thumbnail(rawId) {
    const resolved = resolveUrl(rawId)
    if (!fetchBytes || !resolved) return null
    const { key, url } = resolved
    if (!thumbs.has(key)) {
      const pending = (fetchOpts ? fetchBytes(url, fetchOpts) : fetchBytes(url)).then(
        (res) => {
          const ct = String(res.headers['content-type'] || '')
          if (res.status !== 200 || !res.body.byteLength || !contentTypeRe.test(ct)) return null
          const type = splitContentType ? ct.split(';')[0] : res.headers['content-type']
          return { type, bytes: res.body }
        },
        () => {
          if (thumbs.get(key) === pending) thumbs.delete(key)
          return null
        }
      )
      thumbs.set(key, pending)
      while (thumbs.size > 64) thumbs.delete(thumbs.keys().next().value)
    }
    return thumbs.get(key)
  }
}

export function createQueuedJob({ id, title, plugin, file, fileCount, extra = null }) {
  const now = Date.now()
  return {
    jobId: randomUUID(),
    id,
    title,
    plugin,
    source: plugin,
    ...extra,
    channel: true,
    private: false,
    status: 'queued',
    phase: 'queued',
    created: now,
    peer: null,
    queuePlace: null,
    file,
    fileIndex: 1,
    fileCount,
    speed: 0,
    bytes: 0,
    total: null,
    error: null,
    skipped: [],
    note: null,
    progressAt: now,
    controller: { aborted: false, onabort: null }
  }
}

export function createProviderBase({ name, label, storage, canSave, onchange }) {
  const saveJobs = createSaveJobs({ onchange })
  const workRoot = join(storage, `${name}-work`)
  if (canSave) removeScratch(workRoot, name)
  let closed = false
  let chain = Promise.resolve()

  return {
    saveJobs,
    ...saveJobs,
    workRoot,
    isClosed: () => closed,
    unavailable: () => httpError(`${label} is not available on this device`, 503),
    enqueue(job, run, wait) {
      saveJobs.add(job)
      const result = chain.then(run)
      chain = result.catch((err) => {
        logger.debug(`${name}: queued save ended:`, err?.message || err)
      })
      if (wait === true) return result
      result.catch((err) => {
        logger.debug(`${name}: async save rejected:`, err?.message || err)
      })
      return { queued: true, job: saveJobs.publicJob(job) }
    },
    async stop() {
      closed = true
      saveJobs.abortAll()
      await chain
    }
  }
}

export function removeScratch(dir, source) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    logger.warn(`${source}: could not remove the scratch folder ${dir}:`, err?.message || err)
  }
}

const cancellable = (j) =>
  j.status === 'queued' ||
  j.status === 'transferring' ||
  (j.status === 'announcing' && j.phase === 'waiting')

export function createSaveJobs({ onchange }) {
  const jobs = new Map()

  const publicJob = ({ controller: _c, progressAt, ...rest }) => ({
    ...rest,
    idleMs:
      rest.status === 'queued' || rest.status === 'transferring' ? Date.now() - progressAt : null
  })

  function add(job) {
    if (jobs.size > 48) {
      for (const [id, j] of jobs) {
        if (j.status === 'done' || j.status === 'failed' || j.status === 'cancelled') {
          jobs.delete(id)
          if (jobs.size <= 32) break
        }
      }
    }
    jobs.set(job.jobId, job)
    onchange?.()
  }

  function getJob(jobId) {
    const j = jobs.get(jobId)
    return j ? publicJob(j) : null
  }

  function cancelJob(jobId) {
    const j = jobs.get(jobId)
    if (!j) return null
    if (cancellable(j)) {
      j.controller.aborted = true
      j.controller.onabort?.()
      j.status = 'cancelled'
      j.phase = 'cancelled'
      onchange?.()
      return publicJob(j)
    }
    if (j.status !== 'announcing') {
      jobs.delete(jobId)
      onchange?.()
      return { ...publicJob(j), status: 'removed' }
    }
    return publicJob(j)
  }

  function abortAll() {
    for (const j of jobs.values()) {
      if (cancellable(j)) {
        j.controller.aborted = true
        j.controller.onabort?.()
        if (j.status === 'announcing') Object.assign(j, { status: 'cancelled', phase: 'cancelled' })
      }
    }
  }

  function activeCount() {
    let n = 0
    for (const j of jobs.values())
      if (j.status === 'queued' || j.status === 'transferring' || j.status === 'announcing') n++
    return n
  }

  const listJobs = () => [...jobs.values()].map(publicJob)

  return { publicJob, add, listJobs, getJob, cancelJob, abortAll, activeCount }
}

export function downloadProgress(job, doneBytes, onchange) {
  let rateAt = Date.now()
  let rateBytes = 0
  return ({ bytes }) => {
    const now = Date.now()
    if (doneBytes + bytes > job.bytes) job.progressAt = now
    job.bytes = Math.max(job.bytes, doneBytes + bytes)
    if (now - rateAt >= 1000) {
      const rate = (bytes - rateBytes) / ((now - rateAt) / 1000)
      job.speed = Math.max(0, Math.round(job.speed ? job.speed * 0.5 + rate * 0.5 : rate))
      rateAt = now
      rateBytes = bytes
      onchange?.()
    }
  }
}

export function skippedNote(job, count, noun) {
  const list = job.skipped.map((s) => `${s.title} (${s.error})`).join('; ')
  return `${job.skipped.length} of ${count} ${noun} not saved: ${list}`.slice(0, 600)
}

export function placeFiles({ finalDir, folderName, pin, files, placed }) {
  if (pin) {
    let pinned
    try {
      pinned = pinnedRelease(finalDir)
    } catch (err) {
      throw Object.assign(
        new Error(`The folder “${folderName}” holds an album pin that cannot be read`),
        { status: 409, cause: err }
      )
    }
    let held = []
    try {
      held = readdirSync(finalDir).filter((n) => !/^[.@]/.test(n))
    } catch {
      held = []
    }
    if (pinned ? pinned !== pin.release : held.length)
      throw httpError(`The folder “${folderName}” already holds other files`, 409)
  }
  const dsts = freePaths(
    finalDir,
    files.map((f) => f.name)
  )
  mkdirSync(finalDir, { recursive: true })
  if (pin) writeFileSync(join(finalDir, ALBUM_PIN), JSON.stringify(pin) + '\n')
  try {
    for (const [i, f] of files.entries()) {
      try {
        renameSync(f.path, dsts[i])
      } catch {
        copyFileSync(f.path, dsts[i])
      }
      placed.add(basename(dsts[i]))
      if (f.sidecar) writeFileSync(`${dsts[i]}.json`, f.sidecar)
    }
  } finally {
    if (placed.size) noteMirrored(finalDir, placed)
  }
}

export function finishSave({
  job,
  scan,
  placed,
  folderName,
  got,
  fileOf,
  doneBytes,
  count,
  noun,
  saved = noun,
  onchange
}) {
  const relOf = (name) => `${folderName}/${name}`
  const mine = (f) => placed.has(f.file) && f.rel === relOf(f.file)
  const skip = (f, error) => {
    const g = got.find((x) => fileOf(x.item, x.ext) === f.file)
    job.skipped.push({
      track: g?.item.track ?? null,
      title: g?.item.title || f.file,
      error: `Not imported: ${String(error).slice(0, 160)}`
    })
  }
  const refused = (scan?.failed || []).filter(mine)
  for (const f of refused) skip(f, f.error)
  const pending = (scan?.late || []).filter(mine)
  const recorded = scan?.recorded
  const wrote = new Map((scan?.items || []).filter(mine).map((it) => [it.file, it.sha256]))
  const shaOf = (name) => wrote.get(name) ?? recorded?.(relOf(name)) ?? null
  const open = new Set([...refused, ...pending].map((f) => f.file))
  const missed = recorded ? [...placed].filter((n) => !open.has(n) && !shaOf(n)) : []
  const notReached = 'The import did not add this file. The next import adds it.'
  for (const file of missed) skip({ file }, notReached)
  let imported = placed.size - refused.length - missed.length
  if (!imported)
    throw httpError(
      `The relay could not import the saved ${saved}: ${refused[0]?.error ?? notReached}`,
      500
    )
  const items = scan?.items || []
  let left = pending.length
  const show = () => {
    const notes = job.skipped.length ? [skippedNote(job, count, noun)] : []
    if (left) notes.push(`${left} of ${count} ${noun} are still being added to the library.`)
    if (notes.length) job.note = notes.join(' ').slice(0, 600)
    else delete job.note
    Object.assign(
      job,
      left ? { status: 'announcing', phase: 'importing' } : { status: 'done', phase: 'done' }
    )
  }
  Object.assign(job, {
    size: doneBytes,
    bytes: doneBytes,
    total: doneBytes,
    sha256s: [...placed].map(shaOf).filter(Boolean)
  })
  show()
  for (const f of pending)
    f.written.then((op) => {
      left--
      if (op) job.sha256s.push(op.sha256)
      else {
        skip(f, 'Adding to the library failed.')
        imported--
      }
      show()
      if (!imported)
        failSave(
          job,
          new Error(`The relay could not import the saved ${saved}: Adding to the library failed.`),
          false,
          null
        )
      onchange?.()
    })
  onchange?.()
  return {
    jobId: job.jobId,
    id: job.id,
    folder: folderName,
    files: imported,
    bytes: doneBytes,
    ingested: scan?.ingested || 0,
    pending: pending.length,
    items,
    skipped: job.skipped
  }
}

export function failSave(job, err, cancelled, onchange) {
  if (cancelled) {
    job.status = 'cancelled'
    job.phase = 'cancelled'
  } else {
    job.status = 'failed'
    job.phase = 'failed'
    job.error = String(err?.message || err).slice(0, 300)
  }
  job.speed = 0
  onchange?.()
  return httpError(job.error || 'Cancelled', err?.status || 502)
}

export async function runSaveJob({
  job,
  items,
  source,
  label,
  workRoot,
  stagingRoot,
  folderName,
  fileOf,
  defaultExt,
  mediaFileRe,
  download,
  pin = null,
  sidecarOf = null,
  noun = 'tracks',
  saved = noun,
  ctx,
  placeAndScan,
  isClosed,
  onchange,
  shouldSkipItem = null,
  onDownloadOk = null,
  onDownloadError = null,
  allFailedError = null
}) {
  let workDir = null
  try {
    if (job.controller.aborted || isClosed()) throw new Error('Cancelled')
    mkdirSync(workRoot, { recursive: true })
    workDir = mkdtempSync(join(workRoot, 'job-'))
    const got = []
    let doneBytes = 0
    for (const [i, item] of items.entries()) {
      if (job.controller.aborted || isClosed()) throw new Error('Cancelled')
      const skipReason = shouldSkipItem?.(item)
      if (skipReason) {
        job.skipped.push({ track: item.track, title: item.title, error: skipReason })
        continue
      }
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
        const dl = await download(item, outDir, downloadProgress(job, doneBytes, onchange))
        const ext = extname(dl.path).toLowerCase()
        if (!mediaFileRe.test(`x${ext}`))
          throw new Error(
            `${label} sent a file this relay does not import (${ext || 'no extension'})`
          )
        const size = statSync(dl.path).size
        if (!size) throw new Error(`${label} sent an empty file`)
        got.push({ item, path: dl.path, ext })
        doneBytes += size
        job.bytes = doneBytes
        onDownloadOk?.()
      } catch (err) {
        if (job.controller.aborted || isClosed()) throw new Error('Cancelled')
        const rawReason = String(err?.message || err).slice(0, 200)
        const reason = onDownloadError ? onDownloadError(rawReason) : rawReason
        job.skipped.push({ track: item.track, title: item.title, error: reason })
      }
    }
    if (!got.length) {
      const first = job.skipped[0]
      const custom = allFailedError?.(first)
      if (custom) throw custom
      throw httpError(
        items.length === 1
          ? `${label} did not send “${first.title}”: ${first.error}`
          : `${label} sent none of the ${items.length} ${noun}. First reason: ${first.error}`,
        502
      )
    }
    if (job.skipped.length) job.note = skippedNote(job, items.length, noun)
    const finalDir = join(stagingRoot, folderName)
    const placed = new Set()
    const place = () => {
      const files = got.map((g) => ({
        path: g.path,
        name: fileOf(g.item, g.ext),
        sidecar: sidecarOf ? sidecarOf(g.item) : null
      }))
      placeFiles({ finalDir, folderName, pin, files, placed })
      job.phase = 'importing'
      onchange?.()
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
        cancelled: () => isClosed() || job.controller.aborted
      })
    else place()
    return finishSave({
      job,
      scan,
      placed,
      folderName,
      got,
      fileOf,
      doneBytes,
      count: items.length,
      noun,
      saved,
      onchange
    })
  } catch (err) {
    throw failSave(job, err, job.controller.aborted || isClosed(), onchange)
  } finally {
    if (workDir) removeScratch(workDir, source)
  }
}
