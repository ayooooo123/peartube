// PearTube Cast & TV Receiver stack (peartube-cast/v2). A receiver is a node with a player: senders find it by mDNS or
// by its key, connect to it as to any peer, and pair with and control it on a channel of that one connection
// (src/cast-control.js). The film reaches it over the same connection and the swarm. Pairing secrets stay outside
// Corestore, so they never reach replicating strangers.
import { createServer } from 'node:http'
import { mkdirSync, readdirSync, rmSync, statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isIPv4 } from 'node:net'
import os from 'node:os'
import hypercoreCrypto from 'hypercore-crypto'
import Corestore from 'corestore'
import HyperDHT from 'hyperdht'
import ByteStream from 'hypercore-byte-stream'
import b4a from 'b4a'
import {
  HEX64,
  RECEIVER_PORT,
  cleanName,
  cleanText,
  formatReceiverUri,
  formatWatchUri,
  parseUri,
  safeEqual
} from './protocol.js'
import { adNonce, interfaceAdapter, lanAddress, selfAddressAdapter } from './lan.js'
import {
  createCastStreamRelay,
  isHttpStreamUrl,
  isLoopbackHost,
  urlIsLoopback
} from './cast-relay.js'
import { qrSvg } from './qr.js'
import { CAST } from '../spec/protocols.js'
import {
  boundedEntry,
  commandFromWire,
  commandToWire,
  openControl,
  pairToWire,
  pairedFromWire,
  pairedToWire,
  serveControl,
  stateFromWire,
  stateToWire,
  subscribeToWire
} from './cast-control.js'
import { readJsonState, writeJsonState } from './state-file.js'
import { assertStorageFormat, openStorageFolder } from './node/storage-format.js'
import { logger } from '#logger'

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const CAST_SERVICE_TYPE = 'peartube-cast'
// Senders and receivers on one LAN join this LAN-only topic, so LAN discovery links their nodes (src/lan.js connects
// only peers that share a topic) before a cast needs the link.
const CAST_LAN_TOPIC = hypercoreCrypto.hash(b4a.from('peartube-cast/v2'))
// The mDNS TXT `v` of a receiver this version can cast to. Senders list any other as not current and never dial it.
const CAST_TXT_VERSION = '3'
const MAX_LINK = 2048 // the most of a load's link the wire carries (`commandToWire`, src/cast-control.js)
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, range',
  'access-control-expose-headers': 'content-length, content-range, accept-ranges'
}
const LOW_DISK_BOOT_BYTES = 2 * 1024 * 1024 * 1024
const LOW_DISK_STREAM_BYTES = 1536 * 1024 * 1024
// The receiver's read-ahead, in seconds of the stream it plays: the full window while the disk has room for it,
// down to the floor as free space runs out, never planning to use the last STREAM_RESERVE_BYTES. Watched blocks are
// trimmed only once free space falls under TRIM_FREE_BYTES (or three full windows, if larger), keeping BEHIND_SECONDS
// (a skip back stays local), every EVICT_EVERY_MS. Until the player reports a duration, a stream is assumed to run
// at a 4K remux's ~64 Mbps.
const READ_AHEAD_SECONDS = 120
const MIN_READ_AHEAD_SECONDS = 20
const BEHIND_SECONDS = 30
const TRIM_FREE_BYTES = 4 * 1024 * 1024 * 1024
const STREAM_RESERVE_BYTES = 1024 * 1024 * 1024
const STREAM_FLOOR_BYTES = 256 * 1024 * 1024
const DEFAULT_STREAM_BYTES_PER_SEC = 8 * 1024 * 1024
const EVICT_EVERY_MS = 15_000
// A load the TV shows no sign of playing for this long ends: no state report from its player and no read of its film.
// The TV's players and the desktop's video player report at least every 1.2 s, paused too.
const LOAD_IDLE_MS = 120_000

// Checks how much free flesh the filesystem still has for non-root UIDs before RocksDB gags on ENOSPC.
function freeDiskBytes(dir) {
  try {
    const st = statfsSync(dir)
    return Number(st.bavail) * Number(st.bsize)
  } catch {
    return Infinity
  }
}

// The TV receiver's peer folder, through the one storage gate: a folder a newer engine wrote is refused before the
// low-disk purge (or anything else) writes in it.
export function openReceiverStorage(storage) {
  openStorageFolder(storage, () => reclaimLowDiskReceiverStorage(storage))
}

// Purges stale receiver Corestores on boot when a tiny TV disk is choked, keeping pairing identity untouched.
export function reclaimLowDiskReceiverStorage(storage) {
  if (!storage) return false
  try {
    mkdirSync(storage, { recursive: true, mode: 0o700 })
    if (freeDiskBytes(storage) >= LOW_DISK_BOOT_BYTES) return false
    for (const name of readdirSync(storage)) {
      if (name === 'corestore' || name.startsWith('peer-')) {
        rmSync(join(storage, name), { recursive: true, force: true })
      }
    }
    return true
  } catch {
    return false
  }
}

const probedPeerDirs = new Map()

