import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { lstatSync, readdirSync, readlinkSync } from 'node:fs'
import { logger } from '#logger'

function tryLstat(path) {
  try {
    return lstatSync(path)
  } catch (err) {
    if (err?.code !== 'ENOENT')
      logger.debug('storage-breakdown lstat failed:', path, err?.message || err)
    return null
  }
}

const ALLOWED_ROOT_SYMLINKS = {
  darwin: { '/var': 'private/var', '/tmp': 'private/tmp', '/etc': 'private/etc' },
  linux: { '/home': 'var/home' }
}

function isAllowedSystemRootSymlink(cur) {
  const expected = ALLOWED_ROOT_SYMLINKS[process.platform]?.[cur]
  if (!expected) return false
  try {
    return readlinkSync(cur).replace(/^\/+/, '') === expected
  } catch {
    return false
  }
}

function hasUnsafeSymlinkPath(targetPath) {
  if (!targetPath) return true
  const abs = resolve(targetPath)
  const leaf = tryLstat(abs)
  if (!leaf || leaf.isSymbolicLink()) return true
  let cur = dirname(abs)
  while (cur && cur !== dirname(cur)) {
    const st = tryLstat(cur)
    if (!st) return true
    if (st.isSymbolicLink()) {
      const parent = dirname(cur)
      if (parent !== dirname(parent) || !isAllowedSystemRootSymlink(cur)) return true
    } else if (!st.isDirectory()) {
      return true
    }
    cur = dirname(cur)
  }
  return false
}

function tryReaddir(dir, opts, { checkAncestors = true } = {}) {
  if (checkAncestors && hasUnsafeSymlinkPath(dir)) return null
  const st = tryLstat(dir)
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null
  try {
    return opts ? readdirSync(dir, opts) : readdirSync(dir)
  } catch (err) {
    if (err?.code !== 'ENOENT')
      logger.debug('storage-breakdown readdir failed:', dir, err?.message || err)
    return null
  }
}

function safeDirStats(dir, maxDepth = 6) {
  let bytes = 0
  let files = 0
  if (hasUnsafeSymlinkPath(dir)) return { bytes, files }
  const walk = (cur, depth) => {
    if (depth > maxDepth) return
    const entries = tryReaddir(cur, { withFileTypes: true }, { checkAncestors: false })
    if (!entries) return
    for (const ent of entries) {
      const full = join(cur, ent.name)
      const st = tryLstat(full)
      if (!st || st.isSymbolicLink()) continue
      if (st.isDirectory()) walk(full, depth + 1)
      else if (st.isFile()) {
        bytes += st.size
        files++
      }
    }
  }
  walk(dir, 0)
  return { bytes, files }
}

function listDirectSubdirs(parentDir, activeDir = null) {
  const entries = tryReaddir(parentDir, { withFileTypes: true })
  if (!entries) return []
  const activeResolved = activeDir ? resolve(activeDir) : null
  const out = []
  for (const ent of entries) {
    const full = join(parentDir, ent.name)
    const st = tryLstat(full)
    if (!st || st.isSymbolicLink()) continue
    if (!st.isDirectory() && !st.isFile()) continue
    const isDir = st.isDirectory()
    const { bytes, files } = isDir ? safeDirStats(full) : { bytes: st.size, files: 1 }
    const active = activeResolved ? { active: isDir && resolve(full) === activeResolved } : {}
    out.push({ name: ent.name, ...active, bytes, files })
  }
  out.sort((a, b) => b.bytes - a.bytes)
  return out
}

function scanDbDir(storage) {
  const res = {
    totalBytes: 0,
    blobFileBytes: 0,
    blobFileCount: 0,
    sstBytes: 0,
    sstCount: 0,
    walBytes: 0,
    walCount: 0,
    otherBytes: 0,
    otherCount: 0
  }
  const dbDir = join(storage, 'corestore', 'db')
  const entries = tryReaddir(dbDir)
  if (!entries) return res
  for (const name of entries) {
    const st = tryLstat(join(dbDir, name))
    if (!st || !st.isFile()) continue
    const size = st.size
    res.totalBytes += size
    if (name.endsWith('.blob')) {
      res.blobFileBytes += size
      res.blobFileCount++
    } else if (name.endsWith('.sst')) {
      res.sstBytes += size
      res.sstCount++
    } else if (name.endsWith('.log')) {
      res.walBytes += size
      res.walCount++
    } else {
      res.otherBytes += size
      res.otherCount++
    }
  }
  return res
}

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

