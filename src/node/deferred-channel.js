import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { isEmptyViewHead } from './dry-run.js'
import { logger } from '#logger'

// Probing a missing core must not create it: a core created by key never learns its signer.
async function hasChannelCore(store, keyHex) {
  return Boolean(await store.storage.hasCore(hypercoreCrypto.discoveryKey(b4a.from(keyHex, 'hex'))))
}

// True while this device may write but holds nothing of the channel yet: its first write needs the channel's first
// record, which any device or relay that has a copy can send. The vault names the channel this device holds; while
// the vault is locked its record is not open, so the sealed metadata answers for it.
export function channelWaitsForCopy(ctx, { channel, isGuest, primaryKey }) {
  const vaultChannelKey =
    ctx.identity.idVault?.channelKey || ctx.identity.vaultMetadata()?.channelKey || ''
  return !isGuest && !channel.writable && vaultChannelKey === primaryKey && isEmptyViewHead(channel)
}

// While the vault is locked, a channel that this device was creating (identity.json `newChannel` equals the vault's
// channelKey) and whose core is not in the store yet must not open by key: that would write a signerless core and
// join record before unlock can found it with its genesis signer.
export async function resolveLockedChannel(ctx, targetKey, openReal) {
  const meta = ctx.identity.vaultMetadata()
  // The vault names the account this device holds now. `founded` can still name the account it held before a
  // link, because a link writes identity.json and vault.enc one after the other. The vault wins here: opening
  // the founded channel would show another account's channel and a write could later land in it.
  const resolvedKey =
    targetKey || meta?.channelKey || ctx.identity.foundedKey() || meta?.founded || null
  if (
    resolvedKey &&
    meta?.channelKey === resolvedKey &&
    ctx.identity.newChannelKey() === resolvedKey &&
    !(await hasChannelCore(ctx.storage.store, resolvedKey))
  ) {
    return { deferred: createDeferredChannel(ctx, resolvedKey, openReal) }
  }
  return { targetKey: resolvedKey }
}

function createDeferredChannel(ctx, primaryKey, openReal) {
  let live = null
  let opening = null
  let closed = false
  let usePrimaryChannel = false
  let viewEpoch = 1
  const emptyCache = { entries: [], byId: new Map(), discovered: [] }
  const emptyWriters = new Map()
  const emptyLanded = new Map()

  async function openAfterUnlock() {
    const undoStart = ctx.undo.length
    try {
      const opened = await openReal()
      ctx.undo.length = undoStart
      if (closed || ctx.life.closing) {
        await opened.close().catch((err) => {
          void err
        })
        return
      }
      live = opened
      if (usePrimaryChannel) live.markUsePrimary()
      if ((ctx.net?.isStarted?.() ?? false) && live.usePrimary()) {
        ctx.net.joinOverlayTopic(
          `channel:${primaryKey}`,
          live.channel.key,
          live.channel.discoveryKey
        )
      }
      ctx.update()
    } catch (err) {
      const added = ctx.undo.splice(undoStart)
      for (const fn of added.reverse()) {
        try {
          await fn()
        } catch (undoErr) {
          void undoErr
        }
      }
      throw err
    }
  }

  function ensureOpen() {
    if (live || closed || ctx.life.closing || ctx.identity.isVaultLocked()) return opening
    if (!opening) {
      const pending = openAfterUnlock().finally(() => {
        if (opening === pending) opening = null
      })
      opening = pending
    }
    return opening
  }

  const unsubUnlock = ctx.identity.onVaultUnlock?.(() => {
    ensureOpen()?.catch((err) => logger.warn('deferred channel open failed:', err?.message || err))
  })

  async function whenReady() {
    if (live) return
    const pending = ensureOpen()
    if (pending) await pending
  }

  async function requireLive() {
    await whenReady()
    if (!live) throw new Error('Vault is locked')
    return live
  }

  async function close() {
    closed = true
    unsubUnlock?.()
    if (opening) {
      await opening.catch((err) => {
        void err
      })
    }
    if (live) {
      const open = live
      live = null
      await open.close()
    }
  }

  return {
    get channel() {
      return live?.channel || null
    },
    isGuest: false,
    primaryKey,
    get createdHere() {
      return live ? live.createdHere : false
    },
    waitsForUnlock: () => !live,
    waitsForCopy: () => (live ? live.waitsForCopy() : false),
    whenReady,
    get wakeup() {
      return live?.wakeup || null
    },
    get writerCores() {
      return live ? live.writerCores : emptyWriters
    },
    get landedCores() {
      return live ? live.landedCores : emptyLanded
    },
    get primaryCache() {
      return live ? live.primaryCache : emptyCache
    },
    mirrorLanding: (...args) => live?.mirrorLanding(...args),
    releaseLanding: (...args) => live?.releaseLanding(...args),
    syncWriterCores: async () => {
      await whenReady()
      if (live) await live.syncWriterCores()
    },
    refreshPrimaryCache: async (opts) => {
      await whenReady()
      if (live) await live.refreshPrimaryCache(opts)
    },
    currentChannelEpoch: async () => {
      await whenReady()
      return live ? live.currentChannelEpoch() : 1
    },
    publishSource: async (opts) => (await requireLive()).publishSource(opts),
    unpublishSource: async (key) => (await requireLive()).unpublishSource(key),
    publishedSources: async () => {
      await whenReady()
      return live ? live.publishedSources() : []
    },
    remove: async (key) => (await requireLive()).remove(key),
    append: async (op, opts) => (await requireLive()).append(op, opts),
    localRole: async () => {
      await whenReady()
      return live ? live.localRole() : null
    },
    listWriters: async () => {
      await whenReady()
      return live ? live.listWriters() : []
    },
    grantWriter: async (writerKey, opts) => (await requireLive()).grantWriter(writerKey, opts),
    revokeWriter: async (writerKey) => (await requireLive()).revokeWriter(writerKey),
    findingPeers: () => (live ? live.findingPeers() : () => () => {}),
    usePrimary: () => (live ? live.usePrimary() : false),
    markUsePrimary: () => {
      usePrimaryChannel = true
      live?.markUsePrimary()
    },
    hasEntries: () => (live ? live.hasEntries() : false),
    markHasEntries: () => {
      live?.markHasEntries()
    },
    viewEpoch: () => (live ? live.viewEpoch() : viewEpoch),
    bumpView: () => {
      if (live) live.bumpView()
      else viewEpoch++
    },
    close
  }
}
