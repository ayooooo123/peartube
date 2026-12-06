import b4a from 'b4a'
import { canonicalMetaId } from './meta-wire.js'
import {
  emptySegmentsResponse,
  fetchIntroDbSegments,
  formatSegmentsResponse,
  hasSegmentsData,
  parseSegmentsRequest,
  segmentsCacheKey
} from './meta-segments.js'

const HEX64_LOWER = /^[0-9a-f]{64}$/
const IMDB_TT = /^tt\d{5,10}$/
const ART_HASH_PATH = /^\/v1\/art\/([0-9a-f]{64})$/
const LEGACY_ART_PATH = /^\/v1\/(poster|backdrop|logo)\/(tt\d{5,10})$/
const LEGACY_ART_CACHE_CONTROL = 'public, max-age=86400'
const META_CARD_PATH = /^\/v1\/meta\/card\/(.+)$/
const META_DETAIL_PATH = /^\/v1\/meta\/detail\/(.+)$/
const META_LIST_PATH = /^\/v1\/meta\/list\/([^/]+)\/(.+)$/
const META_SOURCE_DEL_PATH = /^\/v1\/meta\/sources\/([0-9a-f]{64})$/i
const ART_CACHE_CONTROL = 'public, max-age=31536000, immutable'
const SAFE_DATA_ART_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon'
])

function hasValidBase64Shape(b64) {
  let dataLen = 0
  let padLen = 0
  for (let i = 0; i < b64.length; i++) {
    const ch = b64[i]
    if (ch === '\r' || ch === '\n') continue
    if (ch === '=') {
      padLen++
      continue
    }
    if (padLen > 0) return false
    dataLen++
  }
  return (
    dataLen >= 2 &&
    dataLen % 4 !== 1 &&
    (padLen === 0 || (padLen <= 2 && (dataLen + padLen) % 4 === 0))
  )
}

function parseSafeDataImage(art) {
  if (typeof art !== 'string' || art.slice(0, 5).toLowerCase() !== 'data:') return null
  const comma = art.indexOf(',', 5)
  if (comma < 0) return null
  const meta = art.slice(5, comma)
  const b64 = art.slice(comma + 1)
  if (!b64 || !/^[A-Za-z0-9+/=\r\n]+$/.test(b64) || !hasValidBase64Shape(b64)) return null
  const parts = meta.split(';')
  const mime = parts[0].toLowerCase()
  if (!SAFE_DATA_ART_MIMES.has(mime)) return null
  if (parts.length < 2 || parts[parts.length - 1].toLowerCase() !== 'base64') return null
  for (let i = 1; i < parts.length - 1; i++) {
    if (!/^[A-Za-z0-9.=+-]+$/.test(parts[i])) return null
  }
  const body = b4a.from(b64.replace(/[\r\n]/g, ''), 'base64')
  if (!body.byteLength) return null
  return { mime, body }
}

function decodePart(raw, label) {
  try {
    return decodeURIComponent(raw)
  } catch (err) {
    void err
    throw Object.assign(new Error(`Invalid ${label}`), { status: 400 })
  }
}

export function serializeCard(card, source = undefined) {
  if (!card) return null
  return {
    ...card,
    thumbHash: card.thumbHash?.byteLength ? b4a.toString(card.thumbHash, 'base64') : '',
    posterUrl: card.posterHash ? `/v1/art/${card.posterHash}` : null,
    backdropUrl: card.backdropHash ? `/v1/art/${card.backdropHash}` : null,
    source: source !== undefined ? source : (card.source ?? null)
  }
}

export function serializeDetail(detail, source = undefined) {
  if (!detail) return null
  return {
    ...detail,
    backdropUrl: detail.backdropHash ? `/v1/art/${detail.backdropHash}` : null,
    source: source !== undefined ? source : (detail.source ?? null)
  }
}

async function settle(call) {
  try {
    return (await call()) || null
  } catch (err) {
    void err
    return null
  }
}

