import b4a from 'b4a'
import Hyperbee2 from 'hyperbee2'
import { HEX64, ROLES, cleanText, parseUri } from '../protocol.js'
import {
  ART_MIMES,
  ART_MIME_CODES,
  META_KINDS,
  decodeCard,
  decodeIndexBucket,
  decodeList,
  decodeMetaOp,
  decodeSearchSnapshot,
  decodeShardEntry,
  encodeIndexBucket,
  encodeList,
  foldPrefix3,
  foldText
} from '../meta-wire.js'
import { applied } from './channel.js'

export const pad5 = (n) => String(n).padStart(5, '0')
export const isRemovableKey = (k) =>
  k.startsWith('card/') || k.startsWith('detail/') || k.startsWith('art/') || k.startsWith('shard/')

export function withTimeout(promise, ms) {
  let timer = null
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Metadata read timed out')), ms)
    timer.unref?.()
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

export function asMimeCode(v) {
  if (typeof v === 'number' && ART_MIMES[v]) return v
  if (typeof v === 'string' && ART_MIME_CODES[v.toLowerCase()])
    return ART_MIME_CODES[v.toLowerCase()]
  throw new Error(`Unsupported artwork mime: ${v}`)
}

// Finish a key's open, unregister and close in request order. Other keys stay independent.
export function orderedSubscriptions(subscribe, unsubscribe) {
  const turns = new Map()
  async function run(key, operation, value) {
    const previous = turns.get(key)
    let release
    const turn = new Promise((resolve) => {
      release = resolve
    })
    turns.set(key, turn)
    try {
      if (previous) await previous
      return await operation(value)
    } finally {
      if (turns.get(key) === turn) turns.delete(key)
      release()
    }
  }
  return {
    async addSource(spec, opts) {
      const parsed = parseMetaSpec(spec, opts)
      return run(parsed.key, subscribe, parsed)
    },
    removeSource(key) {
      const k = String(key || '')
        .trim()
        .toLowerCase()
      return run(k, unsubscribe, k)
    }
  }
}

export function parseMetaSpec(spec, opts = {}) {
  if (typeof spec === 'string') {
    const raw = spec.trim()
    const lower = raw.toLowerCase()
    if (HEX64.test(lower)) return { key: lower, alias: cleanText(opts.alias || '') }
    const parsed = parseUri(raw)
    if (parsed.action !== 'meta') throw new Error('Expected a peartube://meta/ URI or 64-hex key')
    return { key: parsed.key, alias: cleanText(opts.alias ?? parsed.alias) }
  }
  if (spec && typeof spec === 'object') {
    const base = parseMetaSpec(String(spec.uri || spec.key || ''), {
      alias: opts.alias ?? spec.alias
    })
    return { ...base, seedFull: opts.seedFull ?? spec.seedFull }
  }
  throw new Error('Metadata source URI or 64-hex key required')
}

function tryDecodeShardOwner(rec) {
  if (!rec) return null
  try {
    const dec = decodeShardEntry(rec.value)
    return { writer: dec.writer, coreKey: dec.coreKey }
  } catch (err) {
    void err
    return null
  }
}

// Deterministic ACL gate for multi-writer Metadata Autobees: founder is owner; every other writer
// must hold an explicit `writer/<hex>` grant (never an open-writer fallback).
export function makeMetaApply(getChHex, hooks = null) {
  return async function apply(nodes, view, host) {
    const chHex = getChHex()
    const roles = new Map()
    const seenArt = new Set()
    const deletedArt = new Set()
    const batchPut = new Set()
    const batchDel = new Set()
    const pendingShards = new Map() // shardKey -> { writer, coreKey }
    const ops = []
    async function resolveRole(writer) {
      if (writer === chHex) return 'owner'
      if (roles.has(writer)) return roles.get(writer)
      let role = ''
      const rec = await view.get(b4a.from(`writer/${writer}`))
      if (rec) {
        try {
          role = JSON.parse(b4a.toString(rec.value))?.role || ''
        } catch (err) {
          void err
        }
      }
      roles.set(writer, role)
      return role
    }
    for (const node of nodes) {
      const op = decodeMetaOp(node.value)
      if (!op) continue
      const writer = b4a.toString(node.key, 'hex')
      const role = await resolveRole(writer)
      if (!role) continue
      if (op.type === 'init') {
        if (writer !== chHex) continue
        roles.set(writer, 'owner')
        ops.push([
          'put',
          b4a.from(`writer/${writer}`),
          b4a.from(JSON.stringify({ role: 'owner', alias: op.alias || 'primary' }))
        ])
        if (op.owner) ops.push(['put', b4a.from('meta/owner'), b4a.from(op.owner)])
        if (op.alias) ops.push(['put', b4a.from('meta/alias'), b4a.from(op.alias)])
      } else if (op.type === 'grant') {
        if (role !== 'owner') continue
        const nextRole = ROLES.has(op.role) ? op.role : 'writer'
        const isIndexer = nextRole === 'owner' && op.indexer === true
        roles.set(op.writer, nextRole)
        ops.push(['del', b4a.from(`revoked/${op.writer}`)])
        await host.addWriter(b4a.from(op.writer, 'hex'), { isIndexer })
        const rec = { role: nextRole, alias: cleanText(op.alias || '') }
        if (isIndexer) rec.indexer = true
        ops.push(['put', b4a.from(`writer/${op.writer}`), b4a.from(JSON.stringify(rec))])
      } else if (op.type === 'revoke') {
        if (role !== 'owner' || op.writer === chHex) continue
        await host.removeWriter(b4a.from(op.writer, 'hex'))
        roles.set(op.writer, '')
        ops.push(['del', b4a.from(`writer/${op.writer}`)])
        ops.push(['put', b4a.from(`revoked/${op.writer}`), b4a.from('1')])
      } else if (op.type === 'putShard') {
        if (op.shard.writer !== writer && role !== 'owner') continue
        const sk = `shard/${pad5(op.shard.shardId)}`
        const cur = pendingShards.get(sk) || tryDecodeShardOwner(await view.get(b4a.from(sk)))
        // Immutable shard ownership: once a shardId is claimed by (writer, coreKey), another writer
        // cannot hijack or overwrite it; only the same (writer, coreKey) may update `retired`.
        if (cur && (cur.writer !== op.shard.writer || cur.coreKey !== op.shard.coreKey)) continue
        pendingShards.set(sk, { writer: op.shard.writer, coreKey: op.shard.coreKey })
        ops.push(['put', b4a.from(sk), op.raw])
      } else if (op.type === 'putArt') {
        if (seenArt.has(op.hash)) continue
        const existing = deletedArt.has(op.hash) ? null : await view.get(b4a.from(`art/${op.hash}`))
        deletedArt.delete(op.hash)
        seenArt.add(op.hash)
        if (!existing) ops.push(['put', b4a.from(`art/${op.hash}`), op.raw])
      } else if (op.type === 'putCard') {
        const keyStr = `card/${op.card.id}`
        batchPut.add(keyStr)
        batchDel.delete(keyStr)
        ops.push(['put', b4a.from(keyStr), op.raw])
      } else if (op.type === 'putDetail') {
        const keyStr = `detail/${op.detail.id}`
        batchPut.add(keyStr)
        batchDel.delete(keyStr)
        ops.push(['put', b4a.from(keyStr), op.raw])
      } else if (op.type === 'setSnapshot') {
        if (role !== 'owner' && role !== 'mod') continue
        ops.push(['put', b4a.from('meta/searchSnapshot'), op.raw])
      } else if (op.type === 'remove') {
        if ((role !== 'owner' && role !== 'mod') || !isRemovableKey(op.key)) continue
        if (op.key.startsWith('art/')) {
          const h = op.key.slice(4)
          seenArt.delete(h)
          deletedArt.add(h)
          ops.push(['del', b4a.from(op.key)])
        } else if (op.key.startsWith('card/') || op.key.startsWith('detail/')) {
          const k = b4a.from(op.key)
          const existed =
            batchPut.has(op.key) || (!batchDel.has(op.key) && Boolean(await view.get(k)))
          if (existed) {
            batchPut.delete(op.key)
            batchDel.add(op.key)
            ops.push(['del', k])
          }
        } else {
          ops.push(['del', b4a.from(op.key)])
        }
      }
    }
    if (!ops.length) return
    const w = view.write()
    for (const [kind, k, v] of ops) {
      if (kind === 'put') w.tryPut(k, v)
      else w.tryDelete(k)
    }
    await w.flush()
    if (hooks && (batchPut.size || batchDel.size)) {
      if (hooks.onBatch) {
        hooks.onBatch({ sourceKey: chHex, puts: [...batchPut], removes: [...batchDel] })
      } else {
        for (const keyStr of batchPut) hooks.onPut?.(keyStr, chHex)
        for (const keyStr of batchDel) hooks.onRemove?.(keyStr, chHex)
      }
    }
  }
}

export function mirrorMetaLanding(ctx, src, changes, globalSeedFull) {
  if (src.closed) return
  const scopeId = `meta:${src.key}`
  for (const name of ['system', 'view']) {
    const c = changes?.get(name)
    if (!c?.to?.key || c.incremental) continue
    const hex = b4a.toString(c.to.key, 'hex')
    ctx.replication.registerKey(hex, scopeId)
    if (!(src.seedFull || globalSeedFull)) continue
    const prev = src.landedCores.get(name)
    if (prev?.hex === hex) continue
    const core = src.scopedNs.get({ key: b4a.from(hex, 'hex') })
    src.landedCores.set(name, { hex, core })
    if (prev)
      prev.core.close().catch((err) => {
        void err
      })
    core
      .ready()
      .then(() => core.download({ start: 0, end: -1 }))
      .catch((err) => {
        void err
      })
  }
}

export async function registerKnownMetaCores(ctx, src) {
  if (ctx.life.closing || src.closed || !src.bee?.view?.head()?.length) return
  const scopeId = `meta:${src.key}`
  try {
    for await (const n of src.bee.view.createReadStream({
      gte: b4a.from('shard/'),
      lt: b4a.from('shard/\xff'),
      timeout: 500
    })) {
      if (ctx.life.closing || src.closed) return
      ctx.replication.registerKey(decodeShardEntry(n.value).coreKey, scopeId)
    }
    const snapNode = await src.bee.view
      .get(b4a.from('meta/searchSnapshot'), { timeout: 500 })
      .catch(() => null)
    if (snapNode && !ctx.life.closing && !src.closed) {
      ctx.replication.registerKey(decodeSearchSnapshot(snapNode.value).coreKey, scopeId)
    }
  } catch (err) {
    void err
  }
}

export async function seedMetaSource(ctx, src, globalSeedFull) {
  if (ctx.life.closing || src.closed || !(src.seedFull || globalSeedFull)) return
  const seedCore = (coreKey) => {
    if (ctx.life.closing || src.closed) return
    ctx.replication.registerKey(coreKey, `meta:${src.key}`)
    if (src.seedCores.has(coreKey)) return
    const c = src.scopedNs.get({ key: b4a.from(coreKey, 'hex') })
    src.seedCores.set(coreKey, c)
    c.ready()
      .then(() => {
        if (!src.closed) return c.download({ start: 0, end: -1 })
      })
      .catch((err) => {
        void err
      })
  }
  try {
    for await (const n of src.bee.view.createReadStream({
      gte: b4a.from('shard/'),
      lt: b4a.from('shard/\xff')
    })) {
      if (ctx.life.closing || src.closed) return
      seedCore(decodeShardEntry(n.value).coreKey)
    }
    const snapNode = await src.bee.view.get(b4a.from('meta/searchSnapshot'))
    if (snapNode && !ctx.life.closing && !src.closed)
      seedCore(decodeSearchSnapshot(snapNode.value).coreKey)
  } catch (err) {
    void err
  }
}

export function matchBucketHit(hit, qFold, qWords) {
  const hay = foldText(`${hit.title} ${hit.subtitle}`)
  if (!qWords.every((w) => hay.includes(w))) return -1
  const titleFold = foldText(hit.title)
  if (titleFold === qFold) return hit.score + 20_000
  if (titleFold.startsWith(qFold)) return hit.score + 10_000
  return hit.score
}

export async function buildAndPublishSnapshot(
  ctx,
  src,
  appendMeta,
  { lists = [], buckets = [], titleCount = 0 } = {}
) {
  await src.bee.update()
  if (!src.bee.writable) throw new Error('Metadata channel is not writable by this node')
  const prevNode = await src.bee.view.get(b4a.from('meta/searchSnapshot'))
  const generation = (prevNode ? decodeSearchSnapshot(prevNode.value).generation : 0) + 1
  const snapStore = src.scopedNs.session()
  const core = snapStore.get({ name: `search-snap-${generation}` })
  await core.ready()
  const snapBee = new Hyperbee2(snapStore, { core, writable: true, autoUpdate: false })
  try {
    await snapBee.ready()
    const coreKey = b4a.toString(core.key, 'hex')
    ctx.replication.registerKey(coreKey, `meta:${src.key}`)
    const batch = snapBee.write()
    for (const l of lists) {
      const encoded = encodeList(l)
      const dec = decodeList(encoded)
      batch.tryPut(b4a.from(`list/${dec.kind}/${dec.slug}`), encoded)
    }
    for (const b of buckets) {
      const encoded = encodeIndexBucket(b)
      const dec = decodeIndexBucket(encoded)
      batch.tryPut(b4a.from(`idx/${dec.kind}/${dec.prefix}`), encoded)
    }
    await batch.flush()
    const snapshot = { coreKey, generation, updatedAt: Date.now(), titleCount }
    await appendMeta(src, { type: 'setSnapshot', snapshot })
    const prevSnap = src.snapCache
    src.snapCache = { coreKey, bee: snapBee }
    if (prevSnap && prevSnap.bee !== snapBee)
      prevSnap.bee.close().catch((err) => {
        void err
      })
    return snapshot
  } catch (err) {
    await snapBee.close().catch((e) => {
      void e
    })
    throw err
  }
}

export async function openSnapshotBee(ctx, src, timeoutMs) {
  await applied(src.bee)
  const node = await src.bee.view
    .get(b4a.from('meta/searchSnapshot'), { timeout: timeoutMs })
    .catch(() => null)
  if (!node) return null
  const snap = decodeSearchSnapshot(node.value)
  ctx.replication.registerKey(snap.coreKey, `meta:${src.key}`)
  if (!src.snapCache || src.snapCache.coreKey !== snap.coreKey) {
    if (!src.snapOpening || src.snapOpening.coreKey !== snap.coreKey) {
      const promise = (async () => {
        const snapStore = src.scopedNs.session()
        const bee = new Hyperbee2(snapStore, {
          key: b4a.from(snap.coreKey, 'hex'),
          writable: false,
          autoUpdate: true
        })
        await bee.ready()
        if (src.closed || ctx.life.closing) {
          await bee.close().catch((err) => {
            void err
          })
          return null
        }
        const prev = src.snapCache
        src.snapCache = { coreKey: snap.coreKey, bee }
        if (prev && prev.bee !== bee)
          prev.bee.close().catch((err) => {
            void err
          })
        return bee
      })()
      src.snapOpening = { coreKey: snap.coreKey, promise }
      promise.finally(() => {
        if (src.snapOpening?.promise === promise) src.snapOpening = null
      })
    }
    await src.snapOpening.promise
  }
  const bee = src.snapCache?.bee
  if (!bee) return null
  if (bee.core.length === 0) {
    await withTimeout(bee.core.update({ wait: true }), timeoutMs).catch((err) => {
      void err
    })
    bee.update()
  }
  return bee.core.length > 0 ? bee : null
}

export async function querySnapshotList(ctx, sources, { kind, slug, timeoutMs }) {
  const k = String(kind || '')
    .trim()
    .toLowerCase()
  const s = String(slug || '')
    .trim()
    .toLowerCase()
  for (const src of sources.values()) {
    const snapBee = await openSnapshotBee(ctx, src, timeoutMs)
    if (!snapBee) continue
    const node = await snapBee
      .get(b4a.from(`list/${k}/${s}`), { timeout: timeoutMs })
      .catch(() => null)
    if (!node) continue
    const list = decodeList(node.value)
    const cards = []
    for (let i = 0; i < list.ids.length; i += 16) {
      const chunk = list.ids.slice(i, i + 16)
      const got = await Promise.all(
        chunk.map(async (id) => {
          const n = await src.bee.view
            .get(b4a.from(`card/${id}`), { timeout: timeoutMs })
            .catch(() => null)
          return n ? { ...decodeCard(n.value), source: src.key } : null
        })
      )
      for (const c of got) if (c) cards.push(c)
    }
    return { ...list, cards, source: src.key }
  }
  return null
}

export async function querySnapshotSearch(ctx, sources, { kind, query, limit = 20, timeoutMs }) {
  const pfx = foldPrefix3(query)
  if (!pfx) return []
  const qFold = foldText(query)
  const qWords = qFold.split(' ').filter(Boolean)
  const lim = Math.max(1, Math.min(200, Number(limit) || 20))
  const kNorm = typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : ''
  const kinds = kNorm ? [kNorm] : META_KINDS
  const byId = new Map()
  for (const src of sources.values()) {
    const snapBee = await openSnapshotBee(ctx, src, timeoutMs)
    if (!snapBee) continue
    for (const curKind of kinds) {
      const node = await snapBee
        .get(b4a.from(`idx/${curKind}/${pfx}`), { timeout: timeoutMs })
        .catch(() => null)
      if (!node) continue
      const bucket = decodeIndexBucket(node.value)
      for (const hit of bucket.hits) {
        const rank = matchBucketHit(hit, qFold, qWords)
        if (rank < 0) continue
        const prev = byId.get(hit.id)
        if (!prev || rank > prev._rank)
          byId.set(hit.id, { ...hit, kind: curKind, source: src.key, _rank: rank })
      }
    }
  }
  return [...byId.values()]
    .sort((a, b) => b._rank - a._rank || b.score - a.score || a.title.localeCompare(b.title))
    .slice(0, lim)
    .map(({ _rank, ...rest }) => rest)
}
