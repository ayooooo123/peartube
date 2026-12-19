import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { basename } from 'node:path'
import { logger } from '#logger'
import { listDirectSubdirs, safeDirStats, scanDbDir } from './safe-dir-scan.js'
import { storageCategories, storeEntryLabel } from './store-registry.js'

const HEX_ONLY_RE = /^[0-9a-f]{12,}$/i

const ALLOWED_ACTIVE_FOLDERS = new Set([
  'default',
  'primary',
  'store',
  'storage',
  'linked',
  'channels-v2',
  'cast',
  'receiver',
  'peartube',
  'peartube-cast'
])

const ALLOWED_TRACKER_FOLDERS = new Set([
  'default',
  'primary',
  'linked',
  'channels-v2',
  'cast',
  'receiver',
  'peartube',
  'peartube-cast'
])

const ALLOWED_SCOPE_KINDS = new Set([
  'channel',
  'watch',
  'meta',
  'search',
  'magnet-index',
  'account',
  'relay',
  'source',
  'cast'
])

const ALLOWED_EXACT_ALIASES = new Set([
  'blobs',
  'bee',
  'local',
  'probe',
  'magnet-index',
  'hivemind',
  'hiverelay-beacon-blobs',
  'hiverelay-beacon',
  'channel',
  'meta',
  'search'
])

const ALLOWED_BLOB_SLOT_RE = /^blobs-\d+$/
const ALLOWED_PREFIXED_ALIAS_RE = /^(video|meta|channel):([0-9a-f]{12,})$/i

function addCoreDisc(set, core) {
  if (!core) return
  if (core.discoveryKey) set.add(b4a.toString(core.discoveryKey, 'hex'))
  else if (core.key) set.add(b4a.toString(hypercoreCrypto.discoveryKey(core.key), 'hex'))
}

function addAutobeeDiscs(discs, bee) {
  if (!bee) return
  addCoreDisc(discs, bee)
  addCoreDisc(discs, bee.bootstrap?.core || bee.bootstrap)
  addCoreDisc(discs, bee.local)
  if (bee.writers) {
    for (const w of bee.writers) addCoreDisc(discs, w?.core)
  }
  if (typeof bee.views === 'function') {
    try {
      for (const v of bee.views()) addCoreDisc(discs, v)
    } catch (err) {
      logger.debug('storage-breakdown autobee views unavailable:', err?.message || err)
    }
  }
}

// This channel's cores, and the metadata channels this node can write: their Corestore namespace holds the only copy
// of the channel's signing key, so they are user data that no clear removes.
function collectOwnChannel(ctx) {
  const discs = new Set()
  addAutobeeDiscs(discs, ctx.channel?.channel)
  for (const wc of ctx.channel?.writerCores?.values?.() || []) addCoreDisc(discs, wc)
  const scopes = new Set()
  for (const s of ctx.meta?.listSources?.() || []) if (s.writable) scopes.add(`meta:${s.key}`)
  return { discs, scopes }
}

export function collectKnownSystemDiscs(ctx) {
  const discs = new Set()
  addAutobeeDiscs(discs, ctx.channel?.channel)
  for (const wc of ctx.channel?.writerCores?.values?.() || []) addCoreDisc(discs, wc)
  for (const lc of ctx.channel?.landedCores?.values?.() || []) addCoreDisc(discs, lc)
  for (const src of ctx.sources?.extraSources?.values?.() || []) {
    if (src?.key) {
      try {
        discs.add(b4a.toString(hypercoreCrypto.discoveryKey(b4a.from(src.key, 'hex')), 'hex'))
      } catch (err) {
        logger.debug('storage-breakdown source key decode failed:', err?.message || err)
      }
    }
    addAutobeeDiscs(discs, src?.bee)
  }
  return discs
}

