// Store folders that an older version left on disk beside the running node.
import { lstatSync, readdirSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { logger } from '#logger'
import { dirBytes } from './migrate-helpers.js'
import { createMigrator } from './migrate.js'

function isNodeStore(dir) {
  const name = basename(dir)
  if (name === 'node' || name === 'cast') return false
  try {
    return lstatSync(dir).isDirectory() && lstatSync(join(dir, 'corestore')).isDirectory()
  } catch {
    return false
  }
}

// Builds before #769 kept the node in `<root>/trackers/<folder>`; since then it runs in `<root>/node`. The old stores
// beside `storageDir`: the start picks the one it adopts from this list, and the storage totals count what is left.
export function oldStoresBeside(storageDir) {
  if (!storageDir || basename(storageDir) !== 'node') return []
  const trackersDir = join(dirname(storageDir), 'trackers')
  try {
    return readdirSync(trackersDir)
      .map((name) => join(trackersDir, name))
      .filter(isNodeStore)
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.warn(`reading ${trackersDir} failed:`, err?.message || err)
    return []
  }
}

// The bytes of the old stores: those beside the node, and every folder that the host handed to the migration. A walk
// runs at the first read and after a migration or a storage inspection, never on each status poll.
function createOldStores(ctx) {
  const active = resolve(ctx.opts.storage)
  const handed = new Set()
  let bytes = null

  const overlapsActive = (dir) =>
    (active + sep).startsWith(dir + sep) || dir.startsWith(active + sep)

  function measure() {
    const dirs = new Set([...oldStoresBeside(active), ...[...handed].filter(isNodeStore)])
    bytes = 0
    for (const dir of dirs) if (!overlapsActive(dir)) bytes += dirBytes(dir)
    return bytes
  }

  // Runs a migration over `legacyDirs`, and measures again at the next read: it can delete a folder.
  const tracked =
    (migrate) =>
    async (opts = {}) => {
      for (const dir of opts.legacyDirs || []) if (dir) handed.add(resolve(String(dir)))
      try {
        return await migrate(opts)
      } finally {
        bytes = null
      }
    }

  return { bytes: () => bytes ?? measure(), measure, tracked }
}

// The migrator, with every folder that it is given also counted in `ctx.oldStores`.
export function createTrackedMigrator(ctx) {
  const { migrateLocalLibrary, reclaimLegacyStorage } = createMigrator(ctx)
  ctx.oldStores = createOldStores(ctx)
  return {
    migrateLocalLibrary: ctx.oldStores.tracked(migrateLocalLibrary),
    reclaimLegacyStorage: ctx.oldStores.tracked(reclaimLegacyStorage)
  }
}
