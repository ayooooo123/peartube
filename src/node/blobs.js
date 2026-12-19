import Hyperblobs from 'hyperblobs'
import Hyperbee from 'hyperbee2'
import hypercoreCrypto from 'hypercore-crypto'
import storageKeys from 'hypercore-storage/lib/keys.js'
import sodium from 'sodium-native'
import TaskBackoff from 'task-backoff'
import { createBlobRangeServer } from '../blob-server.js'
import b4a from 'b4a'
import { createHash } from 'node:crypto'
import { pipelinePromise, Readable, Transform } from 'streamx'
import { readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { unwrapVideoKey, wrapVideoKey } from '../mnemonic.js'
import { logger } from '#logger'
import { readJsonState, writeJsonState } from '../state-file.js'
import { collectKnownSystemDiscs } from './storage-breakdown.js'
import { pruneInfoLogs } from './corestore-open.js'
import { purgeCacheStores } from './store-registry.js'
import { isStreamableAnnounce } from './catalog.js'
import {
  BLOB_BLOCK_SIZE,
  HEX64,
  ID,
  cleanMusic,
  cleanText,
  decodeOp,
  formatWatchUri,
  hasWholeBlob,
  isSystemViewKey,
  isUniform512,
  str
} from '../protocol.js'

const coreByteLen = (c) => c.byteLength || 0

// libsodium's sha256 state is 104 bytes and exportable, so a resumed import can carry the hash an earlier process
// started instead of reading the whole film back. Runtimes without the addon fall back to a read-back.
async function sha256StateApi() {
  return typeof sodium?.crypto_hash_sha256_init === 'function' ? sodium : null
}
// How often the running state is checkpointed to the job: the gap re-read on resume is at most this plus one write batch.
const HASH_CHECKPOINT = 64 * 1024 * 1024

// Whether the peers of an open core have told it their ranges, so a count of whole peers is a verdict. Each
// peer that discovery found (`found`, public keys) has opened the core's channel, each peer has sent its sync
// (Hypercore sends a peer's first ranges in the same batch), and no peer is longer than the local core, which
// would mean the length that whole peers are counted against is still being fetched.
export function rangesKnown(core, found) {
  const peers = core.peers
  return (
    peers.every((p) => p.remoteSynced === true && p.remoteLength <= core.length) &&
    found.every((key) => peers.some((p) => b4a.equals(p.remotePublicKey, key)))
  )
}

export async function createBlobs(ctx) {
  const { storage, worklet: isWorklet } = ctx.opts

  // Legacy shared slots stay readable & migratable in place; every new video gets its own 512 KiB-piece Hypercore closed at rest.
  const blobSlots = []
  const blobCores = new Map()
  const ownedBlobs = new Map() // blobsHex -> { length, byteLength }
  const ownedByDiscovery = new Map() // discoveryKeyHex -> blobsHex
  const cachedBlobs = new Map() // blobsHex -> { length, byteLength, blocks, slices }
  // Files this channel published that Remove all saved media freed here. A released core stays writable and keeps
  // its length, and blocks a replay fetches again are cache: the file is this device's own again only once it is
  // whole. Persisted before the blocks are cleared, so a crash between the two never makes an empty core owned.
  const releasedPath = join(storage, 'released-owned.json')
  const releasedOwned = new Set(
    readJsonState(releasedPath, { onMissing: [], validate: Array.isArray }).filter(
      (hex) => typeof hex === 'string' && HEX64.test(hex)
    )
  )
  function setReleased(hex, on) {
    if (releasedOwned.has(hex) === on) return
    const next = new Set(releasedOwned)
    if (on) next.add(hex)
    else next.delete(hex)
    writeJsonState(releasedPath, [...next], { mode: 0o600 })
    if (on) releasedOwned.add(hex)
    else releasedOwned.delete(hex)
  }
  // A writable core this device holds as its own: one it wrote and never released.
  const ownWritable = (core, hex) => core.writable && !releasedOwned.has(hex)
  // A released core becomes owned again only when every block is back on this device.
  function ownsWritable(core, hex) {
    if (!core.writable || core.length <= 0) return false
    if (!releasedOwned.has(hex)) return true
    if (core.contiguousLength < core.length) return false
    setReleased(hex, false)
    return true
  }
  // Cache ceiling. Clients own watch history; the peer only knows what it
  // served, so recency comes from this node's own touch points and is persisted
  // beside settings.json. Everything is measured against the same estimate
  // `status()` reports, because Hypercore never shrinks `byteLength` on clear.
  const cacheLruPath = join(storage, 'cache-lru.json')
  const lastUsedAt = new Map() // blobsHex -> ms
  try {
    const savedLru = JSON.parse(readFileSync(cacheLruPath, 'utf8'))
    for (const [hex, at] of Object.entries(savedLru)) {
      if (HEX64.test(hex) && Number.isFinite(at)) lastUsedAt.set(hex, at)
    }
  } catch {}
  let lruTimer = null
  function scheduleLruFlush() {
    if (lruTimer || ctx.life.closing) return
    lruTimer = setTimeout(() => {
      lruTimer = null
      try {
        writeFileSync(cacheLruPath, JSON.stringify(Object.fromEntries(lastUsedAt)), { mode: 0o600 })
      } catch (err) {
        logger.warn('blobs cache-lru flush failed:', err?.message || err)
      }
    }, 2000)
    lruTimer.unref?.()
  }
  let touchSeq = 0
  const lastTouchedSeq = new Map()
  function touchCached(hex) {
    if (!hex || ctx.life.closing) return
    lastUsedAt.set(hex, Date.now())
    lastTouchedSeq.set(hex, ++touchSeq)
    scheduleLruFlush()
  }
  let lruHydrationPass = null
  const hexGates = new Map()
  const clearingHex = new Set()
  const pendingKeep = new Set()
  const keepSeq = new Map()
  const retiredOwned = new Set()
  function withHexGate(hex, fn) {
    const prev = hexGates.get(hex) || Promise.resolve()
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => gate)
    hexGates.set(hex, tail)
    return prev.then(async () => {
      try {
        return await fn()
      } finally {
        if (hexGates.get(hex) === tail) hexGates.delete(hex)
        release()
      }
    })
  }
  // Announces and Remove all saved media follow one rule, the same in the Rust engine (src/node/core.rs there):
  // 1. Remove waits at most REMOVE_GATE_WAIT_MS for a file's gate. A file whose gate stays busy is kept, and its
  //    ticked entries come back in `unconfirmed`.
  // 2. Admission never holds the gate. The pending count protects the file until the write lands or fails.
  // 3. An announce that queued for a file's gate and finds that this device freed the file meanwhile is refused with
  //    'Blob core was freed on this device before announcement'.
  // 4. An announce made after the free is accepted: the entry plays from the peers that hold the file.
  const REMOVE_GATE_WAIT_MS = 5_000
  // Announces not in the channel yet, by file (rule 2).
  const queuedAnnounces = new Map()
  // Times this device freed a file it published, by file, counted when the free ends (rule 3).
  const ownedFrees = new Map()
  // New pins and announces both make removal's reference snapshot incomplete.
  function reserveReference(hex) {
    queuedAnnounces.set(hex, (queuedAnnounces.get(hex) || 0) + 1)
    return () => {
      const queued = queuedAnnounces.get(hex) - 1
      if (queued > 0) queuedAnnounces.set(hex, queued)
      else queuedAnnounces.delete(hex)
    }
  }
  function withAnnounceGate(hex, fn, blob) {
    const frees = ownedFrees.get(hex) || 0
    const done = reserveReference(hex)
    const started = withHexGate(hex, () => {
      if (retiredOwned.has(hex)) throw new Error('Blob core was retired before announcement')
      if ((ownedFrees.get(hex) || 0) !== frees) {
        throw new Error('Blob core was freed on this device before announcement')
      }
    })
      .then(fn)
      .then((res) => {
        // The pending reference already protects bytes while the channel writes.
        // Only a durable write, not a dry-run skip or a failure, changes consent.
        if (!res?.landing || !blob || !slotSet.has(hex)) return res
        return {
          landing: res.landing.then((result) => {
            if (releasedSlots[hex]?.length)
              updateReleasedSlot(hex, blob.blockOffset, blob.blockOffset + blob.blockLength, false)
            return result
          })
        }
      })
    started.then((res) => res?.landing ?? res).then(done, done)
    return started
  }
  // Runs `fn` under the file's gate, or resolves `busy` when the gate stays held for `ms` (rule 1).
  function withHexGateWithin(hex, ms, fn, busy) {
    let timedOut = false
    let timer = null
    const waited = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve(busy)
      }, ms)
    })
    const run = withHexGate(hex, () => {
      clearTimeout(timer)
      return timedOut ? busy : fn()
    })
    return Promise.race([run, waited])
  }
  function withCacheGate(hex, fn) {
    if (queuedAnnounces.has(hex)) return Promise.resolve(0)
    return withHexGateWithin(
      hex,
      REMOVE_GATE_WAIT_MS,
      () => (queuedAnnounces.has(hex) ? 0 : fn()),
      0
    )
  }
  async function withWatchGate(hex, record, blob) {
    const opened = await withHexGateWithin(
      hex,
      REMOVE_GATE_WAIT_MS,
      () => {
        if (slotSet.has(hex) && releasedSlots[hex]?.length)
          updateReleasedSlot(hex, blob.blockOffset, blob.blockOffset + blob.blockLength, false)
        record()
        return true
      },
      false
    )
    if (!opened) throw new Error('File busy; retry opening the watch link')
  }
  function pruneStaleCacheEntry(hex) {
    cachedBlobs.delete(hex)
    cachedByDiscovery.delete(blobDisc(hex).hex)
    if (!isHeld(hex) && lastUsedAt.delete(hex)) scheduleLruFlush()
  }
  async function lookupCoreInfo(hex) {
    if (
      ctx.life.closing ||
      ctx.storage.coreStorage.closed ||
      ctx.storage.coreStorage.version === 0
    ) {
      return undefined
    }
    return ctx.storage.coreStorage
      .getInfo(blobDisc(hex).buf, { auth: false, head: true, hints: false })
      .catch((err) => {
        logger.debug('blobs getInfo failed:', hex.slice(0, 12), err?.message || err)
        return undefined
      })
  }
  async function probeCachedLruCore(h, coreVersion) {
    if (cachedBlobs.has(h) || blobCores.has(h)) return 0
    try {
      const disc = blobDisc(h)
      if (coreVersion < ctx.storage.coreStorage.version) {
        if (hexGates.has(h)) return 0
        return await withHexGate(h, async () => {
          if (ctx.life.closing || cachedBlobs.has(h) || blobCores.has(h)) return 0
          const core = ctx.storage.store.get({
            key: b4a.from(h, 'hex'),
            active: false,
            createIfMissing: false
          })
          try {
            await core.ready()
            if (ownWritable(core, h)) return 0
            const blocks = core.length > 0 ? await core.count(0, core.length) : 0
            recordCached(h, core.length, core.byteLength, blocks)
            return blocks > 0 ? 1 : 0
          } catch (err) {
            if (err?.code === 'STORAGE_EMPTY') {
              pruneStaleCacheEntry(h)
              return 0
            }
            throw err
          } finally {
            await core.close().catch((err) => {
              logger.debug(
                'blobs legacy LRU probe close failed:',
                h.slice(0, 12),
                err?.message || err
              )
            })
          }
        })
      }
      const stats = await ctx.storage.readCoreStats(disc.buf, { coreVersion })
      if (!stats) return 0
      recordCached(h, stats.length, stats.byteLength, stats.blocks)
      return stats.blocks > 0 ? 1 : 0
    } catch (err) {
      logger.debug('blobs LRU probe failed:', h.slice(0, 12), err?.message || err)
      return 0
    }
  }
  async function hydrateCachedLru() {
    if (
      ctx.life.closing ||
      ctx.storage.coreStorage.closed ||
      ctx.storage.coreStorage.version === 0
    ) {
      return 0
    }
    if (lruHydrationPass) return lruHydrationPass
    lruHydrationPass = (async () => {
      const candidates = [...lastUsedAt.keys()].filter(
        (hex) => hex && !isOwnedBlob(hex) && !blobCores.has(hex) && !cachedBlobs.has(hex)
      )
      if (candidates.length === 0) return 0
      let hydrated = 0
      for (let i = 0; i < candidates.length; i += 256) {
        if (ctx.life.closing) break
        const batch = candidates.slice(i, i + 256)
        const infos = await ctx.storage.coreStorage
          .getInfos(
            batch.map((h) => blobDisc(h).buf),
            { auth: false, head: true, hints: false }
          )
          .catch((err) => {
            logger.debug('blobs LRU getInfos failed:', err?.message || err)
            return null
          })
        if (!infos) continue
        const withData = []
        for (let j = 0; j < batch.length; j++) {
          const h = batch[j]
          const info = infos[j]
          if (!info) {
            pruneStaleCacheEntry(h)
            continue
          }
          const coreVersion = Number(info.core?.version ?? 0)
          if (coreVersion < ctx.storage.coreStorage.version) {
            withData.push({ h, coreVersion })
          } else if (!info.head || Number(info.head.length || 0) === 0) {
            recordCached(h, 0, 0, 0)
          } else {
            withData.push({ h, coreVersion })
          }
        }
        for (let k = 0; k < withData.length; k += 16) {
          if (ctx.life.closing) break
          const counts = await Promise.all(
            withData
              .slice(k, k + 16)
              .map(({ h, coreVersion }) => probeCachedLruCore(h, coreVersion))
          )
          for (const c of counts) hydrated += c
        }
      }
      if (hydrated > 0) ctx.update()
      return hydrated
    })().finally(() => {
      lruHydrationPass = null
    })
    return lruHydrationPass
  }
  // Media cores on disk that no ledger names (a republished entry's old core, a cache-lru.json that predates them,
  // a source no longer followed) are still volunteer cache: adopt them so the budget counts them and evicts them
  // first (they have no recency). Never a named core (every write today, including a resumable upload, is named
  // `video:…`), a core this node owns or holds, a known channel/system core, a search/meta core, or small-block
  // (log/index) data.
  // A sparse channel view can miss an owned file. Never infer that a writable core is disposable.
  const ORPHAN_MIN_AVG_BLOCK = 32 * 1024
  let orphanScanDone = false
  // Why the last scan adopted or skipped each core, for Inspect Storage.
  let orphanScanStats = null
  async function adoptOrphanCores({ force = false } = {}) {
    if (orphanScanDone && !force) return 0
    const coreStorage = ctx.storage.coreStorage
    if (ctx.life.closing || coreStorage.closed || coreStorage.version === 0) return 0
    orphanScanDone = true
    const stats = {
      at: Date.now(),
      force,
      cores: 0,
      named: 0,
      oldVersion: 0,
      noInfo: 0,
      authored: 0,
      empty: 0,
      tracked: 0,
      system: 0,
      scoped: 0,
      noStats: 0,
      smallBlocks: 0,
      adopted: 0
    }
    orphanScanStats = stats
    const knownSystem = collectKnownSystemDiscs(ctx)
    const unnamed = []
    const legacyUnnamed = []
    for await (const { discoveryKey, core } of coreStorage.createCoreStream()) {
      stats.cores++
      if (core?.alias?.name) {
        stats.named++
        continue
      }
      const version = Number(core?.version ?? 0)
      if (version < coreStorage.version) {
        stats.oldVersion++
        if (force) legacyUnnamed.push({ discoveryKey, version })
        continue
      }
      unnamed.push({ discoveryKey, version })
    }
    let adopted = 0
    for (let i = 0; i < unnamed.length && !ctx.life.closing; i += 256) {
      const batch = unnamed.slice(i, i + 256)
      const infos = await coreStorage
        .getInfos(
          batch.map((x) => x.discoveryKey),
          { auth: true, head: true, hints: false }
        )
        .catch((err) => {
          logger.warn('blobs orphan metadata unavailable:', err?.code || err?.name)
          return null
        })
      if (!infos) {
        stats.noInfo += batch.length
        continue
      }
      const probe = []
      for (let j = 0; j < batch.length; j++) {
        const info = infos[j]
        if (!info?.auth?.key) {
          stats.noInfo++
          continue
        }
        if (!(Number(info.head?.length) > 0)) {
          stats.empty++
          continue
        }
        const hex = b4a.toString(info.auth.key, 'hex')
        const discHex = b4a.toString(batch[j].discoveryKey, 'hex')
        if (isOwnedBlob(hex) || isHeld(hex) || slotSet.has(hex)) {
          stats.tracked++
          continue
        }
        if (knownSystem.has(discHex)) {
          stats.system++
          continue
        }
        const scopes = ctx.replication?.scopesForDiscovery?.(discHex) || []
        if (scopes.some((s) => s === 'search' || s === 'magnet-index' || s.startsWith('meta:'))) {
          stats.scoped++
          continue
        }
        if (info.auth.keyPair) {
          stats.authored++
          continue
        }
        if (cachedBlobs.has(hex) || blobCores.has(hex)) {
          stats.tracked++
          continue
        }
        probe.push({ hex, ...batch[j] })
      }
      for (let k = 0; k < probe.length && !ctx.life.closing; k += 16) {
        const coreStats = await Promise.all(
          probe.slice(k, k + 16).map((x) =>
            ctx.storage.readCoreStats(x.discoveryKey, { coreVersion: x.version }).catch((err) => {
              logger.warn('blobs orphan stats unavailable:', err?.code || err?.name)
              return null
            })
          )
        )
        for (let m = 0; m < coreStats.length; m++) {
          const s = coreStats[m]
          if (!s || s.blocks <= 0 || s.length <= 0) {
            stats.noStats++
            continue
          }
          if (s.byteLength / s.length < ORPHAN_MIN_AVG_BLOCK) {
            stats.smallBlocks++
            continue
          }
          const { hex } = probe[k + m]
          if (cachedBlobs.has(hex) || blobCores.has(hex) || isHeld(hex)) continue
          recordCached(hex, s.length, s.byteLength, s.blocks)
          adopted++
        }
      }
    }
    // On explicit clearCache (force=true), also inspect unnamed pre-upgrade (v < coreStorage.version)
    // read-only cores that predate cache-lru.json so legacy cached videos are reclaimed too.
    for (let i = 0; i < legacyUnnamed.length && !ctx.life.closing; i += 256) {
      const batch = legacyUnnamed.slice(i, i + 256)
      const infos = await coreStorage
        .getInfos(
          batch.map((x) => x.discoveryKey),
          { auth: true, head: true, hints: false }
        )
        .catch((err) => {
          logger.warn('blobs legacy orphan metadata unavailable:', err?.code || err?.name)
          return null
        })
      if (!infos) continue
      for (let j = 0; j < batch.length && !ctx.life.closing; j++) {
        const info = infos[j]
        if (!info?.auth?.key || info.auth.keyPair) continue
        const hex = b4a.toString(info.auth.key, 'hex')
        const discHex = b4a.toString(batch[j].discoveryKey, 'hex')
        if (
          isOwnedBlob(hex) ||
          isHeld(hex) ||
          slotSet.has(hex) ||
          knownSystem.has(discHex) ||
          cachedBlobs.has(hex) ||
          blobCores.has(hex)
        ) {
          continue
        }
        const scopes = ctx.replication?.scopesForDiscovery?.(discHex) || []
        if (scopes.some((s) => s === 'search' || s === 'magnet-index' || s.startsWith('meta:'))) {
          continue
        }
        if (hexGates.has(hex)) continue
        const didAdopt = await withHexGate(hex, async () => {
          if (
            ctx.life.closing ||
            isOwnedBlob(hex) ||
            isHeld(hex) ||
            cachedBlobs.has(hex) ||
            blobCores.has(hex)
          ) {
            return false
          }
          const core = ctx.storage.store.get({
            key: b4a.from(hex, 'hex'),
            active: false,
            createIfMissing: false
          })
          try {
            await core.ready()
            if (ownWritable(core, hex) || core.length <= 0 || core.byteLength <= 0) return false
            if (core.byteLength / core.length < ORPHAN_MIN_AVG_BLOCK) return false
            const blocks = await core.count(0, core.length)
            if (blocks <= 0) return false
            recordCached(hex, core.length, core.byteLength, blocks)
            return true
          } catch (err) {
            logger.debug('blobs legacy orphan probe failed:', hex.slice(0, 12), err?.message || err)
            return false
          } finally {
            await core.close().catch((err) => {
              logger.debug(
                'blobs legacy orphan close failed:',
                hex.slice(0, 12),
                err?.message || err
              )
            })
          }
        })
        if (didAdopt) adopted++
      }
    }
    stats.adopted = adopted
    if (adopted > 0) ctx.update()
    return adopted
  }
  // Copies this node keeps for its own channel (a mirror that took another channel's core instead of downloading
  // the file again): never cleared as cache. Private, beside settings.json.
  const keptPath = join(storage, 'kept-copies.json')
  const kept = new Set()
  try {
    for (const hex of JSON.parse(readFileSync(keptPath, 'utf8'))) if (HEX64.test(hex)) kept.add(hex)
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.debug('blobs kept-copies load failed:', err?.message || err)
  }
  function writeKeptSet(nextSet) {
    writeFileSync(keptPath, JSON.stringify([...nextSet]), { mode: 0o600 })
  }
  function commitKeptChange(hex, on) {
    const currentlyKept = kept.has(hex)
    if (on === currentlyKept) return
    const next = new Set(kept)
    if (on) next.add(hex)
    else next.delete(hex)
    try {
      writeKeptSet(next)
    } catch (err) {
      logger.warn('blobs kept-copies persist failed:', err?.message || err)
      throw err
    }
    if (on) kept.add(hex)
    else kept.delete(hex)
  }
  function keepCopy(hex, on = true) {
    if (!HEX64.test(hex)) return Promise.resolve()
    const seq = (keepSeq.get(hex) || 0) + 1
    keepSeq.set(hex, seq)
    if (!on) {
      pendingKeep.delete(hex)
      try {
        commitKeptChange(hex, false)
      } catch (err) {
        return Promise.reject(err)
      }
      return Promise.resolve()
    }
    if (!clearingHex.has(hex)) {
      try {
        commitKeptChange(hex, true)
      } catch (err) {
        return Promise.reject(err)
      }
      return withHexGate(hex, () => {})
    }
    pendingKeep.add(hex)
    return withHexGate(hex, () => {
      try {
        if (keepSeq.get(hex) !== seq) return
        commitKeptChange(hex, true)
      } finally {
        if (keepSeq.get(hex) === seq) pendingKeep.delete(hex)
      }
    })
  }
  // Downloads the user asked for (Tier 1): kept whole on this device until the user removes them. They sit outside
  // the cache budget and `clearCache`, and an unfinished one resumes on every boot. Keyed by catalog entry key and
  // stored with enough of the entry to resume without the catalog. Private, beside settings.json.
  const pinsPath = join(storage, 'pins.json')
  const pins = new Map() // entryKey -> { key, id, title, blobs, blob, size, channel, at }
  const pinnedByBlob = new Map() // blobsHex -> Set<entryKey>
  const isHeld = (hex) => kept.has(hex) || pinnedByBlob.has(hex)
  function indexPin(p) {
    let keys = pinnedByBlob.get(p.blobs)
    if (!keys) pinnedByBlob.set(p.blobs, (keys = new Set()))
    keys.add(p.key)
  }
  function unindexPin(p) {
    const keys = pinnedByBlob.get(p.blobs)
    if (!keys) return
    keys.delete(p.key)
    if (keys.size === 0) pinnedByBlob.delete(p.blobs)
  }
  function validPin(p) {
    return (
      p &&
      typeof p.key === 'string' &&
      p.key.length > 0 &&
      HEX64.test(p.blobs) &&
      Number.isSafeInteger(p.blob?.blockOffset) &&
      Number.isSafeInteger(p.blob?.blockLength) &&
      p.blob.blockOffset >= 0 &&
      p.blob.blockLength >= 0
    )
  }
  for (const p of readJsonState(pinsPath, { onMissing: [], validate: Array.isArray })) {
    if (!validPin(p)) continue
    pins.set(p.key, p)
    indexPin(p)
  }
  function writePins(next) {
    writeJsonState(pinsPath, [...next.values()], { mode: 0o600 })
  }
  // Persist first, then change memory: a failed write leaves both as they were.
  function commitPin(key, p) {
    if (p) protectDiscoveredSpan(p.blobs, p.blob)
    const next = new Map(pins)
    if (p) next.set(key, p)
    else next.delete(key)
    writePins(next)
    const prev = pins.get(key)
    if (prev) unindexPin(prev)
    if (p) {
      pins.set(key, p)
      indexPin(p)
    } else {
      pins.delete(key)
    }
    if (prev) recountSlot(prev.blobs)
    if (p && p.blobs !== prev?.blobs) recountSlot(p.blobs)
  }
  const PIN_CONCURRENCY = 3
  const PIN_PEER_WAIT_MS = 30_000
  const PIN_STALL_MS = 120_000
  const PIN_RETRY_MS = 60_000
  const pinJobs = new Map() // entryKey -> { hex, range, stopped }
  const pinningHex = new Map() // blobsHex -> active job count
  const pinQueue = []
  let pinRetryTimer = null
  let pinBootTimer = null
  let pinGrowth = 0
  function queuePinDownload(key) {
    if (ctx.life.closing || pinJobs.has(key) || pinQueue.includes(key)) return
    pinQueue.push(key)
    pumpPins()
  }
  function retryPinLater(key) {
    if (ctx.life.closing || !pins.has(key)) return
    if (!pinQueue.includes(key)) pinQueue.push(key)
    if (pinRetryTimer) return
    pinRetryTimer = setTimeout(() => {
      pinRetryTimer = null
      pumpPins()
    }, PIN_RETRY_MS)
    pinRetryTimer.unref?.()
  }
  function pumpPins() {
    while (pinJobs.size < PIN_CONCURRENCY && pinQueue.length > 0 && !ctx.life.closing) {
      const key = pinQueue.shift()
      const p = pins.get(key)
      if (!p || ownedBlobs.has(p.blobs)) continue
      const job = { hex: p.blobs, range: null, stopped: false }
      pinJobs.set(key, job)
      pinningHex.set(job.hex, (pinningHex.get(job.hex) || 0) + 1)
      runPinDownload(p, job)
        .then((done) => {
          if (!done && !job.stopped) retryPinLater(key)
        })
        .catch((err) => {
          logger.debug('blobs pin download failed:', p.blobs.slice(0, 12), err?.message || err)
          if (!job.stopped) retryPinLater(key)
        })
        .finally(() => {
          if (pinJobs.get(key) === job) {
            pinJobs.delete(key)
            if (job.stopped && pins.has(key)) queuePinDownload(key)
          }
          const n = (pinningHex.get(job.hex) || 1) - 1
          if (n > 0) pinningHex.set(job.hex, n)
          else pinningHex.delete(job.hex)
          pumpPins()
        })
    }
  }
  // Resolves true once the pinned range is whole here, false when it should be retried later.
  async function runPinDownload(p, job) {
    const { blockOffset, blockLength } = p.blob
    if (blockLength <= 0) return true
    const core = await blobCore(p.blobs, { sourceKey: p.channel || null })
    if (job.stopped || ctx.life.closing) return true
    const end = blockOffset + blockLength
    if (core.length >= end && (await core.count(blockOffset, end)) >= blockLength) return true
    ctx.net.wantContent(p.blobs)
    if (core.peers.length === 0) {
      if (!p.channel || !ctx.net.refreshOverlayTopic(`channel:${p.channel}`)) {
        ctx.net.refreshAllOverlayTopics()
      }
      if (!(await waitForPeer(core, PIN_PEER_WAIT_MS, job))) return false
    }
    if (job.stopped || ctx.life.closing) return true
    let lastProgressAt = Date.now()
    const onDownload = (index, byteLength) => {
      lastProgressAt = Date.now()
      // With an unlimited budget the growth trigger never fires, so downloads check the disk themselves.
      if (cacheMaxBytes > 0) return
      pinGrowth += Number.isFinite(byteLength) && byteLength > 0 ? byteLength : BLOB_BLOCK_SIZE
      if (pinGrowth >= 256 * 1024 * 1024) {
        pinGrowth = 0
        scheduleCeiling()
      }
    }
    core.on('download', onDownload)
    const range = core.download({ start: blockOffset, end })
    job.range = range
    const watchdog = setInterval(() => {
      if (Date.now() - lastProgressAt > PIN_STALL_MS) range.destroy()
    }, 10_000)
    watchdog.unref?.()
    try {
      await range.done()
    } catch {
      return false
    } finally {
      clearInterval(watchdog)
      core.off('download', onDownload)
      job.range = null
    }
    ctx.update()
    return true
  }
  function stopPinDownload(key) {
    const i = pinQueue.indexOf(key)
    if (i !== -1) pinQueue.splice(i, 1)
    const job = pinJobs.get(key)
    if (!job) return
    job.stopped = true
    job.cancelWait?.()
    job.range?.destroy()
  }
  function pinError(message, status) {
    return Object.assign(new Error(message), { status })
  }
  async function pin(key, on = true) {
    if (typeof key !== 'string' || !key) throw pinError('key required', 400)
    if (!on) {
      const prev = pins.get(key)
      if (!prev) return { pinned: false }
      commitPin(key, null)
      stopPinDownload(key)
      // Back to the volunteer cache as its freshest member, so the next pass evicts older streams first.
      if (!isHeld(prev.blobs)) touchCached(prev.blobs)
      ctx.update()
      scheduleCeiling()
      return { pinned: false }
    }
    const entry = await ctx.catalog.findEntry(key)
    if (!entry?.blobs || !HEX64.test(entry.blobs) || !entry.blob) {
      throw pinError('This item is not in your library any more', 404)
    }
    const done = reserveReference(entry.blobs)
    try {
      const result = await withHexGateWithin(
        entry.blobs,
        REMOVE_GATE_WAIT_MS,
        () => savePin(key, entry),
        null
      )
      if (!result) throw pinError('Media is busy; try saving again', 409)
      return result
    } finally {
      done()
    }
  }
  async function savePin(key, entry) {
    const size = Math.max(0, Number(entry.size) || 0)
    if (!ownedBlobs.has(entry.blobs) && !pins.has(key)) {
      const have = await entryCachedBytes(blobCores.get(entry.blobs), entry)
      const need = Math.max(0, size - have)
      const room = cacheFloorBytes() + cachedTotalBytes()
      if (need > room) throw pinError('Not enough free space to keep this on device', 507)
    }
    commitPin(key, {
      key,
      id: typeof entry.id === 'string' ? entry.id : '',
      title: cleanText(entry.title, entry.id || ''),
      blobs: entry.blobs,
      blob: {
        blockOffset: entry.blob.blockOffset,
        blockLength: entry.blob.blockLength,
        byteLength: Number(entry.blob.byteLength) || 0
      },
      size,
      channel: str(entry.channel, HEX64) ? entry.channel.toLowerCase() : '',
      at: pins.get(key)?.at || Date.now()
    })
    queuePinDownload(key)
    ctx.update()
    return { pinned: true }
  }
  const isPinnedKey = (key) => pins.has(key)
  // Bytes of a file this node holds now, without asking any peer.
  async function heldBytes(entry) {
    return ownedBlobs.has(entry.blobs)
      ? entry.size
      : entryCachedBytes(blobCores.get(entry.blobs), entry)
  }
  async function listPins() {
    const out = []
    for (const p of pins.values()) {
      const localBytes = await heldBytes(p).catch((err) => {
        logger.warn('blobs pin stats unavailable:', err?.code || err?.name)
        return 0
      })
      out.push({ key: p.key, id: p.id, title: p.title, size: p.size, localBytes, at: p.at })
    }
    return out.sort((a, b) => b.at - a.at)
  }
  // A republished entry points at a new core: follow it, so the old copy falls back to the cache, then fetch
  // whatever is missing.
  async function resumePins() {
    for (const p of [...pins.values()]) {
      if (ctx.life.closing) return
      if (!pins.has(p.key)) continue
      const entry = await ctx.catalog?.findEntry?.(p.key).catch((err) => {
        logger.warn('blobs pin entry unavailable:', err?.code || err?.name)
        return null
      })
      if (entry?.blobs && entry.blob && HEX64.test(entry.blobs) && entry.blobs !== p.blobs) {
        try {
          commitPin(p.key, {
            ...p,
            blobs: entry.blobs,
            blob: {
              blockOffset: entry.blob.blockOffset,
              blockLength: entry.blob.blockLength,
              byteLength: Number(entry.blob.byteLength) || 0
            },
            size: Math.max(0, Number(entry.size) || 0)
          })
          if (!isHeld(p.blobs)) touchCached(p.blobs)
        } catch (err) {
          logger.warn('blobs pin re-point failed:', err?.message || err)
        }
      }
      queuePinDownload(p.key)
    }
  }
  // Total bytes of pinned and kept copies held here now: the "saved on device" side of the ledger.
  function heldTotalBytes() {
    let total = 0
    for (const hex of new Set([...kept, ...pinnedByBlob.keys()])) {
      if (isOwnedBlob(hex)) continue
      const c = blobCores.get(hex)
      if (c?.opened && c.length > 0 && c.byteLength > 0) {
        ensureBlockCounter(c, hex)
        const blocks = localBlocks(c)
        if (blocks > 0)
          total += Math.min(coreByteLen(c), Math.round((blocks / c.length) * coreByteLen(c)))
        continue
      }
      const meta = cachedBlobs.get(hex)
      if (!meta || meta.blocks <= 0 || meta.length <= 0 || meta.byteLength <= 0) continue
      total += Math.min(meta.byteLength, Math.round((meta.blocks / meta.length) * meta.byteLength))
    }
    return total
  }
  let cacheMaxBytes = 0
  let cacheGrowth = 0
  let ceilingPass = null
  let ceilingTimer = null
  let cacheBootTimer = null
  let closingPromise = null
  // What the filesystem can spare above a reserve. Negative when the disk is already inside the reserve (downloads
  // filled it): the ceiling then shrinks the cache to give the space back, even below the budget.
  const CACHE_DISK_RESERVE = 2 * 1024 * 1024 * 1024
  function cacheFloorBytes() {
    try {
      const st = statfsSync(storage)
      return Number(st.bavail) * Number(st.bsize) - CACHE_DISK_RESERVE
    } catch {
      return Infinity
    }
  }
  const cachedByDiscovery = new Map() // discoveryKeyHex -> blobsHex
  const encryptedBlobs = new Map() // blobsHex -> { source, epoch, wrappedKey }
  const unlockedVideoKeys = new Map() // blobsHex -> Buffer(32)
  let mediaSessions = null
  const registerMediaSessions = (mgr) => {
    mediaSessions = mgr
  }
  // Readers outside the blob server and the media sessions (the cast receiver's HTTP route) count here, so the cache
  // ceiling, clears and the blob garbage pass see every film being read.
  const openReads = new Map() // hex -> open reads
  function trackRead(hex) {
    openReads.set(hex, (openReads.get(hex) || 0) + 1)
    let open = true
    return () => {
      if (!open) return
      open = false
      const left = openReads.get(hex) - 1
      if (left > 0) openReads.set(hex, left)
      else openReads.delete(hex)
    }
  }
  const allStreamingHexes = () => {
    const out = new Set(openReads.keys())
    for (const h of server?.streamingHexes?.() || []) out.add(h)
    for (const h of mediaSessions?.streamingHexes?.() || []) out.add(h)
    return out
  }
  const allStreamProgress = () => {
    const out = new Map(server?.streamProgress?.() || [])
    for (const [hex, pos] of mediaSessions?.streamProgress?.() || []) {
      out.set(hex, Math.max(out.get(hex) || 0, pos))
    }
    return out
  }
  const abortAllStreams = async (filterHex = null, opts = {}) => {
    const tasks = []
    if (server?.abortStreams) tasks.push(async () => server.abortStreams(filterHex, opts))
    if (mediaSessions?.abortAll) tasks.push(async () => mediaSessions.abortAll(filterHex, opts))
    await Promise.allSettled(tasks.map((fn) => fn()))
  }

  const unsubVaultLock = ctx.identity.onVaultLock(() => {
    for (const vk of unlockedVideoKeys.values()) b4a.fill(vk, 0)
    unlockedVideoKeys.clear()
    for (const hex of encryptedBlobs.keys())
      abortAllStreams(hex).catch((err) => {
        void err
      })
  })
  const registerOwned = (hex, meta) => {
    ownedBlobs.set(hex, meta)
    const discHex = b4a.toString(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')), 'hex')
    ownedByDiscovery.set(discHex, hex)
    ctx.replication.registerDiscoveryKey(discHex, `channel:${ctx.channel.primaryKey}`)
  }
  function resolveVideoKey(entry, sourceHex) {
    if (!entry?.wrappedKey) return null
    encryptedBlobs.set(entry.blobs, {
      source: sourceHex,
      epoch: entry.epoch || 1,
      wrappedKey: entry.wrappedKey
    })
    if (ctx.identity.isVaultLocked()) return null
    const cached = unlockedVideoKeys.get(entry.blobs)
    if (cached) return cached
    const ep = entry.epoch || 1
    const candidates = []
    try {
      const idVault = ctx.identity.idVault
      if (idVault) {
        candidates.push(idVault.epochKey(sourceHex, ep))
      }
      const passHex = ctx.identity.accessKeys.get(`${sourceHex}:${ep}`)
      if (passHex) candidates.push(b4a.from(passHex, 'hex'))
      for (const ek of candidates) {
        const vk = unwrapVideoKey(entry.wrappedKey, ek)
        if (vk) {
          unlockedVideoKeys.set(entry.blobs, vk)
          return vk
        }
      }
      return null
    } finally {
      for (const ek of candidates) b4a.fill(ek, 0)
    }
  }
  function resolveBlobEncryptionKey(hex) {
    const cached = unlockedVideoKeys.get(hex)
    if (cached) return cached
    const meta = encryptedBlobs.get(hex)
    if (!meta) return null
    return resolveVideoKey(
      { blobs: hex, epoch: meta.epoch, wrappedKey: meta.wrappedKey },
      meta.source
    )
  }
  async function openSlot(i) {
    const core = ctx.storage.store.get({ name: i === 0 ? 'blobs' : `blobs-${i}` })
    await core.ready()
    const slot = {
      core,
      blobs: new Hyperblobs(core, { blockSize: BLOB_BLOCK_SIZE }),
      key: b4a.toString(core.key, 'hex')
    }
    ctx.replication.registerCore(core, `channel:${ctx.channel.primaryKey}`)
    blobSlots.push(slot)
    blobCores.set(slot.key, core)
    return slot
  }
  await openSlot(0)
  for (let i = 1; i < 64; i++) {
    const core = ctx.storage.store.get({ name: `blobs-${i}` })
    await core.ready()
    if (core.length === 0) {
      await core.close()
      if (i >= 4) break
      else continue
    }
    const slot = {
      core,
      blobs: new Hyperblobs(core, { blockSize: BLOB_BLOCK_SIZE }),
      key: b4a.toString(core.key, 'hex')
    }
    ctx.replication.registerCore(core, `channel:${ctx.channel.primaryKey}`)
    blobSlots.push(slot)
    blobCores.set(slot.key, core)
  }
  const slotSet = new Set(blobSlots.map((s) => s.key))
  const isOwnedBlob = (hex) => ownedBlobs.has(hex) || slotSet.has(hex)
  const blobsKey = blobSlots[0].key

  // Only previously released intervals are cache. Slot length, writer ownership and holes
  // cannot distinguish an offline film from a replay. Commit consent before freeing blocks.
  const slotPath = join(storage, 'released-slots.json')
  const releasedSlots = readJsonState(slotPath, {
    onMissing: {},
    validate: (v) => v && typeof v === 'object' && !Array.isArray(v)
  })
  for (const { key, core } of blobSlots) {
    const ranges = releasedSlots[key]
    if (
      !Array.isArray(ranges) ||
      !ranges.every(
        (span) =>
          Array.isArray(span) &&
          (span.length === 2 || (span.length === 3 && typeof span[2] === 'boolean')) &&
          Number.isSafeInteger(span[0]) &&
          Number.isSafeInteger(span[1]) &&
          span[0] >= 0 &&
          span[0] < span[1] &&
          span[1] <= core.length
      )
    )
      delete releasedSlots[key]
  }
  function protectDiscoveredSpan(hex, blob) {
    const ranges = releasedSlots[hex]
    if (!ranges?.length || !slotSet.has(hex)) return
    const start = blob.blockOffset,
      end = start + blob.blockLength
    if (!ranges.some(([a, b]) => a === start && b === end))
      updateReleasedSlot(hex, start, end, false)
  }
  function updateReleasedSlot(hex, start, end, release) {
    const prev = releasedSlots[hex] || []
    let ranges
    if (release) {
      ranges = prev.filter(([a, b]) => a >= end || b <= start)
      for (const { blob } of release)
        ranges.push([blob.blockOffset, blob.blockOffset + blob.blockLength])
    } else {
      // Subtract a later reference at the sweep, not by dropping the whole film.
      // Keep the original boundaries for deciding when that film is whole again.
      end = Math.min(end, blobCores.get(hex).length)
      if (
        start >= end ||
        !prev.some(([a, b, protectedSpan]) => !protectedSpan && a < end && start < b) ||
        prev.some(([a, b, protectedSpan]) => protectedSpan && a <= start && end <= b)
      )
        return
      ranges = [...prev, [start, end, true]]
    }
    writeJsonState(slotPath, { ...releasedSlots, [hex]: ranges }, { mode: 0o600 })
    releasedSlots[hex] = ranges
    recountSlot(hex)
  }
  const cacheCandidate = (hex) =>
    slotSet.has(hex)
      ? !kept.has(hex) && !!releasedSlots[hex]?.length
      : !isOwnedBlob(hex) && !isHeld(hex)
  async function* slotReplayRanges(hex, blob = null) {
    const core = blobCores.get(hex)
    if (!core?.length || kept.has(hex)) return
    // Count each interval once, and only when it belongs to a partial replay
    // but not to a complete film, a restored cut or a current pin.
    const edges = []
    for (const [a, b, protectedSpan] of releasedSlots[hex] || []) {
      const present = await core.count(a, b)
      if (!present) continue
      const held = Number(protectedSpan || present === b - a)
      edges.push([a, 1 - held, held], [b, held - 1, -held])
    }
    if (!edges.length) return
    for (const key of pinnedByBlob.get(hex) || []) {
      const { blockOffset: a, blockLength: n } = pins.get(key).blob
      edges.push([a, 0, 1], [a + n, 0, -1])
    }
    edges.sort((a, b) => a[0] - b[0])
    let cursor = 0,
      replay = 0,
      held = 0
    for (const [at, dReplay, dHeld] of edges) {
      const start = blob ? Math.max(cursor, blob.blockOffset) : cursor
      const end = blob ? Math.min(at, blob.blockOffset + blob.blockLength) : at
      cursor = at
      const eligible = replay > 0 && held === 0
      replay += dReplay
      held += dHeld
      if (!eligible || start >= end) continue
      const blocks = await core.count(start, end)
      if (blocks) yield { start, end, blocks }
    }
  }
  // Keep status synchronous while coalescing downloads during an in-flight recount.
  // Eviction and storage inspection wait for the same public Hypercore counts.
  const slotCounts = new Map()
  function recountSlot(hex) {
    if (!releasedSlots[hex]?.length || !slotSet.has(hex)) return
    const core = blobCores.get(hex)
    let state = slotCounts.get(hex)
    if (!state) slotCounts.set(hex, (state = { bytes: 0 }))
    state.dirty = true
    if (state.pending) return state.pending
    state.pending = (async () => {
      try {
        while (state.dirty && !ctx.life.closing) {
          state.dirty = false
          let blocks = 0
          for await (const range of slotReplayRanges(hex)) blocks += range.blocks
          if (!state.dirty)
            state.bytes = blocks ? Math.round((blocks * core.byteLength) / core.length) : 0
        }
      } catch (err) {
        if (!ctx.life.closing) logger.warn('slot count failed:', err?.message || err)
      } finally {
        state.pending = null
      }
    })()
    return state.pending
  }
  const slotReplayBytes = (hex) => slotCounts.get(hex)?.bytes || 0
  async function settleSlotCounts() {
    for (const state of slotCounts.values()) if (state.pending) await state.pending
  }
  async function clearSlotReplay(hex, blob = null) {
    const core = blobCores.get(hex)
    // Synced channels may add entries without crossing the local announce gate.
    for (const entry of await ctx.catalog.entriesOfBlob(hex)) protectDiscoveredSpan(hex, entry.blob)
    let blocks = 0
    for await (const { start, end, blocks: n } of slotReplayRanges(hex, blob)) {
      await abortAllStreams(hex, { startBlock: start, endBlock: end })
      if (ctx.life.closing || queuedAnnounces.has(hex) || kept.has(hex) || pendingKeep.has(hex))
        break
      for (const key of pinnedByBlob.get(hex) || []) {
        const { blockOffset: a, blockLength: length } = pins.get(key).blob
        if (a < end && a + length > start)
          return Math.round((blocks * core.byteLength) / core.length)
      }
      await freeBlocks(core, hex, start, end)
      blocks += n
    }
    return Math.round((blocks * core.byteLength) / core.length)
  }

  async function adoptOwned(op) {
    if (!op?.blobs || !HEX64.test(op.blobs)) return false
    const hex = op.blobs.toLowerCase()
    ctx.replication.registerKey(hex, `channel:${ctx.channel.primaryKey}`)
    if (op.wrappedKey) resolveVideoKey(op, ctx.channel.primaryKey)
    return withHexGate(hex, () => {
      if (op.blob) protectDiscoveredSpan(hex, op.blob)
      return adoptLocked(hex)
    })
  }

  async function adoptLocked(hex) {
    if (isOwnedBlob(hex)) {
      if (await canAnnounce(hex)) ctx.net?.announceContent?.(hex)
      return true
    }
    const c = ctx.storage.store.get({ key: b4a.from(hex, 'hex'), active: false })
    try {
      await c.ready()
      if (ownsWritable(c, hex)) {
        registerOwned(hex, { length: c.length, byteLength: c.byteLength })
        ctx.net?.announceContent?.(hex)
        return true
      }
      return false
    } finally {
      await c.close().catch(() => {})
    }
  }

  async function hydrateOwned() {
    const candidates = new Set()
    const channel = ctx.channel.channel
    const primaryKey = ctx.channel.primaryKey
    const writer = b4a.toString(channel.local.key, 'hex')
    try {
      for await (const n of channel.view.createReadStream({ timeout: 5_000 })) {
        const k = b4a.toString(n.key)
        if (k.startsWith('source/')) {
          ctx.channel.markHasEntries()
          continue
        }
        if (isSystemViewKey(k)) continue
        ctx.channel.markHasEntries()
        const op = decodeOp(n.value)
        if (!op || op.type !== 'announce') continue
        ctx.replication.registerKey(op.blobs, `channel:${primaryKey}`)
        if (op.wrappedKey) resolveVideoKey(op, primaryKey)
        if (k.split('/')[1] === writer && !slotSet.has(op.blobs)) candidates.add(op.blobs)
      }
    } catch (err) {
      // Sparse worklet landings can miss view blocks when relays are offline; never block boot.
      if (err?.code !== 'REQUEST_TIMEOUT' && err?.code !== 'BLOCK_NOT_AVAILABLE') throw err
    }
    await ctx.channel.syncWriterCores()
    const keys = [...candidates].filter((hex) => !ownedBlobs.has(hex))
    for (let i = 0; i < keys.length; i += 32) {
      await Promise.all(
        keys.slice(i, i + 32).map(async (hex) => {
          const c = ctx.storage.store.get({ key: b4a.from(hex, 'hex') })
          try {
            await c.ready()
            if (ownsWritable(c, hex)) {
              registerOwned(hex, { length: c.length, byteLength: c.byteLength })
            }
          } finally {
            await c.close().catch(() => {})
          }
        })
      )
    }
  }
  await hydrateOwned()

  // Bounded Range blob server on its own store session (its close() closes the store it is given).
  // resolve() wakes the video core with our inflightRange and flags owned cores inactive so they never linger.
  let lastHttpViewAt = 0
  const weakOwned = new Map() // blobsHex -> weak Hypercore session
  const httpOwned = new Map() // blobsHex -> { core, timer }
  async function dropOwned(hex) {
    ownedBlobs.delete(hex)
    ownedByDiscovery.delete(b4a.toString(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')), 'hex'))
    const w = weakOwned.get(hex)
    weakOwned.delete(hex)
    const h = httpOwned.get(hex)
    if (h) {
      clearTimeout(h.timer)
      httpOwned.delete(hex)
    }
    if (w) await w.close().catch(() => {})
    if (h) await h.core.close().catch(() => {})
  }

  let server = null
  let serverInit = null
  function streamUrl(entry) {
    return server ? server.getLink(b4a.from(entry.blobs, 'hex'), { blob: entry.blob }) : ''
  }

  // Local block counts per core, kept beside Hypercore from its public count() and download/append events.
  // `gen` lets the newest count win: one started before a clear must not land after the recount that follows it.
  const blockCounts = new WeakMap() // core -> { blocks, slices: Map<'offset:len', blocks>, ready, gen }
  async function syncBlockCounter(core) {
    const c = blockCounts.get(core)
    if (!c) return
    const gen = ++c.gen
    const blocks = core.length > 0 ? await core.count(0, core.length) : 0
    if (gen !== c.gen) return
    c.slices.clear()
    c.blocks = blocks
  }
  const localBlocks = (core) => blockCounts.get(core)?.blocks || 0

  // Multi-cursor 16 MiB parallel read-ahead across libuv workers for human viewers (skipped for bulkPeers so HiveRelays never thrash array disks).
  const bulkPeers = new Set()
  // Peers that have sent this node verified blocks. Only their `peartube/bulk-busy` claims count (src/traffic.js).
  const sourcePeers = new Set() // peer key hex, forgotten with the peer's last connection
  const servedBy = new WeakSet() // Hypercore peers already recorded
  const warmCursors = new WeakMap()
  function warmAhead(core, index, lookahead = 32) {
    if (ctx.life.closing || !core?.opened || core.length <= 0) return
    let cursors = warmCursors.get(core)
    if (!cursors) {
      cursors = []
      warmCursors.set(core, cursors)
    }
    const stride = lookahead >> 1
    const now = Date.now()
    let cur = cursors.find((c) => index >= c.from - 2 && index <= c.upTo + 2)
    if (!cur) {
      if (cursors.length >= 4) {
        cursors.sort((a, b) => a.at - b.at)
        cur = cursors[0]
      } else {
        cur = { from: 0, upTo: -1, at: 0 }
        cursors.push(cur)
      }
      cur.from = Math.max(0, index)
      cur.upTo = index
    }
    cur.at = now
    if (index + (lookahead - stride) < cur.upTo) return
    const start = Math.max(0, index + 1, cur.upTo + 1)
    const end = Math.min(core.length, index + 1 + lookahead)
    if (end <= start) return
    cur.upTo = end - 1
    for (let i = start; i < end; i++) core.get(i, { wait: false }).catch(() => {})
  }
  const warmAttached = new WeakSet()
  const warmFull = new Set()
  let playerActive = false
  function setPlayerActive(active) {
    playerActive = Boolean(active)
    if (playerActive) {
      for (const [tag, ranges] of [...warmRanges]) {
        if (warmFull.has(tag)) continue
        for (const r of ranges) r.destroy()
        warmRanges.delete(tag)
      }
    }
  }

  function attachUploadWarmth(core) {
    if (!core || warmAttached.has(core)) return
    warmAttached.add(core)
    core.on('upload', (index, byteLen, peer) => {
      // Watching while seeding: our own player must never wait behind the blocks we fetch ahead
      // for someone else. Peers still get every block on demand; only the read-ahead stops.
      if (playerActive) return
      if (peer?.remotePublicKey && bulkPeers.has(b4a.toString(peer.remotePublicKey, 'hex'))) return
      warmAhead(core, index, byteLen > 0 && byteLen <= 131072 ? 128 : 32)
    })
  }
  const absentDisc = new Set()
  const discByBlob = new Map()
  function blobDisc(hex) {
    let d = discByBlob.get(hex)
    if (!d) {
      const buf = hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex'))
      d = { buf, hex: b4a.toString(buf, 'hex') }
      discByBlob.set(hex, d)
    }
    return d
  }
  function recordCached(hex, length, byteLength, blocks, prevSlices = null) {
    if (!hex || isOwnedBlob(hex)) return
    const existing = cachedBlobs.get(hex)
    const slices =
      prevSlices ||
      (existing && existing.length === length && existing.blocks === blocks
        ? existing.slices
        : new Map())
    cachedBlobs.set(hex, { length, byteLength, blocks, slices })
    const discHex = blobDisc(hex).hex
    if (blocks > 0) cachedByDiscovery.set(discHex, hex)
    else cachedByDiscovery.delete(discHex)
  }
  const onCoreWake = (raw) => {
    if (ctx.life.closing || !raw?.discoveryKey) return
    const discHex = b4a.toString(raw.discoveryKey, 'hex')
    absentDisc.delete(discHex)
    const hex = ownedByDiscovery.get(discHex) || cachedByDiscovery.get(discHex)
    if (!hex || weakOwned.has(hex) || blobCores.has(hex)) return
    queueMicrotask(() => {
      if (
        ctx.life.closing ||
        (!ownedBlobs.has(hex) && !cachedBlobs.has(hex)) ||
        weakOwned.has(hex) ||
        blobCores.has(hex)
      )
        return
      const s = ctx.storage.store.get({ key: b4a.from(hex, 'hex'), weak: true, active: false })
      weakOwned.set(hex, s)
      s.once('close', () => {
        if (weakOwned.get(hex) === s) weakOwned.delete(hex)
      })
      s.ready()
        .then(() => {
          if (!s.closed && !s.closing) attachUploadWarmth(s)
        })
        .catch(() => {})
    })
  }

  function ensureBlockCounter(core, hex = null) {
    let c = blockCounts.get(core)
    if (c) return c
    c = { blocks: 0, slices: new Map(), ready: null, gen: 0 }
    blockCounts.set(core, c)
    c.ready = syncBlockCounter(core)
      .then(() => {
        if (hex) recordCached(hex, core.length, core.byteLength, c.blocks, c.slices)
      })
      .catch(() => {})
    core.on('download', (index, byteLength, from) => {
      if (from?.remotePublicKey && !servedBy.has(from)) {
        servedBy.add(from)
        sourcePeers.add(b4a.toString(from.remotePublicKey, 'hex'))
      }
      c.blocks++
      c.slices.clear()
      if (hex) {
        recountSlot(hex)
        recordCached(hex, core.length, core.byteLength, c.blocks, c.slices)
        touchCached(hex)
        meter(hex, byteLength, from)
      }
      // A 4K remux pulls gigabytes in seconds, so growth is bounded between
      // passes instead of only when playback starts.
      cacheGrowth += Number.isFinite(byteLength) && byteLength > 0 ? byteLength : 1 << 19
      const step = Math.max(256 * 1024 * 1024, Math.floor(cacheMaxBytes / 50))
      if (cacheMaxBytes > 0 && cacheGrowth >= step) {
        cacheGrowth = 0
        scheduleCeiling()
      }
    })
    core.on('append', () => {
      syncBlockCounter(core)
        .then(() => {
          if (hex) recordCached(hex, core.length, core.byteLength, c.blocks, c.slices)
        })
        .catch(() => {})
    })
    attachUploadWarmth(core)
    return c
  }

  const maxOpenBlobCores = isWorklet ? 6 : 24
  function evictIdleBlobCores(keepHex) {
    if (blobCores.size <= slotSet.size + maxOpenBlobCores) return
    for (const [k, v] of blobCores) {
      if (blobCores.size <= slotSet.size + maxOpenBlobCores) break
      if (k === keepHex || slotSet.has(k) || hexGates.has(k) || clearingHex.has(k) || !v.opened) {
        continue
      }
      let warming = false
      for (const tag of warmRanges.keys()) {
        if (tag.startsWith(`${k}:`)) {
          warming = true
          break
        }
      }
      if (warming || pinningHex.has(k) || v.peers?.some((p) => p.inflight > 0)) continue
      recordCached(k, v.length, v.byteLength, localBlocks(v), blockCounts.get(v)?.slices)
      blobCores.delete(k)
      v.close().catch(() => {})
    }
  }

  async function openBlobCoreUnlocked(hex, { sourceKey = null } = {}) {
    if (ctx.life.closing || ctx.storage.coreStorage.closed) {
      throw new Error('Node is closing')
    }
    const scope = str(sourceKey, HEX64) ? `channel:${sourceKey.toLowerCase()}` : null
    if (scope) ctx.replication.registerKey(hex, scope)
    let core = blobCores.get(hex)
    if (core && !core.closed && !core.closing) {
      blobCores.delete(hex)
      blobCores.set(hex, core)
      if (scope) ctx.replication.registerCore(core, scope)
    } else {
      const slot = blobSlots.find((s) => s.key === hex)
      core = slot
        ? slot.core
        : ctx.storage.store.get({
            key: b4a.from(hex, 'hex'),
            inflightRange: ctx.net.inflightRange()
          })
      blobCores.set(hex, core)
      ctx.replication.registerBlobCore(core, hex)
    }
    if (!core.opened) await core.ready()
    if (ctx.life.closing || ctx.storage.coreStorage.closed || core.closed || core.closing) {
      throw new Error('Node is closing')
    }
    await ensureBlockCounter(core, hex).ready
    if (ctx.life.closing || ctx.storage.coreStorage.closed || core.closed || core.closing) {
      throw new Error('Node is closing')
    }
    recordCached(
      hex,
      core.length,
      core.byteLength,
      localBlocks(core),
      blockCounts.get(core)?.slices
    )
    touchCached(hex)
    evictIdleBlobCores(hex)
    // Make room before a new film lands, and never evict the one playing now.
    scheduleCeiling({ keepHex: hex })
    return core
  }

  function blobCore(hex, opts = {}) {
    // A catalog refresh before cleanup can use existing counters without waiting for a writer.
    if (opts.probe && hexGates.has(hex)) return Promise.resolve(null)
    return withHexGate(hex, () => openBlobCoreUnlocked(hex, opts))
  }

  // Bounded head (4 MiB) + tail (1 MiB moov/cues) prefetcher so playback starts immediately.
  // Music queue lookahead passes `{ full: true }` for tracks <= 64 MiB so the next 2-3 songs are cached whole.
  const MAX_FULL_WARM_BYTES = 64 * 1024 * 1024
  const warmRanges = new Map()
  function warm(entry, { full = false } = {}) {
    if (!entry?.blobs || !entry?.blob) return Promise.resolve()
    if (ownedBlobs.has(entry.blobs)) return Promise.resolve()
    return withHexGateWithin(entry.blobs, REMOVE_GATE_WAIT_MS, async () => {
      if (ctx.life.closing || ownedBlobs.has(entry.blobs)) return
      const core = await openBlobCoreUnlocked(entry.blobs)
      if (
        ctx.life.closing ||
        core.closed ||
        core.closing ||
        (await hasBlobLocally(core, entry.blob))
      )
        return
      ctx.net.wantContent(entry.blobs)
      if (core.peers.length === 0) {
        const ch = typeof entry.channel === 'string' ? entry.channel.trim().toLowerCase() : ''
        if (!ch || !ctx.net.refreshOverlayTopic(`channel:${ch}`)) ctx.net.refreshAllOverlayTopics()
      }
      const { blockOffset, blockLength, byteLength } = entry.blob
      if (blockLength <= 0) return
      const wantFull = Boolean(full) && byteLength > 0 && byteLength <= MAX_FULL_WARM_BYTES
      const tag = `${entry.blobs}:${blockOffset}`
      if (warmRanges.has(tag)) {
        if (!wantFull || warmFull.has(tag)) return
        for (const r of warmRanges.get(tag)) r.destroy()
        warmRanges.delete(tag)
        warmFull.delete(tag)
      }
      if (warmRanges.size >= 8) {
        const oldest = warmRanges.keys().next().value
        for (const r of warmRanges.get(oldest)) r.destroy()
        warmRanges.delete(oldest)
        warmFull.delete(oldest)
      }
      const endBlock = blockOffset + blockLength
      let ranges
      if (wantFull) {
        ranges = [core.download({ start: blockOffset, end: endBlock, linear: true })]
        warmFull.add(tag)
      } else {
        const avgBs = Math.max(
          4096,
          Math.round((byteLength || BLOB_BLOCK_SIZE) / Math.max(1, blockLength))
        )
        let scale = 1
        if (avgBs <= 16384) scale = 3
        else if (avgBs <= 131072) scale = 2
        const headEnd = Math.min(endBlock, blockOffset + 8 * scale)
        ranges = [core.download({ start: blockOffset, end: headEnd, linear: true })]
        if (endBlock > headEnd)
          ranges.push(
            core.download({
              start: Math.max(headEnd, endBlock - 2 * scale),
              end: endBlock,
              linear: true
            })
          )
      }
      warmRanges.set(tag, ranges)
      Promise.allSettled(ranges.map((r) => r.done())).then(() => {
        if (warmRanges.get(tag) === ranges) {
          warmRanges.delete(tag)
          warmFull.delete(tag)
        }
      })
    })
  }

  async function entryCachedBytes(core, entry) {
    if (!entry?.blob) return 0
    const { blockOffset, blockLength } = entry.blob
    if (blockLength <= 0) return 0
    if (core?.opened) {
      if (core.length <= blockOffset) return 0
      const c = ensureBlockCounter(core, entry.blobs)
      await c.ready
      if (c.blocks === 0) return 0
      const len = Math.min(blockLength, core.length - blockOffset)
      const tag = `${blockOffset}:${len}`
      let blocks = blockOffset === 0 && len >= core.length ? c.blocks : c.slices.get(tag)
      if (blocks === undefined) {
        blocks = await core.count(blockOffset, blockOffset + len)
        if (c.slices.size >= 512) c.slices.clear()
        c.slices.set(tag, blocks)
      }
      if (blocks <= 0) return 0
      return blocks >= blockLength
        ? entry.size
        : Math.min(entry.size, Math.round((blocks / blockLength) * entry.size))
    }
    const meta = cachedBlobs.get(entry.blobs)
    if (!meta || meta.blocks <= 0 || meta.length <= blockOffset) return 0
    const len = Math.min(blockLength, meta.length - blockOffset)
    const tag = `${blockOffset}:${len}`
    let blocks
    if (meta.blocks >= meta.length) blocks = len
    else if (blockOffset === 0 && len >= meta.length) blocks = meta.blocks
    else blocks = meta.slices.get(tag)
    if (blocks === undefined) {
      const tmp = ctx.storage.store.get({ key: b4a.from(entry.blobs, 'hex'), active: false })
      try {
        await tmp.ready()
        blocks = await tmp.count(blockOffset, blockOffset + len)
      } finally {
        await tmp.close().catch(() => {})
      }
      if (meta.slices.size >= 512) meta.slices.clear()
      meta.slices.set(tag, blocks)
    }
    if (blocks <= 0) return 0
    return blocks >= blockLength
      ? entry.size
      : Math.min(entry.size, Math.round((blocks / blockLength) * entry.size))
  }

  const dbDir = join(storage, 'corestore', 'db')
  function dbDiskBytes() {
    try {
      let sum = 0
      for (const f of readdirSync(dbDir)) sum += statSync(join(dbDir, f)).size
      return sum
    } catch {
      return 0
    }
  }

  async function clearDownloadedSpans(core, hex, shouldStop = null) {
    if (shouldStop?.()) return false
    if (core.length > 0) await freeBlocks(core, hex, 0, core.length)
    return true
  }

  let gcQueue = Promise.resolve()
  const emptyGcResult = () => ({ beforeBytes: 0, afterBytes: 0, reclaimedBytes: 0 })

  function resolveDiscoveryKey(target) {
    if (typeof target === 'string' && HEX64.test(target)) return blobDisc(target).buf
    if (b4a.isBuffer(target) && target.byteLength === 32) return target
    if (typeof target === 'object' && target !== null) {
      if (b4a.isBuffer(target.discoveryKey)) return target.discoveryKey
      if (b4a.isBuffer(target.key)) return hypercoreCrypto.discoveryKey(target.key)
    }
    return null
  }

  // Active blob relocation (`policy: 1`) rewrites live `.blob` files (hours on TB relays, watchdog stalls on mobile).
  // Full-DB passes disable active relocation (`policy: 2`) and force bottommost compaction (`2`) on full clears so SST
  // tombstones unlink dead `.blob` files immediately without rewriting live blobs or blocking concurrent writers.
  function gcStorage({ full = false, streaming = false } = {}) {
    const run = async () => {
      if (ctx.life.closing || ctx.storage.coreStorage.closed) return emptyGcResult()
      const beforeBytes = dbDiskBytes()
      await ctx.storage.coreStorage.flush().catch(() => {})
      if (blobCopy) compactAfterCopy = true
      else if (!ctx.life.closing && !ctx.storage.coreStorage.closed) {
        await ctx.storage.coreStorage.compact({
          exclusive: false,
          blobGarbageCollectionPolicy: 2,
          bottommostLevelCompaction: full && !streaming ? 2 : 0
        })
      }
      deferBlobGarbagePass()
      const afterBytes = dbDiskBytes()
      return { beforeBytes, afterBytes, reclaimedBytes: Math.max(0, beforeBytes - afterBytes) }
    }
    const next = gcQueue.then(run, run)
    gcQueue = next.catch(emptyGcResult)
    return next
  }

  // A TV receiver copies no blobs in automatic compactions (src/node/storage.js), so a clear's leftovers in partly dead
  // `.blob` files go here, never while a film streams: the copy would compete with its reads on an SD card.
  // The copy is one RocksDB job of minutes on an SD card, so it has its own lane, never `gcQueue`: a clear meanwhile
  // (a cast starting on a full disk) skips its compaction, which RocksDB would hold behind the copy, and one runs after.
  // `now` is Clear Cache, which a phone runs too. The copy is one RocksDB call, a suspend waits for it, and the host
  // gives a suspending app 5 s, so a phone copies at most SUSPENDABLE_COPY_BYTES of saved media; the dead space it
  // leaves shows in the storage breakdown.
  const SUSPENDABLE_COPY_BYTES = 256 * 1024 * 1024
  let blobCopy = null
  let compactAfterCopy = false
  function reclaimBlobGarbage({ now = false } = {}) {
    if (
      !(now || ctx.storage.copiesBlobGarbage) ||
      !ctx.storage.reclaimBlobGarbage ||
      ctx.life.closing ||
      allStreamingHexes().size > 0 ||
      pairingActive()
    ) {
      return Promise.resolve()
    }
    const maxCopyBytes =
      isWorklet && ctx.opts.suspendable !== false ? SUSPENDABLE_COPY_BYTES : Infinity
    blobCopy ||= ctx.storage
      .reclaimBlobGarbage({ maxCopyBytes })
      .catch((err) => {
        logger.warn('blob garbage pass failed:', err?.message || err)
      })
      .finally(() => {
        blobCopy = null
        if (!compactAfterCopy) return
        compactAfterCopy = false
        gcStorage().catch(() => {})
      })
    return blobCopy
  }

  async function reclaimDeadBlobSpace() {
    const beforeBytes = dbDiskBytes()
    await reclaimBlobGarbage({ now: true })
    return Math.max(0, beforeBytes - dbDiskBytes())
  }

  // A clear only asks for the copy, so a clear someone waits on frees the wholly dead files and returns; the copy
  // runs after a quiet minute.
  const BLOB_GARBAGE_IDLE_MS = 60_000
  let blobGarbageTimer = null
  function deferBlobGarbagePass() {
    if (!ctx.storage.copiesBlobGarbage || blobGarbageTimer || ctx.life.closing) return
    blobGarbageTimer = setTimeout(() => {
      blobGarbageTimer = null
      if (allStreamingHexes().size > 0 || pairingActive()) return deferBlobGarbagePass()
      reclaimBlobGarbage()
    }, BLOB_GARBAGE_IDLE_MS)
    blobGarbageTimer.unref?.()
  }

  // No copy starts while a TV pairs: linking reopens the node, and RocksDB closes only once a running copy ends. The
  // TV pauses its link watchdog during that reopen (TvFirstRunState.kt finalizeCandidateLink), so a copy that is already
  // running makes the link slower but never fails it.
  function pairingActive() {
    const st = ctx.pairing?.status()
    return Boolean(st?.active || st?.joining || st?.accepting)
  }

  // Targeted RocksDB range compaction for a single cleared core/block span: forces BlobDB GC strictly
  // across the cleared key range so reclaimed `.blob` space is freed without rewriting unrelated live blobs.
  function compactClearedRange(coreHandle, startBlock = 0, endBlock = null, opts = {}) {
    const run = async () => {
      const cs = ctx.storage.coreStorage
      if (ctx.life.closing || cs.closed || typeof cs.db?.compactRange !== 'function') {
        return emptyGcResult()
      }
      let dataPointer = Number.isInteger(opts?.dataPointer) ? opts.dataPointer : null
      if (dataPointer === null) {
        const discKey = resolveDiscoveryKey(coreHandle)
        if (!discKey) return emptyGcResult()
        const info = await cs
          .getInfo(discKey, { auth: false, head: false, hints: false })
          .catch(() => null)
        dataPointer = Number.isInteger(info?.core?.dataPointer) ? info.core.dataPointer : null
      }
      if (dataPointer === null || dataPointer < 0) return emptyGcResult()
      const encoder = storageKeys.core
      const hasBlockSpan =
        Number.isInteger(startBlock) &&
        Number.isInteger(endBlock) &&
        startBlock >= 0 &&
        endBlock > startBlock
      const startKey = b4a.from(
        hasBlockSpan ? encoder.block(dataPointer, startBlock) : encoder.data(dataPointer)
      )
      const endKey = b4a.from(
        hasBlockSpan ? encoder.block(dataPointer, endBlock) : encoder.data(dataPointer + 1)
      )
      const beforeBytes = dbDiskBytes()
      await cs.flush().catch(() => {})
      if (blobCopy) compactAfterCopy = true
      else if (!ctx.life.closing && !cs.closed) {
        const hasLocalBlobs = ownedBlobs.size > 0 || blobSlots.some((s) => localBlocks(s.core) > 0)
        await cs.db.compactRange(
          startKey,
          endKey,
          hasLocalBlobs
            ? {
                exclusive: false,
                blobGarbageCollectionPolicy: 2,
                bottommostLevelCompaction: 2
              }
            : {
                exclusive: false,
                blobGarbageCollectionPolicy: 1,
                blobGarbageCollectionAgeCutoff: 0,
                bottommostLevelCompaction: 2
              }
        )
      }
      deferBlobGarbagePass()
      const afterBytes = dbDiskBytes()
      return { beforeBytes, afterBytes, reclaimedBytes: Math.max(0, beforeBytes - afterBytes) }
    }
    const next = gcQueue.then(run, run)
    gcQueue = next.catch(emptyGcResult)
    return next
  }

  async function hasLiveBlobReference(blobsHex, blockOffset = null) {
    const matchOp = (op) =>
      op?.type === 'announce' &&
      op.blobs === blobsHex &&
      (blockOffset === null || op.blob?.blockOffset === blockOffset)
    await ctx.channel.channel.update()
    for await (const n of ctx.channel.channel.view.createReadStream()) {
      const k = b4a.toString(n.key)
      if (isSystemViewKey(k)) continue
      if (matchOp(decodeOp(n.value))) return true
    }
    for (const item of ctx.catalog.ephemeralWatches.values()) {
      if (matchOp(item.entry)) return true
    }
    return false
  }

  async function hasRemoteChannelWriters() {
    const writers = await ctx.channel.listWriters?.().catch((err) => {
      logger.debug('blobs listWriters failed:', err?.message || err)
      return null
    })
    if (!Array.isArray(writers)) return true
    return writers.some((w) => !w.self)
  }

  async function gcUnreferencedSlotBlob(entry) {
    if (!entry?.blobs || !entry?.blob) return
    let clearedRange = null
    await withCacheGate(entry.blobs, async () => {
      if (ctx.life.closing) return
      if (ownedBlobs.has(entry.blobs) && !slotSet.has(entry.blobs)) {
        if (await hasLiveBlobReference(entry.blobs, null)) return
        // Multi-writer channels can receive replicated announcements from remote writers independently;
        // defer physical purge unless this node is the sole writer serialized by the local gate.
        if (await hasRemoteChannelWriters()) return
        for (const [tag, ranges] of warmRanges) {
          if (tag.startsWith(`${entry.blobs}:`)) {
            for (const r of ranges) r.destroy()
            warmRanges.delete(tag)
            warmFull.delete(tag)
          }
        }
        const blobsKey = b4a.from(entry.blobs, 'hex')
        let dataPointer = null
        const purged = await ctx.replication.withCoreHeld(blobsKey, async () => {
          const openSession = blobCores.get(entry.blobs)
          blobCores.delete(entry.blobs)
          if (openSession) await openSession.close().catch(() => {})
          if (ctx.life.closing || (await hasLiveBlobReference(entry.blobs, null))) return false
          const prePurge = await lookupCoreInfo(entry.blobs)
          if (Number.isInteger(prePurge?.core?.dataPointer)) dataPointer = prePurge.core.dataPointer
          ctx.net.leaveContent(entry.blobs)
          retiredOwned.add(entry.blobs)
          await dropOwned(entry.blobs)
          const victim = ctx.storage.store.get({
            key: blobsKey,
            active: false,
            createIfMissing: false
          })
          try {
            await victim.ready()
            await victim.purge()
          } catch (err) {
            if (err?.code !== 'STORAGE_EMPTY') throw err
          } finally {
            await victim.close().catch(() => {})
          }
          return true
        })
        if (!purged) return
        const beaconDisc = await ctx.storage.coreStorage
          .getAlias({
            name: `hiverelay-beacon-${entry.blobs.slice(0, 16)}`,
            namespace: ctx.storage.store.ns
          })
          .catch(() => null)
        if (beaconDisc)
          await ctx.storage.store
            .purge({ discoveryKey: beaconDisc }, { force: true })
            .catch(() => {})
        clearedRange = { hex: entry.blobs, startBlock: 0, endBlock: null, dataPointer }
        return
      }
      const slot = blobSlots.find((s) => s.key === entry.blobs)
      if (!slot || !(entry.blob.blockLength > 0)) return
      if (await hasLiveBlobReference(entry.blobs, entry.blob.blockOffset)) return
      if (await hasRemoteChannelWriters()) return
      const end = Math.min(slot.core.length, entry.blob.blockOffset + entry.blob.blockLength)
      if (end > entry.blob.blockOffset) {
        await freeBlocks(slot.core, entry.blobs, entry.blob.blockOffset, end)
        clearedRange = { hex: entry.blobs, startBlock: entry.blob.blockOffset, endBlock: end }
      }
    })
    if (!clearedRange) return
    if (clearedRange.dataPointer === null && clearedRange.endBlock === null) {
      await gcStorage({ full: false })
      return
    }
    await compactClearedRange(clearedRange.hex, clearedRange.startBlock, clearedRange.endBlock, {
      dataPointer: clearedRange.dataPointer
    })
  }

  // Drains spent blocks behind the playhead so tiny TV disks swallow 100 GB remuxes without choking on ENOSPC.
  // `playheadByte` is the earliest position the player is reading within the blob; the caller (the TV receiver)
  // knows it. It clears the spent stretch in 32 MiB steps (a single movie-sized clear gags the playback session
  // mutex), oldest first, up to `maxBytes` per call, then reclaims the space once. Where the last call stopped is
  // remembered, so a pass over a 77 GB film doesn't count its way up from the first block every time; one count
  // checks that nothing below it was downloaded again.
  const evictedTo = new WeakMap()
  async function evictBehind(
    blobsHex,
    blob,
    { playheadByte = 0, keepBehindBytes = 64 * 1024 * 1024, maxBytes = Infinity } = {}
  ) {
    if (
      !blobsHex ||
      !blob ||
      blob.blockLength <= 16 ||
      ctx.life.closing ||
      isOwnedBlob(blobsHex) ||
      isHeld(blobsHex) ||
      pendingKeep.has(blobsHex)
    ) {
      return 0
    }
    const bs = Math.max(65536, Math.round((blob.byteLength || BLOB_BLOCK_SIZE) / blob.blockLength))
    const playhead = blob.blockOffset + Math.floor(Math.max(0, playheadByte) / bs)
    const keepBlocks = Math.max(16, Math.ceil(keepBehindBytes / bs))
    const headGuard = blob.blockOffset + Math.max(8, Math.ceil((4 * 1024 * 1024) / bs))
    const tailGuard =
      blob.blockOffset + blob.blockLength - Math.max(4, Math.ceil((2 * 1024 * 1024) / bs))
    const maxBlocks = Math.max(1, Math.floor((32 * 1024 * 1024) / bs))
    const cleared = await withCacheGate(blobsHex, async () => {
      const core = blobCores.get(blobsHex)
      if (
        ctx.life.closing ||
        !core?.opened ||
        core.closed ||
        core.closing ||
        ownWritable(core, blobsHex) ||
        isOwnedBlob(blobsHex) ||
        isHeld(blobsHex) ||
        pendingKeep.has(blobsHex)
      ) {
        return 0
      }
      const clearTo = Math.min(tailGuard, core.length, playhead - keepBlocks)
      if (clearTo <= headGuard) return 0
      const hint = Math.min(clearTo, Math.max(headGuard, evictedTo.get(core) || headGuard))
      let start = hint > headGuard && (await core.count(headGuard, hint)) > 0 ? headGuard : hint
      let nCleared = 0
      let firstCleared = -1
      let lastCleared = 0
      clearingHex.add(blobsHex)
      try {
        for (
          ;
          start < clearTo && !ctx.life.closing && nCleared * bs < maxBytes;
          start += maxBlocks
        ) {
          if (
            core.closed ||
            core.closing ||
            isOwnedBlob(blobsHex) ||
            isHeld(blobsHex) ||
            pendingKeep.has(blobsHex)
          ) {
            break
          }
          const end = Math.min(clearTo, start + maxBlocks)
          const n = await core.count(start, end)
          if (n === 0) continue
          if (
            core.closed ||
            core.closing ||
            isOwnedBlob(blobsHex) ||
            isHeld(blobsHex) ||
            pendingKeep.has(blobsHex)
          ) {
            break
          }
          await freeBlocks(core, blobsHex, start, end)
          if (firstCleared < 0) firstCleared = start
          lastCleared = end
          nCleared += n
        }
      } finally {
        clearingHex.delete(blobsHex)
      }
      evictedTo.set(core, Math.min(start, clearTo))
      if (nCleared === 0) return null
      return { nCleared, firstCleared, lastCleared }
    })
    if (!cleared || cleared.nCleared === 0) return 0
    return (await compactClearedRange(blobsHex, cleared.firstCleared, cleared.lastCleared))
      .reclaimedBytes
  }

  function isBlobActive(hex) {
    if (allStreamingHexes().has(hex)) return true
    for (const tag of warmRanges.keys()) {
      if (tag.startsWith(`${hex}:`)) return true
    }
    const open = blobCores.get(hex)
    if (open?.peers?.some((p) => p.inflight > 0)) return true
    return false
  }

  // One cached per-video core: drop any open session, clear its whole range,
  // and keep the ledger honest. Shared by `clearCache(null)` and the ceiling so
  // both evict through exactly one body.
  async function clearBlobHex(
    hex,
    { checkActive = false, keepBlobsHex = null, maxTouchSeq = 0 } = {}
  ) {
    if (
      !hex ||
      ctx.life.closing ||
      !cacheCandidate(hex) ||
      pendingKeep.has(hex) ||
      hex === keepBlobsHex
    ) {
      return 0
    }
    return withCacheGate(hex, async () => {
      if (
        ctx.life.closing ||
        ctx.storage.coreStorage.closed ||
        !cacheCandidate(hex) ||
        pendingKeep.has(hex) ||
        hex === keepBlobsHex
      ) {
        return 0
      }
      if (maxTouchSeq && (lastTouchedSeq.get(hex) || 0) > maxTouchSeq) return 0
      if (checkActive && isBlobActive(hex)) return 0
      if (slotSet.has(hex)) return clearSlotReplay(hex)
      if (blobCores.has(hex)) {
        const openCore = blobCores.get(hex)
        blobCores.delete(hex)
        await openCore.close().catch(() => {})
      }
      if (
        ctx.life.closing ||
        isOwnedBlob(hex) ||
        isHeld(hex) ||
        pendingKeep.has(hex) ||
        (maxTouchSeq && (lastTouchedSeq.get(hex) || 0) > maxTouchSeq) ||
        (checkActive && isBlobActive(hex))
      ) {
        return 0
      }
      {
        const info = await lookupCoreInfo(hex)
        if (info === undefined) return 0
        if (info === null) {
          pruneStaleCacheEntry(hex)
          return 0
        }
        if (
          Number(info.core?.version ?? 0) >= ctx.storage.coreStorage.version &&
          (!info.head || Number(info.head.length || 0) === 0)
        ) {
          pruneStaleCacheEntry(hex)
          return 0
        }
      }
      const core = ctx.storage.store.get({
        key: b4a.from(hex, 'hex'),
        active: false,
        createIfMissing: false
      })
      let clearedBytes = 0
      try {
        if (!core.opened) await core.ready()
        if (ownWritable(core, hex) || isOwnedBlob(hex) || isHeld(hex) || pendingKeep.has(hex)) {
          return 0
        }
        if (core.length === 0) {
          pruneStaleCacheEntry(hex)
          return 0
        }
        const blocks = await core.count(0, core.length)
        if (ctx.life.closing || isOwnedBlob(hex) || isHeld(hex) || pendingKeep.has(hex)) return 0
        if (blocks > 0) {
          clearedBytes = Math.min(
            core.byteLength,
            Math.round((blocks / core.length) * core.byteLength)
          )
          clearingHex.add(hex)
          try {
            const didClear = await clearDownloadedSpans(
              core,
              hex,
              () => ctx.life.closing || isOwnedBlob(hex) || isHeld(hex) || pendingKeep.has(hex)
            )
            if (!didClear) return 0
          } finally {
            clearingHex.delete(hex)
          }
        }
        recordCached(hex, core.length, core.byteLength, 0)
        if (!isHeld(hex) && !pendingKeep.has(hex) && lastUsedAt.delete(hex)) scheduleLruFlush()
        return clearedBytes
      } catch (err) {
        if (err?.code === 'STORAGE_EMPTY') {
          pruneStaleCacheEntry(hex)
          return 0
        }
        throw err
      } finally {
        await core.close().catch(() => {})
      }
    })
  }

  // The one estimate the ceiling and `status()` share: open cores through their
  // block counter, closed ones through the ledger, both normalised by length
  // because Hypercore never shrinks `byteLength` when blocks are cleared.
  function slotCacheBytes() {
    let total = 0
    for (const hex of slotSet) total += slotReplayBytes(hex)
    return total
  }
  function cachedTotalBytes(slotCache = slotCacheBytes()) {
    let total = slotCache
    for (const [k, c] of blobCores) {
      if (isOwnedBlob(k) || isHeld(k) || !c.opened || c.length <= 0 || c.byteLength <= 0) continue
      ensureBlockCounter(c, k)
      const blocks = localBlocks(c)
      recordCached(k, c.length, c.byteLength, blocks, blockCounts.get(c)?.slices)
      if (blocks > 0)
        total += Math.min(coreByteLen(c), Math.round((blocks / c.length) * coreByteLen(c)))
    }
    for (const [k, meta] of cachedBlobs) {
      if (
        blobCores.has(k) ||
        isOwnedBlob(k) ||
        isHeld(k) ||
        meta.blocks <= 0 ||
        meta.length <= 0 ||
        meta.byteLength <= 0
      )
        continue
      total += Math.min(meta.byteLength, Math.round((meta.blocks / meta.length) * meta.byteLength))
    }
    return total
  }

  function scheduleCeiling(opts = {}) {
    if (ctx.life.closing) return
    if (!(cacheMaxBytes > 0) && pinJobs.size === 0) return
    if (ceilingTimer) return
    ceilingTimer = setTimeout(() => {
      ceilingTimer = null
      enforceCacheCeiling(opts).catch(() => {})
    }, 2000)
    ceilingTimer.unref?.()
  }

  async function enforceCacheCeiling({ keepHex = null } = {}) {
    if (ceilingPass) return ceilingPass
    ceilingPass = (async () => {
      await hydrateCachedLru().catch((err) => {
        logger.warn('blobs LRU hydration failed:', err?.message || err)
      })
      await adoptOrphanCores().catch((err) => {
        logger.warn('blobs orphan adoption failed:', err?.message || err)
      })
      const budget = cacheMaxBytes
      await settleSlotCounts()
      let total = cachedTotalBytes()
      // The contribution is a promise to the user, but the filesystem has the final say: never fill the disk even
      // when the budget is larger (or unlimited), and give space back to downloads when they need it.
      const spare = cacheFloorBytes()
      const diskLimit = Number.isFinite(spare) ? Math.max(0, total + spare) : Infinity
      const limit = budget > 0 ? Math.min(budget, diskLimit) : diskLimit
      if (total <= limit) return { evicted: 0, cachedBytes: total }
      // Evict to 90 % of the budget: without hysteresis one film's trickle
      // would trigger a pass every couple of seconds.
      const target = Math.floor(limit * 0.9)
      const progress = allStreamProgress()
      const streaming = allStreamingHexes()
      // The film being watched is the freshest one we served. If the caller did
      // not name it, recency is the only honest signal, and a film that has
      // actually been read must never be cleared from the head mid-playback.
      const freshest = [...lastUsedAt.entries()]
        .filter(([hex]) => blobCores.has(hex))
        .sort((a, b) => b[1] - a[1])[0]?.[0]
      // An explicit keepHex comes from playback start and is protected
      // outright; without one, only an open, recently-served film is protected
      // so a growth pass mid-playback cannot clear it while cold-boot idle cores
      // remain eligible for ceiling eviction.
      const recent = freshest && Date.now() - (lastUsedAt.get(freshest) || 0) < 10 * 60 * 1000
      const playing = keepHex || (recent ? freshest : null)
      const victims = [...new Set([...blobCores.keys(), ...cachedBlobs.keys()])]
        .filter((hex) => hex && cacheCandidate(hex) && hex !== playing && !streaming.has(hex))
        .filter((hex) => {
          for (const tag of warmRanges.keys()) if (tag.startsWith(`${hex}:`)) return false
          const open = blobCores.get(hex)
          if (open?.peers?.some((p) => p.inflight > 0)) return false
          return true
        })
        .sort((a, b) => (lastUsedAt.get(a) || 0) - (lastUsedAt.get(b) || 0))
      const passTouchSeq = touchSeq
      let evicted = 0
      const evictedHexes = []
      for (const hex of victims) {
        if (total <= target || ctx.life.closing) break
        const freed = await clearBlobHex(hex, {
          checkActive: true,
          keepBlobsHex: playing,
          maxTouchSeq: passTouchSeq
        }).catch(() => 0)
        if (freed > 0) {
          evicted += freed
          evictedHexes.push(hex)
          total = Math.max(0, total - freed)
          if (!slotSet.has(hex)) ctx.net.leaveContent(hex)
        }
      }
      // One film can be larger than the whole budget. Keep a window around its
      // playhead — the part the viewer can still rewind into — and drop the
      // rest behind it, instead of clearing a film mid-playback.
      if (total > target && playing && !isOwnedBlob(playing) && !isHeld(playing)) {
        const core = blobCores.get(playing)
        if (core?.opened && core.length > 16) {
          const keepBehind = Math.min(
            64 * 1024 * 1024,
            Math.max(8 * 1024 * 1024, Math.floor(budget / 8))
          )
          const beforeTrim = total
          await evictBehind(
            playing,
            { blockOffset: 0, blockLength: core.length, byteLength: core.byteLength },
            {
              playheadByte: progress.get(playing) || 0,
              keepBehindBytes: keepBehind,
              maxBytes: Math.max(0, total - target)
            }
          ).catch(() => 0)
          total = cachedTotalBytes()
          evicted += Math.max(0, beforeTrim - total)
        }
      }
      if (evicted > 0) {
        if (ceilingTimer) {
          clearTimeout(ceilingTimer)
          ceilingTimer = null
        }
        for (const hex of evictedHexes) {
          await compactClearedRange(hex).catch(() => {})
        }
        ctx.update()
      }
      return { evicted, cachedBytes: total }
    })().finally(() => {
      ceilingPass = null
    })
    return ceilingPass
  }

  function setCacheMaxBytes(bytes) {
    const next = Math.max(0, Math.floor(Number(bytes) || 0))
    cacheMaxBytes = next
    cacheGrowth = 0
    clearTimeout(cacheBootTimer)
    cacheBootTimer = null
    if (next > 0 && !ctx.life.closing) {
      // The first pass must see blocks that survived a restart: the ledger is
      // only whole after the catalog has been walked once.
      cacheBootTimer = setTimeout(() => {
        cacheBootTimer = null
        if (ctx.life.closing) return
        Promise.allSettled([ctx.catalog?.search?.(''), hydrateCachedLru()]).finally(() =>
          scheduleCeiling()
        )
      }, 5000)
      cacheBootTimer.unref?.()
    }
    return cacheMaxBytes
  }

  async function clearCache(key = null, { keepBlobsHex = null, copyBlobs = true } = {}) {
    if (key) {
      const entry = await ctx.catalog.findEntry(key)
      if (!entry?.blobs || !entry?.blob || !cacheCandidate(entry.blobs))
        return { clearedBytes: 0, reclaimedBytes: 0 }
      const cancelWarm = () => {
        const tag = `${entry.blobs}:${entry.blob.blockOffset}`
        if (warmRanges.has(tag)) {
          for (const r of warmRanges.get(tag)) r.destroy()
          warmRanges.delete(tag)
          warmFull.delete(tag)
        }
      }
      if (slotSet.has(entry.blobs)) {
        const clearedBytes = await withCacheGate(entry.blobs, () => {
          // Wait for an earlier warm to finish registering its ranges.
          cancelWarm()
          return clearSlotReplay(entry.blobs, entry.blob)
        })
        return { clearedBytes, reclaimedBytes: 0 }
      }
      await abortAllStreams(entry.blobs)
      cancelWarm()
      let clearedRange = null
      const clearedBytes = await withCacheGate(entry.blobs, async () => {
        if (
          ctx.life.closing ||
          ctx.storage.coreStorage.closed ||
          isOwnedBlob(entry.blobs) ||
          isHeld(entry.blobs) ||
          pendingKeep.has(entry.blobs)
        ) {
          return 0
        }
        if (blobCores.has(entry.blobs)) {
          const openCore = blobCores.get(entry.blobs)
          blobCores.delete(entry.blobs)
          await openCore.close().catch((err) => {
            logger.debug('blobs clear openCore close failed:', err?.message || err)
          })
        }
        if (
          ctx.life.closing ||
          isOwnedBlob(entry.blobs) ||
          isHeld(entry.blobs) ||
          pendingKeep.has(entry.blobs)
        ) {
          return 0
        }
        {
          const info = await lookupCoreInfo(entry.blobs)
          if (info === undefined) return 0
          if (info === null) {
            pruneStaleCacheEntry(entry.blobs)
            return 0
          }
          if (
            Number(info.core?.version ?? 0) >= ctx.storage.coreStorage.version &&
            (!info.head || Number(info.head.length || 0) === 0)
          ) {
            pruneStaleCacheEntry(entry.blobs)
            return 0
          }
        }
        const core = ctx.storage.store.get({
          key: b4a.from(entry.blobs, 'hex'),
          active: false,
          createIfMissing: false
        })
        try {
          if (!core.opened) await core.ready()
          if (
            ownWritable(core, entry.blobs) ||
            isOwnedBlob(entry.blobs) ||
            isHeld(entry.blobs) ||
            pendingKeep.has(entry.blobs)
          ) {
            return 0
          }
          const bytes = await entryCachedBytes(core, entry)
          if (
            bytes > 0 &&
            !ctx.life.closing &&
            !isOwnedBlob(entry.blobs) &&
            !isHeld(entry.blobs) &&
            !pendingKeep.has(entry.blobs) &&
            entry.blob.blockLength > 0 &&
            core.length > entry.blob.blockOffset
          ) {
            const startBlock = entry.blob.blockOffset
            const endBlock = Math.min(core.length, startBlock + entry.blob.blockLength)
            clearingHex.add(entry.blobs)
            try {
              await freeBlocks(core, entry.blobs, startBlock, endBlock)
            } finally {
              clearingHex.delete(entry.blobs)
            }
            clearedRange = { startBlock, endBlock }
            const rem = core.length > 0 ? await core.count(0, core.length) : 0
            recordCached(entry.blobs, core.length, core.byteLength, rem)
            return bytes
          }
          return 0
        } catch (err) {
          if (err?.code === 'STORAGE_EMPTY') {
            pruneStaleCacheEntry(entry.blobs)
            return 0
          }
          throw err
        } finally {
          await core.close().catch((err) => {
            logger.debug('blobs clear core close failed:', err?.message || err)
          })
        }
      })
      let reclaimedBytes = 0
      if (clearedBytes > 0) {
        reclaimedBytes = (
          await compactClearedRange(
            entry.blobs,
            clearedRange?.startBlock ?? 0,
            clearedRange?.endBlock ?? null
          )
        ).reclaimedBytes
        ctx.update()
      }
      return { clearedBytes, reclaimedBytes }
    }
    // Slot readers are checked against the exact cleared block ranges below.
    await abortAllStreams(null, { exceptHex: keepBlobsHex, exceptSlots: slotSet })
    for (const [tag, ranges] of warmRanges) {
      if (keepBlobsHex && tag.startsWith(`${keepBlobsHex}:`)) continue
      for (const r of ranges) r.destroy()
      warmRanges.delete(tag)
      warmFull.delete(tag)
    }
    await ctx.catalog?.search?.('').catch(() => {})
    await hydrateCachedLru().catch((err) => {
      logger.warn('blobs LRU hydration failed:', err?.message || err)
    })
    await adoptOrphanCores({ force: true }).catch((err) => {
      logger.warn('blobs orphan adoption failed:', err?.message || err)
    })
    let clearedBytes = 0
    const allCachedHex = [
      ...new Set([...blobCores.keys(), ...cachedBlobs.keys(), ...lastUsedAt.keys()])
    ]
    for (const hex of allCachedHex) {
      if (hex === keepBlobsHex) continue
      clearedBytes += await clearBlobHex(hex).catch(() => 0)
    }
    const { reclaimedBytes } = await gcStorage({ full: true })
    // The compaction frees only wholly dead `.blob` files. A file that also holds saved media keeps its dead bytes
    // until its live blobs are copied out: 213 MB of a Pixel 5a's 268 MB file, 846 MB on a Pixel 9. A cast on a
    // nearly full disk waits on its clear and has no room for the copy, so it passes `copyBlobs: false`.
    const copiedOut = copyBlobs ? await reclaimDeadBlobSpace() : 0
    // Local-db writes pin the WAL files after them until that column family flushes.
    await ctx.localDb?.flush?.().catch((err) => {
      logger.debug('blobs clear local-db flush failed:', err?.message || err)
    })
    const logBytes =
      pruneInfoLogs(dbDir, { keep: 0 }) +
      pruneInfoLogs(join(storage, 'account-store', 'db'), { keep: 0 })
    const metaReclaimed = (ctx.meta?.clearCaches?.() || 0) + purgeCacheStores(storage)
    ctx.update()
    return { clearedBytes, reclaimedBytes: reclaimedBytes + copiedOut + logBytes + metaReclaimed }
  }

  // Remove all saved media, on this device only: every pin and kept copy goes back to the cache, then Clear Cache
  // frees it. The library is not touched (no channel op), so each entry stays listed everywhere and fetches again on
  // play. Files this channel published are kept: this device may hold their only copy, so a file is freed only when
  // the user ticked (`include`) every entry that plays from it. The unticked ones come back as `onlyCopy`; a ticked
  // one whose file another unticked entry also plays from is kept and comes back in `shared` with those titles.
  //
  // Each file is decided under its gate, the one every local announce crosses before admission:
  // the entries that play from it are read and the blocks freed in one critical section, so an
  // entry announced meanwhile is seen and keeps the file. A file is freed only on a complete scan of the channel with
  // no announce of it pending, under a gate it got within REMOVE_GATE_WAIT_MS; otherwise it is kept, and its ticked
  // entries come back in `unconfirmed` (kept: could not confirm). See the rule above withAnnounceGate.
  async function removeSavedMedia({ include = [] } = {}) {
    const ticked = new Set(include)
    for (const key of [...pins.keys()]) await pin(key, false)
    for (const hex of [...kept]) await keepCopy(hex, false)
    const onlyCopy = []
    const shared = []
    const unconfirmed = []
    let released = 0
    // `gated` is false for a file whose gate stayed busy (rule 1): it is decided as on an unconfirmed scan.
    const decide = async (hex, gated) => {
      if (!ownedBlobs.has(hex) || ctx.life.closing) return 0
      const scanned = gated && (await ctx.channel.refreshPrimaryCache({ confirm: true }))
      const rows = await ctx.catalog.entriesOfBlob(hex)
      if (rows.length === 0) return 0
      const unticked = rows.filter((r) => !ticked.has(r.key))
      if (unticked.length === 0) {
        if (scanned && !queuedAnnounces.has(hex) && !isHeld(hex)) return releaseOwnedLocked(hex)
        for (const r of rows) unconfirmed.push({ key: r.key, title: r.title, bytes: r.size || 0 })
        return 0
      }
      for (const r of unticked) onlyCopy.push({ key: r.key, title: r.title, bytes: r.size || 0 })
      for (const r of rows) {
        if (!ticked.has(r.key)) continue
        shared.push({
          key: r.key,
          title: r.title,
          bytes: r.size || 0,
          sharedWith: unticked.map((k) => k.title)
        })
      }
      return 0
    }
    const busy = Symbol('busy')
    for (const hex of [...ownedBlobs.keys()]) {
      if (slotSet.has(hex)) continue
      const out = await withHexGateWithin(hex, REMOVE_GATE_WAIT_MS, () => decide(hex, true), busy)
      released += out === busy ? await decide(hex, false) : out
    }
    // Old installations stored several videos in one signed core. Never release the slot itself.
    for (const { key: hex, core } of blobSlots) {
      if (!core.length) continue
      const decideSlot = async (gated) => {
        const scanned = gated && (await ctx.channel.refreshPrimaryCache({ confirm: true }))
        const rows = await ctx.catalog.entriesOfBlob(hex)
        const copy = ({ key, title, size }) => ({ key, title, bytes: size })
        // Check the signed byte boundaries before trusting channel-supplied block coordinates.
        const boundary = async (byte, block) => {
          if (byte === core.byteLength) return block === core.length
          if (byte > core.byteLength) return false
          const at = await core.seek(byte, { wait: false })
          return at?.[0] === block && at[1] === 0
        }
        const ranges = []
        for (const row of rows) {
          const { blockOffset: start, blockLength, byteOffset, byteLength } = row.blob
          const end = start + blockLength
          // Clearing a span can also discard its Merkle leaves. It no longer needs consent.
          if (end <= core.length && !(await core.count(start, end))) continue
          if (
            end > core.length ||
            row.size !== byteLength ||
            !(await boundary(byteOffset, start)) ||
            !(await boundary(byteOffset + byteLength, end))
          ) {
            unconfirmed.push(...rows.map(copy))
            return 0
          }
          ranges.push({ start, end, row })
        }
        ranges.sort((a, b) => a.start - b.start)
        let bytes = 0
        for (let i = 0; i < ranges.length;) {
          // A cut may start in the middle of another film. Decide the overlapping group once.
          const { start } = ranges[i]
          let end = ranges[i].end
          const group = [ranges[i++].row]
          let byteEnd = group[0].blob.byteOffset + group[0].size
          while (i < ranges.length && ranges[i].start < end) {
            end = Math.max(end, ranges[i].end)
            const row = ranges[i++].row
            byteEnd = Math.max(byteEnd, row.blob.byteOffset + row.size)
            group.push(row)
          }
          const kept = group.filter((r) => !ticked.has(r.key))
          if (kept.length) {
            onlyCopy.push(...kept.map(copy))
            for (const row of group)
              if (ticked.has(row.key))
                shared.push({ ...copy(row), sharedWith: kept.map((r) => r.title) })
            continue
          }
          let count = 0
          if ((await core.count(start, end)) === end - start) {
            count = byteEnd - group[0].blob.byteOffset
          } else {
            for (let block = start; block < end; block++)
              count += (await core.get(block, { wait: false }))?.byteLength || 0
          }
          if (!scanned || queuedAnnounces.has(hex) || isHeld(hex) || ctx.life.closing) {
            unconfirmed.push(...group.map(copy))
            continue
          }
          await abortAllStreams(hex, { startBlock: start, endBlock: end })
          if (queuedAnnounces.has(hex) || isHeld(hex) || ctx.life.closing) {
            unconfirmed.push(...group.map(copy))
            continue
          }
          updateReleasedSlot(hex, start, end, group)
          try {
            await freeBlocks(core, hex, start, end)
          } finally {
            ownedFrees.set(hex, (ownedFrees.get(hex) || 0) + 1)
          }
          bytes += count
        }
        return bytes
      }
      const out = await withHexGateWithin(hex, REMOVE_GATE_WAIT_MS, () => decideSlot(true), busy)
      released += out === busy ? await decideSlot(false) : out
    }
    const { clearedBytes, reclaimedBytes } = await clearCache(null)
    return { onlyCopy, shared, unconfirmed, clearedBytes: clearedBytes + released, reclaimedBytes }
  }

  // Frees this device's blocks of a file it published, and stops treating the file as held here, so a play finds
  // the peers that hold it. The core keeps its length and key, so peers' copies still verify, and the entry plays
  // again from them. The caller holds the file's gate.
  async function releaseOwnedLocked(hex) {
    const meta = ownedBlobs.get(hex)
    setReleased(hex, true)
    await dropOwned(hex)
    const c = ctx.storage.store.get({ key: b4a.from(hex, 'hex'), active: false })
    try {
      await c.ready()
      if (c.length > 0) await freeBlocks(c, hex, 0, c.length)
    } finally {
      ownedFrees.set(hex, (ownedFrees.get(hex) || 0) + 1)
      await c.close().catch((err) => {
        logger.debug('blobs release close failed:', err?.message || err)
      })
    }
    ctx.update()
    return meta?.byteLength || 0
  }

  // The one place blocks of a blob core are freed. Freed blocks mean this device no longer holds the whole file, so
  // it stops announcing the key as complete, even when other films remain in a slot. Remove, Clear Cache,
  // eviction, slot GC, migration and mirror trims all clear through here.
  //
  // The counts every advertiser reads (catalog refresh, relay rotation, seed lists, the ledger) are recounted here from
  // what is left on disk, for every counted session of the core: the one freed may be a short-lived session while the
  // open one still counts the freed blocks, and would advertise the file as whole here again.
  async function freeBlocks(core, hex, start, end) {
    if (!(end > start)) return
    await core.clear(start, end)
    if (!ownedBlobs.has(hex)) ctx.net?.stopAnnouncing?.(hex)
    let counted = null
    for (const s of new Set([
      core,
      blobCores.get(hex),
      blobSlots.find((x) => x.key === hex)?.core
    ])) {
      if (!s || s.closed || s.closing || !blockCounts.has(s)) continue
      await syncBlockCounter(s)
      counted = s
    }
    await recountSlot(hex)
    if (counted && cachedBlobs.has(hex)) {
      const c = blockCounts.get(counted)
      recordCached(hex, counted.length, counted.byteLength, c.blocks, c.slices)
    }
  }

  // Mints a dedicated 512 KiB-piece Hypercore per video (`blockOffset: 0`) and closes the write session at rest so Corestore wakes it lazily on demand.
  // The write session is inactive: an owned core never downloads, so peers see it as an uploader from the first
  // block. Otherwise it reports "downloading" for Hypercore's 20-40 s linger after the write, and a peer whose
  // channel closes when Corestore collects the at-rest core does not reopen it.
  // A named `store` keeps a half-written core across a restart so the next attempt appends instead of re-downloading a
  // 60 GB remux; an unnamed one is one-shot (watch-dir, plugins) and is purged when its write fails. `source` may be a
  // factory: it receives the byte offset already on disk and returns the stream from there.
  async function put(meta, source, onData = null) {
    const {
      id,
      title,
      private: isPrivate = false,
      epoch: explicitEpoch = null,
      store: storeName = null,
      music = null,
      synthetic = false
    } = meta
    if (!str(id, ID)) throw new Error(`Invalid id ${id}`)
    // Checked here, not in decodeOp: replicated apply must index the same ops as older nodes do.
    if (typeof synthetic !== 'boolean') throw new Error('synthetic must be true or false')
    const wantPrivate = Boolean(isPrivate || explicitEpoch)
    let videoKey = null
    let ep = 0
    let wrappedKey
    let core = null
    try {
      if (wantPrivate) {
        if (!ctx.identity.idVault)
          throw new Error('12-word recovery vault required to encrypt private channel media')
        ep = explicitEpoch || (await ctx.channel.currentChannelEpoch())
        const idVault = ctx.identity.idVault
        if (!idVault) throw new Error('Vault locked while preparing private channel media')
        // A resumed private core must keep the key it was started with, so the job carries it across restarts.
        videoKey = meta.storeKey ? b4a.from(meta.storeKey, 'hex') : hypercoreCrypto.randomBytes(32)
        const ek = idVault.epochKey(ctx.channel.primaryKey, ep)
        try {
          wrappedKey = wrapVideoKey(videoKey, ek)
        } finally {
          b4a.fill(ek, 0)
        }
      }
      core = ctx.storage.store.get({
        name: storeName || `video:${b4a.toString(hypercoreCrypto.randomBytes(16), 'hex')}`,
        active: false,
        ...(videoKey ? { encryption: { key: videoKey } } : {})
      })
      await core.ready()
      // Appends are durable, so a named core holds every block an earlier attempt wrote; resume from there.
      // shortcut: hyperblobs commits 16-block batches, so a restart can lose the unflushed tail (at most 8 MiB).
      const start = storeName ? core.byteLength : 0
      const resumed = start > 0
      // The half on disk was written under the key the job carried; another key reads it as garbage, and two halves
      // under two keys never stitch. Only a full purge (restart) is safe here.
      if (wantPrivate && start > 0 && !meta.storeKey)
        throw Object.assign(new Error(`Cannot resume private ${id} without its key`), {
          restart: true
        })
      // Checkpointed hashing. The state covers `hashed` bytes and is only trusted when it is not ahead of the committed
      // core, so a crash mid-batch costs a short fold-in rather than a full re-read of the film.
      const sodium = meta.onHashState ? await sha256StateApi() : null
      const hstate = sodium ? b4a.alloc(sodium.crypto_hash_sha256_STATEBYTES) : null
      const hdigest = sodium ? b4a.alloc(sodium.crypto_hash_sha256_BYTES) : null
      const hash = sodium ? null : createHash('sha256')
      let hashed = 0
      let checkpoint = 0
      if (sodium) {
        const saved = meta.hashState ? b4a.from(meta.hashState, 'base64') : null
        if (
          saved &&
          saved.byteLength === hstate.byteLength &&
          meta.hashBytes > 0 &&
          meta.hashBytes <= start
        ) {
          hstate.set(saved)
          hashed = checkpoint = meta.hashBytes
        } else {
          sodium.crypto_hash_sha256_init(hstate)
        }
      }
      let size = start
      let buf = []
      let bufLen = 0
      // hyperblobs acks a batch it has not committed yet, so a snapshot taken at the hasher can sit ahead of
      // `core.byteLength`; a resume discards such a state and re-reads the film. Hold the newest snapshot until the
      // core has committed past it, so every state handed out covers bytes the core really holds.
      let pending = null
      const emitCheckpoint = () => {
        if (!pending || pending.bytes > core.byteLength) return
        const { state, bytes } = pending
        pending = null
        meta.onHashState(state, bytes)
      }
      const hasher = new Transform({
        transform(chunk, cb) {
          if (sodium) {
            sodium.crypto_hash_sha256_update(hstate, chunk)
            hashed += chunk.byteLength
            if (hashed - checkpoint >= HASH_CHECKPOINT) {
              checkpoint = hashed
              pending = { state: b4a.from(hstate), bytes: hashed }
            }
            emitCheckpoint()
          } else if (!resumed) hash.update(chunk)
          size += chunk.length
          if (onData) onData(size)
          buf.push(chunk)
          bufLen += chunk.length
          if (bufLen >= BLOB_BLOCK_SIZE) {
            const full = buf.length === 1 ? buf[0] : b4a.concat(buf, bufLen)
            let off = 0
            while (off + BLOB_BLOCK_SIZE <= full.length)
              this.push(full.subarray(off, (off += BLOB_BLOCK_SIZE)))
            buf = off < full.length ? [full.subarray(off)] : []
            bufLen = full.length - off
          }
          cb(null)
        },
        flush(cb) {
          if (bufLen > 0) this.push(bufLen === buf[0]?.length ? buf[0] : b4a.concat(buf, bufLen))
          cb(null)
        }
      })
      // Fold committed bytes the checkpoint does not cover BEFORE the tail streams in, so the state stays in byte
      // order. The fold checkpoints as it goes, so a restart during it continues from there.
      if (sodium && hashed < start) {
        // `seek` maps a byte offset to (block, offset) the way the core itself lays out its blocks; legacy cores
        // are not uniformly 512 KiB, so dividing by BLOB_BLOCK_SIZE can land in the wrong block.
        const [from, at] = await core.seek(hashed)
        let skip = at
        let remaining = start - hashed
        for await (const block of core.createReadStream({ start: from })) {
          const take = Math.max(0, Math.min(block.byteLength - skip, remaining))
          if (take > 0) sodium.crypto_hash_sha256_update(hstate, block.subarray(skip, skip + take))
          hashed += take
          remaining -= take
          skip = 0
          if (hashed - checkpoint >= HASH_CHECKPOINT) {
            checkpoint = hashed
            meta.onHashState(b4a.from(hstate), hashed)
          }
          if (remaining <= 0) break
        }
      }
      const complete =
        resumed && Number.isSafeInteger(meta.expectedSize) && start === meta.expectedSize
      const blobs = new Hyperblobs(core, { blockSize: BLOB_BLOCK_SIZE })
      // A crash between the last block and the announce leaves a complete core: finish it instead of asking the
      // source for `bytes=<size>-`, which answers 416 and would throw away the whole film.
      let writer = null
      if (!complete) {
        writer = blobs.createWriteStream()
        await pipelinePromise(
          typeof source === 'function' ? await source(start) : source,
          hasher,
          writer
        )
      }
      // The writer committed its last batch after the last chunk the hasher saw, so release the final checkpoint now.
      if (sodium) emitCheckpoint()
      // Without an exportable state the earlier prefix never crossed a hasher here, so hash the finished core once.
      if (!sodium && resumed)
        for await (const block of core.createReadStream({ start: 0 })) hash.update(block)
      if (
        Number.isSafeInteger(meta.expectedSize) &&
        meta.expectedSize >= 0 &&
        size !== meta.expectedSize
      ) {
        throw new Error(
          `Truncated transfer for ${id}: expected ${meta.expectedSize} bytes, got ${size}`
        )
      }
      let sha256
      if (sodium) {
        if (hashed !== size)
          throw new Error(`Hash is out of step for ${id}: ${hashed} of ${size} bytes`)
        sodium.crypto_hash_sha256_final(hstate, hdigest)
        sha256 = b4a.toString(hdigest, 'hex')
      } else {
        sha256 = hash.digest('hex')
      }
      const keyHex = b4a.toString(core.key, 'hex')
      // A resumed stream only reports its tail; one video per core always starts at block 0.
      const blob =
        !writer || !writer.id || (resumed && !writer.id.blockMap)
          ? { blockOffset: 0, byteOffset: 0, blockLength: core.length, byteLength: core.byteLength }
          : writer.id
      if (!(size > 0) || !(blob.blockLength > 0) || !(blob.byteLength > 0)) {
        throw new Error(`Empty media stream for ${id}`)
      }
      registerOwned(keyHex, { length: core.length, byteLength: core.byteLength })
      if (videoKey) {
        encryptedBlobs.set(keyHex, { source: ctx.channel.primaryKey, epoch: ep, wrappedKey })
        if (!ctx.identity.isVaultLocked()) unlockedVideoKeys.set(keyHex, videoKey)
        else b4a.fill(videoKey, 0)
      }
      await core.close()
      ctx.net.announceContent(keyHex)
      return {
        type: 'announce',
        id,
        title: cleanText(title, id),
        size,
        sha256,
        blobs: keyHex,
        blob,
        ...(music ? { music: cleanMusic(music) } : {}),
        ...(synthetic === true ? { synthetic: true } : {}),
        ...(videoKey ? { epoch: ep, wrappedKey } : {})
      }
    } catch (err) {
      if (videoKey) b4a.fill(videoKey, 0)
      // A restart, a dropped connection or a shutdown leaves a named core on disk for the next attempt; a source that
      // changed under us (`restart`) or a one-shot ingest is purged so it cannot sit there as a half-file.
      if (core) {
        if (storeName && !err.restart) {
          await core.close().catch(() => {})
          throw err
        }
        await core
          .ready()
          .then(() => core.purge())
          .catch(() => core.close().catch(() => {}))
      }
      throw err
    }
  }

  // Drops a job's half-written core when its job is cancelled or dead-lettered, so 60 GB never lies abandoned on disk.
  async function dropStore(name) {
    if (!name) return
    const core = ctx.storage.store.get({ name, active: false })
    try {
      await core.ready()
      await core.purge()
    } catch {
      await core.close().catch(() => {})
    }
  }

  async function publish(meta, source) {
    const op = await put(meta, source)
    await ctx.channel.append(op)
    const writerHex = b4a.toString(ctx.channel.channel.local.key, 'hex')
    return {
      ...op,
      key: `${op.id}/${writerHex}/${op.blobs}:${op.blob.blockOffset}`,
      channel: ctx.channel.primaryKey,
      streamUrl: streamUrl(op),
      magnetUrl: formatWatchUri(op)
    }
  }

  async function canAnnounce(hex) {
    if (!slotSet.has(hex)) return ownedBlobs.has(hex)
    const core = blobCores.get(hex)
    return core?.length > 0 && core.has(0, core.length)
  }

  async function publishChannel(metaOrOp, source = null) {
    const op = source
      ? await put(metaOrOp, source)
      : decodeOp(JSON.stringify({ ...metaOrOp, type: 'announce' }))
    if (!isStreamableAnnounce(op)) throw new Error('Invalid channel announce payload')
    await ctx.channel.append(op)
    if (await canAnnounce(op.blobs)) {
      ctx.net.announceContent(op.blobs)
    }
    const writerHex = b4a.toString(ctx.channel.channel.local.key, 'hex')
    return {
      ...op,
      key: `${op.id}/${writerHex}/${op.blobs}:${op.blob.blockOffset}`,
      channel: ctx.channel.primaryKey,
      streamUrl: streamUrl(op),
      magnetUrl: formatWatchUri(op)
    }
  }

  // One-shot zero-copy import of any pre-unification single-writer Hyperbee entries into the unified Channel.
  async function syncLocalChannel() {
    const legacyNs = ctx.storage.store.namespace('channel')
    const probe = legacyNs.get({ name: 'bee', active: false })
    await probe.ready()
    const legacyLen = probe.length
    await probe.close()
    await ctx.channel.channel.update()
    const existing = new Set()
    let total = 0
    for await (const n of ctx.channel.channel.view.createReadStream()) {
      const k = b4a.toString(n.key)
      if (isSystemViewKey(k)) continue
      const op = decodeOp(n.value)
      if (op?.type === 'announce') {
        existing.add(`${op.id}/${op.blobs}:${op.blob.blockOffset}`)
        total++
      }
    }
    if (legacyLen === 0) return { backfilled: 0, total }
    const legacyBee = new Hyperbee(legacyNs, { writable: false, autoUpdate: false })
    let backfilled = 0
    try {
      await legacyBee.ready()
      for await (const n of legacyBee.createReadStream({
        gte: b4a.from('entry/'),
        lt: b4a.from('entry/\xff')
      })) {
        const op = decodeOp(n.value)
        if (!op || op.type !== 'announce') continue
        const slice = `${op.id}/${op.blobs}:${op.blob.blockOffset}`
        if (!existing.has(slice)) {
          await ctx.channel.append(op)
          if (!slotSet.has(op.blobs) || (await canAnnounce(op.blobs)))
            ctx.net.announceContent(op.blobs)
          existing.add(slice)
          backfilled++
        }
      }
    } finally {
      await legacyBee.close().catch(() => {})
    }
    if (backfilled > 0) {
      await hydrateOwned()
      ctx.update()
    }
    return { backfilled, total: total + backfilled }
  }

  // Splits legacy variable-block AND multi-entry shared `blobSlots` spans into dedicated 512 KiB-piece per-video Hypercores.
  async function rechunkLegacyBlobs({
    id = null,
    foreground = false,
    onMigrate = null,
    onProgress = null,
    limit = Infinity
  } = {}) {
    const backoff = new TaskBackoff({ maxDelay: 100, ref: false })
    try {
      return await rechunkLegacyBlobsInner({
        id,
        foreground,
        onMigrate,
        onProgress,
        limit,
        backoff
      })
    } finally {
      backoff.destroy()
    }
  }

  async function rechunkLegacyBlobsInner({
    id = null,
    foreground = false,
    onMigrate = null,
    onProgress = null,
    limit = Infinity,
    backoff
  } = {}) {
    const writer = b4a.toString(ctx.channel.channel.local.key, 'hex')
    const role = await ctx.channel.localRole()
    const uniformByHash = new Map()
    const legacyGroups = new Map()
    const slotMap = new Map(blobSlots.map((s) => [s.key, s]))
    const hasAllBlocks = async (slot, blob) => {
      if (!slot || blob.blockLength <= 0) return blob.byteLength === 0
      return hasWholeBlob(slot.core, blob)
    }
    const addRef = async (op, fullKey) => {
      if (!slotMap.has(op.blobs)) {
        if (ownedBlobs.has(op.blobs) && op.blob?.blockOffset === 0 && isUniform512(op.blob)) {
          uniformByHash.set(`${op.sha256}:${op.size}`, { blobs: op.blobs, blob: op.blob })
        }
        return
      }
      const slot = slotMap.get(op.blobs)
      if (!(await hasAllBlocks(slot, op.blob))) return
      const oldTag = `${op.blobs}:${op.blob.blockOffset}`
      let g = legacyGroups.get(oldTag)
      if (!g) {
        g = { oldTag, blobs: op.blobs, blob: op.blob, sha256: op.sha256, size: op.size, ops: [] }
        legacyGroups.set(oldTag, g)
      }
      g.ops.push({ fullKey, op })
    }

    await ctx.channel.channel.update()
    for await (const n of ctx.channel.channel.view.createReadStream()) {
      const key = b4a.toString(n.key)
      if (isSystemViewKey(key)) continue
      const op = decodeOp(n.value)
      if (op?.type === 'announce' && (key.split('/')[1] === writer || role === 'owner'))
        await addRef(op, key)
    }

    const allGroups = [...legacyGroups.values()]
    const filtered = id ? allGroups.filter((g) => g.ops.some((t) => t.op.id === id)) : allGroups
    const queue = filtered.sort((a, b) => a.size - b.size)
    let migrated = 0,
      deduped = 0,
      migratedBytes = 0
    onProgress?.({
      total: queue.length,
      migrated,
      deduped,
      remaining: queue.length,
      migratedBytes,
      currentId: null,
      currentTitle: null
    })

    for (const g of queue) {
      if (ctx.life.closing || migrated >= limit) break
      const sample = g.ops[0]?.op
      onProgress?.({
        total: queue.length,
        migrated,
        deduped,
        remaining: queue.length - migrated,
        migratedBytes,
        currentId: sample.id,
        currentTitle: sample.title
      })
      const oldSlot = slotMap.get(g.blobs)
      if (!oldSlot || !(await hasAllBlocks(oldSlot, g.blob))) continue

      let target = uniformByHash.get(`${g.sha256}:${g.size}`)
      if (target && !ownedBlobs.has(target.blobs)) target = null
      if (target) {
        deduped++
      } else {
        let idx = g.blob.blockOffset
        const endIdx = g.blob.blockOffset + g.blob.blockLength
        const src = new Readable({
          read(cb) {
            if (ctx.life.closing) return cb(new Error('Node closing'))
            if (idx >= endIdx) {
              this.push(null)
              return cb(null)
            }
            const pump = () => {
              if (ctx.life.closing) return cb(new Error('Node closing'))
              ctx.status?.()
              if (!foreground && (ctx.net.downBps > 65536 || ctx.net.upBps > 65536)) {
                setTimeout(pump, 1500).unref?.()
                return
              }
              const batchEnd = Math.min(endIdx, idx + 64)
              const reqs = []
              while (idx < batchEnd) reqs.push(oldSlot.core.get(idx++, { wait: false }))
              Promise.all(reqs).then(async (blocks) => {
                if (blocks.some((b) => !b))
                  return cb(new Error('Missing local block during rechunk'))
                for (const blk of blocks) this.push(blk)
                if (!foreground && backoff.backoff()) await backoff.wait()
                setTimeout(() => cb(null), 0)
              }, cb)
            }
            pump()
          }
        })
        let lastProgressBytes = 0
        const newOp = await put({ id: sample.id, title: sample.title }, src, (bytes) => {
          if (bytes - lastProgressBytes >= BLOB_BLOCK_SIZE) {
            lastProgressBytes = bytes
            onProgress?.({
              total: queue.length,
              migrated,
              deduped,
              remaining: queue.length - migrated,
              migratedBytes: migratedBytes + bytes,
              currentId: sample.id,
              currentTitle: sample.title
            })
          }
        })
        if (newOp.sha256 !== g.sha256 || newOp.size !== g.size) {
          await dropOwned(newOp.blobs)
          ctx.net.leaveContent(newOp.blobs)
          const bad = ctx.storage.store.get({ key: b4a.from(newOp.blobs, 'hex') })
          await bad
            .ready()
            .then(() => bad.purge())
            .catch(() => bad.close().catch(() => {}))
          throw new Error(
            `SHA-256 mismatch rechunking ${sample.id}: expected ${g.sha256}, got ${newOp.sha256}`
          )
        }
        target = { blobs: newOp.blobs, blob: newOp.blob }
        uniformByHash.set(`${g.sha256}:${g.size}`, target)
      }

      await onMigrate?.(g.oldTag, target, sample)
      for (const { op } of g.ops) {
        await ctx.channel.append({ ...op, blobs: target.blobs, blob: target.blob })
      }
      for (const { fullKey } of g.ops) {
        await ctx.channel.append({ type: 'remove', key: fullKey })
      }

      const clearEnd = Math.min(oldSlot.core.length, g.blob.blockOffset + g.blob.blockLength)
      if (clearEnd > g.blob.blockOffset) {
        await freeBlocks(oldSlot.core, oldSlot.key, g.blob.blockOffset, clearEnd)
        ensureBlockCounter(oldSlot.core)
      }
      migrated++
      migratedBytes += g.size
      onProgress?.({
        total: queue.length,
        migrated,
        deduped,
        remaining: queue.length - migrated,
        migratedBytes,
        currentId: null,
        currentTitle: null
      })
    }

    if (migrated > 0) ctx.update()
    return {
      total: queue.length,
      migrated,
      deduped,
      remaining: Math.max(0, queue.length - migrated),
      migratedBytes
    }
  }

  const blobWindowBytes = ctx.storage.isMobileWorklet ? 96 * 1024 * 1024 : 256 * 1024 * 1024

  async function hasBlobLocally(core, blob) {
    if (!core?.opened) return false
    if (wholeHere(core)) return true
    return hasWholeBlob(core, blob)
  }

  async function resolveBlob(key, info) {
    const hex = b4a.toString(key, 'hex')
    const encryptionKey = resolveBlobEncryptionKey(hex)
    if (encryptedBlobs.has(hex) && !encryptionKey) return null
    const slot = slotSet.has(hex)
    if (!slot) ctx.net.wantContent(hex)
    if (!isWorklet && !info?.head) lastHttpViewAt = Date.now()
    let blobLocal = false
    if (!ownedBlobs.has(hex)) {
      const core = await blobCore(hex, { sourceKey: info?.sourceKey || null }).catch(() => null)
      blobLocal = await hasBlobLocally(core, info?.blob)
      if (slot && !blobLocal) ctx.net.wantContent(hex)
      if (core && core.peers.length === 0 && !blobLocal) ctx.net.refreshAllOverlayTopics()
      const copy =
        !slot && !blobLocal && !info?.head && !encryptionKey && info?.blob
          ? await pickCopy(hex, info.blob).catch(() => null)
          : null
      if (copy) return { key: b4a.from(copy.blobs, 'hex'), blob: copy.blob, active: true }
    } else if (!ctx.life.closing && !info?.head) {
      let rec = httpOwned.get(hex)
      if (!rec) {
        if (httpOwned.size >= 4) {
          const oldest = httpOwned.keys().next().value
          const ev = httpOwned.get(oldest)
          clearTimeout(ev.timer)
          httpOwned.delete(oldest)
          ev.core.close().catch((err) => {
            void err
          })
        }
        const core = ctx.storage.store.get({ key: b4a.from(hex, 'hex'), active: false })
        rec = { core, timer: null }
        httpOwned.set(hex, rec)
        await core.ready().catch((err) => {
          void err
        })
        attachUploadWarmth(core)
      }
      clearTimeout(rec.timer)
      rec.timer = setTimeout(() => {
        if (httpOwned.get(hex) !== rec) return
        httpOwned.delete(hex)
        rec.core.close().catch((err) => {
          void err
        })
      }, 30_000)
      rec.timer.unref?.()
      if (rec.core.opened && info?.blob?.blockOffset === 0) {
        warmAhead(rec.core, Math.floor((info?.range?.start || 0) / BLOB_BLOCK_SIZE) - 1, 32)
      }
    }
    const active = !ownedBlobs.has(hex) && !blobLocal
    return encryptionKey ? { key, encryptionKey, active } : { key, active }
  }

  async function ensureStreamServer() {
    if (server) return server
    if (!serverInit) {
      serverInit = (async () => {
        const next = createBlobRangeServer(ctx.storage.store.session(), {
          host: ctx.opts.streamHost,
          port: ctx.opts.streamPort,
          token: null,
          windowBytes: blobWindowBytes,
          resolve: resolveBlob
        })
        await next.listen()
        server = next
        return next
      })().finally(() => {
        serverInit = null
      })
    }
    return await serverInit
  }

  async function startServer() {
    if (ctx.opts.streamServer !== false) {
      await ensureStreamServer()
    }

    ctx.storage.store.watch(onCoreWake)
    ctx.undo.push(() => ctx.storage.store.unwatch(onCoreWake))

    for (const s of blobSlots) {
      await ensureBlockCounter(s.core, s.key).ready
      await recountSlot(s.key)
    }
    await hydrateCachedLru().catch((err) => {
      logger.warn('blobs boot LRU hydration failed:', err?.message || err)
    })
    // Pinned downloads resume once the catalog has had a moment to load, so a republished entry is followed.
    if (pins.size > 0 && !pinBootTimer) {
      pinBootTimer = setTimeout(() => {
        resumePins().catch((err) => logger.warn('blobs pin resume failed:', err?.message || err))
      }, 5000)
      pinBootTimer.unref?.()
    }
  }

  // Download speed per video core over the last 10 s, from Hypercore's documented `download` events, and how many
  // peers it came from. Memory only: never stored, never sent to anyone.
  const meters = new Map() // blobsHex -> { at: second, buckets: bytes per second (ring of 10), peers: Map<peer, second> }
  function roll(m, now) {
    for (let s = Math.max(m.at + 1, now - 9); s <= now; s++) m.buckets[s % 10] = 0
    m.at = Math.max(m.at, now)
    for (const [p, s] of m.peers) if (now - s >= 10) m.peers.delete(p)
  }
  function meter(hex, byteLength, from) {
    const now = Math.floor(Date.now() / 1000)
    let m = meters.get(hex)
    if (!m) {
      if (meters.size >= 64) meters.delete(meters.keys().next().value)
      m = { at: now, buckets: new Array(10).fill(0), peers: new Map() }
      meters.set(hex, m)
    }
    roll(m, now)
    m.buckets[now % 10] += byteLength > 0 ? byteLength : 0
    if (from) m.peers.set(from, now)
  }
  function readMeter(hex) {
    const m = meters.get(hex)
    if (!m) return { rateBps: 0, sources: 0 }
    roll(m, Math.floor(Date.now() / 1000))
    return { rateBps: Math.round(m.buckets.reduce((a, b) => a + b, 0) / 10), sources: m.peers.size }
  }

  // Cores whose announces claim the same file (same sha256 and size) in separate swarms. The catalog names them
  // while it lists (`setAlternates`), keyed by `blobs:blockOffset`; only public files have them. The sha256 is only
  // a publisher's claim (`decodeOp` checks its shape, nothing more), so it only nominates; `sameBytes` decides.
  const alternates = new Map() // tag -> group (including self, capped at 8)
  const tagOf = (hex, blob) =>
    hex && blob && Number.isSafeInteger(blob.blockOffset) ? `${hex}:${blob.blockOffset}` : ''
  function setAlternates(group) {
    const capped = group.slice(0, 8)
    for (const a of capped) {
      const tag = tagOf(a.blobs, a.blob)
      if (!tag) continue
      if (!alternates.has(tag) && alternates.size >= 4096)
        alternates.delete(alternates.keys().next().value)
      alternates.set(tag, capped)
    }
  }
  // A read whose own core has no peer within PEER_WAIT_MS moves to another copy whose bytes are proven equal, and
  // stays there while that copy keeps a peer. Another copy's swarm is joined only then, so a node tells no one about
  // the other copies until its own one fails.
  const PEER_WAIT_MS = 5000
  const VERIFY_MS = 10_000
  const failovers = new Map() // tag -> { blobs, blob } serving in place of the file's own core
  const refused = new Set() // `tag>blobs` of copies whose bytes were shown to differ
  const wholeHere = (core) => core.length > 0 && localBlocks(core) >= core.length
  const within = (promise, ms) => {
    let timer
    return Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms, null)
      })
    ]).finally(() => clearTimeout(timer))
  }
  function waitForPeer(core, ms, job = null) {
    if (core.peers.length > 0) return Promise.resolve(true)
    return new Promise((resolve) => {
      const done = (ok) => {
        clearTimeout(timer)
        core.off('peer-add', onAdd)
        core.off('close', onClose)
        if (job) job.cancelWait = null
        resolve(ok)
      }
      const onAdd = () => done(true)
      const onClose = () => done(false)
      const timer = setTimeout(() => done(false), ms)
      if (job) job.cancelWait = onClose
      core.on('peer-add', onAdd)
      core.on('close', onClose)
    })
  }
  // Both files are whole cores (one video per core), and their Merkle tree hashes match. A tree hash covers every
  // block's bytes and position and no key, so equal hashes mean the same bytes in the same blocks, and Hypercore
  // checks every block the other copy sends against its tree. The listed core's hash comes only from what this node
  // already holds (its signed length and last block): with neither, nothing can be proven and nothing is swapped.
  // Answers true (same bytes), false (proven different) or null (cannot tell now).
  async function sameBytes(core, blob, alt, altBlob) {
    const whole = (c, b) => b.blockOffset === 0 && c.length > 0 && b.blockLength === c.length
    if (!whole(core, blob) || !(await core.has(core.length - 1))) return null
    await within(alt.update({ wait: true }), VERIFY_MS)
    if (!(alt.length > 0)) return null
    if (
      !whole(alt, altBlob) ||
      alt.length !== core.length ||
      altBlob.byteLength !== blob.byteLength
    )
      return null
    const [mine, theirs] = await Promise.all([
      within(core.treeHash(), VERIFY_MS),
      within(alt.treeHash(), VERIFY_MS)
    ])
    return mine && theirs ? b4a.equals(mine, theirs) : null
  }
  async function pickCopy(hex, blob) {
    const tag = tagOf(hex, blob)
    const group = alternates.get(tag)
    const others = group?.filter((b) => b.blobs !== hex)
    const core = blobCores.get(hex)
    if (!others?.length || slotSet.has(hex) || !core?.opened || wholeHere(core)) return null
    const current = failovers.get(tag)
    if (current) {
      const alt = blobCores.get(current.blobs)
      if (alt?.opened && (alt.peers.length > 0 || wholeHere(alt))) return current
      failovers.delete(tag)
    }
    // While the listed core has peers, take its last block (one block, from the swarm already being read), so a
    // later failover can compute its tree hash without them.
    if (core.peers.length > 0 && core.length > 0) core.get(core.length - 1).catch(() => {})
    if (await waitForPeer(core, PEER_WAIT_MS)) return null
    if (!(core.length > 0) || !(await core.has(core.length - 1))) return null
    for (const alt of others.slice(0, 3)) {
      const pair = `${tag}>${alt.blobs}`
      if (encryptedBlobs.has(alt.blobs) || refused.has(pair)) continue
      const altCore = await blobCore(alt.blobs).catch(() => null)
      if (!altCore) continue
      if (!slotSet.has(alt.blobs) || !(await canAnnounce(alt.blobs))) ctx.net.wantContent(alt.blobs)
      const same =
        wholeHere(altCore) || (await waitForPeer(altCore, PEER_WAIT_MS))
          ? await sameBytes(core, blob, altCore, alt.blob).catch(() => null)
          : null
      if (same === true) {
        failovers.set(tag, alt)
        return alt
      }
      // Different trees of two whole files never become equal (cores only append), so a proven refusal stands.
      if (same === false) {
        if (refused.size >= 4096) refused.clear()
        refused.add(pair)
      }
    }
    return null
  }

  // How well a file can stream here now, read only from what this node already has open: no lookup, no announce, no
  // message to any peer. A core no one opened (no viewer, no player, no peer's request) reports `open: false`.
  // Hypercore documents `core.peers` but not its peers' fields, so `remoteContiguousLength` (a peer with every
  // block) is read the way `status()` reads `inflight`. The catalog trusts `wholePeers` only with `rangesKnown`.
  // When another copy is serving (`usingOtherCopy`), the numbers are that copy's. On a legacy shared slot they
  // count the whole slot.
  function entryHealth(entry) {
    if (!entry?.blobs || !entry?.blob) {
      return {
        open: false,
        shared: false,
        otherCopies: 0,
        usingOtherCopy: false,
        peers: 0,
        wholePeers: 0,
        lanPeers: 0,
        rateBps: 0,
        sources: 0
      }
    }
    const tag = tagOf(entry.blobs, entry.blob)
    const serving = failovers.get(tag)?.blobs || entry.blobs
    const core =
      blobCores.get(serving) ||
      weakOwned.get(serving) ||
      httpOwned.get(serving)?.core ||
      blobSlots.find((s) => s.key === serving)?.core
    const base = {
      open: false,
      shared: slotSet.has(serving),
      otherCopies: Math.max(
        0,
        alternates.get(tag)?.filter((b) => b.blobs !== entry.blobs).length || 0
      ),
      usingOtherCopy: serving !== entry.blobs,
      peers: 0,
      wholePeers: 0,
      lanPeers: 0,
      rateBps: 0,
      sources: 0
    }
    if (!core?.opened || core.closing || core.closed) return base
    const peers = core.peers
    return {
      ...base,
      open: true,
      peers: peers.length,
      wholePeers: peers.filter((p) => core.length > 0 && p.remoteContiguousLength >= core.length)
        .length,
      // Both read the serving core's own topic: after a failover, the lookup and the peers are the other copy's.
      discoverySettled: ctx.net.isDiscoverySettled(serving),
      rangesKnown: rangesKnown(core, ctx.net.discoveredPeers(serving)),
      lanPeers: peers.filter((p) => ctx.net.hasLanPeer(p.remotePublicKey)).length,
      ...readMeter(serving)
    }
  }

  function close() {
    if (closingPromise) return closingPromise
    closingPromise = (async () => {
      unsubVaultLock()
      if (lruTimer) {
        clearTimeout(lruTimer)
        lruTimer = null
        // ast-grep-ignore: js-no-empty-catch -- best-effort LRU flush on close
        try {
          writeFileSync(cacheLruPath, JSON.stringify(Object.fromEntries(lastUsedAt)), {
            mode: 0o600
          })
        } catch (err) {
          void err
        }
      }
      clearTimeout(ceilingTimer)
      ceilingTimer = null
      clearTimeout(blobGarbageTimer)
      blobGarbageTimer = null
      clearTimeout(cacheBootTimer)
      cacheBootTimer = null
      clearTimeout(pinBootTimer)
      pinBootTimer = null
      clearTimeout(pinRetryTimer)
      pinRetryTimer = null
      pinQueue.length = 0
      for (const job of pinJobs.values()) {
        job.stopped = true
        job.range?.destroy()
      }
      ctx.storage.store.unwatch(onCoreWake)
      for (const ranges of warmRanges.values()) for (const r of ranges) r.destroy()
      warmRanges.clear()
      warmFull.clear()
      await mediaSessions?.abortAll().catch((err) => {
        void err
      })
      await server?.close().catch((err) => {
        void err
      })
      for (const rec of httpOwned.values()) {
        clearTimeout(rec.timer)
        await rec.core.close().catch(() => {})
      }
      httpOwned.clear()
      for (const s of weakOwned.values()) await s.close().catch(() => {})
      weakOwned.clear()
      await lruHydrationPass?.catch((err) => {
        logger.debug('blobs LRU hydration ended on close:', err?.message || err)
      })
      await ceilingPass?.catch(() => {})
      while (hexGates.size > 0) {
        await Promise.allSettled([...hexGates.values()])
      }
      for (const ranges of warmRanges.values()) for (const r of ranges) r.destroy()
      warmRanges.clear()
      warmFull.clear()
      await gcQueue.catch(() => {})
      await blobCopy
    })()
    return closingPromise
  }
  ctx.undo.push(() => close())

  async function suspend() {
    await server?.suspend?.()
  }

  function resume() {
    server?.resume?.()
  }

  return {
    blobSlots,
    blobCores,
    ownedBlobs,
    cachedBlobs,
    lastUsedAt,
    slotSet,
    blobsKey,
    lastHttpViewAt: () => lastHttpViewAt,
    isOwnedBlob,
    freeBlocks,
    adoptOwned,
    resolveVideoKey,
    hydrateOwned,
    get server() {
      return server
    },
    streamUrl,
    syncBlockCounter,
    localBlocks,
    ensureBlockCounter,
    bulkPeers,
    sourcePeers,
    absentDisc,
    blobDisc,
    recordCached,
    onCoreWake,
    blobCore,
    warmRanges,
    warm,
    entryCachedBytes,
    heldBytes,
    entryHealth,
    setAlternates,
    keepCopy,
    withWatchGate,
    withAnnounceGate,
    isRetiredOwned: (hex) => retiredOwned.has(hex),
    isKept: (hex) => kept.has(hex),
    isPinnedBlob: (hex) => pinnedByBlob.has(hex),
    isHeldBlob: isHeld,
    isPinnedKey,
    pin,
    listPins,
    heldTotalBytes,
    adoptOrphanCores,
    orphanScanStats: () => orphanScanStats,
    gcStorage,
    reclaimBlobGarbage,
    compactClearedRange,
    gcUnreferencedSlotBlob,
    evictBehind,
    streamProgress: allStreamProgress,
    trackRead,
    cachedTotalBytes,
    slotReplayBytes,
    slotCacheBytes,
    settleSlotCounts,
    get cacheMaxBytes() {
      return cacheMaxBytes
    },
    enforceCacheCeiling,
    setCacheMaxBytes,
    clearCache,
    removeSavedMedia,
    put,
    dropStore,
    publish,
    publishChannel,
    syncLocalChannel,
    rechunkLegacyBlobs,
    setPlayerActive,
    blobWindowBytes,
    resolveBlob,
    registerMediaSessions,
    openStoreSession: () => ctx.storage.store.session(),
    ensureStreamServer,
    startServer,
    suspend,
    resume,
    close,
    weakOwned,
    httpOwned
  }
}