function collectActiveCatalogBlobs(ctx) {
  const active = new Set()
  for (const item of ctx.channel?.primaryCache?.entries || []) {
    if (item?.entry?.blobs) active.add(item.entry.blobs)
  }
  for (const src of ctx.sources?.extraSources?.values?.() || []) {
    for (const item of src?.entries || []) {
      if (item?.entry?.blobs) active.add(item.entry.blobs)
    }
  }
  for (const item of ctx.catalog?.ephemeralWatches?.values?.() || []) {
    if (item?.entry?.blobs) active.add(item.entry.blobs)
  }
  return active
}

function isSystemScopeList(scopes) {
  return scopes.some((s) => s === 'search' || s === 'magnet-index' || s.startsWith('meta:'))
}

function sanitizeActiveFolder(name) {
  if (!name || typeof name !== 'string') return 'custom'
  if (ALLOWED_ACTIVE_FOLDERS.has(name)) return name
  if (HEX_ONLY_RE.test(name)) return name.slice(0, 12).toLowerCase()
  return 'custom'
}

// Names the app itself creates in its storage folder (store-registry.js); any other name is user-chosen or unknown,
// so it is redacted.
function sanitizeStorageEntryName(name, state) {
  const label = storeEntryLabel(name)
  if (label) return label
  state.storageEntry++
  return `entry#${state.storageEntry}`
}

function sanitizeTrackerDirName(name, state) {
  if (typeof name === 'string') {
    if (ALLOWED_TRACKER_FOLDERS.has(name)) return name
    if (HEX_ONLY_RE.test(name)) return name.slice(0, 12).toLowerCase()
  }
  state.trackerDir++
  return `tracker#${state.trackerDir}`
}

function sanitizeCoreAlias(alias, state) {
  if (!alias || typeof alias !== 'string') return null
  if (ALLOWED_EXACT_ALIASES.has(alias) || ALLOWED_BLOB_SLOT_RE.test(alias)) return alias
  const prefixed = ALLOWED_PREFIXED_ALIAS_RE.exec(alias)
  if (prefixed) return `${prefixed[1].toLowerCase()}:${prefixed[2].slice(0, 12).toLowerCase()}`
  state.alias++
  return `alias#${state.alias}`
}

function sanitizeScopeTypes(scopes) {
  const out = []
  const seen = new Set()
  for (const s of scopes || []) {
    const rawKind = String(s || '').split(':')[0]
    if (!rawKind) continue
    const kind = ALLOWED_SCOPE_KINDS.has(rawKind) ? rawKind : 'other'
    if (seen.has(kind)) continue
    seen.add(kind)
    out.push(kind)
  }
  return out
}

function emptyBucket(withTop = false) {
  return withTop
    ? { count: 0, nonEmptyCount: 0, unavailableCount: 0, localBytes: 0, signedBytes: 0, top: [] }
    : { count: 0, nonEmptyCount: 0, unavailableCount: 0, localBytes: 0, signedBytes: 0 }
}

function pushTop(arr, item, limit = 10) {
  if (!item.unavailable && item.localBytes <= 0 && item.signedBytes <= 0) return
  arr.push(item)
  arr.sort((a, b) => b.localBytes - a.localBytes || b.signedBytes - a.signedBytes)
  if (arr.length > limit) arr.length = limit
}

function summarizeRocksdbUsage(raw) {
  if (!raw) return null
  let blobBytes = 0
  let sstBytes = 0
  let blobGarbageBytes = 0
  for (const fam of Object.values(raw.disk?.families || {})) {
    blobBytes += Number(fam?.blobBytes || 0)
    sstBytes += Number(fam?.sstBytes || 0)
    blobGarbageBytes += Number(fam?.blobGarbageBytes || 0)
  }
  return {
    liveDataBytes: Number(raw.liveDataBytes || 0),
    diskBytes: Number(raw.diskBytes || 0),
    memtableMemoryBytes: Number(raw.memtableMemoryBytes || 0),
    blobBytes,
    sstBytes,
    blobGarbageBytes,
    obsoleteSstBytes: Number(raw.disk?.obsoleteSstBytes || 0)
  }
}

