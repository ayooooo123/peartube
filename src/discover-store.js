import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DISCOVER_SOURCE_SET } from './discover-feeds.js'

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
  if (!existsSync(file)) return []
  try {
    return sanitizeCreatorList(JSON.parse(readFileSync(file, 'utf8'))?.creators)
  } catch {
    return []
  }
}

function loadEncryptedCreators(file, decryptAtRest) {
  if (typeof decryptAtRest !== 'function' || !existsSync(file)) return []
  try {
    const envelope = JSON.parse(readFileSync(file, 'utf8'))
    return sanitizeCreatorList(decryptAtRest(envelope)?.creators)
  } catch {
    return []
  }
}

function savePlaintextCreators(file, creators) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, JSON.stringify({ version: 1, creators }, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, file)
}

function saveEncryptedCreators(file, creators, encryptAtRest) {
  if (typeof encryptAtRest !== 'function') return false
  const enc = encryptAtRest({ version: 1, creators })
  if (!enc) return false
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, JSON.stringify(enc), { mode: 0o600 })
  renameSync(tmp, file)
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

export function mergeCreatorLists(primary, fallback, maxCreators = 200) {
  const merged = []
  const seen = new Set()
  for (const list of [primary, fallback]) {
    for (const c of list) {
      if (!c?.id || seen.has(c.id)) continue
      seen.add(c.id)
      merged.push(c)
    }
  }
  return merged.slice(0, maxCreators)
}

/**
 * Vault-aware persistence for followed Discover creators:
 * plaintext `<storage>/discover.json` (0600) without a vault, or VMK AEAD-encrypted
 * `<storage>/discover.enc` (0600) when a Recovery Vault is configured.
 */
export function createDiscoverStore({
  storage,
  maxCreators = 200,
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
      if (err?.code !== 'ENOENT') void err
    }
  }

  function loadInitial() {
    if (!isVaultConfigured()) return loadPlaintextCreators(file)
    if (isVaultLocked()) {
      if (existsSync(encFile)) removePlaintext()
      return []
    }
    const merged = mergeCreatorLists(
      loadEncryptedCreators(encFile, decryptAtRest),
      loadPlaintextCreators(file),
      maxCreators
    )
    if (saveEncryptedCreators(encFile, merged, encryptAtRest) || existsSync(encFile)) {
      removePlaintext()
    }
    return merged
  }

  function save(creators) {
    if (!isVaultConfigured()) {
      savePlaintextCreators(file, creators)
      return true
    }
    if (!isVaultLocked() && saveEncryptedCreators(encFile, creators, encryptAtRest)) {
      removePlaintext()
      return true
    }
    if (existsSync(encFile)) removePlaintext()
    return false
  }

  function loadForVaultUnlock(currentCreators) {
    if (!isVaultConfigured() || isVaultLocked()) return null
    const merged = mergeCreatorLists(
      currentCreators,
      mergeCreatorLists(
        loadEncryptedCreators(encFile, decryptAtRest),
        loadPlaintextCreators(file),
        maxCreators
      ),
      maxCreators
    )
    if (saveEncryptedCreators(encFile, merged, encryptAtRest)) removePlaintext()
    return merged
  }

  function flushBeforeLock(currentCreators) {
    if (isVaultConfigured() && !isVaultLocked() && currentCreators.length > 0) {
      if (saveEncryptedCreators(encFile, currentCreators, encryptAtRest)) removePlaintext()
    }
  }

  return { loadInitial, save, loadForVaultUnlock, flushBeforeLock }
}
