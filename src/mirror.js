import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  statSync,
  statfsSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import b4a from 'b4a'
import { createLazyBackoff } from './node/runtime-guards.js'
import { ID, MEDIA_FILE, mediaFormat, parseUri } from './protocol.js'
import { albumFor, inferMediaMeta } from './mirror-media.js'
import { createHiverelaySeeder } from './hiverelay.js'
import { createTrafficGate } from './traffic.js'
import { readJsonState, writeJsonState } from './state-file.js'
import { announceWithin } from './announce-within.js'
import { logger } from '#logger'
import { send } from './art.js'
import { createSoulseekPlugin } from './providers/soulseek.js'
import { ALBUM_PIN, MIRRORED_LIST, readHeadTags } from './providers/staging.js'
import { createYoutubePlugin } from './providers/youtube.js'
import { createSoundcloudPlugin } from './providers/soundcloud.js'
import { createRumblePlugin } from './providers/rumble.js'

const LOSSY_FILE = /\.(mp3|aac|opus|wma)$/i
const REPLICA_LOOKUP_AFTER_MS = 5000
const ACTIVE_JOB_STATUSES = new Set(['queued', 'copying', 'running', 'announcing'])
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const httpErr = (msg, status) => Object.assign(new Error(msg), { status })
const logQuiet = (label, fallback) => (err) => {
  logger.debug(label, err?.message || err)
  return fallback
}
function scaledSliceBytes(have, blockLength, size) {
  if (have >= blockLength) return size
  return have > 0 ? Math.min(size, Math.round((have / blockLength) * size)) : 0
}

async function fetchJson(url, headers = {}) {
  const res = await send(url, {
    headers: { accept: 'application/json', ...headers },
    timeoutMs: 60_000,
    maxBytes: 8 * 1024 * 1024
  })
  if (res.status < 200 || res.status >= 300) {
    const { host, pathname } = new URL(res.url)
    // Plugin errors are public on /v1/plugins: name the feed by host and path, never its query or credentials.
    throw new Error(`Feed ${host}${pathname} answered ${res.status}`)
  }
  return JSON.parse(res.body)
}