function classifyCoreKind(ctx, sets, entry, keyHex, scopes) {
  if (keyHex && ctx.blobs.isOwnedBlob(keyHex)) return 'owned'
  if (keyHex && ctx.blobs.isPinnedBlob(keyHex)) return 'pinned'
  if (keyHex && ctx.blobs.isKept(keyHex)) return 'kept'
  if (keyHex && sets.activeCatalogBlobs.has(keyHex)) return 'cachedCatalog'
  if (
    keyHex &&
    (ctx.blobs.cachedBlobs.has(keyHex) ||
      ctx.blobs.blobCores.has(keyHex) ||
      ctx.blobs.lastUsedAt?.has?.(keyHex))
  ) {
    return 'cachedLruUnindexed'
  }
  if (
    sets.knownSystemDiscs.has(entry.discHex) ||
    (entry.alias && !entry.alias.startsWith('video:')) ||
    isSystemScopeList(scopes)
  ) {
    return 'channelOrSystem'
  }
  return 'unclassified'
}

function estimateKnownBytes(ctx, kind, keyHex, length) {
  if (length <= 0) return { localBytes: 0, signedBytes: 0 }
  if (kind === 'owned') {
    const ownedMeta = ctx.blobs.ownedBlobs.get(keyHex)
    if (ownedMeta) return { localBytes: ownedMeta.byteLength, signedBytes: ownedMeta.byteLength }
    const slot = ctx.blobs.blobSlots.find((s) => s.key === keyHex)
    if (slot?.core?.opened && slot.core.length > 0) {
      const blocks = ctx.blobs.localBlocks(slot.core)
      let localBytes = 0
      if (blocks >= slot.core.length) {
        localBytes = slot.core.byteLength
      } else if (blocks > 0) {
        localBytes = Math.round((blocks / slot.core.length) * slot.core.byteLength)
      }
      return { localBytes, signedBytes: slot.core.byteLength }
    }
    return { localBytes: null, signedBytes: 0 }
  }
  if (keyHex && ctx.blobs.blobCores.has(keyHex)) {
    const c = ctx.blobs.blobCores.get(keyHex)
    if (c?.opened && c.length > 0) {
      ctx.blobs.ensureBlockCounter(c, keyHex)
      const blocks = ctx.blobs.localBlocks(c)
      const localBytes =
        blocks > 0 ? Math.min(c.byteLength, Math.round((blocks / c.length) * c.byteLength)) : 0
      return { localBytes, signedBytes: c.byteLength }
    }
  }
  if (keyHex && ctx.blobs.cachedBlobs.has(keyHex)) {
    const meta = ctx.blobs.cachedBlobs.get(keyHex)
    if (meta && meta.length > 0) {
      const localBytes =
        meta.blocks > 0
          ? Math.min(meta.byteLength, Math.round((meta.blocks / meta.length) * meta.byteLength))
          : 0
      return { localBytes, signedBytes: meta.byteLength }
    }
  }
  return { localBytes: null, signedBytes: 0 }
}

async function probeCoreLocalBytes(ctx, rec) {
  try {
    const stats = await ctx.storage.readCoreStats(rec.discoveryKey, { coreVersion: rec.version })
    if (!stats) {
      rec.signedBytes = 0
      rec.localBytes = 0
      rec.unavailable = true
      return
    }
    rec.signedBytes = stats.byteLength || 0
    if (stats.length > 0 && stats.byteLength > 0) {
      rec.localBytes =
        stats.blocks > 0
          ? Math.min(stats.byteLength, Math.round((stats.blocks / stats.length) * stats.byteLength))
          : 0
    } else {
      rec.localBytes = 0
    }
  } catch (err) {
    logger.debug(
      'storage-breakdown core probe failed:',
      (rec.keyHex || rec.discHex).slice(0, 12),
      err?.message || err
    )
    rec.localBytes = 0
    rec.unavailable = true
  }
}

