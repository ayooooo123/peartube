import b4a from 'b4a'
import { cleanText, decodeOp, isSystemViewKey } from '../protocol.js'
import { withPermits, yieldIfBusy } from './runtime-guards.js'

const BACKOFF_STRIDE = 64

export function applySnapshotsToSources(accountSnapshots, extraSources, snapshots = []) {
  if (!Array.isArray(snapshots)) return false
  let changed = false
  for (const snap of snapshots) {
    if (!snap?.key) continue
    accountSnapshots.set(snap.key, snap)
    const src = extraSources.get(snap.key)
    if (src && !src.hydrated) {
      src.snapshot = snap
      if (!src.alias && snap.title) src.alias = snap.title
      changed = true
    }
  }
  return changed
}

export function formatSourceListEntry(s) {
  return {
    key: s.key,
    kind: 'channel',
    alias: s.alias,
    primary: false,
    writable: false,
    entries: s.entries.length,
    active: Boolean(s.bee),
    hydrated: s.hydrated,
    ...(!s.hydrated && s.snapshot
      ? { preview: true, snapshotTitle: s.snapshot.title, snapshotCount: s.snapshot.count }
      : {})
  }
}

export function indexChannelRecords(target, entriesList, discoveredList, { merge = false } = {}) {
  // A view can be read while it is still catching up, and a follower's scan then holds fewer
  // announces than the library already knows. Replacing wholesale let one partial read wipe the
  // catalog down to a single title; merging keeps what was already proven and adds what is new.
  const byId = merge ? new Map(target.byId) : new Map()
  const bySub = merge ? new Map(target.bySub) : new Map()
  const entries = merge ? new Map(target.entries.map((it) => [it.sub, it])) : new Map()
  for (const item of entriesList) {
    if (!bySub.has(item.sub)) {
      let bucket = byId.get(item.entry.id)
      if (!bucket) {
        bucket = []
        byId.set(item.entry.id, bucket)
      }
      bucket.push(item)
    }
    bySub.set(item.sub, item.entry)
    entries.set(item.sub, item)
  }
  target.entries = [...entries.values()]
  target.byId = byId
  target.bySub = bySub
  target.discovered = discoveredList
}

export function viewHeadInfo(view) {
  const head = view.head()
  if (!head) return null
  return {
    key: head.key ? b4a.toString(head.key, 'hex') : '',
    length: head.length,
    fork: view.core?.fork || 0
  }
}

export async function scanChannelView(view, viaKey, registerKey, backoff = null) {
  const entriesList = []
  const discoveredList = []
  const discoveredBySub = new Map()
  let seen = 0
  for await (const node of view.createReadStream({ timeout: 5_000 })) {
    if (backoff && ++seen % BACKOFF_STRIDE === 0) await yieldIfBusy(backoff)
    const sub = b4a.toString(node.key)
    if (sub.startsWith('source/')) {
      const op = decodeOp(node.value)
      if (op?.type === 'source') {
        const item = {
          key: op.sourceKey,
          kind: 'channel',
          title: cleanText(op.title, op.sourceKey.slice(0, 12)),
          via: viaKey
        }
        discoveredList.push(item)
        discoveredBySub.set(sub, item)
      }
    } else if (!isSystemViewKey(sub)) {
      const op = decodeOp(node.value)
      if (op?.type === 'announce') {
        registerKey(op.blobs, `channel:${viaKey}`)
        entriesList.push({ sub, entry: op })
      }
    }
  }
  return { entriesList, discoveredList, discoveredBySub }
}

function removeIdEntry(byId, id, sub) {
  const bucket = byId.get(id)
  if (!bucket) return
  const next = bucket.filter((it) => it.sub !== sub)
  if (next.length > 0) byId.set(id, next)
  else byId.delete(id)
}

