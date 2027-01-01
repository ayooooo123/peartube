import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import process from 'node:process'
import { basename, extname, join } from 'node:path'
import { ID, MAX_TITLE, MEDIA_FILE } from '../protocol.js'
import { albumKey } from '../tags.js'
import { formatAlbumDir, readHeadTags, safeSegment } from './staging.js'
import { cleanupDir, createPlacement, moveIntoPlace } from './soulseek-placement.js'
import { readJsonState, writeJsonState } from '../state-file.js'
import { logger } from '#logger'

export { moveIntoPlace, listPlaced, writeSidecar } from './soulseek-placement.js'

export const SOULSEEK_SEARCH_CAP = 200
const DEFAULT_SERVER = 'vps.slsknet.org:2271'
export const DEFAULT_LISTEN_PORT = 50300
export const DEFAULT_SHARE_MAX_FILES = 2000
const BROWSE_TIMEOUT_MS = 30_000
const BROWSE_TTL_MS = 5 * 60_000
const BROWSE_CACHE_MAX = 16
const SESSION_CLOSED = 'session-closed'
const NO_ANSWER_MS = 3 * 60_000
const NO_CONNECT_MS = 90_000
const DURABLE_RETRY_BACKOFF_MS = [5_000, 15_000, 45_000, 120_000, 300_000]
const MAX_AUTO_WAKE_RESUMES = 3
const STALE_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000
const JOBS_FILENAME = 'soulseek-jobs.json'

const httpErr = (msg, status, extra = null) =>
  Object.assign(new Error(msg), { ...(status != null ? { status } : {}), ...extra })
const logQuiet = (label) => (err) => logger.debug(label, err?.message || err)
const albumTotalOf = (items) =>
  items.every((f) => f.size > 0) ? items.reduce((sum, f) => sum + f.size, 0) : null
function uniqueDestName(base, index, seenLower) {
  if (!seenLower.has(base.toLowerCase())) return base
  const ext = extname(base)
  return `${String(index + 1).padStart(2, '0')} - ${basename(base, ext)}${ext}`
}
const isCancelableStatus = (j) =>
  j.status === 'queued' ||
  j.status === 'transferring' ||
  (j.status === 'announcing' && j.phase === 'waiting')

const placingError = (failure) =>
  `Moving the saved files into the import folder failed: ${failure}. The app tries again when it restarts.`

// BareKit worklets register the addon statically because JSC/QuickJS lack dynamic import.
let registeredSoulseekAddon = null
export function registerSoulseekAddon(mod) {
  const resolved = mod?.Soulseek ? mod : mod?.default
  if (typeof resolved?.Soulseek === 'function') registeredSoulseekAddon = resolved
}

function isTransientError(err) {
  const msg = String(err?.message || err || '')
  if (
    msg === 'Cancelled' ||
    err?.reason === 'unplaced' ||
    err?.status === 400 ||
    err?.status === 422
  )
    return false
  if (msg.includes('refused the file:') || /upload denied/i.test(msg)) return false
  return true
}

function existingTrackSize(tmpDest, item, completedFiles, destName) {
  if (!existsSync(tmpDest)) return 0
  let existingSize = 0
  try {
    existingSize = statSync(tmpDest).size || 0
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.debug('soulseek existingTrackSize stat failed:', err?.message || err)
    return 0
  }
  const recordedDone = completedFiles.includes(destName)
  if ((recordedDone && existingSize > 0) || (item.size > 0 && existingSize === item.size)) {
    return existingSize
  }
  return 0
}

function statSizeOrPart(dest) {
  try {
    return statSync(dest).size || 0
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.debug('soulseek persisted track stat failed:', err?.message || err)
    return partLen(dest)
  }
}

function partLen(dest) {
  try {
    return statSync(`${dest}.part`).size || 0
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.debug('soulseek partLen stat failed:', err?.message || err)
    return 0
  }
}

function peerError(err, username, port, secrets) {
  const msg = String(err?.message || err || '')
  const at = port ? `port ${port}` : 'its Soulseek port'
  if (/indirect connection/i.test(msg)) {
    return httpErr(
      `Could not connect to ${username}: it is offline, or behind a firewall while peers cannot reach this relay on ${at}.`,
      502,
      { reason: 'no-inbound' }
    )
  }
  if (/timed out/i.test(msg)) {
    return httpErr(
      `${username} did not answer: it may be offline, or unable to reach this relay on ${at}.`,
      504,
      { reason: 'no-answer' }
    )
  }
  const denied = /upload denied by peer: (.*)$/i.exec(msg)
  if (denied) {
    return httpErr(
      `${username} refused the file: ${scrub(denied[1] || 'no reason given', secrets).replace(/\.+$/, '')}.`,
      502,
      { reason: 'refused' }
    )
  }
  if (/upload failed/i.test(msg)) {
    return httpErr(`${username} could not send the file (upload failed on their side).`, 502, {
      reason: 'refused'
    })
  }
  return httpErr(scrub(msg || 'Soulseek request failed', secrets), Number(err?.status) || 502, {
    reason: 'error'
  })
}

function parseServer(raw) {
  const clean = String(raw || '').trim() || DEFAULT_SERVER
  const m = /^([a-z0-9.:[\]-]{1,253}):(\d{1,5})$/i.exec(clean)
  const port = m ? Number(m[2]) : 2271
  return m && port >= 1 && port <= 65535
    ? { host: m[1].replace(/^\[|\]$/g, ''), port }
    : { host: 'vps.slsknet.org', port: 2271 }
}

function scrub(text, secrets) {
  let out = String(text || '')
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 2) out = out.split(s).join('[redacted]')
  }
  return out
}

function parseRelease(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase()
  const m = /^(mb:[0-9a-f]{32}|discogs:r\d{1,12}|album:[0-9a-f]{20})(?::s\d{2}e\d{2,3})?$/.exec(
    clean
  )
  if (m) return m[1]
  const mb = clean.replace(/^mb:/, '').replace(/-/g, '')
  return /^[0-9a-f]{32}$/.test(mb) ? `mb:${mb}` : null
}

function peerFolderHint(files) {
  const first = String(files[0]?.filename || files[0] || '').replace(/\\/g, '/')
  const parts = first
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('@@'))
  if (parts.length < 2) return null
  const at =
    parts.length >= 3 && /^(cd|disc|disk)\s*\d{1,2}$/i.test(parts[parts.length - 2])
      ? parts.length - 3
      : parts.length - 2
  const albumDir = parts[at]
  const parentDir = at >= 1 ? parts[at - 1] : ''
  const yearMatch = /\b(1[89]\d{2}|20\d{2})\b/.exec(albumDir)
  const year = yearMatch ? yearMatch[1] : null
  const stripped = albumDir
    .replace(/\(\s*(1[89]\d{2}|20\d{2})\s*\)|\[\s*(1[89]\d{2}|20\d{2})\s*\]/g, '')
    .trim()
  const split = stripped.split(/\s+[-–—]\s+/)
  if (split.length >= 2) {
    const firstPart = split[0].trim()
    const artist = /^(1[89]\d{2}|20\d{2})$/.test(firstPart) ? parentDir : firstPart
    return { artist, album: split.slice(1).join(' - ').trim(), year }
  }
  return { artist: parentDir, album: stripped || albumDir, year }
}

