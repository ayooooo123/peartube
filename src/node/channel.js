import Autobee from 'autobee'
import b4a from 'b4a'
import { makeApply, makeIsTrusted } from '../apply.js'
import { HEX64, announceWriteError, cleanText, decodeOp } from '../protocol.js'
import { createLandingTracker } from './channel-landings.js'
import { boundAdmission } from './admission.js'
import { createChannelWriters } from './channel-writers.js'
import { channelAppendSkip, isEmptyViewHead } from './dry-run.js'
import {
  channelNamespaces,
  holdsBlocks,
  settleChannelFounder,
  storeSignsGenesis
} from './founder.js'
import { logger } from '#logger'

// Reads take a tracker's view as far as Autobee has applied it, waiting at most a second for more. A fresh
// joiner of a large tracker takes minutes to catch up (V8 on a Mac: about two; a phone's QuickJS: far longer),
// and starting, listing and playback must not wait that out: the list fills in as it applies, and Autobee's
// update events redraw it. Writes and garbage collection still wait for the whole update.
export function applied(bee) {
  const update = bee.update()
  update.catch(() => {})
  let timer
  const wait = new Promise((resolve) => {
    timer = setTimeout(resolve, 1000)
  })
  return Promise.race([update, wait]).finally(() => clearTimeout(timer))
}

