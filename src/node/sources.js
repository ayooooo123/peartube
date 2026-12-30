import { cleanText, parseUri } from '../protocol.js'
import { applied } from './channel.js'
import { createCatalogCache } from './catalog-cache.js'
import { createKeyOrder } from './key-order.js'
import { openSourceBee } from './sources-open.js'
import { logger } from '#logger'
import { createDebouncedLock, createSyncLimiter } from './runtime-guards.js'
import {
  applyDiffChanges,
  diffChannelView,
  inFirstSync,
  indexChannelRecords,
  renewTries,
  RETRY_MS,
  runSourceRotationPass,
  scanChannelView,
  viewHeadInfo
} from './sources-view.js'

export async function createSources(ctx) {
  const { storage, worklet: isWorklet, maxActiveSources, sources: initialSources = [] } = ctx.opts

  // O(1) active channel pool: even with 1,000+ followed channels, keep at most `activeSourceCap` Autobees
  // and overlay topics open in RAM while hibernated channels serve instant cached views and rotate smoothly.
  const activeSourceCap = Math.max(1, Number(maxActiveSources) || (isWorklet ? 8 : 24))
  const extraSources = new Map()
  // Follows and unfollows of each channel, one after another in request order.
  const inKeyOrder = createKeyOrder()
  const activeSources = new Set()
  let primaryAlias = ''
  let touchClock = 0

  let lastSwarmFlushAt = 0

  function registerCachedKeys(src) {
    if (src.keysRegistered) return
    const scopeId = `channel:${src.key}`
    for (const { entry } of src.entries) ctx.replication.registerKey(entry.blobs, scopeId)
    src.keysRegistered = true
  }

  const catalogCache = createCatalogCache(ctx, { storage, extraSources, registerCachedKeys })
  await catalogCache.ready()
  const flushCatalogCache = catalogCache.flush
  const scheduleCatalogSave = catalogCache.scheduleSave
  const syncLimiter = ctx.guards?.syncLimiter || createSyncLimiter(isWorklet ? 2 : 4)
  const ownsSyncLimiter = !ctx.guards?.syncLimiter

  const registerKey = (blobs, scopeId) => ctx.replication.registerKey(blobs, scopeId)

  function commitSync(src, revSnap, head, bumped) {
    const prevKey = src.viewKey
    const prevVer = src.viewVersion
    const prevFork = src.viewFork
    src.cachedRev = revSnap
    src.viewKey = head.key
    src.viewVersion = head.length
    src.viewFork = head.fork
    src.hydrated = true
    src.syncedAt = Date.now()
    scheduleCatalogSave(src.key)
    if (bumped) ctx.channel.bumpView()
    if (prevVer !== head.length || prevKey !== head.key || prevFork !== head.fork) ctx.update()
  }

  async function runRefreshSourceCache(src, { waitSync = true, force = false } = {}) {
    if (!src?.bee || ctx.life.closing) return
    if (force) {
      if (src.hydrated && Date.now() - lastSwarmFlushAt > 10_000) {
        lastSwarmFlushAt = Date.now()
        await Promise.race([
          ctx.net.swarm.flush().catch(() => {}),
          new Promise((r) => setTimeout(r, 3_000))
        ])
      }
      for (const session of ctx.replication.getWakeupSessions(`channel:${src.key}`, src.bee.key, {
        discoveryKey: src.bee.discoveryKey
      })) {
        try {
          session.broadcastLookup()
        } catch (err) {
          void err
        }
      }
      await Promise.race([
        src.bee.update().catch(() => {}),
        new Promise((r) => setTimeout(r, 2_000))
      ])
    } else if (waitSync) {
      await applied(src.bee)
    }
    if (!src.bee || ctx.life.closing) return
    if (!src.bee.view.head()) await src.bee.view.ready()
    if (!src.bee || ctx.life.closing) return

    const revSnap = src.rev
    const snap = src.bee.view.snapshot()
    try {
      const info = viewHeadInfo(snap)
      const currentViewKey = info ? info.key : ''
      const version = info ? info.length : 0
      const fork = info ? info.fork : 0
      // Genesis (length 0) means this follower has not applied any blocks yet: preserve cached snapshot.
      if (version === 0) {
        if (src.hydrated) src.cachedRev = -1
        return
      }

      const sameHead =
        Boolean(currentViewKey) &&
        src.viewKey === currentViewKey &&
        src.viewVersion === version &&
        src.viewFork === fork
      if (src.hydrated && sameHead) {
        src.cachedRev = revSnap
        return
      }

      const canDiff =
        src.hydrated &&
        Boolean(currentViewKey) &&
        src.viewKey === currentViewKey &&
        src.viewFork === fork &&
        src.viewVersion > 0 &&
        version > src.viewVersion
      const head = { key: currentViewKey, length: version, fork }
      if (canDiff) {
        let diffOps = null
        try {
          diffOps = await diffChannelView(snap, src.viewVersion, currentViewKey, ctx.backoff)
        } catch (err) {
          // Sparse followers or peers missing historical view blocks at `prevVersion` can hit
          // BLOCK_NOT_AVAILABLE or REQUEST_TIMEOUT on the diff; fall through to a clean full scan.
          if (err?.code !== 'BLOCK_NOT_AVAILABLE' && err?.code !== 'REQUEST_TIMEOUT') throw err
        }
        if (diffOps !== null) {
          const changed = applyDiffChanges(src, diffOps, registerKey)
          if (changed !== null) {
            commitSync(src, revSnap, head, changed)
            return
          }
        }
      }

      let scan
      try {
        scan = await scanChannelView(snap, src.key, registerKey, ctx.backoff)
      } catch (err) {
        if (err?.code !== 'REQUEST_TIMEOUT') throw err
        src.cachedRev = -1
        return
      }
      const prevCount = src.entries.length
      indexChannelRecords(src, scan.entriesList, scan.discoveredList, { merge: false })
      src.discoveredBySub = scan.discoveredBySub
      src.keysRegistered = true
      const bumped =
        scan.entriesList.length !== prevCount ||
        src.viewKey !== currentViewKey ||
        src.viewVersion !== version ||
        src.viewFork !== fork
      commitSync(src, revSnap, head, bumped)
    } finally {
      await snap.close().catch(() => {})
    }
  }

  async function refreshSourceCache(src, opts = {}) {
    if (!src?.bee || ctx.life.closing) return
    if (opts.force) src.pendingForceRefresh = true
    const acquired = await src.refreshLock.lock()
    if (!acquired) return
    try {
      const force = Boolean(opts.force || src.pendingForceRefresh)
      src.pendingForceRefresh = false
      await runRefreshSourceCache(src, { ...opts, force })
    } finally {
      src.refreshLock.unlock()
    }
  }

  function ensureSourceRecord(key, alias = '') {
    let src = extraSources.get(key)
    if (src) {
      if (alias) src.alias = alias
      return { src, existed: true }
    }
    src = {
      key,
      kind: 'channel',
      alias,
      bee: null,
      opening: null,
      closing: null,
      rev: 0,
      cachedRev: -1,
      viewKey: '',
      viewVersion: -1,
      viewFork: -1,
      hydrated: false,
      keysRegistered: false,
      refreshLock: createDebouncedLock(),
      pendingForceRefresh: false,
      touchedAt: 0,
      syncedAt: 0,
      lookedAt: 0,
      tries: 0,
      settled: false,
      entries: [],
      byId: new Map(),
      bySub: new Map(),
      discovered: [],
      discoveredBySub: new Map()
    }
    catalogCache.hydrateSource(src)
    extraSources.set(key, src)
    return { src, existed: false }
  }

  async function hibernateSource(src, { purge = false } = {}) {
    if (!src) return
    if (src.bee && !src.closing) {
      src.closing = (async () => {
        try {
          const info = viewHeadInfo(src.bee.view)
          const headKey = info ? info.key : ''
          const headVersion = info ? info.length : -1
          const headFork = info ? info.fork : -1
          const stale =
            src.rev !== src.cachedRev ||
            src.viewKey !== headKey ||
            src.viewVersion !== headVersion ||
            src.viewFork !== headFork
          if (!ctx.life.closing && stale)
            await refreshSourceCache(src, { waitSync: false }).catch(() => {})
        } finally {
          const oldBee = src.bee
          src.bee = null
          activeSources.delete(src.key)
          ctx.net.leaveOverlayTopic(`channel:${src.key}`).catch(() => {})
          if (oldBee) await oldBee.close().catch(() => {})
          ctx.replication.destroyWakeup(`channel:${src.key}`)
          // The landing follows the Autobee: a sleeping channel keeps none of its landed cores open, and
          // an unfollowed one purges them (the view and system cores go back to the peers that serve them).
          await ctx.channel.releaseLanding(src.key, { purge }).catch(() => {})
          src.closing = null
        }
      })()
      return src.closing
    }
    if (src.closing) await src.closing.catch(() => {})
    // Hibernated already (or closed while this call waited): only a purge has anything left to do.
    await ctx.channel.releaseLanding(src.key, { purge }).catch(() => {})
  }

  let poolGate = Promise.resolve()
  const withPoolLock = (fn) => {
    const next = poolGate.then(fn, fn)
    poolGate = next.catch(() => {})
    return next
  }

  // The touches of the first `activeSourceCap` channels at boot are not the user's.
  let bootTouches = 0
  const closeRank = (s) =>
    s.touchedAt === touchClock && touchClock > bootTouches ? 2 : s.settled ? 0 : 1

  async function wakeSource(key, { touch = true } = {}) {
    const k = String(key || '')
      .trim()
      .toLowerCase()
    const src = extraSources.get(k)
    if (!src || ctx.life.closing) return null
    if (src.closing) await src.closing
    if (ctx.life.closing || extraSources.get(k) !== src) return null
    if (src.bee) {
      if (touch) {
        src.touchedAt = ++touchClock
        ctx.net.refreshOverlayTopic(`channel:${k}`)
      }
      return src.bee
    }
    if (src.opening) {
      const b = await src.opening
      if (b && touch) src.touchedAt = ++touchClock
      return b
    }
    src.opening = withPoolLock(async () => {
      try {
        if (src.closing) await src.closing
        if (src.bee) {
          if (touch) src.touchedAt = ++touchClock
          return src.bee
        }
        while (!ctx.life.closing && activeSources.size >= activeSourceCap) {
          let victim = null
          for (const ak of activeSources) {
            if (ak === k) continue
            const cand = extraSources.get(ak)
            if (!cand?.bee || cand.closing) continue
            // The channel the user opened last closes last, and before it one still on its turn. Among
            // settled ones the one touched longest ago goes first, among the others the one open longest.
            const order = victim ? closeRank(cand) - closeRank(victim) : -1
            if (order < 0 || (order === 0 && cand.settled && cand.touchedAt < victim.touchedAt))
              victim = cand
          }
          if (!victim) break
          await hibernateSource(victim)
        }
        if (ctx.life.closing || extraSources.get(k) !== src) return null
        const opened = await openSourceBee(
          ctx,
          src,
          k,
          () => !ctx.life.closing && extraSources.get(k) === src
        )
        if (!opened) return null
        const { bee, beeNs } = opened
        src.bee = bee
        src.cachedRev = -1
        src.touchedAt = touch ? ++touchClock : 0
        src.settled = false
        activeSources.add(k)
        registerCachedKeys(src)
        ctx.net.joinOverlayTopic(`channel:${k}`, bee.key, bee.discoveryKey)
        ctx.net.syncDiscovery(() => beeNs.findingPeers())
        bee
          .update()
          .then(() => {
            if (!ctx.life.closing && src.bee === bee) {
              src.cachedRev = -1
              // `commitSync` tells the app when the view changed: a wake with nothing new is silent.
              refreshSourceCache(src).catch(() => {})
            }
          })
          .catch(() => {})
        return bee
      } finally {
        src.opening = null
      }
    })
    return src.opening
  }

  async function addSource(spec, { wake = true } = {}) {
    const parsed = parseUri(typeof spec === 'string' ? spec : spec.uri || spec.key)
    if (parsed.action === 'access') {
      const alias = cleanText(spec?.alias ?? parsed.alias)
      // In the channel's order from the start: saving the epoch key waits for the identity, and an
      // unfollow sent after the link must not end first and leave the link to follow it again.
      return inKeyOrder(parsed.channel, async () => {
        await ctx.identity.addAccessKey({
          channel: parsed.channel,
          epoch: parsed.epoch,
          key: parsed.epochKey
        })
        if (parsed.channel === ctx.channel.primaryKey) return followPrimary(alias)
        return followSource(parsed.channel, alias, wake)
      })
    }
    if (parsed.action !== 'source') throw new Error('Expected a channel source, not a watch URI')
    const { key } = parsed
    const alias = cleanText(spec?.alias ?? parsed.alias)
    if (key === ctx.channel.primaryKey) return followPrimary(alias)
    // After the unfollows of this channel sent before it (their topic leave and purge would undo a
    // record made earlier), and before those sent after it.
    return inKeyOrder(key, () => followSource(key, alias, wake))
  }

  function followPrimary(alias) {
    if (alias) primaryAlias = alias
    ctx.channel.markUsePrimary()
    if (ctx.net.isStarted?.() ?? true) {
      ctx.net.joinOverlayTopic(
        `channel:${ctx.channel.primaryKey}`,
        ctx.channel.channel.key,
        ctx.channel.channel.discoveryKey
      )
    }
    ctx.update()
    return {
      key: ctx.channel.primaryKey,
      kind: 'channel',
      alias: primaryAlias,
      primary: true,
      writable: Boolean(
        ctx.channel.channel.writable || ctx.identity.idVault?.channelKey === ctx.channel.primaryKey
      )
    }
  }

  async function followSource(key, alias, wake) {
    const { src, existed } = ensureSourceRecord(key, alias)
    if (wake) await wakeSource(key, { touch: true })
    if (!existed || alias) ctx.update()
    return { key, kind: 'channel', alias: src.alias, primary: false, writable: false }
  }

  async function removeSource(key) {
    const k = String(key || '')
      .trim()
      .toLowerCase()
    // To the end of the cleanup, topic leave included: a follow of this channel sent meanwhile
    // waits for it, and this waits for a follow sent before it.
    return inKeyOrder(k, async () => {
      const src = extraSources.get(k)
      if (!src) return { removed: false }
      extraSources.delete(k)
      src.refreshLock.destroy()
      catalogCache.deleteChannel(k)
      scheduleCatalogSave()
      if (src.opening) await src.opening.catch(() => {})
      await hibernateSource(src, { purge: true })
      await ctx.net.leaveOverlayTopic(`channel:${k}`)
      ctx.update()
      return { removed: true }
    })
  }

  function listSources() {
    const list = []
    if (ctx.channel.usePrimary() || ctx.channel.hasEntries() || primaryAlias) {
      const writable = Boolean(
        ctx.channel.channel.writable || ctx.identity.idVault?.channelKey === ctx.channel.primaryKey
      )
      list.push({
        key: ctx.channel.primaryKey,
        kind: 'channel',
        alias: primaryAlias,
        primary: true,
        writable
      })
    }
    for (const s of extraSources.values()) {
      // What this follower actually holds right now: the app can show "390 videos, syncing"
      // instead of pretending a hibernated snapshot is the whole channel.
      list.push({
        key: s.key,
        kind: 'channel',
        alias: s.alias,
        primary: false,
        writable: false,
        entries: s.entries.length,
        active: Boolean(s.bee),
        hydrated: s.hydrated
      })
    }
    return list
  }

  // Register every saved channel in O(1) memory, waking only the first `activeSourceCap` at boot.
  let bootWoken = 0
  for (const s of initialSources) {
    await addSource(s, { wake: bootWoken < activeSourceCap })
    if (extraSources.size > bootWoken) bootWoken = Math.min(activeSourceCap, extraSources.size)
  }
  bootTouches = touchClock

  let rotatingSources = false
  let sourceRotateTimer = null
  let hadPeers = false
  let retriedAt = 0
  let round = 0
  async function runSourceRotatorTick() {
    const hasPeers = !ctx.life.suspended && ctx.net.peerConns?.size > 0
    // Tries made without a network say nothing about the channels: they start again once it is back,
    // but not each time a peer comes and goes.
    if (hasPeers && !hadPeers && Date.now() - retriedAt > RETRY_MS && renewTries(extraSources))
      retriedAt = Date.now()
    hadPeers = hasPeers
    if (rotatingSources || ctx.life.suspended) return
    rotatingSources = true
    try {
      await runSourceRotationPass({
        ctx,
        extraSources,
        activeSourceCap,
        round: ++round,
        syncLimiter,
        refreshSourceCache,
        wakeSource
      })
    } finally {
      rotatingSources = false
    }
  }

  function armSourceRotator() {
    if (ctx.life.closing) return
    let unhydrated = false
    for (const s of extraSources.values()) {
      if (inFirstSync(s)) {
        unhydrated = true
        break
      }
    }
    const delay = unhydrated ? 1_500 : 15_000
    sourceRotateTimer = setTimeout(async () => {
      sourceRotateTimer = null
      if (ctx.life.closing) return
      try {
        await runSourceRotatorTick()
      } catch (err) {
        logger.warn('source rotator tick failed:', err?.message || err)
      } finally {
        armSourceRotator()
      }
    }, delay)
    sourceRotateTimer.unref?.()
  }
  armSourceRotator()
  ctx.undo.push(() => clearTimeout(sourceRotateTimer))

  async function close() {
    clearTimeout(sourceRotateTimer)
    sourceRotateTimer = null
    if (ownsSyncLimiter) syncLimiter.destroy()
    for (const s of extraSources.values()) s.refreshLock.destroy()
    await catalogCache.close()
    for (const s of extraSources.values()) {
      if (s.opening) await s.opening.catch(() => {})
      if (s.closing) await s.closing.catch(() => {})
      if (s.bee) await s.bee.close().catch(() => {})
    }
    extraSources.clear()
    activeSources.clear()
  }

  return {
    extraSources,
    activeSources,
    flushCatalogCache,
    scheduleCatalogSave,
    indexChannelRecords,
    scanChannelView: (view, viaKey) => scanChannelView(view, viaKey, registerKey, ctx.backoff),
    refreshSourceCache,
    wakeSource,
    addSource,
    removeSource,
    listSources,
    // The first round after a resume sees the network come back, also when no round ran in between.
    suspend: () => {
      hadPeers = false
    },
    close,
    get sourceRotateTimer() {
      return sourceRotateTimer
    },
    set sourceRotateTimer(t) {
      sourceRotateTimer = t
    }
  }
}