// The art hash that an IMDb title's card names for `kind`. `local: true` reads only the records that this
// device holds and never waits on peers.
async function titleArtHash(meta, kind, tt, local) {
  const getCard = local ? meta?.getLocalCard : meta?.getCard
  const getDetail = local ? meta?.getLocalDetail : meta?.getDetail
  if (!getCard || !IMDB_TT.test(tt)) return ''
  const card = await settle(() => getCard.call(meta, `imdb:${tt}`))
  let hash = card?.[`${kind}Hash`] || ''
  if (kind === 'backdrop' && !hash && getDetail) {
    const detail = await settle(() => getDetail.call(meta, `imdb:${tt}`))
    hash = detail?.backdropHash || ''
  }
  if (kind === 'backdrop' && !hash) hash = card?.posterHash || ''
  return HEX64_LOWER.test(hash) ? hash : ''
}

// P2P bytes for an IMDb title's poster, backdrop, or logo, or null. `local: true` returns only bytes that this
// device already holds, so a title whose seeders are offline costs no wait when clearnet art can stand in.
// `hash` is the art hash that the client already knows. It is tried first, so the art loads even when the
// title's card is not on this device; the card's own hash is tried only after that.
export async function titleArt(meta, kind, tt, { local, hash = '' }) {
  const getArt = local ? meta?.getLocalArt : meta?.getArt
  if (!getArt) return null
  const artFor = async (h) => {
    if (!h) return null
    const art = await settle(() => getArt.call(meta, h))
    return art?.bytes?.byteLength ? { ...art, hash: h } : null
  }
  const hint = HEX64_LOWER.test(hash) ? hash : ''
  const hinted = await artFor(hint)
  if (hinted) return hinted
  const cardHash = await titleArtHash(meta, kind, tt, local)
  return cardHash === hint ? null : artFor(cardHash)
}

export function isClearnetMetaBlocked(state) {
  if (state?.node?.privateRouting) return true
  if (state?.node?.meta?.isP2pOnly) return Boolean(state.node.meta.isP2pOnly())
  return Boolean(state?.p2pOnlyMetadata?.())
}

// Segment lookups obey p2pOnlyMetadata exclusively; privateRouting only governs P2P video block sharing.
export function isP2pOnlyMetadata(state) {
  if (state?.node?.meta?.isP2pOnly) return Boolean(state.node.meta.isP2pOnly())
  if (typeof state?.p2pOnlyMetadata === 'function') return Boolean(state.p2pOnlyMetadata())
  return Boolean(state?.settings?.get?.('p2pOnlyMetadata'))
}

export async function handleArtRequest(req, res, url, state, cors) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  const match = url.pathname.match(ART_HASH_PATH)
  if (!match) return false
  const hash = match[1]
  let art = null
  try {
    if (state.node?.meta?.getArt) art = await state.node.meta.getArt(hash)
  } catch (err) {
    void err
    art = null
  }
  if (!art?.bytes?.byteLength) {
    res.writeHead(404, cors)
    res.end()
    return true
  }
  const etag = `"${hash}"`
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ...cors, etag, 'cache-control': ART_CACHE_CONTROL })
    res.end()
    return true
  }
  res.writeHead(200, {
    ...cors,
    'content-type': art.mime || 'image/webp',
    'content-length': String(art.bytes.byteLength),
    'cache-control': ART_CACHE_CONTROL,
    'x-content-type-options': 'nosniff',
    etag
  })
  res.end(req.method === 'HEAD' ? undefined : art.bytes)
  return true
}

