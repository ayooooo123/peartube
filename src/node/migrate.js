// Local-library migrator for multi-device account linking.
// Adopts locally owned blobs from a prior namespace in the same Corestore with zero byte copy,
// or streams locally held blobs from legacy separate storage folders (e.g. pre-unification installs)
// into the active linked channel, then removes dead "Previous local channel" ghost sources.
import Autobee from 'autobee'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { Readable } from 'streamx'
import { makeApply, makeIsTrusted } from '../apply.js'
import { HEX64, decodeOp, isSystemViewKey } from '../protocol.js'
import { LOCAL_DB_CF } from './local-db.js'
import { createVaultManager } from '../vault.js'
import { readJsonState, writeJsonState } from '../state-file.js'

const WORKLET_READ_STORAGE_OPTS = {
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

function readFoundedFromDir(dir) {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
    if (typeof raw?.founded === 'string' && HEX64.test(raw.founded))
      return raw.founded.toLowerCase()
    // ast-grep-ignore: js-no-empty-catch -- missing or unreadable legacy identity.json is non-fatal
  } catch {}
  try {
    const meta = createVaultManager(dir).metadata()
    if (typeof meta?.founded === 'string' && HEX64.test(meta.founded))
      return meta.founded.toLowerCase()
    // ast-grep-ignore: js-no-empty-catch -- missing or unreadable legacy vault metadata is non-fatal
  } catch {}
  return ''
}

function entryFingerprint(op) {
  return `${op.id || ''}\0${op.sha256 || ''}\0${op.size || 0}`
}

async function hasWholeBlob(core, blob) {
  if (!core || core.length === 0) return false
  const start = Number(blob?.blockOffset) || 0
  const len = Number(blob?.blockLength) || 0
  if (len <= 0 || start < 0 || start + len > core.length) return false
  return core.has(start, start + len)
}

