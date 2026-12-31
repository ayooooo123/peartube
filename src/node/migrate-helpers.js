import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { decodeOplog } from 'autobee/lib/encoding.js'
import b4a from 'b4a'
import { Readable } from 'streamx'
import { HEX48 } from '../crypto-primitives.js'
import { normalizeMnemonic, validateMnemonic } from '../mnemonic.js'
import { seedHexFromMnemonic } from './identity.js'
import { HEX64, decodeOp, str } from '../protocol.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'
import { withTimeout } from './meta-helpers.js'
import { logger } from '#logger'

const VAULT_VERSION = 1
// 3: keeps copied/known title fingerprints in every state, retries incomplete/checksum titles, and stamps finished
// folders with a post-close corestore hash so late writes trigger a rescan.
const MIGRATION_MARKER_VERSION = 3
const MAX_V2_LOG_BLOCKS = 100_000

function isValidOptionalFounded(val) {
  if (val === undefined || val === '') return true
  if (typeof val !== 'string') return false
  return HEX64.test(val.trim().toLowerCase())
}

// Channels founded before `founded` replaced them. A malformed list keeps the folder, as a malformed `founded` does.
function isValidOptionalFormerFounded(val) {
  return val === undefined || (Array.isArray(val) && val.every((k) => str(k, HEX64)))
}

function isValidIdentityForDiscovery(val) {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    isValidOptionalFounded(val.founded) &&
    isValidOptionalFormerFounded(val.formerFounded)
  )
}

function isValidVaultForDiscovery(val) {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    val.v === VAULT_VERSION &&
    typeof val.nonce === 'string' &&
    HEX48.test(val.nonce.trim().toLowerCase()) &&
    typeof val.ct === 'string' &&
    val.ct.length > 0 &&
    isValidOptionalFounded(val.founded)
  )
}

export const WORKLET_READ_STORAGE_OPTS = {
  writeBufferSize: 4 * 1024 * 1024,
  maxOpenFiles: 16,
  maxBackgroundJobs: 2,
  maxFileOpeningThreads: 2,
  blockCache: false,
  tableCacheIndexAndFilterBlocks: false,
  topLevelIndexPinningTier: 0,
  partitionPinningTier: 0,
  unpartitionedPinningTier: 0,
  optimizeFiltersForMemory: true,
  treeCache: { maxSize: 128 }
}

// Reads the account a legacy store folder belonged to: its founded channel and, when saved in plaintext, its
// master seed (or the seed of the recovery phrase that older builds saved). A vaulted folder keeps the seed
// encrypted, so `seed` stays '', and `channelKey` comes from the vault header instead.
export function readLegacyIdentity(dir) {
  let founded = ''
  let formerFounded = []
  let channelKey = ''
  let seed = ''
  const errors = []
  try {
    const raw = readJsonState(join(dir, 'identity.json'), {
      onMissing: () => null,
      quarantine: false,
      validate: isValidIdentityForDiscovery
    })
    if (typeof raw?.founded === 'string' && raw.founded.trim()) {
      founded = raw.founded.trim().toLowerCase()
    }
    if (raw?.formerFounded) formerFounded = raw.formerFounded
    const rawSeed = typeof raw?.masterSeed === 'string' ? raw.masterSeed.trim().toLowerCase() : ''
    const phrase = typeof raw?.mnemonic === 'string' ? normalizeMnemonic(raw.mnemonic) : ''
    if (HEX64.test(rawSeed)) seed = rawSeed
    else if (phrase && validateMnemonic(phrase)) seed = seedHexFromMnemonic(phrase)
    else if (phrase) errors.push('legacy identity.json holds a recovery phrase that is not valid')
  } catch (err) {
    errors.push(`legacy identity.json read failed: ${err?.message || err}`)
  }
  try {
    const rawVault = readJsonState(join(dir, 'vault.enc'), {
      onMissing: () => null,
      quarantine: false,
      validate: isValidVaultForDiscovery
    })
    if (!founded && typeof rawVault?.founded === 'string' && rawVault.founded.trim()) {
      founded = rawVault.founded.trim().toLowerCase()
    }
    const rawKey =
      typeof rawVault?.channelKey === 'string' ? rawVault.channelKey.trim().toLowerCase() : ''
    if (HEX64.test(rawKey)) channelKey = rawKey
  } catch (err) {
    errors.push(`legacy vault.enc read failed: ${err?.message || err}`)
  }
  return { founded, formerFounded, channelKey, seed, errors }
}

