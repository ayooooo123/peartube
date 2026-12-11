// Persists channel catalog snapshots (primary + followed channels) so locally downloaded media
// remains visible and playable offline across restarts. Uses plaintext catalog-cache.json when
// no Recovery Vault is configured, and encrypted catalog-cache.enc (VMK AEAD) when Vault is active.
import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { decodeOp } from '../protocol.js'
import { indexChannelRecords } from './sources-view.js'
import { isStreamableAnnounce } from './catalog.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'
import { logger } from '#logger'

export function createCatalogCache(ctx, { storage, extraSources, registerCachedKeys }) {
  const catalogCacheFile = join(storage, 'catalog-cache.json')
  const catalogCacheEncFile = join(storage, 'catalog-cache.enc')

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

  function loadPayload() {
    if (ctx.identity.isVaultConfigured()) {
      removePlaintextCatalogCache()
      if (ctx.identity.isVaultLocked()) return { channels: {}, primary: null }
      const envelope = readDerivedCache(catalogCacheEncFile)
      if (!envelope) return { channels: {}, primary: null }
      try {
        const decrypted = ctx.identity.decryptAtRest?.(envelope)
        if (decrypted && typeof decrypted === 'object') {
          return {
            channels:
              decrypted.channels && typeof decrypted.channels === 'object'
                ? decrypted.channels
                : {},
            primary:
              decrypted.primary && typeof decrypted.primary === 'object' ? decrypted.primary : null
          }
        }
      } catch (err) {
        logger.warn('catalog-cache.enc decrypt failed:', err?.message || err)
      }
      return { channels: {}, primary: null }
    }
    const parsed = readDerivedCache(catalogCacheFile)
    if (!parsed) return { channels: {}, primary: null }
    return {
      channels: parsed.channels && typeof parsed.channels === 'object' ? parsed.channels : {},
      primary: parsed.primary && typeof parsed.primary === 'object' ? parsed.primary : null
    }
  }

  let savedPayload = loadPayload()
  let savedCatalog = savedPayload.channels
  let catalogSaveTimer = null
  let catalogCacheDirty = false

  function hydrateSource(src, cached = savedCatalog[src.key]) {
    if (!cached || !Array.isArray(cached.entries)) return false
    const entriesList = []
    for (const pair of cached.entries) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1]?.type === 'announce') {
        const op = decodeOp(JSON.stringify(pair[1]))
        if (isStreamableAnnounce(op)) {
          entriesList.push({ sub: pair[0], entry: op })
        }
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

  function hydratePrimary(primarySnap = savedPayload.primary) {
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

  hydratePrimary(savedPayload.primary)

  function flush() {
    if (catalogSaveTimer) {
      clearTimeout(catalogSaveTimer)
      catalogSaveTimer = null
    }
    const useVault = ctx.identity.isVaultConfigured()
    if (useVault) {
      removePlaintextCatalogCache()
      if (ctx.identity.isVaultLocked()) {
        catalogCacheDirty = false
        return
      }
    }
    if (!catalogCacheDirty && (!useVault || existsSync(catalogCacheEncFile))) return
    catalogCacheDirty = false
    try {
      const channels = {}
      for (const [k, s] of extraSources) {
        if (!s.hydrated) continue
        channels[k] = {
          syncedAt: s.syncedAt || 0,
          viewKey: s.viewKey || '',
          viewVersion: Number.isInteger(s.viewVersion) ? s.viewVersion : -1,
          viewFork: Number.isInteger(s.viewFork) && s.viewFork >= 0 ? s.viewFork : 0,
          entries: s.entries.map((it) => [it.sub, it.entry]),
          discovered: s.discovered
        }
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
          : savedPayload.primary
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

  function scheduleSave() {
    catalogCacheDirty = true
    if (ctx.life.closing || catalogSaveTimer) return
    catalogSaveTimer = setTimeout(flush, 5_000)
    catalogSaveTimer.unref?.()
  }

  const unsubVaultLock = ctx.identity.onVaultLock(() => {
    // Flush encrypted catalog-cache.enc while VMK is still unlocked (lockListeners run before vault.lock()).
    flush()
    if (catalogSaveTimer) {
      clearTimeout(catalogSaveTimer)
      catalogSaveTimer = null
    }
    catalogCacheDirty = false
    removePlaintextCatalogCache()
  })

  const unsubVaultUnlock = ctx.identity.onVaultUnlock?.(() => {
    savedPayload = loadPayload()
    savedCatalog = savedPayload.channels
    let changed = hydratePrimary(savedPayload.primary)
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
  })

  function deleteChannel(key) {
    delete savedCatalog[key]
  }

  function close() {
    unsubVaultLock?.()
    unsubVaultUnlock?.()
    flush()
  }

  return { hydrateSource, deleteChannel, flush, scheduleSave, close }
}
