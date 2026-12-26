// Unified movie & series catalog discovery and metadata details.
// Checks PearTube P2P metadata mesh (`node.meta`) first, then Cinemeta (zero-key default)
// and optional TMDB enrichment, strictly honoring `p2pOnlyMetadata` and `privateRouting`.
import process from 'node:process'
import { CINEMETA_URL } from '../art.js'
import { httpFetch, httpJson } from './http-client.js'
import { createSimilarEngine } from './similar.js'

const CATALOG_TTL_MS = 10 * 60_000
const CATALOG_PAGE_SIZE = 60
const DETAIL_TTL_MS = 15 * 60_000
const IMDB_RE = /^tt\d{5,10}$/
// Library badges come from the last listing of the node's library, refreshed in the background
// once it is this old. A listing walks every followed channel, and an unreachable one holds it up.
const LIBRARY_INDEX_TTL_MS = 5_000
// With no listing yet, results wait this long for the first one, then go out without badges.
const LIBRARY_INDEX_GRACE_MS = 250
const MAX_WRITE_THROUGH_ART_BYTES = 256 * 1024
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
// A monotonic clock: a wall-clock correction (NTP, DST, a manual change) must not stretch a grace window or a
// cache TTL. `performance.now()` never jumps, but the Bare engine that runs this file has no `performance` at all,
// so take the reading from `process.hrtime` there. `node:process` maps to bare-process on that runtime, so the one
// static import works on both and there is nothing to await.
export const monotonicNow = () =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Number(process.hrtime.bigint()) / 1e6

function parseRatingX10(raw) {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.min(100, Math.max(0, Math.round(n * 10))) : 0
}

function parseRuntimeMin(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(0xffff, Math.round(raw))
  }
  const m = String(raw || '').match(/(\d+)/)
  return m ? Math.min(0xffff, Number(m[1])) : 0
}

function pad2(n) {
  return String(Math.max(0, Number(n) || 0)).padStart(2, '0')
}

function mapWireEpisodes(items) {
  if (!Array.isArray(items)) return []
  const out = []
  for (const it of items) {
    const season = Number(it?.season)
    const episode = Number(it?.number)
    if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode <= 0)
      continue
    out.push({
      season,
      episode,
      title: String(it?.label || `Episode ${episode}`),
      overview: '',
      released: '',
      thumbnail: ''
    })
  }
  out.sort((a, b) => a.season - b.season || a.episode - b.episode)
  return out
}

function toWireDetailItems(imdbId, episodes) {
  if (!Array.isArray(episodes)) return []
  return episodes.slice(0, 512).map((ep) => ({
    label: String(ep.title || `Episode ${ep.episode}`),
    subId: `imdb:${imdbId}:s${pad2(ep.season)}e${pad2(ep.episode)}`,
    season: ep.season,
    number: ep.episode,
    runtimeMin: 0
  }))
}

function normalizeCatalogItem(m, fallbackType) {
  const imdbId = String(m?.imdb_id || m?.id || '').trim()
  if (!IMDB_RE.test(imdbId)) return null
  const type = m?.type === 'series' || fallbackType === 'series' ? 'series' : 'movie'
  const yearMatch = /\b(19\d\d|20\d\d)\b/.exec(String(m?.releaseInfo || m?.year || ''))
  return {
    imdbId,
    id: `imdb:${imdbId}`,
    type,
    title: String(m?.name || m?.title || imdbId).trim(),
    year: yearMatch ? Number(yearMatch[1]) : null,
    rating: m?.imdbRating ? String(m.imdbRating) : '',
    runtime: m?.runtime ? String(m.runtime) : '',
    genres: Array.isArray(m?.genres) ? m.genres.map(String).slice(0, 6) : [],
    description: String(m?.description || '').slice(0, 1200),
    poster: typeof m?.poster === 'string' && m.poster ? m.poster : `/v1/poster/${imdbId}`,
    backdrop:
      typeof m?.background === 'string' && m.background ? m.background : `/v1/backdrop/${imdbId}`
  }
}

