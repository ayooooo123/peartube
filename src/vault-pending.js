// Write-only sealed-box pending queue (<storage>/sealed-pending.ndjson).
// A row is on disk before the caller hears `queued`, and the file keeps one row per account key: rows of an earlier
// start are reduced to that once the seal key can read them.
// Works while the vault is locked with zero secret keys in RAM. Malformed lines are pruned on unlock so they never
// keep pendingCount above zero. A well-formed sealed box that this key cannot open stays: another identity on this
// node may have sealed it.
import b4a from 'b4a'
import sodium from 'sodium-native'
import { logger } from '#logger'
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { newestPerKey, pendingWrite, stampTime, withEntryTime } from './account-queue.js'
import { sealForPublicKey, unsealWithKeyPair } from './mnemonic.js'
import { HEX64 } from './protocol.js'
import { syncParentDir, writeAllSync, writeFileDurable } from './state-file.js'

const MAX_PENDING_BYTES = 64 * 1024

// The shape that sealForPublicKey writes: hex of at least one sealed-box overhead.
const isSealedBoxHex = (line) =>
  line.length >= sodium.crypto_box_SEALBYTES * 2 &&
  line.length % 2 === 0 &&
  /^[0-9a-f]+$/i.test(line)

// Each queue change takes a new number, unique in this process, so a reader sees a change even when the queue size
// stays the same. The number is never stored.
let lastRevision = 0

// Adds one line and returns once it is on disk. A failed write, as on a full disk, leaves the file as it was.
function appendLineDurable(filePath, line) {
  mkdirSync(dirname(filePath), { recursive: true })
  const fd = openSync(filePath, 'a+', 0o600)
  try {
    const { size } = fstatSync(fd)
    const last = b4a.alloc(1)
    if (size > 0) readSync(fd, last, 0, 1, size - 1)
    try {
      // A kill during an earlier append can leave a part of a line.
      writeAllSync(fd, `${size > 0 && last[0] !== 10 ? '\n' : ''}${line}\n`)
      fsyncSync(fd)
    } catch (err) {
      ftruncateSync(fd, size)
      throw err
    }
    if (size === 0) syncParentDir(dirname(filePath))
  } finally {
    closeSync(fd)
  }
}

function hashHex(...parts) {
  const out = b4a.alloc(32)
  sodium.crypto_generichash(out, b4a.from(JSON.stringify(parts)))
  return b4a.toString(out, 'hex')
}