// Deterministic SHA-256 over sorted (rel, size, mtimeMs) file metadata entries.
// Sorted by raw UTF-8 bytes of `rel` (with `/` separators) so JS and Rust produce identical hashes.
export function hashStoreEntries(entries) {
  const sorted = [...entries].sort((a, b) => b4a.compare(b4a.from(a.rel), b4a.from(b.rel)))
  const hash = createHash('sha256')
  for (const { rel, size, mtimeMs } of sorted) {
    hash.update(b4a.from(`${rel}\0${size}\0${mtimeMs}\n`))
  }
  return hash.digest('hex')
}

// Cheap read-only snapshot of `<dir>/corestore`: walks regular files with bare readdirSync/lstatSync (no option
// objects that bare-fs ignores, whole-millisecond mtimeMs). Returns `{ hash, maxMtimeMs }` or `null` on any I/O error
// so a failed read never counts as unchanged.
export function readStoreStamp(dir) {
  const root = join(dir, 'corestore')
  const entries = []
  let maxMtimeMs = 0
  const walk = (cur, prefix) => {
    for (const name of readdirSync(cur)) {
      const full = join(cur, name)
      const st = lstatSync(full)
      const rel = prefix ? `${prefix}/${name}` : name
      if (st.isDirectory()) {
        walk(full, rel)
      } else if (st.isFile()) {
        const mtimeMs = Math.trunc(st.mtimeMs)
        entries.push({ rel, size: st.size, mtimeMs })
        if (mtimeMs > maxMtimeMs) maxMtimeMs = mtimeMs
      }
    }
  }
  try {
    walk(root, '')
  } catch {
    return null
  }
  return { hash: hashStoreEntries(entries), maxMtimeMs }
}

export const isUnreadable = (err) => err?.code === 'STATE_FILE_UNREADABLE'

// Adds an error to the report of an old folder. After a file that could not be read, the run may not import the
// follows of the folder either.
export function noteFailure(report, what, err) {
  report.errors.push(`${what}: ${err?.message || err}`)
  if (isUnreadable(err)) report.unread = true
}

// The store of an old folder has no peers, so a block that it lacks never comes: each step of a read there must end.
// `entry` is for each entry, so a long list has the time that it needs.
export const OLD_READ_LIMITS = { step: 5 * 60_000, entry: 60_000 }
export const within = (read, ms) => (ms ? withTimeout(read, ms, 'the read took too long') : read)

// False only when the old folder has no store. A check that failed is no answer, like a record that cannot be read.
export function hasStore(csDir) {
  try {
    statSync(csDir)
    return true
  } catch (err) {
    if (err?.code === 'ENOENT') return false
    throw Object.assign(err, { code: 'STATE_FILE_UNREADABLE' })
  }
}

// A marker or a history. Null when the file is not there or is damaged. Throws when the read failed: such a file can
// name titles that the user deleted, so it must not count as empty, and its write block stays until a good read.
function readRecord(path) {
  try {
    return readJsonState(path, { quarantine: false })
  } catch (err) {
    if (isUnreadable(err)) throw err
    logger.warn('damaged old folder record ignored:', err?.message || err)
    clearStateFileBlock(path)
    return null
  }
}