// A single track needs an album and track number; never silently import it as a clip.
export function placeSingleTrack({
  tags,
  filename,
  release = null,
  track: givenTrack = null,
  position = null,
  fallbackTitle = ''
}) {
  const path = String(filename || '').replace(/\\/g, '/')
  const leaf = path.split('/').pop() || ''
  const suffix = extname(leaf)
  const ext = suffix || '.flac'
  const stem = basename(leaf, suffix)
  const hint = peerFolderHint([path])
  const taggedAlbum = Boolean(tags?.album)
  const artist =
    (taggedAlbum
      ? tags.albumArtist || tags.artist
      : hint?.artist || tags?.albumArtist || tags?.artist) || ''
  const album = (taggedAlbum ? tags.album : hint?.album) || ''
  const year = (taggedAlbum ? tags.year : hint?.year || tags?.year) || ''
  if (!album && !release && !tags?.mbid && !tags?.discogs) {
    return {
      error: `Could not place “${leaf}”: it has no album tag and its folder on the peer does not name an album. Mirror its whole folder instead.`
    }
  }
  const fromName = /^(\d{1,3})(?!\d)/.exec(stem)
  const track = tags?.track || givenTrack || (fromName ? Number(fromName[1]) : 0) || position || 0
  if (!(track >= 1 && track <= 999)) {
    return {
      error: `Could not place “${leaf}”: neither its tags, its file name nor its folder on the peer give a track number.`
    }
  }
  const title =
    tags?.title ||
    stem
      .replace(fromName ? /^\d{1,3}\s*[-._ ]*\s*/ : /^[a-h]\d{1,2}(?!\d)\s*[-._ ]*\s*/i, '')
      .trim() ||
    stem
  let pin = release
  if (!pin) {
    if (tags?.mbid) {
      pin = `mb:${tags.mbid}`
    } else if (tags?.discogs) {
      pin = `discogs:r${tags.discogs}`
    } else {
      pin = `album:${createHash('sha256')
        .update(albumKey({ albumArtist: artist, album, year }))
        .digest('hex')
        .slice(0, 20)}`
    }
  }
  let from = 'peer folder'
  if (release) from = 'release'
  else if (taggedAlbum || tags?.mbid || tags?.discogs) from = 'tags'
  return {
    folder: formatAlbumDir({
      artist,
      album,
      year,
      fallbackTitle: album ? '' : fallbackTitle || `Release ${pin.replace(/:/g, ' ')}`
    }),
    file:
      safeSegment(`${String(track).padStart(2, '0')} - ${title}`, String(track).padStart(2, '0')) +
      ext,
    release: pin,
    albumTitle: [artist, album].filter(Boolean).join(' · ').slice(0, MAX_TITLE),
    trackTitle: title,
    from
  }
}

function normalizeRecord(h) {
  if (!h || typeof h.username !== 'string' || typeof h.filename !== 'string') return null
  const filename = h.filename.trim()
  const username = h.username.trim()
  if (!username || !filename || !MEDIA_FILE.test(filename.replace(/\\/g, '/'))) return null
  const queue =
    Number.isFinite(Number(h.queue)) && Number(h.queue) >= 0 ? Math.trunc(Number(h.queue)) : 0
  const size =
    Number.isFinite(Number(h.size)) && Number(h.size) >= 0 ? Math.trunc(Number(h.size)) : 0
  const opt = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.trunc(Number(v)) : null)
  return {
    username,
    slots: Boolean(h.slots),
    queue,
    filename,
    size,
    bitrate: opt(h.bitrate),
    sample_rate: opt(h.sample_rate),
    bit_depth: opt(h.bit_depth),
    length: opt(h.length ?? h.length_secs)
  }
}