function normalizeEpisodes(videos) {
  if (!Array.isArray(videos)) return []
  const out = []
  for (const v of videos) {
    const season = Number(v?.season)
    const episode = Number(v?.episode ?? v?.number)
    if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 1)
      continue
    out.push({
      season,
      episode,
      title: String(v?.name || v?.title || `Episode ${episode}`),
      overview: String(v?.overview || v?.description || '').slice(0, 600),
      released: String(v?.released || ''),
      thumbnail: typeof v?.thumbnail === 'string' ? v.thumbnail : ''
    })
  }
  out.sort((a, b) => a.season - b.season || a.episode - b.episode)
  return out
}

function libraryIndex(entries) {
  const byImdb = new Map()
  for (const e of entries || []) {
    const m = /^imdb:(tt\d{5,10})(?::s(\d{2})e(\d{2}))?/i.exec(String(e?.id || ''))
    if (!m) continue
    const tt = m[1]
    const bucket = byImdb.get(tt) || { count: 0, saved: false, episodes: new Set() }
    bucket.count += 1
    if (e.local || (e.size > 0 && e.cachedBytes >= e.size)) bucket.saved = true
    if (m[2] && m[3]) bucket.episodes.add(`s${m[2]}e${m[3]}`)
    byImdb.set(tt, bucket)
  }
  return byImdb
}

