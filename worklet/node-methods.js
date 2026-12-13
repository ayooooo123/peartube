import { join } from 'node:path'
import { generateRecoveryPhrase } from '../src/mnemonic.js'
import { purgeDirContentsSafe } from '../src/node/safe-dir-scan.js'

const IDLE_WORK_DIRS = ['youtube-work', 'rumble-work', 'soundcloud-work']

function clearIdleWorkDirs(storage, api) {
  if (!storage) return 0
  const activeAcquire = api?.acquirer
    ?.list?.()
    ?.some((j) => j && (j.state === 'queued' || j.state === 'running'))
  if (activeAcquire) return 0
  let freed = 0
  for (const name of IDLE_WORK_DIRS) {
    freed += purgeDirContentsSafe(join(storage, name))
  }
  return freed
}

export function createNodeMethods({
  current,
  isCurrentDesktopNode,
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
    stagedCopies: async ({ drop = false } = {}) =>
      getPeerApi()?.state?.mirror?.stagedCopies({ drop: drop === true }) ?? null,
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
      await (await current()).remove(key)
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
        force,
        retryIfCurrent: isCurrentDesktopNode && (() => isCurrentDesktopNode(n))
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
        protectDirs: [getStorageContext?.()?.castDir],
        importDiscoverFollows: (dir) => getPeerApi()?.state?.discover?.importLegacyFollows(dir)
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
      const n = await current()
      const res = await n.clearCache(key)
      let extraReclaimed = 0
      if (!key) {
        const api = getPeerApi()
        const ext = await api?.external?.clearCache?.().catch(() => ({ reclaimedBytes: 0 }))
        extraReclaimed += Number(ext?.reclaimedBytes) || 0
        extraReclaimed += clearIdleWorkDirs(api?.storage, api)
      }
      update()
      return {
        clearedBytes: Number(res?.clearedBytes) || 0,
        reclaimedBytes: (Number(res?.reclaimedBytes) || 0) + extraReclaimed
      }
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
