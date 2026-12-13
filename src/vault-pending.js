// Write-only sealed-box pending queue (<storage>/sealed-pending.ndjson).
// Works while the vault is locked with zero secret keys in RAM. Malformed lines are pruned on unlock so they never
// keep pendingCount above zero. A well-formed sealed box that this key cannot open stays: another identity on this
// node may have sealed it.
import b4a from 'b4a'
import sodium from 'sodium-native'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { sealForPublicKey, unsealWithKeyPair } from './mnemonic.js'
import { HEX64 } from './protocol.js'

const MAX_PENDING_BYTES = 64 * 1024

// The shape that sealForPublicKey writes: hex of at least one sealed-box overhead.
const isSealedBoxHex = (line) =>
  line.length >= sodium.crypto_box_SEALBYTES * 2 &&
  line.length % 2 === 0 &&
  /^[0-9a-f]+$/i.test(line)

// Each queue change takes a new number, unique in this process, so a reader sees a change even when the queue size
// stays the same. The number is never stored.
let lastRevision = 0

function writeAtomic0600(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, filePath)
}

export function createVaultPendingQueue(storage, getSealPublicKey) {
  const pendingFile = join(storage, 'sealed-pending.ndjson')
  let revision = ++lastRevision

  function pendingCount() {
    if (!existsSync(pendingFile)) return 0
    try {
      const raw = readFileSync(pendingFile, 'utf8')
      return raw.split('\n').filter((line) => line.trim().length > 0).length
    } catch {
      return 0
    }
  }

  function sealPending(record, fallbackSealPubKey = '') {
    const pubKey = getSealPublicKey() || fallbackSealPubKey
    if (!HEX64.test(String(pubKey || '').toLowerCase())) {
      throw new Error('No seal public key available')
    }
    const raw = JSON.stringify({ ts: Date.now(), record })
    if (b4a.byteLength(raw) > MAX_PENDING_BYTES) {
      throw new Error('Pending sealed record exceeds 64 KiB limit')
    }
    const sealed = sealForPublicKey(raw, pubKey)
    mkdirSync(dirname(pendingFile), { recursive: true })
    appendFileSync(pendingFile, sealed + '\n', { mode: 0o600 })
    revision = ++lastRevision
    return { queued: true, pendingCount: pendingCount() }
  }

  function clearSealedPending(consumedLines = null) {
    if (!existsSync(pendingFile)) return 0
    revision = ++lastRevision
    if (consumedLines === null || consumedLines === undefined) {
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
    const currentLines = readFileSync(pendingFile, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    const remaining = []
    for (const line of currentLines) {
      const left = counts.get(line) || 0
      if (left > 0) {
        counts.set(line, left - 1)
        continue
      }
      remaining.push(line)
    }
    if (remaining.length === 0) {
      try {
        unlinkSync(pendingFile)
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err
      }
      return 0
    }
    writeAtomic0600(pendingFile, remaining.join('\n') + '\n')
    return remaining.length
  }

  function readSealedPending(sealKeyPair, { pruneUnreadable = false } = {}) {
    if (!existsSync(pendingFile)) return []
    const raw = readFileSync(pendingFile, 'utf8')
    const out = []
    const unreadable = []
    for (const rawLine of raw.split('\n')) {
      const line = rawLine.trim()
      if (!line) continue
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
    if (pruneUnreadable && unreadable.length > 0) {
      clearSealedPending(unreadable)
    }
    return out
  }

  // Removes only the records that this key opens; lines that another identity sealed stay queued for it.
  function drainSealedPending(sealKeyPair) {
    const items = readSealedPending(sealKeyPair, { pruneUnreadable: true })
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