export async function handleLegacyArtRequest(req, res, url, state, cors) {
  if (req.method !== 'GET') return false
  const match = url.pathname.match(LEGACY_ART_PATH)
  if (!match) return false
  const [, kind, tt] = match
  const meta = state.node?.meta
  const missingStatus = url.searchParams?.get('optional') === '1' ? 204 : 404
  const hint = url.searchParams?.get('hash') || ''
  // Privacy modes have no clearnet fallback: point at the art and let /v1/art wait on the peers.
  const sendP2pArt = async () => {
    const hash = HEX64_LOWER.test(hint) ? hint : await titleArtHash(meta, kind, tt, false)
    res.writeHead(
      hash ? 302 : missingStatus,
      hash
        ? { ...cors, location: `/v1/art/${hash}`, 'cache-control': LEGACY_ART_CACHE_CONTROL }
        : cors
    )
    res.end()
    return true
  }
  if (isClearnetMetaBlocked(state)) return sendP2pArt()
  // Clearnet is allowed: serve the P2P art only when this device already holds the bytes, so a title whose
  // seeders are offline gets the clearnet copy at once and not a blank poster.
  const local = await titleArt(meta, kind, tt, { local: true, hash: hint })
  if (local) {
    res.writeHead(200, {
      ...cors,
      'content-type': local.mime || 'image/webp',
      'content-length': String(local.bytes.byteLength),
      'cache-control': LEGACY_ART_CACHE_CONTROL,
      'x-content-type-options': 'nosniff',
      etag: `"${local.hash}"`
    })
    res.end(local.bytes)
    return true
  }
  // Privacy settings can change while this request runs, so check them again around the clearnet lookup.
  if (isClearnetMetaBlocked(state)) return sendP2pArt()
  const lookups = { poster: state.posterUrl, backdrop: state.backdropUrl, logo: state.logoUrl }
  const lookup = lookups[kind]
  let art = null
  if (lookup) {
    try {
      art = await lookup(tt)
    } catch (err) {
      void err
      art = null
    }
  }
  if (isClearnetMetaBlocked(state)) return sendP2pArt()
  const parsedData = parseSafeDataImage(art)
  if (parsedData) {
    res.writeHead(200, {
      ...cors,
      'content-type': parsedData.mime,
      'content-length': String(parsedData.body.byteLength),
      'cache-control': 'max-age=86400',
      'x-content-type-options': 'nosniff'
    })
    res.end(parsedData.body)
    return true
  }
  const canRedirect =
    typeof art === 'string' && /^https?:\/\//i.test(art) && !/[\x00-\x1f\x7f-\uffff]/.test(art)
  const headers = canRedirect ? { ...cors, location: art, 'cache-control': 'max-age=86400' } : cors
  res.writeHead(canRedirect ? 302 : missingStatus, headers)
  res.end()
  return true
}

export function listMetaSources(state) {
  const meta = state?.node?.meta
  return {
    sources: meta?.listSources?.() || [],
    p2pOnlyMetadata: isClearnetMetaBlocked(state),
    seedFullMetadata: Boolean(meta?.isSeedFull?.()),
    peerMesh: meta?.peerStats?.() || null
  }
}

export async function updateMetaSources(state, payload, { requireNode, notify = null }) {
  const n = requireNode(state?.node)
  if (!n.meta) throw Object.assign(new Error('Metadata subsystem unavailable'), { status: 503 })
  const hasSource = Boolean(payload?.uri || payload?.key)
  const hasP2p = typeof payload?.p2pOnlyMetadata === 'boolean'
  const hasSeed = typeof payload?.seedFullMetadata === 'boolean'
  if (!hasSource && !hasP2p && !hasSeed) {
    throw Object.assign(new Error('uri, key, p2pOnlyMetadata, or seedFullMetadata is required'), {
      status: 400
    })
  }
  let source = null
  if (hasSource) {
    const spec = payload.uri || payload.key
    const opts = {}
    if (payload.alias !== undefined) opts.alias = payload.alias
    if (payload.seedFull !== undefined) opts.seedFull = Boolean(payload.seedFull)
    source = await n.meta.addSource(spec, opts)
  }
  if (hasP2p) n.meta.setP2pOnly?.(payload.p2pOnlyMetadata)
  if (hasSeed) n.meta.setSeedFull?.(payload.seedFullMetadata)
  const sources = n.meta.listSources()
  if (hasSource) await state.onMetaSourcesChanged?.(sources)
  if (state.settings && (hasP2p || hasSeed)) {
    const patch = {}
    if (hasP2p) patch.p2pOnlyMetadata = payload.p2pOnlyMetadata
    if (hasSeed) patch.seedFullMetadata = payload.seedFullMetadata
    try {
      state.settings.update(patch)
    } catch (err) {
      void err
    }
  }
  notify?.('update')
  return {
    ...(source ? { source } : {}),
    sources,
    p2pOnlyMetadata: isClearnetMetaBlocked(state),
    seedFullMetadata: Boolean(n.meta.isSeedFull?.()),
    peerMesh: n.meta.peerStats?.() || null
  }
}

