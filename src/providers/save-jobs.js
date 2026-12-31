// The save jobs of the YouTube, SoundCloud, and Rumble providers: the job list, the progress of one download, the
// move of the saved files into the import folder, and the result of their import.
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
import { logger } from '#logger'
import { ALBUM_PIN, freePaths, noteMirrored, pinnedRelease } from './staging.js'

// Removes a scratch folder of downloads. A folder that stays is removed at the next start of the relay.
export function removeScratch(dir, source) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    logger.warn(`${source}: could not remove the scratch folder ${dir}:`, err?.message || err)
  }
}

// A job that has placed nothing yet. Cancel works until the album's own import starts: while it waits for another
// import, nothing is placed yet.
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

  // Adds a job. Above 48 jobs, the oldest finished jobs go first, down to 32.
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

  // Stops each job that has placed nothing yet. A save that waits for another import ends as a cancel, as Cancel
  // would; the others end at their next step (a killed download, the wait's next check).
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

// The `onProgress` of one download: `bytes` of this file, after `doneBytes` of the files before it.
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

// `job.note` for the `job.skipped` files: "2 of 9 tracks not saved: …".
export function skippedNote(job, count, noun) {
  const list = job.skipped.map((s) => `${s.title} (${s.error})`).join('; ')
  return `${job.skipped.length} of ${count} ${noun} not saved: ${list}`.slice(0, 600)
}

// Moves the saved `files` (`{ path, name, sidecar }`) into `finalDir` under free names, and lists them as mirrored.
// `placed` gets the name of each file placed. With `pin` (`{ release, title, artist }`), the folder must be empty or
// pinned to the same release: a pin written into a folder of the owner's files would re-file them under the
// provider's release. A pin that cannot be read fails the save, and stays as it is. `sidecar`: the text of a
// `<name>.json` written beside the file, or null.
// Every name is chosen before the folder or the pin is written: a folder with no free name for one file fails the
// save before it places any file. A file placed before a failed move or sidecar write is in the mirrored list, so a
// removal of the album deletes it.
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
      throw Object.assign(new Error(`The folder “${folderName}” already holds other files`), {
        status: 409
      })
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

// Ends a save after the album's own import (`scan`): a placed file that the import refused joins `job.skipped`, and
// the job is done. While a placed file's library write still runs (`scan.late`), the job stays at "importing" and
// `job.note` counts the file. Each such write ends the job's wait when it settles: a write that lands adds its file
// to `job.sha256s`, and a write that fails puts its file in `job.skipped`. The file stays in the import folder in both
// cases, so the next import adds a file whose write failed. A placed file counts as imported only on evidence: this
// import's write of it landed (`scan.items`, with the sha256 of the bytes written, also when the ledger could not
// record it), or the ledger records it (`scan.recorded`, from an earlier import). A file that the import did not
// reach (it stopped at a close, or another write of that path still runs) is skipped. Throws when the import took none
// of the placed files.
// `got`: the downloads (`{ item, ext }`); `fileOf(item, ext)`: the name each one was saved under. `noun`: what the
// save counts ("tracks"); `saved`: what the error calls the files. Matches are by path inside the import folder:
// another album's file of the same name is not this save's.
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
    throw Object.assign(
      new Error(
        `The relay could not import the saved ${saved}: ${refused[0]?.error ?? notReached}`
      ),
      {
        status: 500
      }
    )
  const items = scan?.items || []
  let left = pending.length
  // The state and the note for what is known now.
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

// Ends a run that failed or was cancelled, and gives the error that the save rejects with.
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
  return Object.assign(new Error(job.error || 'Cancelled'), { status: err?.status || 502 })
}

// Runs one download -> stage -> placeAndScan -> finishSave pipeline shared by the
// YouTube, SoundCloud, and Rumble providers.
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
      throw Object.assign(
        new Error(
          items.length === 1
            ? `${label} did not send “${first.title}”: ${first.error}`
            : `${label} sent none of the ${items.length} ${noun}. First reason: ${first.error}`
        ),
        { status: 502 }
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
