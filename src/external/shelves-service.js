// Orchestrates curated shelf waves, single-shelf pagination, P2P metadata list
// fallback, and server-side genre-fallback similar ranking on top of catalog.js.
import { logger } from '#logger'
import {
  DISCOVER_GENRES,
  buildSimilarFallbackQueries,
  deduplicateShelves,
  findShelfSpec,
  genreToMetaSlugs,
  normalizeImdbId,
  rankGenreSimilar,
  shuffleForSession,
  specsForSurface,
  watchedImdbSet
} from './shelves.js'

const DEFAULT_PAGE_SIZE = 60

function metaCardToItem(card, fallbackType, normalizeCatalogItem) {
  const imdbId = normalizeImdbId(card?.id)
  if (!imdbId) return null
  return normalizeCatalogItem(
    {
      id: imdbId,
      type: card?.kind === 'series' ? 'series' : fallbackType,
      title: card?.title || imdbId,
      year: card?.year || null,
      imdbRating: card?.ratingX10 ? (card.ratingX10 / 10).toFixed(1) : '',
      runtime: card?.runtimeMin ? `${card.runtimeMin} min` : '',
      genres: Array.isArray(card?.genres) ? card.genres : [],
      description: card?.subtitle || '',
      poster: card?.posterHash ? `/v1/art/${card.posterHash}` : '',
      background: card?.backdropHash ? `/v1/art/${card.backdropHash}` : ''
    },
    fallbackType
  )
}

