// Local-library migrator for multi-device account linking.
// Adopts locally owned blobs from a prior namespace in the same Corestore with zero byte copy,
// or streams locally held blobs from legacy separate storage folders (e.g. pre-unification installs)
// into the active linked channel, then removes dead "Previous local channel" ghost sources.
import Autobee from 'autobee'
import { decodeOplog } from 'autobee/lib/encoding.js'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import b4a from 'b4a'
import { existsSync, statfsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { makeApply, makeIsTrusted } from '../apply.js'
import { HEX64, decodeOp, isSystemViewKey } from '../protocol.js'
import { LOCAL_DB_CF } from './local-db.js'
import {
  WORKLET_READ_STORAGE_OPTS,
  dirBytes,
  entryFingerprint,
  hasWholeBlob,
  readLegacyIdentity,
  readMarker,
  readReclaimHistory,
  readStoreStamp,
  saveMarkerOrHistory,
  streamCoreRange
} from './migrate-helpers.js'
import { readsStorageFormat } from './storage-format.js'
import { logger } from '#logger'

// Space a copy leaves free: the store still needs room for its log and its compaction.
const COPY_FREE_MARGIN = 512 * 1024 * 1024
// Bound on total writer-log blocks scanned when checking a released v2 marker whose old store changed.
const MAX_V2_LOG_BLOCKS = 20_000

// `own`: this device made the channel. An older build also kept the channel of another person under `tracker`.
async function discoverCandidateChannels(store, foundedKeys, primaryKey) {
  const found = []
  const seen = new Set()
  const add = (nsName, keyHex, own = true) => {
    if (!HEX64.test(keyHex) || keyHex === primaryKey || seen.has(keyHex)) return
    seen.add(keyHex)
    found.push({ nsName, keyHex, own })
  }

  for (const foundedHex of foundedKeys) {
    if (!HEX64.test(foundedHex) || foundedHex === primaryKey || seen.has(foundedHex)) continue
    for (const nsName of ['tracker', `channel:${foundedHex}`]) {
      const ns = store.namespace(nsName)
      const core = ns.get({ key: b4a.from(foundedHex, 'hex'), active: false })
      try {
        await core.ready()
        if (core.length > 0) add(nsName, foundedHex)
      } finally {
        await core.close().catch(() => {})
        await ns.close().catch(() => {})
      }
      if (seen.has(foundedHex)) break
    }
  }

  const legacyNs = store.namespace('tracker')
  const probe = legacyNs.get({ name: 'local', active: false })
  try {
    await probe.ready()
    const ref = await probe.getUserData('referrer')
    if (ref) add('tracker', b4a.toString(ref, 'hex'), b4a.equals(ref, probe.key))
    else if (probe.length > 0) add('tracker', b4a.toString(probe.key, 'hex'))
  } finally {
    await probe.close().catch(() => {})
    await legacyNs.close().catch(() => {})
  }

  const guestNs = store.namespace('channel:guest')
  const guestProbe = guestNs.get({ name: 'local', active: false })
  try {
    await guestProbe.ready()
    if (guestProbe.length > 0) add('channel:guest', b4a.toString(guestProbe.key, 'hex'))
  } finally {
    await guestProbe.close().catch(() => {})
    await guestNs.close().catch(() => {})
  }

  return found
}

async function viewAnnounces(bee) {
  const ops = []
  await bee.update()
  for await (const node of bee.view.createReadStream()) {
    const k = b4a.toString(node.key)
    if (isSystemViewKey(k) || k.startsWith('source/')) continue
    const op = decodeOp(node.value)
    if (op?.type === 'announce') ops.push(op)
  }
  return ops
}

async function readChannelAnnounces(store, nsName, keyHex) {
  const ns = store.namespace(nsName)
  const bee = new Autobee(ns, b4a.from(keyHex, 'hex'), {
    apply: makeApply(() => keyHex),
    optimistic: false,
    isTrusted: makeIsTrusted(() => keyHex)
  })
  try {
    await bee.ready()
    return await viewAnnounces(bee)
  } finally {
    await bee.close().catch(() => {})
    await ns.close().catch(() => {})
  }
}

async function migrateSameStore(ctx, existing, migratedChannels) {
  let zeroCopy = 0
  let skipped = 0
  let hadFailure = false
  const errors = []
  const founded = [ctx.identity.foundedKey(), ...ctx.identity.formerFoundedKeys()]
  let candidates = []
  try {
    candidates = await discoverCandidateChannels(ctx.storage.store, founded, ctx.channel.primaryKey)
  } catch (err) {
    hadFailure = true
    errors.push(`same-store discovery failed: ${err?.message || err}`)
  }
  const followed = new Set(ctx.sources.listSources().map((s) => s.key))
  for (const { nsName, keyHex, own } of candidates) {
    if (ctx.life.closing) break
    // The follow already shows the titles of this channel.
    if (!own && followed.has(keyHex)) continue
    let ops
    try {
      // A second Autobee of an open channel waits for its writer lock until the source closes.
      const open = followed.has(keyHex) ? await ctx.sources.wakeSource(keyHex) : null
      ops = open
        ? await viewAnnounces(open)
        : await readChannelAnnounces(ctx.storage.store, nsName, keyHex)
    } catch (err) {
      hadFailure = true
      errors.push(`channel ${keyHex.slice(0, 12)} read failed: ${err?.message || err}`)
      continue
    }
    let channelComplete = own
    for (const op of ops) {
      if (ctx.life.closing) {
        channelComplete = false
        break
      }
      const fp = entryFingerprint(op)
      if (existing.has(fp)) {
        skipped++
        continue
      }
      if (op.wrappedKey) {
        channelComplete = false
        skipped++
        continue
      }
      try {
        const adopted = await ctx.blobs.adoptOwned(op)
        if (!adopted) {
          channelComplete = false
          skipped++
          continue
        }
        ctx.net.announceContent(op.blobs)
        const nextOp = {
          type: 'announce',
          id: op.id,
          title: op.title,
          size: op.size,
          sha256: op.sha256,
          blobs: op.blobs,
          blob: op.blob,
          ...(op.music ? { music: op.music } : {})
        }
        await ctx.channel.append(nextOp)
        existing.add(fp)
        zeroCopy++
      } catch (err) {
        hadFailure = true
        channelComplete = false
        skipped++
        errors.push(`channel ${keyHex.slice(0, 12)} adopt failed: ${err?.message || err}`)
      }
    }
    if (channelComplete && !ctx.life.closing) {
      migratedChannels.add(keyHex)
    }
  }
  return { zeroCopy, skipped, hadFailure, errors }
}

function freeDiskBytes(dir) {
  try {
    const st = statfsSync(dir)
    return Number(st.bavail) * Number(st.bsize)
  } catch {
    return Infinity
  }
}

async function holdsWhole(oldStore, op) {
  const core = oldStore.get({ key: b4a.from(op.blobs, 'hex'), active: false })
  try {
    await core.ready()
    return await hasWholeBlob(core, op.blob)
  } finally {
    await core.close().catch(() => {})
  }
}

// Null when the copy does not match the checksum of the title.
async function copyEntryFromLegacyStore(ctx, oldStore, op) {
  const core = oldStore.get({ key: b4a.from(op.blobs, 'hex'), active: false })
  try {
    await core.ready()
    const src = streamCoreRange(core, op.blob, () => ctx.life.closing)
    const newOp = await ctx.blobs.put(
      {
        id: op.id,
        title: op.title,
        expectedSize: op.size,
        ...(op.music ? { music: op.music } : {})
      },
      src
    )
    if (op.sha256 && newOp.sha256 !== op.sha256) {
      ctx.net.leaveContent(newOp.blobs)
      const bad = ctx.storage.store.get({ key: b4a.from(newOp.blobs, 'hex'), active: false })
      await bad
        .ready()
        .then(() => bad.purge())
        .catch(() => bad.close().catch(() => {}))
      return null
    }
    await ctx.channel.append(newOp)
    return newOp
  } finally {
    await core.close().catch(() => {})
  }
}

// Reads every announce ever written to the active channel's writer logs, strictly locally and bounded.
// Used only when a released version-2 marker (which has no title list) sees a store changed after `at`:
// a fingerprint found in the log was here and deleted; absent with a complete local log means late.
async function readPrimaryAnnounceHistory(ctx) {
  const ch = ctx.channel?.channel
  if (!ch?.system || !ch.local) return { complete: false, fingerprints: new Set() }
  if (ch.fastForwardTo) return { complete: false, fingerprints: new Set() }
  const sysCore = ch.system.bee?.core
  const viewCore = ch.view?.core
  if (
    (sysCore && sysCore.length > 0 && (!sysCore.writable || !(await sysCore.has(0, sysCore.length)))) ||
    (viewCore && viewCore.length > 0 && (!viewCore.writable || !(await viewCore.has(0, viewCore.length))))
  ) {
    return { complete: false, fingerprints: new Set() }
  }
  const writers = new Map()
  const localHex = b4a.toString(ch.local.key, 'hex')
  writers.set(localHex, { key: ch.local.key, length: ch.local.length || 0, core: ch.local })
  try {
    for await (const info of ch.system.list()) {
      if (!info?.key) continue
      const hex = b4a.toString(info.key, 'hex')
      const prev = writers.get(hex)
      const length = Math.max(prev?.length || 0, Number(info.length) || 0)
      writers.set(hex, { key: info.key, length, core: prev?.core || null })
    }
  } catch {
    return { complete: false, fingerprints: new Set() }
  }
  const fingerprints = new Set()
  let scanned = 0
  for (const { key, length, core: existingCore } of writers.values()) {
    let core = existingCore
    let opened = false
    try {
      if (!core) {
        core = ch.store.get({ key, active: false })
        opened = true
        await core.ready()
      }
      const target = Math.max(core.length || 0, length)
      if ((core.length || 0) < target) return { complete: false, fingerprints }
      if (scanned + target > MAX_V2_LOG_BLOCKS) return { complete: false, fingerprints }
      if (target > 0 && !(await core.has(0, target))) return { complete: false, fingerprints }
      for (let i = 0; i < target; i++) {
        const buf = await core.get(i, { wait: false })
        if (!buf) return { complete: false, fingerprints }
        const oplog = decodeOplog(buf)
        if (oplog?.value) {
          const op = decodeOp(oplog.value)
          if (op?.type === 'announce') fingerprints.add(entryFingerprint(op))
        }
        scanned++
      }
    } catch {
      return { complete: false, fingerprints }
    } finally {
      if (opened && core) await core.close().catch(() => {})
    }
  }
  return { complete: true, fingerprints }
}

// Sorts the titles of one old channel: already known here, private, not whole, unknown (v2 incomplete log), or to copy.
async function sortTitles(oldStore, keyHex, ops, existing, work) {
  const { titles, missing, unknown, unclean, plan, knownHistory, v2Unknown } = work
  for (const op of ops) {
    const fp = entryFingerprint(op)
    if (existing.has(fp) || titles.has(fp) || knownHistory?.has(fp)) {
      if (!titles.has(fp)) work.unsaved = true
      titles.add(fp)
      work.skipped++
    } else if (op.wrappedKey) {
      // Private entries are not copied: their key belongs to the old store's vault.
      work.locked++
      work.skipped++
      unclean.add(keyHex)
    } else if (!(await holdsWhole(oldStore, op))) {
      missing.set(fp, { id: op.id, title: op.title, reason: 'incomplete' })
      work.skipped++
      unclean.add(keyHex)
    } else if (v2Unknown) {
      unknown.set(fp, { id: op.id, title: op.title, reason: 'unknown' })
      if (!titles.has(fp)) work.unsaved = true
      titles.add(fp)
      work.skipped++
    } else {
      plan.push({ fp, op, keyHex })
    }
  }
}

// Copies the user's own titles out of an old store folder. A folder whose own format this engine cannot read (a newer
// engine's, or an unreadable marker) is left as found, like another account's folder: never scanned or marked.
async function migrateLegacyDir(ctx, legacyDir, existing, migratedChannels, force) {
  const report = { copied: 0, skipped: 0, complete: false, errors: [] }
  if (!readsStorageFormat(legacyDir)) return report
  const marker = readMarker(legacyDir, ctx.channel.primaryKey)
  if (force) {
    marker.finished = false
    marker.result = null
    marker.store = null
    marker.legacyV2 = false
    marker.titles.clear()
  }
  if (marker.finished) return { ...report, complete: true }

  const csDir = join(legacyDir, 'corestore')
  if (!existsSync(csDir)) return report

  // Opening a store writes in it, so a full disk stops here.
  if (freeDiskBytes(ctx.opts.storage) < COPY_FREE_MARGIN) {
    report.errors.push('not enough free space to open an old folder')
    return report
  }

  const v2Log = marker.legacyV2 ? await readPrimaryAnnounceHistory(ctx) : null

  const { founded, formerFounded, errors } = readLegacyIdentity(legacyDir)
  report.errors.push(...errors)
  const oldStore = new Corestore(
    new CoreStorage(
      csDir,
      ctx.opts.worklet
        ? { ...WORKLET_READ_STORAGE_OPTS, columnFamilies: [LOCAL_DB_CF] }
        : { columnFamilies: [LOCAL_DB_CF] }
    )
  )
  // Clear prior result/store before any mid-copy checkpoint write so an interrupted rescan stays unfinished.
  marker.result = null
  marker.store = null
  const { titles } = marker
  // A marker write that failed before this start left the same history beside the active store. Take it in: its
  // titles were in the library, so one that the user deleted is not copied back.
  const history = readReclaimHistory(ctx.opts.storage, ctx.channel.primaryKey)
  for (const fp of history.titles) titles.add(fp)
  const channels = new Set() // the channels of this device, whose follow can go
  const unclean = new Set() // channels with a title that stays only in the old folder
  const missing = new Map() // fingerprint -> retryable title that cannot be copied yet, and why
  const unknown = new Map() // fingerprint -> v2 title whose deleted-vs-late status could not be proven
  const plan = []
  const work = {
    titles,
    missing,
    unknown,
    unclean,
    plan,
    knownHistory: v2Log?.complete ? v2Log.fingerprints : null,
    v2Unknown: Boolean(v2Log && !v2Log.complete),
    locked: 0,
    skipped: 0,
    unsaved: false
  }
  let finish = null
  try {
    await oldStore.ready()
    const candidates = await discoverCandidateChannels(
      oldStore,
      [founded, ...formerFounded],
      ctx.channel.primaryKey
    )
    for (const { nsName, keyHex, own } of candidates) {
      if (ctx.life.closing) break
      if (own) channels.add(keyHex)
      let ops
      try {
        ops = await readChannelAnnounces(oldStore, nsName, keyHex)
      } catch (err) {
        report.errors.push(
          `legacy channel ${keyHex.slice(0, 12)} read failed: ${err?.message || err}`
        )
        continue
      }
      await sortTitles(oldStore, keyHex, ops, existing, work)
    }
    report.skipped = work.skipped

    // Saved before the first copy, so a title that the user deletes during the copy is known. It runs also when
    // every title is in the library already: that is the same knowledge, and a refused write must keep it.
    if (work.unsaved) {
      const err = saveMarkerOrHistory(marker, ctx.opts.storage, { titles: [...titles] })
      if (err) throw err
    }
    let left = plan.reduce((sum, { op }) => sum + (Number(op.size) || 0), 0)
    for (const { fp, op, keyHex } of plan) {
      if (ctx.life.closing) break
      const free = freeDiskBytes(ctx.opts.storage)
      if (free < left + COPY_FREE_MARGIN) {
        report.errors.push(
          `not enough free space to copy an old folder: ${left} bytes to copy, ${free} free`
        )
        break
      }
      left -= Number(op.size) || 0
      if (titles.has(fp)) continue
      let newOp
      try {
        newOp = await copyEntryFromLegacyStore(ctx, oldStore, op)
      } catch (err) {
        report.skipped++
        report.errors.push(`entry ${op.id || 'unknown'} copy failed: ${err?.message || err}`)
        continue
      }
      if (newOp) {
        existing.add(fp)
        report.copied++
        // Only now: the library holds the title for good. A marker the old folder refuses is kept beside the active
        // store instead, so a later start does not copy a title the user deletes back.
        titles.add(fp)
        const err = saveMarkerOrHistory(marker, ctx.opts.storage, { titles: [...titles] })
        if (err) throw err
      } else {
        missing.set(fp, { id: op.id, title: op.title, reason: 'checksum' })
        report.skipped++
        unclean.add(keyHex)
      }
    }

    if (!ctx.life.closing && report.errors.length === 0) {
      const lost = [...missing].filter(([fp]) => !titles.has(fp)).map(([, title]) => title)
      const unknownList = [...unknown.values()]
      finish = {
        copied: report.copied,
        locked: work.locked,
        unmigrated: lost.length,
        missing: [...lost, ...unknownList],
        lostCount: lost.length,
        unknownList
      }
    }
  } catch (err) {
    report.errors.push(`legacy dir ${legacyDir}: ${err?.message || err}`)
  } finally {
    await oldStore.close().catch((err) => {
      logger.debug('legacy corestore close failed:', err?.message || err)
    })
  }
  if (finish && !ctx.life.closing) {
    // Take the store stamp only after oldStore.close() finishes: opening/closing a store writes inside corestore/.
    const stamp = finish.unmigrated === 0 ? readStoreStamp(legacyDir) : null
    marker.result = {
      copied: finish.copied,
      locked: finish.locked,
      unmigrated: finish.unmigrated,
      missing: finish.missing
    }
    marker.store = stamp?.hash || null
    const err = saveMarkerOrHistory(marker, ctx.opts.storage, { titles: [...titles] })
    if (err) {
      report.errors.push(`legacy dir ${legacyDir}: ${err?.message || err}`)
    } else {
      report.complete = finish.unmigrated === 0 && marker.store !== null
      for (const keyHex of channels) if (!unclean.has(keyHex)) migratedChannels.add(keyHex)
      if (finish.lostCount > 0) {
        logger.warn(
          `an old folder holds ${finish.lostCount} titles that cannot be copied yet; its marker names them and a later start will retry`
        )
      }
      if (finish.unknownList.length > 0) {
        logger.warn(
          `a v2 old folder holds ${finish.unknownList.length} titles whose history could not be proven from the local channel log; not listed: ${finish.unknownList.map((t) => t.id).join(', ')}`
        )
      }
    }
  }
  return report
}

// Imports the Discover follows of an old folder of this account, once: a later import would bring back a creator
// that the user unfollowed. Marked only after `importDiscoverFollows(dir)` returned true (every follow is saved),
// and kept beside the active store when the old folder refuses that line.
async function importFollowsOnce(ctx, dir, importDiscoverFollows) {
  if (!readsStorageFormat(dir) || !isActiveAccountDir(ctx, dir)) return
  if (typeof importDiscoverFollows !== 'function') return
  const marker = readMarker(dir, ctx.channel.primaryKey)
  if (marker.follows) return
  const history = readReclaimHistory(ctx.opts.storage, ctx.channel.primaryKey)
  if (history.follows.has(dir)) return
  try {
    marker.follows = (await importDiscoverFollows(dir)) === true
    if (!marker.follows) return
    const err = saveMarkerOrHistory(marker, ctx.opts.storage, { follows: [dir] })
    if (err) throw err
  } catch (err) {
    logger.warn('legacy discover follows import failed:', err?.message || err)
  }
}

async function cleanupGhostSources(ctx, migratedChannels) {
  const cleaned = []
  let accountRaw = null
  if (!ctx.identity.isVaultLocked() && ctx.identity.idVault) {
    const st = await ctx.account.state().catch(() => null)
    accountRaw = st?.raw || null
  }
  const followed = new Set(ctx.sources.listSources().map((s) => s.key))
  for (const oldKey of migratedChannels) {
    if (!HEX64.test(oldKey) || oldKey === ctx.channel.primaryKey) continue
    let removed = false
    if (followed.has(oldKey)) {
      await ctx.sources.removeSource(oldKey).catch(() => {})
      removed = true
    }
    if (accountRaw && Object.prototype.hasOwnProperty.call(accountRaw, `source:${oldKey}`)) {
      await ctx.account.del(`source:${oldKey}`).catch(() => {})
      removed = true
    }
    if (removed) cleaned.push(oldKey)
  }
  return cleaned
}

// True only when the folder's saved identity proves it belongs to the active account: an equal master seed, or,
// when either seed is unknown (vaulted folder, locked node), an equal founded channel. A missing, unreadable, or
// different identity is treated as another account.
function isActiveAccountDir(ctx, dir) {
  const legacy = readLegacyIdentity(dir)
  if (legacy.errors.length > 0) return false
  const activeSeed = ctx.identity.idVault?.masterSeedHex() || ''
  if (legacy.seed && activeSeed) return legacy.seed === activeSeed
  const activeFounded = String(ctx.identity.foundedKey() || '').toLowerCase()
  return legacy.founded !== '' && legacy.founded === activeFounded
}

export function createMigrator(ctx) {
  let inflight = null

  async function migrateLocalLibrary({
    legacyDirs = [],
    cleanupGhosts = true,
    force = false
  } = {}) {
    if (inflight) return inflight
    inflight = (async () => {
      if (ctx.life.closing)
        return { migrated: 0, zeroCopy: 0, copied: 0, skipped: 0, cleanedSources: [] }
      await ctx.channel.refreshPrimaryCache()
      const existing = new Set()
      for (const item of ctx.channel.primaryCache.entries) {
        existing.add(entryFingerprint(item.entry || item))
      }
      const migratedChannels = new Set()

      const same = await migrateSameStore(ctx, existing, migratedChannels)
      let copied = 0
      let skipped = same.skipped
      let hadFailure = same.hadFailure
      const errors = [...same.errors]
      const dirs = []

      const selfDir = resolve(ctx.opts.storage)
      const seenDirs = new Set([selfDir])
      for (const rawDir of legacyDirs) {
        if (!rawDir || ctx.life.closing) continue
        const absDir = resolve(String(rawDir))
        if (seenDirs.has(absDir)) continue
        seenDirs.add(absDir)
        const res = await migrateLegacyDir(ctx, absDir, existing, migratedChannels, force)
        copied += res.copied
        skipped += res.skipped
        if (res.errors.length > 0) {
          hadFailure = true
          errors.push(...res.errors)
          for (const reason of res.errors) logger.warn('old folder copy not finished:', reason)
        }
        dirs.push({ dir: absDir, complete: res.complete })
      }

      const cleanedSources =
        cleanupGhosts && !hadFailure && !ctx.life.closing
          ? await cleanupGhostSources(ctx, migratedChannels)
          : []
      const migrated = same.zeroCopy + copied
      if (migrated > 0 || cleanedSources.length > 0) ctx.update()
      return {
        migrated,
        zeroCopy: same.zeroCopy,
        copied,
        skipped,
        failed: errors.length,
        errors,
        cleanedSources,
        dirs
      }
    })().finally(() => {
      inflight = null
    })
    return inflight
  }

  // Older installs left whole store folders behind. Copies the user's titles and follows out of each. No folder is
  // ever deleted: it can hold user data that no engine copies. `kept` and `keptBytes` tell what stays on disk.
  async function reclaimLegacyStorage({ legacyDirs = [], importDiscoverFollows = null } = {}) {
    const res = await migrateLocalLibrary({ legacyDirs, cleanupGhosts: true })
    const dirs = res.dirs || []
    let keptBytes = 0
    for (const { dir } of dirs) {
      await importFollowsOnce(ctx, dir, importDiscoverFollows)
      keptBytes += dirBytes(dir)
    }
    return { migrated: res.migrated, removed: 0, freedBytes: 0, kept: dirs.length, keptBytes }
  }

  return { migrateLocalLibrary, reclaimLegacyStorage }
}
