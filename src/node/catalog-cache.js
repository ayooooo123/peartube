// Persists channel catalog snapshots (primary + followed channels) incrementally in the shared
// RocksDB local-db column family under `catalog/ch/<channelKey>` and `catalog/primary`.
// Encrypts every CF value with VMK AEAD when Recovery Vault is configured, and migrates legacy
// catalog-cache.json / catalog-cache.enc files on first boot.
import b4a from 'b4a'
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'
import { decodeOp } from '../protocol.js'
import { createDebouncedLock } from './runtime-guards.js'
import { indexChannelRecords } from './sources-view.js'
import { isStreamableAnnounce } from './catalog.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'

const CATALOG_PREFIX = 'catalog/'
const CHANNEL_PREFIX = 'catalog/ch/'
const PRIMARY_KEY = 'catalog/primary'

function isEncryptedEnvelope(obj) {
  return typeof obj?.nonce === 'string' && typeof obj.ct === 'string' && !Array.isArray(obj.entries)
}

function parseJsonSafe(raw) {
  if (!raw) return null
  try {
    const str = typeof raw === 'string' ? raw : b4a.toString(raw)
    return JSON.parse(str)
  } catch {
    return null
  }
}

function buildChannelSnapshot(src) {
  return {
    syncedAt: src.syncedAt || 0,
    viewKey: src.viewKey || '',
    viewVersion: Number.isInteger(src.viewVersion) ? src.viewVersion : -1,
    viewFork: Number.isInteger(src.viewFork) && src.viewFork >= 0 ? src.viewFork : 0,
    entries: src.entries.map((it) => [it.sub, it.entry]),
    discovered: src.discovered
  }
}