// What the copy of an old folder into the channel `to` has done, saved in that folder. `finished` is true only when
// the folder needs no scan on this start: v3 with `unmigrated === 0` and a matching post-close corestore stamp.
// Every v3 marker keeps `titles` so a rescan never copies back a title the user deleted.
// `follows` records whether the folder's Discover follows were imported.
// `legacyV2`: a version 2 marker named no titles, so the channel log must be read before a copy. A version 3 marker
// that is saved before the whole folder was read keeps that as `checkLog`.
export function readMarker(dir, to) {
  const marker = {
    path: join(dir, `.migrated-to-${to.slice(0, 16)}`),
    version: 0,
    to,
    result: null,
    store: null,
    titles: new Set(),
    follows: false,
    finished: false,
    legacyV2: false
  }
  const saved = readRecord(marker.path)
  if (saved?.to !== to) return marker
  const { version, copied = 0, locked = 0, unmigrated, missing = [] } = saved
  const current = version === MIGRATION_MARKER_VERSION
  marker.version = version
  if (current) {
    marker.legacyV2 = saved.checkLog === true
    if (Array.isArray(saved.titles)) {
      for (const fp of saved.titles) if (typeof fp === 'string') marker.titles.add(fp)
    }
    marker.follows = saved.follows === true
    if (Number.isSafeInteger(unmigrated) && unmigrated >= 0) {
      marker.result = {
        copied,
        locked,
        unmigrated,
        missing: Array.isArray(missing) ? missing : []
      }
      if (
        !marker.legacyV2 &&
        unmigrated === 0 &&
        typeof saved.store === 'string' &&
        saved.store.length > 0
      ) {
        const stamp = readStoreStamp(dir)
        if (stamp && stamp.hash === saved.store) {
          marker.store = saved.store
          marker.finished = true
        }
      }
    }
  } else if (version === 2 && unmigrated === 0) {
    // A late save can have an mtime at or before `at`. Check the local log once before upgrading.
    marker.legacyV2 = true
  }
  return marker
}

export function saveMarker({ path, to, result, store, titles, follows, legacyV2 }) {
  writeJsonState(
    path,
    {
      version: MIGRATION_MARKER_VERSION,
      to,
      at: Date.now(),
      ...result,
      ...(result && result.unmigrated === 0 && store ? { store } : {}),
      titles: [...titles],
      ...(follows ? { follows } : {}),
      ...(legacyV2 ? { checkLog: true } : {})
    },
    { mode: 0o600 }
  )
}

// The same history as the marker, kept beside the active store. The marker lives in the old folder, which can refuse
// the write; this copy is then what stops a later start from copying a deleted title back, or from importing a
// folder's follows again after the user unfollowed a creator. Only written when the marker write failed.
const RECLAIM_HISTORY_FILE = '.reclaim-history.json'

export function readReclaimHistory(storageDir, to) {
  const saved = readRecord(join(storageDir, RECLAIM_HISTORY_FILE))
  if (saved?.version !== 1 || saved?.to !== to) return { titles: new Set(), follows: new Set() }
  const strings = (list) =>
    new Set(Array.isArray(list) ? list.filter((v) => typeof v === 'string') : [])
  return { titles: strings(saved.titles), follows: strings(saved.follows) }
}

// Writes the old folder's marker. When that folder refuses the write, keeps the same history beside the active store
// instead, so a later start still knows which titles were in the library, and whose follows were imported.
// Returns why the marker was not saved, or that the history cannot be read: it is then left as it is.
export function saveMarkerOrHistory(marker, storageDir, keep) {
  try {
    saveMarker(marker)
    return null
  } catch (err) {
    try {
      const history = readReclaimHistory(storageDir, marker.to)
      for (const fp of keep.titles || []) history.titles.add(fp)
      for (const dir of keep.follows || []) history.follows.add(dir)
      writeJsonState(
        join(storageDir, RECLAIM_HISTORY_FILE),
        {
          version: 1,
          to: marker.to,
          at: Date.now(),
          titles: [...history.titles],
          follows: [...history.follows]
        },
        { mode: 0o600 }
      )
    } catch (err2) {
      logger.warn('reclaim history not saved:', err2?.message || err2)
      if (isUnreadable(err2)) return err2
    }
    return err
  }
}

