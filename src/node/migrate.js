// Local-library migrator for multi-device account linking.
// Adopts locally owned blobs from a prior namespace in the same Corestore with zero byte copy,
// or streams locally held blobs from legacy separate storage folders (e.g. pre-unification installs)
// into the active linked channel, then removes dead "Previous local channel" ghost sources.
import Autobee from 'autobee'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { makeApply, makeIsTrusted } from '../apply.js'
import { HEX64, decodeOp, isSystemViewKey } from '../protocol.js'
import { LOCAL_DB_CF } from './local-db.js'
import { readJsonState, writeJsonState } from '../state-file.js'
import {
  WORKLET_READ_STORAGE_OPTS,
  dirBytes,
  entryFingerprint,
  hasWholeBlob,
  readLegacyIdentity,
  streamCoreRange
} from './migrate-helpers.js'
import { readsStorageFormat } from './storage-format.js'
import { logger } from '#logger'

const MIGRATION_MARKER_VERSION = 2
// discover.json, discover.enc, and their quarantined `.corrupt-*` copies or write blocks.
const DISCOVER_FILE = /^discover\.(json|enc)(\.|$)/

async function discoverCandidateChannels(store, foundedKeys, primaryKey, sourceChannel = '') {
  const found = []
  const seen = new Set()
  const add = (nsName, keyHex) => {
    if (!HEX64.test(keyHex) || keyHex === primaryKey || seen.has(keyHex)) return
    seen.add(keyHex)
    found.push({ nsName, keyHex })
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

  // An explicit import is consent for one channel, not the guest or old tracker.
  if (sourceChannel) return found

  const legacyNs = store.namespace('tracker')
  const probe = legacyNs.get({ name: 'local', active: false })
  try {
    await probe.ready()
    const ref = await probe.getUserData('referrer')
    let keyHex = ''
    if (ref) keyHex = b4a.toString(ref, 'hex')
    else if (probe.length > 0) keyHex = b4a.toString(probe.key, 'hex')
    if (keyHex) add('tracker', keyHex)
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

async function readChannelAnnounces(store, nsName, keyHex, localOnly = false) {
  const ns = store.namespace(nsName)
  const bee = new Autobee(ns, b4a.from(keyHex, 'hex'), {
    apply: makeApply(() => keyHex),
    optimistic: false,
    isTrusted: makeIsTrusted(() => keyHex)
  })
  const ops = []
  try {
    await bee.ready()
    await bee.update()
    // The view key, not the payload or cached bytes, identifies the original writer.
    const writer = localOnly && b4a.toString(bee.local.key, 'hex')
    for await (const node of bee.view.createReadStream()) {
      const k = b4a.toString(node.key)
      if (isSystemViewKey(k) || k.startsWith('source/')) continue
      if (writer && k.split('/', 2)[1] !== writer) continue
      const op = decodeOp(node.value)
      if (op?.type === 'announce') ops.push(op)
    }
  } finally {
    await bee.close().catch(() => {})
    await ns.close().catch(() => {})
  }
  return ops
}

async function migrateSameStore(ctx, existing, migratedChannels, sourceChannel) {
  let zeroCopy = 0
  let skipped = 0
  const errors = []
  const { store } = ctx.storage
  const { primaryKey } = ctx.channel
  const keys = sourceChannel
    ? [sourceChannel]
    : [ctx.identity.foundedKey(), ...ctx.identity.formerFoundedKeys()]
  let candidates = []
  try {
    candidates = await discoverCandidateChannels(store, keys, primaryKey, sourceChannel)
  } catch (err) {
    errors.push(`same-store discovery failed: ${err?.message || err}`)
  }
  for (const { nsName, keyHex } of candidates) {
    if (ctx.life.closing) break
    let ops
    try {
      ops = await readChannelAnnounces(store, nsName, keyHex, true)
    } catch (err) {
      errors.push(`channel ${keyHex.slice(0, 12)} read failed: ${err?.message || err}`)
      continue
    }
    let channelComplete = true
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
      try {
        if (op.wrappedKey) throw new Error('Private upload belongs to the original account')
        if (!(await ctx.blobs.adoptOwned(op))) throw new Error('Upload data unavailable')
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
        channelComplete = false
        errors.push(`channel ${keyHex.slice(0, 12)} adopt failed: ${err?.message || err}`)
      }
    }
    if (channelComplete && !ctx.life.closing) migratedChannels.add(keyHex)
  }
  return { zeroCopy, skipped, errors }
}

async function copyEntryFromLegacyStore(ctx, oldStore, op) {
  const core = oldStore.get({ key: b4a.from(op.blobs, 'hex'), active: false })
  try {
    await core.ready()
    if (!(await hasWholeBlob(core, op.blob))) return false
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
      return false
    }
    await ctx.channel.append(newOp)
    return true
  } finally {
    await core.close().catch(() => {})
  }
}

async function copyChannelOps(ctx, oldStore, ops, existing) {
  let copied = 0
  let skipped = 0
  let locked = 0
  let unmigrated = 0
  let hadFailure = false
  let incomplete = false
  const errors = []
  for (const op of ops) {
    if (ctx.life.closing) {
      incomplete = true
      break
    }
    const fp = entryFingerprint(op)
    if (existing.has(fp)) {
      skipped++
      continue
    }
    // Private entries are not copied (their key belongs to the old store's vault): the folder must stay.
    if (op.wrappedKey) {
      locked++
      skipped++
      continue
    }
    try {
      const ok = await copyEntryFromLegacyStore(ctx, oldStore, op)
      if (ok) {
        existing.add(fp)
        copied++
      } else {
        unmigrated++
        skipped++
      }
    } catch (err) {
      hadFailure = true
      skipped++
      errors.push(`entry ${op.id || 'unknown'} copy failed: ${err?.message || err}`)
    }
  }
  return { copied, skipped, locked, unmigrated, hadFailure, incomplete, errors }
}

// `complete`: every owned entry of the folder now lives in the current store, so the folder holds nothing the
// user would lose. `locked` counts private entries that were not copied. `holdsActive`: the folder still holds the
// current channel itself (it was never copied, it is the same channel), so it must stay. A folder whose own format
// this engine cannot read (a newer engine's, or an unreadable marker) is kept as found, like another account's
// folder: never scanned, marked or deleted.
async function migrateLegacyDir(ctx, legacyDir, existing, migratedChannels, force) {
  if (!readsStorageFormat(legacyDir)) {
    return { copied: 0, skipped: 0, locked: 0, complete: false, hadFailure: false, errors: [] }
  }
  let copied = 0
  let skipped = 0
  let locked = 0
  let holdsActive = false
  const marker = join(legacyDir, `.migrated-to-${ctx.channel.primaryKey.slice(0, 16)}`)
  // Only trust versioned markers that record `unmigrated: 0`. Unversioned markers and older native v2
  // markers could be written after incomplete copies, so they trigger a fresh scan and get rewritten.
  let prev = null
  if (!force) {
    try {
      prev = readJsonState(marker, { onMissing: () => null, quarantine: false })
    } catch (err) {
      logger.warn('migration marker read failed; rescanning:', err?.message || err)
    }
  }
  if (
    prev?.version === MIGRATION_MARKER_VERSION &&
    prev.to === ctx.channel.primaryKey &&
    typeof prev.holdsActive === 'boolean' &&
    Number.isSafeInteger(prev.locked) &&
    prev.locked >= 0 &&
    prev.unmigrated === 0
  ) {
    return {
      copied,
      skipped,
      locked: prev.locked,
      complete: prev.holdsActive === false,
      hadFailure: false,
      errors: []
    }
  }

  const csDir = join(legacyDir, 'corestore')
  if (!existsSync(csDir)) {
    return { copied, skipped, locked, complete: false, hadFailure: false, errors: [] }
  }

  const { founded, formerFounded, errors: foundedErrors } = readLegacyIdentity(legacyDir)
  const coreStorage = new CoreStorage(
    csDir,
    ctx.opts.worklet
      ? { ...WORKLET_READ_STORAGE_OPTS, columnFamilies: [LOCAL_DB_CF] }
      : { columnFamilies: [LOCAL_DB_CF] }
  )
  const oldStore = new Corestore(coreStorage)
  let hadFailure = foundedErrors.length > 0
  let unmigrated = 0
  const errors = [...foundedErrors]
  try {
    await oldStore.ready()
    const activeInfo = await coreStorage.getInfo(
      hypercoreCrypto.discoveryKey(b4a.from(ctx.channel.primaryKey, 'hex')),
      { auth: false, head: true, hints: false }
    )
    holdsActive = Number(activeInfo?.head?.length) > 0
    const candidates = await discoverCandidateChannels(
      oldStore,
      [founded, ...formerFounded],
      ctx.channel.primaryKey
    )
    for (const { nsName, keyHex } of candidates) {
      if (ctx.life.closing) {
        hadFailure = true
        break
      }
      let ops
      try {
        ops = await readChannelAnnounces(oldStore, nsName, keyHex)
      } catch (err) {
        hadFailure = true
        errors.push(`legacy channel ${keyHex.slice(0, 12)} read failed: ${err?.message || err}`)
        continue
      }
      const res = await copyChannelOps(ctx, oldStore, ops, existing)
      copied += res.copied
      skipped += res.skipped
      locked += res.locked
      unmigrated += res.unmigrated
      if (res.errors.length) errors.push(...res.errors)
      if (res.hadFailure || res.incomplete) hadFailure = true
      const clean = !res.hadFailure && !res.incomplete && res.locked === 0 && res.unmigrated === 0
      if (!ctx.life.closing && clean) migratedChannels.add(keyHex)
    }
  } finally {
    await oldStore.close().catch((err) => {
      logger.debug('legacy corestore close failed:', err?.message || err)
    })
  }

  let complete = false
  if (!ctx.life.closing && !hadFailure && unmigrated === 0) {
    try {
      writeJsonState(
        marker,
        {
          version: MIGRATION_MARKER_VERSION,
          to: ctx.channel.primaryKey,
          at: Date.now(),
          copied,
          locked,
          holdsActive,
          unmigrated
        },
        { mode: 0o600 }
      )
      complete = !holdsActive
    } catch (err) {
      hadFailure = true
      errors.push(`migration marker write failed: ${err?.message || err}`)
      logger.warn('migration marker write failed:', err?.message || err)
    }
  }
  return { copied, skipped, locked, complete, hadFailure, errors }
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

// True when `dir` holds no Discover follows, or all of them were durably imported into the active store.
async function discoverFollowsMoved(dir, importDiscoverFollows) {
  try {
    const found = readdirSync(dir).filter((name) => DISCOVER_FILE.test(name))
    if (found.length === 0) return true
    // A quarantined copy or an interrupted write cannot be imported, so the folder stays.
    if (found.some((name) => !/^discover\.(json|enc)$/.test(name))) return false
    if (typeof importDiscoverFollows !== 'function') return false
    return (await importDiscoverFollows(dir)) === true
  } catch (err) {
    logger.warn('legacy discover follows check failed:', err?.message || err)
    return false
  }
}

export function createMigrator(ctx) {
  let inflight = null

  async function migrateLocalLibrary({
    sourceChannel = '',
    legacyDirs = [],
    cleanupGhosts = true,
    force = false
  } = {}) {
    if (inflight) return inflight
    inflight = (async () => {
      if (ctx.life.closing)
        return { migrated: 0, zeroCopy: 0, copied: 0, skipped: 0, cleanedSources: [] }
      await ctx.channel.refreshPrimaryCache()
      const existing = new Set(
        ctx.channel.primaryCache.entries.map((item) => entryFingerprint(item.entry || item))
      )
      const migratedChannels = new Set()

      const same = await migrateSameStore(ctx, existing, migratedChannels, sourceChannel)
      // Only a completed same-store read proves the linked writer was scanned.
      const imported = sourceChannel && migratedChannels.has(sourceChannel)
      const { errors } = same
      if (sourceChannel && !imported && !errors.length)
        errors.push('Original upload channel unavailable')
      let copied = 0
      let skipped = same.skipped
      let hadFailure = errors.length > 0
      const dirs = []

      const selfDir = resolve(ctx.opts.storage)
      const seenDirs = new Set([selfDir])
      for (const rawDir of sourceChannel ? [] : legacyDirs) {
        if (!rawDir || ctx.life.closing) continue
        const absDir = resolve(String(rawDir))
        if (seenDirs.has(absDir)) continue
        seenDirs.add(absDir)
        let res
        try {
          res = await migrateLegacyDir(ctx, absDir, existing, migratedChannels, force)
        } catch (err) {
          hadFailure = true
          errors.push(`legacy dir ${absDir}: ${err?.message || err}`)
          res = { copied: 0, skipped: 0, locked: 0, complete: false, hadFailure: true, errors: [] }
        }
        copied += res.copied
        skipped += res.skipped
        if (res.hadFailure) hadFailure = true
        if (res.errors?.length) errors.push(...res.errors)
        dirs.push({ dir: absDir, complete: res.complete, locked: res.locked })
      }

      if (ctx.life.closing) errors.push('Library closed before migration finished')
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
        ...(imported ? { importedChannel: sourceChannel } : {}),
        cleanedSources,
        dirs
      }
    })().finally(() => {
      inflight = null
    })
    return inflight
  }

  // Pre-unification installs left whole store folders behind. Copy what the user owns out of each, then delete
  // the folders whose copy finished with nothing private left behind. The active store, anything inside it or
  // above it, and the protected folders (the cast store) are never deleted. A folder of another or unproven
  // account is never deleted and its follows are never imported. A folder holding Discover follows is deleted
  // only after `importDiscoverFollows(dir)` returns true (every follow durably saved in the active store).
  async function reclaimLegacyStorage({
    legacyDirs = [],
    protectDirs = [],
    importDiscoverFollows = null
  } = {}) {
    const res = await migrateLocalLibrary({ legacyDirs, cleanupGhosts: true })
    const guarded = [ctx.opts.storage, ...protectDirs]
      .filter(Boolean)
      .map((d) => resolve(String(d)))
    const overlaps = (dir) =>
      guarded.some((g) => g === dir || g.startsWith(dir + sep) || dir.startsWith(g + sep))
    let removed = 0
    let kept = 0
    let freedBytes = 0
    for (const { dir, complete, locked } of res.dirs || []) {
      if (
        !complete ||
        locked > 0 ||
        overlaps(dir) ||
        resolve(dir, '..') === dir ||
        !isActiveAccountDir(ctx, dir)
      ) {
        kept++
        continue
      }
      if (!(await discoverFollowsMoved(dir, importDiscoverFollows))) {
        kept++
        continue
      }
      const bytes = dirBytes(dir)
      try {
        rmSync(dir, { recursive: true, force: true })
        removed++
        freedBytes += bytes
      } catch {
        kept++
      }
    }
    return { migrated: res.migrated, removed, freedBytes, kept }
  }

  return { migrateLocalLibrary, reclaimLegacyStorage }
}