function collectKnownSystemDiscs(ctx) {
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

function isSystemAlias(alias) {
  if (!alias) return false
  return (
    alias === 'local' ||
    alias === 'bee' ||
    alias === 'default' ||
    alias.startsWith('autobee/') ||
    alias.startsWith('hiverelay-beacon-') ||
    alias.startsWith('search-snap-') ||
    alias.startsWith('shard-')
  )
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
  for (const fam of Object.values(raw.disk?.families || {})) {
    blobBytes += Number(fam?.blobBytes || 0)
    sstBytes += Number(fam?.sstBytes || 0)
  }
  return {
    liveDataBytes: Number(raw.liveDataBytes || 0),
    diskBytes: Number(raw.diskBytes || 0),
    memtableMemoryBytes: Number(raw.memtableMemoryBytes || 0),
    blobBytes,
    sstBytes
  }
}

function classifyCoreKind(ctx, sets, entry, keyHex, scopes) {
  if (keyHex && ctx.blobs.isOwnedBlob(keyHex)) return 'owned'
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
      ctx.blobs.ensureBlockCounter(slot.core)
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

export async function hasLiveBlobCores(ctx) {
  if (ctx.life.closing || ctx.storage.coreStorage.closed || ctx.storage.coreStorage.version === 0) {
    return true
  }
  const knownSystemDiscs = collectKnownSystemDiscs(ctx)
  for await (const { discoveryKey, core } of ctx.storage.coreStorage.createCoreStream()) {
    if (ctx.life.closing) return true
    const discHex = b4a.toString(discoveryKey, 'hex')
    if (knownSystemDiscs.has(discHex)) continue
    const scopes = ctx.replication?.scopesForDiscovery?.(discHex) || []
    if (isSystemScopeList(scopes)) continue
    if (isSystemAlias(core?.alias?.name || null)) continue
    const stats = await ctx.storage
      .readCoreStats(discoveryKey, { coreVersion: Number(core?.version ?? 0) })
      .catch((err) => {
        logger.debug(
          'storage-breakdown live blob probe failed:',
          discHex.slice(0, 12),
          err?.message || err
        )
        return null
      })
    if (stats === null || stats.blocks > 0) return true
  }
  return false
}

async function inspectCoreBuckets(ctx, knownSystemDiscs, activeCatalogBlobs, buckets) {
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

  let unavailableCount = 0
  for (const rec of records) {
    const localBytes = rec.localBytes || 0
    const bucket = buckets[rec.kind]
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
      alias: rec.alias,
      length: rec.length,
      localBytes,
      signedBytes: rec.signedBytes,
      ...(rec.unavailable ? { unavailable: true } : {}),
      scopes: rec.scopes
    })
  }
  return { totalCores: rawCores.length, unavailableCount }
}

export async function inspectStorageBreakdown(ctx, { trackersDir = null, castDir = null } = {}) {
  const storage = ctx.opts.storage
  const db = scanDbDir(storage)
  const rocksdb = summarizeRocksdbUsage(
    await ctx.storage.usage().catch((err) => {
      logger.debug('storage-breakdown rocksdb usage failed:', err?.message || err)
      return null
    })
  )

  const knownSystemDiscs = collectKnownSystemDiscs(ctx)
  const activeCatalogBlobs = collectActiveCatalogBlobs(ctx)
  const buckets = {
    owned: emptyBucket(false),
    kept: emptyBucket(false),
    cachedCatalog: emptyBucket(false),
    cachedLruUnindexed: emptyBucket(true),
    channelOrSystem: emptyBucket(false),
    unclassified: emptyBucket(true)
  }

  let totalCores = 0
  let unavailableCount = 0
  if (!ctx.life.closing && !ctx.storage.coreStorage.closed && ctx.storage.coreStorage.version > 0) {
    const stats = await inspectCoreBuckets(ctx, knownSystemDiscs, activeCatalogBlobs, buckets)
    totalCores = stats.totalCores
    unavailableCount = stats.unavailableCount
  }

  const accountedLogicalBytes =
    buckets.owned.localBytes +
    buckets.kept.localBytes +
    buckets.cachedCatalog.localBytes +
    buckets.cachedLruUnindexed.localBytes
  const rocksdbLiveBytes = rocksdb ? rocksdb.liveDataBytes : null
  const rocksdbDeadEstimateBytes =
    rocksdbLiveBytes !== null ? Math.max(0, db.totalBytes - rocksdbLiveBytes) : null

  return {
    activeStorageFolder: basename(storage),
    db,
    rocksdb,
    summary: {
      corestoreDiskBytes: db.totalBytes,
      blobFileBytes: db.blobFileBytes,
      rocksdbLiveBytes,
      rocksdbDeadEstimateBytes,
      accountedLogicalBytes,
      ownedBytes: buckets.owned.localBytes,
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
    storageSubdirs: listDirectSubdirs(storage),
    trackersDirs: trackersDir ? listDirectSubdirs(trackersDir, storage) : [],
    castDir: castDir ? safeDirStats(castDir) : null
  }
}