export function entryFingerprint(op) {
  return `${op.id || ''}\0${op.sha256 || ''}\0${op.size || 0}`
}

export async function hasWholeBlob(core, blob) {
  if (!core || core.length === 0) return false
  const start = Number(blob?.blockOffset) || 0
  const len = Number(blob?.blockLength) || 0
  if (len <= 0 || start < 0 || start + len > core.length) return false
  return core.has(start, start + len)
}

async function holdsWhole(oldStore, op) {
  const core = oldStore.get({ key: b4a.from(op.blobs, 'hex'), active: false })
  try {
    await core.ready()
    return await hasWholeBlob(core, op.blob)
  } finally {
    await core.close().catch((err) => logger.warn('legacy blob close failed:', err))
  }
}

// A released v2 marker has no title list. Only a complete local log can prove a title is new.
export async function readPrimaryAnnounceHistory(ctx) {
  const ch = ctx.channel?.channel
  const fingerprints = new Set()
  const incomplete = { complete: false, fingerprints }
  if (!ch?.system || !ch.local || ch.fastForwardTo) return incomplete
  for (const core of [ch.system.bee?.core, ch.view?.core]) {
    if (core && core.length > 0 && (!core.writable || !(await core.has(0, core.length)))) {
      return incomplete
    }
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
    return incomplete
  }
  let scanned = 0
  for (const { key, length, core: existingCore } of writers.values()) {
    let core = existingCore
    try {
      if (!core) {
        core = ch.store.get({ key, active: false })
        await core.ready()
      }
      const target = Math.max(core.length || 0, length)
      if ((core.length || 0) < target || scanned + target > MAX_V2_LOG_BLOCKS) return incomplete
      if (target > 0 && !(await core.has(0, target))) return incomplete
      for (let i = 0; i < target; i++) {
        const buf = await core.get(i, { wait: false })
        if (!buf) return incomplete
        const value = decodeOplog(buf)?.value
        if (!value) continue
        const op = decodeOp(value)
        if (op?.type === 'announce') fingerprints.add(entryFingerprint(op))
      }
      scanned += target
    } catch {
      return incomplete
    } finally {
      if (!existingCore && core) {
        await core.close().catch((err) => logger.warn('legacy writer close failed:', err))
      }
    }
  }
  return { complete: true, fingerprints }
}

// Sorts the titles of one old channel: already known here, private, not whole, unknown (v2 incomplete log), or to copy.
export async function sortTitles(oldStore, keyHex, ops, existing, work) {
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

export function streamCoreRange(core, blob, isClosing) {
  let idx = Number(blob.blockOffset) || 0
  const endIdx = idx + (Number(blob.blockLength) || 0)
  return new Readable({
    read(cb) {
      if (isClosing()) return cb(new Error('Node closing'))
      if (idx >= endIdx) {
        this.push(null)
        return cb(null)
      }
      const batchEnd = Math.min(endIdx, idx + 32)
      const reqs = []
      while (idx < batchEnd) reqs.push(core.get(idx++, { wait: false }))
      Promise.all(reqs).then((blocks) => {
        if (blocks.some((b) => !b)) return cb(new Error('Missing local block during migration'))
        for (const blk of blocks) this.push(blk)
        cb(null)
      }, cb)
    }
  })
}

// `own`: this device made the channel. An older build also kept the channel of another person under `tracker`.
export async function discoverCandidateChannels(store, foundedKeys, primaryKey) {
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

// Bytes of regular files under `dir`, never following links.
export function dirBytes(dir) {
  let total = 0
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    logger.debug('dirBytes scan failed:', err?.message || err)
    return 0
  }
  for (const ent of entries) {
    const path = join(dir, ent.name)
    if (ent.isDirectory()) total += dirBytes(path)
    else if (ent.isFile()) total += lstatSync(path, { throwIfNoEntry: false })?.size || 0
  }
  return total
}
