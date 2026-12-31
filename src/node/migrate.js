// Local-library migrator for multi-device account linking.
// Adopts locally owned blobs from a prior namespace in the same Corestore with zero byte copy,
// or streams locally held blobs from legacy separate storage folders (e.g. pre-unification installs)
// into the active linked channel, then removes dead "Previous local channel" ghost sources.
import Autobee from 'autobee'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import b4a from 'b4a'
import { statfsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { makeApply, makeIsTrusted } from '../apply.js'
import { HEX64, decodeOp, isSystemViewKey } from '../protocol.js'
import { publishState, untilMayPublish } from './admission.js'
import { LOCAL_DB_CF } from './local-db.js'
import {
  OLD_READ_LIMITS,
  WORKLET_READ_STORAGE_OPTS,
  dirBytes,
  discoverCandidateChannels,
  entryFingerprint,
  hasStore,
  isUnreadable,
  noteFailure,
  readLegacyIdentity,
  readMarker,
  readPrimaryAnnounceHistory,
  readReclaimHistory,
  readStoreStamp,
  saveMarkerOrHistory,
  sortTitles,
  streamCoreRange,
  within
} from './migrate-helpers.js'
import { readsStorageFormat } from './storage-format.js'
import { logger } from '#logger'

// Space a copy leaves free: the store still needs room for its log and its compaction.
const COPY_FREE_MARGIN = 512 * 1024 * 1024

async function viewAnnounces(bee, { step, entry } = {}) {
  const ops = []
  await within(bee.update(), step)
  const nodes = bee.view.createReadStream()[Symbol.asyncIterator]()
  for (let next; !(next = await within(nodes.next(), entry)).done;) {
    const node = next.value
    const k = b4a.toString(node.key)
    if (isSystemViewKey(k) || k.startsWith('source/')) continue
    const op = decodeOp(node.value)
    if (op?.type === 'announce') ops.push(op)
  }
  return ops
}

async function readChannelAnnounces(store, nsName, keyHex, limits = {}) {
  const ns = store.namespace(nsName)
  const bee = new Autobee(ns, b4a.from(keyHex, 'hex'), {
    apply: makeApply(() => keyHex),
    optimistic: false,
    isTrusted: makeIsTrusted(() => keyHex)
  })
  try {
    await within(bee.ready(), limits.step)
    return await viewAnnounces(bee, limits)
  } finally {
    // The close waits for an open that waits for a block. Only the close of the store ends that one.
    await within(bee.close(), limits.entry).catch(() => {})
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
        const state = await publishState(ctx)
        const open = state === 'open'
        // Only a title that this device can adopt waits for the admission.
        if (!open && (await ctx.blobs.canAdopt(op))) {
          return { zeroCopy, skipped, hadFailure, errors, stop: state }
        }
        if (!open || !(await ctx.blobs.adoptOwned(op))) {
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

// Copies the user's own titles out of an old store folder. A folder whose own format this engine cannot read (a newer
// engine's, or an unreadable marker) is left as found, like another account's folder: never scanned or marked.
// `stop`: why the run already stopped. The folder is then only read.
async function migrateLegacyDir(ctx, legacyDir, existing, migratedChannels, { force, stop }) {
  const report = { copied: 0, skipped: 0, complete: false, errors: [] }
  if (!readsStorageFormat(legacyDir)) return report
  const marker = readMarker(legacyDir, ctx.channel.primaryKey)
  // What a stopped copy keeps: `force` forgets it only for a copy that goes on.
  const before = { ...marker, titles: [...marker.titles] }
  if (force) {
    marker.finished = false
    marker.result = null
    marker.store = null
    marker.legacyV2 = false
    marker.titles.clear()
  }
  if (marker.finished) return { ...report, complete: true }

  const csDir = join(legacyDir, 'corestore')
  if (!hasStore(csDir)) return report

  // Opening a store writes in it, so a full disk stops here.
  if (freeDiskBytes(ctx.opts.storage) < COPY_FREE_MARGIN) {
    report.errors.push('not enough free space to open an old folder')
    return report
  }

  // A marker write that failed before this start left the same history beside the active store.
  const history = readReclaimHistory(ctx.opts.storage, ctx.channel.primaryKey)

  // A version 3 marker with `checkLog` waits for a complete log. A real version 2 marker does not: its new titles are
  // then listed as unknown.
  const waits = marker.legacyV2 && marker.version !== 2
  let v2Log = null
  try {
    if (marker.legacyV2) v2Log = await readPrimaryAnnounceHistory(ctx)
  } catch (err) {
    if (!waits) throw err
  }
  if (waits && !v2Log?.complete) {
    report.errors.push('the channel log is not complete, so an old folder waits for a later start')
    return report
  }

  const { founded, formerFounded, errors } = readLegacyIdentity(legacyDir)
  report.errors.push(...errors)
  const oldStorage = new CoreStorage(
    csDir,
    ctx.opts.worklet
      ? { ...WORKLET_READ_STORAGE_OPTS, columnFamilies: [LOCAL_DB_CF] }
      : { columnFamilies: [LOCAL_DB_CF] }
  )
  const oldStore = new Corestore(oldStorage)
  // Clear prior result/store before any mid-copy checkpoint write so an interrupted rescan stays unfinished.
  marker.result = null
  marker.store = null
  const { titles } = marker
  // The titles of the history were in the library, so one that the user deleted is not copied back.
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
        ops = await readChannelAnnounces(oldStore, nsName, keyHex, OLD_READ_LIMITS)
      } catch (err) {
        noteFailure(report, `legacy channel ${keyHex.slice(0, 12)} read failed`, err)
        continue
      }
      await sortTitles(oldStore, keyHex, ops, existing, work)
    }
    report.skipped = work.skipped
    let state = stop
    if (!state && plan.some(({ fp }) => !titles.has(fp))) state = await publishState(ctx)
    if (state && state !== 'open') {
      // The user can delete a title before the admission, and a later run must know that the library had it. The
      // marker still asks for the channel log, and the folder stays unfinished.
      const saved = new Set([...before.titles, ...history.titles])
      const seen = [...titles].filter((fp) => !unknown.has(fp))
      const known = new Set([...saved, ...seen])
      if (!before.finished && known.size > saved.size) {
        const kept = { ...marker, legacyV2: before.legacyV2, titles: known }
        // A refused write leaves the old marker, so only what this scan saw goes beside the active store. A `force`
        // that goes on after the admission reads that list, and would skip the titles that it must forget.
        const err = saveMarkerOrHistory(kept, ctx.opts.storage, { titles: seen })
        if (err) noteFailure(report, `legacy dir ${legacyDir}`, err)
      }
      return { ...report, stop: state }
    }

    // The whole folder was read with the channel log. Until then each marker save asks for the log again.
    if (!ctx.life.closing && report.errors.length === 0) marker.legacyV2 = false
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
    noteFailure(report, `legacy dir ${legacyDir}`, err)
  } finally {
    // A Corestore that failed to open leaves its storage open, and a second run would then find the folder locked.
    for (const part of [oldStore, oldStorage]) {
      await part.close().catch((err) => {
        logger.debug('legacy corestore close failed:', err?.message || err)
      })
    }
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
      noteFailure(report, `legacy dir ${legacyDir}`, err)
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
  try {
    const marker = readMarker(dir, ctx.channel.primaryKey)
    if (marker.follows) return
    const history = readReclaimHistory(ctx.opts.storage, ctx.channel.primaryKey)
    // After a close the host's Discover list can be another account's. No await may come between this and the import.
    if (ctx.life.closing || history.follows.has(dir)) return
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

  // A copy stores the bytes of a title first and publishes them after that. A device that may not publish yet would
  // wait there, and each start would store the title again. So the run stops before the first title that it would
  // copy, only reads the folders that are left, and answers with the reason in `stop` (see publishState).
  async function run({ legacyDirs = [], cleanupGhosts = true, force = false } = {}) {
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
      let { stop = null } = same
      const errors = [...same.errors]
      const dirs = []

      const selfDir = resolve(ctx.opts.storage)
      const seenDirs = new Set([selfDir])
      for (const rawDir of legacyDirs) {
        if (!rawDir || ctx.life.closing) continue
        const absDir = resolve(String(rawDir))
        if (seenDirs.has(absDir)) continue
        seenDirs.add(absDir)
        const how = { force, stop }
        const res = await migrateLegacyDir(ctx, absDir, existing, migratedChannels, how).catch(
          (err) => {
            // A marker or history that cannot be read now leaves this folder for the next start. After a stop, an
            // error of this folder must not hide the reason of the stop.
            const unread = isUnreadable(err)
            if (!stop && !unread) throw err
            const errors = [`legacy dir ${absDir}: ${err?.message || err}`]
            return { copied: 0, skipped: 0, complete: false, errors, unread }
          }
        )
        stop ||= res.stop
        copied += res.copied
        skipped += res.skipped
        if (res.errors.length > 0) {
          hadFailure = true
          errors.push(...res.errors)
          for (const reason of res.errors) logger.warn('old folder copy not finished:', reason)
        }
        dirs.push({ dir: absDir, complete: res.complete, ...(res.unread && { unread: true }) })
      }

      const cleanedSources =
        cleanupGhosts && !hadFailure && !stop && !ctx.life.closing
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
        dirs,
        ...(stop ? { stop } : {})
      }
    })().finally(() => {
      inflight = null
    })
    return inflight
  }

  // Waits for the admission outside the shared run, which a reclaim joins and must not wait for.
  async function migrateLocalLibrary(opts) {
    let res = await run(opts)
    while (res.stop) {
      await untilMayPublish(ctx, res.stop)
      res = await run(opts)
    }
    return res
  }

  // Older installs left whole store folders behind. Copies the user's titles and follows out of each. No folder is
  // ever deleted: it can hold user data that no engine copies. `kept` and `keptBytes` tell what stays on disk.
  // It never waits for the admission: it imports the follows, and a later start copies the titles.
  async function reclaimLegacyStorage({ legacyDirs = [], importDiscoverFollows = null } = {}) {
    const res = await run({ legacyDirs, cleanupGhosts: true })
    if (res.stop) {
      logger.warn('old titles not copied: this device may not publish in its channel now')
    }
    const dirs = res.dirs || []
    let keptBytes = 0
    for (const { dir, unread } of dirs) {
      if (!unread) await importFollowsOnce(ctx, dir, importDiscoverFollows)
      keptBytes += dirBytes(dir)
    }
    return { migrated: res.migrated, removed: 0, freedBytes: 0, kept: dirs.length, keptBytes }
  }

  return { migrateLocalLibrary, reclaimLegacyStorage }
}
