import { rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'
import { purgeDirContentsSafe } from './safe-dir-scan.js'

// Every store the node keeps in its storage folder, one row each (the data-model inventory, sections A-D): what
// Settings calls it and what Clear Cache does to it. The storage breakdown sums each entry of the folder into its
// row's category, the names a breakdown may show come from here, and an entry no row names counts as unknown.

// `clears`: Clear Cache frees it ('all'), frees it while no download uses it ('idle'), or never touches it (false).
// Saved media, downloads and account data are never part of Clear Cache.
export const STORAGE_CATEGORIES = {
  // Remove all saved media (blobs.removeSavedMedia) frees this on this device only and writes no channel op, so every
  // entry stays listed on every device and fetches again on play. It frees pins and kept copies; a file this channel
  // published goes only when the user ticks it, because this device may hold its only copy.
  saved: { label: 'Saved media', clears: false },
  downloads: { label: 'Downloaded files', clears: false },
  // A downloaded file the library also holds in full: Delete Copies removes these.
  copies: { label: 'Downloaded copies of saved media', clears: false },
  unfinished: { label: 'Unfinished downloads', clears: false },
  // Includes each metadata channel this node writes (`meta:<key>` namespace): it holds the only copy of that
  // channel's signing key, so nothing clears it.
  channel: { label: 'Your channel', clears: false },
  channels: { label: 'Followed channels and info', clears: false },
  leftover: { label: 'Data from removed channels', clears: false },
  account: { label: 'Account and keys', clears: false },
  appData: { label: 'Settings and history', clears: false },
  dbIndex: { label: 'Database index', clears: false },
  unknown: { label: 'Unknown files', clears: false },
  volunteer: { label: 'Volunteer cache', clears: 'all' },
  artwork: { label: 'Artwork and info cache', clears: 'all' },
  torrent: { label: 'Torrent cache', clears: 'all' },
  scratch: { label: 'Temporary download files', clears: 'idle' },
  deadSpace: { label: 'Reclaimable space', clears: 'all' },
  logs: { label: 'Database logs', clears: 'all' }
}

// The corestore is split by core class (storage-breakdown.js); every other entry belongs to one category.
// Clear Cache empties every `purge` folder after its owner cleared what it indexed, so files the owner lost track of
// (a crash mid-write, an older layout) go too. An `ownerless` folder has no owner in this engine and is removed.
const STORE_ENTRIES = [
  { name: 'corestore', category: null },
  { name: 'account-store', category: 'account' },
  { name: 'identity.json', category: 'account' },
  { name: 'vault.enc', category: 'account' },
  { name: 'sealed-pending.ndjson', category: 'account' },
  { name: 'staging', category: 'downloads' },
  { name: 'soulseek-jobs.json', category: 'unfinished' },
  // A Soulseek job's folder can hold the only full copy of a track until it is placed (src/providers/soulseek.js).
  { pattern: /^\.slsk-(job|tmp)-[\w-]+$/, label: '.slsk-job', category: 'unfinished' },
  { name: 'art-cache', category: 'artwork', purge: true },
  { name: 'meta-card-cache', category: 'artwork', purge: true },
  { name: 'meta-detail-cache', category: 'artwork', purge: true },
  { name: 'meta-segments-cache', category: 'artwork', purge: true },
  // The Rust engine's art cache (PARITY.md). This engine never reads it, so it would stay after a switch back to JS.
  { name: 'meta-art-cache', category: 'artwork', purge: true, ownerless: true },
  { name: 'torrent-cache', category: 'torrent' },
  { name: 'youtube-work', category: 'scratch' },
  { name: 'soundcloud-work', category: 'scratch' },
  { name: 'rumble-work', category: 'scratch' },
  { name: 'settings.json', category: 'appData' },
  { name: 'swarm-key.json', category: 'appData' },
  { name: 'sources.json', category: 'appData' },
  { name: 'meta-channel.json', category: 'appData' },
  { name: 'directory.json', category: 'appData' },
  { name: 'jobs.json', category: 'appData' },
  { name: 'discover.json', category: 'appData' },
  { name: 'discover.enc', category: 'appData' },
  { name: 'external-providers.json', category: 'appData' },
  { name: 'magnet-index.json', category: 'appData' },
  { name: 'mirror-watch.json', category: 'appData' },
  { name: 'media-checked.json', category: 'appData' },
  { name: 'cast-receivers.json', category: 'appData' },
  { name: 'receiver.json', category: 'appData' },
  { name: 'dht-nodes.json', category: 'appData' },
  { name: 'cache-lru.json', category: 'appData' },
  { name: 'kept-copies.json', category: 'appData' },
  { name: 'pins.json', category: 'appData' },
  { name: 'released-owned.json', category: 'appData' },
  { name: 'meta-tombstones.json', category: 'appData' },
  { name: 'diagnostics.log', category: 'appData' },
  { name: 'diagnostics.log.1', category: 'appData' },
  { name: 'plugins', category: 'appData' },
  { name: 'ubit', category: 'appData' },
  { name: 'cast', category: 'appData' },
  // Older builds' files: read once by their migrations, then left.
  { name: 'liked.json', category: 'appData' },
  { name: 'history.json', category: 'appData' },
  { name: 'catalog-cache.json', category: 'appData' },
  { name: 'catalog-cache.enc', category: 'appData' },
  { name: 'tmp', category: 'scratch', purge: true, ownerless: true },
  { name: 'db', category: 'leftover' }
]

const BY_NAME = new Map(STORE_ENTRIES.filter((e) => e.name).map((e) => [e.name, e]))
const PATTERNS = STORE_ENTRIES.filter((e) => e.pattern)

/** The registry row of a direct child of the storage folder, or null for a name no store uses. */
export function storeEntry(name) {
  if (typeof name !== 'string') return null
  return BY_NAME.get(name) || PATTERNS.find((e) => e.pattern.test(name)) || null
}

/** The name a breakdown may show for a storage entry: its own, the pattern's label, or null when it is unknown. */
export function storeEntryLabel(name) {
  const entry = storeEntry(name)
  if (!entry) return null
  return entry.name || `${entry.label}-*`
}

/** Clear Cache's last step: empties each `purge` row's folder. Returns the bytes freed. */
export function purgeCacheStores(storage) {
  let freed = 0
  for (const entry of STORE_ENTRIES) {
    if (!entry.purge) continue
    const dir = join(storage, entry.name)
    freed += purgeDirContentsSafe(dir)
    if (!entry.ownerless) continue
    try {
      rmdirSync(dir)
    } catch (err) {
      if (err?.code !== 'ENOENT')
        logger.debug('store registry rmdir failed:', err?.code || err?.message)
    }
  }
  return freed
}

// Splits the storage folder into STORAGE_CATEGORIES so that the rows add up to the folder's bytes. The corestore's
// live data goes to its core classes by their estimated bytes, and any live data they miss to `dbIndex`. RocksDB's
// info logs go to `logs`; `.blob` and `.sst` bytes beyond the live data (dead blobs in files that also hold live ones,
// compacted-away tables) to `deadSpace`; its journal and manifest to `dbIndex`. Staged files whose library copy is
// complete (`stagedCopies`, src/mirror.js) are `copies`: the same song is on disk twice.
export function storageCategories({
  entries,
  db,
  accountDb,
  rocksdb,
  buckets,
  ownChannelBytes,
  stagedCopies
}) {
  const bytes = Object.fromEntries(Object.keys(STORAGE_CATEGORIES).map((id) => [id, 0]))
  for (const e of entries) {
    if (e.name === 'corestore') {
      const total = e.bytes
      const logs = db.available ? Math.min(db.logBytes, total) : 0
      const data = db.available ? Math.min(db.blobFileBytes + db.sstBytes, total - logs) : 0
      const classes = {
        saved: buckets.owned.localBytes + buckets.pinned.localBytes + buckets.kept.localBytes,
        volunteer: buckets.cachedCatalog.localBytes + buckets.cachedLruUnindexed.localBytes,
        channel: ownChannelBytes,
        channels: Math.max(0, buckets.channelOrSystem.localBytes - ownChannelBytes),
        leftover: buckets.unclassified.localBytes
      }
      const classBytes = Object.values(classes).reduce((a, b) => a + b, 0)
      const live = Math.min(data, rocksdb ? rocksdb.liveDataBytes : classBytes)
      const scale = classBytes > live ? live / classBytes : 1
      let placed = 0
      for (const [id, b] of Object.entries(classes)) {
        const share = Math.floor(b * scale)
        bytes[id] += share
        placed += share
      }
      bytes.logs += logs
      bytes.deadSpace += data - live
      bytes.dbIndex += total - logs - (data - live) - placed
      continue
    }
    if (e.name === 'account-store' && accountDb.available) {
      const logs = Math.min(accountDb.logBytes, e.bytes)
      bytes.logs += logs
      bytes.account += e.bytes - logs
      continue
    }
    if (e.name === 'staging' && stagedCopies?.copyBytes > 0) {
      const copies = Math.min(stagedCopies.copyBytes, e.bytes)
      bytes.copies += copies
      bytes.downloads += e.bytes - copies
      continue
    }
    bytes[storeEntry(e.name)?.category || 'unknown'] += e.bytes
  }
  return Object.entries(STORAGE_CATEGORIES)
    .filter(([id]) => bytes[id] > 0)
    .map(([id, c]) => ({ id, label: c.label, clears: c.clears, bytes: bytes[id] }))
}
