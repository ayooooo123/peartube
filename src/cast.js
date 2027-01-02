import { createReceiverServer } from './cast-server.js'
import { mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isIPv4 } from 'node:net'
import os from 'node:os'
import hypercoreCrypto from 'hypercore-crypto'
import Corestore from 'corestore'
import HyperDHT from 'hyperdht'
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
import {
  DEFAULT_STREAM_BYTES_PER_SEC,
  evictPlan,
  freeDiskBytes,
  READ_AHEAD_SECONDS,
  SETTLING_MS,
  STREAM_FLOOR_BYTES,
  STREAM_RESERVE_BYTES,
  trimDue
} from './stream-trim.js'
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
// LAN discovery connects peers only when they share a topic.
const CAST_LAN_TOPIC = hypercoreCrypto.hash(b4a.from('peartube-cast/v2'))
// Ignore incompatible receiver advertisements when dialing.
const CAST_TXT_VERSION = '3'
const MAX_LINK = 2048 // the most of a load's link the wire carries (`commandToWire`, src/cast-control.js)
const LOW_DISK_CACHE_BYTES = 2 * 1024 * 1024 * 1024
const LOW_DISK_STREAM_BYTES = 1536 * 1024 * 1024
const MIN_READ_AHEAD_SECONDS = 20
// Paused players still report state; silence means the load was abandoned.
const LOAD_IDLE_MS = 120_000

export { openStorageFolder as openReceiverStorage }

const probedPeerDirs = new Map()
const httpErr = (msg, status) => Object.assign(new Error(msg), { status })
const logQuiet = (label) => (err) => logger.debug(label, err?.message || err)
const stopHandle = (handle, label) =>
  handle ? Promise.resolve(handle.stop?.()).catch(logQuiet(label)) : Promise.resolve()

function isFolder(path) {
  try {
    return statSync(path).isDirectory()
  } catch (err) {
    logger.debug('cast isFolder stat failed:', err?.message || err)
    return false
  }
}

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
  } catch (err) {
    logger.debug('cast storage probe failed:', err?.message || err)
    ok = false
  } finally {
    if (probe) await probe.close().catch(logQuiet('cast probe close failed:'))
    try {
      rmSync(probeDir, { recursive: true, force: true })
    } catch (err) {
      logger.debug('cast probe dir cleanup failed:', err?.message || err)
    }
  }
  probedPeerDirs.set(candidate, ok)
  return ok ? candidate : fallback
}

// Truncate whole title characters before dropping peer hints to meet the wire limit.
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

// Log only parameter names: values can contain capabilities.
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
    writeJsonState(file, identity, { mode: 0o600 })
  } else if (name && identity.name !== cleanName(name)) {
    identity.name = cleanName(name)
    writeJsonState(file, identity, { mode: 0o600 })
  }
  return identity
}

export function receiverKeyPair(storage) {
  return HyperDHT.keyPair(b4a.from(loadIdentity(storage).seed, 'hex'))
}

// Keep the UTF-8 label within 63 bytes and never split a surrogate pair.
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