export function createCatalogCache(ctx, { storage, extraSources, registerCachedKeys }) {
  const catalogCacheFile = join(storage, 'catalog-cache.json')
  const catalogCacheEncFile = join(storage, 'catalog-cache.enc')
  const flushLock = createDebouncedLock()

  let savedCatalog = {}
  let savedPrimary = null
  let savedPrimaryHead = null // `key:length:fork:count` of the written primary view; null = unknown
  const encryptedCatalog = new Map()
  let encryptedPrimary = null
  let legacyEncEnvelope = null
  const plaintextCfKeys = new Set()

  const dirtyChannels = new Set()
  const deletedChannels = new Set()
  let dirtyPrimary = false // or the head signature of the listing that dirtied it
  let forceReencryptAll = false
  let catalogSaveTimer = null
  const pendingLockFlushes = new Set()
  let legacyFileDirty = false

  function removePlaintextCatalogCache() {
    try {
      unlinkSync(catalogCacheFile)
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        logger.warn('catalog-cache.json cleanup failed:', err?.message || err)
      }
    }
  }

  function readDerivedCache(file) {
    try {
      return readJsonState(file, {
        onMissing: () => null,
        validate: (val) => val !== null && typeof val === 'object' && !Array.isArray(val)
      })
    } catch (err) {
      logger.warn(`catalog cache load failed (${file}):`, err?.message || err)
      // Derived cache: after quarantining a corrupt file aside, allow rebuilding on next flush.
      if (err?.code === 'STATE_FILE_CORRUPT' && err.quarantinePath) {
        clearStateFileBlock(file)
      }
      return null
    }
  }

  function readLegacyPlaintext() {
    const parsed = readDerivedCache(catalogCacheFile)
    if (!parsed) return null
    return {
      channels: parsed.channels && typeof parsed.channels === 'object' ? parsed.channels : {},
      primary: parsed.primary && typeof parsed.primary === 'object' ? parsed.primary : null
    }
  }

  function readLegacyEncryptedEnvelope() {
    const env = readDerivedCache(catalogCacheEncFile)
    return isEncryptedEnvelope(env) ? env : null
  }

  function applyDecryptedLegacyPayload(decrypted) {
    if (!decrypted || typeof decrypted !== 'object') return false
    const channels =
      decrypted.channels && typeof decrypted.channels === 'object' ? decrypted.channels : {}
    const primary =
      decrypted.primary && typeof decrypted.primary === 'object' ? decrypted.primary : null
    let found = false
    for (const [k, snap] of Object.entries(channels)) {
      if (snap && typeof snap === 'object') {
        savedCatalog[k] = snap
        dirtyChannels.add(k)
        found = true
      }
    }
    if (primary) {
      savedPrimary = primary
      dirtyPrimary = true
      found = true
    }
    return found
  }

  function applyEncryptedLegacy(env) {
    try {
      return applyDecryptedLegacyPayload(ctx.identity.decryptAtRest?.(env))
    } catch (err) {
      logger.warn('catalog-cache.enc decrypt failed:', err?.message || err)
      return false
    }
  }

  function loadLegacySyncFallback() {
    if (ctx.identity.isVaultConfigured()) {
      removePlaintextCatalogCache()
      if (ctx.identity.isVaultLocked()) return
      const env = readLegacyEncryptedEnvelope()
      if (env) applyEncryptedLegacy(env)
      return
    }
    const plain = readLegacyPlaintext()
    if (!plain) return
    savedCatalog = plain.channels
    savedPrimary = plain.primary
  }

  function hydrateSource(src, cached = savedCatalog[src.key]) {
    if (!cached || !Array.isArray(cached.entries)) return false
    const entriesList = []
    for (const pair of cached.entries) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1]?.type === 'announce') {
        const op = decodeOp(JSON.stringify(pair[1]))
        if (isStreamableAnnounce(op)) entriesList.push({ sub: pair[0], entry: op })
      }
    }
    indexChannelRecords(src, entriesList, Array.isArray(cached.discovered) ? cached.discovered : [])
    src.hydrated = true
    src.cachedRev = 0
    const cachedViewKey =
      typeof cached.viewKey === 'string' && cached.viewKey.length === 64
        ? cached.viewKey.toLowerCase()
        : ''
    const cachedViewVersion =
      Number.isInteger(cached.viewVersion) && cached.viewVersion > 0 ? cached.viewVersion : -1
    const cachedViewFork =
      Number.isInteger(cached.viewFork) && cached.viewFork >= 0 ? cached.viewFork : 0
    src.viewKey = cachedViewKey
    src.viewVersion = cachedViewKey ? cachedViewVersion : -1
    src.viewFork = cachedViewKey ? cachedViewFork : -1
    src.syncedAt = Number(cached.syncedAt) || 0
    return true
  }

  function hydratePrimary(primarySnap = savedPrimary) {
    if (!primarySnap || primarySnap.key !== ctx.channel.primaryKey) return false
    if (!Array.isArray(primarySnap.entries) || ctx.channel.primaryCache.entries.length > 0) {
      return false
    }
    const entriesList = []
    for (const pair of primarySnap.entries) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1]?.type === 'announce') {
        const op = decodeOp(JSON.stringify(pair[1]))
        if (isStreamableAnnounce(op)) {
          entriesList.push({ sub: pair[0], entry: op })
          ctx.replication.registerKey(op.blobs, `channel:${ctx.channel.primaryKey}`)
        }
      }
    }
    if (entriesList.length === 0) return false
    indexChannelRecords(
      ctx.channel.primaryCache,
      entriesList,
      Array.isArray(primarySnap.discovered) ? primarySnap.discovered : []
    )
    ctx.channel.markHasEntries()
    return true
  }

  function ingestCfRow(row, useVault, locked) {
    const parsed = parseJsonSafe(row.value)
    if (!parsed || typeof parsed !== 'object') return
    const isPrimary = row.key === PRIMARY_KEY
    const chKey = row.key.startsWith(CHANNEL_PREFIX) ? row.key.slice(CHANNEL_PREFIX.length) : ''
    if (!isPrimary && !chKey) return

    if (isEncryptedEnvelope(parsed)) {
      if (isPrimary) encryptedPrimary = parsed
      else encryptedCatalog.set(chKey, parsed)
      if (!useVault || locked) return
      const dec = ctx.identity.decryptAtRest?.(parsed)
      if (!dec || typeof dec !== 'object') return
      if (isPrimary) savedPrimary = dec
      else savedCatalog[chKey] = dec
      return
    }

    plaintextCfKeys.add(row.key)
    if (useVault) {
      if (!locked) {
        if (isPrimary) {
          savedPrimary = parsed
          dirtyPrimary = true
        } else {
          savedCatalog[chKey] = parsed
          dirtyChannels.add(chKey)
        }
      }
      return
    }
    if (isPrimary) savedPrimary = parsed
    else savedCatalog[chKey] = parsed
  }

  async function ready() {
    if (!ctx.localDb) return
    const useVault = ctx.identity.isVaultConfigured()
    const locked = ctx.identity.isVaultLocked()
    if (useVault) removePlaintextCatalogCache()

    const rows = await ctx.localDb.scanPrefix(CATALOG_PREFIX)
    if (rows.length > 0) {
      for (const row of rows) ingestCfRow(row, useVault, locked)
      // Never leave plaintext CF records on disk when vault is configured and locked.
      if (useVault && locked && plaintextCfKeys.size > 0) {
        const dels = [...plaintextCfKeys].map((key) => ({ type: 'del', key }))
        plaintextCfKeys.clear()
        await ctx.localDb.batch(dels).catch((err) => {
          logger.debug('catalog-cache plaintext CF scrub failed:', err?.message || err)
        })
      }
      hydratePrimary(savedPrimary)
      return
    }

    // One-time automatic migration from legacy disk files when local-db has no catalog/ keys yet.
    if (useVault) {
      const env = readLegacyEncryptedEnvelope()
      if (env) {
        if (locked) {
          legacyEncEnvelope = env
        } else {
          if (applyEncryptedLegacy(env)) forceReencryptAll = true
        }
      }
    } else {
      const plain = readLegacyPlaintext()
      if (plain) applyDecryptedLegacyPayload(plain)
    }
    hydratePrimary(savedPrimary)
  }

  function serializeRecord(snap, useVault) {
    if (!useVault) return { raw: JSON.stringify(snap), env: null }
    const enc = ctx.identity.encryptAtRest?.(snap)
    if (!enc) return null
    const env = { version: 1, nonce: enc.nonce, ct: enc.ct }
    return { raw: JSON.stringify(env), env }
  }

  function collectBatchOps({ forceAll = false } = {}) {
    const useVault = ctx.identity.isVaultConfigured()
    if (useVault) {
      removePlaintextCatalogCache()
      if (ctx.identity.isVaultLocked()) {
        dirtyChannels.clear()
        deletedChannels.clear()
        dirtyPrimary = false
        return []
      }
    }

    const rewriteAll = forceAll || forceReencryptAll
    const ops = []
    const writtenKeys = new Set()

    for (const k of deletedChannels) {
      const cfKey = `${CHANNEL_PREFIX}${k}`
      ops.push({ type: 'del', key: cfKey })
      writtenKeys.add(cfKey)
      plaintextCfKeys.delete(cfKey)
      encryptedCatalog.delete(k)
    }

    const keysToWrite = rewriteAll
      ? new Set([...dirtyChannels, ...extraSources.keys(), ...Object.keys(savedCatalog)])
      : new Set(dirtyChannels)

    for (const k of keysToWrite) {
      if (deletedChannels.has(k)) continue
      const src = extraSources.get(k)
      const snap = src?.hydrated ? buildChannelSnapshot(src) : savedCatalog[k]
      if (!snap) continue
      const encoded = serializeRecord(snap, useVault)
      if (!encoded) return []
      const cfKey = `${CHANNEL_PREFIX}${k}`
      savedCatalog[k] = snap
      if (encoded.env) {
        encryptedCatalog.set(k, encoded.env)
        plaintextCfKeys.delete(cfKey)
      } else {
        plaintextCfKeys.add(cfKey)
      }
      ops.push({ type: 'put', key: cfKey, value: encoded.raw })
      writtenKeys.add(cfKey)
    }

    if (dirtyPrimary || rewriteAll) {
      const primaryEntries = ctx.channel.primaryCache.entries
      const primary =
        primaryEntries.length > 0
          ? {
              key: ctx.channel.primaryKey,
              syncedAt: Date.now(),
              entries: primaryEntries.map((it) => [it.sub, it.entry]),
              discovered: ctx.channel.primaryCache.discovered || []
            }
          : savedPrimary
      if (primary) {
        const encoded = serializeRecord(primary, useVault)
        if (!encoded) return []
        savedPrimary = primary
        savedPrimaryHead = typeof dirtyPrimary === 'string' ? dirtyPrimary : null
        if (encoded.env) {
          encryptedPrimary = encoded.env
          plaintextCfKeys.delete(PRIMARY_KEY)
        } else {
          plaintextCfKeys.add(PRIMARY_KEY)
        }
        ops.push({ type: 'put', key: PRIMARY_KEY, value: encoded.raw })
        writtenKeys.add(PRIMARY_KEY)
      }
    }

    if (useVault && plaintextCfKeys.size > 0) {
      for (const stalePlainKey of [...plaintextCfKeys]) {
        if (!writtenKeys.has(stalePlainKey)) {
          ops.push({ type: 'del', key: stalePlainKey })
          plaintextCfKeys.delete(stalePlainKey)
        }
      }
    }

    dirtyChannels.clear()
    deletedChannels.clear()
    dirtyPrimary = false
    forceReencryptAll = false
    return ops
  }

  function flushLegacyFiles() {
    const useVault = ctx.identity.isVaultConfigured()
    if (useVault) {
      removePlaintextCatalogCache()
      if (ctx.identity.isVaultLocked()) {
        legacyFileDirty = false
        return
      }
    }
    if (!legacyFileDirty && (!useVault || existsSync(catalogCacheEncFile))) return
    legacyFileDirty = false
    try {
      const channels = {}
      for (const [k, s] of extraSources) {
        if (!s.hydrated) continue
        channels[k] = buildChannelSnapshot(s)
      }
      const primaryEntries = ctx.channel.primaryCache.entries
      const primary =
        primaryEntries.length > 0
          ? {
              key: ctx.channel.primaryKey,
              syncedAt: Date.now(),
              entries: primaryEntries.map((it) => [it.sub, it.entry]),
              discovered: ctx.channel.primaryCache.discovered || []
            }
          : savedPrimary
      const payload = primary ? { version: 1, channels, primary } : { version: 1, channels }
      if (useVault) {
        const enc = ctx.identity.encryptAtRest?.(payload)
        if (!enc) return
        writeJsonState(
          catalogCacheEncFile,
          { version: 1, nonce: enc.nonce, ct: enc.ct },
          { mode: 0o600, spaces: 0 }
        )
      } else {
        writeJsonState(catalogCacheFile, payload, { mode: 0o600, spaces: 0 })
      }
    } catch (err) {
      logger.warn('catalog cache flush failed:', err?.message || err)
    }
  }

  async function flush({ forceAll = false } = {}) {
    if (catalogSaveTimer) {
      clearTimeout(catalogSaveTimer)
      catalogSaveTimer = null
    }
    if (!ctx.localDb) return flushLegacyFiles()
    if (forceAll) forceReencryptAll = true
    const acquired = await flushLock.lock()
    if (!acquired) return
    try {
      const ops = collectBatchOps()
      if (ops.length > 0) await ctx.localDb.batch(ops)
    } catch (err) {
      savedPrimaryHead = null // the snapshot may not have landed: the next listing writes it again
      logger.debug('catalog-cache local-db flush failed:', err?.message || err)
    } finally {
      flushLock.unlock()
    }
  }

  function scheduleSave(target, primaryHead = null) {
    if (target === 'primary') {
      if (!dirtyPrimary && primaryHead && primaryHead === savedPrimaryHead) return
      dirtyPrimary = primaryHead || true
    } else if (typeof target === 'string' && target.length > 0) {
      deletedChannels.delete(target)
      dirtyChannels.add(target)
    } else {
      for (const [k, s] of extraSources) {
        if (s.hydrated) dirtyChannels.add(k)
      }
      if (ctx.channel.primaryCache.entries.length > 0 || savedPrimary) dirtyPrimary = true
    }
    legacyFileDirty = true
    if (ctx.life.closing || catalogSaveTimer) return
    catalogSaveTimer = setTimeout(() => {
      catalogSaveTimer = null
      void flush()
    }, 5_000)
    catalogSaveTimer.unref?.()
  }

  const unsubVaultSetup = ctx.identity.onVaultSetup?.(() => {
    removePlaintextCatalogCache()
    forceReencryptAll = true
    scheduleSave()
  })

  const unsubVaultLock = ctx.identity.onVaultLock(() => {
    if (catalogSaveTimer) {
      clearTimeout(catalogSaveTimer)
      catalogSaveTimer = null
    }
    removePlaintextCatalogCache()
    if (!ctx.localDb) {
      flushLegacyFiles()
      return
    }
    // Encrypt synchronously while VMK is still unlocked (lockListeners run right before vault.lock()).
    const ops = collectBatchOps({ forceAll: true })
    if (ops.length > 0) {
      const p = ctx.localDb.batch(ops).catch((err) => {
        logger.debug('catalog-cache vault-lock flush failed:', err?.message || err)
      })
      pendingLockFlushes.add(p)
      p.finally(() => pendingLockFlushes.delete(p))
    }
  })

  const unsubVaultUnlock = ctx.identity.onVaultUnlock?.(() => {
    if (!ctx.localDb) {
      loadLegacySyncFallback()
    } else {
      if (legacyEncEnvelope) {
        const dec = ctx.identity.decryptAtRest?.(legacyEncEnvelope)
        legacyEncEnvelope = null
        if (applyDecryptedLegacyPayload(dec)) forceReencryptAll = true
      }
      if (encryptedPrimary) {
        const dec = ctx.identity.decryptAtRest?.(encryptedPrimary)
        if (dec && typeof dec === 'object') savedPrimary = dec
      }
      for (const [k, env] of encryptedCatalog) {
        const dec = ctx.identity.decryptAtRest?.(env)
        if (dec && typeof dec === 'object') savedCatalog[k] = dec
      }
    }
    let changed = hydratePrimary(savedPrimary)
    for (const [k, s] of extraSources) {
      if (s.hydrated) continue
      if (hydrateSource(s, savedCatalog[k])) {
        registerCachedKeys(s)
        changed = true
      }
    }
    if (changed) {
      ctx.channel.bumpView()
      ctx.update()
    }
    if (forceReencryptAll || dirtyChannels.size > 0 || dirtyPrimary) scheduleSave()
  })

  function deleteChannel(key) {
    delete savedCatalog[key]
    encryptedCatalog.delete(key)
    dirtyChannels.delete(key)
    deletedChannels.add(key)
    legacyFileDirty = true
  }

  async function close() {
    unsubVaultLock?.()
    unsubVaultUnlock?.()
    unsubVaultSetup?.()
    if (catalogSaveTimer) {
      clearTimeout(catalogSaveTimer)
      catalogSaveTimer = null
    }
    await flush()
    if (pendingLockFlushes.size > 0) await Promise.allSettled([...pendingLockFlushes])
    await flushLock.flush()
    flushLock.destroy()
  }

  if (!ctx.localDb) {
    loadLegacySyncFallback()
    hydratePrimary(savedPrimary)
  }

  return { ready, hydrateSource, deleteChannel, flush, scheduleSave, close }
}
