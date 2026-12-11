import { generateRecoveryPhrase } from '../src/mnemonic.js'

export function createNodeMethods({
  current,
  send,
  update,
  withDownload,
  getPeerApi,
  ensureCast,
  castOnLan,
  getStorageContext
}) {
  return {
    // `downloadUrl` saves a film through the loopback API, which names it by sniffing its container
    // (Content-Disposition), so the apps save with the right extension without sniffing bytes themselves.
    search: async ({ id = null, source = null, query = null, limit = 0, offset = 0 } = {}) =>
      (await (await current()).search(id, { source, query, limit, offset })).map(withDownload),
    // Relays this device does not follow, searched by words in any order and/or a media id (src/search.js). Rows carry
    // `magnetUrl`: play one with openUri. The same query again within 10 s returns the answers that arrived since;
    // after that it asks the relays again.
    searchGlobal: async ({ query = '', id = null, limit = 0 } = {}) =>
      (await current()).searchGlobal({ query, id, limit }),
    focusSource: async ({ key }) => ({ ok: await (await current()).focusSource(key) }),
    // Mirror downloads in `<storage>/staging`: copies of items the library holds whole, and files of items since
    // removed. `drop` / `dropRemoved` delete those (src/mirror.js `stagedCopies`). Null when no mirror runs.
    stagedCopies: async ({ drop = false, dropRemoved = false } = {}) => {
      const mirror = getPeerApi()?.state?.mirror
      if (!mirror) return null
      return mirror.stagedCopies({ drop: Boolean(drop), dropRemoved: Boolean(dropRemoved) })
    },
    setPlayerActive: async ({ active }) => (await current()).setPlayerActive(active),
    warm: async ({ key, full = false }) => {
      const n = await current()
      const entry = await n.findEntry(key)
      if (entry) await n.warm(entry, { full: Boolean(full) })
      return { ok: Boolean(entry) }
    },
    addSource: async (params) => {
      const n = await current()
      const source = await n.addSource(params)
      return { source, sources: n.listSources(), discovered: await n.discoveredSources() }
    },
    removeSource: async ({ key }) => {
      const n = await current()
      const res = await n.removeSource(key)
      return { ...res, sources: n.listSources(), discovered: await n.discoveredSources() }
    },
    remove: async ({ key }) => {
      const n = await current()
      const entry = (await n.search(String(key).split('/')[0])).find((e) => e.key === key)
      await n.remove(key)
      // A file this device saved goes with its item, as on the relay (src/http.js removeEntries).
      if (entry?.id && entry.sha256) {
        await getPeerApi()
          ?.state?.mirror?.forgetImported([{ id: entry.id, sha256: entry.sha256 }])
          .catch(() => {})
      }
      update()
      return { removed: true, key }
    },
    identity: async ({ revealMnemonic = false } = {}) =>
      (await current()).identity({ revealMnemonic }),
    ensureVault: async () => {
      const n = await current()
      const res = n.ensureVault()
      update()
      return res
    },
    vaultStatus: async () => (await current()).vaultStatus(),
    vaultSetup: async (params) => {
      const n = await current()
      const res = n.setupVault(params)
      send({ event: 'vault', vault: res.status })
      update()
      return res
    },
    vaultUnlock: async (params) => {
      const n = await current()
      const res = n.unlockVault(params)
      send({ event: 'vault', vault: res.status })
      update()
      return res
    },
    vaultLock: async () => {
      const n = await current()
      const st = n.lockVault()
      send({ event: 'vault', vault: st })
      update()
      return st
    },
    vaultAddSlot: async (params) => {
      const n = await current()
      const slot = n.addVaultSlot(params)
      send({ event: 'vault', vault: n.vaultStatus() })
      update()
      return slot
    },
    vaultRemoveSlot: async ({ id, force = false } = {}) => {
      const n = await current()
      const res = n.removeVaultSlot(id, { force })
      send({ event: 'vault', vault: n.vaultStatus() })
      update()
      return res
    },
    vaultSealPending: async ({ record } = {}) => (await current()).sealPending(record),
    accountSyncStatus: async () => (await current()).accountSyncStatus(),
    accountState: async () => (await current()).accountState(),
    accountGet: async ({ key } = {}) => (await current()).accountGet(key),
    accountMergePlan: async ({ localSnapshot, local } = {}) =>
      (await current()).accountMergePlan(localSnapshot ?? local ?? {}),
    accountPut: async ({ key, value } = {}) => {
      const n = await current()
      const res = await n.accountPut(key, value)
      if (res?.queued) send({ event: 'vault', vault: n.vaultStatus() })
      else send({ event: 'account' })
      return res
    },
    accountDelete: async ({ key } = {}) => {
      const n = await current()
      const res = await n.accountDelete(key)
      if (res?.queued) send({ event: 'vault', vault: n.vaultStatus() })
      else send({ event: 'account' })
      return res
    },
    pairStart: async (params) => (await current()).pairStart(params),
    pairCancel: async ({ reason = 'cancelled' } = {}) => (await current()).pairCancel(reason),
    pairStatus: async () => (await current()).pairStatus(),
    pairApprove: async ({ requestId = '' } = {}) => (await current()).pairApprove(requestId),
    pairDeny: async ({ requestId = '', reason = 'denied' } = {}) =>
      (await current()).pairDeny(requestId, reason),
    pairJoin: async (params) => (await current()).pairJoin(params),
    pairAccept: async (params) => (await current()).pairAccept(params),
    generateRecoveryPhrase: async ({ wordCount = 12 } = {}) => generateRecoveryPhrase(wordCount),
    claimDevice: async ({ masterSeed = '', mnemonic = '', alias = '' } = {}) => {
      const n = await current()
      const res = masterSeed
        ? await n.claimWithSeed(masterSeed, { alias })
        : await n.claimWithMnemonic(mnemonic, { alias })
      if (!res.reopenNeeded) await n.accountClaimDevice(alias).catch(() => {})
      update()
      return res
    },
    migrateLocalLibrary: async ({ legacyDirs = [], cleanupGhosts = true, force = false } = {}) => {
      const n = await current()
      const res = await n.migrateLocalLibrary({
        legacyDirs,
        cleanupGhosts,
        force
      })
      if (res.migrated > 0 || res.cleanedSources.length > 0) update()
      return res
    },
    // Copies owned media out of pre-unification store folders, then deletes each folder whose copy finished.
    reclaimLegacyStorage: async ({ legacyDirs = [] } = {}) => {
      const res = await (
        await current()
      ).reclaimLegacyStorage({
        legacyDirs,
        protectDirs: [getStorageContext?.()?.castDir]
      })
      if (res.migrated > 0 || res.removed > 0) update()
      return res
    },
    renameWriter: async ({ writer, name = '', alias = '' }) => {
      const res = await (await current()).renameWriter(writer, name || alias)
      update()
      return res
    },
    revokeWriter: async ({ writer, purgeEntries = false }) => {
      const res = await (await current()).revokeWriter(writer, { purgeEntries })
      update()
      return res
    },
    rotateEpoch: async () => {
      const res = await (await current()).rotateEpoch()
      update()
      return res
    },
    clearCache: async ({ key = null } = {}) => {
      const res = await (await current()).clearCache(key)
      update()
      return res
    },
    pin: async ({ key, on = true } = {}) => {
      const res = await (await current()).pin(key, on)
      update()
      return res
    },
    pins: async () => (await current()).pins(),
    storageBreakdown: async () => (await current()).storageBreakdown(getStorageContext?.() || {}),
    setCacheMax: async ({ maxBytes = 0 } = {}) => {
      const cacheMaxBytes = (await current()).setCacheMaxBytes(maxBytes)
      getPeerApi()
        ?.external?.applyNodeState?.()
        .catch(() => {})
      update()
      return { cacheMaxBytes }
    },
    castStatus: async () => (await ensureCast()).status(),
    // The cast status plus `pairedId`, the saved receiver the pairing produced.
    castPair: async (params) => {
      const c = await castOnLan()
      const rec = await c.pairReceiver(params)
      return { ...c.status(), pairedId: rec?.id || '' }
    },
    castRemove: async ({ id }) => {
      const c = await ensureCast()
      c.removeReceiver(id)
      return c.status()
    },
    castPlay: async (params) => (await castOnLan()).castPlay(params),
    castAttach: async (params) => (await castOnLan()).castAttach(params),
    castControl: async (params) => (await ensureCast()).castControl(params),
    castStop: async (params) => (await ensureCast()).castStop(params),
    receiverReportState: async (params) =>
      (await ensureCast()).reportLocalReceiverState(params.state || params)
  }
}
