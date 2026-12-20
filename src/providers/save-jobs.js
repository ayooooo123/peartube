// The save jobs of the YouTube, SoundCloud, and Rumble providers: the job list, the progress of one download, the
// move of the saved files into the import folder, and the result of their import.
import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { logger } from '#logger'
import { readJsonState, writeJsonState } from '../state-file.js'
import { reconcileSave, saveQueue, uncertain } from './save-retries.js'
import { jobOwner } from './job-owner.js'
import { ALBUM_PIN, freePaths, markStaged, noteMirrored, pinnedRelease } from './staging.js'

// Import receipts can settle after stop(). Only the current instance may write a given list.
const writers = new Map()

// A finished job stays in the list across restarts for this long.
const FINISHED_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000
// The end of a failed save's error when the list could not record the failure: the file still lists it runnable.
const RUNS_AGAIN = 'The job list could not record this, so the next start runs the save again.'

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

// With `storage` and `name`, the jobs persist in `<storage>/<name>-jobs.json`, written when a job's state changes
// (not on byte progress), so an engine restart lists them at once. A job that had placed nothing (queued, downloading,
// or waiting for another import; its downloads were in a scratch folder that the restart removes) comes back queued
// and starts again from the request it was made with (`resume`). A job that was placing its files or importing them
// is not run again, which would place a second copy: it ends failed, with the reason. Finished jobs stay listed for
// `FINISHED_JOB_TTL_MS`; cancelled ones are not kept.
// `changed`: what the provider calls when a job changes (it saves the list, then calls `onchange`).
export function createSaveJobs({ onchange, storage = null, name = null, node }) {
  const owner = jobOwner(node, name)
  const legacy = []
  const jobs = new Map()
  // The request each job was made with, by job id: what a restart runs again.
  const requests = new Map()
  // Jobs that a restart brought back queued, waiting for `resume`.
  const restored = new Set()
  const { running, start } = saveQueue(owner, restored, changed)
  const file = storage && name ? resolve(storage, `${name}-jobs.json`) : null
  const writer = Symbol()
  // What was last written: the jobs' states, not their byte progress.
  let written = null
  // The file's entries by job id, as last written or loaded: what the next start reads.
  let disk = new Map()
  // The list as it was when the engine began to close (`abortAll`), by job id. The close ends running jobs as
  // cancelled; the file keeps them as they were before it, so the next start runs them again.
  let frozen = null

  const publicJob = ({ controller: _c, accountKey: _a, progressAt, ...rest }) => ({
    ...rest,
    idleMs:
      rest.status === 'queued' || rest.status === 'transferring' ? Date.now() - progressAt : null
  })

  const entryOf = (j) => {
    const { controller: _c, progressAt: _p, speed: _s, ...rest } = j
    return { ...rest, request: requests.get(j.jobId) ?? null }
  }

  function save() {
    return !file || (writers.get(file) === writer && persist())
  }

  function persist() {
    const list = legacy.slice()
    for (const j of jobs.values()) {
      const ended = j.status === 'done' || j.status === 'failed'
      const entry = frozen?.has(j.jobId) && !ended ? frozen.get(j.jobId) : entryOf(j)
      if (entry.status !== 'cancelled') list.push(entry)
    }
    const state = list
      .map(
        (e) => `${e.jobId}:${e.status}:${e.phase}:${e.note?.length || 0}:${e.skipped?.length || 0}`
      )
      .join('|')
    if (state === written) return true
    try {
      writeJsonState(file, { version: 1, jobs: list }, { mode: 0o600, spaces: 0 })
    } catch (err) {
      logger.warn(`${name}: could not save the job list:`, err?.message || err)
      if (!err.published) return false
      // The rename is visible. Keep RAM in step, but never skip the next durability check.
      written = null
      disk = new Map(list.map((e) => [e.jobId, e]))
      return null
    }
    written = state
    disk = new Map(list.map((e) => [e.jobId, e]))
    return true
  }

  // Saves the job list before a job's first file moves. A list that is not saved would bring the job back from its
  // last saved step after a restart and place its files again, so the job fails instead and nothing moves.
  function beforePlacing(job) {
    owner.check(job)
    job.phase = 'importing'
    if (save()) return
    throw new Error('The job list could not be saved, so no file was moved.')
  }

  // A change that a request makes (a new job, Cancel, a removal) holds only once the list is saved. `change` edits the
  // jobs; when the save fails, the jobs go back to how the file still has them and this throws, so the request fails.
  // While the engine closes (`abortAll`), the file keeps each job as it was, so no request may change one.
  function ensureOpen(what) {
    if (frozen)
      throw Object.assign(
        new Error(`The app is closing, so ${what}. Try again once it has started.`),
        {
          status: 503
        }
      )
  }

  function commit(change, what) {
    ensureOpen(what)
    const before = [...jobs].map(([id, j]) => [id, j, { ...j }])
    const asked = new Map(requests)
    change()
    const saved = save()
    if (saved !== false) return saved
    jobs.clear()
    for (const [id, j, was] of before) {
      for (const key of Object.keys(j)) if (!(key in was)) delete j[key]
      jobs.set(id, Object.assign(j, was))
    }
    requests.clear()
    for (const [id, r] of asked) requests.set(id, r)
    throw Object.assign(new Error(`The job list could not be saved, so ${what}. Try again.`), {
      status: 503
    })
  }

  // A job that ended (done or failed) while the list could not be saved shows what the next start makes of the file.
  // One that was placing its files there comes back failed: it is failed now. One that had placed nothing there runs
  // again: its error says so.
  function settleUnsaved() {
    for (const j of jobs.values()) {
      const e = disk.get(j.jobId)
      if (!e || (j.status !== 'done' && j.status !== 'failed') || e.status === j.status) continue
      if (e.status === 'announcing' && e.phase !== 'waiting') {
        if (j.status === 'done')
          Object.assign(j, {
            status: 'failed',
            phase: 'failed',
            error:
              'The files were placed, but the job list could not be saved. The next import adds any file this save did not.'
          })
      } else if (j.status === 'failed' && cancellable(e) && !j.error?.endsWith(RUNS_AGAIN)) {
        j.error = `${j.error || 'Failed.'} ${RUNS_AGAIN}`
      }
    }
  }

  // Saves the list after a change that a running job made, and gives whether the save worked.
  function changed() {
    const saved = save()
    if (saved === false) settleUnsaved()
    onchange?.()
    return saved
  }

  function load() {
    let parsed = null
    try {
      parsed = readJsonState(file, {
        onMissing: () => null,
        validate: (val) =>
          Boolean(val && typeof val === 'object' && !Array.isArray(val) && Array.isArray(val.jobs))
      })
    } catch (err) {
      logger.error(`${name}: could not load the job list:`, err?.message || err)
      return false
    }
    const now = Date.now()
    for (const entry of parsed?.jobs || []) {
      if (typeof entry?.jobId !== 'string' || !entry.jobId || jobs.has(entry.jobId)) continue
      if (typeof entry.accountKey !== 'string' || !entry.accountKey.trim()) {
        legacy.push(entry)
        continue
      }
      disk.set(entry.jobId, entry)
      const { request, ...job } = entry
      Object.assign(job, {
        speed: 0,
        progressAt: now,
        controller: { aborted: false, onabort: null }
      })
      if (entry.status === 'done' || entry.status === 'failed') {
        if (now - (Number(entry.created) || 0) > FINISHED_JOB_TTL_MS) continue
      } else if (entry.status === 'announcing' && entry.phase !== 'waiting') {
        Object.assign(job, {
          status: 'failed',
          phase: 'failed',
          error:
            'The app closed while this album was being added to the library. The next import adds the files it placed.'
        })
      } else if (cancellable(entry) && request && typeof request === 'object') {
        Object.assign(job, {
          status: 'queued',
          phase: 'queued',
          bytes: 0,
          queuePlace: null,
          error: null
        })
        restored.add(job.jobId)
      } else continue
      jobs.set(job.jobId, job)
      if (request && typeof request === 'object') requests.set(job.jobId, request)
    }
    return !parsed || persist() !== false
  }

  // Starts each job that a restart brought back queued: `start(request, { jobId, created })` is the provider's
  // `mirror`, which replaces the queued job with a running one under the same id. A job the provider can no longer
  // run (the source is unavailable now, or the request is refused) ends failed, with the reason.
  function resume(start) {
    for (const jobId of restored) {
      const job = jobs.get(jobId)
      if (job && !owner.owns(job)) continue
      restored.delete(jobId)
      if (job?.status !== 'queued' || job.controller.aborted) continue
      const fail = (err) => {
        if (jobs.get(jobId) !== job || job.status !== 'queued') return
        failSave(
          job,
          `Could not start again after the app restarted: ${err?.message || err}`,
          false,
          changed
        )
      }
      try {
        Promise.resolve(start(requests.get(jobId), { jobId, created: job.created })).catch(fail)
      } catch (err) {
        fail(err)
      }
    }
  }

  // Adds a job, made with `request` (the request without `wait`). Above 48 jobs, the oldest finished jobs go first,
  // down to 32. Throws when the list cannot be saved: the job is not added.
  function add(job, request = null) {
    const saved = commit(() => {
      if (jobs.size > 48) {
        for (const [id, j] of jobs) {
          if (j.status === 'done' || j.status === 'failed' || j.status === 'cancelled') {
            jobs.delete(id)
            if (jobs.size <= 32) break
          }
        }
      }
      jobs.set(job.jobId, job)
      if (request) requests.set(job.jobId, request)
      for (const id of requests.keys()) if (!jobs.has(id)) requests.delete(id)
    }, 'the save was not started')
    onchange?.()
    return saved
  }

  function enqueue(job, payload, ctx, resumed, run) {
    ensureOpen('the save was not started')
    const { wait, jobId, ...request } = payload
    job.accountKey = resumed ? jobs.get(job.jobId).accountKey : owner.requireOwner()
    owner.check(job)
    if (!resumed) {
      const retry = reconcileSave({
        jobs,
        requests,
        running,
        publicJob,
        accountKey: job.accountKey,
        request,
        wait,
        jobId
      })
      if (retry) return retry
    }
    const saved = add(job, request)
    const result = start(job, ctx, async () => {
      const outcome = await run()
      if (file && written === null) throw uncertain(job.jobId)
      return outcome
    })
    if (wait === true) return result
    if (!saved) throw uncertain(job.jobId)
    return { queued: true, job: publicJob(job) }
  }

  function getJob(jobId) {
    const j = jobs.get(jobId)
    return owner.owns(j) ? publicJob(j) : null
  }

  function cancelJob(jobId) {
    const j = jobs.get(jobId)
    if (!owner.owns(j)) return null
    // Cancel and removal throw when the list cannot be saved: the job stays as it was, and runs on.
    if (cancellable(j)) {
      const saved = commit(
        () => Object.assign(j, { status: 'cancelled', phase: 'cancelled' }),
        'the job was not cancelled'
      )
      j.controller.aborted = true
      j.controller.onabort?.()
      onchange?.()
      if (!saved) throw uncertain(jobId)
      return publicJob(j)
    }
    if (j.status !== 'announcing') {
      const saved = commit(() => {
        jobs.delete(jobId)
        requests.delete(jobId)
      }, 'the job was not removed')
      onchange?.()
      if (!saved) throw uncertain(jobId)
      return { ...publicJob(j), status: 'removed' }
    }
    return publicJob(j)
  }

  // Stops each job that has placed nothing yet, at the engine's close. A save that waits for another import ends as a
  // cancel, as Cancel would; the others end at their next step (a killed download, the wait's next check). The saved
  // list keeps each job as it was before this, so the next start runs it again; a job that ends done or failed after
  // this is saved as it ended.
  function abortAll() {
    if (frozen) return
    save()
    frozen = new Map([...jobs.values()].map((j) => [j.jobId, entryOf(j)]))
    restored.clear()
    for (const j of jobs.values()) {
      if (cancellable(j)) {
        j.controller.aborted = true
        j.controller.onabort?.()
        if (j.status === 'announcing') Object.assign(j, { status: 'cancelled', phase: 'cancelled' })
      }
    }
  }

  async function stop() {
    abortAll()
    try {
      await Promise.allSettled(running.values())
    } finally {
      if (file && writers.get(file) === writer) writers.delete(file)
    }
  }

  function activeCount() {
    let n = 0
    for (const j of jobs.values())
      if (
        owner.owns(j) &&
        (j.status === 'queued' || j.status === 'transferring' || j.status === 'announcing')
      )
        n++
    return n
  }

  const listJobs = () => owner.list(jobs, legacy.length, publicJob)

  const jobsReady = !file || load()
  if (file && jobsReady) writers.set(file, writer)

  return {
    publicJob,
    jobsReady,
    enqueue,
    add,
    changed,
    beforePlacing,
    checkOwner: owner.check,
    resume,
    listJobs,
    getJob,
    cancelJob,
    abortAll,
    stop,
    activeCount
  }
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
export function placeFiles({ finalDir, folderName, pin, files, placed, accountKey }) {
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
  markStaged(finalDir, dsts, accountKey)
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
  // A done save that the list could not record fails, as the next start would show it.
  if (onchange?.() === false && job.status === 'failed')
    throw Object.assign(new Error(job.error), { status: 503 })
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
  if (err?.code === 'JOB_ACCOUNT_CHANGED') return err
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
