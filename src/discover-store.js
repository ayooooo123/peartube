import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DISCOVER_SOURCE_SET } from './discover-feeds.js'
import { readJsonState, writeJsonState } from './state-file.js'
import { logger } from '#logger'

function sanitizeCreatorList(list) {
  return Array.isArray(list)
    ? list.filter(
        (c) =>
          c &&
          DISCOVER_SOURCE_SET.has(c.source) &&
          typeof c.id === 'string' &&
          typeof c.url === 'string'
      )
    : []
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
    return { ok: true, creators: parsed ? sanitizeCreatorList(parsed.creators) : [] }
  } catch (err) {
    logger.error('discover.json load failed:', err?.message || err)
    return { ok: false, creators: [] }
  }
}

function loadEncryptedCreators(file, decryptAtRest) {
  if (typeof decryptAtRest !== 'function') return { ok: true, creators: [] }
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
    return { ok: false, creators: [] }
  }
  if (!envelope) return { ok: true, creators: [] }
  try {
    const decrypted = decryptAtRest(envelope)
    if (!decrypted || typeof decrypted !== 'object' || !Array.isArray(decrypted.creators)) {
      logger.error('discover.enc decryption failed; refusing to overwrite encrypted follow list')
      return { ok: false, creators: [] }
    }
    return { ok: true, creators: sanitizeCreatorList(decrypted.creators) }
  } catch (err) {
    logger.error('discover.enc decryption threw:', err?.message || err)
    return { ok: false, creators: [] }
  }
}

function isLoopbackAvatarHost(rawHost) {
  const host = String(rawHost || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'peartube.ipc' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host.startsWith('127.')
  ) {
    return true
  }
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length)
    return mapped.startsWith('127.') || mapped.startsWith('7f')
  }
  return false
}

export function normalizeCreatorAvatarUrl(raw) {
  const clean = typeof raw === 'string' ? raw.trim() : ''
  const normalized = clean.startsWith('//') ? `https:${clean}` : clean
  if (!/^https?:\/\//i.test(normalized)) return ''
  let parsed
  try {
    parsed = new URL(normalized)
  } catch {
    return ''
  }
  if (isLoopbackAvatarHost(parsed.hostname)) return ''
  return normalized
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
    avatarUrl: normalizeCreatorAvatarUrl(payload.avatarUrl),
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
  // Only allow unlinking discover.json after plaintext was successfully read and merged into a durable discover.enc save.
  let plaintextMerged = false

  function loadInitial() {
    if (!isVaultConfigured()) return loadPlaintextCreators(file).creators
    if (isVaultLocked()) {
      // Never delete discover.json while locked: discover.enc may be corrupt, unreadable, or stale.
      plaintextMerged = false
      return []
    }
    const encRes = loadEncryptedCreators(encFile, decryptAtRest)
    const plainRes = loadPlaintextCreators(file)
    if (!encRes.ok || !plainRes.ok) {
      if (!encRes.ok) encryptedBlocked = true
      plaintextMerged = false
      return mergeCreatorLists(encRes.creators, plainRes.creators)
    }
    encryptedBlocked = false
    const merged = mergeCreatorLists(encRes.creators, plainRes.creators)
    if (saveEncryptedCreators(encFile, merged, encryptAtRest)) {
      plaintextMerged = true
      removePlaintext()
    } else {
      plaintextMerged = false
    }
    return merged
  }

  function save(creators) {
    if (!isVaultConfigured()) {
      savePlaintextCreators(file, creators)
      return true
    }
    if (encryptedBlocked) {
      logger.error('Refusing to overwrite discover.enc after a prior load/decrypt failure')
      return false
    }
    if (!isVaultLocked() && saveEncryptedCreators(encFile, creators, encryptAtRest)) {
      if (plaintextMerged) removePlaintext()
      return true
    }
    return false
  }

  function loadForVaultUnlock(currentCreators) {
    if (!isVaultConfigured() || isVaultLocked()) return null
    const encRes = loadEncryptedCreators(encFile, decryptAtRest)
    const plainRes = loadPlaintextCreators(file)
    if (!encRes.ok || !plainRes.ok) {
      if (!encRes.ok) encryptedBlocked = true
      plaintextMerged = false
      return mergeCreatorLists(
        currentCreators,
        mergeCreatorLists(encRes.creators, plainRes.creators)
      )
    }
    encryptedBlocked = false
    const merged = mergeCreatorLists(
      currentCreators,
      mergeCreatorLists(encRes.creators, plainRes.creators)
    )
    if (saveEncryptedCreators(encFile, merged, encryptAtRest)) {
      plaintextMerged = true
      removePlaintext()
    } else {
      plaintextMerged = false
    }
    return merged
  }

  function flushBeforeLock(currentCreators) {
    if (encryptedBlocked) return
    if (isVaultConfigured() && !isVaultLocked() && currentCreators.length > 0) {
      if (saveEncryptedCreators(encFile, currentCreators, encryptAtRest) && plaintextMerged) {
        removePlaintext()
      }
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

  return { loadInitial, save, loadForVaultUnlock, flushBeforeLock, loadFrom }
}