async function inspectCoreBuckets(
  ctx,
  { knownSystemDiscs, ownChannel },
  activeCatalogBlobs,
  buckets,
  labelState
) {
  const rawCores = []
  for await (const { discoveryKey, core } of ctx.storage.coreStorage.createCoreStream()) {
    rawCores.push({
      discoveryKey,
      discHex: b4a.toString(discoveryKey, 'hex'),
      alias: core?.alias?.name || null,
      version: Number(core?.version ?? 0)
    })
  }

  const needCountProbe = []
  const records = []
  for (let i = 0; i < rawCores.length; i += 256) {
    const batch = rawCores.slice(i, i + 256)
    const infos = await ctx.storage.coreStorage
      .getInfos(
        batch.map((x) => x.discoveryKey),
        { auth: true, head: true, hints: false }
      )
      .catch((err) => {
        logger.debug('storage-breakdown getInfos failed:', err?.message || err)
        return null
      })
    for (let j = 0; j < batch.length; j++) {
      const entry = batch[j]
      const info = infos ? infos[j] : null
      const keyHex = info?.auth?.key ? b4a.toString(info.auth.key, 'hex') : null
      const length = Number(info?.head?.length || 0)
      const scopes = ctx.replication?.scopesForDiscovery?.(entry.discHex) || []
      const kind = classifyCoreKind(
        ctx,
        { knownSystemDiscs, activeCatalogBlobs },
        entry,
        keyHex,
        scopes
      )
      const isUnreadable = !info || entry.version < ctx.storage.coreStorage.version
      const { localBytes, signedBytes } = isUnreadable
        ? { localBytes: 0, signedBytes: 0 }
        : estimateKnownBytes(ctx, kind, keyHex, length)
      const rec = {
        kind,
        keyHex,
        discoveryKey: entry.discoveryKey,
        discHex: entry.discHex,
        alias: entry.alias,
        version: entry.version,
        length,
        signedBytes,
        localBytes,
        unavailable: isUnreadable,
        writable: Boolean(info?.auth?.keyPair),
        scopes
      }
      records.push(rec)
      if (!isUnreadable && localBytes === null) needCountProbe.push(rec)
    }
  }

  for (let i = 0; i < needCountProbe.length; i += 16) {
    if (ctx.life.closing) break
    await Promise.all(needCountProbe.slice(i, i + 16).map((rec) => probeCoreLocalBytes(ctx, rec)))
  }

  await ctx.blobs.settleSlotCounts()
  let unavailableCount = 0
  let ownChannelBytes = 0
  for (const rec of records) {
    const replay =
      rec.kind === 'owned' && rec.localBytes ? ctx.blobs.slotReplayBytes(rec.keyHex) : 0
    const localBytes = (rec.localBytes || 0) - replay
    if (replay) buckets.cachedCatalog.localBytes += replay
    const bucket = buckets[rec.kind]
    if (
      rec.kind === 'channelOrSystem' &&
      (ownChannel.discs.has(rec.discHex) || rec.scopes.some((s) => ownChannel.scopes.has(s)))
    ) {
      ownChannelBytes += localBytes
    }
    bucket.count++
    if (rec.unavailable) {
      bucket.unavailableCount++
      unavailableCount++
    }
    if (localBytes > 0) bucket.nonEmptyCount++
    bucket.localBytes += localBytes
    bucket.signedBytes += rec.signedBytes
    if (!bucket.top) continue
    pushTop(bucket.top, {
      key: (rec.keyHex || rec.discHex).slice(0, 12),
      alias: sanitizeCoreAlias(rec.alias, labelState),
      length: rec.length,
      localBytes,
      signedBytes: rec.signedBytes,
      ...(rec.unavailable ? { unavailable: true } : {}),
      ...(rec.writable ? { writable: true } : {}),
      scopes: sanitizeScopeTypes(rec.scopes)
    })
  }
  return { totalCores: rawCores.length, unavailableCount, ownChannelBytes }
}