export async function deleteMetaSource(state, key, { requireNode, notify = null }) {
  const n = requireNode(state?.node)
  if (!n.meta) throw Object.assign(new Error('Metadata subsystem unavailable'), { status: 503 })
  const cleanKey = String(key || '')
    .trim()
    .toLowerCase()
  const res = await n.meta.removeSource(cleanKey)
  const sources = n.meta.listSources()
  await state.onMetaSourcesChanged?.(sources)
  notify?.('update')
  return {
    ...res,
    sources,
    p2pOnlyMetadata: isClearnetMetaBlocked(state),
    seedFullMetadata: Boolean(n.meta.isSeedFull?.()),
    peerMesh: n.meta.peerStats?.() || null
  }
}

const MAX_META_CACHE_BODY = 768 * 1024

function decodeOptArtBase64(raw, label) {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || !/^[A-Za-z0-9+/=\r\n]+$/.test(raw) || !hasValidBase64Shape(raw)) {
    throw Object.assign(new Error(`Invalid ${label}`), { status: 400 })
  }
  const buf = b4a.from(raw.replace(/[\r\n]/g, ''), 'base64')
  if (!buf.byteLength) throw Object.assign(new Error(`Empty ${label}`), { status: 400 })
  return buf
}

export function cacheLocalMetaPayload(state, payload, { requireNode }) {
  const n = requireNode(state?.node)
  if (!n.meta?.cacheLocal)
    throw Object.assign(new Error('Metadata subsystem unavailable'), { status: 503 })
  const posterBytes = decodeOptArtBase64(payload?.posterBase64, 'posterBase64')
  const backdropBytes = decodeOptArtBase64(payload?.backdropBase64, 'backdropBase64')
  const hasTitle = typeof payload?.title === 'string' && payload.title.trim().length > 0
  const hasDetail = Boolean(
    payload?.detail && typeof payload.detail === 'object' && !Array.isArray(payload.detail)
  )
  if (!posterBytes && !backdropBytes && !hasTitle && !hasDetail) {
    throw Object.assign(new Error('posterBase64, backdropBase64, title, or detail is required'), {
      status: 400
    })
  }
  const res = n.meta.cacheLocal({
    id: payload?.id,
    kind: payload?.kind,
    title: payload?.title,
    subtitle: payload?.subtitle,
    year: payload?.year,
    ratingX10: payload?.ratingX10,
    runtimeMin: payload?.runtimeMin,
    genres: payload?.genres,
    posterBytes,
    backdropBytes,
    detail: hasDetail ? payload.detail : null
  })
  return {
    cached: true,
    id: res.id,
    posterHash: res.posterHash,
    posterUrl: res.posterHash ? `/v1/art/${res.posterHash}` : null,
    backdropHash: res.backdropHash,
    backdropUrl: res.backdropHash ? `/v1/art/${res.backdropHash}` : null,
    card: res.card ? serializeCard(res.card, 'local-cache') : null,
    ...(res.detail ? { detail: serializeDetail(res.detail, 'local-cache') } : {})
  }
}

export async function searchMetaSerialized(meta, { kind = '', q = '', limit = 20 } = {}) {
  const cleanKind = String(kind || '')
    .trim()
    .toLowerCase()
  const rawLimit = Number(limit)
  const bounded =
    Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 64) : 20
  const raw = meta?.searchIndex
    ? await meta.searchIndex(cleanKind, q || '', { limit: bounded })
    : []
  const list = Array.isArray(raw) ? raw : raw?.hits || []
  const hits = list.map((h) => ({
    ...h,
    thumbHash: h.thumbHash?.byteLength ? b4a.toString(h.thumbHash, 'base64') : '',
    posterUrl: h.posterHash ? `/v1/art/${h.posterHash}` : null
  }))
  return { hits, source: list[0]?.source ?? raw?.source ?? null }
}

export async function getMetaCardSerialized(meta, rawId) {
  const id = canonicalMetaId(rawId)
  if (!id || !meta?.getCard) return null
  const card = await meta.getCard(id)
  return card ? serializeCard(card) : null
}

export async function getMetaDetailSerialized(meta, rawId) {
  const id = canonicalMetaId(rawId)
  if (!id || !meta?.getDetail) return null
  const detail = await meta.getDetail(id)
  return detail ? serializeDetail(detail) : null
}