function cmpCodeUnits(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function normalizeSoulseekCandidates(hits, cap = SOULSEEK_SEARCH_CAP) {
  const out = []
  for (const h of Array.isArray(hits) ? hits : []) {
    const rec = normalizeRecord(h)
    if (rec) out.push(rec)
  }
  out.sort((a, b) => {
    const aReady = a.slots && a.queue === 0 ? 1 : 0
    const bReady = b.slots && b.queue === 0 ? 1 : 0
    if (aReady !== bReady) return bReady - aReady
    if (a.queue !== b.queue) return a.queue - b.queue
    if (a.slots !== b.slots) return a.slots ? -1 : 1
    const aDepth = a.bit_depth || 0
    const bDepth = b.bit_depth || 0
    if (aDepth !== bDepth) return bDepth - aDepth
    const aRate = a.sample_rate || 0
    const bRate = b.sample_rate || 0
    if (aRate !== bRate) return bRate - aRate
    const aBr = a.bitrate || 0
    const bBr = b.bitrate || 0
    if (aBr !== bBr) return bBr - aBr
    const al = a.filename.toLowerCase()
    const bl = b.filename.toLowerCase()
    if (al !== bl) return cmpCodeUnits(al, bl)
    return cmpCodeUnits(a.filename, b.filename)
  })
  return out.slice(0, Math.max(1, Math.min(cap, SOULSEEK_SEARCH_CAP)))
}

export function normalizeSoulseekBrowse(records, username) {
  const files = []
  let size = 0
  for (const h of Array.isArray(records) ? records : []) {
    const rec = normalizeRecord(h && typeof h.username !== 'string' ? { ...h, username } : h)
    if (!rec) continue
    files.push(rec)
    size += rec.size
  }
  files.sort((a, b) => cmpCodeUnits(a.filename, b.filename))
  return { username, files, tracks: files.length, size }
}

export function createSoulseekPlugin({
  storage,
  stagingRoot = join(storage, 'staging'),
  stagingLabel = 'storage',
  // The host serializes placement and scanning under the same import lock.
  placeAndScan = null,
  slskUser = '',
  slskPass = '',
  slskServer = DEFAULT_SERVER,
  searchTimeoutMs = 5000,
  // 0 lets the OS pick a port each start, which cannot be published; the relay setting defaults to 50300.
  slskListenPort = DEFAULT_LISTEN_PORT,
  slskShare = false,
  slskShareMaxFiles = DEFAULT_SHARE_MAX_FILES,
  browseTimeoutMs = BROWSE_TIMEOUT_MS,
  noAnswerMs = NO_ANSWER_MS,
  noConnectMs = NO_CONNECT_MS,
  persistJobs = false,
  onchange = null,
  loadAddon = null,
  moveFile = moveIntoPlace
}) {
  const listenPort =
    Number.isInteger(Number(slskListenPort)) &&
    Number(slskListenPort) >= 0 &&
    Number(slskListenPort) <= 65535
      ? Number(slskListenPort)
      : DEFAULT_LISTEN_PORT
  let creds = {
    user: String(slskUser || '').trim(),
    pass: String(slskPass || ''),
    server: String(slskServer || DEFAULT_SERVER).trim() || DEFAULT_SERVER
  }
  let addonState = 'unloaded' // 'unloaded' | 'loaded' | 'unavailable'
  let addonMod = null
  let addonPromise = null
  let addonError = null
  let client = null
  let clientKey = ''
  const clientCalls = new WeakMap() // client -> Set of reject functions for its calls still waiting on the addon
  let loginPromise = null
  let closed = false
  const jobs = new Map() // jobId -> job record for /v1/jobs progress
  const jobMeta = new Map() // jobId -> { request, items, workDir, completedFiles, activeRunner, transientFailure, autoResumes }
  const wakeListeners = new Set()
  let hostCtx = null
  const browseCache = new Map() // username -> { at, promise }
  // Evidence about the listen port this session: failures that mean "a peer could not reach us", and transfers that
  // moved bytes. The relay cannot probe its own public port, so the UI warns from these.
  let inboundFailures = 0
  let lastInboundFailure = null
  let transfersOk = 0

  const secrets = () => [creds.pass, creds.user].filter(Boolean)
  const configured = () => Boolean(creds.user && creds.pass)
  async function requireConfigured() {
    if (configured()) return
    await ensureAddon()
    throw httpErr('Soulseek is not configured', 400)
  }
  const probeAddon = () =>
    ensureAddon().then(
      () => onchange?.(),
      logQuiet('soulseek addon probe failed:')
    )
  const runJobAsync = (id, clientArg, ctx) =>
    executeJob(id, clientArg, ctx).catch(logQuiet(`soulseek job ${id} failed:`))
  const { placeDownloads, recoverPlacement } = createPlacement({
    storage,
    stagingRoot,
    saveJobs,
    moveFile
  })
  const resetJobForRetry = (j) => {
    Object.assign(j, {
      status: 'queued',
      phase: 'queued',
      error: null,
      speed: 0,
      queuePlace: null,
      progressAt: Date.now()
    })
    delete j.note
  }
  function makeJobRecord({
    jobId,
    callerId,
    callerRelease,
    rawTitle,
    items,
    peer,
    status = 'queued',
    phase = 'queued',
    created = Date.now(),
    file = '',
    fileIndex = 1,
    listenPort: lp = 0,
    bytes = 0,
    total = albumTotalOf(items),
    error = null,
    extra = null
  }) {
    return {
      jobId,
      id: callerId && ID.test(callerId) ? callerId : callerRelease,
      title: rawTitle || peerFolderHint(items)?.album || 'Album download',
      plugin: 'soulseek',
      channel: true,
      private: false,
      status,
      created,
      peer,
      file: file || basename(items[0].filename.replace(/\\/g, '/')),
      fileIndex,
      fileCount: items.length,
      phase,
      queuePlace: null,
      speed: 0,
      listenPort: lp,
      bytes,
      total,
      error,
      ...extra,
      cancelled: false,
      progressAt: Date.now()
    }
  }

  async function ensureAddon() {
    if (addonState === 'loaded') return addonMod
    if (addonState === 'unavailable') return null
    if (!addonPromise) {
      addonPromise = (async () => {
        try {
          const mod = loadAddon
            ? await loadAddon()
            : registeredSoulseekAddon || (await import('peartube-soulseek-bare'))
          const resolved = mod?.Soulseek ? mod : mod?.default
          if (typeof resolved?.Soulseek !== 'function')
            throw new Error('Invalid Soulseek addon export')
          addonMod = resolved
          addonState = 'loaded'
          return addonMod
        } catch (err) {
          addonError = String(err?.message || err || 'unknown error').slice(0, 240)
          if (globalThis.Bare)
            console.error(
              '[peartube-soulseek-bare] load failed:',
              err?.stack || err?.message || String(err)
            )
          addonState = 'unavailable'
          return null
        } finally {
          addonPromise = null
        }
      })()
    }
    return addonPromise
  }

  function whileOpen(c, call) {
    const calls = clientCalls.get(c)
    if (!calls) return call
    return new Promise((resolve, reject) => {
      calls.add(reject)
      call.then(
        (value) => {
          calls.delete(reject)
          resolve(value)
        },
        (err) => {
          calls.delete(reject)
          reject(err)
        }
      )
    })
  }

  function closeClient() {
    loginPromise = null
    clientKey = ''
    browseCache.clear()
    if (!client) return
    const c = client
    client = null
    try {
      c.close()
      // ast-grep-ignore: js-no-empty-catch -- best-effort close of stale Soulseek client handle
    } catch {}
    const calls = clientCalls.get(c)
    clientCalls.delete(c)
    for (const reject of calls || []) {
      reject(
        httpErr('The Soulseek connection closed before the request finished. Try again.', 503, {
          reason: SESSION_CLOSED
        })
      )
    }
  }

  async function ensureLoggedIn() {
    if (closed) throw httpErr('Soulseek plugin is closed', 503)
    if (!configured()) throw httpErr('Soulseek credentials are not configured', 400)
    const mod = await ensureAddon()
    if (!mod) {
      const detail = addonError ? ` (${addonError})` : ''
      throw httpErr(`Soulseek addon is unavailable on this platform${detail}`, 503)
    }
    const { host, port } = parseServer(creds.server)
    const wantKey = `${host}:${port}\n${creds.user}\n${creds.pass}`
    if (client && clientKey !== wantKey) closeClient()
    if (!client) {
      process.env.PEARTUBE_SLSK_SHARE = slskShare ? '1' : '0'
      process.env.PEARTUBE_SLSK_SHARE_MAX_FILES = String(slskShareMaxFiles)
      client = new mod.Soulseek({ listenPort })
      clientKey = wantKey
      clientCalls.set(client, new Set())
    }
    const st = client.state()
    if (st?.connected && st?.logged_in) return client
    if (!loginPromise) {
      const c = client
      const pending = whileOpen(c, c.login(host, port, creds.user, creds.pass))
        .then((res) => {
          if (!res?.logged_in) throw new Error('Soulseek login rejected')
          return c
        })
        .catch((err) => {
          if (err?.reason === SESSION_CLOSED) throw err
          if (client === c) closeClient()
          throw httpErr(scrub(err?.message || 'Soulseek login failed', secrets()), 502)
        })
        .finally(() => {
          if (loginPromise === pending) loginPromise = null
        })
      loginPromise = pending
    }
    return loginPromise
  }

  async function search({ query, limit = SOULSEEK_SEARCH_CAP, timeoutMs = searchTimeoutMs } = {}) {
    await requireConfigured()
    const q = String(query || '').trim()
    if (!q) throw httpErr('query is required', 400)
    const c = await ensureLoggedIn()
    const cap =
      Number.isFinite(Number(limit)) && Number(limit) > 0
        ? Math.min(Math.trunc(Number(limit)), SOULSEEK_SEARCH_CAP)
        : SOULSEEK_SEARCH_CAP
    const waitMs =
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 50
        ? Math.min(Math.trunc(Number(timeoutMs)), 30_000)
        : searchTimeoutMs
    let hits
    try {
      hits = await whileOpen(c, c.search(q, waitMs))
    } catch (err) {
      if (err?.reason === SESSION_CLOSED) throw err
      throw httpErr(scrub(err?.message || 'Soulseek search failed', secrets()), 502)
    }
    const candidates = normalizeSoulseekCandidates(hits, cap)
    remember(candidates)
    return {
      candidates,
      cap: SOULSEEK_SEARCH_CAP,
      truncated: Array.isArray(hits) && hits.length > candidates.length
    }
  }

  const advertisedPort = () => (client ? Number(client.state()?.listen_port) || 0 : listenPort)

  // Files this relay has seen a peer share (search hits, browse replies), so a mirror request that names a file by its
  // bare name, or without a size, still asks for the peer's real path and can show a percentage from the start.
  const seenFiles = new Map()
  function remember(rows) {
    if (seenFiles.size > 50_000) seenFiles.clear()
    for (const r of rows) {
      const file = { filename: r.filename, size: r.size }
      seenFiles.set(r.username + '\n' + r.filename, file)
      seenFiles.set(
        r.username + '\n' + basename(r.filename.replace(/\\/g, '/')).toLowerCase(),
        file
      )
    }
  }
  const knownFile = (user, filename) =>
    seenFiles.get(user + '\n' + filename) ||
    (/[\\/]/.test(filename) ? null : seenFiles.get(user + '\n' + filename.toLowerCase())) ||
    null

  function notePeerFailure(err) {
    if (err?.reason !== 'no-inbound' && err?.reason !== 'no-answer') return
    inboundFailures++
    lastInboundFailure = Date.now()
  }

  async function browse({ username, refresh = false } = {}) {
    await requireConfigured()
    const user = String(username || '').trim()
    if (!user) throw httpErr('username is required', 400)
    const hit = browseCache.get(user)
    if (hit && !refresh && Date.now() - hit.at < BROWSE_TTL_MS) {
      const res = await hit.promise
      return { ...res, cached: true }
    }
    const c = await ensureLoggedIn()
    const at = Date.now()
    const promise = whileOpen(c, c.browse(user, browseTimeoutMs)).then(
      (records) => {
        const res = { ...normalizeSoulseekBrowse(records, user), at }
        remember(res.files)
        return res
      },
      (err) => {
        if (browseCache.get(user)?.promise === promise) browseCache.delete(user)
        if (err?.reason === SESSION_CLOSED) throw err
        const e = peerError(err, user, advertisedPort(), secrets())
        notePeerFailure(e)
        onchange?.()
        throw e
      }
    )
    browseCache.delete(user)
    browseCache.set(user, { at, promise })
    while (browseCache.size > BROWSE_CACHE_MAX) browseCache.delete(browseCache.keys().next().value)
    return { ...(await promise), cached: false }
  }

  function notifyWake() {
    for (const fn of [...wakeListeners]) fn()
  }

  function waitBackoff(job, waitMs) {
    return new Promise((resolve, reject) => {
      if (closed || job.cancelled) return reject(new Error('Cancelled'))
      let done = false
      const finish = (err) => {
        if (done) return
        done = true
        clearTimeout(timer)
        clearInterval(poll)
        wakeListeners.delete(onWake)
        if (err) reject(err)
        else resolve()
      }
      const onWake = () => finish(closed || job.cancelled ? new Error('Cancelled') : null)
      const timer = setTimeout(() => finish(null), waitMs)
      const poll = setInterval(() => {
        if (closed || job.cancelled) finish(new Error('Cancelled'))
      }, 200)
      timer.unref?.()
      poll.unref?.()
      wakeListeners.add(onWake)
    })
  }

  function saveJobs() {
    if (!persistJobs || !storage) return true
    const now = Date.now()
    const snapshot = []
    for (const [id, j] of jobs) {
      if (j.cancelled || j.status === 'cancelled') continue
      const meta = jobMeta.get(id)
      if (!meta) continue
      snapshot.push({
        id,
        request: meta.request,
        items: meta.items,
        completedFiles: meta.completedFiles,
        status: j.status,
        created: j.created,
        updated: now,
        bytes: j.bytes || 0,
        total: j.total ?? null,
        file: j.file || '',
        fileIndex: j.fileIndex || 1,
        error: j.error || null,
        note: j.note || null,
        ...(j.saved ? { saved: true } : {}),
        ...(j.placing ? { placing: j.placing } : {}),
        ...(j.partDir ? { partDir: j.partDir } : {}),
        transientFailure: Boolean(meta.transientFailure),
        autoResumes: Number(meta.autoResumes) || 0
      })
    }
    const path = join(storage, JOBS_FILENAME)
    try {
      writeJsonState(path, { version: 1, jobs: snapshot }, { mode: 0o600, spaces: 0 })
    } catch (err) {
      logger.warn('soulseek jobs save failed:', err?.message || err)
      return false
    }
    return true
  }

  function loadPersistedJobs() {
    if (!persistJobs || !storage) return
    const path = join(storage, JOBS_FILENAME)
    let parsed = null
    try {
      parsed = readJsonState(path, {
        onMissing: () => null,
        validate: (val) =>
          Boolean(val && typeof val === 'object' && !Array.isArray(val) && Array.isArray(val.jobs))
      })
    } catch (err) {
      logger.error('soulseek jobs load failed:', err?.message || err)
      return
    }
    if (!parsed) return
    const now = Date.now()
    for (const entry of parsed.jobs) {
      if (
        !entry?.id ||
        !Array.isArray(entry.items) ||
        !entry.items.length ||
        !entry.request?.username ||
        entry.items.some(
          (item) =>
            !item ||
            typeof item !== 'object' ||
            typeof item.base !== 'string' ||
            typeof item.filename !== 'string'
        )
      )
        continue
      const workDir = join(storage, `.slsk-job-${entry.id}`)
      const age = now - Math.max(Number(entry.updated) || 0, Number(entry.created) || 0)
      // A job with a pending `placing` keeps its download folder at any age: it holds the only full copy.
      if (
        !Array.isArray(entry.placing) &&
        age > STALE_JOB_TTL_MS &&
        (entry.status === 'done' || entry.status === 'failed')
      ) {
        cleanupDir(workDir)
        continue
      }
      let status = 'queued'
      if (entry.status === 'done') status = 'done'
      else if (entry.status === 'failed') status = 'failed'
      else if (
        entry.status !== 'queued' &&
        entry.status !== 'transferring' &&
        entry.status !== 'announcing'
      )
        continue
      // Resume a saved but unfinished import without downloading the album again.
      const saved = Boolean(entry.saved) || Array.isArray(entry.placing)
      const closedWhileSaving = saved && status === 'queued'
      if (closedWhileSaving) status = 'failed'
      // The temp folder that a stopped placement left goes once every job is loaded (below).
      const partDir = entry.partDir || null
      const placing = Array.isArray(entry.placing) ? entry.placing : null
      let error = entry.error || null
      if (closedWhileSaving || placing)
        error = 'The app closed before the file reached the library. The next import adds it.'

      let diskBytes = 0
      if (status !== 'done' && existsSync(workDir)) {
        const seenNames = new Set()
        for (let i = 0; i < entry.items.length; i++) {
          const destName = uniqueDestName(entry.items[i].base, i, seenNames)
          seenNames.add(destName.toLowerCase())
          diskBytes += statSizeOrPart(join(workDir, destName))
        }
      }
      const bytes =
        status === 'done' ? Number(entry.bytes) || 0 : Math.max(diskBytes, Number(entry.bytes) || 0)
      const items = entry.items
      let phase = 'queued'
      if (status === 'failed') phase = 'failed'
      else if (status === 'done') phase = 'completed'
      const job = makeJobRecord({
        jobId: entry.id,
        callerId: entry.request.callerId || '',
        callerRelease: entry.request.callerRelease || null,
        rawTitle: entry.request.rawTitle || '',
        items,
        peer: entry.request.username,
        status,
        phase,
        created: Number(entry.created) || now,
        file: entry.file || '',
        fileIndex: Math.max(1, Math.min(Number(entry.fileIndex) || 1, items.length)),
        bytes,
        total: entry.total ?? albumTotalOf(items),
        error,
        extra: {
          ...(entry.note ? { note: entry.note } : {}),
          ...(saved ? { saved: true } : {}),
          ...(placing ? { placing } : {}),
          ...(partDir ? { partDir } : {}),
          ...(status === 'done' ? { size: bytes, sha256s: [] } : {})
        }
      })
      jobs.set(entry.id, job)
      jobMeta.set(entry.id, {
        request: entry.request,
        items,
        workDir,
        completedFiles: Array.isArray(entry.completedFiles) ? [...entry.completedFiles] : [],
        activeRunner: false,
        transientFailure: Boolean(entry.transientFailure),
        autoResumes: Number(entry.autoResumes) || 0
      })
    }
    for (const [id, job] of jobs) {
      const { workDir } = jobMeta.get(id)
      const unplaced = recoverPlacement(job, workDir)
      if (unplaced) job.error = placingError(unplaced)
    }
    if (jobs.size > 0) saveJobs()
  }

  async function loginWithBackoff(job) {
    const maxAttempts = persistJobs ? DURABLE_RETRY_BACKOFF_MS.length : 0
    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      if (closed || job.cancelled) throw new Error('Cancelled')
      try {
        return await ensureLoggedIn()
      } catch (err) {
        if (attempt === maxAttempts || closed || job.cancelled || !isTransientError(err)) throw err
        const waitMs = DURABLE_RETRY_BACKOFF_MS[attempt]
        Object.assign(job, {
          status: 'queued',
          phase: 'retrying',
          queuePlace: null,
          speed: 0,
          note: `Waiting for Soulseek connection — retrying in ${Math.round(waitMs / 1000)}s (${attempt + 1}/${maxAttempts})…`,
          progressAt: Date.now()
        })
        saveJobs()
        onchange?.()
        await waitBackoff(job, waitMs)
      }
    }
    throw Object.assign(new Error('Soulseek login failed'), { status: 502 })
  }

  async function executeJob(jobId, initialClient, ctx) {
    const job = jobs.get(jobId)
    const meta = jobMeta.get(jobId)
    if (!job || !meta) throw new Error('Job not found')
    const { request, items, workDir } = meta
    const { username, callerId, callerRelease, rawTitle, callerTrack } = request
    mkdirSync(workDir, { recursive: true, mode: 0o700 })

    const downloadAttempt = (activeClient, item, tmpDest, onProgress) =>
      new Promise((resolve, reject) => {
        let phase = 'queued'
        let since = Date.now()
        let answered = false
        let bytes = 0
        let settled = false
        const finish = (fn) => (value) => {
          if (settled) return
          settled = true
          clearInterval(watchdog)
          fn(value)
        }
        const ok = finish(resolve)
        const fail = finish(reject)
        const port = advertisedPort()
        const watchdog = setInterval(() => {
          if (closed || job.cancelled) return fail(new Error('Cancelled'))
          const idle = Date.now() - since
          if (phase === 'connecting' && idle > noConnectMs) {
            fail(
              Object.assign(
                new Error(
                  `${username} was ready to send but could not connect to this relay on port ${port || '(none)'}.`
                ),
                { reason: 'no-inbound' }
              )
            )
          } else if (phase === 'queued' && !answered && idle > noAnswerMs) {
            fail(
              Object.assign(
                new Error(
                  `${username} never answered in ${Math.round(noAnswerMs / 60_000) || 1} min: it may be offline, or unable to reach this relay on port ${port || '(none)'}.`
                ),
                { reason: 'no-answer' }
              )
            )
          } else if (phase === 'transferring' && idle > noAnswerMs) {
            fail(
              Object.assign(
                new Error(
                  `${username} stopped sending: no data for ${Math.round(noAnswerMs / 60_000) || 1} min.`
                ),
                { reason: 'stalled' }
              )
            )
          }
        }, 1000)
        watchdog.unref?.()
        whileOpen(
          activeClient,
          activeClient.download(username, item.filename, tmpDest, (prog) => {
            if (settled) return
            const next = String(prog?.phase || phase)
            const got = Number(prog?.bytes) || 0
            if (next !== phase || got > bytes) since = Date.now()
            phase = next
            bytes = Math.max(bytes, got)
            if (Number.isInteger(prog?.queue) && prog.queue >= 0) answered = true
            onProgress(prog, phase)
          })
        ).then(ok, (err) =>
          fail(err?.reason === SESSION_CLOSED ? err : peerError(err, username, port, secrets()))
        )
      })

    const downloadOne = async (activeClientRef, item, tmpDest, onProgress) => {
      const maxRetries = persistJobs ? DURABLE_RETRY_BACKOFF_MS.length : 3
      let activeClient = activeClientRef.client
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const res = await downloadAttempt(activeClient, item, tmpDest, onProgress)
          activeClientRef.client = activeClient
          return res
        } catch (err) {
          const retryable =
            err?.reason === SESSION_CLOSED ||
            (persistJobs
              ? isTransientError(err)
              : /server session disconnected/i.test(String(err?.message || '')))
          if (attempt === maxRetries || closed || job.cancelled || !retryable) throw err
          const waitMs = persistJobs ? DURABLE_RETRY_BACKOFF_MS[attempt] : 2000 * (attempt + 1)
          Object.assign(job, {
            status: 'queued',
            phase: persistJobs ? 'retrying' : 'queued',
            queuePlace: null,
            speed: 0,
            ...(persistJobs
              ? {
                  note: `Connection paused — retrying in ${Math.round(waitMs / 1000)}s (${attempt + 1}/${maxRetries})…`
                }
              : {}),
            progressAt: Date.now()
          })
          saveJobs()
          onchange?.()
          await waitBackoff(job, waitMs)
          try {
            activeClient = await ensureLoggedIn()
            // ast-grep-ignore: js-no-empty-catch -- keep the existing client when reconnect has not finished yet; the next download attempt will surface any persistent login error
          } catch {}
        }
      }
    }

    let completedBytes = 0
    let lastNotify = 0
    const downloaded = []
    meta.activeRunner = true
    try {
      const activeClientRef = { client: initialClient || (await loginWithBackoff(job)) }
      for (let i = 0; i < items.length; i++) {
        if (closed || job.cancelled) throw new Error('Cancelled')
        const item = items[i]
        const usedNames = new Set(downloaded.map((d) => d.name.toLowerCase()))
        const destName = uniqueDestName(item.base, i, usedNames)
        const tmpDest = join(workDir, destName)

        const existingSize = persistJobs
          ? existingTrackSize(tmpDest, item, meta.completedFiles, destName)
          : 0
        if (existingSize > 0) {
          completedBytes += existingSize
          job.bytes = completedBytes
          job.file = basename(item.filename.replace(/\\/g, '/'))
          job.fileIndex = i + 1
          if (job.total != null && completedBytes > job.total) job.total = completedBytes
          downloaded.push({ name: destName, tmpPath: tmpDest, size: existingSize })
          continue
        }

        const existingPart = persistJobs ? partLen(tmpDest) : 0
        Object.assign(job, {
          status: 'queued',
          phase: 'queued',
          queuePlace: null,
          speed: 0,
          ...(persistJobs ? { bytes: completedBytes + existingPart } : {}),
          progressAt: Date.now(),
          file: basename(item.filename.replace(/\\/g, '/')),
          fileIndex: i + 1
        })
        if (persistJobs) delete job.note
        onchange?.()
        let rateAt = 0
        let rateBytes = 0
        const res = await downloadOne(activeClientRef, item, tmpDest, (prog, phase) => {
          const cur = Number(prog?.bytes) || 0
          const tot = Number(prog?.total) || 0
          if (tot > item.size) {
            item.size = tot
            const t = albumTotalOf(items)
            if (t != null) job.total = Math.max(job.total || 0, t)
          }
          const statusChanged = job.phase !== phase
          const now = Date.now()
          if (statusChanged || completedBytes + cur > job.bytes) job.progressAt = now
          job.phase = phase
          job.status = phase === 'transferring' || phase === 'completed' ? 'transferring' : 'queued'
          job.queuePlace =
            Number.isInteger(prog?.queue) && prog.queue >= 0 ? prog.queue : job.queuePlace
          job.bytes = completedBytes + cur
          if (phase !== 'transferring') {
            rateAt = 0
            job.speed = 0
          } else if (!rateAt) {
            rateAt = now
            rateBytes = job.bytes
          } else if (now - rateAt >= 1000) {
            const inst = ((job.bytes - rateBytes) * 1000) / (now - rateAt)
            job.speed = Math.round(job.speed ? job.speed * 0.5 + inst * 0.5 : inst)
            rateAt = now
            rateBytes = job.bytes
          }
          if (statusChanged || now - lastNotify >= 350) {
            lastNotify = now
            onchange?.()
          }
        })
        const finalSize = Number(res?.size) || statSync(tmpDest).size
        if (finalSize > item.size) item.size = finalSize
        completedBytes += finalSize
        if (finalSize > 0) transfersOk++
        job.bytes = completedBytes
        job.speed = 0
        if (persistJobs) delete job.note
        if (job.total != null && completedBytes > job.total) job.total = completedBytes
        if (!meta.completedFiles.includes(destName)) meta.completedFiles.push(destName)
        downloaded.push({ name: destName, tmpPath: tmpDest, size: finalSize })
        saveJobs()
        onchange?.()
      }

      if (closed || job.cancelled) throw new Error('Cancelled')
      job.status = 'announcing'
      job.phase = 'waiting'
      onchange?.()

      const tagList = downloaded.map((d) => readHeadTags(d.tmpPath))
      const lone = downloaded.length === 1 && !(callerId && ID.test(callerId) && !callerRelease)
      const needsPlace =
        lone &&
        !tagList[0]?.track &&
        !callerTrack &&
        !/^\d{1,3}(?!\d)/.test(basename(items[0].base, extname(items[0].base)))
      const single = lone
        ? placeSingleTrack({
            tags: tagList[0],
            filename: items[0].filename,
            release: callerRelease,
            track: callerTrack,
            position: needsPlace ? await folderPosition(username, items[0].filename) : null,
            fallbackTitle: rawTitle
          })
        : null
      if (single?.error)
        throw Object.assign(new Error(single.error), { status: 422, reason: 'unplaced' })
      const firstNamed = tagList.find((t) => t && (t.album || t.albumArtist || t.artist))
      const hint = peerFolderHint(items)
      const folderName = single
        ? single.folder
        : formatAlbumDir({
            artist: firstNamed?.albumArtist || firstNamed?.artist || hint?.artist || '',
            album: firstNamed?.album || hint?.album || '',
            year: firstNamed?.year || hint?.year || '',
            fallbackTitle: rawTitle
          })
      if (single) {
        if (!rawTitle)
          job.title = [single.trackTitle, single.albumTitle]
            .filter(Boolean)
            .join(' · ')
            .slice(0, MAX_TITLE)
        if (single.from === 'peer folder')
          job.note = `No album tag: placed in “${folderName}” from the peer's folder name.`
      } else if (!rawTitle && (firstNamed?.album || hint?.album)) {
        job.title =
          [
            firstNamed?.albumArtist || firstNamed?.artist || hint?.artist,
            firstNamed?.album || hint?.album
          ]
            .filter(Boolean)
            .join(' · ')
            .slice(0, MAX_TITLE) || folderName
      }

      if (closed || job.cancelled) throw new Error('Cancelled')
      const finalAlbumDir = join(stagingRoot, folderName)
      const placed = new Set()
      const place = () => {
        placeDownloads(job, workDir, finalAlbumDir, downloaded, {
          single,
          callerRelease,
          callerId,
          placed
        })
        onchange?.()
      }
      let finalScan = { scanned: 0, ingested: 0, items: [] }
      if (placeAndScan)
        finalScan = await placeAndScan(place, ctx, {
          cancelled: () => closed || job.cancelled,
          awaitLate: false
        })
      else place()
      const mine = (it) => placed.has(it.file) && it.rel === `${folderName}/${it.file}`
      // A move is not proof of an import. Require this scan or the ledger to confirm the write.
      const wrote = new Map((finalScan?.items || []).filter(mine).map((it) => [it.file, it.sha256]))
      const recorded = finalScan?.recorded
      const shaOf = (name) => wrote.get(name) ?? recorded?.(`${folderName}/${name}`) ?? null
      const finish = (sha256s) => {
        Object.assign(job, {
          status: 'done',
          error: null,
          size: completedBytes,
          bytes: completedBytes,
          total: completedBytes,
          sha256s
        })
        saveJobs()
        onchange?.()
      }
      // Saved files survive a rejected import; Retry must not download them again.
      const notAdded = (count, reason) =>
        placed.size === 1
          ? `The track was not added to the library: ${reason}. The file is saved, and the next import tries it again.`
          : `${count} of ${placed.size} tracks were not added to the library: ${reason}. The files are saved, and the next import tries them again.`
      const pending = (finalScan?.late || []).filter(mine)
      const refused = (finalScan?.failed || []).filter(mine)
      const open = new Set()
      for (const item of pending) open.add(item.file)
      for (const item of refused) open.add(item.file)
      const shas = []
      for (const file of placed) {
        if (open.has(file)) continue
        const sha = shaOf(file)
        if (sha) shas.push(sha)
        else if (recorded) refused.push({ file, error: 'the import did not reach it' })
      }
      if (pending.length) {
        Object.assign(job, { phase: 'importing', error: pending[0].error })
        saveJobs()
        onchange?.()
        Promise.all(pending.map((it) => it.written)).then((ops) => {
          if (closed || job.cancelled || job.status !== 'announcing') return
          const lost = ops.filter((op) => !op).length
          if (!lost && !refused.length) return finish([...shas, ...ops.map((op) => op.sha256)])
          Object.assign(job, {
            status: 'failed',
            phase: 'failed',
            error: notAdded(lost + refused.length, refused[0]?.error || 'the library write failed')
          })
          saveJobs()
          onchange?.()
        })
      } else if (refused.length)
        throw Object.assign(new Error(notAdded(refused.length, refused[0].error)), { status: 500 })
      else finish(shas)
      return {
        jobId,
        folder: folderName,
        files: downloaded.length,
        bytes: completedBytes,
        ingested: finalScan?.ingested || 0,
        ...(pending.length ? { pending: pending.length } : {}),
        items: finalScan?.items || [],
        ...(single
          ? {
              placed: {
                file: [...placed][0],
                from: single.from,
                release: single.release,
                note: job.note || null
              }
            }
          : {})
      }
    } catch (err) {
      if (persistJobs && closed && !job.cancelled) {
        Object.assign(job, { status: 'queued', phase: 'queued', queuePlace: null, speed: 0 })
        saveJobs()
        throw Object.assign(new Error('Cancelled'), { status: 502 })
      }
      if (!persistJobs || job.cancelled) cleanupDir(workDir)
      if (!job.cancelled) {
        job.status = 'failed'
        job.phase = 'failed'
        job.error = scrub(err?.message || String(err), secrets())
        meta.transientFailure = !job.saved && isTransientError(err)
        if (job.saved) job.note = 'The files are saved, and the next import tries them again.'
        else if (persistJobs) job.note = 'Progress saved — tap Retry to continue.'
        notePeerFailure(err)
      }
      job.speed = 0
      saveJobs()
      onchange?.()
      throw Object.assign(new Error(job.error || 'Cancelled'), { status: err?.status || 502 })
    } finally {
      meta.activeRunner = false
    }
  }

  function trimJobs() {
    if (jobs.size <= 48) return
    for (const [id, j] of jobs) {
      // A job with a pending `placing` holds the only full copy of its tracks in its download folder.
      if (j.placing) continue
      if (j.status === 'done' || j.status === 'failed' || j.status === 'cancelled') {
        const meta = jobMeta.get(id)
        if (persistJobs && meta?.workDir) cleanupDir(meta.workDir)
        jobs.delete(id)
        jobMeta.delete(id)
        if (jobs.size <= 32) break
      }
    }
  }

  async function mirror(payload = {}, ctx) {
    await requireConfigured()
    const username = String(payload.username || '').trim()
    if (!username) throw httpErr('username is required', 400)
    const rawFiles = Array.isArray(payload.files) ? payload.files : []
    const items = []
    for (const entry of rawFiles) {
      const named = typeof entry === 'string' ? entry.trim() : String(entry?.filename || '').trim()
      if (!named) continue
      const known = knownFile(username, named)
      const filename = known ? known.filename : named
      const normPath = filename.replace(/\\/g, '/')
      const base = basename(normPath)
      if (!base || !MEDIA_FILE.test(base)) continue
      const size =
        typeof entry === 'object' &&
        entry !== null &&
        Number.isFinite(Number(entry.size)) &&
        Number(entry.size) > 0
          ? Math.trunc(Number(entry.size))
          : known?.size || 0
      items.push({ filename, base: safeSegment(base, 'track.flac'), size })
    }
    if (!items.length) throw httpErr('files must list at least one audio file', 400)

    const c = await ensureLoggedIn()
    const callerId = typeof payload.id === 'string' ? payload.id.trim().toLowerCase() : ''
    const callerRelease = parseRelease(callerId) || parseRelease(payload.releaseId)
    const rawTitle =
      typeof payload.title === 'string' ? payload.title.trim().slice(0, MAX_TITLE) : ''
    const callerTrack = Number(/:s\d{2}e(\d{2,3})$/.exec(callerId)?.[1]) || null

    const jobId = randomUUID()
    const job = makeJobRecord({
      jobId,
      callerId,
      callerRelease,
      rawTitle,
      items,
      peer: username,
      listenPort: advertisedPort()
    })
    if (ctx) hostCtx = ctx
    trimJobs()
    jobs.set(jobId, job)
    const workDir = join(storage, persistJobs ? `.slsk-job-${jobId}` : `.slsk-tmp-${jobId}`)
    jobMeta.set(jobId, {
      request: { username, callerId, callerRelease, rawTitle, callerTrack },
      items,
      workDir,
      completedFiles: [],
      activeRunner: false,
      transientFailure: false,
      autoResumes: 0
    })
    saveJobs()
    onchange?.()

    mkdirSync(workDir, { recursive: true, mode: 0o700 })

    if (payload.wait === true) return executeJob(jobId, c, ctx)
    runJobAsync(jobId, c, ctx)
    return { queued: true, job: publicSlskJob(job) }
  }

  // The place `filename` sorts at among the media files of its folder on the peer (1-based), from the peer's share
  // list (cached after a browse, else asked for now), or null. Names sort the way a person reads them, so "A2"
  // comes before "A10" and side A before side B.
  async function folderPosition(username, filename) {
    const norm = (s) => String(s).replace(/\\/g, '/')
    const want = norm(filename)
    const dir = want.slice(0, want.lastIndexOf('/') + 1)
    const parts = (s) =>
      s
        .toLowerCase()
        .split(/(\d+)/)
        .map((p, i) => (i % 2 ? Number(p) : p))
    const natural = (a, b) => {
      const x = parts(a)
      const y = parts(b)
      for (let i = 0; i < Math.min(x.length, y.length); i++)
        if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
      return x.length - y.length
    }
    try {
      const { files } = await browse({ username })
      const names = files
        .map((f) => norm(f.filename))
        .filter((f) => f.startsWith(dir) && !f.slice(dir.length).includes('/'))
        .sort(natural)
      const at = names.indexOf(want)
      return at >= 0 ? at + 1 : null
    } catch {
      return null
    }
  }

  function publicSlskJob({ cancelled: _c, progressAt, placing, partDir: _d, ...rest }) {
    const waiting = rest.status === 'queued' || rest.status === 'transferring'
    return {
      ...rest,
      ...(persistJobs && rest.status === 'failed' && (!rest.saved || placing)
        ? { retryable: true }
        : {}),
      idleMs: waiting ? Date.now() - progressAt : null
    }
  }

  function listJobs() {
    return [...jobs.values()].map(publicSlskJob)
  }

  function getJob(jobId) {
    const j = jobs.get(jobId)
    return j ? publicSlskJob(j) : null
  }

  function cancelJob(jobId) {
    const j = jobs.get(jobId)
    if (!j) return null
    const meta = jobMeta.get(jobId)
    if (isCancelableStatus(j)) {
      j.cancelled = true
      j.status = 'cancelled'
      notifyWake()
      if (persistJobs && meta && !meta.activeRunner) cleanupDir(meta.workDir)
      saveJobs()
      onchange?.()
      return publicSlskJob(j)
    }
    if (j.status !== 'announcing') {
      if (j.placing && meta) {
        const failure = recoverPlacement(j, meta.workDir)
        if (failure) {
          j.error = placingError(failure)
          saveJobs()
          onchange?.()
          return publicSlskJob(j)
        }
      }
      if (persistJobs && meta?.workDir) cleanupDir(meta.workDir)
      jobs.delete(jobId)
      jobMeta.delete(jobId)
      saveJobs()
      onchange?.()
      return { ...publicSlskJob(j), status: 'removed' }
    }
    return publicSlskJob(j)
  }

  function retryJob(jobId, ctx) {
    if (!persistJobs || closed) return null
    if (ctx) hostCtx = ctx
    const j = jobs.get(jobId)
    const meta = jobMeta.get(jobId)
    if (!j || !meta) return null
    if (j.status !== 'failed' || meta.activeRunner) return publicSlskJob(j)
    if (j.saved) {
      if (!j.placing) return publicSlskJob(j)
      const failure = recoverPlacement(j, meta.workDir)
      j.error = failure
        ? placingError(failure)
        : 'The files are in the import folder. The next import adds them.'
      saveJobs()
      onchange?.()
      return publicSlskJob(j)
    }
    resetJobForRetry(j)
    j.cancelled = false
    meta.transientFailure = false
    meta.autoResumes = 0
    saveJobs()
    onchange?.()
    runJobAsync(jobId, null, ctx || hostCtx)
    return publicSlskJob(j)
  }

  function resumePersisted(ctx) {
    if (ctx) hostCtx = ctx
    if (!persistJobs || closed || !configured()) return
    let started = false
    for (const [id, j] of jobs) {
      const meta = jobMeta.get(id)
      if (!meta || meta.activeRunner || j.cancelled || j.status !== 'queued') continue
      j.progressAt = Date.now()
      started = true
      runJobAsync(id, null, ctx || hostCtx)
    }
    if (started) onchange?.()
  }

  function wakeJobs(ctx) {
    if (ctx) hostCtx = ctx
    notifyWake()
    if (!persistJobs || closed || !configured()) return 0
    let active = 0
    let started = false
    for (const [id, j] of jobs) {
      const meta = jobMeta.get(id)
      if (!meta || j.cancelled) continue
      if (meta.activeRunner) {
        active++
        continue
      }
      if (j.saved) continue
      const resumeQueued = j.status === 'queued'
      const resumeTransient =
        j.status === 'failed' && meta.transientFailure && meta.autoResumes < MAX_AUTO_WAKE_RESUMES
      if (resumeQueued || resumeTransient) {
        if (resumeTransient) meta.autoResumes++
        resetJobForRetry(j)
        active++
        started = true
        runJobAsync(id, null, ctx || hostCtx)
      }
    }
    if (started) {
      saveJobs()
      onchange?.()
    }
    return active
  }

  function configure({ slskUser: nextUser, slskPass: nextPass, slskServer: nextServer } = {}) {
    let changed = false
    if (nextUser !== undefined && String(nextUser).trim() !== creds.user) {
      creds.user = String(nextUser).trim()
      changed = true
    }
    if (nextPass !== undefined && String(nextPass) !== creds.pass) {
      creds.pass = String(nextPass)
      changed = true
    }
    if (nextServer !== undefined) {
      const s = String(nextServer).trim() || DEFAULT_SERVER
      if (s !== creds.server) {
        creds.server = s
        changed = true
      }
    }
    if (changed) {
      closeClient()
      if (configured() && addonState === 'unloaded') probeAddon()
      onchange?.()
      if (persistJobs) wakeJobs(hostCtx)
    }
  }

  function info() {
    const isCfg = configured()
    const activeJobs = [...jobs.values()].filter(
      (j) => j.status === 'queued' || j.status === 'transferring' || j.status === 'announcing'
    ).length
    if (addonState === 'unavailable') {
      return {
        status: 'unavailable',
        available: false,
        configured: isCfg,
        connected: false,
        activeJobs,
        searchCap: SOULSEEK_SEARCH_CAP
      }
    }
    const st = client ? client.state() : null
    let status = 'configured'
    if (!isCfg) status = 'not configured'
    else if (st?.logged_in) status = 'connected'
    return {
      status,
      available: addonState === 'loaded' ? true : null,
      configured: isCfg,
      connected: Boolean(st?.logged_in),
      activeJobs,
      searchCap: SOULSEEK_SEARCH_CAP,
      staging: stagingLabel,
      listenPort: st ? Number(st.listen_port) || 0 : null,
      listenPortSetting: listenPort,
      inboundFailures,
      lastInboundFailure,
      transfersOk
    }
  }

  async function stop() {
    closed = true
    for (const j of jobs.values()) {
      if (persistJobs) {
        if (isCancelableStatus(j)) {
          j.status = 'queued'
          j.phase = 'queued'
          j.speed = 0
          j.queuePlace = null
        }
      } else if (isCancelableStatus(j)) {
        j.cancelled = true
        if (j.status === 'announcing') j.status = 'cancelled'
      }
    }
    notifyWake()
    saveJobs()
    closeClient()
  }

  if (persistJobs) loadPersistedJobs()
  if (configured()) probeAddon()

  return {
    name: 'soulseek',
    description:
      'Finds and mirrors lossless albums from Soulseek peers into the one-level album staging folder',
    async run(payload = {}, ctx) {
      if (!configured()) {
        await ensureAddon()
        return {
          skipped: true,
          status: addonState === 'unavailable' ? 'unavailable' : 'not configured'
        }
      }
      if (payload?.action === 'browse') return browse(payload)
      if (
        payload?.action === 'search' ||
        (typeof payload?.query === 'string' && !Array.isArray(payload?.files))
      ) {
        return search(payload)
      }
      if (Array.isArray(payload?.files)) {
        return mirror(payload, ctx)
      }
      await ensureLoggedIn()
      return { ok: true, ...info() }
    },
    search,
    browse,
    mirror,
    configure,
    listJobs,
    getJob,
    cancelJob,
    retryJob,
    wakeJobs,
    resumePersisted,
    stop,
    info
  }
}
