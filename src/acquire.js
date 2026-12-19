import { createReadStream, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { randomUUID, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import b4a from 'b4a'
import { downloadPage } from './identify.js'
import { cleanMusic } from './protocol.js'
import { privateUrlsAllowed } from './ssrf.js'
import {
  PEER_WAIT_TIMEOUT,
  PeerMeter,
  TERMINAL_STATUS,
  createResumableHttp,
  isInternalStreamUrl,
  mergeHeaders,
  servesFromPeers
} from './acquire-http.js'
import { copyExistingFromPeers } from './acquire-copy.js'
import { UNADMITTED_WAIT, joinedWrites } from './announce-within.js'
import { readJsonState, writeJsonState } from './state-file.js'
import { logger } from '#logger'

// Jobs hold private source URLs and auth headers, so they stay collared inside a 0600 file and
// never leak into Corestore where replication would serve them to any stranger who names the core.
// What anyone may see of a job: no source secrets, no internal announce payload, no per-video key.
export const publicJob = ({
  source,
  announce,
  existing,
  storeKey,
  etag,
  lastModified,
  hashState,
  hashBytes,
  ...job
}) => job

export const isValidJobRecord = (job) =>
  job !== null && typeof job === 'object' && !Array.isArray(job)

export const validateJobList = (val) => Array.isArray(val) && val.every(isValidJobRecord)

export function createAcquirer(
  node,
  file,
  {
    concurrency = 4,
    retryDelay = 15_000,
    stallTimeout = 30_000,
    maxReconnects = 8,
    maxAttempts = 4,
    defaultChannel = false,
    ubitConfigDir = join(dirname(file), 'ubit'),
    ubit = '',
    onDone = null,
    // A copy of another channel's core that gains no block for this long gives way to the job's own URL.
    copyStall = 120_000,
    // One attempt at the channel write of a stored file (`announceWithin`); the job then retries and shows why.
    announceTimeout = 60_000,
    // Loopback and private source hosts (src/ssrf.js); link-local is refused either way.
    allowPrivateUrls = privateUrlsAllowed(),
    // Optional in-process handler for `http://peartube.internal/external/stream/<token>`.
    openInternalStream = null,
    // A BitTorrent source that sends nothing for this long fails the attempt with that reason.
    peerWaitTimeout = PEER_WAIT_TIMEOUT
  } = {}
) {
  const workRoot = dirname(file)
  try {
    for (const entry of readdirSync(workRoot)) {
      if (entry.startsWith('ubit-dl-'))
        rmSync(join(workRoot, entry), { recursive: true, force: true })
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.debug('acquire workRoot sweep failed:', err?.message || err)
  }
  let jobs = []
  try {
    jobs = readJsonState(file, { onMissing: () => [], validate: validateJobList })
  } catch (err) {
    logger.error('acquire jobs load failed:', err?.message || err)
  }
  for (const job of jobs) {
    if (
      job.status === 'running' ||
      job.status === 'copying' ||
      (job.status === 'failed' && job.source)
    ) {
      job.status = job.announce ? 'announcing' : 'queued'
    }
    // retryAt is a backoff timer of the process that wrote it, and that timer died with it. Kept, it hid an
    // announcing job from next() until a vault unlock called kick().
    if (job.status === 'announcing') job.retryAt = 0
  }
  const running = new Map()
  // Running jobs that read from BitTorrent peers; what they show is worked out when a client asks.
  const peerMeters = new Map()
  const viewJob = (job) => {
    const meter = job.status === 'running' ? peerMeters.get(job) : null
    return meter ? { ...publicJob(job), ...meter.view() } : publicJob(job)
  }
  // A closed acquirer leaves jobs.json wet as it was at close so the next boot re-queues in-flight work.
  let closed = false

  function save(nextJobs = jobs) {
    if (closed) return
    writeJsonState(file, nextJobs, { mode: 0o600, spaces: 0 })
  }

  function safeSave(label) {
    try {
      save()
      return true
    } catch (err) {
      logger.error(`acquire ${label} save failed:`, err?.message || err)
      return false
    }
  }

  const { openSource, readResumable } = createResumableHttp({
    stallTimeout,
    retryDelay,
    maxReconnects,
    allowPrivateUrls,
    openInternalStream,
    isClosed: () => closed,
    peerWaitTimeout
  })

  function releaseKeptCopy(hex) {
    return Promise.resolve(node.keepCopy(hex, false)).catch((err) => {
      logger.warn('acquire unpin failed:', err?.message || err)
    })
  }

  function copyExisting(job, controller) {
    return copyExistingFromPeers({ node, job, controller, copyStall, save, releaseKeptCopy })
  }

  function markAnnounced(job) {
    Object.assign(job, {
      status: 'done',
      error: null,
      announcedVerified: true,
      retryAt: 0,
      size: job.announce.size,
      sha256: job.announce.sha256,
      hashState: null,
      hashBytes: 0
    })
    onDone?.(publicJob(job), job.announce)
  }

  // A write that lands after its run gave up finishes the job here; one a run still awaits is left to that run. A
  // repair (repairUnannounced) has no run, so its write is always finished here.
  const announce = joinedWrites(
    (op) => node.append(op, UNADMITTED_WAIT),
    announceTimeout,
    (jobId) => {
      const job = jobs.find((j) => j.jobId === jobId)
      if (!job || closed || running.has(job)) return
      if (job.status !== 'announcing' && (job.status !== 'done' || job.announcedVerified)) return
      markAnnounced(job)
      safeSave('late announce')
    }
  )

  // A job is spent only once its announce is durable; save the stored blob's announce immediately after put()
  // without triggering foreign-cache GC so a restart re-announces instead of orphaning the core and re-fetching.
  async function run(job) {
    const controller = {
      aborted: false,
      onabort: null,
      abort() {
        this.aborted = true
        this.onabort?.()
      }
    }
    running.set(job, controller)
    try {
      // Older jobs (and every job on its first attempt) get a durable core name, so the next restart resumes this attempt.
      // A job left `announcing` has no source until its announce is durable; reading through it spun `next()` on itself.
      if (job.source && !job.source.page && !job.store) job.store = newStore()
      // A private job from before per-job keys existed gets one now, or a restart reopens its core under a second key.
      if (job.private && job.store && !job.storeKey) job.storeKey = randomBytes(32).toString('hex')
      job.status = job.announce ? 'announcing' : 'running'
      // An announce that failed keeps its reason on show until a retry lands.
      if (!job.announce) job.error = null
      save()
      logger.event('info', 'acquire', 'job started', { jobId: job.jobId, status: job.status })
      if (!job.announce && job.existing) {
        const op = await copyExisting(job, controller)
        if (closed) throw new Error('Closed')
        if (op) {
          Object.assign(job, { status: 'announcing', announce: op, source: null })
        } else {
          await releaseKeptCopy(job.existing.blobs)
          Object.assign(job, { status: 'running', existing: null, bytes: 0 })
        }
        save()
      }
      if (!job.announce) {
        let op
        if (job.source.page) {
          // Page links run through `ubit get` on every attempt so adaptive DASH/HLS tracks mux cleanly without expiring URLs.
          const tmpDir = mkdtempSync(join(workRoot, 'ubit-dl-'))
          try {
            job.total = null
            job.bytes = 0
            const dl = await downloadPage(job.source.url, tmpDir, {
              configDir: ubitConfigDir,
              ubit,
              stallTimeout,
              controller,
              audio: Boolean(job.source.audio),
              onProgress({ bytes, total }) {
                job.bytes = bytes
                if (total != null) job.total = total
              }
            })
            if (job.status === 'cancelled') throw new Error('Cancelled')
            if (closed) throw new Error('Closed')
            const total = dl.size ?? statSync(dl.path).size
            job.total = total
            op = await node.put(
              {
                id: job.id,
                title: job.title,
                expectedSize: total,
                private: Boolean(job.private),
                ...(job.music ? { music: job.music } : {})
              },
              createReadStream(dl.path),
              (bytes) => {
                job.bytes = bytes
              }
            )
          } finally {
            rmSync(tmpDir, { recursive: true, force: true })
          }
        } else {
          const baseHeaders = mergeHeaders(job.source.headers)
          // A named core keeps the blocks earlier attempts wrote; the factory is handed that byte offset and asks the
          // source for the rest, so a restart costs one Range request instead of the whole film again.
          const meta = {
            id: job.id,
            title: job.title,
            expectedSize: job.total,
            private: Boolean(job.private),
            ...(job.music ? { music: job.music } : {}),
            store: job.store,
            hashState: job.hashState || null,
            hashBytes: job.hashBytes || 0,
            // The running sha256 state rides in the job: a restart folds a small gap in instead of re-reading the film.
            onHashState(state, bytes) {
              job.hashState = b4a.toString(state, 'base64')
              job.hashBytes = bytes
              save()
            },
            ...(job.private && job.storeKey ? { storeKey: job.storeKey } : {})
          }
          op = await node.put(
            meta,
            async (start) => {
              const resumeHeaders =
                start > 0
                  ? {
                      ...baseHeaders,
                      range: `bytes=${start}-`,
                      ...(job.etag || job.lastModified
                        ? { 'if-range': job.etag || job.lastModified }
                        : {})
                    }
                  : baseHeaders
              // The engine answers only once peers sent the torrent's metadata, so the wait shows from the start.
              if (openInternalStream && isInternalStreamUrl(job.source.url) && !peerMeters.has(job))
                peerMeters.set(job, new PeerMeter())
              const first = await openSource(job.source.url, resumeHeaders, controller)
              if (servesFromPeers(first) && !peerMeters.has(job)) peerMeters.set(job, new PeerMeter())
              if (start > 0) {
                const m = String(first.headers['content-range'] || '').match(/^bytes\s+(\d+)-/i)
                // The bytes on disk only belong to this film if the source still serves the same file from that offset;
                // a rotated ETag means a different encode, and stitching two encodes would make a corrupt film.
                const rotated =
                  job.etag &&
                  typeof first.headers.etag === 'string' &&
                  first.headers.etag !== job.etag
                if (rotated || first.statusCode !== 206 || !m || Number(m[1]) !== start) {
                  // Nothing reads this body: left open, it holds the connection, and the source keeps sending into it.
                  first.destroy()
                  throw Object.assign(new Error(`Source changed while resuming ${job.id}`), {
                    restart: true
                  })
                }
                job.bytes = start
              } else {
                const cl = Number(first.headers['content-length'])
                job.total = Number.isSafeInteger(cl) && cl >= 0 ? cl : null
                job.bytes = 0
                // Strong validators only: a weak ETag (`W/`) cannot prove two halves are the same bytes.
                job.etag =
                  typeof first.headers.etag === 'string' && !first.headers.etag.startsWith('W/')
                    ? first.headers.etag
                    : null
                job.lastModified =
                  typeof first.headers['last-modified'] === 'string'
                    ? first.headers['last-modified']
                    : null
                // Durable at once: a crash before the first hash checkpoint resumes with the size and validator it saw.
                save()
              }
              meta.expectedSize = job.total
              return readResumable({
                job,
                url: job.source.url,
                baseHeaders,
                first,
                total: job.total,
                controller,
                startOffset: start,
                peers: peerMeters.get(job) || null
              })
            },
            (bytes) => {
              job.bytes = bytes
            }
          )
        }
        if (job.status === 'cancelled') throw new Error('Cancelled')
        // Closed for a reopen: the next acquirer runs this job again from jobs.json, so this one must not announce it.
        if (closed) throw new Error('Closed')
        Object.assign(job, { status: 'announcing', announce: op, source: null })
        save()
      }
      await announce(job.jobId, job.announce)
      // Cancelled while its write ran: the job left the list, and a late landing must not bring it back.
      if (job.status !== 'removed') markAnnounced(job)
      logger.event('info', 'acquire', 'job done', { jobId: job.jobId, status: job.status })
    } catch (err) {
      if (job.status !== 'cancelled') job.status = job.announce ? 'announcing' : 'failed'
      job.error = err.message
      if (job.status === 'announcing' && !closed) {
        const blocked = err.code === 'CHANNEL_NOT_WRITABLE' || /vault is locked/i.test(err.message)
        const waitMs = blocked ? 15_000 : 3_000
        job.retryAt = Date.now() + waitMs
        setTimeout(() => {
          if (!node.closing && !closed) next()
        }, waitMs).unref?.()
      }
      if (!closed && job.status === 'failed') {
        job.attempts = (job.attempts || 0) + 1
        // Dead-letter 401/403/404/410 sources once instead of choking concurrency slots forever.
        if (TERMINAL_STATUS.has(err.status) || job.attempts >= maxAttempts) job.source = null
      }
      const level = job.status === 'cancelled' || closed ? 'info' : 'warn'
      const failure = { status: job.status, code: err.code, http: err.status, reason: err.message }
      logger.event(level, 'acquire', 'job failed', { jobId: job.jobId, ...failure })
      // A job that will never run again must not leave a half-written core sitting on the array, nor a copy kept.
      if (job.status === 'cancelled' || (job.status === 'failed' && !job.source)) {
        if (job.store) node.dropStore?.(job.store)?.catch?.(() => {})
        if (job.existing && !job.announce) await releaseKeptCopy(job.existing.blobs)
      }
      const persistBlocked =
        err?.code === 'STATE_FILE_BLOCKED' || err?.code === 'STATE_FILE_UNREADABLE'
      if (!closed && !persistBlocked && job.status === 'failed' && job.source && retryDelay > 0) {
        const delay = Math.min(
          err.retryAfter || retryDelay * 2 ** ((job.attempts || 1) - 1),
          300_000
        )
        setTimeout(() => {
          if (job.status === 'failed' && !node.closing && !closed) {
            job.status = 'queued'
            if (safeSave('retry')) next()
            else job.status = 'failed'
          }
        }, delay).unref?.()
      }
    } finally {
      running.delete(job)
      peerMeters.delete(job)
      safeSave('finish')
      if (!node.closing && !closed) next()
    }
  }

  // While announces and downloads both wait, free slots alternate between the two kinds. Two stalled announces that
  // take turns cannot hold one slot from a queued download for good, and a long queue cannot hold it from an announce.
  // Among ready announces, the one that came due first (the lowest `retryAt`) goes first: two that never land cannot
  // take every turn from a third.
  let announcedLast = false
  function next() {
    const now = Date.now()
    while (!closed && running.size < concurrency) {
      let announcing = null
      for (const j of jobs)
        if (!running.has(j) && j.status === 'announcing' && !(j.retryAt > now))
          if (!announcing || (j.retryAt || 0) < (announcing.retryAt || 0)) announcing = j
      const queued = jobs.find((j) => !running.has(j) && j.status === 'queued')
      const job = announcedLast ? queued || announcing : announcing || queued
      if (!job) break
      announcedLast = job === announcing
      run(job).catch((err) => {
        running.delete(job)
        logger.error('acquire job execution failed:', err?.message || err)
      })
    }
  }

  let repairing = false
  async function repairUnannounced() {
    if (repairing || closed || node.closing || typeof node.search !== 'function') return
    repairing = true
    try {
      for (const job of jobs) {
        if (closed || node.closing) break
        if (
          job.status !== 'done' ||
          job.announcedVerified ||
          job.channel === false ||
          !job.announce?.id ||
          !job.announce?.blobs
        )
          continue
        const found = await node.search(job.announce.id).catch(() => [])
        if (found.some((e) => e.sha256 === job.announce.sha256)) {
          job.announcedVerified = true
          save()
          continue
        }
        const adopted = await node.adoptOwned?.(job.announce).catch(() => false)
        const held = adopted
          ? job.announce.size || 0
          : await node.heldBytes?.(job.announce).catch(() => 0)
        if (!(held >= (job.announce.size || 0))) continue
        // Joins a write still pending from an earlier pass; a failure is retried on the next unlock or kick.
        await announce(job.jobId, job.announce).catch(() => {})
      }
    } finally {
      repairing = false
    }
  }

  function kick() {
    if (closed || node.closing) return
    for (const j of jobs) {
      if (j.status === 'announcing') j.retryAt = 0
    }
    next()
    repairUnannounced().catch(() => {})
  }
  // A 32-hex name per job: the Corestore key for that video is derived from it, so a restart reopens the same core.
  const newStore = () => `video:${randomUUID().replace(/-/g, '')}`

  function add({
    id,
    title,
    source,
    channel = defaultChannel,
    private: isPrivate = false,
    plugin = 'http-acquire',
    existing = null,
    music = null
  }) {
    if (typeof source?.url !== 'string' || !/^https?:\/\//.test(source.url))
      throw new Error('source.url must be http(s)')
    const cleanedMusic = cleanMusic(music)
    const job = {
      jobId: randomUUID(),
      id,
      title,
      plugin,
      channel: Boolean(channel),
      private: Boolean(isPrivate || source.private),
      ...(cleanedMusic ? { music: cleanedMusic } : {}),
      status: 'queued',
      created: Date.now(),
      store: newStore(),
      source: {
        url: source.url,
        headers: source.headers || {},
        page: Boolean(source.page),
        audio: Boolean(source.audio)
      }
    }
    // Public copies only: a private job encrypts its own core.
    if (existing && !job.private)
      job.existing = {
        key: existing.key || null,
        size: existing.size,
        sha256: existing.sha256,
        blobs: existing.blobs,
        blob: existing.blob
      }
    // Private media is encrypted with a per-video key; a resumed core must be reopened with the same one.
    if (job.private) job.storeKey = randomBytes(32).toString('hex')
    if (closed) throw new Error('Acquirer is closed')
    const nextJobs = [...jobs, job]
    save(nextJobs)
    jobs = nextJobs
    logger.event('info', 'acquire', 'job queued', { jobId: job.jobId, plugin })
    next()
    return publicJob(job)
  }

  // Cancels a queued or running job; a finished, failed, cancelled or announcing one is dismissed from the list.
  // An announcing job gives up its slot at once and keeps its finished file: its write may be held by Autobee and
  // land later, and the library then refers to that core (its Remove reclaims it).
  // shortcut: a file whose write never lands stays on disk unreferenced; add a sweep of owned cores no entry names
  // if such orphans add up.
  function cancel(jobId) {
    const job = jobs.find((j) => j.jobId === jobId)
    if (!job) return null
    // A job that will never run again drops its half-written core here; a running one does it in `run()`'s catch.
    const drop = () => {
      if (job.store && !job.announce) node.dropStore?.(job.store)?.catch?.(() => {})
      if (job.existing && !job.announce) releaseKeptCopy(job.existing.blobs)
    }
    if (job.status === 'queued' || job.status === 'running' || job.status === 'copying') {
      const controller = running.get(job)
      const prevStatus = job.status
      const prevSource = job.source
      job.status = 'cancelled'
      job.source = null
      try {
        save()
      } catch (err) {
        job.status = prevStatus
        job.source = prevSource
        throw err
      }
      controller?.abort()
      if (!controller) drop()
      logger.event('info', 'acquire', 'job cancelled', { jobId, was: prevStatus })
    } else {
      const nextJobs = jobs.filter((j) => j !== job)
      save(nextJobs)
      jobs = nextJobs
      job.status = 'removed'
      drop()
      if (running.delete(job) && !node.closing && !closed) next()
    }
    return publicJob(job)
  }

  // Repoints the job objects themselves: `running`, a run and a pending write keep referring to them.
  function repointBlob(oldTag, target) {
    const hit = (job) =>
      job.announce && `${job.announce.blobs}:${job.announce.blob?.blockOffset}` === oldTag
    const moved = (job) => ({ ...job.announce, blobs: target.blobs, blob: target.blob })
    const matches = jobs.filter(hit)
    if (matches.length === 0) return 0
    save(jobs.map((job) => (hit(job) ? { ...job, announce: moved(job) } : job)))
    for (const job of matches) job.announce = moved(job)
    return matches.length
  }

  next()
  repairUnannounced().catch(() => {})
  return {
    add,
    cancel,
    repointBlob,
    kick,
    get: (jobId) => {
      const job = jobs.find((j) => j.jobId === jobId)
      return job ? viewJob(job) : null
    },
    list: () => jobs.map(viewJob),
    setConcurrency(n) {
      concurrency = n
      next()
    },
    close() {
      try {
        save()
      } catch (err) {
        logger.warn('acquire close save failed:', err?.message || err)
      }
      closed = true
      for (const controller of running.values()) controller.abort()
    }
  }
}
