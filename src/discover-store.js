import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DISCOVER_SOURCE_SET } from './discover-feeds.js'
import { readJsonState, writeJsonState } from './state-file.js'
import { logger } from '#logger'

const isCreator = (c) =>
  Boolean(c?.id) &&
  DISCOVER_SOURCE_SET.has(c.source) &&
  typeof c.id === 'string' &&
  typeof c.url === 'string'

// Names are cut at a fixed length, which can leave half an emoji at the end. The Rust engine cannot read a follow file
// with such a half in it, and then hides every follow. So every string is saved and read with a whole character in its
// place: an id in memory is always the id on disk.
const wholeCharacters = (_key, value) => (typeof value === 'string' ? value.toWellFormed() : value)

// `rejected`: records this version cannot show (damaged, or from a newer version). They are saved again, otherwise
// unchanged.
function splitRecords(records) {
  const list = JSON.parse(JSON.stringify(records, wholeCharacters))
  return { creators: list.filter(isCreator), rejected: list.filter((c) => !isCreator(c)) }
}

function loadPlaintextCreators(file) {
  try {
    const parsed = readJsonState(file, {
      onMissing: () => null,
      validate: (val) =>
        Boolean(
          val && typeof val === 'object' && !Array.isArray(val) && Array.isArray(val.creators)
        )
    })
    return {
      ok: true,
      ...splitRecords(parsed ? parsed.creators : []),
      contents: JSON.stringify(parsed)
    }
  } catch (err) {
    logger.error('discover.json load failed:', err?.message || err)
    return { ok: false, creators: [], rejected: [] }
  }
}

function loadEncryptedCreators(file, decryptAtRest) {
  if (typeof decryptAtRest !== 'function') return { ok: true, creators: [], rejected: [] }
  let envelope
  try {
    envelope = readJsonState(file, {
      onMissing: () => null,
      validate: (val) =>
        Boolean(
          val &&
          typeof val === 'object' &&
          !Array.isArray(val) &&
          typeof val.nonce === 'string' &&
          typeof val.ct === 'string'
        )
    })
  } catch (err) {
    logger.error('discover.enc load failed:', err?.message || err)
    return { ok: false, creators: [], rejected: [] }
  }
  if (!envelope) return { ok: true, creators: [], rejected: [] }
  try {
    const decrypted = decryptAtRest(envelope)
    if (!decrypted || typeof decrypted !== 'object' || !Array.isArray(decrypted.creators)) {
      logger.error('discover.enc decryption failed; refusing to overwrite encrypted follow list')
      return { ok: false, creators: [], rejected: [] }
    }
    return { ok: true, ...splitRecords(decrypted.creators) }
  } catch (err) {
    logger.error('discover.enc decryption threw:', err?.message || err)
    return { ok: false, creators: [], rejected: [] }
  }
}

function savePlaintextCreators(file, creators) {
  writeJsonState(file, { version: 1, creators }, { mode: 0o600 })
}

function saveEncryptedCreators(file, creators, encryptAtRest) {
  if (typeof encryptAtRest !== 'function') return false
  const enc = encryptAtRest({ version: 1, creators })
  if (!enc) return false
  writeJsonState(file, enc, { mode: 0o600, spaces: 0 })
  return true
}

export function buildDirectCreatorRecord(payload, now) {
  const rawUrl = String(payload.url || payload.handle || '').trim()
  const explicitSource = String(payload.source || '')
    .trim()
    .toLowerCase()
  const rawId = String(payload.id || '').trim()
  const derivedChannelId =
    String(payload.channelId || '').trim() ||
    (explicitSource && rawId.toLowerCase().startsWith(`${explicitSource}:`)
      ? rawId.slice(explicitSource.length + 1).trim()
      : '')
  if (!explicitSource || !DISCOVER_SOURCE_SET.has(explicitSource) || !derivedChannelId || !rawUrl) {
    return null
  }
  const fallbackName = String(payload.name || '')
    .trim()
    .slice(0, 120)
  const savedFollowedAt = Number(payload.followedAt || payload.addedAt)
  return {
    id: `${explicitSource}:${derivedChannelId}`,
    source: explicitSource,
    handle: String(payload.handle || '')
      .trim()
      .slice(0, 80),
    name: (fallbackName || derivedChannelId).slice(0, 120),
    url: rawUrl,
    channelId: derivedChannelId,
    avatarUrl: typeof payload.avatarUrl === 'string' ? payload.avatarUrl : '',
    followedAt:
      Number.isFinite(savedFollowedAt) && savedFollowedAt > 0 ? Math.floor(savedFollowedAt) : now()
  }
}

// No cap: a merge of saved follow files must not drop a saved follow. The follow cap applies to new follows only.
export function mergeCreatorLists(primary, fallback) {
  const merged = []
  const seen = new Set()
  for (const list of [primary, fallback]) {
    for (const c of list) {
      if (!c?.id || seen.has(c.id)) continue
      seen.add(c.id)
      merged.push(c)
    }
  }
  return merged
}

/**
 * Vault-aware persistence for followed Discover creators:
 * plaintext `<storage>/discover.json` (0600) without a vault, or VMK AEAD-encrypted
 * `<storage>/discover.enc` (0600) when a Recovery Vault is configured.
 */