export function applyDiffChanges(src, diffOps, registerKey) {
  const scopeId = `channel:${src.key}`
  const deletedSubs = new Set()
  const updatedItems = new Map()
  const addedItems = []
  const removedDiscKeys = new Set()
  const addedDisc = []
  let changed = false

  for (const { left, right } of diffOps) {
    const sub = b4a.toString(left ? left.key : right.key)
    if (sub.startsWith('source/')) {
      const prevOp = right ? decodeOp(right.value) : null
      const nextOp = left ? decodeOp(left.value) : null
      if (prevOp?.type === 'source') {
        if (src.discoveredBySub.size === 0 && src.discovered.length > 0) return null
        src.discoveredBySub.delete(sub)
        removedDiscKeys.add(prevOp.sourceKey)
        changed = true
      }
      if (nextOp?.type === 'source') {
        const item = {
          key: nextOp.sourceKey,
          kind: 'channel',
          title: cleanText(nextOp.title, nextOp.sourceKey.slice(0, 12)),
          via: src.key
        }
        src.discoveredBySub.set(sub, item)
        addedDisc.push(item)
        changed = true
      }
      continue
    }
    if (isSystemViewKey(sub)) continue
    const prevEntry = src.bySub.get(sub)
    const nextOp = left ? decodeOp(left.value) : null
    if (prevEntry) removeIdEntry(src.byId, prevEntry.id, sub)
    if (nextOp?.type === 'announce') {
      registerKey(nextOp.blobs, scopeId)
      const item = { sub, entry: nextOp }
      src.bySub.set(sub, nextOp)
      let bucket = src.byId.get(nextOp.id)
      if (!bucket) {
        bucket = []
        src.byId.set(nextOp.id, bucket)
      }
      bucket.push(item)
      if (prevEntry) updatedItems.set(sub, item)
      else addedItems.push(item)
      changed = true
    } else if (prevEntry) {
      src.bySub.delete(sub)
      deletedSubs.add(sub)
      changed = true
    }
  }

  if (deletedSubs.size > 0 || updatedItems.size > 0) {
    src.entries = src.entries
      .filter((it) => !deletedSubs.has(it.sub))
      .map((it) => updatedItems.get(it.sub) || it)
      .concat(addedItems)
  } else if (addedItems.length > 0) {
    src.entries.push(...addedItems)
  }

  if (removedDiscKeys.size > 0 || addedDisc.length > 0) {
    const byKey = new Map(src.discovered.map((d) => [d.key, d]))
    for (const dk of removedDiscKeys) byKey.delete(dk)
    for (const item of src.discoveredBySub.values()) byKey.set(item.key, item)
    for (const item of addedDisc) byKey.set(item.key, item)
    src.discovered = [...byKey.values()]
  }
  return changed
}

export async function diffChannelView(snap, prevVersion, currentViewKey, backoff = null) {
  const prevView = snap.checkout({ length: prevVersion, key: b4a.from(currentViewKey, 'hex') })
  const diffOps = []
  let seen = 0
  try {
    for await (const change of snap.createDiffStream(prevView, { timeout: 5_000 })) {
      if (backoff && ++seen % BACKOFF_STRIDE === 0) await yieldIfBusy(backoff)
      diffOps.push(change)
    }
  } finally {
    await prevView.close().catch(() => {})
  }
  return diffOps
}

export async function runSourceRotationPass({
  ctx,
  extraSources,
  activeSourceCap,
  syncLimiter,
  refreshSourceCache,
  wakeSource
}) {
  const prevEpoch = ctx.channel.viewEpoch()
  const awake = [...extraSources.values()].filter((s) => s.bee && !s.closing)
  await Promise.allSettled(
    awake.map((s) =>
      withPermits(syncLimiter, async () => {
        if (ctx.life.closing || !s.bee || s.closing) return
        await yieldIfBusy(ctx.backoff)
        if (ctx.life.closing || !s.bee || s.closing) return
        await refreshSourceCache(s, { force: true }).catch(() => {})
      })
    )
  )
  const dormant = []
  for (const s of extraSources.values()) {
    if (!s.bee && !s.opening && !s.closing) dormant.push(s)
  }
  dormant.sort((a, b) => {
    if (a.hydrated === b.hydrated) return a.syncedAt - b.syncedAt
    return a.hydrated ? 1 : -1
  })
  const budget = extraSources.size > activeSourceCap ? Math.min(2, activeSourceCap) : dormant.length
  await Promise.allSettled(
    dormant.slice(0, budget).map((s) =>
      withPermits(syncLimiter, async () => {
        if (ctx.life.closing) return
        await yieldIfBusy(ctx.backoff)
        if (ctx.life.closing) return
        const bee = await wakeSource(s.key, { touch: false })
        if (bee) await refreshSourceCache(s).catch(() => {})
      })
    )
  )
  if (ctx.channel.viewEpoch() !== prevEpoch && !ctx.life.closing) ctx.update()
}