function streamCoreRange(core, blob, isClosing) {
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

async function discoverCandidateChannels(store, foundedHex, primaryKey) {
  const found = []
  const seen = new Set()
  const add = (nsName, keyHex) => {
    if (!HEX64.test(keyHex) || keyHex === primaryKey || seen.has(keyHex)) return
    seen.add(keyHex)
    found.push({ nsName, keyHex })
  }

  if (HEX64.test(foundedHex) && foundedHex !== primaryKey) {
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

async function readChannelAnnounces(store, nsName, keyHex) {
  const ns = store.namespace(nsName)
  const bee = new Autobee(ns, b4a.from(keyHex, 'hex'), {
    apply: makeApply(() => keyHex),
    optimistic: false,
    isTrusted: makeIsTrusted(() => keyHex)
  })
  const ops = []
  try {
    await bee.ready()
    await bee.update().catch(() => {})
    for await (const node of bee.view.createReadStream()) {
      const k = b4a.toString(node.key)
      if (isSystemViewKey(k) || k.startsWith('source/')) continue
      const op = decodeOp(node.value)
      if (op?.type === 'announce') ops.push(op)
    }
  } finally {
    await bee.close().catch(() => {})
    await ns.close().catch(() => {})
  }
  return ops
}

async function migrateSameStore(ctx, existing, migratedChannels) {
  let zeroCopy = 0
  let skipped = 0
  const founded = ctx.identity.foundedKey()
  const candidates = await discoverCandidateChannels(
    ctx.storage.store,
    founded,
    ctx.channel.primaryKey
  )
  for (const { nsName, keyHex } of candidates) {
    if (ctx.life.closing) break
    migratedChannels.add(keyHex)
    const ops = await readChannelAnnounces(ctx.storage.store, nsName, keyHex).catch(() => [])
    for (const op of ops) {
      if (ctx.life.closing) break
      const fp = entryFingerprint(op)
      if (existing.has(fp) || op.wrappedKey) {
        skipped++
        continue
      }
      const adopted = await ctx.blobs.adoptOwned(op)
      if (!adopted) {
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
    }
  }
  return { zeroCopy, skipped }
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
  let hadFailure = false
  for (const op of ops) {
    if (ctx.life.closing) break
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
      } else skipped++
    } catch {
      hadFailure = true
      skipped++
    }
  }
  return { copied, skipped, locked, hadFailure }
}

// Bytes of regular files under `dir`, never following links (the same files `rmSync` removes).
function dirBytes(dir) {
  let total = 0
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const ent of entries) {
    const path = join(dir, ent.name)
    if (ent.isDirectory()) total += dirBytes(path)
    else if (ent.isFile()) total += lstatSync(path, { throwIfNoEntry: false })?.size || 0
  }
  return total
}

// `complete`: every owned entry of the folder now lives in the current store, so the folder holds nothing the
// user would lose. `locked` counts private entries that were not copied. `holdsActive`: the folder still holds the
// current channel itself (it was never copied, it is the same channel), so it must stay.
async function migrateLegacyDir(ctx, legacyDir, existing, migratedChannels, force) {
  let copied = 0
  let skipped = 0
  let locked = 0
  let holdsActive = false
  const marker = join(legacyDir, `.migrated-to-${ctx.channel.primaryKey.slice(0, 16)}`)
  // A marker from before `holdsActive` was recorded cannot prove the folder is safe to delete: run again (copies
  // are skipped by fingerprint, so a re-run only re-checks).
  const prev = force ? null : readJsonState(marker)
  if (
    prev?.to === ctx.channel.primaryKey &&
    typeof prev.holdsActive === 'boolean' &&
    Number.isSafeInteger(prev.locked) &&
    prev.locked >= 0
  ) {
    return {
      copied,
      skipped,
      locked: prev.locked,
      complete: prev.holdsActive === false
    }
  }

  const csDir = join(legacyDir, 'corestore')
  if (!existsSync(csDir)) return { copied, skipped, locked, complete: false }

  const founded = readFoundedFromDir(legacyDir)
  const coreStorage = new CoreStorage(
    csDir,
    ctx.opts.worklet
      ? { ...WORKLET_READ_STORAGE_OPTS, columnFamilies: [LOCAL_DB_CF] }
      : { columnFamilies: [LOCAL_DB_CF] }
  )
  const oldStore = new Corestore(coreStorage)
  let hadFailure = false
  try {
    await oldStore.ready()
    const activeInfo = await coreStorage.getInfo(
      hypercoreCrypto.discoveryKey(b4a.from(ctx.channel.primaryKey, 'hex')),
      { auth: false, head: true, hints: false }
    )
    holdsActive = Number(activeInfo?.head?.length) > 0
    const candidates = await discoverCandidateChannels(oldStore, founded, ctx.channel.primaryKey)
    for (const { nsName, keyHex } of candidates) {
      if (ctx.life.closing) break
      migratedChannels.add(keyHex)
      const ops = await readChannelAnnounces(oldStore, nsName, keyHex).catch(() => {
        hadFailure = true
        return []
      })
      const res = await copyChannelOps(ctx, oldStore, ops, existing)
      copied += res.copied
      skipped += res.skipped
      locked += res.locked
      if (res.hadFailure) hadFailure = true
    }
  } finally {
    await oldStore.close().catch(() => {})
  }

  let complete = false
  if (!ctx.life.closing && !hadFailure) {
    try {
      writeJsonState(
        marker,
        { to: ctx.channel.primaryKey, at: Date.now(), copied, locked, holdsActive },
        { mode: 0o600 }
      )
      complete = !holdsActive
      // ast-grep-ignore: js-no-empty-catch -- migration marker write is best-effort
    } catch {}
  }
  return { copied, skipped, locked, complete }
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
      const existing = new Set(
        ctx.channel.primaryCache.entries.map((item) => entryFingerprint(item.entry || item))
      )
      const migratedChannels = new Set()

      const same = await migrateSameStore(ctx, existing, migratedChannels)
      let copied = 0
      let skipped = same.skipped
      const dirs = []

      const selfDir = resolve(ctx.opts.storage)
      const seenDirs = new Set([selfDir])
      for (const rawDir of legacyDirs) {
        if (!rawDir || ctx.life.closing) continue
        const absDir = resolve(String(rawDir))
        if (seenDirs.has(absDir)) continue
        seenDirs.add(absDir)
        const res = await migrateLegacyDir(ctx, absDir, existing, migratedChannels, force).catch(
          () => ({ copied: 0, skipped: 0, locked: 0, complete: false })
        )
        copied += res.copied
        skipped += res.skipped
        dirs.push({ dir: absDir, complete: res.complete, locked: res.locked })
      }

      const cleanedSources = cleanupGhosts ? await cleanupGhostSources(ctx, migratedChannels) : []
      const migrated = same.zeroCopy + copied
      if (migrated > 0 || cleanedSources.length > 0) ctx.update()
      return { migrated, zeroCopy: same.zeroCopy, copied, skipped, cleanedSources, dirs }
    })().finally(() => {
      inflight = null
    })
    return inflight
  }

  // Pre-unification installs left whole store folders behind. Copy what the user owns out of each, then delete
  // the folders whose copy finished with nothing private left behind. The active store, anything inside it or
  // above it, and the protected folders (the cast store) are never deleted.
  async function reclaimLegacyStorage({ legacyDirs = [], protectDirs = [] } = {}) {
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
      if (!complete || locked > 0 || overlaps(dir) || resolve(dir, '..') === dir) {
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
