// Reads the encrypted records in the account view.
import b4a from 'b4a'
import { decryptAccountValue, deriveAccountSlotKey } from '../account-apply.js'
import { canonicalizeAccountWrite } from '../account-sync.js'
import { entryTime } from '../account-queue.js'

const VIEW_READ_TIMEOUT_MS = 5_000

function openRecord(node, slotKey, idVault, accountKey) {
  let rec = null
  try {
    rec = JSON.parse(b4a.toString(node.value))
  } catch {
    return null
  }
  const opened = decryptAccountValue(idVault.accountEncryptionKey, accountKey, { ...rec, slotKey })
  return { rec, opened }
}

export async function readRecordMaps(bee, idVault, accountKey) {
  const decrypted = new Map()
  const tombstones = new Map()
  for await (const node of bee.view.createReadStream({
    gte: b4a.from('a/'),
    lt: b4a.from('a/\xff')
  })) {
    const found = openRecord(node, b4a.toString(node.key).slice(2), idVault, accountKey)
    if (!found?.opened) continue
    const { rec, opened } = found
    const stamp = { rev: rec.rev, ts: rec.ts, writer: rec.writer }
    if (opened.d) tombstones.set(opened.k, stamp)
    else decrypted.set(opened.k, { value: opened.v, ...stamp })
  }
  return { decrypted, tombstones }
}

export async function readRecord(bee, idVault, accountKey, key) {
  const slotKey = deriveAccountSlotKey(idVault.accountEncryptionKey, key)
  const node = await bee.view.get(b4a.from(`a/${slotKey}`))
  const found = node && openRecord(node, slotKey, idVault, accountKey)
  if (!found?.opened || found.opened.d) return null
  const { rec, opened } = found
  const canon = canonicalizeAccountWrite(opened.k, opened.v, rec.ts || 0)
  return { key: canon.key, value: canon.value, rev: rec.rev, ts: rec.ts, writer: rec.writer }
}

// The version, the entry time and the value of the record that holds `slotKey` now, deletes included.
export async function readVersion(bee, idVault, accountKey, key, slotKey) {
  const node = await bee.view.get(b4a.from(`a/${slotKey}`), { timeout: VIEW_READ_TIMEOUT_MS })
  const found = node && openRecord(node, slotKey, idVault, accountKey)
  if (!found) return { rev: 0, at: 0 }
  const { rec, opened } = found
  const rev = Number(rec.rev) || 0
  if (!opened) return { rev, at: 0 }
  const entry = { value: opened.v, deleted: Boolean(opened.d) }
  return { rev, at: entryTime(key, { ...entry, ts: rec.ts }), ...entry }
}

// Whether the account is known to have removed this device. A view that is not here yet says nothing.
export async function isRevoked(bee) {
  const key = b4a.from(`revoked/${b4a.toString(bee.local.key, 'hex')}`)
  try {
    return Boolean(await bee.view.get(key, { timeout: 500 }))
  } catch {
    return false
  }
}
