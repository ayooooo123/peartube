// Unified movie & series catalog discovery and metadata details.
// Checks PearTube P2P metadata mesh (`node.meta`) first, then Cinemeta (zero-key default)
// and optional TMDB enrichment, strictly honoring `p2pOnlyMetadata` and `privateRouting`.
import { CINEMETA_URL } from '../art.js'
import { httpJson } from './http-client.js'
import { createSimilarEngine } from './similar.js'

const CATALOG_TTL_MS = 10 * 60_000
const DETAIL_TTL_MS = 15 * 60_000
const IMDB_RE = /^tt\d{5,10}$/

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

  async function annotate(items) {
    const node = getNode?.()
    const entries = node ? await node.search(null).catch(() => []) : []
    const idx = libraryIndex(entries)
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
    const catalogId = list === 'popular' ? 'top' : list || 'top'
    const key = `${mediaType}:${catalogId}:${genre}:${query}:${skip}`
    const cached = catalogCache.get(key)
    if (cached && Date.now() - cached.at < CATALOG_TTL_MS) {
      return { items: await annotate(cached.items), source: cached.source }
    }

    const base = clearnetBase()
    if (!base) {
      return { items: [], source: 'p2p-only', note: 'Clearnet metadata disabled' }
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
      .slice(0, 60)
    if (catalogCache.size > 128) catalogCache.clear()
    catalogCache.set(key, { items, source: 'cinemeta', at: Date.now() })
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
    if (node?.meta?.getDetail) {
      const [card, detail] = await Promise.all([
        node.meta.getCard?.(`imdb:${imdbId}`).catch(() => null),
        node.meta.getDetail(`imdb:${imdbId}`).catch(() => null)
      ])
      if (card || detail) {
        meta = {
          imdbId,
          id: `imdb:${imdbId}`,
          type: card?.kind === 'series' ? 'series' : 'movie',
          title: card?.title || detail?.title || imdbId,
          year: card?.year || null,
          rating: card?.rating ? String(card.rating) : '',
          runtime: detail?.runtime ? String(detail.runtime) : '',
          genres: Array.isArray(detail?.genres) ? detail.genres : [],
          description: detail?.overview || '',
          cast: Array.isArray(detail?.cast) ? detail.cast : [],
          poster: card?.posterHash ? `/v1/art/${card.posterHash}` : `/v1/poster/${imdbId}`,
          backdrop: detail?.backdropHash
            ? `/v1/art/${detail.backdropHash}`
            : `/v1/backdrop/${imdbId}`,
          episodes: Array.isArray(detail?.episodes) ? detail.episodes : []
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
    if ((!meta || (meta.type === 'series' && !meta.episodes?.length)) && base) {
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
        if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
          failure = `HTTP ${res.status}${res.data ? '' : ', no JSON body'}`
          continue
        }
        const m = res.data.meta
        if (!m || !m.name) continue
        const normalized = normalizeCatalogItem(m, t)
        if (!normalized) continue
        meta = {
          ...normalized,
          cast: Array.isArray(m.cast) ? m.cast.slice(0, 12) : [],
          director: Array.isArray(m.director) ? m.director.slice(0, 4) : [],
          episodes: normalizeEpisodes(m.videos)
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