export async function getMetaListSerialized(meta, rawKind, rawSlug) {
  const kind = String(rawKind || '')
    .trim()
    .toLowerCase()
  const slug = String(rawSlug || '')
    .trim()
    .toLowerCase()
  if (!kind || !slug || !meta?.getList) return null
  const list = await meta.getList(kind, slug)
  if (!list) return null
  return {
    ...list,
    cards: (list.cards || []).map((c) => serializeCard(c, c.source ?? list.source ?? null)),
    source: list.source ?? null
  }
}

export async function getMetaSegmentsSerialized(
  state,
  params = {},
  { fetchSegments = fetchIntroDbSegments } = {}
) {
  const req = parseSegmentsRequest(params)
  const key = segmentsCacheKey(req)
  const meta = state?.node?.meta

  const localHit = meta?.getLocalSegments ? await meta.getLocalSegments(key) : null
  if (localHit) {
    const source = hasSegmentsData(localHit) ? 'p2p' : 'none'
    return formatSegmentsResponse(localHit, req, source)
  }

  const peerHit = meta?.getSegments ? await meta.getSegments(key) : null
  if (peerHit && hasSegmentsData(peerHit)) {
    return formatSegmentsResponse(peerHit, req, 'p2p')
  }

  if (isP2pOnlyMetadata(state)) {
    return emptySegmentsResponse(req, 'none')
  }

  const upstream = await fetchSegments(req, state?.introDbOpts || {})
  if (upstream.found) {
    if (meta?.putSegments) {
      try {
        meta.putSegments(upstream.record)
      } catch (err) {
        void err
      }
    }
    return formatSegmentsResponse(upstream.record, req, 'introdb')
  }
  if (upstream.cacheNegative && meta?.putSegments) {
    try {
      meta.putSegments(upstream.record)
    } catch (err) {
      void err
    }
  }
  return emptySegmentsResponse(req, 'none')
}

export async function handleMetaApiRoute(req, url, state, { body, requireNode, srv }) {
  const path = url.pathname
  if (!path.startsWith('/v1/meta/')) return undefined
  const meta = state.node?.meta

  if (req.method === 'POST' && path === '/v1/meta/cache') {
    const payload = await body(req, MAX_META_CACHE_BODY)
    return cacheLocalMetaPayload(state, payload, { requireNode })
  }

  if (req.method === 'GET' && path === '/v1/meta/sources') {
    return listMetaSources(state)
  }
  if (req.method === 'POST' && path === '/v1/meta/sources') {
    const payload = await body(req)
    return updateMetaSources(state, payload, { requireNode, notify: (ev) => srv.notify(ev) })
  }
  const delMatch = req.method === 'DELETE' && path.match(META_SOURCE_DEL_PATH)
  if (delMatch) {
    return deleteMetaSource(state, delMatch[1], { requireNode, notify: (ev) => srv.notify(ev) })
  }
  if (req.method === 'GET' && path === '/v1/meta/search') {
    return searchMetaSerialized(meta, {
      kind: url.searchParams.get('kind') || '',
      q: url.searchParams.get('q') || '',
      limit: url.searchParams.get('limit')
    })
  }
  if (req.method === 'GET' && path === '/v1/meta/segments') {
    return getMetaSegmentsSerialized(state, {
      imdbId: url.searchParams.get('imdbId') || url.searchParams.get('imdb_id') || '',
      season: url.searchParams.get('season'),
      episode: url.searchParams.get('episode'),
      isMovie: url.searchParams.get('isMovie') ?? url.searchParams.get('is_movie')
    })
  }
  const cardMatch = req.method === 'GET' && path.match(META_CARD_PATH)
  if (cardMatch) {
    return getMetaCardSerialized(meta, decodePart(cardMatch[1], 'metadata id'))
  }
  const detailMatch = req.method === 'GET' && path.match(META_DETAIL_PATH)
  if (detailMatch) {
    return getMetaDetailSerialized(meta, decodePart(detailMatch[1], 'metadata id'))
  }
  const listMatch = req.method === 'GET' && path.match(META_LIST_PATH)
  if (listMatch) {
    return getMetaListSerialized(
      meta,
      decodePart(listMatch[1], 'metadata kind'),
      decodePart(listMatch[2], 'metadata slug')
    )
  }
  return undefined
}