export function createShelvesService({
  getNode,
  isClearnetBlocked,
  browse,
  similarEngine,
  annotate,
  normalizeCatalogItem
}) {
  async function similar(
    rawId,
    { type = '', skip = 0, limit = 24, genres = [], title = '', year = null, seed = '' } = {}
  ) {
    const cleanGenres = Array.isArray(genres)
      ? genres.map((g) => String(g || '').trim()).filter(Boolean)
      : String(genres || '')
          .split(',')
          .map((g) => g.trim())
          .filter(Boolean)
    const rawStr = String(rawId || '').trim()
    const isFallbackOnly = rawStr === 'fallback' || rawStr === 'genre'
    let cleanType = ''
    if (type === 'series' || type === 'movie') cleanType = type
    const safeSkip = Math.max(0, Math.floor(Number(skip) || 0))
    const safeLimit = Math.min(60, Math.max(1, Math.floor(Number(limit) || 24)))

    const runGenreFallback = async (provisional) => {
      if (isClearnetBlocked()) {
        return {
          items: [],
          source: 'p2p-only',
          note: 'Clearnet metadata disabled',
          total: 0,
          hasMore: false
        }
      }
      const queries = buildSimilarFallbackQueries(cleanType || 'movie', cleanGenres)
      const pages = await Promise.all(
        queries.map((q) =>
          browse({ type: q.type, list: q.list, genre: q.genre, skip: 0 }).catch((err) => {
            logger.debug('similar genre fallback browse failed:', err?.message || err)
            return { items: [] }
          })
        )
      )
      const pool = pages.flatMap((p) => (Array.isArray(p?.items) ? p.items : []))
      const ranked = rankGenreSimilar({
        targetImdbId: isFallbackOnly ? '' : rawStr,
        targetTitle: title,
        targetType: cleanType || 'movie',
        targetGenres: cleanGenres,
        targetYear: year,
        candidates: pool,
        sessionSeed: seed,
        limit: DEFAULT_PAGE_SIZE
      })
      const page = ranked.slice(safeSkip, safeSkip + safeLimit)
      const items = page.length ? await annotate(page) : []
      return {
        items,
        source: 'genre-fallback',
        provisional,
        total: ranked.length,
        hasMore: safeSkip + page.length < ranked.length
      }
    }

    if (isFallbackOnly) {
      if (!cleanGenres.length && !title) {
        throw Object.assign(new Error('genres or title is required for fallback similar'), {
          status: 400
        })
      }
      return runGenreFallback(false)
    }

    const res = await similarEngine.similar(rawId, { type, skip: safeSkip, limit: safeLimit })
    if ((!res.items || !res.items.length) && cleanGenres.length && !isClearnetBlocked()) {
      return runGenreFallback(true)
    }
    const items = Array.isArray(res.items) && res.items.length ? await annotate(res.items) : []
    return { ...res, items }
  }

  async function p2pShelfItems(spec, skip) {
    const meta = getNode?.()?.meta
    if (!meta?.getList) return null
    for (const slug of genreToMetaSlugs(spec.genre, spec.list)) {
      const list = await meta.getList(spec.type, slug).catch((err) => {
        logger.debug('p2p shelf getList failed:', err?.message || err)
        return null
      })
      if (!list?.cards?.length) continue
      const mapped = list.cards
        .map((c) => metaCardToItem(c, spec.type, normalizeCatalogItem))
        .filter(Boolean)
      if (!mapped.length) continue
      const sliced = mapped.slice(skip, skip + DEFAULT_PAGE_SIZE)
      return {
        items: sliced.length ? await annotate(sliced) : [],
        rawCount: sliced.length,
        hasMore: skip + sliced.length < mapped.length,
        source: 'p2p'
      }
    }
    return null
  }

  async function loadShelfPage(spec, { skip, seed, itemLimit }) {
    const scope = `${spec.id}:skip:${skip}`
    if (spec.seedImdb && !isClearnetBlocked()) {
      const simRes = await similar(spec.seedImdb, {
        type: spec.type,
        skip,
        limit: itemLimit,
        genres: spec.genre ? [spec.genre] : [],
        seed
      }).catch((err) => {
        logger.debug('shelf similar lookup failed:', err?.message || err)
        return null
      })
      if (simRes?.items?.length) {
        return {
          spec,
          items: simRes.items,
          rawCount: simRes.items.length,
          nextSkip: skip + simRes.items.length,
          hasMore: Boolean(simRes.hasMore),
          source: simRes.source || 'cinemeta',
          provisional: Boolean(simRes.provisional)
        }
      }
    }
    if (isClearnetBlocked()) {
      const p2p = await p2pShelfItems(spec, skip)
      if (p2p) {
        const items = seed || seed === 0 ? shuffleForSession(p2p.items, seed, scope) : p2p.items
        return {
          spec,
          items,
          rawCount: p2p.rawCount,
          nextSkip: skip + p2p.rawCount,
          hasMore: p2p.hasMore,
          source: 'p2p',
          provisional: false
        }
      }
      return {
        spec,
        items: [],
        rawCount: 0,
        nextSkip: skip,
        hasMore: false,
        source: 'p2p-only',
        provisional: false
      }
    }
    const res = await browse({
      type: spec.type,
      list: spec.list,
      genre: spec.genre,
      skip,
      seed,
      scope
    }).catch((err) => ({ items: [], source: 'cinemeta', error: err?.message || String(err) }))
    const items = Array.isArray(res?.items) ? res.items : []
    return {
      spec,
      items,
      rawCount: items.length,
      nextSkip: skip + items.length,
      hasMore: items.length > 0 && !res?.error,
      source: res?.source || 'cinemeta',
      provisional: false,
      ...(res?.error ? { error: res.error } : {})
    }
  }

  async function shelves({
    surface = 'home',
    seed = '',
    offset = 0,
    limit = 5,
    shelfId = '',
    skip = 0,
    itemLimit = DEFAULT_PAGE_SIZE,
    exclude = [],
    watched = [],
    type = '',
    list = 'top',
    genre = '',
    title = '',
    seedImdb = '',
    maxRecommendations = 3,
    includeRecommendations = false,
    specsOnly = false
  } = {}) {
    const cleanSurface = String(surface || 'home')
      .trim()
      .toLowerCase()
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0))
    const safeLimit = Math.max(1, Math.min(20, Math.trunc(Number(limit) || 5)))
    const safeSkip = Math.max(0, Math.trunc(Number(skip) || 0))
    const safeItemLimit = Math.max(
      1,
      Math.min(DEFAULT_PAGE_SIZE, Math.trunc(Number(itemLimit) || DEFAULT_PAGE_SIZE))
    )
    const watchedList = Array.isArray(watched) ? watched : []
    const excludeList = Array.isArray(exclude)
      ? exclude
      : String(exclude || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
    const excludeSet = new Set(excludeList)
    if (cleanSurface === 'recommendations' || cleanSurface === 'byw' || includeRecommendations) {
      for (const id of watchedImdbSet(watchedList)) excludeSet.add(id)
    }

    let selectedSpecs
    let totalShelves
    if (shelfId) {
      const found = findShelfSpec(shelfId, {
        watched: watchedList,
        type,
        list,
        genre,
        title,
        seedImdb
      })
      if (!found) throw Object.assign(new Error(`Unknown shelf: ${shelfId}`), { status: 404 })
      selectedSpecs = [found]
      totalShelves = 1
    } else {
      let allSpecs = specsForSurface(cleanSurface, {
        watched: watchedList,
        type,
        maxRecommendations
      })
      if (
        includeRecommendations &&
        cleanSurface !== 'recommendations' &&
        cleanSurface !== 'byw' &&
        watchedList.length
      ) {
        let recType = type
        if (cleanSurface === 'movies') recType = 'movie'
        else if (cleanSurface === 'series') recType = 'series'
        const recs = specsForSurface('recommendations', {
          watched: watchedList,
          type: recType,
          maxRecommendations
        })
        allSpecs = [...recs, ...allSpecs]
      }
      totalShelves = allSpecs.length
      selectedSpecs = allSpecs.slice(safeOffset, safeOffset + safeLimit)
    }

    if (specsOnly) {
      const src = isClearnetBlocked() ? 'p2p-only' : 'cinemeta'
      return {
        surface: cleanSurface,
        source: src,
        genres: DISCOVER_GENRES,
        totalShelves,
        offset: shelfId ? 0 : safeOffset,
        hasMoreShelves: !shelfId && safeOffset + selectedSpecs.length < totalShelves,
        shelves: selectedSpecs.map((spec) => ({
          id: spec.id,
          title: spec.title,
          subtitle: spec.subtitle || null,
          type: spec.type,
          list: spec.list,
          genre: spec.genre || '',
          seedImdb: spec.seedImdb || '',
          items: [],
          nextSkip: 0,
          hasMore: true,
          source: src,
          provisional: false
        }))
      }
    }

    const loaded = await Promise.all(
      selectedSpecs.map((spec) =>
        loadShelfPage(spec, { skip: safeSkip, seed, itemLimit: safeItemLimit })
      )
    )
    const outShelves = deduplicateShelves(loaded, [...excludeSet]).map((entry) => ({
      id: entry.spec.id,
      title: entry.spec.title,
      subtitle: entry.spec.subtitle || null,
      type: entry.spec.type,
      list: entry.spec.list,
      genre: entry.spec.genre || '',
      seedImdb: entry.spec.seedImdb || '',
      items: entry.items.slice(0, safeItemLimit),
      nextSkip: entry.nextSkip,
      hasMore: entry.hasMore,
      source: entry.source,
      provisional: entry.provisional,
      ...(entry.error ? { error: entry.error } : {})
    }))

    const blocked = isClearnetBlocked()
    const anyP2p = outShelves.some((s) => s.source === 'p2p')
    let topSource = outShelves[0]?.source || 'cinemeta'
    if (blocked) topSource = anyP2p ? 'p2p' : 'p2p-only'
    return {
      surface: cleanSurface,
      source: topSource,
      ...(blocked && !anyP2p ? { note: 'Clearnet metadata disabled' } : {}),
      genres: DISCOVER_GENRES,
      totalShelves,
      offset: shelfId ? 0 : safeOffset,
      hasMoreShelves: !shelfId && safeOffset + selectedSpecs.length < totalShelves,
      shelves: outShelves
    }
  }

  return { similar, shelves }
}
