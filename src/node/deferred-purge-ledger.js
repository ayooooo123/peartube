// Persisted list of owned per-video cores whose purge waits (deferred-purge.json, private, beside settings.json).
// This module stores and validates entries only; blobs.js decides when a purge is safe.
// A ledger that cannot be read reports `readable: false`, starts empty and never writes over the unreadable
// file, so bad state can only keep cores on disk, never name one for deletion.
import { join } from 'node:path'
import { logger } from '#logger'
import { HEX64 } from '../protocol.js'
import { readJsonState, writeJsonState } from '../state-file.js'

export const DEFERRED_PURGE_FILE = 'deferred-purge.json'

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

export function openDeferredPurgeLedger(storage, { now = Date.now } = {}) {
  const path = join(storage, DEFERRED_PURGE_FILE)
  const entries = new Map() // blobsHex -> { at, blocker }
  let readable = true
  try {
    const saved = readJsonState(path, { onMissing: {}, validate: isRecord })
    for (const [hex, at] of Object.entries(saved)) {
      if (HEX64.test(hex) && Number.isFinite(at)) entries.set(hex, { at, blocker: null })
    }
  } catch (err) {
    readable = false
    logger.warn('deferred-purge ledger unreadable, keeping every core:', err?.code || err?.message)
  }

  // On disk: `{ [blobsHex]: deferredAtMs }`. Blockers describe the last retry and live in memory only.
  function persist() {
    if (!readable) return
    try {
      writeJsonState(path, Object.fromEntries([...entries].map(([hex, e]) => [hex, e.at])), {
        mode: 0o600
      })
    } catch (err) {
      logger.warn('deferred-purge ledger persist failed:', err?.code || err?.message)
    }
  }

  return {
    get readable() {
      return readable
    },
    get size() {
      return entries.size
    },
    has: (hex) => entries.has(hex),
    keys: () => [...entries.keys()],
    // Records a deferral. Memory keeps it even when the file cannot be written: it is still true this session.
    defer(hex, blocker) {
      if (!HEX64.test(hex)) return
      const prev = entries.get(hex)
      entries.set(hex, { at: prev ? prev.at : now(), blocker })
      if (!prev) persist()
    },
    // Notes why the last retry kept the core.
    block(hex, blocker) {
      const e = entries.get(hex)
      if (e) e.blocker = blocker
    },
    forget(hex) {
      if (entries.delete(hex)) persist()
    },
    list: () => [...entries].map(([hex, e]) => ({ hex, at: e.at, blocker: e.blocker }))
  }
}