export async function createReceiver({
  storage,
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

  // Bound read-ahead by disk space and trim behind the earliest reader.
  async function steerReadAhead(media) {
    const { core, blob } = media
    if (!core?.opened || core.closing || !blob?.blockLength) return
    const bs = Math.ceil(blob.byteLength / blob.blockLength)
    const readers = [...media.readers]
    const lead =
      readers.filter((r) => r.sent >= 2 * 1024 * 1024).sort((a, b) => b.at - a.at)[0] ||
      readers[readers.length - 1]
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
    const wanted = Math.max(
      rate * MIN_READ_AHEAD_SECONDS,
      Math.min(rate * READ_AHEAD_SECONDS, free - STREAM_RESERVE_BYTES + cachedAhead)
    )
    const ahead = Math.min(wanted, Math.max(0, free - STREAM_FLOOR_BYTES + cachedAhead))
    const room = node.cacheRoomBytes?.() ?? Infinity
    const end = Math.min(last, first + Math.ceil(ahead / bs), first + Math.floor(room / bs))
    if (closing || !streams.has(media.token)) return
    const win = media.window
    const step = Math.max(4, Math.floor((end - first) / 8))
    if (end <= first) {
      win?.range.destroy()
      media.window = null
    } else if (
      !win ||
      win.end > end ||
      Math.abs(first - win.start) >= step ||
      end - win.end >= step
    ) {
      const range = core.download({ start: first, end, linear: true })
      win?.range.destroy()
      media.window = { range, start: first, end }
    }
    // Clears compete with reads, especially just after a seek. Defer them unless space is tight.
    const plan = evictPlan(free, rate)
    const settling =
      (media === activeMedia && state.buffering) ||
      Date.now() - (media.lastReaderAt || 0) < SETTLING_MS
    if (
      media.coreKeyHex &&
      plan &&
      !evicting &&
      (!settling || free < STREAM_FLOOR_BYTES) &&
      trimDue(free, Date.now() - lastEvictAt)
    ) {
      evicting = true
      lastEvictAt = Date.now()
      const playheadByte = Math.min(leadByte, ...readers.map((r) => r.pos))
      node
        .evictBehind?.(media.coreKeyHex, blob, { playheadByte, ...plan })
        .catch(logQuiet('cast evictBehind failed:'))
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
          await steerReadAhead(media).catch(logQuiet('cast steerReadAhead failed:'))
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

  // Coalesce state updates while a subscriber waits for drain.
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

  function info() {
    const uri = pairingUri()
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

  function endLoad() {
    for (const leave of holders) leave()
    holders = []
    loadSeq = 0
    activeMedia = null
  }

  function checkLoad(load) {
    if (load !== loads || closing) throw httpErr('A newer load or stop replaced this one', 409)
  }

  async function prepareMediaLoad(cmd) {
    const load = ++loads
    endLoad()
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
      } catch (err) {
        logger.debug('cast invalid HTTP stream URL:', err?.message || err)
        throw httpErr('Invalid HTTP stream URL for cast', 400)
      }
      if (!parsed.hostname || isLoopbackHost(parsed.hostname)) {
        throw httpErr('Cast HTTP stream URL must use a reachable network host', 400)
      }
      return { load, entry, mode: 'http', streamUrl: magnet }
    }
    const watch = magnet.startsWith('peartube://watch/') ? parseUri(magnet) : null
    if (watch?.action !== 'watch')
      throw new Error('A cast load needs a peartube://watch link or HTTP stream URL')
    const { blobs, blob } = watch.entry
    const freeNow = freeDiskBytes(peerRoot)
    if (
      freeNow < LOW_DISK_CACHE_BYTES ||
      (lastLoadedBlobs &&
        lastLoadedBlobs !== blobs &&
        freeNow < Math.max(3 * 1024 * 1024 * 1024, (entry.size || 0) + LOW_DISK_STREAM_BYTES))
    ) {
      await node
        .clearCache?.(null, { keepBlobsHex: freeNow < LOW_DISK_STREAM_BYTES ? null : blobs })
        .catch(logQuiet('cast clearCache failed:'))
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
    return {
      load,
      entry,
      mode: node.privateRouting ? 'private-p2p' : 'p2p',
      streamUrl: `http://127.0.0.1:${actualPort}/cast/v1/p2p/${token}`,
      mediaKey: opened.entry.key
    }
  }

  const dispatchCommand = (fullCmd) =>
    onCommand ? onCommand(fullCmd, { updateState, getState: () => state }) : undefined

  async function applyCommand(cmd) {
    const action = String(cmd?.action || '')
    if (!action) throw httpErr('action is required', 400)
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
      updateState({
        status: 'loading',
        mode: prepared.mode,
        entry: prepared.entry,
        positionMs: startPositionMs,
        durationMs: null,
        playing: true,
        buffering: true,
        ended: false,
        p2pPeers: stNode.peers + stNode.lanPeers,
        cachedBytes,
        seeding: cachedBytes > 0,
        tracks: [],
        audio: null,
        subtitle: null,
        error: null
      })
      loadSeq = ++commandSeq
      loadSeenAt = Date.now()
      await dispatchCommand({
        seq: loadSeq,
        action: 'load',
        entry: prepared.entry,
        mode: prepared.mode,
        streamUrl: prepared.streamUrl,
        mediaKey: prepared.mediaKey,
        startPositionMs
      })
      return state
    }

    if (action === 'stop') {
      loads++
      endLoad()
      await dispatchCommand({ seq: ++commandSeq, action: 'stop' })
      return updateState(idleCastState())
    }

    const nextPatch = {}
    if (action === 'play') {
      Object.assign(nextPatch, { playing: true, status: 'playing', ended: false })
    } else if (action === 'pause') {
      Object.assign(nextPatch, { playing: false, status: 'paused' })
    } else if (action === 'togglePlay') {
      const playing = !state.playing
      Object.assign(nextPatch, { playing, status: playing ? 'playing' : 'paused' })
    } else if (action === 'seek') {
      Object.assign(nextPatch, {
        positionMs: Math.max(0, Number(cmd.positionMs) || 0),
        ended: false
      })
    } else if (action === 'skip') {
      Object.assign(nextPatch, {
        positionMs: Math.max(0, (state.positionMs || 0) + (Number(cmd.deltaMs) || 0)),
        ended: false
      })
    } else if (action === 'selectAudio') {
      nextPatch.audio = Number(cmd.stream)
    } else if (action === 'selectSubtitle') {
      nextPatch.subtitle = Number(cmd.stream)
    } else if (action === 'volume') {
      if (typeof cmd.volume === 'number') nextPatch.volume = Math.max(0, Math.min(1, cmd.volume))
      if (typeof cmd.muted === 'boolean') nextPatch.muted = cmd.muted
    } else {
      throw httpErr(`Unsupported cast action: ${action}`, 400)
    }

    await dispatchCommand({
      seq: ++commandSeq,
      ...cmd,
      action,
      ...(nextPatch.positionMs !== undefined ? { positionMs: nextPatch.positionMs } : {})
    })
    return updateState(nextPatch)
  }

  const httpSrv = createReceiverServer({
    streams,
    steerStreams,
    node,
    identity,
    getState: () => state
  })
  actualPort = await httpSrv.listen(port)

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
  // Open pairing applies to LAN connections only.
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
      // Never give a trusted LAN guest a token that would also work remotely.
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

  let adSig = ''

  async function refreshMdns() {
    const lan = node.lanEndpoint()
    const sig = `${currentHost}|${lan?.port || 0}`
    if (adHandle && sig === adSig) return
    const prev = adHandle
    adHandle = null
    await stopHandle(prev, 'cast mDNS ad stop failed:')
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
      await stopHandle(prevAd, 'cast mDNS ad close failed:')
      stopServing()
      for (const stop of unserve.values()) stop()
      unserve.clear()
      for (const control of [...controls]) control.close()
      await httpSrv.close()
    }
  }
}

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

  const getOrEnsureNode = async () => getNode() || (ensureNode ? await ensureNode() : null)

  function persistSaved() {
    writeJsonState(savedFile, [...saved.values()], { mode: 0o600 })
  }

  async function refreshBrowse(host) {
    if (host === browseHost && browseHandle) return
    const prev = browseHandle
    browseHandle = null
    browseHost = host
    await stopHandle(prev, 'cast mDNS browse stop failed:')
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

  // A receiver may advertise a different id from its saved pairing.
  function pairedWith(disc) {
    const exact = saved.get(disc.id)
    if (exact) return exact
    for (const pair of saved.values()) {
      if (pair.publicKey && pair.publicKey === disc.publicKey) return pair
    }
    return null
  }

  function listReceivers() {
    const merged = new Map()
    const put = (id, row) => merged.set(id, { id, online: true, p2p: true, ...row })
    for (const d of discovered.values()) {
      const pair = pairedWith(d)
      put(pair?.id || d.id, {
        name: d.name || pair?.name || 'PearTube TV',
        host: d.host,
        publicKey: pair?.publicKey || d.publicKey,
        paired: Boolean(pair?.token) || d.auth === 'open',
        transport: 'lan+p2p',
        auth: d.auth,
        current: d.current
      })
    }
    for (const [id, s] of saved) {
      if (merged.has(id) || !s.publicKey) continue
      put(id, {
        name: s.name || 'Paired TV',
        host: null,
        publicKey: s.publicKey,
        paired: Boolean(s.token),
        transport: 'p2p',
        auth: 'code',
        current: true
      })
    }
    return [...merged.values()]
  }

  // What is known about a receiver: what pairing saved and what mDNS shows now. The saved key wins: mDNS is unsigned.
  function receiverTarget(receiverId) {
    let disc = discovered.get(receiverId)
    if (!disc) {
      for (const candidate of discovered.values()) {
        if ((pairedWith(candidate)?.id || candidate.id) === receiverId) {
          disc = candidate
          break
        }
      }
    }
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

  // Peer ownership is per channel: ending one cast must not release a newer one.
  let holds = 0

  // Only keep() transfers ownership of the channel and peer join to the caller.
  async function withReceiver({ publicKey, lan = null, current = true }, handlers, use) {
    if (!HEX64.test(publicKey))
      throw new Error('This receiver has no key: pair it again with its link or code')
    if (!current)
      throw new Error(
        'This receiver runs a different PearTube version: update PearTube on both devices'
      )
    const node = await getOrEnsureNode()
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

  // A newer cast, attach or stop invalidates outstanding session opens.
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
        if (!closing && !session.stopping) {
          castAttach({ receiverId }).catch(logQuiet('cast auto-reattach failed:'))
        }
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
        if (session.stopReply)
          await session.stopReply.catch(logQuiet('cast pending stopReply failed:'))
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

  const opening = new Map()
  function trackOpening(receiverId, done, attemptVal) {
    const entry = { done, attempt: attemptVal }
    opening.set(receiverId, entry)
    const settle = () => {
      if (opening.get(receiverId) === entry) opening.delete(receiverId)
    }
    done.then(settle, settle)
    return done
  }

  function startSession(receiverId, command, timeoutMs, checkIntent) {
    checkIntent?.()
    return trackOpening(
      receiverId,
      openAndSend(receiverId, command, timeoutMs, opening.get(receiverId)?.done, checkIntent),
      attempt
    )
  }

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
    await older?.catch(logQuiet('cast superseded open settled:'))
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
    const node = await getOrEnsureNode()
    check()
    if (!node) throw new Error('P2P node is not started')
    const startPos = Math.max(0, Number(startPositionMs) || 0)
    const load = (entry, magnetUrl) =>
      startSession(
        receiverId,
        { action: 'load', entry, magnetUrl, startPositionMs: startPos },
        20_000,
        check
      )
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
        return await load(
          {
            key: String(key || 'ext:stream'),
            id: String(id || 'ext'),
            title: String(title || 'PearTube Stream'),
            size: Math.max(0, Number(size) || 0),
            sha256: ''
          },
          magnetUrl
        )
      } catch (err) {
        // Only release this cast's stream; a newer cast may have exposed its own.
        streamRelay.release(magnetUrl)
        throw err
      }
    }
    const { item, raw } = await resolveEntryToCast(node, { key, uri })
    check()
    if (item.local || (item.cachedBytes || 0) > 0) await node.warm(raw)
    check()
    streamRelay.clear()
    const source = item.source || ''
    const peers = HEX64.test(source)
      ? []
      : node.searchHolders?.(`${raw.blobs}:${raw.blob.blockOffset}`) || []
    return load(
      { key: item.key, id: item.id, title: item.title, size: item.size, sha256: item.sha256 },
      castWatchLink(raw, source, peers)
    )
  }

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
        await current.done.catch(logQuiet('cast reconnect wait settled:'))
        if (reply) return reply
      }
      stillCurrent(!expired && mine === attempt)
      return trackOpening(session.receiverId, withReceiver(session.target, {}, send), null)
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
    if (localReceiver)
      await localReceiver.close().catch(logQuiet('cast localReceiver close failed:'))
    const node = await getOrEnsureNode()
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
      await streamRelay.close().catch(logQuiet('cast streamRelay close failed:'))
      closeActiveTransport()
      const prevBrowse = browseHandle
      browseHandle = null
      await stopHandle(prevBrowse, 'cast mDNS browse close failed:')
      if (localReceiver) {
        const r = localReceiver
        localReceiver = null
        await r.close().catch(logQuiet('cast localReceiver shutdown failed:'))
      }
    }
  }
}