// After a late write, verify the same file and bytes still occupy the path before recording it.
async function landedFile(full, sha256) {
  const fd = openSync(full, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
  let stream = null
  try {
    const read = fstatSync(fd)
    if (!read.isFile()) return null
    const hash = createHash('sha256')
    stream = createReadStream(full, { fd })
    for await (const chunk of stream) hash.update(chunk)
    const now = lstatSync(full, { throwIfNoEntry: false })
    const same =
      now && ['ino', 'dev', 'size', 'mtimeMs', 'ctimeMs'].every((k) => now[k] === read[k])
    return same && hash.digest('hex') === sha256 ? read : null
  } finally {
    if (stream) stream.destroy()
    else closeSync(fd)
  }
}

function writableDir(dir) {
  const probe = join(
    dir,
    `.peartube-write-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  )
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(probe, '')
    unlinkSync(probe)
    return true
  } catch (err) {
    logger.debug('mirror writableDir check failed:', err?.message || err)
    return false
  }
}

async function isRecordedFile(full, row, root) {
  // The folder first: a missing file behind a redirected folder must not count as gone.
  const real = realpathSync(dirname(full))
  const realRoot = realpathSync(root)
  if (real !== realRoot && !real.startsWith(realRoot + sep)) return false
  const st = lstatSync(full)
  if (!st.isFile() || st.size !== row.size || Math.trunc(st.mtimeMs) !== row.mtimeMs) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(full)) hash.update(chunk)
  return hash.digest('hex') === row.sha256 && sameFile(lstatSync(full), st)
}

function sameFile(now, then) {
  return (
    now.isFile() &&
    now.ino === then.ino &&
    now.dev === then.dev &&
    now.size === then.size &&
    now.mtimeMs === then.mtimeMs &&
    now.ctimeMs === then.ctimeMs
  )
}

export async function createMirrorHost({
  node,
  storage,
  acquirer,
  mirrorChannel = true,
  rechunk = false,
  watchDir = null,
  feeds = [],
  replicate = false,
  replicateMinFreeBytes = 20 * 1024 * 1024 * 1024,
  replicateConcurrency = 1,
  replicateStallMs = 20_000,
  replicateMbps = 0,
  hiverelay = null,
  mediaCheck = false,
  slskUser = '',
  slskPass = '',
  slskServer = 'vps.slsknet.org:2271',
  slskListenPort = 50300,
  slskShare = false,
  slskShareMaxFiles = 2000,
  soulseekOpts = null,
  youtube = null,
  soundcloud = null,
  rumble = null,
  pluginsDir = join(storage, 'plugins'),
  pollIntervalMs = 60_000,
  importWaitMs = 120_000,
  announceTimeoutMs = 60_000,
  onchange = null,
  onstarting = null
}) {
  const plugins = new Map()
  const stats = new Map()
  const loopBackoff = createLazyBackoff({ maxDelay: 100 })
  const watchStateFile = join(storage, 'mirror-watch.json')
  let watchLedger = {}
  try {
    watchLedger = readJsonState(watchStateFile, {
      onMissing: () => ({}),
      validate: (val) => val !== null && typeof val === 'object' && !Array.isArray(val)
    })
  } catch (err) {
    logger.error('mirror watch ledger load failed:', err?.message || err)
  }
  let closed = null // The close promise, set before the first plugin stops.
  let stopCaller = null // The plugin whose stop() the host is calling right now: the synchronous part of that call only.
  let othersStopped = null // What a close() call made in that part gets.
  const closeCallers = new Set() // The plugins that made such a call.

  function saveWatchLedger() {
    writeJsonState(watchStateFile, watchLedger, { mode: 0o600 })
  }
  const isWritableNode = () =>
    typeof node.status === 'function' ? node.status()?.writable !== false : true
  const runQuiet = (name, payload) => run(name, payload).catch(logQuiet(`mirror ${name} failed:`))

  function ctxFor(pluginName) {
    return {
      node,
      storage,
      acquirer,
      async has({ id = null, sha256 = null } = {}) {
        if (acquirer) {
          const active = acquirer
            .list()
            .some(
              (j) =>
                (ACTIVE_JOB_STATUSES.has(j.status) || j.status === 'done') &&
                ((id && j.id === id) || (sha256 && j.sha256 === sha256))
            )
          if (active) return true
        }
        const entries = await node.search(id || null)
        return entries.some(
          (e) =>
            (id ? e.id === id : true) &&
            (sha256 ? e.sha256 === sha256 : true) &&
            (e.local || !sha256)
        )
      },
      enqueue({ id, title, source, channel = mirrorChannel, existing = null }) {
        if (!acquirer) throw new Error('HTTP acquirer unavailable on this peer')
        const job = acquirer.add({ id, title, source, channel, plugin: pluginName, existing })
        onchange?.()
        return job
      },
      async ingestStream({ id, title, stream, private: isPrivate = false, music = null }) {
        const op = await node.put({ id, title, private: Boolean(isPrivate), music }, stream)
        const write = Promise.resolve().then(() => node.append(op))
        try {
          await announceWithin(write, announceTimeoutMs)
        } catch (err) {
          if (err.code === 'ANNOUNCE_TIMEOUT') {
            err.late = write.then(
              () => {
                onchange?.()
                return op
              },
              () => null
            )
          }
          throw err
        }
        onchange?.()
        return op
      },
      async repost(entry, { pin = false, channel = mirrorChannel, tracker = true } = {}) {
        const op = {
          type: 'announce',
          id: entry.id,
          title: entry.title,
          size: entry.size,
          sha256: entry.sha256,
          blobs: entry.blobs,
          blob: entry.blob,
          ...(entry.epoch ? { epoch: entry.epoch } : {}),
          ...(entry.wrappedKey ? { wrappedKey: entry.wrappedKey } : {})
        }
        if (tracker || channel) await node.append(op)
        if (pin) await node.warm(op)
        onchange?.()
        return op
      },
      async publishDirectory({ sourceKey, title }) {
        const res = await node.publishSource({ sourceKey, title })
        onchange?.()
        return res
      }
    }
  }

  function register(plugin) {
    if (!plugin || typeof plugin.name !== 'string' || !plugin.name.trim()) {
      throw new Error('Mirror plugin requires a non-empty name')
    }
    const name = plugin.name.trim()
    plugins.set(name, plugin)
    if (!stats.has(name))
      stats.set(name, { runs: 0, lastRunAt: null, lastResult: null, lastError: null })
    return plugin
  }

  async function run(name, payload = {}) {
    const plugin = plugins.get(name)
    if (!plugin) throw httpErr(`Unknown mirror plugin: ${name}`, 404)
    if (typeof plugin.run !== 'function') throw new Error(`Plugin ${name} has no run handler`)
    const st = stats.get(name)
    st.runs++
    st.lastRunAt = Date.now()
    st.lastError = null
    try {
      const result = await plugin.run(payload, ctxFor(name))
      st.lastResult = result
      onchange?.()
      return result
    } catch (err) {
      st.lastError = err.message
      throw err
    }
  }

  register({
    name: 'http-acquire',
    description: 'Durable HTTP/HTTPS stream acquirer backed by jobs.json',
    async run(payload, ctx) {
      const { id, title, source, channel = mirrorChannel, dedupe = false } = payload || {}
      if (dedupe && id && (await ctx.has({ id })))
        return { skipped: true, id, reason: 'already_present' }
      return { queued: true, job: ctx.enqueue({ id, title, source, channel }) }
    },
    info() {
      const list = acquirer ? acquirer.list() : []
      return {
        totalJobs: list.length,
        activeJobs: list.filter((j) => ACTIVE_JOB_STATUSES.has(j.status)).length,
        doneJobs: list.filter((j) => j.status === 'done').length
      }
    }
  })

  register({
    name: 'channel-backfill',
    description:
      "Backfills previously saved local tracker blobs into this relay's single-writer channel with zero byte duplication",
    async run() {
      if (!isWritableNode()) return { backfilled: 0, skipped: true }
      return node.syncLocalChannel()
    }
  })

  let rechunkProgress = {
    running: false,
    total: 0,
    migrated: 0,
    deduped: 0,
    remaining: 0,
    migratedBytes: 0,
    currentId: null,
    currentTitle: null
  }
  register({
    name: 'blob-rechunk',
    description:
      'Re-chunks legacy variable-block local blobs into uniform 512 KiB blocks with SHA-256 verification and space reclamation',
    async run(payload = {}) {
      if (rechunkProgress.running) return { busy: true, ...rechunkProgress }
      if (typeof node.rechunkLegacyBlobs !== 'function') return { skipped: true }
      rechunkProgress = { ...rechunkProgress, running: true }
      try {
        const res = await node.rechunkLegacyBlobs({
          id: typeof payload?.id === 'string' && payload.id.trim() ? payload.id.trim() : null,
          foreground: Boolean(payload?.foreground),
          limit:
            Number.isFinite(Number(payload?.limit)) && Number(payload.limit) > 0
              ? Number(payload.limit)
              : Infinity,
          onMigrate: (oldTag, target) => {
            acquirer?.repointBlob?.(oldTag, target)
          },
          onProgress: (p) => {
            rechunkProgress = { running: true, ...p }
          }
        })
        rechunkProgress = { running: false, ...res, currentId: null, currentTitle: null }
        return res
      } finally {
        rechunkProgress.running = false
      }
    },
    info() {
      return { ...rechunkProgress }
    }
  })

  // One level only. Do not follow symlinked folders or import system metadata as clips.
  const SKIP_NAME = /^[.@]/
  const cmpName = (a, b) => {
    if (a.name < b.name) return -1
    if (a.name > b.name) return 1
    return 0
  }
  function listMedia(root) {
    const out = []
    let entries
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      return out
    }
    for (const dirent of entries.sort(cmpName)) {
      const name = dirent.name
      if (SKIP_NAME.test(name)) continue
      const full = join(root, name)
      if (dirent.isDirectory()) {
        let kids
        try {
          kids = readdirSync(full, { withFileTypes: true })
        } catch {
          continue
        }
        for (const kid of kids.sort(cmpName)) {
          if (SKIP_NAME.test(kid.name) || kid.isDirectory() || !MEDIA_FILE.test(kid.name)) continue
          const path = join(full, kid.name)
          const st = statOf(path)
          if (st) out.push({ rel: `${name}/${kid.name}`, dir: name, full: path, st })
        }
        continue
      }
      if (!MEDIA_FILE.test(name)) continue
      const st = statOf(full)
      if (st) out.push({ rel: name, dir: null, full, st })
    }
    return out
  }
  function statOf(path) {
    try {
      const st = statSync(path)
      return st.isFile() && st.size > 0 ? st : null
    } catch {
      return null
    }
  }

  const stagingDir = join(storage, 'staging')
  let scanningWatchDir = false
  // Ledger keys of files whose channel write ran past its limit and still runs: no scan puts them a second time.
  const lateWrites = new Set()
  async function scanFolder(dir, ctx, prefix = '') {
    if (!dir || !existsSync(dir)) return { scanned: 0, ingested: 0, items: [] }
    if (scanningWatchDir) return { scanned: 0, ingested: 0, busy: true, items: [] }
    scanningWatchDir = true
    try {
      const root = resolve(dir)
      const files = listMedia(root)
      const albums = new Map()
      for (const file of files) {
        if (!file.dir) continue
        let album = albums.get(file.dir)
        if (!album) {
          album = []
          albums.set(file.dir, album)
        }
        file.position = album.push(file)
      }
      // Older ledgers keyed root files by basename.
      const ledgerKey = (f) => prefix + f.rel
      const unchanged = (f) => {
        if (lateWrites.has(ledgerKey(f))) return true
        const prev =
          watchLedger[ledgerKey(f)] || (f.dir || prefix ? null : watchLedger[basename(f.rel)])
        return Boolean(prev && prev.size === f.st.size && prev.mtimeMs === Math.trunc(f.st.mtimeMs))
      }
      // Avoid synchronous tag reads for unchanged albums.
      const identities = new Map()
      for (const [name, group] of albums)
        if (!group.every(unchanged))
          identities.set(name, await albumFor(group, root, ledgerKey, watchLedger))
      let scanned = 0
      const ingested = []
      const failed = []
      const late = []
      for (const f of files) {
        const { rel, dir: album, full, st } = f
        if (closed) break
        scanned++
        if (unchanged(f)) continue
        const key = ledgerKey(f)
        let sidecar = null
        try {
          sidecar = readJsonState(`${full}.json`, {
            onMissing: () => null,
            quarantine: false,
            validate: (val) => val !== null && typeof val === 'object' && !Array.isArray(val)
          })
        } catch (err) {
          logger.debug('mirror sidecar read failed:', err?.message || err)
        }
        try {
          const tags = album ? readHeadTags(full) : null
          const meta = inferMediaMeta(
            full,
            sidecar,
            tags,
            album ? { ...identities.get(album), position: f.position } : null
          )
          const op = await ctx.ingestStream({
            id: meta.id,
            title: meta.title,
            stream: createReadStream(full),
            channel: mirrorChannel,
            music: meta.music || null
          })
          recordIngest(key, st, op)
          ingested.push({
            file: basename(rel),
            rel,
            id: op.id,
            title: op.title,
            size: op.size,
            sha256: op.sha256
          })
        } catch (err) {
          if (err?.late) {
            lateWrites.add(key)
            // Only acknowledge late writes after recording the file that still matches the written bytes.
            const written = err.late
              .then(async (op) => {
                try {
                  const read = op && (await landedFile(full, op.sha256))
                  if (read) recordIngest(key, read, op)
                } catch (lateErr) {
                  logger.warn('mirror late ledger save failed:', lateErr?.message)
                }
                return op
              })
              .finally(() => lateWrites.delete(key))
            late.push({ file: basename(rel), rel, error: err.message, written })
          } else failed.push({ file: basename(rel), rel, error: err?.message || String(err) })
        }
      }
      return { scanned, ingested: ingested.length, failed, items: ingested, late }
    } finally {
      scanningWatchDir = false
    }
  }

  function recordIngest(key, st, op) {
    watchLedger[key] = {
      size: st.size,
      mtimeMs: Math.trunc(st.mtimeMs),
      id: op.id,
      blobs: op.blobs,
      sha256: op.sha256,
      ingestedAt: Date.now()
    }
    saveWatchLedger()
  }

  // Placement and scan start in one turn under the folder lock. Await late writes only after unlock.
  async function placeAndScan(
    dir,
    ctx,
    prefix,
    place,
    { cancelled = () => false, waitMs = importWaitMs, awaitLate = true } = {}
  ) {
    const end = Date.now() + waitMs
    while (scanningWatchDir) {
      if (closed || cancelled()) throw new Error('Cancelled')
      if (Date.now() >= end)
        throw httpErr(
          `Another import has held the folder for ${Math.ceil(waitMs / 1000)} s. Nothing was saved; try again when it finishes.`,
          503
        )
      await sleep(100)
    }
    // The folder also comes free when the relay closes (the running import stops between files) or the job was
    // cancelled in the last moment of the wait: neither may place anything.
    if (closed || cancelled()) throw new Error('Cancelled')
    place()
    const scan = await scanFolder(dir, ctx, prefix)
    // The sha256 that the ledger records for `rel` (in `dir`) when the record matches the file as it now is, or null.
    // A scan also skips a file whose write still runs (`lateWrites`): that file is not recorded.
    scan.recorded = (rel) => {
      const prev = watchLedger[prefix + rel]
      const st = prev && statSync(join(dir, rel), { throwIfNoEntry: false })
      return st && prev.size === st.size && prev.mtimeMs === Math.trunc(st.mtimeMs)
        ? prev.sha256
        : null
    }
    if (!awaitLate || !scan.late?.length) return scan
    const ops = scan.late.map(() => undefined)
    const landed = Promise.all(
      scan.late.map((it, i) =>
        it.written.then((op) => {
          ops[i] = op
        })
      )
    )
    let waiting = true
    const lateEnd = Date.now() + waitMs
    const bound = (async () => {
      while (waiting && !closed && !cancelled() && Date.now() < lateEnd) await sleep(100)
    })()
    await Promise.race([landed, bound])
    waiting = false
    const items = [...scan.items]
    const failed = [...scan.failed]
    const late = []
    scan.late.forEach((it, i) => {
      const { file, rel } = it
      const op = ops[i]
      if (op)
        items.push({ file, rel, id: op.id, title: op.title, size: op.size, sha256: op.sha256 })
      else if (op === null) failed.push({ file, rel, error: 'Adding to the library failed.' })
      else late.push(it)
    })
    return { ...scan, ingested: items.length, failed, items, late }
  }

  const hasSeparateStaging = () =>
    existsSync(stagingDir) && resolve(stagingDir) !== (watchDir ? resolve(watchDir) : '')

  async function scanWatchRoots(ctx, { poll = false } = {}) {
    const hasStaging = hasSeparateStaging()
    if (!watchDir && !hasStaging) {
      return poll
        ? null
        : { skipped: true, reason: 'watch_dir_not_configured', scanned: 0, ingested: 0, items: [] }
    }
    const a = watchDir ? await scanFolder(watchDir, ctx) : null
    const b = hasStaging ? await scanFolder(stagingDir, ctx, 'staging:') : null
    if (poll && !a && !b) return null
    return {
      scanned: (a?.scanned || 0) + (b?.scanned || 0),
      ingested: (a?.ingested || 0) + (b?.ingested || 0),
      ...(!poll && (a?.busy || b?.busy) ? { busy: true } : {}),
      items: [...(a?.items || []), ...(b?.items || [])]
    }
  }

  register({
    name: 'watch-dir',
    description:
      'Ingests media files dropped into the import folder (PEARTUBE_WATCH_DIR) once, tracking fingerprints in mirror-watch.json',
    run: (_payload, ctx) => scanWatchRoots(ctx),
    poll: (ctx) => scanWatchRoots(ctx, { poll: true }),
    // /v1/plugins is public: say whether a folder is watched, never which.
    info: () => ({ watching: Boolean(watchDir), trackedFiles: Object.keys(watchLedger).length })
  })

  const configuredFeeds = [...feeds]
  async function mirrorFeedItems(items, headers, ctx) {
    let enqueued = 0
    let skipped = 0
    const jobs = []
    // Prefer a followed public copy over fetching the same bytes from the feed.
    let bySha = null
    const copyOf = async (sha256) => {
      if (!bySha) {
        bySha = new Map()
        for (const e of await ctx.node.search(null))
          if (e.sha256 && !e.private && !e.locked && !e.epoch) bySha.set(e.sha256, e)
      }
      const e = bySha.get(sha256)
      const op = e
        ? await ctx.node
            .findEntry(e.key)
            .catch(logQuiet('mirror feed copyOf findEntry failed:', null))
        : null
      return op?.blobs && op.blob && !op.wrappedKey && !op.epoch ? { ...op, key: e.key } : null
    }
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const id = String(item.id || '').toLowerCase()
      if (!ID.test(id)) continue
      const sha256 =
        typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(item.sha256)
          ? item.sha256.toLowerCase()
          : null
      if (await ctx.has({ id, sha256 })) {
        skipped++
        continue
      }
      const url = item.source?.url || item.url || item.streamUrl
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
        skipped++
        continue
      }
      const job = ctx.enqueue({
        id,
        title: item.title || id,
        source: { url, headers: { ...headers, ...(item.source?.headers || item.headers) } },
        channel: mirrorChannel,
        existing: sha256 ? await copyOf(sha256) : null
      })
      enqueued++
      jobs.push(job)
    }
    return { enqueued, skipped, jobs }
  }

  register({
    name: 'feed-mirror',
    description:
      'Mirrors remote JSON manifests or peer PearTube relay /v1/entries catalogs with idempotent deduplication',
    async run(payload, ctx) {
      if (Array.isArray(payload?.items))
        return mirrorFeedItems(payload.items, payload.headers || {}, ctx)
      const targetUrls = payload?.url ? [payload.url] : configuredFeeds
      let enqueued = 0
      let skipped = 0
      for (const u of targetUrls) {
        const data = await fetchJson(u, payload?.headers || {})
        let list = []
        if (Array.isArray(data)) list = data
        else if (Array.isArray(data?.items)) list = data.items
        else if (Array.isArray(data?.results)) list = data.results
        const res = await mirrorFeedItems(list, payload?.headers || {}, ctx)
        enqueued += res.enqueued
        skipped += res.skipped
      }
      return { feeds: targetUrls.length, enqueued, skipped }
    },
    async poll(ctx) {
      if (!configuredFeeds.length) return null
      return this.run({}, ctx)
    },
    // Feed URLs can carry access tokens; they stay in settings.json.
    info: () => ({ feeds: configuredFeeds.length })
  })

  let allowReplicateKeys = null
  let replicateEnabled = false
  function setReplicate(value) {
    allowReplicateKeys =
      Array.isArray(value) && value.length
        ? new Set(value.map((k) => String(k).trim().toLowerCase()).filter(Boolean))
        : null
    replicateEnabled =
      Boolean(value) && (!Array.isArray(value) || Boolean(allowReplicateKeys?.size))
  }
  setReplicate(replicate)
  const activeReplicaRanges = new Set()
  const deadReplicaCores = new Map()
  let replicating = false
  let replicateRerun = false
  const repState = {
    replicatedEntries: 0,
    totalEntries: 0,
    replicatedBytes: 0,
    targetBytes: 0,
    activeSlices: 0,
    activeTitles: [],
    skippedDiskFull: 0,
    skippedUnavailable: 0
  }

  function freeDiskBytes() {
    try {
      const st = statfsSync(storage)
      return Number(st.bavail) * Number(st.bsize)
    } catch {
      return Infinity
    }
  }

  // One shared pacer for every replica worker: greedy backfill must leave seeders and this disk room for viewers.
  let replicateBytesPerMs = replicateMbps > 0 ? replicateMbps * 125 : 0
  let replicatePaceAt = 0
  async function paceReplica(bytes) {
    if (!replicateBytesPerMs || bytes <= 0) return
    const now = Date.now()
    const start = Math.max(now, replicatePaceAt)
    replicatePaceAt = start + bytes / replicateBytesPerMs
    if (start > now) await sleep(start - now)
  }

  const countLocal = (core, offset, length) =>
    core.length > offset
      ? core.count(offset, Math.min(offset + length, core.length))
      : Promise.resolve(0)

  const peersBusy = () => traffic.peersBusy()
  async function waitWhilePeersBusy() {
    while (!closed && peersBusy()) await sleep(500)
  }

  async function downloadReplicaSlice(
    core,
    slice,
    minFreeBytes,
    stallMs,
    onProgress = null,
    onQuiet = null
  ) {
    const endBlock = slice.blockOffset + slice.blockLength
    const countHave = () => countLocal(core, slice.blockOffset, slice.blockLength)
    let lastHave = await countHave()
    if (lastHave >= slice.blockLength) return { ok: true, bytes: slice.size }
    const avgBlock = slice.blockLength > 0 ? Math.max(4096, slice.size / slice.blockLength) : 65536
    const winBlocks = Math.max(16, Math.min(256, Math.ceil((16 * 1024 * 1024) / avgBlock)))
    const cursor = slice.blockOffset
    const openWin = async (start) => {
      if (start >= endBlock) return null
      const end = Math.min(endBlock, start + winBlocks)
      const have = await countLocal(core, start, end - start)
      await paceReplica((end - start - have) * avgBlock)
      await waitWhilePeersBusy()
      if (closed) return null
      const handle = {
        start,
        end,
        range: core.download({ start, end, linear: true }),
        done: false,
        err: null
      }
      activeReplicaRanges.add(handle.range)
      handle.range.done().then(
        () => {
          handle.done = true
        },
        (err) => {
          handle.err = err
          handle.done = true
        }
      )
      return handle
    }
    const closeWin = (h) => {
      if (!h) return
      activeReplicaRanges.delete(h.range)
      h.range.destroy()
    }
    await waitWhilePeersBusy()
    let cur = await openWin(cursor)
    let next = cur && cur.end < endBlock ? await openWin(cur.end) : null
    let lastProgressAt = Date.now()
    try {
      while (cur && !closed) {
        while (!cur.done && !closed) {
          await sleep(250)
          if (peersBusy()) {
            // Drop the windows so no requests sit queued at the seeder, then pick up from this window's start.
            const resumeAt = cur.start
            closeWin(cur)
            closeWin(next)
            cur = next = null
            await waitWhilePeersBusy()
            if (closed) return { ok: false, reason: 'closed' }
            lastProgressAt = Date.now()
            cur = await openWin(resumeAt)
            next = cur && cur.end < endBlock ? await openWin(cur.end) : null
            if (!cur) return { ok: false, reason: 'closed' }
            continue
          }
          const nowHave = await countHave()
          if (nowHave > lastHave) {
            lastHave = nowHave
            lastProgressAt = Date.now()
            onProgress?.(nowHave)
            if (freeDiskBytes() < Math.max(minFreeBytes * 0.5, 4 * 1024 * 1024 * 1024)) {
              return { ok: false, reason: 'disk_full' }
            }
          } else {
            const quietMs = Date.now() - lastProgressAt
            if (quietMs >= stallMs) return { ok: false, reason: 'stalled' }
            if (quietMs >= REPLICA_LOOKUP_AFTER_MS) onQuiet?.()
          }
        }
        if (cur.err || closed) return { ok: false, reason: closed ? 'closed' : 'error' }
        const nowHave = await countHave()
        if (nowHave > lastHave) {
          lastHave = nowHave
          lastProgressAt = Date.now()
          onProgress?.(nowHave)
        }
        closeWin(cur)
        cur = next
        next = cur && cur.end < endBlock ? await openWin(cur.end) : null
      }
      return { ok: (await countHave()) >= slice.blockLength, bytes: slice.size }
    } finally {
      closeWin(cur)
      closeWin(next)
    }
  }

  async function runReplicatePass(payload = {}) {
    const minFreeBytes =
      payload?.minFreeBytes != null ? Number(payload.minFreeBytes) : replicateMinFreeBytes
    const stallMs = payload?.stallMs != null ? Number(payload.stallMs) : replicateStallMs
    const filterSet =
      Array.isArray(payload?.sources) && payload.sources.length
        ? new Set(payload.sources.map((k) => String(k).trim().toLowerCase()))
        : allowReplicateKeys
    const baseItems = await node.search()
    const channelSources =
      node.listSources?.().filter((s) => s.kind === 'channel' && !s.writable) || []
    const channelItems = (
      await Promise.all(
        channelSources.map((s) =>
          node
            .search(null, { source: s.key })
            .catch(logQuiet('mirror replicate channel search failed:', []))
        )
      )
    ).flat()
    const allItems = [...baseItems, ...channelItems]
    const sliceMap = new Map()
    for (const item of allItems) {
      if (item.local || !item.magnetUrl) continue
      let parsed
      try {
        parsed = parseUri(item.magnetUrl)
      } catch {
        continue
      }
      const entry = parsed?.entry
      const b = entry?.blob
      if (!entry?.blobs || !b || !(b.blockLength > 0)) continue
      const tag = `${entry.blobs}:${b.blockOffset}:${b.blockLength}`
      let rec = sliceMap.get(tag)
      if (!rec) {
        rec = {
          tag,
          id: item.id,
          title: item.title || item.id,
          size: item.size || b.byteLength || 0,
          blobs: entry.blobs,
          blockOffset: b.blockOffset,
          blockLength: b.blockLength,
          inChannel: false,
          owners: new Set([entry.blobs])
        }
        sliceMap.set(tag, rec)
      }
      if (item.source) rec.owners.add(String(item.source).toLowerCase())
      if (item.sourceKind === 'channel') rec.inChannel = true
      if (
        typeof item.key === 'string' &&
        !item.key.startsWith('channel:') &&
        !item.key.startsWith('watch/')
      ) {
        const rawKey = item.key.replace(/^tracker:[0-9a-f]{64}\//i, '')
        const writer = rawKey.split('/')[1]
        if (writer) rec.owners.add(writer.toLowerCase())
      }
    }
    const slices = [...sliceMap.values()].filter(
      (s) => !filterSet || [...s.owners].some((o) => filterSet.has(o))
    )
    repState.totalEntries = slices.length
    repState.targetBytes = slices.reduce((sum, s) => sum + s.size, 0)
    let doneEntries = 0
    let doneBytes = 0
    let skippedFull = 0
    let skippedDead = 0
    let inflightMissingBytes = 0
    const pending = []
    // Finish counting each core before opening the next; opening more can evict idle cores.
    const byCore = new Map()
    for (const s of slices) {
      const list = byCore.get(s.blobs)
      if (list) list.push(s)
      else byCore.set(s.blobs, [s])
    }
    for (const [hex, list] of byCore) {
      if (closed) break
      const core = await node
        .blobCore(hex)
        .catch(logQuiet('mirror replicate blobCore open failed:', null))
      if (!core) {
        skippedDead += list.length
        continue
      }
      for (const s of list) {
        const have = await countLocal(core, s.blockOffset, s.blockLength)
        if (have >= s.blockLength) {
          doneEntries++
          doneBytes += s.size
          continue
        }
        doneBytes += scaledSliceBytes(have, s.blockLength, s.size)
        s.known =
          core.length >= s.blockOffset + s.blockLength ||
          Boolean(core.peers?.some((p) => (p.remoteLength || 0) > s.blockOffset))
        pending.push(s)
      }
    }
    pending.sort((a, b) => {
      if (a.inChannel !== b.inChannel) return a.inChannel ? -1 : 1
      if (a.known !== b.known) return a.known ? -1 : 1
      return a.blobs.localeCompare(b.blobs) || a.blockOffset - b.blockOffset
    })

    repState.replicatedEntries = doneEntries
    repState.replicatedBytes = doneBytes
    repState.skippedDiskFull = 0
    repState.skippedUnavailable = skippedDead

    let idx = 0
    const activeTitles = new Set()
    const lookedUp = new Map() // core key -> slices of this pass that look it up now
    const workerCount = Math.max(1, Math.min(replicateConcurrency, pending.length))
    async function worker() {
      while (!closed && replicateEnabled) {
        const s = pending[idx++]
        if (!s) break
        const now = Date.now()
        if ((deadReplicaCores.get(s.blobs) || 0) > now) {
          skippedDead++
          repState.skippedUnavailable = skippedDead
          continue
        }
        const core = await node
          .blobCore(s.blobs)
          .catch(logQuiet('mirror worker blobCore open failed:', null))
        if (!core) {
          skippedDead++
          repState.skippedUnavailable = skippedDead
          continue
        }
        const have = await countLocal(core, s.blockOffset, s.blockLength)
        if (have >= s.blockLength) {
          doneEntries++
          repState.replicatedEntries = doneEntries
          continue
        }
        const priorPartial = scaledSliceBytes(have, s.blockLength, s.size)
        const missingBytes = Math.max(0, s.size - priorPartial)
        if (freeDiskBytes() - inflightMissingBytes - missingBytes < minFreeBytes) {
          // A catalog gap can contain a saved film on the same core.
          skippedFull++
          repState.skippedDiskFull = skippedFull
          continue
        }
        inflightMissingBytes += missingBytes
        const label = `${s.id} · ${s.title}`
        activeTitles.add(label)
        repState.activeSlices = activeTitles.size
        repState.activeTitles = [...activeTitles]
        let reportedDelta = 0
        let looked = false
        // Only join the public topic when existing channel peers cannot serve a slice.
        const lookUp = () => {
          if (looked) return
          looked = true
          lookedUp.set(s.blobs, (lookedUp.get(s.blobs) || 0) + 1)
          node.lookupContent?.(s.blobs)
        }
        try {
          const res = await downloadReplicaSlice(
            core,
            s,
            minFreeBytes,
            stallMs,
            (nowHave) => {
              const curBytes = scaledSliceBytes(nowHave, s.blockLength, s.size)
              const nextDelta = Math.max(0, curBytes - priorPartial)
              if (nextDelta > reportedDelta) {
                doneBytes += nextDelta - reportedDelta
                reportedDelta = nextDelta
                repState.replicatedBytes = doneBytes
              }
            },
            lookUp
          )
          const afterBytes = scaledSliceBytes(
            await countLocal(core, s.blockOffset, s.blockLength),
            s.blockLength,
            s.size
          )
          const finalDelta = Math.max(0, afterBytes - priorPartial)
          if (finalDelta > reportedDelta) {
            doneBytes += finalDelta - reportedDelta
            repState.replicatedBytes = doneBytes
          }
          if (res.ok) {
            doneEntries++
            repState.replicatedEntries = doneEntries
            deadReplicaCores.delete(s.blobs)
            onchange?.()
          } else if (res.reason === 'stalled') {
            const st = node.status()
            const hasAnyPeers = st.peers + st.lanPeers > 0
            deadReplicaCores.set(s.blobs, Date.now() + (hasAnyPeers ? 5 * 60_000 : 15_000))
            skippedDead++
            repState.skippedUnavailable = skippedDead
          } else if (res.reason === 'disk_full') {
            skippedFull++
            repState.skippedDiskFull = skippedFull
          }
        } finally {
          inflightMissingBytes = Math.max(0, inflightMissingBytes - missingBytes)
          activeTitles.delete(label)
          repState.activeSlices = activeTitles.size
          repState.activeTitles = [...activeTitles]
          if (looked) {
            const left = lookedUp.get(s.blobs) - 1
            if (left > 0) lookedUp.set(s.blobs, left)
            else {
              lookedUp.delete(s.blobs)
              node.releaseContent?.(s.blobs)
            }
          }
        }
      }
    }
    if (pending.length > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
    }
    return {
      totalEntries: slices.length,
      replicatedEntries: doneEntries,
      replicatedBytes: doneBytes,
      targetBytes: repState.targetBytes,
      freeDiskBytes: freeDiskBytes(),
      skippedDiskFull: skippedFull,
      skippedUnavailable: skippedDead
    }
  }

  register({
    name: 'p2p-replicate',
    description:
      'Replicates remote Hyperblobs slices across P2P/LAN up to a free-disk reserve with zero duplicate catalog entries',
    async run(payload) {
      if (!replicateEnabled) return { running: false, ...this.info() }
      if (replicating) {
        replicateRerun = true
        return { running: true, ...this.info() }
      }
      replicating = true
      try {
        let result
        do {
          replicateRerun = false
          result = await runReplicatePass(payload)
        } while (replicateRerun && replicateEnabled && !closed && !payload?.once)
        return result
      } finally {
        replicating = false
      }
    },
    async poll() {
      if (!replicateEnabled || replicating) return null
      return this.run({})
    },
    async stop() {
      for (const r of activeReplicaRanges) r.destroy()
      activeReplicaRanges.clear()
    },
    info: () => ({
      enabled: replicateEnabled,
      replicating,
      minFreeBytes: replicateMinFreeBytes,
      freeDiskBytes: freeDiskBytes(),
      waitingForViewers: peersBusy(),
      ...repState
    })
  })

  let hrOpts = {}
  if (typeof hiverelay === 'boolean') hrOpts = { discover: hiverelay }
  else if (typeof hiverelay === 'string' || Array.isArray(hiverelay)) hrOpts = { relays: hiverelay }
  else if (hiverelay && typeof hiverelay === 'object') hrOpts = hiverelay
  const traffic = createTrafficGate({ node, uploadMbps: hrOpts.uploadMbps })
  const hiverelayPlugin = register(
    createHiverelaySeeder({
      node,
      ...hrOpts,
      traffic,
      onchange
    })
  )

  const mediaCheckedFile = join(storage, 'media-checked.json')
  const mediaChecked = new Map()
  try {
    const saved = readJsonState(mediaCheckedFile, {
      onMissing: () => null,
      validate: (val) =>
        Boolean(
          val &&
          typeof val === 'object' &&
          !Array.isArray(val) &&
          val.version === 1 &&
          val.checked &&
          typeof val.checked === 'object' &&
          !Array.isArray(val.checked)
        )
    })
    if (saved) {
      for (const [k, v] of Object.entries(saved.checked))
        if (typeof v === 'boolean') mediaChecked.set(k, v)
    }
  } catch (err) {
    logger.error('mirror media-checked load failed:', err?.message || err)
  }
  let mediaCheckEnabled = Boolean(mediaCheck)
  let mediaChecking = false
  function saveMediaChecked() {
    writeJsonState(
      mediaCheckedFile,
      { version: 1, checked: Object.fromEntries(mediaChecked) },
      { mode: 0o600, spaces: 0 }
    )
  }
  async function readFirstBlock(entry) {
    const core = node.store.get({ key: b4a.from(entry.blobs, 'hex'), active: false })
    try {
      await core.ready()
      return await core.get(entry.blob.blockOffset, { wait: false })
    } finally {
      await core.close().catch(logQuiet('mirror media-check core close failed:'))
    }
  }
  register({
    name: 'media-check',
    description: 'Checks once that each held public file is media, so global search can offer it',
    async run() {
      if (!mediaCheckEnabled || mediaChecking) return { busy: mediaChecking }
      mediaChecking = true
      let checked = 0
      try {
        const held = new Set()
        let whole = true
        let savedAt = Date.now()
        for (const entry of await node.publicEntries()) {
          const key = `${entry.blobs}:${entry.blob.blockOffset}`
          held.add(key)
          if (mediaChecked.has(key)) continue
          if (loopBackoff.backoff()) await loopBackoff.wait()
          await sleep(traffic.info().servingViewers ? 5000 : 500)
          if (closed || !mediaCheckEnabled) {
            whole = false
            break
          }
          const head = await readFirstBlock(entry).catch(
            logQuiet('mirror readFirstBlock failed:', null)
          )
          if (!head) continue // not on this disk after all: the next run tries again
          mediaChecked.set(key, Boolean(mediaFormat(head)))
          checked++
          if (Date.now() - savedAt > 10_000) {
            saveMediaChecked()
            savedAt = Date.now()
          }
        }
        let dropped = 0
        if (whole)
          for (const key of mediaChecked.keys())
            if (!held.has(key)) {
              mediaChecked.delete(key)
              dropped++
            }
        if (checked || dropped) saveMediaChecked()
        return { checked, dropped }
      } finally {
        mediaChecking = false
      }
    },
    async poll() {
      if (!mediaCheckEnabled || mediaChecking) return null
      return this.run()
    },
    info() {
      let media = 0
      for (const v of mediaChecked.values()) if (v) media++
      return {
        enabled: mediaCheckEnabled,
        checking: mediaChecking,
        checkedFiles: mediaChecked.size,
        mediaFiles: media
      }
    }
  })

  const slskStaging = watchDir && writableDir(watchDir) ? resolve(watchDir) : stagingDir
  let slskStagingLabel = 'import folder'
  if (slskStaging === stagingDir) {
    slskStagingLabel = watchDir ? 'storage (import folder is read-only)' : 'storage'
  }
  console.error(
    JSON.stringify({
      msg: 'soulseek staging root',
      root: slskStaging,
      sweptAs: slskStaging === stagingDir ? 'staging:' : 'watch-dir'
    })
  )
  const scanStaged = (place, ctx, opts) =>
    placeAndScan(
      slskStaging,
      ctx,
      watchDir && resolve(watchDir) === resolve(slskStaging) ? '' : 'staging:',
      place,
      opts
    )
  const fetchBytes = (url, opts = {}) =>
    send(url, {
      binary: true,
      timeoutMs: opts.timeoutMs || 12_000,
      maxBytes: opts.maxBytes || 4 * 1024 * 1024,
      headers: opts.headers || {}
    })
  const providerBaseOpts = {
    storage,
    stagingRoot: slskStaging,
    stagingLabel: slskStagingLabel,
    placeAndScan: scanStaged,
    onchange
  }
  const soulseekPlugin = register(
    createSoulseekPlugin({
      ...providerBaseOpts,
      slskUser,
      slskPass,
      slskServer,
      slskListenPort,
      slskShare,
      slskShareMaxFiles,
      ...soulseekOpts
    })
  )
  register(
    createYoutubePlugin({
      ...providerBaseOpts,
      info: youtube?.info || null,
      download: youtube?.download || null,
      fetchBytes: (url) => send(url, { binary: true, timeoutMs: 8000, maxBytes: 512 * 1024 })
    })
  )
  register(
    createSoundcloudPlugin({
      ...providerBaseOpts,
      download: soundcloud?.download || youtube?.download || null,
      fetchBytes: soundcloud?.fetchBytes || fetchBytes,
      siteBase: soundcloud?.siteBase,
      apiBase: soundcloud?.apiBase,
      searchTracks: soundcloud?.searchTracks
    })
  )
  register(
    createRumblePlugin({
      ...providerBaseOpts,
      download: rumble?.download || youtube?.download || null,
      fetchBytes: rumble?.fetchBytes || fetchBytes,
      ubitInfo: rumble?.info || youtube?.info || null,
      searchBase: rumble?.searchBase,
      siteOrigin: rumble?.siteOrigin
    })
  )

  if (pluginsDir && existsSync(pluginsDir)) {
    for (const file of readdirSync(pluginsDir).sort()) {
      if (!file.endsWith('.mjs') && !file.endsWith('.js')) continue
      try {
        const mod = await import(`file://${resolve(pluginsDir, file)}`)
        const plug =
          typeof mod.default === 'function'
            ? await mod.default({ storage, node })
            : mod.default || mod
        if (plug?.name) register(plug)
      } catch (err) {
        console.error(
          JSON.stringify({ msg: 'plugin load error', file, error: err?.message || String(err) })
        )
      }
    }
  }

  let timer = null
  onstarting?.({ close })
  const canWrite = isWritableNode()
  if (mirrorChannel && !closed && canWrite) await runQuiet('channel-backfill')
  if (rechunk && !closed) {
    runQuiet('blob-rechunk')
  } else if (!closed) {
    node
      .rechunkLegacyBlobs?.({ limit: 0 })
      .then((res) => {
        if (!rechunkProgress.running)
          rechunkProgress = { ...rechunkProgress, ...res, running: false }
      })
      .catch(logQuiet('mirror rechunk probe failed:'))
  }
  if (watchDir && canWrite && !closed) {
    mkdirSync(watchDir, { recursive: true })
    await runQuiet('watch-dir')
  }
  if (canWrite && hasSeparateStaging() && !closed) {
    await scanFolder(stagingDir, ctxFor('watch-dir'), 'staging:').catch(
      logQuiet('mirror startup staging scan failed:')
    )
  }
  if (configuredFeeds.length && !closed) runQuiet('feed-mirror')
  if (replicateEnabled && !closed) runQuiet('p2p-replicate')
  if (hiverelayPlugin.enabled() && !closed) runQuiet('hiverelay-seed')
  if (mediaCheckEnabled && !closed) runQuiet('media-check')
  if (!closed) soulseekPlugin.resumePersisted?.(ctxFor('soulseek'))

  timer =
    pollIntervalMs > 0 && !closed
      ? setInterval(async () => {
          if (closed) return
          for (const [name, p] of plugins) {
            if (typeof p.poll !== 'function') continue
            try {
              const res = await p.poll(ctxFor(name))
              if (res) {
                const st = stats.get(name)
                st.lastRunAt = Date.now()
                st.lastResult = res
              }
            } catch (err) {
              const st = stats.get(name)
              st.lastError = err.message
            }
          }
        }, pollIntervalMs)
      : null
  timer?.unref?.()

  function list() {
    return [...plugins.entries()].map(([name, p]) => ({
      name,
      description: p.description || '',
      searchable: typeof p.search === 'function',
      ...(typeof p.info === 'function' ? p.info() : {}),
      ...stats.get(name)
    }))
  }

  function configure({
    feeds: nextFeeds,
    replicate: rep,
    replicateMinFreeBytes: minFree,
    replicateMbps: mbps,
    mediaCheck: check,
    slskUser: nextSlskUser,
    slskPass: nextSlskPass,
    slskServer: nextSlskServer
  } = {}) {
    if (check !== undefined && Boolean(check) !== mediaCheckEnabled) {
      mediaCheckEnabled = Boolean(check)
      if (mediaCheckEnabled) runQuiet('media-check')
    }
    if (Array.isArray(nextFeeds) && JSON.stringify(nextFeeds) !== JSON.stringify(configuredFeeds)) {
      const added = nextFeeds.filter((u) => !configuredFeeds.includes(u))
      configuredFeeds.splice(0, configuredFeeds.length, ...nextFeeds)
      for (const url of added) runQuiet('feed-mirror', { url })
    }
    if (Number.isFinite(minFree)) replicateMinFreeBytes = minFree
    if (Number.isFinite(mbps)) replicateBytesPerMs = mbps > 0 ? mbps * 125 : 0
    if (rep !== undefined) {
      const was = replicateEnabled
      setReplicate(rep)
      if (was && !replicateEnabled) {
        for (const r of activeReplicaRanges) r.destroy()
        activeReplicaRanges.clear()
      }
      if (replicateEnabled) runQuiet('p2p-replicate')
    }
    if (nextSlskUser !== undefined || nextSlskPass !== undefined || nextSlskServer !== undefined) {
      soulseekPlugin.configure({
        slskUser: nextSlskUser,
        slskPass: nextSlskPass,
        slskServer: nextSlskServer
      })
    }
    onchange?.()
  }

  // A synchronous stop can reenter close() but must not await itself.
  // After its first await, the host cannot distinguish it from an independent caller.
  function close() {
    if (stopCaller) {
      closeCallers.add(stopCaller)
      return othersStopped
    }
    if (closed) return closed
    const { promise, resolve } = Promise.withResolvers()
    closed = promise
    resolve(stopAll())
    return closed
  }

  async function stopAll() {
    clearInterval(timer)
    // Cancel parked work in this turn. Keep the node available until every stop has settled.
    const others = Promise.withResolvers()
    othersStopped = others.promise
    const stops = [...plugins.values()].map((plugin) => {
      stopCaller = plugin
      const stop = (async () => plugin.stop?.())()
      stopCaller = null
      return { plugin, stop }
    })
    // A stop's own close() must not wait for that stop, so this promise covers only the other plugins.
    others.resolve(
      Promise.allSettled(stops.filter((s) => !closeCallers.has(s.plugin)).map((s) => s.stop)).then(
        () => {}
      )
    )
    const stopped = await Promise.allSettled(stops.map((s) => s.stop))
    loopBackoff.destroy()
    traffic.stop()
    const errors = stopped.filter((r) => r.status === 'rejected').map((r) => r.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, `${errors.length} plugins failed to stop`)
  }

  const isMedia = (key) => mediaChecked.get(key) === true

  // An explicit mirror list, even empty, overrides a legacy album pin.
  // Unreadable lists never authorize deletion.
  function mirroredHere(full, root) {
    const folder = dirname(full)
    if (resolve(folder) === resolve(root)) return false
    try {
      const list = readJsonState(join(folder, MIRRORED_LIST), {
        onMissing: () => null,
        quarantine: false,
        validate: (val) => Array.isArray(val)
      })
      if (list) return list.includes(basename(full))
    } catch (err) {
      logger.debug('mirror list read failed, keeping the file:', err?.message || err)
      return false
    }
    return existsSync(join(folder, ALBUM_PIN))
  }
  function dropEmptyAlbumFolder(folder, root) {
    if (resolve(folder) === resolve(root)) return
    try {
      const list = join(folder, MIRRORED_LIST)
      const left = readdirSync(folder)
      if (left.some((n) => n !== ALBUM_PIN && n !== MIRRORED_LIST)) {
        if (left.includes(MIRRORED_LIST)) {
          const existing = readJsonState(list, {
            onMissing: () => null,
            validate: (val) => Array.isArray(val)
          })
          if (existing) {
            writeJsonState(
              list,
              existing.filter((n) => left.includes(n)),
              { spaces: 0 }
            )
          }
        }
        return
      }
      for (const n of left) unlinkSync(join(folder, n))
      rmdirSync(folder)
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        logger.debug('mirror empty album cleanup failed:', err?.message || err)
      }
    }
  }
  async function forgetImported(gone) {
    const want = new Set(gone.map((g) => `${g.id}/${g.sha256}`))
    const out = new Map()
    for (let i = 0; scanningWatchDir && i < 600; i++) await sleep(100)
    scanningWatchDir = true
    try {
      let changed = false
      for (const [ledgerKey, row] of Object.entries(watchLedger)) {
        const fk = `${row.id}/${row.sha256}`
        if (!want.has(fk)) continue
        const staged = ledgerKey.startsWith('staging:')
        const root = staged ? stagingDir : watchDir
        const full = root ? resolve(root, staged ? ledgerKey.slice(8) : ledgerKey) : ''
        const inside = full && full.startsWith(resolve(root) + sep)
        if (!inside || !(staged || mirroredHere(full, root))) {
          if (!out.has(fk)) out.set(fk, 'kept')
          continue
        }
        try {
          // Another file may have replaced the recorded one at this path; delete only the recorded bytes.
          if (!(await isRecordedFile(full, row, root))) {
            if (!out.has(fk)) out.set(fk, 'kept')
            continue
          }
          unlinkSync(full)
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            if (!out.has(fk)) out.set(fk, 'kept')
            continue
          }
        }
        try {
          unlinkSync(`${full}.json`)
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            logger.debug('mirror sidecar unlink failed:', err?.message || err)
          }
        }
        delete watchLedger[ledgerKey]
        changed = true
        dropEmptyAlbumFolder(dirname(full), root)
        out.set(fk, 'deleted')
      }
      if (changed) saveWatchLedger()
    } finally {
      scanningWatchDir = false
    }
    return out
  }

  // A catalog row can report owned bytes even when the blocks are missing. Check the actual slice.
  async function stagedCopies({ drop = false } = {}) {
    const out = { files: 0, bytes: 0, copyFiles: 0, copyBytes: 0, droppedFiles: 0, droppedBytes: 0 }
    if (!existsSync(stagingDir) || (watchDir && resolve(watchDir) === resolve(stagingDir)))
      return out
    if (!lstatSync(stagingDir).isDirectory()) return out
    if (scanningWatchDir) throw new Error('An import is running; try again when it finishes.')
    scanningWatchDir = true
    try {
      for (const f of listMedia(resolve(stagingDir))) {
        out.files++
        out.bytes += f.st.size
        const row = watchLedger[`staging:${f.rel}`]
        if (!row || row.size !== f.st.size || row.mtimeMs !== Math.trunc(f.st.mtimeMs)) continue
        const item = (await node.search(row.id)).find(
          (e) =>
            e.id === row.id &&
            e.sha256 === row.sha256 &&
            e.size === f.st.size &&
            e.local &&
            !e.locked
        )
        if (!item) continue
        const op = await node.findEntry(item.key)
        if (!op?.blob || op.sha256 !== row.sha256 || op.size !== f.st.size) continue
        if (drop && !(await isRecordedFile(f.full, row, stagingDir))) continue
        const { blockOffset, blockLength } = op.blob
        if (
          !Number.isSafeInteger(blockOffset) ||
          blockOffset < 0 ||
          !Number.isSafeInteger(blockLength) ||
          blockLength <= 0
        )
          continue
        const core = node.store.get({
          key: b4a.from(op.blobs, 'hex'),
          active: false,
          createIfMissing: false
        })
        try {
          await core.ready()
          if (
            core.length < blockOffset + blockLength ||
            !(await core.has(blockOffset, blockOffset + blockLength))
          )
            continue
        } finally {
          await core.close()
        }
        out.copyFiles++
        out.copyBytes += f.st.size
        if (!drop) continue
        if (
          !lstatSync(stagingDir).isDirectory() ||
          (f.dir && !lstatSync(dirname(f.full)).isDirectory())
        )
          continue
        if (!sameFile(lstatSync(f.full), f.st)) continue
        unlinkSync(f.full)
        const sidecar = `${f.full}.json`
        if (existsSync(sidecar)) unlinkSync(sidecar)
        out.droppedFiles++
        out.droppedBytes += f.st.size
        if (f.dir) dropEmptyAlbumFolder(dirname(f.full), stagingDir)
      }
    } finally {
      scanningWatchDir = false
    }
    return out
  }

  const callProvider = (name, method, payload) => {
    const p = plugins.get(name)
    if (!p || typeof p[method] !== 'function') throw httpErr(`Unknown provider: ${name}`, 404)
    return p[method](payload, ctxFor(name))
  }
  const findProviderJob = (method, jobId, withCtx = false) => {
    for (const [name, p] of plugins) {
      const j = withCtx ? p[method]?.(jobId, ctxFor(name)) : p[method]?.(jobId)
      if (j) return j
    }
    return null
  }

  return {
    register,
    run,
    list,
    configure,
    close,
    isMedia,
    forgetImported,
    stagedCopies,
    providerThumb(name, id) {
      const p = plugins.get(name)
      return typeof p?.thumbnail === 'function' ? p.thumbnail(id) : null
    },
    searchProvider: (name, payload) => callProvider(name, 'search', payload),
    async searchSources({ query, sources, limit, timeoutMs } = {}, onSource = null) {
      const q = String(query || '').trim()
      if (!q) throw httpErr('query is required', 400)
      const known = [...plugins.entries()]
        .filter(([, p]) => typeof p.search === 'function')
        .map(([name]) => name)
      if (
        sources != null &&
        (!Array.isArray(sources) || !sources.length || sources.some((s) => typeof s !== 'string'))
      ) {
        throw httpErr(`sources must be a list of source names (known: ${known.join(', ')})`, 400)
      }
      const wanted = sources ? [...new Set(sources)] : known
      const unknown = wanted.find((name) => !known.includes(name))
      if (unknown) throw httpErr(`Unknown source: ${unknown} (known: ${known.join(', ')})`, 400)
      const deadline = Math.max(1000, Math.min(45_000, Number(timeoutMs) || 30_000))
      const parts = await Promise.all(
        wanted.map(async (name) => {
          let timer
          let part
          try {
            const res = await Promise.race([
              plugins.get(name).search({ query: q, ...(limit ? { limit } : {}) }, ctxFor(name)),
              new Promise((_resolve, reject) => {
                timer = setTimeout(
                  () => reject(httpErr(`No answer in ${Math.round(deadline / 1000)} s`, 504)),
                  deadline
                )
              })
            ])
            const results = (res?.candidates || []).map((c) => ({
              title:
                c.title ||
                String(c.filename || '')
                  .replace(/\\/g, '/')
                  .split('/')
                  .pop() ||
                '',
              lossy: c.lossy === true || LOSSY_FILE.test(String(c.filename || '')) ? true : null,
              ...c,
              source: name
            }))
            part = { source: name, results, truncated: Boolean(res?.truncated) }
          } catch (err) {
            part = {
              source: name,
              results: [],
              truncated: false,
              error: {
                source: name,
                status: Number(err?.status) || 502,
                message: String(err?.message || err).slice(0, 300)
              }
            }
          } finally {
            clearTimeout(timer)
          }
          onSource?.(part)
          return part
        })
      )
      return {
        query: q,
        sources: wanted,
        results: parts.flatMap((p) => p.results),
        bySource: Object.fromEntries(parts.map((p) => [p.source, p.results.length])),
        truncated: Object.fromEntries(parts.map((p) => [p.source, p.truncated])),
        errors: parts.filter((p) => p.error).map((p) => p.error)
      }
    },
    browseProvider: (name, payload) => callProvider(name, 'browse', payload),
    mirrorProvider: (name, payload) => callProvider(name, 'mirror', payload),
    listProviderJobs(names = null) {
      const out = []
      for (const [name, p] of plugins) {
        if (names && !names.includes(name)) continue
        if (typeof p.listJobs === 'function') out.push(...p.listJobs())
      }
      return out
    },
    getProviderJob: (jobId) => findProviderJob('getJob', jobId),
    cancelProviderJob: (jobId) => findProviderJob('cancelJob', jobId),
    retryProviderJob: (jobId) => findProviderJob('retryJob', jobId, true),
    wakeProviderJobs() {
      let count = 0
      for (const [name, p] of plugins) {
        count += Number(p.wakeJobs?.(ctxFor(name))) || 0
      }
      return count
    }
  }
}