export async function createChannel(ctx) {
  const {
    tracker: trackerOpt = null,
    join: joinOpt = false,
    guest: guestOpt = false,
    sources: initialSources = [],
    worklet: isWorklet = false
  } = ctx.opts

  let viewEpoch = 1

  const isGuest = Boolean(guestOpt && !trackerOpt && ctx.identity.isGuest())
  let targetKey =
    String(trackerOpt || '')
      .trim()
      .toLowerCase() || null
  if (targetKey && !HEX64.test(targetKey)) throw new Error('Channel key must be 64 hex characters')
  const initialVault = ctx.identity.idVault
  if (!isGuest && joinOpt && initialVault && !targetKey) targetKey = initialVault.channelKey

  const explicitTracker = Boolean(targetKey)
  // An iPhone sends the words of "Create channel" without a channel key, which looks like a join.
  const joining = joinOpt && explicitTracker && !ctx.identity.seedIsNew()
  let founderKeyPair = null
  let createdHere = false
  let chNs = null
  let initScope = 'channel:primary'

  if (isGuest) {
    // Throwaway local Autobee in channel:guest: never mints a seed or founder.
    chNs = ctx.storage.store.namespace('channel:guest')
    initScope = 'channel:guest'
  } else {
    if (ctx.identity.isVaultLocked()) {
      const meta = ctx.identity.vaultMetadata()
      // The vault names the account this device holds now. `founded` can still name the account it held before a
      // link, because a link writes identity.json and vault.enc one after the other. The vault wins here: opening
      // the founded channel would show another account's channel and a write could later land in it.
      targetKey ||= meta?.channelKey || ctx.identity.foundedKey() || meta?.founded || null
    } else if (!targetKey) {
      targetKey = ctx.identity.ensureVault().channelKey
    } else if (!joining) {
      ctx.identity.ensureVault()
    }

    initScope = targetKey ? `channel:${targetKey}` : 'channel:primary'
    chNs = ctx.storage.store.namespace(initScope)
    if (targetKey) {
      // Runs for every open by key too: it repairs the own-log record that a faulty start replaced.
      const { store } = ctx.storage
      const opened = await storeSignsGenesis(store, channelNamespaces(targetKey), targetKey)
      createdHere = opened.signsGenesis
      const idVault = ctx.identity.idVault
      // A store that joined this channel must not found it now, not even with no blocks: the join is the follower's record, and a second writer forks it for everyone.
      if (!joining && idVault?.channelKey === targetKey && !opened.joined) {
        createdHere ||= ctx.identity.seedIsNew() && !(await holdsBlocks(store, targetKey))
        if (createdHere) founderKeyPair = idVault.genesisKeyPair
      }
    }
  }
  const scopedChNs = ctx.replication.scopeStore(chNs, initScope)
  const wakeup = ctx.replication.wakeupFor(initScope)

  const writerCores = new Map()
  let channel = null
  let writerSync = Promise.resolve()
  const primaryApply = makeApply(() => b4a.toString(channel.key, 'hex'))
  // Landings are held per channel by createLandingTracker so relays can hand fast-forward views on.
  const {
    landedCores,
    mirrorLanding,
    releaseLanding,
    close: closeLandings
  } = createLandingTracker(ctx, { isWorklet })
  const primaryCache = { entries: [], byId: new Map(), discovered: [] }
  let localIndexer = false
  async function refreshLocalIndexer() {
    if (ctx.life.closing || !channel?.local?.key || !channel.system) return
    const info = await channel.system.get(channel.local.key).catch(() => null)
    localIndexer = Boolean(
      info && !info.isRemoved && Math.max(info.weight || 0, info.maxWeight || 0) >= 2
    )
  }
  const openKey = targetKey && !founderKeyPair ? b4a.from(targetKey, 'hex') : null
  channel = new Autobee(scopedChNs, openKey, {
    ...(founderKeyPair ? { keyPair: founderKeyPair } : {}),
    apply: primaryApply,
    update: (view, changes) => {
      mirrorLanding(changes, b4a.toString(channel.key, 'hex'))
      syncWriterCores().catch(() => {})
      refreshLocalIndexer().catch(() => {})
      ctx.update()
    },
    optimistic: true,
    isTrusted: makeIsTrusted(() => b4a.toString(channel.key, 'hex')),
    wakeup
  })
  ctx.undo.push(() => channel.close())
  logger.event('info', 'channel', 'opening', { founding: Boolean(founderKeyPair), guest: isGuest })
  await channel.ready()
  if (typeof channel.isIndexer !== 'boolean') {
    Object.defineProperty(channel, 'isIndexer', {
      configurable: true,
      get: () => localIndexer
    })
  }
  await refreshLocalIndexer()
  channel.on('writable', () => {
    logger.event('info', 'channel', 'writable')
    refreshLocalIndexer().catch(() => {})
  })
  channel.on('unwritable', () => {
    logger.event('warn', 'channel', 'unwritable')
    localIndexer = false
  })

  const primaryKey = b4a.toString(channel.key, 'hex')
  const primaryScope = `channel:${primaryKey}`
  if (initScope !== primaryScope) ctx.replication.renameScope(initScope, primaryScope)
  ctx.replication.registerTopic(channel.discoveryKey, primaryScope)
  let channelHasEntries = false
  if (!isGuest) {
    await settleChannelFounder(ctx, channel, { primaryKey, founding: Boolean(founderKeyPair) })
  }
  logger.event('info', 'channel', 'open', {
    writable: channel.writable,
    founder: ctx.identity.foundedKey() === primaryKey,
    localLength: channel.local.length
  })
  const hasLocalOps = !isGuest && channel.local.length > 1
  let usePrimaryChannel =
    !isGuest && (explicitTracker || Boolean(openKey) || initialSources.length === 0 || hasLocalOps)

  const VIEW_READ_TIMEOUT_MS = 5_000
  const isViewUnavailable = (err) =>
    err?.code === 'REQUEST_TIMEOUT' || err?.code === 'BLOCK_NOT_AVAILABLE'

  // Reconciles secondary writer cores straight from the authoritative `writer/*` view prefix so `apply` stays pure.
  function syncWriterCores() {
    const run = async () => {
      if (ctx.life.closing || !channel) return
      const wanted = new Set()
      try {
        for await (const n of channel.view.createReadStream({
          gte: b4a.from('writer/'),
          lt: b4a.from('writer/\xff'),
          timeout: VIEW_READ_TIMEOUT_MS
        })) {
          const wHex = b4a.toString(n.key).slice(7)
          if (HEX64.test(wHex) && wHex !== primaryKey) wanted.add(wHex)
        }
      } catch (err) {
        if (isViewUnavailable(err)) return
        throw err
      }
      if (ctx.life.closing) return
      for (const [hex, c] of [...writerCores]) {
        if (!wanted.has(hex)) {
          writerCores.delete(hex)
          await c.close().catch(() => {})
        }
      }
      for (const hex of wanted) {
        if (writerCores.has(hex) || ctx.life.closing) continue
        const c = ctx.storage.store.get({ key: b4a.from(hex, 'hex'), active: false })
        ctx.replication.registerCore(c, primaryScope)
        writerCores.set(hex, c)
        await c.ready().catch(() => {})
      }
    }
    const next = writerSync.then(run, run)
    writerSync = next.catch(() => {})
    return next
  }

  async function ensureOwnerAndClaim() {
    const idVault = ctx.identity.idVault
    if (isGuest || ctx.life.closing || !idVault) return
    if (channel.writable && ctx.identity.foundedKey() === primaryKey) {
      let existingOwner = null
      try {
        existingOwner = await channel.view.get(b4a.from('meta/owner'), {
          timeout: VIEW_READ_TIMEOUT_MS
        })
      } catch (err) {
        if (isViewUnavailable(err)) existingOwner = true
        else throw err
      }
      const activeVault = ctx.identity.idVault
      if (!existingOwner && activeVault) {
        ctx.identity.markAccountUsed()
        const record = { type: 'owner', owner: activeVault.ownerPublicKey }
        await channel.append(b4a.from(JSON.stringify(record)))
        await channel.updated()
      }
    }
    const claimVault = ctx.identity.idVault
    if (!channel.writable && claimVault && claimVault.channelKey === primaryKey) {
      const writerHex = b4a.toString(channel.local.key, 'hex')
      // Not awaited: the claim lands only once this device's view holds the owner record (src/apply.js), which can
      // take a peer, and opening the node must not wait for one.
      logger.event('info', 'channel', 'claim sent')
      append({
        type: 'claim',
        sig: claimVault.signClaim(primaryKey, writerHex),
        alias: ''
      }).catch((err) => logger.event('warn', 'channel', 'claim failed', { error: err }))
    }
  }

  async function hasPersistedEntries() {
    if (isGuest || ctx.life.closing) return false
    try {
      for await (const n of channel.view.createReadStream({ timeout: VIEW_READ_TIMEOUT_MS })) {
        const key = b4a.toString(n.key)
        if (
          key.startsWith('meta/') ||
          key.startsWith('writer/') ||
          key.startsWith('access/') ||
          key.startsWith('acl/')
        )
          continue
        if (decodeOp(n.value)) return true
      }
    } catch (err) {
      if (isViewUnavailable(err)) return false
      throw err
    }
    return false
  }

  if (usePrimaryChannel) await (isWorklet ? applied(channel) : channel.update())
  if (!isGuest && (await hasPersistedEntries())) {
    channelHasEntries = true
    if (!usePrimaryChannel) {
      usePrimaryChannel = true
      await (isWorklet ? applied(channel) : channel.update())
    }
  }
  await ensureOwnerAndClaim()
  const unsubUnlock = ctx.identity.onVaultUnlock?.(() => {
    ensureOwnerAndClaim().catch((err) =>
      logger.warn('channel owner/claim failed:', err?.message || err)
    )
  })

  async function refreshPrimaryCache({ force = false } = {}) {
    if (ctx.life.closing) return
    // The node's own channel is read on every call, exactly as before the pool. Caching this one
    // broke co-writer visibility: Autobee only interrupts for its own updates, so a peer's publish
    // could land with `dirty` still false and nothing would rescan — the owner waited out the whole
    // 120 s window in test/network.test.js and never saw the entry. The pool exists for thousands of
    // *followed* channels; this one is one channel, and correctness wins.
    if (force) {
      for (const session of ctx.replication.getWakeupSessions(primaryScope, channel.key, {
        discoveryKey: channel.discoveryKey
      })) {
        try {
          session.broadcastLookup()
          // ast-grep-ignore: js-no-empty-catch -- wakeup broadcast is best-effort
        } catch {}
      }
      await Promise.race([
        channel.update().catch(() => {}),
        new Promise((r) => setTimeout(r, 2_000))
      ])
    } else await applied(channel)
    let scan
    try {
      scan = await ctx.sources.scanChannelView(channel.view, primaryKey)
    } catch (err) {
      // A landed view whose blocks nobody serves ends at the read stream's timeout; the last complete scan stands.
      if (err?.code !== 'REQUEST_TIMEOUT') throw err
      return
    }
    const { entriesList, discoveredList } = scan
    // Replace, never merge: the primary is fully applied before every scan, so an announce that is
    // gone is really gone. Merging kept deleted titles alive for findEntry forever.
    ctx.sources.indexChannelRecords(primaryCache, entriesList, discoveredList)
    if (entriesList.length > 0 || discoveredList.length > 0) {
      channelHasEntries = true
      ctx.sources.scheduleCatalogSave?.('primary')
    }
  }

  async function currentChannelEpoch() {
    await applied(channel)
    try {
      const n = await channel.view.get(b4a.from('meta/epoch'), { timeout: VIEW_READ_TIMEOUT_MS })
      return n ? Number(b4a.toString(n.value)) || 1 : 1
    } catch (err) {
      if (isViewUnavailable(err)) return 1
      throw err
    }
  }

  async function publishSource({ sourceKey, title }) {
    const op = decodeOp(
      JSON.stringify({
        type: 'source',
        sourceKey: String(sourceKey || '').toLowerCase(),
        kind: 'channel',
        title: cleanText(title, String(sourceKey).slice(0, 12))
      })
    )
    if (!op) throw new Error('Invalid source directory record')
    await append(op)
    ctx.update()
    return op
  }

  async function unpublishSource(sourceKey) {
    const k = String(sourceKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(k)) throw new Error('Invalid source key')
    await channel.update()
    const writer = b4a.toString(channel.local.key, 'hex')
    const pfx = 'source/'
    for await (const n of channel.view.createReadStream({
      gte: b4a.from(pfx),
      lt: b4a.from(`${pfx}\xff`)
    })) {
      const fullKey = b4a.toString(n.key)
      if (
        fullKey.endsWith(`/${k}`) &&
        (fullKey === `source/${writer}/${k}` || (await localRole()) === 'owner')
      ) {
        await append({ type: 'remove', key: fullKey })
      }
    }
    ctx.update()
    return { unpublished: true, key: k }
  }

  async function publishedSources() {
    const out = new Map()
    if (!usePrimaryChannel && !channelHasEntries) return []
    await applied(channel)
    const pfx = 'source/'
    try {
      for await (const node of channel.view.createReadStream({
        gte: b4a.from(pfx),
        lt: b4a.from(`${pfx}\xff`),
        timeout: VIEW_READ_TIMEOUT_MS
      })) {
        const op = decodeOp(node.value)
        if (op?.type === 'source' && !out.has(op.sourceKey)) {
          out.set(op.sourceKey, {
            key: op.sourceKey,
            kind: 'channel',
            title: cleanText(op.title, op.sourceKey.slice(0, 12))
          })
        }
      }
    } catch (err) {
      if (!isViewUnavailable(err)) throw err
    }
    return [...out.values()]
  }

  async function remove(key) {
    const hasPrefix =
      key.startsWith(`channel:${primaryKey}/`) || key.startsWith(`tracker:${primaryKey}/`)
    const cleanKey = hasPrefix ? key.slice(primaryKey.length + 9) : key
    const prev = await ctx.catalog.findEntry(cleanKey).catch(() => null)
    await append({ type: 'remove', key: cleanKey })
    await ctx.blobs.gcUnreferencedSlotBlob(prev).catch((err) => {
      logger.warn('channel remove blob gc failed:', err?.message || err)
    })
    // A copy kept for this entry (src/acquire.js copying another channel's core) is cache again once it is gone.
    if (prev?.blobs) {
      await Promise.resolve(ctx.blobs.keepCopy(prev.blobs, false)).catch((err) => {
        logger.warn('channel remove unpin failed:', err?.message || err)
      })
    }
    ctx.update()
  }

  // `unadmittedWaitMs` bounds the wait of a write that this device cannot get admitted (src/node/admission.js). Only
  // a caller that retries and shows why passes it (src/acquire.js); others wait for the grant as before.
  function append(op, { unadmittedWaitMs = Infinity } = {}) {
    const refused = announceWriteError(op, ctx.opts?.fixture === true)
    if (refused) return Promise.reject(new Error(refused))
    const bounded = Number.isFinite(unadmittedWaitMs)
    // The blob gate covers the write until Autobee holds it, not its landing: playback takes that gate too.
    const started =
      op?.type === 'announce' && op.blobs && ctx.blobs?.withBlobGate
        ? ctx.blobs.withBlobGate(op.blobs, () => {
            if (ctx.blobs.isRetiredOwned?.(op.blobs)) {
              throw new Error('Blob core was retired before announcement')
            }
            return appendUnlocked(op)
          })
        : appendUnlocked(op)
    const landing = started.then((res) => (res?.landing ? res.landing : res))
    return bounded ? boundAdmission(landing, unadmittedWaitMs, () => channel.writable) : landing
  }

  async function appendUnlocked(op) {
    usePrimaryChannel = true
    // The claim at open runs before the network exists; its start() joins this topic then, as usePrimaryChannel is set.
    ctx.net?.joinOverlayTopic(`channel:${primaryKey}`, channel.key, channel.discoveryKey)
    const writerHex = b4a.toString(channel.local.key, 'hex')
    const idVault = ctx.identity.idVault
    // Read only when the vault is another channel's: this channel's vault can claim without it, and a joiner that no
    // peer has served the record yet would wait here with nothing written. No read timeout: a slow owner record must
    // not end the write. A bounded caller's wait covers this read too.
    let ownerRec = null
    if (!channel.writable && idVault && idVault.channelKey !== primaryKey) {
      ownerRec = await channel.view.get(b4a.from('meta/owner'))
      // A lock or a seed switch during the read zeroized this vault's secret keys, while its public key still matches
      // the record: signing then would send a claim of a cleared key.
      if (ctx.identity.idVault !== idVault) {
        throw new Error(
          ctx.identity.isVaultLocked() ? 'Vault is locked' : 'Vault changed during the write'
        )
      }
    }
    const canClaim = Boolean(
      idVault &&
      (idVault.channelKey === primaryKey ||
        (ownerRec && b4a.toString(ownerRec.value) === idVault.ownerPublicKey))
    )
    // src/apply.js admits an unknown writer through a valid claim or a writer's grant. Without either, Autobase
    // holds the write until a grant arrives (a relay may publish before the grant syncs, and a fresh joiner of a
    // large tracker can take minutes to apply it). A claim is no promise: apply checks it against the owner key in
    // this device's view and refuses it while that record is missing there or names another owner, so a claimer
    // waits too.
    const unadmitted = !channel.writable && !canClaim && op.type !== 'claim'
    if (unadmitted && ctx.identity.isVaultLocked()) throw new Error('Vault is locked')
    if (!channel.writable)
      logger.event('info', 'channel', 'unadmitted', { op: op.type, canClaim, owner: !!ownerRec })
    const payload =
      !channel.writable && canClaim && idVault && op.type !== 'claim'
        ? { ...op, claim: idVault.signClaim(primaryKey, writerHex) }
        : op
    // An unadmitted writer has no role yet, so the dry-run would drop the write that Autobase holds for a grant.
    const skipped = unadmitted ? null : await channelAppendSkip(channel, payload, writerHex)
    if (skipped) return skipped
    ctx.identity.markAccountUsed()
    if (op.type === 'announce' || op.type === 'source') channelHasEntries = true
    const before = channel.local.length
    await channel.append(b4a.from(JSON.stringify(payload)), { optimistic: !channel.writable })
    return { landing: landed(op, before) }
  }

  async function landed(op, before) {
    await channel.updated()
    while (channel.local.length <= before) {
      // A failed open closes the channel before the network's undo sets `closing`, and update() on a closed channel
      // resolves without advancing: without the channel check, the claim at open polled on after the node was gone.
      if (ctx.life.closing || channel.closing)
        throw new Error('Node closed before the write was durable')
      await new Promise((resolve) => setTimeout(resolve, 500))
      await channel.update()
    }
    if (op.type === 'announce' && op.blobs) {
      ctx.replication.registerKey(op.blobs, primaryScope)
    }
    await syncWriterCores()
    const hint = [{ key: channel.local.key, length: channel.local.length }]
    for (const session of ctx.replication.getWakeupSessions(primaryScope, channel.key, {
      discoveryKey: channel.discoveryKey
    })) {
      for (const peer of session.peers) {
        try {
          session.announce(peer, hint)
          // ast-grep-ignore: js-no-empty-catch -- wakeup announce is best-effort
        } catch {}
      }
      try {
        session.broadcastLookup()
        // ast-grep-ignore: js-no-empty-catch -- wakeup broadcast is best-effort
      } catch {}
    }
    ctx.update()
  }

  const { localRole, listWriters, grantWriter, revokeWriter } = createChannelWriters(ctx, {
    channel,
    primaryKey,
    isGuest,
    applied,
    append,
    currentChannelEpoch
  })

  // True while this device may write but holds nothing of the channel yet: its first write needs the channel's first
  // record, which any device or relay that has a copy can send. The vault names the channel this device holds; while
  // the vault is locked its record is not open, so the sealed metadata answers for it.
  const vaultChannelKey = () =>
    ctx.identity.idVault?.channelKey || ctx.identity.vaultMetadata()?.channelKey || ''
  const waitsForCopy = () =>
    !isGuest && !channel.writable && vaultChannelKey() === primaryKey && isEmptyViewHead(channel)

  async function close() {
    unsubUnlock?.()
    for (const wc of writerCores.values()) await wc.close().catch(() => {})
    writerCores.clear()
    await closeLandings()
    await channel.close()
  }

  return {
    channel,
    isGuest,
    primaryKey,
    createdHere,
    waitsForCopy,
    wakeup,
    writerCores,
    landedCores,
    primaryCache,
    mirrorLanding,
    releaseLanding,
    syncWriterCores,
    refreshPrimaryCache,
    currentChannelEpoch,
    publishSource,
    unpublishSource,
    publishedSources,
    remove,
    append,
    localRole,
    listWriters,
    grantWriter,
    revokeWriter,
    // FindingPeers is per Corestore instance: the primary Autobee's cores live on its namespace, not the root store.
    findingPeers: () => chNs.findingPeers(),
    usePrimary: () => usePrimaryChannel,
    markUsePrimary: () => {
      usePrimaryChannel = true
    },
    hasEntries: () => channelHasEntries,
    markHasEntries: () => {
      channelHasEntries = true
    },
    viewEpoch: () => viewEpoch,
    bumpView: () => {
      viewEpoch++
    },
    close
  }
}
