// The feed of followed creators. Keeps the last rows of each creator in memory and in the Discover store, answers with
// those at once and refreshes old ones behind. The rows show whom a person follows: see `forget` and `drop`.
import { buildLibraryMatcher } from './discover-feeds.js'
import { logger } from '#logger'

export const THUMB_PATH = '/v1/discover/thumb/'
const TTL_MS = 10 * 60 * 1000
// A creator that just failed is not asked again behind an answer until this has passed.
const RETRY_MS = 60_000

async function runPool(items, concurrency, fn) {
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) await fn(items[next++])
  })
  await Promise.all(workers)
}

const thumbTokens = (item) =>
  Object.values(item)
    .filter((v) => typeof v === 'string' && v.startsWith(THUMB_PATH))
    .map((v) => v.slice(THUMB_PATH.length))

export function createDiscoverFeed({
  store,
  getCreators,
  hydrateCreator,
  fetchCreatorItems,
  registerThumb,
  thumbUrls,
  getEntries,
  now,
  onchange
}) {
  // Creator id -> { rows: [{ item, thumbs }], at, triedAt }. `thumbs` holds the picture links behind the item's
  // tokens, so a row shows its pictures after a restart too.
  const cache = new Map()
  const errors = new Map()
  // Creator id -> its running request. A request no longer listed here (lock, unfollow, close) stores nothing.
  const jobs = new Map()
  // Creators that a running round still has to ask, so that two rounds never ask one twice.
  const queue = new Set()
  let rounds = 0
  let epoch = 0
  let unsaved = false
  let answeredOld = false
  let closed = false

  function save() {
    return store.saveFeed([...cache].map(([id, entry]) => ({ id, rows: entry.rows })))
  }

  function restore() {
    const followed = new Set(getCreators().map((c) => c.id))
    for (const { id, rows } of store.loadFeed()) {
      if (followed.has(id)) cache.set(id, { rows, at: 0, triedAt: 0 })
      else unsaved = true
    }
    // A stop between an unfollow and its save left rows of a creator who is not followed any more.
    if (unsaved) unsaved = !save()
  }

  // A vault set up just now seals the rows already in memory; an unlocked one reads them back.
  function reload() {
    if (cache.size > 0) save()
    else restore()
  }

  function forget() {
    epoch++
    rounds = 0
    queue.clear()
    jobs.clear()
    cache.clear()
    errors.clear()
    unsaved = false
    answeredOld = false
  }

  function close() {
    closed = true
    forget()
  }

  function drop(id) {
    queue.delete(id)
    jobs.delete(id)
    cache.delete(id)
    errors.delete(id)
  }

  function remove(id) {
    drop(id)
    if (!save()) store.dropFeed()
  }

  function refreshCreator(c) {
    const running = jobs.get(c.id)
    if (running) return running
    const startEpoch = epoch
    const at = now()
    const job = (async () => {
      let items = null
      let error = null
      try {
        items = await fetchCreatorItems(c)
      } catch (err) {
        error = {
          creatorId: c.id,
          source: c.source,
          name: c.name,
          message: String(err?.message || err).slice(0, 200)
        }
      }
      if (jobs.get(c.id) !== job) {
        // Locked meanwhile: the picture links this request registered must go too.
        if (startEpoch !== epoch && items) {
          for (const token of items.flatMap(thumbTokens)) thumbUrls.delete(token)
        }
        return
      }
      jobs.delete(c.id)
      const old = cache.get(c.id)
      const rows = items
        ? items.map((item) => ({
            item,
            thumbs: thumbTokens(item)
              .map((token) => thumbUrls.get(token))
              .filter(Boolean)
          }))
        : (old?.rows ?? [])
      if (
        !old ||
        Boolean(error) !== errors.has(c.id) ||
        JSON.stringify(rows) !== JSON.stringify(old.rows)
      ) {
        unsaved = true
      }
      cache.set(c.id, { rows, at: error ? (old?.at ?? 0) : at, triedAt: now() })
      if (error) errors.set(c.id, error)
      else errors.delete(c.id)
    })()
    jobs.set(c.id, job)
    return job
  }

  // One write, and at most one update, for the whole round. Rounds that overlap count as one.
  async function refreshAll(list) {
    if (closed) return
    const startEpoch = epoch
    rounds++
    for (const c of list) queue.add(c.id)
    await runPool(list, 4, (c) => (queue.delete(c.id) ? refreshCreator(c) : jobs.get(c.id)))
    if (startEpoch !== epoch || --rounds > 0 || !unsaved) return
    unsaved = false
    save()
    if (!answeredOld) return
    answeredOld = false
    onchange?.()
  }

  // Answers with the rows it has and refreshes old ones behind (`refreshing`); an update follows when they changed.
  // Waits only for an explicit refresh, for a creator that was never asked, or when there is no row to show.
  async function feed({
    source = '',
    creator: creatorFilter = '',
    refresh = false,
    limit = 40
  } = {}) {
    const srcFilter = String(source || '')
      .trim()
      .toLowerCase()
    const cidFilter = String(creatorFilter || '').trim()
    const cap = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 40))
    const select = () =>
      getCreators().filter(
        (c) => (!srcFilter || c.source === srcFilter) && (!cidFilter || c.id === cidFilter)
      )
    const tNow = now()
    const isOld = (c) => now() - cache.get(c.id).at >= TTL_MS
    const asked = select()
    const hasRows = asked.some((c) => cache.get(c.id)?.rows.length > 0)
    const wait = refresh ? asked : asked.filter((c) => !cache.has(c.id) || (!hasRows && isOld(c)))
    if (wait.length > 0) await refreshAll(wait)
    let entries = []
    try {
      if (typeof getEntries === 'function') entries = await getEntries()
    } catch (err) {
      logger.warn('discover feed shows no library marks:', err?.message || err)
    }
    const inLib = buildLibraryMatcher(entries)
    // Read again: a creator may have been unfollowed, or the vault locked, during the waits above.
    const selected = select().filter((c) => cache.has(c.id))
    const merged = []
    const seen = new Set()
    for (const c of selected) {
      for (const row of cache.get(c.id).rows) {
        if (seen.has(row.item.id)) continue
        seen.add(row.item.id)
        merged.push(row)
      }
    }
    merged.sort(
      ({ item: a }, { item: b }) => b.publishedAt - a.publishedAt || a.title.localeCompare(b.title)
    )
    const shown = merged.slice(0, cap)
    for (const row of shown) row.thumbs.forEach(registerThumb)
    const isAsked = (c) => queue.has(c.id) || jobs.has(c.id)
    const old = selected.filter(
      (c) => !isAsked(c) && isOld(c) && now() - cache.get(c.id).triedAt >= RETRY_MS
    )
    const refreshing = old.length > 0 || selected.some(isAsked)
    if (refreshing) answeredOld = true
    if (old.length > 0) {
      refreshAll(old).catch((err) => {
        logger.warn('discover feed refresh failed:', err?.message || err)
      })
    }
    return {
      creators: getCreators().map(hydrateCreator),
      items: shown.map(({ item }) => ({ ...item, inLibrary: inLib(item) })),
      errors: selected.map((c) => errors.get(c.id)).filter(Boolean),
      refreshing,
      updatedAt: tNow
    }
  }

  return { feed, restore, reload, forget, close, drop, remove }
}