export async function inspectStorageBreakdown(
  ctx,
  { trackersDir = null, castDir = null, stagedCopies = null } = {}
) {
  const storage = ctx.opts.storage
  const db = scanDbDir(storage)
  const accountDb = scanDbDir(storage, 'account-store')
  const rocksdb = summarizeRocksdbUsage(
    await ctx.storage.usage().catch((err) => {
      logger.debug('storage-breakdown rocksdb usage failed:', err?.message || err)
      return null
    })
  )

  const labelState = { storageEntry: 0, trackerDir: 0, alias: 0 }
  const knownSystemDiscs = collectKnownSystemDiscs(ctx)
  const activeCatalogBlobs = collectActiveCatalogBlobs(ctx)
  const buckets = {
    owned: emptyBucket(false),
    pinned: emptyBucket(false),
    kept: emptyBucket(false),
    cachedCatalog: emptyBucket(false),
    cachedLruUnindexed: emptyBucket(true),
    channelOrSystem: emptyBucket(false),
    unclassified: emptyBucket(true)
  }

  let totalCores = 0
  let unavailableCount = 0
  let ownChannelBytes = 0
  if (!ctx.life.closing && !ctx.storage.coreStorage.closed && ctx.storage.coreStorage.version > 0) {
    const stats = await inspectCoreBuckets(
      ctx,
      { knownSystemDiscs, ownChannel: collectOwnChannel(ctx) },
      activeCatalogBlobs,
      buckets,
      labelState
    )
    totalCores = stats.totalCores
    unavailableCount = stats.unavailableCount
    ownChannelBytes = stats.ownChannelBytes
  }

  const accountedLogicalBytes =
    buckets.owned.localBytes +
    buckets.pinned.localBytes +
    buckets.kept.localBytes +
    buckets.cachedCatalog.localBytes +
    buckets.cachedLruUnindexed.localBytes
  const corestoreDiskBytes = db.available ? db.totalBytes : rocksdb?.diskBytes || 0
  const blobFileBytes = db.available ? db.blobFileBytes : rocksdb?.blobBytes || 0
  const rocksdbLiveBytes = rocksdb ? rocksdb.liveDataBytes : null
  const rocksdbDeadEstimateBytes =
    rocksdbLiveBytes !== null ? Math.max(0, corestoreDiskBytes - rocksdbLiveBytes) : null

  const storageSubdirsScan = listDirectSubdirs(storage)
  const trackersDirsScan = trackersDir
    ? listDirectSubdirs(trackersDir, storage)
    : { available: true, entries: [] }
  const categories = storageSubdirsScan.available
    ? storageCategories({
        entries: storageSubdirsScan.entries,
        db,
        accountDb,
        rocksdb,
        buckets,
        ownChannelBytes,
        stagedCopies
      })
    : null

  return {
    activeStorageFolder: sanitizeActiveFolder(basename(storage)),
    db,
    accountDb,
    rocksdb,
    // Every byte of the storage folder, by what Settings calls it: they add up to the folder's apparent size.
    categories,
    storageBytes: storageSubdirsScan.entries.reduce((a, d) => a + d.bytes, 0),
    summary: {
      corestoreDiskBytes,
      blobFileBytes,
      rocksdbLiveBytes,
      rocksdbDeadEstimateBytes,
      accountedLogicalBytes,
      ownedBytes: buckets.owned.localBytes,
      pinnedBytes: buckets.pinned.localBytes,
      keptBytes: buckets.kept.localBytes,
      cachedCatalogBytes: buckets.cachedCatalog.localBytes,
      cachedLruUnindexedBytes: buckets.cachedLruUnindexed.localBytes,
      channelOrSystemBytes: buckets.channelOrSystem.localBytes,
      unclassifiedBytes: buckets.unclassified.localBytes
    },
    cores: {
      total: totalCores,
      unavailableCount,
      ...buckets
    },
    storageSubdirsAvailable: storageSubdirsScan.available,
    storageSubdirs: storageSubdirsScan.entries.map((d) => ({
      ...d,
      name: sanitizeStorageEntryName(d.name, labelState)
    })),
    trackersDirsAvailable: trackersDirsScan.available,
    trackersDirs: trackersDirsScan.entries.map((d) => ({
      ...d,
      name: sanitizeTrackerDirName(d.name, labelState)
    })),
    castDir: castDir ? safeDirStats(castDir) : null,
    orphanAdoption: ctx.blobs.orphanScanStats?.() ?? null
  }
}