function isFolder(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

// Probes an external SSD/USB path with a real RocksDB Corestore lock+append before trusting it with P2P blocks.
// A folder a newer engine wrote is refused before the probe writes in it; a path that is not a folder falls back.
export async function resolvePeerStorage(candidate, fallback) {
  if (!candidate || candidate === fallback) return fallback
  if (isFolder(candidate)) assertStorageFormat(candidate)
  if (probedPeerDirs.has(candidate)) return probedPeerDirs.get(candidate) ? candidate : fallback
  const probeDir = join(candidate, '.rocksdb-probe')
  let ok = false
  let probe = null
  try {
    rmSync(probeDir, { recursive: true, force: true })
    mkdirSync(probeDir, { recursive: true })
    probe = new Corestore(probeDir)
    const c = probe.get({ name: 'probe' })
    await c.ready()
    await c.append(b4a.from('ok'))
    ok = true
  } catch {
    ok = false
  } finally {
    if (probe) await probe.close().catch(() => {})
    try {
      rmSync(probeDir, { recursive: true, force: true })
    } catch (err) {
      logger.debug('cast probe dir cleanup failed:', err?.message || err)
    }
  }
  probedPeerDirs.set(candidate, ok)
  return ok ? candidate : fallback
}

// A cast load's watch link, cut to what the wire carries. The title gives way first, a whole character at a time, so
// the channel and its kind stay; relay peer hints go only when the link is still too long without a title.
function castWatchLink(raw, source, peers) {
  let link = formatWatchUri(raw, source, 'channel', peers)
  let over = link.length - MAX_LINK
  if (over <= 0) return link
  const title = [...cleanText(raw.title, raw.id)]
  while (over > 0 && title.length) over -= encodeURIComponent(title.pop()).length
  const cut = { ...raw, title: title.join('') }
  link = formatWatchUri(cut, source, 'channel', peers)
  while (peers.length && link.length > MAX_LINK) {
    peers = peers.slice(0, -1)
    link = formatWatchUri(cut, source, 'channel', peers)
  }
  return link
}

export function normalizePairCode(raw) {
  return String(raw || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
}

function generatePairCode() {
  const bytes = hypercoreCrypto.randomBytes(6)
  let out = ''
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  return out
}

// What a cast load link carries, for the sender's log: its kind, the first 8 hex digits of its media key and the names
// of its query parameters, with the number of peer hints. Never a value: a key, a source or a peer is a capability, and
// a stream URL can name a host.
export function describeCastLink(link) {
  const s = String(link || '')
  if (/^https?:\/\//i.test(s)) return 'http stream'
  const m = /^peartube:\/\/(\w+)\/([0-9a-f]{8})?[^?]*(?:\?(.*))?$/i.exec(s)
  if (!m) return 'unknown link'
  const params = [...new URLSearchParams(m[3] || '')].map(([k, v]) =>
    k === 'peers' ? `peers(${v.split(',').filter(Boolean).length})` : k
  )
  return `${m[1]} ${m[2] ? m[2].toLowerCase() + '…' : '?'} params=${params.join(',') || 'none'}`
}

function randomHex(bytes = 16) {
  return b4a.toString(hypercoreCrypto.randomBytes(bytes), 'hex')
}

// The content type of the loopback stream. PearTube's player probes the bytes, so this is only a hint.
function guessMediaMime(entry) {
  const s = `${entry?.title || ''} ${entry?.id || ''}`.toLowerCase()
  if (s.includes('.webm')) return 'video/webm'
  if (s.includes('.mkv')) return 'video/x-matroska'
  if (s.includes('.avi')) return 'video/x-msvideo'
  return 'video/mp4'
}

export function idleCastState() {
  return {
    status: 'idle',
    mode: null,
    entry: null,
    positionMs: 0,
    durationMs: null,
    playing: false,
    buffering: false,
    ended: false,
    p2pPeers: 0,
    cachedBytes: 0,
    seeding: false,
    volume: 1,
    muted: false,
    tracks: [],
    audio: null,
    subtitle: null,
    error: null,
    updatedAt: Date.now()
  }
}

// Tracks live sockets on an HTTP server so shutting down never hangs waiting on open SSE leashes.
function attachSocketTracker(srv) {
  const sockets = new Set()
  srv.on('connection', (sock) => {
    sockets.add(sock)
    sock.once('close', () => sockets.delete(sock))
  })
  srv.closeAllAndStop = () =>
    new Promise((resolve) => {
      for (const s of sockets) s.destroy()
      sockets.clear()
      try {
        srv.close(() => resolve())
      } catch {
        resolve()
      }
    })
  return srv
}

function listenHttp(srv, port, host = '0.0.0.0', anyPort = true) {
  return new Promise((resolve, reject) => {
    const tryBind = (p) => {
      const onError = (err) => {
        srv.removeListener('listening', onListen)
        if (anyPort && p !== 0) tryBind(0)
        else reject(err)
      }
      const onListen = () => {
        srv.removeListener('error', onError)
        resolve(srv.address()?.port || p)
      }
      srv.once('error', onError)
      srv.once('listening', onListen)
      srv.listen(p, host)
    }
    tryBind(port)
  })
}

function writeJsonAtomic(file, data) {
  writeJsonState(file, data, { mode: 0o600 })
}

// A receiver's saved identity: its name, the seed of the key senders pair with, and its pairing secrets.
function loadIdentity(storage, name = '') {
  openStorageFolder(storage)
  const file = join(storage, 'receiver.json')
  let identity = readJsonState(file, {
    onMissing: () => null,
    validate: (val) =>
      Boolean(
        val && typeof val === 'object' && !Array.isArray(val) && HEX64.test(String(val.seed || ''))
      )
  })
  if (!identity) {
    identity = {
      deviceId: randomHex(16),
      name: cleanName(name),
      seed: randomHex(32),
      pairToken: randomHex(16),
      pairCode: generatePairCode()
    }
    writeJsonAtomic(file, identity)
  } else if (name && identity.name !== cleanName(name)) {
    identity.name = cleanName(name)
    writeJsonAtomic(file, identity)
  }
  return identity
}

// The key a receiver's node runs under. A host opens that node with it, so the key senders paired with stays the
// same after a restart.
export function receiverKeyPair(storage) {
  return HyperDHT.keyPair(b4a.from(loadIdentity(storage).seed, 'hex'))
}

// The instance name of one advertisement: the start of the display name, the start of the device id, and a nonce no
// advertisement had before (adNonce in src/lan.js). A DNS label holds 63 bytes, and a packet with a longer one cannot
// be decoded: 16 UTF-16 units are 48 bytes at most. A cut inside a character leaves half a surrogate pair, which has
// no UTF-8 form: the label on the wire is then not the name the receiver holds (V8 sends U+FFFD for the half), and
// the receiver does not answer to the name senders read. So the half goes too. Senders show the full name from the
// TXT record.
export function instanceName(name, deviceId, nonce) {
  return `${name.slice(0, 16).replace(/[\uD800-\uDBFF]$/, '')} (${deviceId.slice(0, 6)}-${nonce})`
}

function adapterForHost(host, customAdapter) {
  if (customAdapter)
    return typeof customAdapter === 'function' ? customAdapter(host) : customAdapter
  if (!host || host === '127.0.0.1') return selfAddressAdapter(host || '127.0.0.1')
  return interfaceAdapter(host)
}

// Cached for 3 s per core so the 1 s status loop doesn't recount a 150k-block video every tick.
const cachedCounts = new WeakMap() // core -> { at, key, val }
async function countCachedBlobBytes(core, blob, totalSize) {
  if (!core?.opened || !blob || blob.blockLength <= 0 || core.length <= blob.blockOffset) return 0
  const key = `${blob.blockOffset}:${core.length}`
  const hit = cachedCounts.get(core)
  if (hit && hit.key === key && Date.now() - hit.at < 3000) return hit.val
  const end = Math.min(blob.blockOffset + blob.blockLength, core.length)
  const blocks = await core.count(blob.blockOffset, end)
  let val
  if (blocks <= 0) val = 0
  else if (blocks >= blob.blockLength) val = totalSize
  else val = Math.min(totalSize, Math.round((blocks / blob.blockLength) * totalSize))
  cachedCounts.set(core, { at: Date.now(), key, val })
  return val
}

function parseHttpRange(rangeHeader, totalSize) {
  if (
    !rangeHeader ||
    typeof rangeHeader !== 'string' ||
    !rangeHeader.startsWith('bytes=') ||
    totalSize <= 0
  ) {
    return { partial: false, start: 0, end: Math.max(0, totalSize - 1) }
  }
  const spec = rangeHeader.slice(6).split(',')[0].trim()
  const dash = spec.indexOf('-')
  if (dash === -1) return { invalid: true }
  const left = spec.slice(0, dash).trim()
  const right = spec.slice(dash + 1).trim()
  let start = 0
  let end = totalSize - 1
  if (left === '') {
    const suffix = Number(right)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true }
    start = Math.max(0, totalSize - suffix)
  } else {
    start = Number(left)
    end = right === '' ? totalSize - 1 : Math.min(totalSize - 1, Number(right))
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    start > end
  ) {
    return { invalid: true }
  }
  return { partial: true, start, end }
}

// A reader past its first HOLD_AFTER_BYTES is the player streaming, not probing a header or an index. It gets no more
// bytes while fewer than HOLD_LOW_SECONDS of the film lie downloaded ahead of it (HOLD_SECONDS when it has just
// started or seeked), until HOLD_SECONDS do or HOLD_MAX_MS passes. The player then waits once, through one
// "Buffering…", instead of resuming with a second in hand and stalling again moments later: on the Pi a fresh stretch
// stalled for 1-2 s at 16, 82 and 93 s while the read-ahead was still building.
const HOLD_AFTER_BYTES = 2 * 1024 * 1024
const HOLD_SECONDS = 10
const HOLD_LOW_SECONDS = 2
const HOLD_MAX_MS = 20_000
async function holdIfThin(media, reader) {
  const { core, blob } = media
  const bs = Math.ceil(blob.byteLength / blob.blockLength)
  const rate = media.avgRate || DEFAULT_STREAM_BYTES_PER_SEC
  const at = Math.min(
    blob.blockOffset + blob.blockLength,
    blob.blockOffset + Math.floor(reader.pos / bs)
  )
  const blocksFor = (seconds) =>
    Math.min(blob.blockOffset + blob.blockLength - at, Math.ceil((rate * seconds) / bs))
  const buffered = async (seconds) => {
    const n = blocksFor(seconds)
    return n <= 0 || (await core.count(at, at + n)) === n
  }
  const cushioned = reader.cushioned
  reader.cushioned = true
  if (await buffered(cushioned ? HOLD_LOW_SECONDS : HOLD_SECONDS)) return
  const deadline = Date.now() + HOLD_MAX_MS
  while (!reader.closed && Date.now() < deadline && !(await buffered(HOLD_SECONDS))) {
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

// Serves the receiver's own player straight from the video core, with no prefetch of its own. The stock blob server
// downloads from the read position to the end of the file on every request (the player asks for `bytes=N-`), so a
// 77 GB film filled a Pi's SD card; the receiver's read-ahead (`steerReadAhead`) keeps one sliding window instead.
// Each open response is a reader whose position the window follows.
function serveWindowedStream(media, req, res, onReader, trackRead) {
  const total = media.blob.byteLength
  const parsed = parseHttpRange(req.headers.range, total)
  if (parsed.invalid) {
    res.writeHead(416, { ...CORS, 'content-range': `bytes */${total}` })
    res.end()
    return
  }
  const { partial, start, end } = parsed
  const headers = {
    ...CORS,
    'accept-ranges': 'bytes',
    'content-type': media.mime || 'video/mp4',
    'content-length': String(end - start + 1)
  }
  if (partial) headers['content-range'] = `bytes ${start}-${end}/${total}`
  res.writeHead(partial ? 206 : 200, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const reader = {
    pos: start,
    sent: 0,
    at: Date.now(),
    checkedAt: 0,
    holding: false,
    drained: true,
    cushioned: false,
    closed: false
  }
  // ByteStream closes the core it reads when it ends, so each reader gets its own session of the media's core.
  const rs = new ByteStream(media.core.session(), media.blob, {
    start,
    length: end - start + 1,
    prefetch: false
  })
  // The node counts this read, so a clear or a blob garbage pass does not compete with the film for the disk.
  const untrack = trackRead?.(media.coreKeyHex)
  const finish = () => {
    reader.closed = true
    media.readers.delete(reader)
    untrack?.()
    rs.destroy()
  }
  const resume = () => {
    if (!reader.holding && reader.drained) rs.resume()
  }
  media.readers.add(reader)
  media.lastReaderAt = reader.at
  rs.on('data', (chunk) => {
    reader.pos += chunk.byteLength
    reader.sent += chunk.byteLength
    reader.at = Date.now()
    media.servedBytes += chunk.byteLength
    if (!res.write(chunk)) {
      reader.drained = false
      rs.pause()
    }
    if (reader.sent >= HOLD_AFTER_BYTES && !reader.holding && reader.at - reader.checkedAt >= 500) {
      reader.checkedAt = reader.at
      reader.holding = true
      rs.pause()
      holdIfThin(media, reader)
        .catch(() => {})
        .finally(() => {
          reader.holding = false
          resume()
        })
    }
  })
  res.on('drain', () => {
    reader.drained = true
    resume()
  })
  rs.once('end', () => {
    media.readers.delete(reader)
    untrack?.()
    res.end()
  })
  rs.once('error', () => {
    finish()
    res.destroy()
  })
  res.once('close', finish)
  onReader()
}

// A TV receiver on `node`, the node the host opened for it (with `receiverKeyPair`, so pairings last). It advertises
// itself over mDNS, answers senders on the cast channel of their connection to that node, downloads what they cast
// over the swarm, and serves it to its own player on a loopback port.
export async function createReceiver({
  storage,
  // Where the node keeps the films it plays, when that is another disk than `storage`.
  peerStorage = null,
  name = os.hostname?.() || 'PearTube TV',
  port = RECEIVER_PORT,
  lanHost = null,
  node,
  adapter = null,
  // No pairing for senders in the same room: any sender on a LAN link may cast.
  openAuth = false,
  onCommand = null,
  onChange = null,
  // How long a load lasts that the TV shows no sign of playing.
  loadIdleMs = LOAD_IDLE_MS
}) {
  if (!node) throw new Error('A receiver needs a node')
  const identity = loadIdentity(storage, name)
  const peerRoot = await resolvePeerStorage(peerStorage, storage)
  const publicKey = node.peerKey
  node.joinLanTopic('cast', CAST_LAN_TOPIC)

  let currentHost = lanHost
  let actualPort = 0
  let closing = false
  let commandSeq = 0
  let state = idleCastState()
  let activeMedia = null
  let adHandle = null
  let holders = [] // stops reading from the peers the loaded link names as holding the film
  let loads = 0 // counts loads and stops, so a load that another one or a stop overtook dials no one
  let loadSeq = 0 // the command seq of the load now playing; the player's reports that end it name it
  let loadSeenAt = 0 // when the TV last showed it plays the current load
  // Wrong pairing codes, counted apart for LAN links and all others: a stranger across the internet cannot lock out
  // pairing in the room.
  const pairFailures = { lan: [], far: [], peers: new Map() }
  let lastLoadedBlobs = ''
  let evicting = false
  let lastEvictAt = 0
  // The last few loads stay streamable by token (a replay after the end, a late seek), each with its own window.
  const streams = new Map()
  function rememberStream(media) {
    streams.set(media.token, media)
    while (streams.size > 4) {
      const [token, old] = streams.entries().next().value
      old.window?.range.destroy()
      streams.delete(token)
    }
  }

  // One sliding download window ahead of the player, sized in seconds of the stream (its average bitrate, or the
  // player's recent read rate up to twice that) and shrunk by the free disk. Every EVICT_EVERY_MS, watched blocks more
  // than BEHIND_SECONDS (at least 64 MiB) behind the earliest reader are cleared, so the cache stays about one window
  // plus that margin and each pass clears only ~15 s of the stream: never a disk-sized clear on an SD card.
  async function steerReadAhead(media) {
    const { core, blob } = media
    if (!core?.opened || core.closing || !blob?.blockLength) return
    const bs = Math.ceil(blob.byteLength / blob.blockLength)
    const readers = [...media.readers]
    const lead =
      readers.filter((r) => r.sent >= 2 * 1024 * 1024).sort((a, b) => b.at - a.at)[0] ||
      readers[readers.length - 1]
    // A player reading the blocks over the media session is no HTTP reader: the node knows the byte it last read.
    const direct = lead ? undefined : node.streamProgress?.().get(media.coreKeyHex)
    let leadByte = 0
    if (lead) leadByte = lead.pos
    else if (direct !== undefined) leadByte = direct
    else if (state.durationMs > 0)
      leadByte = Math.floor((state.positionMs / state.durationMs) * blob.byteLength)
    const avg =
      media === activeMedia && state.durationMs > 0
        ? blob.byteLength / (state.durationMs / 1000)
        : media.avgRate || DEFAULT_STREAM_BYTES_PER_SEC
    media.avgRate = avg
    const rate = Math.max(avg, Math.min(media.readRate, 2 * avg))
    const last = blob.blockOffset + blob.blockLength
    const first = Math.min(last - 1, blob.blockOffset + Math.floor(leadByte / bs))
    const fullEnd = Math.min(last, first + Math.ceil((rate * READ_AHEAD_SECONDS) / bs))
    const cachedAhead = (await core.count(first, fullEnd)) * bs
    const free = freeDiskBytes(peerRoot)
    // The floor keeps a jitter buffer when the reserve is already used, but never more than the disk can hold above
    // STREAM_FLOOR_BYTES: below that the window shrinks to the block being read and the player reads on demand.
    const wanted = Math.max(
      rate * MIN_READ_AHEAD_SECONDS,
      Math.min(rate * READ_AHEAD_SECONDS, free - STREAM_RESERVE_BYTES + cachedAhead)
    )
    const ahead = Math.min(wanted, Math.max(0, free - STREAM_FLOOR_BYTES + cachedAhead))
    const end = Math.min(last, first + Math.max(1, Math.ceil(ahead / bs)))
    if (closing || !streams.has(media.token)) return
    const win = media.window
    const step = Math.max(4, Math.floor((end - first) / 8))
    if (!win || Math.abs(first - win.start) >= step || Math.abs(end - win.end) >= step) {
      const range = core.download({ start: first, end, linear: true })
      win?.range.destroy()
      media.window = { range, start: first, end }
    }
    // Trimming waits until the disk needs the space: each pass is block clears plus a compaction on the storage
    // thread, and on the Pi's SSD with 960 GB free that every-15 s burst only competed with playback. Under the
    // reserve it runs every 3 s and keeps only 64 MiB behind, so the disk never fills mid-film. It also waits while
    // the player starts or seeks (buffering, or a reader opened in the last 20 s) unless the disk is nearly full:
    // after a seek everything before the new spot counts as watched, and clearing hundreds of MB then held up the
    // new reads (the Pi went 10 s without receiving a byte). Each pass clears at most twice what the stream plays
    // between passes, so a backlog drains over several passes.
    const tight = free < STREAM_RESERVE_BYTES
    const needed = free < Math.max(TRIM_FREE_BYTES, 3 * rate * READ_AHEAD_SECONDS)
    const settling =
      (media === activeMedia && state.buffering) || Date.now() - (media.lastReaderAt || 0) < 20_000
    if (
      media.coreKeyHex &&
      needed &&
      !evicting &&
      (!settling || free < STREAM_FLOOR_BYTES) &&
      Date.now() - lastEvictAt >= (tight ? 3000 : EVICT_EVERY_MS)
    ) {
      evicting = true
      lastEvictAt = Date.now()
      const playheadByte = Math.min(leadByte, ...readers.map((r) => r.pos))
      const keepBehindBytes = tight
        ? 64 * 1024 * 1024
        : Math.max(64 * 1024 * 1024, Math.ceil(rate * BEHIND_SECONDS))
      const maxBytes = Math.max(128 * 1024 * 1024, Math.ceil(rate * (EVICT_EVERY_MS / 1000) * 2))
      node
        .evictBehind?.(media.coreKeyHex, blob, { playheadByte, keepBehindBytes, maxBytes })
        .catch(() => {})
        .finally(() => {
          evicting = false
        })
    }
  }

  let steering = false
  async function steerStreams() {
    if (steering || closing) return
    steering = true
    try {
      const now = Date.now()
      // A player reading the film, over HTTP or the media session, plays the load.
      if (activeMedia) {
        const read = `${activeMedia.servedBytes}:${node.streamProgress?.().get(activeMedia.coreKeyHex)}`
        if (read !== activeMedia.lastRead) loadSeenAt = now
        activeMedia.lastRead = read
      }
      if (loadSeq && now - loadSeenAt > loadIdleMs) endLoad()
      for (const media of streams.values()) {
        const seconds = Math.max(0.25, (now - media.rateAt) / 1000)
        media.readRate =
          0.8 * media.readRate + 0.2 * ((media.servedBytes - media.rateServed) / seconds)
        media.rateAt = now
        media.rateServed = media.servedBytes
        if (media.readers.size > 0 || media === activeMedia) {
          await steerReadAhead(media).catch(() => {})
        } else if (media.window) {
          media.window.range.destroy()
          media.window = null
        }
      }
    } finally {
      steering = false
    }
  }
  const readAheadTimer = setInterval(steerStreams, 1000)
  readAheadTimer.unref?.()

  // Cast channels senders have open, those sent each state change, and, for those whose last push the connection
  // took with a false ("wait for drain"), their 'drain' listener and whether a newer state is waiting.
  const controls = new Set()
  const subscribers = new Set()
  const draining = new Map() // control -> { ondrain, behind }

  function pairingUri() {
    return formatReceiverUri({
      publicKey,
      deviceId: identity.deviceId,
      name: identity.name,
      token: identity.pairToken,
      p2p: true
    })
  }

  let cachedQrUri = ''
  let cachedQrSvg = ''
  let cachedFreeBytes = 0
  let cachedFreeAt = 0
  let lastLocalNotifyKey = ''

  function currentFreeBytes() {
    const now = Date.now()
    if (now - cachedFreeAt >= 5000) {
      const f = freeDiskBytes(peerRoot)
      cachedFreeBytes = Number.isFinite(f) ? f : 0
      cachedFreeAt = now
    }
    return cachedFreeBytes
  }

  // What this device's own screen shows: who the receiver is, how to pair with it, and what it plays.
  function info() {
    const uri = pairingUri()
    // Hold the rendered QR SVG hot in memory so playback state ticks never re-run Reed-Solomon math on QuickJS.
    if (uri !== cachedQrUri) {
      cachedQrUri = uri
      cachedQrSvg = qrSvg(uri)
    }
    return {
      protocol: CAST.protocol,
      deviceId: identity.deviceId,
      name: identity.name,
      publicKey,
      host: currentHost || null,
      port: actualPort,
      authRequired: !openAuth,
      routes: node.status().routes,
      storageFreeBytes: currentFreeBytes(),
      externalStorage: Boolean(
        String(peerRoot).startsWith('/mnt/expand/') ||
        (peerStorage && peerRoot === peerStorage && peerRoot !== storage)
      ),
      state,
      pairCode: openAuth ? 'OPEN' : identity.pairCode,
      pairingUri: uri,
      qrSvg: cachedQrSvg
    }
  }

  function notifyLocalHost(force = false) {
    if (!onChange) return
    const key = `${currentHost || ''}:${actualPort}:${identity.pairCode}:${state.status}:${state.mode || ''}:${state.p2pPeers || 0}:${state.playing}:${state.buffering}:${state.ended}:${state.error || ''}:${state.entry?.id || ''}`
    if (!force && key === lastLocalNotifyKey) return
    lastLocalNotifyKey = key
    onChange(state)
  }

  // One push per state change per subscriber. After a false the subscriber gets nothing until its connection drains;
  // then the newest state goes once, if one came meanwhile, and its answer counts like the first.
  function pushState(control, wire) {
    if (control.emit('state', wire) !== false) return
    const wait = {
      behind: false,
      ondrain() {
        stopDraining(control)
        if (wait.behind && !closing && subscribers.has(control))
          pushState(control, stateToWire(state))
      }
    }
    draining.set(control, wait)
    control.conn.on('drain', wait.ondrain)
  }

  function stopDraining(control) {
    const wait = draining.get(control)
    if (!wait) return
    draining.delete(control)
    control.conn.off('drain', wait.ondrain)
  }

  function broadcastState() {
    const wire = stateToWire(state)
    for (const control of subscribers) {
      const wait = draining.get(control)
      if (wait) wait.behind = true
      else pushState(control, wire)
    }
    notifyLocalHost(false)
  }

  function updateState(patch) {
    state = { ...state, ...patch, updatedAt: Date.now() }
    broadcastState()
    return state
  }

  // Ends what the current load reads: the peers its link names as holders (with their busy-relay retries) and its
  // read-ahead. Every place that ends or replaces the load calls this.
  function endLoad() {
    for (const leave of holders) leave()
    holders = []
    loadSeq = 0
    activeMedia = null
  }

  // A load that a newer load, a stop or close overtook while it waited goes no further: it must not install its film
  // or start the player after them.
  function checkLoad(load) {
    if (load !== loads || closing) {
      throw Object.assign(new Error('A newer load or stop replaced this one'), { status: 409 })
    }
  }

  async function prepareMediaLoad(cmd) {
    const load = ++loads
    endLoad()
    // Bounded as it travels (src/cast-control.js): this entry goes into every later state push.
    const entry = boundedEntry(
      cmd.entry
        ? {
            key: String(cmd.entry.key || ''),
            id: String(cmd.entry.id || 'stream'),
            title: cleanName(cmd.entry.title, cmd.entry.id || 'PearTube Stream'),
            size: Number(cmd.entry.size) || 0,
            sha256: String(cmd.entry.sha256 || '')
          }
        : { key: '', id: 'stream', title: 'PearTube Stream', size: 0, sha256: '' }
    )

    const magnet = typeof cmd.magnetUrl === 'string' ? cmd.magnetUrl.trim() : ''
    if (isHttpStreamUrl(magnet)) {
      let parsed
      try {
        parsed = new URL(magnet)
      } catch {
        throw Object.assign(new Error('Invalid HTTP stream URL for cast'), { status: 400 })
      }
      if (!parsed.hostname || isLoopbackHost(parsed.hostname)) {
        throw Object.assign(new Error('Cast HTTP stream URL must use a reachable network host'), {
          status: 400
        })
      }
      return { load, entry, mode: 'http', streamUrl: magnet }
    }
    // The film comes over the swarm this node is on, public or private as the node is set: a cast never switches it.
    const watch = magnet.startsWith('peartube://watch/') ? parseUri(magnet) : null
    if (watch?.action !== 'watch')
      throw new Error('A cast load needs a peartube://watch link or HTTP stream URL')
    const { blobs, blob } = watch.entry
    const freeNow = freeDiskBytes(peerRoot)
    if (
      freeNow < LOW_DISK_BOOT_BYTES ||
      (lastLoadedBlobs &&
        lastLoadedBlobs !== blobs &&
        freeNow < Math.max(3 * 1024 * 1024 * 1024, (entry.size || 0) + LOW_DISK_STREAM_BYTES))
    ) {
      await node
        .clearCache?.(null, { keepBlobsHex: freeNow < LOW_DISK_STREAM_BYTES ? null : blobs })
        .catch(() => {})
      checkLoad(load)
    }
    lastLoadedBlobs = blobs
    const opened = await node.openUri(cmd.magnetUrl)
    checkLoad(load)
    // A link without a channel names the relays that answered the sender's global search with this film; they hold
    // it whole. Read from until the next load, a stop or close, and only for this file.
    holders = watch.peers.map((hex) => node.joinHolder(hex, watch.entry))
    let core
    try {
      core = await node.blobCore(blobs)
    } catch (err) {
      // This load never gets a seq, so the idle check never ends it: leave its holders now, unless a newer load or a
      // stop already did and the holders are theirs.
      if (load === loads) endLoad()
      throw err
    }
    checkLoad(load)
    const token = randomHex(16)
    activeMedia = {
      token,
      entry,
      mime: guessMediaMime(entry),
      core,
      coreKeyHex: blobs,
      blob,
      readers: new Set(),
      servedBytes: 0,
      readRate: 0,
      rateAt: Date.now(),
      rateServed: 0,
      avgRate: 0,
      window: null
    }
    rememberStream(activeMedia)
    // A player on the media session reads this node's own key for the film (`mediaKey`) like any library entry; one
    // that only speaks HTTP reads the windowed route (bounded read-ahead), not the node's blob server, which would
    // download to the end of the film.
    return {
      load,
      entry,
      mode: node.privateRouting ? 'private-p2p' : 'p2p',
      streamUrl: `http://127.0.0.1:${actualPort}/cast/v1/p2p/${token}`,
      mediaKey: opened.entry.key
    }
  }

  async function applyCommand(cmd) {
    const action = String(cmd?.action || '')
    if (!action) throw Object.assign(new Error('action is required'), { status: 400 })
    if (action === 'status') return state

    if (action === 'load') {
      const prepared = await prepareMediaLoad(cmd)
      const startPositionMs = Math.max(0, Number(cmd.startPositionMs) || 0)
      const cachedBytes = await countCachedBlobBytes(
        activeMedia?.core,
        activeMedia?.blob,
        prepared.entry.size
      )
      checkLoad(prepared.load)
      const stNode = node.status()
      const p2pPeers = stNode.peers + stNode.lanPeers
      updateState({
        status: 'loading',
        mode: prepared.mode,
        entry: prepared.entry,
        positionMs: startPositionMs,
        durationMs: null,
        playing: true,
        buffering: true,
        ended: false,
        p2pPeers,
        cachedBytes,
        seeding: cachedBytes > 0,
        tracks: [],
        audio: null,
        subtitle: null,
        error: null
      })
      loadSeq = ++commandSeq
      loadSeenAt = Date.now()
      const fullCmd = {
        seq: loadSeq,
        action: 'load',
        entry: prepared.entry,
        mode: prepared.mode,
        streamUrl: prepared.streamUrl,
        mediaKey: prepared.mediaKey,
        startPositionMs
      }
      if (onCommand) await onCommand(fullCmd, { updateState, getState: () => state })
      return state
    }

    if (action === 'stop') {
      // Keep seededBlobs downloading & seeding in Corestore so this TV remains a normal swarm peer!
      loads++
      endLoad()
      const fullCmd = { seq: ++commandSeq, action: 'stop' }
      if (onCommand) await onCommand(fullCmd, { updateState, getState: () => state })
      return updateState(idleCastState())
    }

    const nextPatch = {}
    if (action === 'play') {
      nextPatch.playing = true
      nextPatch.status = 'playing'
      nextPatch.ended = false
    } else if (action === 'pause') {
      nextPatch.playing = false
      nextPatch.status = 'paused'
    } else if (action === 'togglePlay') {
      nextPatch.playing = !state.playing
      nextPatch.status = nextPatch.playing ? 'playing' : 'paused'
    } else if (action === 'seek') {
      nextPatch.positionMs = Math.max(0, Number(cmd.positionMs) || 0)
      nextPatch.ended = false
    } else if (action === 'skip') {
      nextPatch.positionMs = Math.max(0, (state.positionMs || 0) + (Number(cmd.deltaMs) || 0))
      nextPatch.ended = false
    } else if (action === 'selectAudio') {
      nextPatch.audio = Number(cmd.stream)
    } else if (action === 'selectSubtitle') {
      nextPatch.subtitle = Number(cmd.stream)
    } else if (action === 'volume') {
      if (typeof cmd.volume === 'number') nextPatch.volume = Math.max(0, Math.min(1, cmd.volume))
      if (typeof cmd.muted === 'boolean') nextPatch.muted = cmd.muted
    } else {
      throw Object.assign(new Error(`Unsupported cast action: ${action}`), { status: 400 })
    }

    const fullCmd = {
      seq: ++commandSeq,
      ...cmd,
      action,
      ...(nextPatch.positionMs !== undefined ? { positionMs: nextPatch.positionMs } : {})
    }
    if (onCommand) await onCommand(fullCmd, { updateState, getState: () => state })
    return updateState(nextPatch)
  }

  // The receiver's own player reads the film here. The port answers this device only.
  const httpSrv = attachSocketTracker(
    createServer((req, res) => {
      const p = new URL(req.url || '/', 'http://127.0.0.1').pathname
      const streamMatch =
        (req.method === 'GET' || req.method === 'HEAD') &&
        p.match(/^\/cast\/v1\/p2p\/([0-9a-f]{32})$/)
      const media = streamMatch && streams.get(streamMatch[1])
      if (media) return serveWindowedStream(media, req, res, steerStreams, node.trackRead)
      // Playback telemetry for a tool on this device (android/capture-network.mjs through `adb forward`).
      if (req.method === 'GET' && p === '/cast/v1/info') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            deviceId: identity.deviceId,
            name: identity.name,
            routes: node.status().routes,
            state
          })
        )
        return
      }
      res.writeHead(404, CORS)
      res.end()
    })
  )

  actualPort = await listenHttp(httpSrv, port, '127.0.0.1')

  function failedPairings(onLan, peerHex) {
    const now = Date.now()
    const kind = onLan ? 'lan' : 'far'
    pairFailures[kind] = pairFailures[kind].filter((t) => now - t < 15_000)
    const peer = (pairFailures.peers.get(peerHex) || []).filter((t) => now - t < 15_000)
    if (peer.length) pairFailures.peers.set(peerHex, peer)
    else pairFailures.peers.delete(peerHex)
    // Per-peer limit (6 in 15 s) stops one stranger from locking out every other far peer; global cap (24) bounds brute force across keys.
    if (peer.length >= 6 || pairFailures[kind].length >= 24)
      throw new Error('Too many pairing attempts; wait 15 seconds')
    return { kind, peer }
  }
  // Pairing and remote control: the only way in besides this device's own screen. Any peer that connects to the node
  // can send these, so each request is checked. An open receiver is open to the room it is in (LAN links), not to
  // every peer on the internet.
  function trustedOn(control) {
    const onLan = node.isLanConnection(control.conn)
    return { onLan, trusted: openAuth && onLan }
  }
  function authorize(token, control) {
    if (!trustedOn(control).trusted && !safeEqual(token, identity.pairToken))
      throw new Error('Unauthorized; pair with this TV first')
  }
  const handlers = {
    pair({ code }, control) {
      const { onLan, trusted } = trustedOn(control)
      let peerHex = onLan ? 'lan' : 'far'
      if (control.conn.remotePublicKey) {
        peerHex = b4a.toString(control.conn.remotePublicKey, 'hex')
      }
      const { kind, peer } = failedPairings(onLan, peerHex)
      if (!trusted && !safeEqual(normalizePairCode(code), identity.pairCode)) {
        const at = Date.now()
        pairFailures[kind].push(at)
        peer.push(at)
        if (pairFailures.peers.size >= 256 && !pairFailures.peers.has(peerHex))
          pairFailures.peers.delete(pairFailures.peers.keys().next().value)
        pairFailures.peers.set(peerHex, peer)
        throw new Error('Invalid TV pairing code')
      }
      // An open receiver takes any LAN link without a code, so it hands that peer no permanent token: a saved one
      // would keep working from anywhere after the room is left.
      return pairedToWire({
        deviceId: identity.deviceId,
        name: identity.name,
        publicKey,
        token: trusted ? '' : identity.pairToken
      })
    },
    subscribe({ token }, control) {
      authorize(token, control)
      // A subscription is the channel's: one that closed already gets none.
      if (!control.closed) subscribers.add(control)
      return stateToWire(state)
    },
    async command(wire, control) {
      authorize(wire.token, control)
      return stateToWire(await applyCommand(commandFromWire(wire)))
    }
  }
  const unserve = new Map() // connection -> stops answering on it
  function serve(conn) {
    unserve.set(
      conn,
      serveControl(conn, {
        handlers,
        onOpen: (control) => controls.add(control),
        onClose: (control) => {
          controls.delete(control)
          subscribers.delete(control)
          stopDraining(control)
        }
      })
    )
    conn.once('close', () => unserve.delete(conn))
  }
  const stopServing = node.onConnection(serve)
  for (const conn of node.peerConnections()) serve(conn)

  // The advertisement names the node's LAN endpoint, the address a sender dials. It is renewed when that changes, each
  // time under a name never used before (see adNonce in src/lan.js): senders know a receiver by TXT `id` and `name`.
  let adSig = ''

  async function refreshMdns() {
    const lan = node.lanEndpoint()
    const sig = `${currentHost}|${lan?.port || 0}`
    if (adHandle && sig === adSig) return
    const prev = adHandle
    adHandle = null
    if (prev) await Promise.resolve(prev.stop?.()).catch(() => {})
    if (closing || (!currentHost && !adapter)) return
    try {
      const mdns = adapterForHost(currentHost, adapter)
      adHandle = mdns.advertise(
        {
          name: instanceName(identity.name, identity.deviceId, adNonce()),
          type: CAST_SERVICE_TYPE,
          protocol: 'tcp',
          port: lan?.port || RECEIVER_PORT,
          txt: {
            proto: CAST_SERVICE_TYPE,
            v: CAST_TXT_VERSION,
            id: identity.deviceId,
            name: identity.name,
            h: currentHost || '127.0.0.1',
            pk: publicKey,
            lp: String(lan?.port || 0),
            auth: openAuth ? 'open' : 'code'
          }
        },
        { onError: () => {} }
      )
      adSig = sig
    } catch (err) {
      logger.debug('cast mDNS advertise failed:', err?.message || err)
    }
  }

  await refreshMdns()
  let statsBusy = false
  const peerStatsTimer = setInterval(async () => {
    if (closing || statsBusy || !activeMedia || !state.entry) return
    statsBusy = true
    try {
      const media = activeMedia
      const st = node.status()
      const p2pPeers = (st.peers || 0) + (st.lanPeers || 0)
      const size = state.entry.size || media.blob?.byteLength || 0
      const cachedBytes = await countCachedBlobBytes(media.core, media.blob, size)
      if (media !== activeMedia) return
      const seeding = cachedBytes > 0
      if (
        p2pPeers !== state.p2pPeers ||
        cachedBytes !== state.cachedBytes ||
        seeding !== state.seeding
      ) {
        updateState({ p2pPeers, cachedBytes, seeding })
      }
    } catch (err) {
      logger.debug('cast peer stats tick failed:', err?.message || err)
    } finally {
      statsBusy = false
    }
  }, 1000)
  peerStatsTimer.unref?.()

  return {
    get port() {
      return actualPort
    },
    get publicKey() {
      return publicKey
    },
    get deviceId() {
      return identity.deviceId
    },
    peerStatus: () => node.status(),
    info,
    state: () => state,
    reportState(patch) {
      if (!patch || typeof patch !== 'object') return state
      // The player stopped (idle) or could not start (failed). A report that names its load by `seq` ends only that
      // load: it frees the peers read for it and stops reading ahead, and a report for an older load changes nothing.
      // One without `seq`, from an older player, acts as before.
      const ends = Boolean(patch.idle || patch.failed)
      if (patch.seq != null && Number(patch.seq) !== loadSeq) return state
      loadSeenAt = Date.now()
      if (ends && patch.seq != null) endLoad()
      if (patch.idle) {
        activeMedia = null
        return updateState(idleCastState())
      }
      const playing = Boolean(patch.playing)
      const ended = Boolean(patch.ended)
      const buffering = Boolean(patch.buffering)
      const error = patch.error ? String(patch.error) : null
      let status = 'paused'
      if (!state.entry) status = 'idle'
      else if (error) status = 'error'
      else if (ended) status = 'ended'
      else if (buffering) status = 'buffering'
      else if (playing) status = 'playing'
      const next = updateState({
        status,
        positionMs: Math.max(0, Number(patch.positionMs) || 0),
        durationMs:
          patch.durationMs != null && Number(patch.durationMs) > 0
            ? Number(patch.durationMs)
            : state.durationMs,
        playing,
        buffering,
        ended,
        tracks: Array.isArray(patch.tracks) ? patch.tracks : state.tracks,
        audio: patch.audio !== undefined ? patch.audio : state.audio,
        subtitle: patch.subtitle !== undefined ? patch.subtitle : state.subtitle,
        videoDecoder: patch.videoDecoder !== undefined ? patch.videoDecoder : state.videoDecoder,
        droppedFrames:
          patch.droppedFrames !== undefined
            ? Number(patch.droppedFrames) || 0
            : state.droppedFrames || 0,
        error
      })
      // Playback finished, yet our Corestore keeps seeding the cached video P2P to the swarm!
      if (ended) activeMedia = null
      return next
    },
    command: applyCommand,
    async setHost(nextHost) {
      const moved = nextHost !== currentHost
      currentHost = nextHost
      await refreshMdns()
      if (moved) notifyLocalHost(true)
    },
    async close() {
      if (closing) return
      closing = true
      clearInterval(peerStatsTimer)
      clearInterval(readAheadTimer)
      for (const media of streams.values()) media.window?.range.destroy()
      streams.clear()
      endLoad()
      const prevAd = adHandle
      adHandle = null
      if (prevAd) await Promise.resolve(prevAd.stop?.()).catch(() => {})
      stopServing()
      for (const stop of unserve.values()) stop()
      unserve.clear()
      for (const control of [...controls]) control.close()
      await httpSrv.closeAllAndStop()
    }
  }
}

// The sender's side: finds receivers by mDNS, keeps the ones it paired with, and casts to one over this device's
// node. It also runs this device's own receiver, when the device is a TV.
export function createCastController({
  storage,
  getNode,
  ensureNode = null,
  getLanHost = () => null,
  adapter = null,
  onchange = null
}) {
  openStorageFolder(storage)
  const savedFile = join(storage, 'cast-receivers.json')
  const saved = new Map() // receiver id -> { id, name, publicKey, token }
  try {
    const items = readJsonState(savedFile, {
      onMissing: () => [],
      validate: (val) => Array.isArray(val)
    })
    for (const item of items) {
      if (item?.id) saved.set(item.id, item)
    }
  } catch (err) {
    logger.error('cast-receivers.json load failed:', err?.message || err)
  }

  const discovered = new Map()
  const streamRelay = createCastStreamRelay()
  let browseHandle = null
  let browseHost = undefined
  let localReceiver = null
  let active = null
  let closing = false

  function emitChange() {
    if (!closing) onchange?.()
  }

  function persistSaved() {
    writeJsonAtomic(savedFile, [...saved.values()])
  }

  async function refreshBrowse(host) {
    if (host === browseHost && browseHandle) return
    const prev = browseHandle
    browseHandle = null
    browseHost = host
    if (prev) await Promise.resolve(prev.stop?.()).catch(() => {})
    if (closing || (!host && !adapter)) {
      discovered.clear()
      emitChange()
      return
    }
    try {
      const mdns = adapterForHost(host, adapter)
      browseHandle = mdns.browse(
        { type: CAST_SERVICE_TYPE, protocol: 'tcp' },
        {
          onService(svc) {
            if (svc?.type !== CAST_SERVICE_TYPE && svc?.txt?.proto !== CAST_SERVICE_TYPE) return
            const txt = svc.txt || {}
            const id = String(txt.id || txt.pk || '').trim()
            if (!id || (localReceiver && id === localReceiver.deviceId)) return
            let addr = null
            if (isIPv4(String(txt.h || ''))) addr = String(txt.h)
            else if (Array.isArray(svc.addresses)) addr = svc.addresses.find(isIPv4) || null
            if (!addr) return
            const lanPort = Number(txt.lp) || 0
            discovered.set(id, {
              id,
              name: cleanName(txt.name || svc.name, 'PearTube TV'),
              host: addr,
              publicKey: HEX64.test(String(txt.pk || '').toLowerCase())
                ? String(txt.pk).toLowerCase()
                : '',
              // Where the receiver's node answers on this LAN.
              lan: lanPort > 0 ? { host: addr, port: lanPort } : null,
              auth: txt.auth === 'open' ? 'open' : 'code',
              // A receiver on another PearTube version advertises another `v`, refuses this one's channel, and is
              // never dialed.
              current: txt.v === CAST_TXT_VERSION,
              // The advertisement heard last for this id. An older one (a restart, a new address) can still go down later.
              adName: svc.name
            })
            emitChange()
          },
          onServiceDown(svc) {
            const id = String(svc?.txt?.id || '')
            if (id && discovered.get(id)?.adName === svc.name && discovered.delete(id)) emitChange()
          },
          onError() {}
        }
      )
    } catch (err) {
      logger.debug('cast mDNS browse failed:', err?.message || err)
    }
  }

  const pairedWith = (disc) =>
    saved.get(disc.id) ||
    [...saved.values()].find((s) => s.publicKey && s.publicKey === disc.publicKey) ||
    null
  // The id a discovered receiver is listed under: its saved pairing's (matched by id or by key, since a receiver can
  // advertise another id than the one pairing saved), else its own. The list and the dial resolve it the same way.
  const listedId = (disc) => pairedWith(disc)?.id || disc.id

  function listReceivers() {
    const merged = new Map()
    for (const d of discovered.values()) {
      const pair = pairedWith(d)
      merged.set(listedId(d), {
        id: listedId(d),
        name: d.name || pair?.name || 'PearTube TV',
        host: d.host,
        publicKey: pair?.publicKey || d.publicKey,
        online: true,
        paired: Boolean(pair?.token) || d.auth === 'open',
        p2p: true,
        transport: 'lan+p2p',
        auth: d.auth,
        // A receiver on another PearTube version cannot be cast to until both run the same one.
        current: d.current
      })
    }
    for (const [id, s] of saved) {
      if (merged.has(id) || !s.publicKey) continue
      merged.set(id, {
        id,
        name: s.name || 'Paired TV',
        host: null,
        publicKey: s.publicKey,
        online: true,
        paired: Boolean(s.token),
        p2p: true,
        transport: 'p2p',
        auth: 'code',
        current: true
      })
    }
    return [...merged.values()]
  }

  // What is known about a receiver: what pairing saved and what mDNS shows now. The saved key wins: mDNS is unsigned.
  function receiverTarget(receiverId) {
    const disc =
      discovered.get(receiverId) ||
      [...discovered.values()].find((d) => listedId(d) === receiverId) ||
      null
    const pair = saved.get(receiverId) || (disc && pairedWith(disc))
    return {
      publicKey: pair?.publicKey || disc?.publicKey || '',
      lan: disc?.lan || null,
      current: disc ? disc.current : true,
      token: pair?.token || '',
      name: disc?.name || pair?.name || 'PearTube TV',
      auth: disc?.auth || 'code'
    }
  }

  // Each channel to a receiver joins its peer under an owner of its own, so the end of one never leaves a peer that
  // another channel, a pairing or a newer cast, still uses.
  let holds = 0

  // Connects this device's node to the receiver's node, on the LAN when mDNS showed its address, opens the cast
  // channel on that connection (src/cast-control.js) and passes it to `use`. The channel and the peer join outlive
  // `use` only when it calls `keep`, which returns the function that ends both; any failure, timeout or replacement
  // before that ends them here.
  async function withReceiver({ publicKey, lan = null, current = true }, handlers, use) {
    if (!HEX64.test(publicKey))
      throw new Error('This receiver has no key: pair it again with its link or code')
    if (!current)
      throw new Error(
        'This receiver runs a different PearTube version: update PearTube on both devices'
      )
    const node = getNode() || (ensureNode ? await ensureNode() : null)
    if (!node) throw new Error('P2P node is not started')
    node.joinLanTopic('cast', CAST_LAN_TOPIC)
    const owner = `cast:${++holds}`
    let control = null
    let kept = false
    const release = () => {
      control?.close()
      node.leavePeer?.(publicKey, { owner })
    }
    try {
      const conn = await node.connectPeer(publicKey, { lan, owner })
      control = await openControl(conn, handlers)
      control.transport = node.isLanConnection(conn) ? 'lan' : 'p2p'
      return await use(control, () => {
        kept = true
        return release
      })
    } finally {
      if (!kept) release()
    }
  }

  // Pairs with a receiver: by its link, which carries the token, or by the 6-character code on its screen. `address`
  // is a receiver's 64-hex key as a user typed it.
  async function pairReceiver({
    id = '',
    code = '',
    uri = '',
    address = '',
    publicKey = '',
    name = ''
  } = {}) {
    let token = ''
    if (uri) {
      const parsed = parseUri(uri)
      if (parsed.action !== 'receiver') throw new Error('Expected a peartube://receiver/... URI')
      ;({ publicKey, token } = parsed)
      id = id || parsed.deviceId
      name = name || parsed.name
    }
    if (address) publicKey = String(address).trim()
    const disc =
      discovered.get(id) ||
      [...discovered.values()].find(
        (d) => d.publicKey && d.publicKey === publicKey.toLowerCase()
      ) ||
      null
    const key = (publicKey || disc?.publicKey || id).toLowerCase()
    if (!HEX64.test(key)) throw new Error('Enter a receiver link or its 64-hex key')
    let record = {
      id: disc?.id || id || key,
      name: cleanName(name || disc?.name, 'PearTube TV'),
      publicKey: key,
      token
    }
    if (!token) {
      const target = { publicKey: key, lan: disc?.lan, current: disc ? disc.current : true }
      const res = await withReceiver(target, {}, async (control) =>
        pairedFromWire(await control.call('pair', pairToWire(normalizePairCode(code))))
      )
      record = {
        id: res.deviceId || record.id,
        name: cleanName(res.name || record.name, 'PearTube TV'),
        publicKey: key,
        token: res.token || ''
      }
    }
    saved.set(record.id, record)
    persistSaved()
    emitChange()
    return record
  }

  function removeReceiver(id) {
    const removed = saved.delete(id)
    if (removed) {
      persistSaved()
      emitChange()
    }
    return { removed }
  }

  // Each cast or attach owns the session only while no newer cast, attach or stop came after it: those take
  // seconds, and one that finishes after it was replaced must not install its connection.
  let attempt = 0
  // A newer Play or Stop retires a film still resolving, before it can touch the relay.
  let playIntent = 0
  // A dispatched Load owns Stop until another Load is sent, even while its channel is being replaced.
  let stopTarget = null
  function closeActiveTransport() {
    attempt++
    // Not active by the time its channel closes: that close must not take the remote back.
    const session = active
    active = null
    session?.release()
  }

  // Opens the control channel for a cast or an attach, subscribes, sends `wire` and makes the session the active one
  // unless a newer cast, attach or stop replaced it. The session shows state pushes once it is active.
  function openSession(receiverId, target, checkBeforeSend, wire, timeoutMs) {
    const session = {
      receiverId,
      target,
      receiverName: target.name,
      transport: '',
      token: target.token,
      state: idleCastState(),
      control: null,
      release: null,
      stopping: 0
    }
    const handlers = {
      onState: (state) => {
        if (active !== session) return
        session.state = state
        emitChange()
      },
      // The channel closes with its connection, and a LAN link can replace a DHT link under a session. Take the
      // remote back on the link that is left; if the TV is gone, the session ends.
      onClose: () => {
        if (active !== session) return
        active = null
        session.release()
        emitChange()
        if (!closing && !session.stopping) castAttach({ receiverId }).catch(() => {})
      }
    }
    // Each wait below can outlast a stop or a newer cast: after each, a replaced open sends the TV nothing more.
    return withReceiver(target, handlers, async (control, keep) => {
      session.control = control
      session.transport = control.transport
      const sameTV = stopTarget?.target.publicKey === target.publicKey
      const stop = sameTV && stopTarget.onReconnect
      if (stop && stop.mine === attempt) {
        await stop.send(control)
        throw new Error('A newer cast or stop replaced this one')
      }
      try {
        checkBeforeSend()
        if (sameTV) stopTarget = session
        await control.call('subscribe', subscribeToWire(target.token))
        checkBeforeSend()
        const sent = attempt
        if (wire.action === 'load') stopTarget = session
        try {
          session.state = stateFromWire(await control.call('command', wire, timeoutMs))
        } catch (err) {
          // A timeout or lost reply leaves delivery uncertain. Only retire our own refused Load.
          if (
            wire.action === 'load' &&
            stopTarget === session &&
            (err.code === 'HANDLER_ERROR' || err.code === 'UNKNOWN_OP')
          )
            stopTarget = null
          throw err
        }
        // A lookup for the next film alone does not retire an accepted Load.
        stillCurrent(sent === attempt)
      } finally {
        // Keep the channel open if Subscribe or Load answered before Stop.
        if (session.stopReply) await session.stopReply.catch(() => {})
      }
      // A close batched with the reply fired before this session was active.
      if (control.closed) return false
      session.release = keep()
      if (stopTarget !== session) stopTarget = null
      active = session
      return true
    })
  }

  function stillCurrent(current) {
    if (!current || closing) throw new Error('A newer cast or stop replaced this one')
  }

  // Per TV, the newest cast or attach until it settles. A connection carries one cast channel, so a newer one to the
  // same TV waits for it before it opens its own, and an attach to that TV shares it while no stop came after it. A TV
  // slow to answer never holds up another one.
  const opening = new Map()
  function startSession(receiverId, command, timeoutMs, checkIntent) {
    checkIntent?.()
    const done = openAndSend(
      receiverId,
      command,
      timeoutMs,
      opening.get(receiverId)?.done,
      checkIntent
    )
    const mine = { done, attempt }
    opening.set(receiverId, mine)
    const settle = () => {
      if (opening.get(receiverId) === mine) opening.delete(receiverId)
    }
    done.then(settle, settle)
    return done
  }

  // Opens a session with a receiver and sends it `command`: a load, or a status read to take over a TV that plays.
  async function openAndSend(receiverId, command, timeoutMs, older, checkIntent) {
    const target = receiverTarget(receiverId)
    if (!target.token && target.auth !== 'open') {
      throw new Error(`Pair with ${target.name} using its 6-character TV code before casting`)
    }
    closeActiveTransport()
    const mine = attempt
    const checkSession = () => stillCurrent(mine === attempt)
    let check = () => {
      checkIntent?.()
      checkSession()
    }
    // The older one has lost to this one: it closes its channel once its open or command settles.
    await older?.catch(() => {})
    check()
    let wire = commandToWire(command, target.token)
    // The link as the wire carries it: a link longer than the wire's limit loses its tail, parameters included.
    if (wire.action === 'load') {
      const trimmed = wire.magnetUrl.length < String(command.magnetUrl || '').length
      logger.info(
        'cast load link:',
        describeCastLink(wire.magnetUrl) + (trimmed ? ' (trimmed)' : '')
      )
    }
    // A LAN link can replace the DHT link while the channel opens, closing the channel with the old connection. One
    // retry opens the session again on the link that is left, instead of making the sender wait out the command timeout.
    for (let tries = 0; ; tries++) {
      try {
        if (await openSession(receiverId, target, check, wire, timeoutMs)) {
          emitChange()
          return status()
        }
        // The TV already accepted the command. Recover the controls without replaying Load.
        if (tries > 0) throw new Error('Receiver connection closed')
        check = checkSession
        check()
        wire = commandToWire({ action: 'status' }, target.token)
      } catch (err) {
        if (tries > 0 || closing || err?.message !== 'Receiver connection closed') throw err
        check()
      }
    }
  }

  async function resolveEntryToCast(node, { key, uri }) {
    if (uri) {
      const opened = await node.openUri(uri)
      if (opened.action !== 'watch' || !opened.entry)
        throw new Error('URI is not a playable watch link')
      const raw = await node.findEntry(opened.entry.key)
      return { item: opened.entry, raw }
    }
    if (!key) throw new Error('Entry key or watch URI required to cast')
    const raw = await node.findEntry(key)
    if (!raw) throw new Error(`Entry not found: ${key}`)
    // A search across all sources, so every copy of the file stays in its failover group. The search lists one key per
    // file, and another channel's key can win over this one (a followed channel's, for an opened watch link); the link
    // still names this key's own channel, where the TV finds the file.
    const list = await node.search(raw.id)
    const item = list.find((e) => e.key === key) || {
      key,
      source: node.sourceOf(key),
      id: raw.id,
      title: raw.title,
      size: raw.size,
      sha256: raw.sha256,
      magnetUrl: formatWatchUri(raw)
    }
    return { item, raw }
  }

  async function castPlay(
    {
      receiverId,
      key = null,
      uri = null,
      streamUrl = null,
      title = null,
      id = null,
      size = 0,
      startPositionMs = 0
    },
    checkWorker
  ) {
    const mine = ++playIntent
    const check = () => {
      checkWorker?.()
      stillCurrent(mine === playIntent)
    }
    const node = getNode() || (ensureNode ? await ensureNode() : null)
    check()
    if (!node) throw new Error('P2P node is not started')
    const startPos = Math.max(0, Number(startPositionMs) || 0)
    const cleanStream = String(streamUrl || '').trim()
    if (cleanStream) {
      if (!isHttpStreamUrl(cleanStream))
        throw new Error('Stream URL must start with http:// or https://')
      let magnetUrl = cleanStream
      if (urlIsLoopback(cleanStream)) {
        const lanHost = String(getLanHost?.() || lanAddress(os.networkInterfaces()) || '').trim()
        magnetUrl = await streamRelay.expose(cleanStream, lanHost, check)
      } else {
        streamRelay.clear()
      }
      try {
        return await startSession(
          receiverId,
          {
            action: 'load',
            entry: {
              key: String(key || 'ext:stream'),
              id: String(id || 'ext'),
              title: String(title || 'PearTube Stream'),
              size: Math.max(0, Number(size) || 0),
              sha256: ''
            },
            magnetUrl,
            startPositionMs: startPos
          },
          20_000,
          check
        )
      } catch (err) {
        // Only this cast's stream: a newer cast that replaced this one may already have exposed its own.
        streamRelay.release(magnetUrl)
        throw err
      }
    }
    const { item, raw } = await resolveEntryToCast(node, { key, uri })
    check()
    // A sender that holds the film opens it, so the TV fetches it from this device over their connection. One that
    // does not leaves the download to the TV: no second 4K stream onto a phone's Wi-Fi.
    if (item.local || (item.cachedBytes || 0) > 0) await node.warm(raw)
    check()
    streamRelay.clear()
    // With its channel, so the TV joins that channel's swarm; without one (a global-search hit), with the relays that
    // answered the search with it, as many as fit in the link the wire carries.
    const source = item.source || ''
    const peers = HEX64.test(source)
      ? []
      : node.searchHolders?.(`${raw.blobs}:${raw.blob.blockOffset}`) || []
    const magnetUrl = castWatchLink(raw, source, peers)
    return startSession(
      receiverId,
      {
        action: 'load',
        entry: {
          key: item.key,
          id: item.id,
          title: item.title,
          size: item.size,
          sha256: item.sha256
        },
        magnetUrl,
        startPositionMs: startPos
      },
      20_000,
      check
    )
  }

  // Reconnects as a remote control to a TV receiver that is already playing on its own. While a TV is slow to answer,
  // the app may ask again from several places; those asks share the one in flight, so none replaces it before it opens.
  function castAttach({ receiverId }, checkWorker) {
    const inFlight = opening.get(receiverId)
    if (inFlight?.attempt === attempt) return inFlight.done
    return startSession(receiverId, { action: 'status' }, 10_000, checkWorker)
  }

  async function castControl(cmd) {
    if (cmd.action === 'stop') return stopSession(true, true)
    const session = active
    if (!session) throw new Error('No active cast session')
    session.state = stateFromWire(
      await session.control.call('command', commandToWire(cmd, session.token))
    )
    emitChange()
    return status()
  }

  function castStop({ stopPlayback = true } = {}) {
    return stopSession(stopPlayback, false)
  }

  // A close can accompany a successful Load reply. Use the channel being opened for that TV,
  // or make one Stop-only dial if the previous opening has already failed.
  async function stopAfterClose(session, mine, wire) {
    let expired = false
    let timer
    let reply
    const send = (control) => {
      stillCurrent(!expired && mine === attempt)
      reply = control.call('command', wire)
      return reply
    }
    const acquire = async () => {
      const current = opening.get(session.receiverId)
      if (current) {
        session.onReconnect = { mine, send }
        await current.done.catch(() => {})
        if (reply) return reply
      }
      stillCurrent(!expired && mine === attempt)
      // The dial holds the TV's cast channel: a newer cast to that TV waits for it, as for an opening, and no attach
      // shares it.
      const done = withReceiver(session.target, {}, send)
      const dialing = { done, attempt: null }
      opening.set(session.receiverId, dialing)
      const settle = () => {
        if (opening.get(session.receiverId) === dialing) opening.delete(session.receiverId)
      }
      done.then(settle, settle)
      return done
    }
    try {
      await Promise.race([
        acquire(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Receiver Stop timed out')), 10_000)
          timer.unref?.()
        })
      ])
    } finally {
      expired = true
      clearTimeout(timer)
      if (session.onReconnect?.mine === mine) session.onReconnect = null
    }
  }

  async function stopSession(stopPlayback, requireReply) {
    // Retire only work that predates Stop. A newer Play may still be warming when the TV answers.
    playIntent++
    const mine = ++attempt
    const session = active || stopTarget
    const pending = session && session !== active
    if (requireReply && !session) throw new Error('No active cast session')
    const releaseStream = streamRelay.captureRelease()
    if (session && stopPlayback) {
      session.stopping++
      try {
        const wire = commandToWire({ action: 'stop' }, session.token)
        if (session.control.closed) {
          await stopAfterClose(session, mine, wire)
        } else {
          const reply = session.control.call('command', wire)
          if (pending) session.stopReply = reply
          await reply
        }
      } catch (err) {
        if (requireReply) {
          if (active !== session) releaseStream()
          throw err
        }
      } finally {
        session.stopping--
        if (pending) session.control.close()
      }
    } else if (pending) {
      session.control.close()
    }
    if (stopTarget === session) stopTarget = null
    releaseStream()
    if (mine !== attempt || active !== session) return status()
    closeActiveTransport()
    emitChange()
    return status()
  }

  async function startLocalReceiver({
    name = 'PearTube TV',
    port = RECEIVER_PORT,
    openAuth = true,
    peerStorage = null,
    onCommand = null
  } = {}) {
    if (localReceiver) await localReceiver.close().catch(() => {})
    const node = getNode() || (ensureNode ? await ensureNode() : null)
    localReceiver = await createReceiver({
      storage,
      peerStorage,
      name,
      port,
      lanHost: getLanHost(),
      node,
      adapter,
      openAuth,
      onCommand,
      onChange: () => emitChange()
    })
    emitChange()
    return localReceiver.info()
  }

  function status() {
    return {
      receivers: localReceiver ? [] : listReceivers(),
      session: active
        ? {
            receiverId: active.receiverId,
            receiverName: active.receiverName,
            transport: active.transport,
            state: active.state
          }
        : null,
      receiverMode: localReceiver ? localReceiver.info() : null
    }
  }

  return {
    setLanHost: async (host) => {
      // Looking for TVs on this LAN is when this device's node should become reachable to them.
      getNode()?.joinLanTopic('cast', CAST_LAN_TOPIC)
      await refreshBrowse(host)
      await localReceiver?.setHost(host)
    },
    listReceivers,
    pairReceiver,
    removeReceiver,
    castPlay,
    castAttach,
    castControl,
    castStop,
    startLocalReceiver,
    reportLocalReceiverState: (patch) => (localReceiver ? localReceiver.reportState(patch) : null),
    status,
    async close() {
      closing = true
      playIntent++
      await streamRelay.close().catch(() => {})
      closeActiveTransport()
      const prevBrowse = browseHandle
      browseHandle = null
      if (prevBrowse) await Promise.resolve(prevBrowse.stop?.()).catch(() => {})
      if (localReceiver) {
        const r = localReceiver
        localReceiver = null
        await r.close().catch(() => {})
      }
    }
  }
}