export function createDiscoverStore({
  storage,
  isVaultConfigured = () => false,
  isVaultLocked = () => false,
  encryptAtRest = null,
  decryptAtRest = null
}) {
  const file = join(storage, 'discover.json')
  const encFile = join(storage, 'discover.enc')
  const removePlaintext = () => {
    try {
      unlinkSync(file)
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        logger.warn('discover.json unlink failed:', err?.message || err)
      }
    }
  }

  let encryptedBlocked = false
  // The rejected records of the files read so far, as JSON. Every save writes them behind the creators.
  const rejected = new Set()
  const keepRejected = (list) => list.forEach((c) => rejected.add(JSON.stringify(c)))
  const withRejected = (creators) => [
    ...JSON.parse(JSON.stringify(creators, wholeCharacters)),
    ...[...rejected].map((c) => JSON.parse(c))
  ]

  // The only place that deletes discover.json while a vault is on. Returns `creators` with the follows of that file
  // added. The file goes only when the sealed list, read back, holds every one of those records whole, and only when the
  // file still has the contents that were merged. Otherwise (a full disk, an unreadable file) it stays, and the merged
  // list is still returned: a caller that kept a shorter list would write that over the saved follows.
  function mergePlaintext(creators) {
    if (!isVaultConfigured() || isVaultLocked() || encryptedBlocked || !existsSync(file))
      return creators
    const plain = loadPlaintextCreators(file)
    if (!plain.ok) return creators
    const merged = mergeCreatorLists(creators, plain.creators)
    keepRejected(plain.rejected)
    const records = withRejected(merged)
    try {
      if (saveEncryptedCreators(encFile, records, encryptAtRest)) {
        const sealed = loadEncryptedCreators(encFile, decryptAtRest)
        if (
          sealed.ok &&
          JSON.stringify([...sealed.creators, ...sealed.rejected]) === JSON.stringify(records) &&
          loadPlaintextCreators(file).contents === plain.contents
        )
          removePlaintext()
      }
    } catch (err) {
      logger.error('discover.enc save failed:', err?.message || err)
    }
    return merged
  }

  const rejectedOf = (id) => [...rejected].filter((c) => JSON.parse(c)?.id === id)

  // Whether a discover.json that could not be deleted would bring this creator back at the next unlock.
  function plaintextWouldRestore(id) {
    if (!isVaultConfigured() || !existsSync(file)) return false
    const plain = loadPlaintextCreators(file)
    return !plain.ok || [...plain.creators, ...plain.rejected].some((c) => c?.id === id)
  }

  // `currentCreators`, the sealed list and discover.json as one list; the earlier one wins on the same creator.
  function loadUnlocked(currentCreators) {
    const sealed = loadEncryptedCreators(encFile, decryptAtRest)
    encryptedBlocked = !sealed.ok
    keepRejected(sealed.rejected)
    const creators = mergeCreatorLists(currentCreators, sealed.creators)
    if (sealed.ok) return mergePlaintext(creators)
    return mergeCreatorLists(creators, loadPlaintextCreators(file).creators)
  }

  function loadInitial() {
    if (isVaultConfigured()) return isVaultLocked() ? [] : loadUnlocked([])
    const plain = loadPlaintextCreators(file)
    keepRejected(plain.rejected)
    return plain.creators
  }

  function save(creators) {
    if (!isVaultConfigured()) {
      savePlaintextCreators(file, withRejected(creators))
      return true
    }
    if (encryptedBlocked) {
      logger.error('Refusing to overwrite discover.enc after a prior load/decrypt failure')
      return false
    }
    return !isVaultLocked() && saveEncryptedCreators(encFile, withRejected(creators), encryptAtRest)
  }

  // Saves the list after an unfollow of `id`, without the rejected records of that creator. A failed save keeps them.
  function saveUnfollow(creators, id) {
    const dropped = rejectedOf(id)
    let saved = false
    try {
      for (const c of dropped) rejected.delete(c)
      saved = save(creators)
    } finally {
      if (!saved) for (const c of dropped) rejected.add(c)
    }
    return saved
  }

  function loadForVaultUnlock(currentCreators) {
    return !isVaultConfigured() || isVaultLocked() ? null : loadUnlocked(currentCreators)
  }

  function flushBeforeLock(currentCreators) {
    try {
      if (encryptedBlocked || !isVaultConfigured() || isVaultLocked()) return
      const creators = mergePlaintext(currentCreators)
      if (creators.length > 0) saveEncryptedCreators(encFile, withRejected(creators), encryptAtRest)
    } finally {
      rejected.clear()
    }
  }

  // Another store folder's follow list, read with this store's vault key. Null when any follow file there cannot be
  // read or decrypted (corrupt, another vault, or this vault locked), so the caller keeps that folder.
  function loadFrom(dir) {
    const plainRes = loadPlaintextCreators(join(dir, 'discover.json'))
    if (!plainRes.ok) return null
    const legacyEnc = join(dir, 'discover.enc')
    if (!existsSync(legacyEnc)) return plainRes.creators
    if (!isVaultConfigured() || isVaultLocked()) return null
    const encRes = loadEncryptedCreators(legacyEnc, decryptAtRest)
    return encRes.ok ? mergeCreatorLists(encRes.creators, plainRes.creators) : null
  }

  return {
    loadInitial,
    save,
    saveUnfollow,
    hasRejected: (id) => rejectedOf(id).length > 0,
    mergePlaintext,
    plaintextWouldRestore,
    loadForVaultUnlock,
    flushBeforeLock,
    loadFrom
  }
}