export function createVaultPendingQueue(storage, getSealPublicKey) {
  const pendingFile = join(storage, 'sealed-pending.ndjson')
  let revision = ++lastRevision
  // The waiting row of each account key, as hashes: no title or key stays in RAM while the vault is locked.
  const known = new Map()
  let loadedFor = ''

  const rowId = (pubKey, key) => hashHex(pubKey, key)
  const remember = (pubKey, { key, value, deleted, at }, line) =>
    known.set(rowId(pubKey, key), { line, at, digest: hashHex(value ?? null, deleted, at) })

  function pendingCount() {
    if (!existsSync(pendingFile)) return 0
    try {
      const raw = readFileSync(pendingFile, 'utf8')
      return raw.split('\n').filter((line) => line.trim().length > 0).length
    } catch {
      return 0
    }
  }

  function sealPending(record, fallbackSealPubKey = '', sealKeyPair = null) {
    const pubKey = String(getSealPublicKey() || fallbackSealPubKey || '').toLowerCase()
    if (!HEX64.test(pubKey)) {
      throw new Error('No seal public key available')
    }
    if (sealKeyPair && loadedFor !== pubKey) {
      readSealedPending(sealKeyPair, { pruneUnreadable: true })
      loadedFor = pubKey
    }
    const ts = Date.now()
    let write = pendingWrite({ ts, record })
    const prev = write && known.get(rowId(pubKey, write.key))
    if (prev) {
      const at = stampTime(write, prev.at, ts)
      // The waiting row already says this, or something newer.
      if (at < prev.at || prev.digest === hashHex(write.value ?? null, write.deleted, at))
        return { queued: true, pendingCount: pendingCount() }
      if (at !== write.at) {
        const { key, deleted } = write
        write = { key, deleted, at, value: withEntryTime(key, write.value, at) }
        record = deleted ? { type: 'del', key, ts: at } : { type: 'put', key, value: write.value }
      }
    }
    const raw = JSON.stringify({ ts, record })
    if (b4a.byteLength(raw) > MAX_PENDING_BYTES) {
      throw new Error('Pending sealed record exceeds 64 KiB limit')
    }
    const line = sealForPublicKey(raw, pubKey)
    if (prev) {
      const kept = queueLines().filter((other) => other !== prev.line)
      writeFileDurable(pendingFile, [...kept, line].join('\n') + '\n', 0o600)
    } else appendLineDurable(pendingFile, line)
    revision = ++lastRevision
    if (write) remember(pubKey, write, line)
    return { queued: true, pendingCount: pendingCount() }
  }

  function queueLines() {
    if (!existsSync(pendingFile)) return []
    return readFileSync(pendingFile, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  }

  function clearSealedPending(consumedLines = null) {
    if (!existsSync(pendingFile)) return 0
    revision = ++lastRevision
    if (consumedLines === null || consumedLines === undefined) {
      known.clear()
      try {
        unlinkSync(pendingFile)
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err
      }
      return 0
    }
    const counts = new Map()
    for (const raw of consumedLines) {
      const line = String(raw || '').trim()
      if (!line) continue
      counts.set(line, (counts.get(line) || 0) + 1)
    }
    if (counts.size === 0) return pendingCount()
    const remaining = []
    for (const line of queueLines()) {
      const left = counts.get(line) || 0
      if (left > 0) {
        counts.set(line, left - 1)
        continue
      }
      remaining.push(line)
    }
    for (const [id, { line }] of known) if (counts.has(line)) known.delete(id)
    if (remaining.length === 0) {
      try {
        unlinkSync(pendingFile)
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err
      }
      return 0
    }
    writeFileDurable(pendingFile, remaining.join('\n') + '\n', 0o600)
    return remaining.length
  }

  function readSealedPending(sealKeyPair, { pruneUnreadable = false } = {}) {
    const out = []
    const unreadable = []
    for (const line of queueLines()) {
      const buf = unsealWithKeyPair(line, sealKeyPair)
      if (!buf) {
        if (!isSealedBoxHex(line)) unreadable.push(line)
        continue
      }
      try {
        const parsed = JSON.parse(b4a.toString(buf))
        if (parsed && typeof parsed === 'object') out.push({ ...parsed, line })
        else unreadable.push(line)
      } catch (err) {
        if (err) unreadable.push(line)
      } finally {
        sodium.sodium_memzero(buf)
      }
    }
    if (!pruneUnreadable) return out
    const { rows, replaced } = newestPerKey(out)
    const pubKey = b4a.toString(sealKeyPair.publicKey, 'hex')
    for (const row of rows) remember(pubKey, row, row.line)
    if (unreadable.length > 0 || replaced.length > 0) {
      try {
        clearSealedPending([...unreadable, ...replaced])
      } catch (err) {
        logger.warn('reducing the waiting account writes failed:', err?.code || 'unknown')
      }
    }
    if (replaced.length === 0) return out
    const dropped = new Set(replaced)
    return out.filter(({ line }) => !dropped.has(line))
  }

  // Removes only the records that this key opens; lines that another identity sealed stay queued for it.
  function drainSealedPending(sealKeyPair) {
    const items = readSealedPending(sealKeyPair)
    if (items.length > 0) clearSealedPending(items.map((item) => item.line))
    return items.map(({ ts, record }) => ({ ts, record }))
  }

  return {
    pendingFile,
    pendingCount,
    revision: () => revision,
    sealPending,
    readSealedPending,
    clearSealedPending,
    drainSealedPending
  }
}