export function createCatalogService({
  getNode,
  getCinemetaUrl = () => CINEMETA_URL,
  getTmdbApiKey = () => '',
  isClearnetBlocked = () => false,
  allowPrivate = false
}) {
  const catalogCache = new Map()
  const detailCache = new Map()
  const artWritebackSeen = new Set()
  let libraryIndexCache = null
  let libraryListing = null
  const similarEngine = createSimilarEngine({
    getCinemetaUrl,
    getTmdbApiKey,
    isClearnetBlocked,
    allowPrivate
  })

  function clearnetBase() {
    if (isClearnetBlocked()) return ''
    return String(getCinemetaUrl() || CINEMETA_URL).replace(/\/+$/, '')
  }

  function writeThroughCard(node, item) {
    if (!node?.meta?.cacheLocal || !item?.id || !item?.title) return
    try {
      node.meta.cacheLocal({
        id: item.id,
        kind: item.type === 'series' ? 'series' : 'movie',
        title: item.title,
        year: item.year || 0,
        ratingX10: parseRatingX10(item.rating),
        runtimeMin: parseRuntimeMin(item.runtime),
        genres: Array.isArray(item.genres) ? item.genres : []
      })
    } catch (err) {
      void err
    }
  }

  function writeThroughTitle(node, meta) {
    if (!node?.meta?.cacheLocal || !meta?.id || !meta?.title) return
    try {
      node.meta.cacheLocal({
        id: meta.id,
        kind: meta.type === 'series' ? 'series' : 'movie',
        title: meta.title,
        year: meta.year || 0,
        ratingX10: parseRatingX10(meta.rating),
        runtimeMin: parseRuntimeMin(meta.runtime),
        genres: Array.isArray(meta.genres) ? meta.genres : [],
        detail: {
          synopsis: meta.description || '',
          cast: Array.isArray(meta.cast) ? meta.cast : [],
          directors: Array.isArray(meta.director) ? meta.director : [],
          tags: Array.isArray(meta.genres) ? meta.genres : [],
          items: toWireDetailItems(meta.imdbId, meta.episodes),
          externalIds: [{ key: 'imdb', value: meta.imdbId }]
        }
      })
    } catch (err) {
      void err
    }
  }

  function enqueueArtWriteThrough(node, meta, existingCard) {
    if (!node?.meta?.cacheLocal || isClearnetBlocked()) return
    const slots = [
      {
        field: 'posterBytes',
        slot: 'poster',
        url: meta.poster,
        haveHash: Boolean(existingCard?.posterHash)
      },
      {
        field: 'backdropBytes',
        slot: 'backdrop',
        url: meta.backdrop,
        haveHash: Boolean(existingCard?.backdropHash)
      }
    ]
    for (const s of slots) {
      if (s.haveHash || typeof s.url !== 'string' || !/^https?:\/\//i.test(s.url)) continue
      const seenKey = `${meta.imdbId}:${s.slot}`
      if (artWritebackSeen.has(seenKey)) continue
      if (artWritebackSeen.size >= 512) artWritebackSeen.clear()
      artWritebackSeen.add(seenKey)
      httpFetch(s.url, {
        binary: true,
        timeoutMs: 5_000,
        maxBytes: MAX_WRITE_THROUGH_ART_BYTES,
        allowPrivate
      })
        .then((res) => {
          if (res?.status !== 200 || !res.body?.byteLength) return
          if (res.body.byteLength > MAX_WRITE_THROUGH_ART_BYTES) return
          if (getNode?.() !== node) return
          node.meta?.cacheLocal?.({
            id: meta.id,
            kind: meta.type === 'series' ? 'series' : 'movie',
            title: meta.title,
            [s.field]: res.body
          })
        })
        .catch((err) => {
          void err
        })
    }
  }

  // One listing at a time per node; the index it builds serves every search after it.
  function refreshLibraryIndex(node) {
    if (libraryListing?.node === node) return libraryListing
    const run = { node, startedAt: monotonicNow(), done: null }
    run.done = Promise.resolve()
      .then(() => node.search(null))
      .then(
        (entries) => {
          const idx = libraryIndex(entries)
          if (libraryListing === run) libraryListing = null
          if (getNode?.() === node) libraryIndexCache = { node, at: monotonicNow(), idx }
          return idx
        },
        () => {
          // A failed listing must not erase the last good index, and must leave room for a later retry.
          if (libraryListing === run) libraryListing = null
          return null
        }
      )
    libraryListing = run
    return run
  }

  // Badges never hold results up: the last index answers at once (a stale one starts a refresh),
  // and without one the results wait for the first listing until LIBRARY_INDEX_GRACE_MS after it
  // started. A listing that is stuck past that answers every later search at once, without badges.
  async function currentLibraryIndex(node) {
    if (!node) return new Map()
    if (libraryIndexCache?.node === node) {
      if (monotonicNow() - libraryIndexCache.at >= LIBRARY_INDEX_TTL_MS) refreshLibraryIndex(node)
      return libraryIndexCache.idx
    }
    const run = refreshLibraryIndex(node)
    const left = LIBRARY_INDEX_GRACE_MS - (monotonicNow() - run.startedAt)
    if (left <= 0) return new Map()
    let timer
    const grace = new Promise((resolve) => {
      timer = setTimeout(resolve, left, null)
    })
    const idx = await Promise.race([run.done, grace])
    clearTimeout(timer)
    return idx || new Map()
  }

  async function annotate(items) {
    const idx = await currentLibraryIndex(getNode?.())
    return items.map((item) => {
      const hit = idx.get(item.imdbId)
      return {
        ...item,
        inLibrary: Boolean(hit),
        savedLocally: Boolean(hit?.saved),
        libraryCopies: hit?.count || 0
      }
    })
  }

  async function browse({ type = 'movie', list = 'top', genre = '', query = '', skip = 0 } = {}) {
    const mediaType = type === 'series' ? 'series' : 'movie'
    // Check the current policy before reading results cached while clearnet was allowed.
    const base = clearnetBase()
    if (!base) {
      const term = query.trim()
      const meta = getNode?.()?.meta
      if (!term || !meta?.searchIndex) {
        return { items: [], source: 'p2p-only', note: 'Clearnet metadata disabled' }
      }
      // The snapshot index has a 200-hit window. Count only catalog IDs toward the offset.
      const hits = await meta.searchIndex(mediaType, term, { limit: 200 })
      let remaining = Math.max(0, Math.trunc(Number(skip) || 0))
      const items = []
      for (const hit of hits) {
        if (!hit.id.startsWith('imdb:')) continue
        if (remaining > 0) {
          remaining--
          continue
        }
        const item = normalizeCatalogItem(
          {
            id: hit.id.slice(5),
            title: hit.title,
            year: hit.year,
            description: hit.subtitle,
            poster: hit.posterHash ? `/v1/art/${hit.posterHash}` : ''
          },
          mediaType
        )
        if (item) items.push(item)
        if (items.length === CATALOG_PAGE_SIZE) break
      }
      return { items: items.length ? await annotate(items) : [], source: 'p2p' }
    }

    const catalogId = list === 'popular' ? 'top' : list || 'top'
    const key = `${mediaType}:${catalogId}:${genre}:${query}:${skip}`
    const cached = catalogCache.get(key)
    if (cached && Date.now() - cached.at < CATALOG_TTL_MS) {
      return { items: await annotate(cached.items), source: cached.source }
    }

    const extra = []
    if (query) extra.push(`search=${encodeURIComponent(query.trim())}`)
    else if (genre) extra.push(`genre=${encodeURIComponent(genre.trim())}`)
    if (Number(skip) > 0) extra.push(`skip=${Number(skip)}`)
    const suffix = extra.length ? `/${extra.join('&')}.json` : '.json'
    const url = `${base}/catalog/${mediaType}/${encodeURIComponent(catalogId)}${suffix}`
    const res = await httpJson(url, { timeoutMs: 10_000, allowPrivate })
    if (res.status !== 200 || !Array.isArray(res.data?.metas)) {
      return { items: [], source: 'cinemeta', error: `Catalog answered ${res.status}` }
    }
    const items = res.data.metas
      .map((m) => normalizeCatalogItem(m, mediaType))
      .filter(Boolean)
      .slice(0, CATALOG_PAGE_SIZE)
    if (catalogCache.size > 128) catalogCache.clear()
    catalogCache.set(key, { items, source: 'cinemeta', at: Date.now() })
    const node = getNode?.()
    if (node?.meta?.cacheLocal) {
      for (const item of items) writeThroughCard(node, item)
    }
    return { items: await annotate(items), source: 'cinemeta' }
  }

  async function titleDetail(rawId, { type = '' } = {}) {
    const imdbId = String(rawId || '')
      .replace(/^imdb:/i, '')
      .split(':')[0]
      .trim()
    if (!IMDB_RE.test(imdbId)) throw Object.assign(new Error('Invalid IMDb id'), { status: 400 })
    const node = getNode?.()
    const entries = node ? await node.search(null).catch(() => []) : []
    const idx = libraryIndex(entries)
    const libHit = idx.get(imdbId)

    let meta = null
    let source = 'p2p'
    let p2pCard = null
    let p2pDetail = null
    if (node?.meta?.getDetail || node?.meta?.getCard) {
      const [card, detail] = await Promise.all([
        node.meta.getCard?.(`imdb:${imdbId}`).catch(() => null),
        node.meta.getDetail?.(`imdb:${imdbId}`).catch(() => null)
      ])
      p2pCard = card
      p2pDetail = detail
      if (card || detail) {
        let genres = []
        if (Array.isArray(card?.genres) && card.genres.length > 0) genres = card.genres
        else if (Array.isArray(detail?.tags)) genres = detail.tags
        const backdropHash = detail?.backdropHash || card?.backdropHash || ''
        meta = {
          imdbId,
          id: `imdb:${imdbId}`,
          type: card?.kind === 'series' ? 'series' : 'movie',
          title: card?.title || imdbId,
          year: card?.year || null,
          rating: card?.ratingX10 ? (card.ratingX10 / 10).toFixed(1) : '',
          runtime: card?.runtimeMin ? `${card.runtimeMin} min` : '',
          genres,
          description: detail?.synopsis || card?.subtitle || '',
          cast: Array.isArray(detail?.cast) ? detail.cast : [],
          director: Array.isArray(detail?.directors) ? detail.directors : [],
          poster: card?.posterHash ? `/v1/art/${card.posterHash}` : `/v1/poster/${imdbId}`,
          backdrop: backdropHash ? `/v1/art/${backdropHash}` : `/v1/backdrop/${imdbId}`,
          episodes: mapWireEpisodes(detail?.items)
        }
      }
    }

    const cacheHit = detailCache.get(imdbId)
    if (!meta && cacheHit && Date.now() - cacheHit.at < DETAIL_TTL_MS) {
      meta = cacheHit.meta
      source = cacheHit.source
    }

    const base = clearnetBase()
    // Absence (404, or a reply with no named meta) is "not found". A failed lookup (error, timeout, other status,
    // unparseable body) is not: when nothing answered, it stays an error (502), so ?optional=1 cannot hide an outage.
    let failure = null
    const needsEnrich = !meta || !p2pDetail || (meta.type === 'series' && !meta.episodes?.length)
    if (needsEnrich && base) {
      const types = type === 'series' ? ['series', 'movie'] : ['movie', 'series']
      for (const t of types) {
        let res
        try {
          res = await httpJson(`${base}/meta/${t}/${imdbId}.json`, {
            timeoutMs: 10_000,
            allowPrivate
          })
        } catch (err) {
          failure = err.message || String(err)
          continue
        }
        if (res.status === 404) continue
        const d = res.data
        if (res.status !== 200 || !isPlainObject(d)) {
          failure = `HTTP ${res.status}${d ? ', not a JSON object' : ', no JSON body'}`
          continue
        }
        // Cinemeta answers a title it does not know with 200 and {}, { meta: null } or a meta without a name: a miss.
        // Anything else that is not a usable meta (an error envelope, with or without a meta, a meta that is not an
        // object, or one without a valid IMDb id) is a malformed reply, so it counts as a failure.
        if (d.error != null) {
          failure = 'error reply: ' + JSON.stringify(d.error).slice(0, 120)
          continue
        }
        if (!('meta' in d)) {
          if (Object.keys(d).length) failure = 'malformed reply: ' + JSON.stringify(d).slice(0, 120)
          continue
        }
        const m = d.meta
        if (m === null) continue
        if (!isPlainObject(m)) {
          failure = 'malformed reply: meta is not an object'
          continue
        }
        if (!m.name) continue
        const normalized = normalizeCatalogItem(m, t)
        if (!normalized) {
          failure = 'malformed reply: meta has no valid IMDb id'
          continue
        }
        const enriched = {
          ...normalized,
          cast: Array.isArray(m.cast) ? m.cast.slice(0, 12) : [],
          director: Array.isArray(m.director) ? m.director.slice(0, 4) : [],
          episodes: normalizeEpisodes(m.videos)
        }
        writeThroughTitle(node, enriched)
        enqueueArtWriteThrough(node, enriched, p2pCard)
        meta = {
          ...enriched,
          poster: p2pCard?.posterHash ? `/v1/art/${p2pCard.posterHash}` : enriched.poster,
          backdrop:
            p2pDetail?.backdropHash || p2pCard?.backdropHash
              ? `/v1/art/${p2pDetail?.backdropHash || p2pCard.backdropHash}`
              : enriched.backdrop
        }
        source = 'cinemeta'
        if (detailCache.size > 256) detailCache.clear()
        detailCache.set(imdbId, { meta, source, at: Date.now() })
        break
      }
    }

    if (!meta && failure) {
      throw Object.assign(new Error('Title metadata source failed: ' + failure), { status: 502 })
    }
    if (!meta) {
      throw Object.assign(new Error('Title metadata not found'), { status: 404 })
    }

    const episodes = (meta.episodes || []).map((ep) => {
      const tag = `s${String(ep.season).padStart(2, '0')}e${String(ep.episode).padStart(2, '0')}`
      return {
        ...ep,
        id: `imdb:${imdbId}:${tag}`,
        inLibrary: Boolean(libHit?.episodes?.has(tag))
      }
    })

    return {
      ...meta,
      source,
      inLibrary: Boolean(libHit),
      savedLocally: Boolean(libHit?.saved),
      libraryCopies: libHit?.count || 0,
      episodes
    }
  }

  async function similar(rawId, opts = {}) {
    const res = await similarEngine.similar(rawId, opts)
    const items = Array.isArray(res.items) && res.items.length ? await annotate(res.items) : []
    return { ...res, items }
  }

  return { browse, titleDetail, similar }
}
