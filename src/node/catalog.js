import b4a from 'b4a'
import {
  HEX64,
  cleanMusic,
  cleanText,
  decodeOp,
  describeEntry,
  formatWatchUri,
  isSystemViewKey,
  parseUri,
  str
} from '../protocol.js'
import { applied } from './channel.js'

export function isStreamableAnnounce(entry) {
  if (!entry || entry.type !== 'announce') return false
  if (!str(entry.blobs, HEX64)) return false
  if (!Number.isSafeInteger(entry.size) || entry.size <= 0) return false
  const blob = entry.blob
  if (!blob || typeof blob !== 'object') return false
  return (
    Number.isSafeInteger(blob.blockOffset) &&
    blob.blockOffset >= 0 &&
    Number.isSafeInteger(blob.blockLength) &&
    blob.blockLength > 0 &&
    Number.isSafeInteger(blob.byteOffset) &&
    blob.byteOffset >= 0 &&
    Number.isSafeInteger(blob.byteLength) &&
    blob.byteLength > 0
  )
}

export function createCatalog(ctx) {
  const ephemeralWatches = new Map()
  const MAX_WATCHES = 32

  // Every catalog record the node knows, one per file (id + hash), with its raw announce as `entry`.
  // `idPrefix` keeps a listing to the ids that start with it, without a scan of the whole own channel.
  async function collect(id = null, { source: filterSource = null, idPrefix = '' } = {}) {
    if (filterSource && ctx.sources.extraSources.has(filterSource)) {
      await ctx.sources.wakeSource(filterSource, { touch: true })
    }
    const activeRefresh = []
    let primaryRows = null
    // An id lookup never walks the whole view: a full scan blocks on regions the view has not
    // downloaded yet, and that delay is exactly what made a co-writer's publish read as absent.
    // `applied()` catches the oplog up; the range read below fetches the key it wants.
    if (id) {
      if (ctx.channel.usePrimary() || ctx.channel.hasEntries()) await applied(ctx.channel.channel)
      for (const s of ctx.sources.extraSources.values()) {
        if (filterSource && filterSource !== s.key) continue
        if (s.bee) await applied(s.bee)
      }
    } else {
      if (
        (ctx.channel.usePrimary() || ctx.channel.hasEntries()) &&
        (!filterSource || filterSource === ctx.channel.primaryKey)
      ) {
        activeRefresh.push(
          idPrefix
            ? ctx.sources.scanPrimaryIds(idPrefix).then((rows) => (primaryRows = rows))
            : ctx.channel.refreshPrimaryCache()
        )
      }
      for (const s of ctx.sources.extraSources.values()) {
        if (filterSource && filterSource !== s.key) continue
        if (s.bee) activeRefresh.push(ctx.sources.refreshSourceCache(s))
      }
      if (activeRefresh.length > 0) await Promise.all(activeRefresh)
    }

    // `collect(id)` uses a direct B-tree range read on awake views (and O(1) `byId` on hibernated
    // or genesis-boot caches). `collect(null)` reads the already-fresh incremental in-memory index
    // populated by `refreshPrimaryCache()` / `refreshSourceCache()` without walking views twice.
    const raw = []
    const pushRaw = new Map()
    const addRaw = (rec) => {
      if (!pushRaw.has(rec.key)) pushRaw.set(rec.key, rec)
    }
    const readViewRange = async (view, viaKey, prefix) => {
      const range = { gte: b4a.from(`${id}/`), lt: b4a.from(`${id}/\xff`) }
      for await (const node of view.createReadStream(range)) {
        const sub = b4a.toString(node.key)
        if (isSystemViewKey(sub)) continue
        const op = decodeOp(node.value)
        if (op?.type === 'announce') {
          ctx.replication.registerKey(op.blobs, `channel:${viaKey}`)
          addRaw({
            key: prefix ? `${prefix}${sub}` : sub,
            entry: op,
            source: viaKey,
            sourceKind: 'channel'
          })
        }
      }
    }
    if (
      (ctx.channel.usePrimary() || ctx.channel.hasEntries()) &&
      (!filterSource || filterSource === ctx.channel.primaryKey)
    ) {
      if (id) {
        await readViewRange(ctx.channel.channel.view, ctx.channel.primaryKey, null)
      } else {
        for (const { sub, entry } of primaryRows || ctx.channel.primaryCache.entries) {
          addRaw({ key: sub, entry, source: ctx.channel.primaryKey, sourceKind: 'channel' })
        }
      }
    }
    for (const s of ctx.sources.extraSources.values()) {
      if (filterSource && filterSource !== s.key) continue
      if (id && s.bee && (s.bee.view.head()?.length || 0) > 0) {
        await readViewRange(s.bee.view, s.key, `channel:${s.key}/`)
        continue
      }
      const list = id ? s.byId.get(id) || [] : s.entries
      for (const { sub, entry } of list) {
        if (idPrefix && !entry.id.startsWith(idPrefix)) continue
        addRaw({ key: `channel:${s.key}/${sub}`, entry, source: s.key, sourceKind: 'channel' })
      }
    }
    raw.push(...pushRaw.values())
    for (const [key, item] of ephemeralWatches) {
      if (idPrefix && !item.entry.id.startsWith(idPrefix)) continue
      if ((!id || item.entry.id === id) && (!filterSource || filterSource === 'direct'))
        raw.push({ key, ...item })
    }

    // Batch-probe unindexed candidate discovery keys straight out of RocksDB in one `getInfos` pass,
    // negative-caching absent keys in `absentDisc` so repeat catalog searches touch zero disk.
    const openToProbe = []
    const diskToProbe = []
    const seenBlobs = new Set()
    for (const r of raw) {
      if (!isStreamableAnnounce(r.entry)) continue
      const h = r.entry.blobs
      if (seenBlobs.has(h) || ctx.blobs.ownedBlobs.has(h)) continue
      seenBlobs.add(h)
      if (ctx.blobs.slotSet.has(h) || ctx.blobs.blobCores.has(h)) {
        openToProbe.push(h)
        continue
      }
      if (ctx.blobs.cachedBlobs.has(h)) continue
      const d = ctx.blobs.blobDisc(h)
      if (ctx.blobs.absentDisc.has(d.hex)) continue
      diskToProbe.push(h)
    }
    for (let i = 0; i < openToProbe.length; i += 16) {
      await Promise.all(openToProbe.slice(i, i + 16).map((h) => ctx.blobs.blobCore(h)))
    }
    for (let i = 0; i < diskToProbe.length; i += 256) {
      const batch = diskToProbe.slice(i, i + 256)
      const infos = await ctx.storage.coreStorage
        .getInfos(
          batch.map((h) => ctx.blobs.blobDisc(h).buf),
          { auth: false, head: true, hints: false }
        )
        .catch(() => null)
      // A failed probe says nothing about its batch: skipping it leaves those keys uncached for the next search,
      // where an empty answer would have recorded every one of them as absent.
      if (!infos) continue
      const withData = []
      for (let j = 0; j < batch.length; j++) {
        const h = batch[j]
        const info = infos[j]
        if (!info) {
          ctx.blobs.absentDisc.add(ctx.blobs.blobDisc(h).hex)
        } else if (!info.head || info.head.length === 0) {
          ctx.blobs.recordCached(h, 0, 0, 0)
        } else {
          withData.push(h)
        }
      }
      for (let k = 0; k < withData.length; k += 16) {
        await Promise.all(
          withData.slice(k, k + 16).map(async (h) => {
            if (ctx.blobs.cachedBlobs.has(h)) return
            const tmp = ctx.storage.store.get({ key: b4a.from(h, 'hex'), active: false })
            try {
              await tmp.ready()
              const blocks = tmp.length > 0 ? await tmp.count(0, tmp.length) : 0
              ctx.blobs.recordCached(h, tmp.length, tmp.byteLength, blocks)
            } finally {
              await tmp.close().catch(() => {})
            }
          })
        )
      }
    }

    // Deduplicate across channels/writers synchronously for the 99.9% uncached/per-video fast path,
    // only awaiting legacy shared-slot slice counts when actually present on disk.
    const files = new Map()
    // The same bytes in separate cores (two uploads of one file), public ones only: the blob server can read any of
    // them for the others (`setAlternates`).
    const copies = new Map() // `sha256:size` -> Map<blobsHex, { blobs, blob }>
    // Per title (`id/sha256`), the bytes held here of each copy. Every copy of a title held here is the title's: after
    // a failover the node holds bytes of both copies, and the listing keeps one of them.
    const heldCopies = new Map() // `id/sha256` -> Map<`blobsHex/blockOffset`, bytes>
    const range = (entry) => `${entry.blobs}/${entry.blob.blockOffset}/${entry.blob.blockLength}`
    const rank = (r) => {
      const p = r.key.split('/')
      return [
        !r.locked ? 1 : 0,
        r.local ? 1 : 0,
        r.cachedBytes,
        r.key.endsWith(':0') ? 1 : 0,
        p[p.length - 2] === r.source ? 1 : 0
      ]
    }
    const better = (a, b) => {
      const x = rank(a)
      const y = rank(b)
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] > y[i]
      return false
    }
    for (const { key, entry, source, sourceKind } of raw) {
      if (!isStreamableAnnounce(entry)) continue
      // An explicit flag, never the title, keeps fixture media out of every listing on a normal node.
      if (entry.synthetic === true && !ctx.opts?.includeSynthetic) continue
      const isPrivateEntry = Boolean(entry.wrappedKey)
      const vk = isPrivateEntry ? ctx.blobs.resolveVideoKey(entry, source) : null
      const locked = Boolean(isPrivateEntry && !vk)
      const owned = ctx.blobs.ownedBlobs.get(entry.blobs)
      let cached = 0
      let usage
      if (owned) {
        cached = entry.size
      } else {
        const core = ctx.blobs.blobCores.get(entry.blobs)
        const meta = ctx.blobs.cachedBlobs.get(entry.blobs)
        if (core?.opened || (meta && meta.blocks > 0)) {
          const sourceCore = core?.opened ? core : meta
          if (sourceCore.length > entry.blob.blockLength || entry.blob.blockOffset > 0) {
            usage = { length: sourceCore.length, byteLength: sourceCore.byteLength }
          }
          cached = await ctx.blobs.entryCachedBytes(core, entry, usage)
        }
      }
      if (!owned && cached > 0 && cached >= entry.size) ctx.net.offerCopy(entry.blobs)
      const rec = {
        key,
        entry,
        id: entry.id,
        title: cleanText(entry.title, entry.id),
        size: entry.size,
        sha256: entry.sha256,
        // On this device for good: owned, or a pinned/kept copy that is whole. A whole stream in the volunteer
        // cache is not: the next eviction pass may take it.
        local:
          Boolean(owned) ||
          ((ctx.blobs.slotSet.has(entry.blobs) || ctx.blobs.isHeldBlob(entry.blobs)) &&
            cached >= entry.size),
        pinned: ctx.blobs.isPinnedKey(key),
        cachedBytes: cached,
        private: isPrivateEntry,
        epoch: entry.epoch || 0,
        locked,
        source,
        sourceKind
      }
      const fk = `${rec.id}/${rec.sha256}`
      if (cached > 0) {
        const copy = range(entry)
        if (!heldCopies.has(fk)) heldCopies.set(fk, new Map())
        const held = heldCopies.get(fk)
        const bytes = Math.min(cached, entry.size)
        if (!held.has(copy) || held.get(copy).bytes < bytes)
          held.set(copy, { bytes, usage, key: entry.blobs })
      }
      if (!files.has(fk) || better(rec, files.get(fk))) files.set(fk, rec)
      if (!isPrivateEntry && !entry.epoch && str(entry.sha256, HEX64)) {
        const ck = `${entry.sha256}:${entry.size}`
        if (!copies.has(ck)) copies.set(ck, new Map())
        const group = copies.get(ck)
        if (group.size < 8 || group.has(entry.blobs))
          group.set(entry.blobs, { blobs: entry.blobs, blob: entry.blob })
      }
    }
    // A prefix lookup does not see the copies under other ids, so it must not replace a fuller group.
    for (const group of idPrefix ? [] : copies.values()) {
      if (group.size > 1) ctx.blobs.setAlternates([...group.values()])
    }
    // A mirror can publish one range under several IDs. All belong in Saved here,
    // but only the first contributes those bytes to the library total.
    const counted = new Set()
    const covered = new Map()
    for (const [fk, held] of heldCopies) {
      const rec = files.get(fk)
      const own = range(rec.entry)
      let copyBytes = 0
      let listedBytes = 0
      for (const [copy, { bytes, usage, key }] of held) {
        if (copy !== own) copyBytes += bytes
        if (counted.has(copy)) continue
        counted.add(copy)
        if (!usage?.blocks) {
          listedBytes += bytes
          continue
        }
        // Status scales blocks by core size, not file size. Round cumulative
        // coverage once so splitting a core into files cannot create spare bytes.
        const before = covered.get(key) || 0
        const after = before + usage.blocks
        const estimate = (n) => Math.round((n / usage.length) * usage.byteLength)
        listedBytes += estimate(after) - estimate(before)
        covered.set(key, after)
      }
      if (copyBytes > 0) rec.copyBytes = copyBytes
      if (listedBytes !== Math.min(rec.cachedBytes, rec.size) + copyBytes)
        rec.listedBytes = listedBytes
    }

    return [...files.values()]
  }

  async function search(
    id = null,
    { source = null, query = null, limit = 0, offset = 0, idPrefix = '' } = {}
  ) {
    let list = await collect(id, { source, idPrefix })
    const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
    if (q) {
      list = list.filter((r) => r.title.toLowerCase().includes(q) || r.id.toLowerCase().includes(q))
    }
    const off = Math.max(0, Number(offset) || 0)
    const lim = Math.max(0, Number(limit) || 0)
    if (off > 0 || lim > 0) {
      list = lim > 0 ? list.slice(off, off + lim) : list.slice(off)
    }
    return list.map(entryView)
  }

  // The announces global search may offer (src/search.js): public, from a channel, and held whole by this node, so
  // whoever finds one can read it from this node over the connection the search came on. Whether a file is media is
  // the relay's `media-check` plugin's call, not the catalog's.
  async function publicEntries() {
    const list = await collect()
    return list
      .filter(
        (r) =>
          r.sourceKind === 'channel' &&
          !r.entry.wrappedKey &&
          !r.entry.epoch &&
          r.size > 0 &&
          r.cachedBytes >= r.size
      )
      .map((r) => r.entry)
  }

  // A catalog record as every view shows it: its fields, what the title/id say it is, and how to play or share it.
  // The watch link names the channel it was found in: whoever opens it joins that channel's swarm, where the peers
  // that cached the video serve it, since only its publisher and relays announce the video itself.
  // `music` arrives from any peer, so it is clamped again on the way out (`cleanMusic`), never trusted from the log;
  // an announce written by a build without it simply has none.
  function entryView({ entry, ...rest }) {
    const music = cleanMusic(entry.music)
    // Live swarm playability, read only from in-memory state so listing the catalog never triggers a DHT
    // lookup or opens a closed core. `entryHealth` reports what is already open here; `seeders` counts peers
    // holding the whole file. A complete local copy plays offline regardless of the swarm.
    const health = ctx.blobs.entryHealth(entry)
    const open = health.open === true
    const seeders = open ? Math.max(0, Number(health.wholePeers) || 0) : 0
    const local = rest.local === true
    const fullCache = Number(rest.size) > 0 && Number(rest.cachedBytes) >= Number(rest.size)
    // Settled needs both a finished lookup and the ranges of every peer it found: a seeder that connected but
    // has not sent its ranges yet counts as 0 whole peers, and Android hides a settled entry with no seeders.
    // 'discovering' means that a lookup runs now. In every other case nothing is being checked, so the state is
    // 'idle': a closed core, a whole file that needs no peer, a lookup that failed, or one whose peers left or have
    // not sent their ranges. All come from the core that serves, which after a failover is the other copy.
    let swarmState = 'idle'
    if (open && health.discoverySettled === true && health.rangesKnown === true)
      swarmState = 'settled'
    else if (open && health.discovering === true) swarmState = 'discovering'
    const playable = Boolean(local || fullCache || (open && seeders > 0))
    return {
      ...rest,
      ...(music ? { music } : {}),
      ...describeEntry(rest.id, rest.title),
      streamUrl: ctx.blobs.streamUrl(entry),
      magnetUrl: formatWatchUri(entry, rest.source, 'channel'),
      open,
      seeders,
      swarmState,
      playable
    }
  }

  let discoveredCache = null
  let discoveredAtEpoch = 0
  async function discoveredSources() {
    if (discoveredCache && discoveredAtEpoch === ctx.channel.viewEpoch()) return discoveredCache
    const epochSnap = ctx.channel.viewEpoch()
    if (ctx.channel.usePrimary() || ctx.channel.hasEntries())
      await ctx.channel.refreshPrimaryCache()
    await Promise.all(
      [...ctx.sources.extraSources.values()]
        .filter((s) => s.bee)
        .map((s) => ctx.sources.refreshSourceCache(s))
    )
    const active = new Set(ctx.sources.listSources().map((s) => s.key))
    const found = new Map()
    const collect = (list) => {
      for (const item of list) {
        if (!active.has(item.key) && !found.has(item.key)) found.set(item.key, item)
      }
    }
    if (ctx.channel.usePrimary() || ctx.channel.hasEntries())
      collect(ctx.channel.primaryCache.discovered)
    for (const s of ctx.sources.extraSources.values()) collect(s.discovered)
    const list = [...found.values()]
    discoveredCache = list
    discoveredAtEpoch = epochSnap
    return list
  }

  function primaryCachedEntry(sub) {
    const list = ctx.channel.primaryCache?.entries
    if (!Array.isArray(list) || list.length === 0) return null
    for (const item of list) {
      if (item.sub === sub) return item.entry
    }
    return null
  }

  async function viewGetBounded(view, keyBuf) {
    try {
      return await view.get(keyBuf, { timeout: 5_000 })
    } catch (err) {
      if (err?.code === 'REQUEST_TIMEOUT' || err?.code === 'BLOCK_NOT_AVAILABLE') return null
      throw err
    }
  }

  async function findEntry(key) {
    if (ephemeralWatches.has(key)) return ephemeralWatches.get(key).entry
    const subMatch = key.match(/^(?:channel|tracker):([0-9a-f]{64})\/(.+)$/)
    if (subMatch) {
      if (subMatch[1] === ctx.channel.primaryKey) {
        const cached = primaryCachedEntry(subMatch[2])
        if (cached) {
          if (cached.blobs)
            ctx.replication.registerKey(cached.blobs, `channel:${ctx.channel.primaryKey}`)
          if (cached.wrappedKey) ctx.blobs.resolveVideoKey(cached, ctx.channel.primaryKey)
          return cached
        }
        await applied(ctx.channel.channel)
        const n = await viewGetBounded(ctx.channel.channel.view, b4a.from(subMatch[2]))
        const op = n ? decodeOp(n.value) : null
        if (op?.wrappedKey) ctx.blobs.resolveVideoKey(op, ctx.channel.primaryKey)
        return op
      }
      const src = ctx.sources.extraSources.get(subMatch[1])
      if (!src) return null
      if (src.bySub.has(subMatch[2])) {
        const cachedOp = src.bySub.get(subMatch[2])
        if (cachedOp?.blobs) ctx.replication.registerKey(cachedOp.blobs, `channel:${src.key}`)
        if (cachedOp?.wrappedKey) ctx.blobs.resolveVideoKey(cachedOp, src.key)
        return cachedOp
      }
      const bee = await ctx.sources.wakeSource(src.key, { touch: true })
      if (!bee) return null
      await applied(bee)
      const n = await viewGetBounded(bee.view, b4a.from(subMatch[2]))
      let op = n ? decodeOp(n.value) : null
      if (!op && src.bySub.has(subMatch[2])) {
        op = src.bySub.get(subMatch[2])
      }
      if (op?.wrappedKey) ctx.blobs.resolveVideoKey(op, src.key)
      return op
    }
    const cached = primaryCachedEntry(key)
    if (cached) {
      if (cached.wrappedKey) ctx.blobs.resolveVideoKey(cached, ctx.channel.primaryKey)
      return cached
    }
    await applied(ctx.channel.channel)
    const n = await viewGetBounded(ctx.channel.channel.view, b4a.from(key))
    const op = n ? decodeOp(n.value) : null
    if (op?.wrappedKey) ctx.blobs.resolveVideoKey(op, ctx.channel.primaryKey)
    return op
  }

  async function openUri(uri) {
    const parsed = parseUri(uri)
    if (parsed.action === 'receiver')
      throw new Error('A TV receiver link pairs through casting, not the catalog')
    if (parsed.action === 'access') {
      const source = await ctx.sources.addSource(uri)
      return {
        action: 'access',
        channel: parsed.channel,
        epoch: parsed.epoch,
        key: parsed.epochKey,
        source
      }
    }
    if (parsed.action === 'meta') {
      const source = await ctx.meta.addSource(uri)
      return { action: 'meta', source }
    }
    if (parsed.action === 'source')
      return { action: 'source', source: await ctx.sources.addSource(parsed) }
    // A watch link's channel is where the video's peers are. Both public and private routing join an
    // ephemeral `source-swarm:` topic (LRU-capped at 4 inside network.js) without following the channel.
    if (parsed.sourceKey) {
      ctx.net.joinEphemeralSource(parsed.sourceKey)
    }
    if (parsed.action !== 'watch' || !parsed.entry?.blobs || !parsed.entry?.blob) {
      throw new Error('Unsupported or invalid watch link')
    }
    const { entry } = parsed
    ctx.replication.registerKey(entry.blobs, `watch:${entry.blobs}`)
    if (parsed.sourceKey) ctx.replication.registerKey(entry.blobs, `channel:${parsed.sourceKey}`)
    const key = `watch/${entry.blobs}:${entry.blob.blockOffset}`
    // Newest last; an opened link that nothing plays any more leaves once 32 are held.
    ephemeralWatches.delete(key)
    ephemeralWatches.set(key, { entry, source: parsed.sourceKey || 'direct', sourceKind: 'watch' })
    for (const [k, item] of ephemeralWatches) {
      if (ephemeralWatches.size <= MAX_WATCHES) break
      if (k !== key && !ctx.blobs.blobCores.has(item.entry.blobs)) ephemeralWatches.delete(k)
    }
    await ctx.blobs.warm(entry)
    ctx.update()
    return {
      action: 'watch',
      entry: entryView({
        key,
        id: entry.id,
        title: entry.title,
        size: entry.size,
        sha256: entry.sha256,
        local: ctx.blobs.isOwnedBlob(entry.blobs),
        pinned: ctx.blobs.isPinnedKey(key),
        cachedBytes: await ctx.blobs.entryCachedBytes(ctx.blobs.blobCores.get(entry.blobs), entry),
        private: false,
        epoch: 0,
        locked: false,
        source: parsed.sourceKey || 'direct',
        sourceKind: 'watch',
        entry
      })
    }
  }

  // The channel a listing key comes from: the one a followed channel's key names, or the one an opened watch link
  // named ('direct' when it named none). Null for any other key.
  function sourceOf(key) {
    const watch = ephemeralWatches.get(key)
    if (watch) return watch.source
    return /^(?:channel|tracker):([0-9a-f]{64})\//.exec(key)?.[1] || null
  }

  return {
    ephemeralWatches,
    search,
    publicEntries,
    discoveredSources,
    findEntry,
    sourceOf,
    openUri
  }
}
