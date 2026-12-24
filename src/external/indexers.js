// Concurrent magnet / NZB / direct-stream indexer engine.
// Supports Stremio v3 addons (Torrentio, Comet, MediaFusion, AIOStreams, custom URLs),
// Torznab (Prowlarr, Jackett), Newznab (Usenet indexers), Zilean (DMM hashlist), and Nyaa.
import { createHash } from 'node:crypto'
import { httpFetch, httpJson, sanitizeProxyHeaders } from './http-client.js'
import {
  buildMagnet,
  buildMatchSpec,
  extractInfoHash,
  matchRelevance,
  parseSizeBytes
} from './release-parser.js'

const DEFAULT_TIMEOUT_MS = 8_000
// Rows read from one answer, then the MAX_PER_INDEXER most relevant to the search are kept: an
// indexer lists by date or seeders, so a cut before relevance drops exact matches.
const RAW_PER_INDEXER = 500
const MAX_PER_INDEXER = 60
const ZERO_HASH = '0'.repeat(40)

function cleanInfoHash(...inputs) {
  for (const raw of inputs) {
    const h = extractInfoHash(raw)
    if (h && h !== ZERO_HASH) return h
  }
  return ''
}

function decodeXml(raw) {
  return String(raw || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim()
}

function xmlTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i')
  const m = re.exec(block)
  return m ? decodeXml(m[1]) : ''
}

function xmlAttrs(block, prefix) {
  const attrs = {}
  const re = new RegExp(
    `<${prefix}:attr\\s+[^>]*name=["']([^"']+)["'][^>]*value=["']([^"']*)["'][^>]*\\/?>`,
    'gi'
  )
  let m
  while ((m = re.exec(block)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXml(m[2])
  }
  return attrs
}

function candidateIdFor(kind, key) {
  return createHash('sha256').update(`${kind}:${key}`).digest('hex').slice(0, 16)
}

function normalizeFileIdx(val) {
  if (val === -1) return null
  return Number.isInteger(val) ? val : null
}

function parseStremioMeta(stream) {
  const titleText = String(stream?.title || stream?.description || '').trim()
  const nameText = String(stream?.name || '').trim()
  const lines = titleText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const releaseTitle = stream?.behaviorHints?.filename || lines[0] || nameText || 'Stream'
  const seedMatch = /👤\s*(\d+)/.exec(titleText) || /seeders?:?\s*(\d+)/i.exec(titleText)
  const seeders = seedMatch ? Number(seedMatch[1]) : 0
  const sizeBytes = Number(stream?.behaviorHints?.videoSize) || parseSizeBytes(titleText)
  const cachedHint = /⚡|\[RD\+\]|\[TB\+\]|\[AD\+\]|\[PM\+\]|\[DL\+\]|cached/i.test(
    `${nameText} ${titleText}`
  )
  return { releaseTitle, seeders, sizeBytes, cachedHint }
}

function stremioStreamId(req) {
  const imdb = String(req.imdbId || '')
    .replace(/^imdb:/i, '')
    .split(':')[0]
  if (!imdb) return ''
  if (req.type === 'series' && Number.isInteger(req.season) && Number.isInteger(req.episode)) {
    return `${imdb}:${req.season}:${req.episode}`
  }
  return imdb
}

async function queryStremio(indexer, req, opts) {
  const streamId = stremioStreamId(req)
  if (!streamId) return []
  const mediaType = req.type === 'series' ? 'series' : 'movie'
  const base = indexer.url.replace(/\/manifest\.json$/i, '').replace(/\/+$/, '')
  const url = `${base}/stream/${mediaType}/${encodeURIComponent(streamId)}.json`
  const res = await httpJson(url, {
    timeoutMs: opts.timeoutMs,
    allowPrivate: opts.allowPrivate,
    allowLan: opts.allowLan
  })
  if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data?.streams)) {
    throw new Error(`${indexer.name}: HTTP ${res.status}`)
  }
  const out = []
  for (const s of res.data.streams.slice(0, RAW_PER_INDEXER)) {
    const meta = parseStremioMeta(s)
    const infoHash = cleanInfoHash(s.infoHash, s.url)
    const directUrl = typeof s.url === 'string' && /^https?:\/\//i.test(s.url) ? s.url : ''
    if (!infoHash && !directUrl) continue
    const kind = directUrl && !infoHash ? 'direct' : 'magnet'
    const magnet = infoHash ? buildMagnet(infoHash, meta.releaseTitle, s.sources) : ''
    const fileIdx = normalizeFileIdx(s.fileIdx)
    const headers = sanitizeProxyHeaders(s?.behaviorHints?.proxyHeaders?.request)
    let idKey = directUrl
    if (infoHash) {
      idKey = fileIdx !== null && fileIdx >= 0 ? `${infoHash}:${fileIdx}` : infoHash
    }
    out.push({
      id: candidateIdFor(kind, idKey),
      kind,
      title: meta.releaseTitle,
      filename: String(s?.behaviorHints?.filename || ''),
      infoHash,
      magnet,
      directUrl,
      ...(Object.keys(headers).length ? { headers } : {}),
      fileIdx,
      sizeBytes: meta.sizeBytes,
      seeders: meta.seeders,
      cached: meta.cachedHint && kind === 'direct',
      cachedHint: meta.cachedHint,
      indexers: [indexer.name],
      providerHint: ''
    })
  }
  return out
}

// Free text for a text-search indexer: the query plus `SxxEyy` for an episode (or the year, when
// `withYear`), each only when the query does not already say it. Indexers match every word, so a
// repeated `S01E01` or year finds nothing on many.
function textQuery(req, withYear) {
  const base = String(req.query || req.title || '').trim()
  if (req.type === 'series' && Number.isInteger(req.season) && Number.isInteger(req.episode)) {
    if (/\bS\d{1,2}[ ._-]?E\d{1,3}(?![0-9])/i.test(base)) return base
    const tag = `S${String(req.season).padStart(2, '0')}E${String(req.episode).padStart(2, '0')}`
    return `${base} ${tag}`.trim()
  }
  if (withYear && req.year && !new RegExp(`\\b${Number(req.year)}\\b`).test(base)) {
    return `${base} ${req.year}`.trim()
  }
  return base
}

function buildNabUrl(indexer, req) {
  const u = new URL(indexer.url)
  if (indexer.apiKey) u.searchParams.set('apikey', indexer.apiKey)
  const imdbClean = String(req.imdbId || '')
    .replace(/^imdb:/i, '')
    .replace(/^tt/i, '')
    .split(':')[0]
  if (req.type === 'series' && imdbClean) {
    u.searchParams.set('t', 'tvsearch')
    u.searchParams.set('imdbid', `tt${imdbClean}`)
    if (Number.isInteger(req.season)) u.searchParams.set('season', String(req.season))
    if (Number.isInteger(req.episode)) u.searchParams.set('ep', String(req.episode))
  } else if (req.type === 'movie' && imdbClean) {
    u.searchParams.set('t', 'movie')
    u.searchParams.set('imdbid', `tt${imdbClean}`)
  } else {
    u.searchParams.set('t', 'search')
    u.searchParams.set('q', textQuery(req, true))
  }
  if (indexer.categories) u.searchParams.set('cat', indexer.categories)
  return u.href
}

async function queryTorznab(indexer, req, opts) {
  const url = buildNabUrl(indexer, req)
  const res = await httpFetch(url, {
    timeoutMs: opts.timeoutMs,
    allowPrivate: opts.allowPrivate,
    allowLan: opts.allowLan
  })
  if (res.status < 200 || res.status >= 300) throw new Error(`${indexer.name}: HTTP ${res.status}`)
  const items = res.body.match(/<item\b[\s\S]*?<\/item>/gi) || []
  const out = []
  for (const block of items.slice(0, RAW_PER_INDEXER)) {
    const title = xmlTag(block, 'title')
    if (!title) continue
    const attrs = xmlAttrs(block, 'torznab')
    const link = xmlTag(block, 'link')
    const encMatch = /<enclosure\b[^>]*url=["']([^"']+)["'][^>]*>/i.exec(block)
    const encUrl = encMatch ? decodeXml(encMatch[1]) : ''
    const encLenMatch = /<enclosure\b[^>]*length=["'](\d+)["'][^>]*>/i.exec(block)
    let rawMagnet = attrs.magneturl || ''
    if (!rawMagnet && link.startsWith('magnet:')) rawMagnet = link
    if (!rawMagnet && encUrl.startsWith('magnet:')) rawMagnet = encUrl
    const infoHash = cleanInfoHash(attrs.infohash, rawMagnet)
    const torrentUrl = !rawMagnet && /^https?:\/\//i.test(encUrl || link) ? encUrl || link : ''
    if (!infoHash && !torrentUrl) continue
    const magnet = rawMagnet || (infoHash ? buildMagnet(infoHash, title) : '')
    const sizeBytes =
      Number(attrs.size) ||
      Number(xmlTag(block, 'size')) ||
      Number(encLenMatch?.[1]) ||
      parseSizeBytes(title)
    out.push({
      id: candidateIdFor('magnet', infoHash || magnet || torrentUrl),
      kind: 'magnet',
      title,
      filename: '',
      infoHash,
      magnet,
      torrentUrl,
      directUrl: '',
      fileIdx: null,
      sizeBytes,
      seeders: Number(attrs.seeders) || 0,
      cached: false,
      cachedHint: false,
      indexers: [indexer.name],
      providerHint: ''
    })
  }
  return out
}

async function queryNewznab(indexer, req, opts) {
  const url = buildNabUrl(indexer, req)
  const res = await httpFetch(url, {
    timeoutMs: opts.timeoutMs,
    allowPrivate: opts.allowPrivate,
    allowLan: opts.allowLan
  })
  if (res.status < 200 || res.status >= 300) throw new Error(`${indexer.name}: HTTP ${res.status}`)
  const items = res.body.match(/<item\b[\s\S]*?<\/item>/gi) || []
  const out = []
  for (const block of items.slice(0, RAW_PER_INDEXER)) {
    const title = xmlTag(block, 'title')
    if (!title) continue
    const attrs = xmlAttrs(block, 'newznab')
    const link = xmlTag(block, 'link')
    const encMatch = /<enclosure\b[^>]*url=["']([^"']+)["'][^>]*>/i.exec(block)
    const nzbUrl = decodeXml(encMatch?.[1] || link)
    if (!/^https?:\/\//i.test(nzbUrl)) continue
    const encLenMatch = /<enclosure\b[^>]*length=["'](\d+)["'][^>]*>/i.exec(block)
    const sizeBytes =
      Number(attrs.size) ||
      Number(xmlTag(block, 'size')) ||
      Number(encLenMatch?.[1]) ||
      parseSizeBytes(title)
    out.push({
      id: candidateIdFor('nzb', nzbUrl),
      kind: 'nzb',
      title,
      filename: '',
      infoHash: '',
      magnet: '',
      nzbUrl,
      directUrl: '',
      fileIdx: null,
      sizeBytes,
      seeders: Number(attrs.grabs) || 0,
      cached: false,
      cachedHint: false,
      indexers: [indexer.name],
      providerHint: ''
    })
  }
  return out
}

async function queryZilean(indexer, req, opts) {
  const u = new URL(`${indexer.url.replace(/\/+$/, '')}/dmm/filtered`)
  const imdb = String(req.imdbId || '')
    .replace(/^imdb:/i, '')
    .split(':')[0]
  if (imdb) u.searchParams.set('ImdbId', imdb)
  if (req.title || req.query) u.searchParams.set('Query', req.query || req.title)
  if (Number.isInteger(req.season)) u.searchParams.set('Season', String(req.season))
  if (Number.isInteger(req.episode)) u.searchParams.set('Episode', String(req.episode))
  const res = await httpJson(u.href, {
    timeoutMs: opts.timeoutMs,
    allowPrivate: opts.allowPrivate,
    allowLan: opts.allowLan
  })
  if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
    throw new Error(`${indexer.name}: HTTP ${res.status}`)
  }
  const out = []
  for (const row of res.data.slice(0, RAW_PER_INDEXER)) {
    const infoHash = cleanInfoHash(row?.info_hash, row?.infoHash)
    if (!infoHash) continue
    const title = String(row?.raw_title || row?.parsed_title || infoHash)
    out.push({
      id: candidateIdFor('magnet', infoHash),
      kind: 'magnet',
      title,
      filename: '',
      infoHash,
      magnet: buildMagnet(infoHash, title),
      directUrl: '',
      fileIdx: null,
      sizeBytes: Number(row?.size) || parseSizeBytes(title),
      seeders: 0,
      cached: false,
      cachedHint: false,
      indexers: [indexer.name],
      providerHint: ''
    })
  }
  return out
}

async function queryNyaa(indexer, req, opts) {
  const q = textQuery(req, false)
  if (!q) return []
  const base = (indexer.url || 'https://nyaa.si').replace(/\/+$/, '')
  const url = `${base}/?page=rss&c=1_2&f=0&q=${encodeURIComponent(q)}`
  const res = await httpFetch(url, {
    timeoutMs: opts.timeoutMs,
    allowPrivate: opts.allowPrivate,
    allowLan: opts.allowLan
  })
  if (res.status < 200 || res.status >= 300) throw new Error(`${indexer.name}: HTTP ${res.status}`)
  const items = res.body.match(/<item\b[\s\S]*?<\/item>/gi) || []
  const out = []
  for (const block of items.slice(0, RAW_PER_INDEXER)) {
    const title = xmlTag(block, 'title')
    const infoHash = cleanInfoHash(xmlTag(block, 'nyaa:infoHash'))
    if (!title || !infoHash) continue
    out.push({
      id: candidateIdFor('magnet', infoHash),
      kind: 'magnet',
      title,
      filename: '',
      infoHash,
      magnet: buildMagnet(infoHash, title),
      directUrl: '',
      fileIdx: null,
      sizeBytes: parseSizeBytes(xmlTag(block, 'nyaa:size') || title),
      seeders: Number(xmlTag(block, 'nyaa:seeders')) || 0,
      cached: false,
      cachedHint: false,
      indexers: [indexer.name],
      providerHint: ''
    })
  }
  return out
}

const QUERY_HANDLERS = {
  stremio: queryStremio,
  torznab: queryTorznab,
  newznab: queryNewznab,
  zilean: queryZilean,
  nyaa: queryNyaa
}

export function dedupeCandidates(list) {
  const map = new Map()
  for (const item of list) {
    const normFileIdx = normalizeFileIdx(item.fileIdx)
    let key = `url:${item.directUrl || item.id}`
    if (item.infoHash) {
      const idx = normFileIdx !== null && normFileIdx >= 0 ? normFileIdx : ''
      key = `ih:${item.infoHash}:${idx}`
    } else if (item.nzbUrl) key = `nzb:${item.nzbUrl}`
    const prev = map.get(key)
    if (!prev) {
      map.set(key, {
        ...item,
        ...(item.headers ? { headers: { ...item.headers } } : {}),
        fileIdx: normFileIdx,
        indexers: [...(item.indexers || [])]
      })
      continue
    }
    for (const src of item.indexers || []) {
      if (!prev.indexers.includes(src)) prev.indexers.push(src)
    }
    if ((item.seeders || 0) > (prev.seeders || 0)) prev.seeders = item.seeders
    if (!prev.sizeBytes && item.sizeBytes) prev.sizeBytes = item.sizeBytes
    if (!prev.filename && item.filename) prev.filename = item.filename
    if (item.cached) prev.cached = true
    if (item.cachedHint) prev.cachedHint = true
    if (!prev.directUrl && item.directUrl) prev.directUrl = item.directUrl
    if (
      (!prev.headers || !Object.keys(prev.headers).length) &&
      item.headers &&
      Object.keys(item.headers).length
    ) {
      prev.headers = { ...item.headers }
    }
  }
  return [...map.values()]
}

export function activeIndexers(indexers) {
  return (indexers || []).filter((ix) => ix && ix.enabled !== false && QUERY_HANDLERS[ix.type])
}

export function indexerMatchSpec(req) {
  return buildMatchSpec({
    query: req.query || req.title || '',
    year: req.year,
    season: req.season,
    episode: req.episode,
    byId: Boolean(req.imdbId)
  })
}

// One indexer's candidates: its MAX_PER_INDEXER rows most relevant to `req`, in answer order among
// equals. `spec` defaults to indexerMatchSpec(req).
export async function searchIndexer(ix, req, opts = {}, spec = indexerMatchSpec(req)) {
  const rows = await QUERY_HANDLERS[ix.type](ix, req, {
    timeoutMs: Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS,
    allowPrivate: Boolean(opts.allowPrivate),
    allowLan: Boolean(opts.allowLan)
  })
  if (rows.length <= MAX_PER_INDEXER) return rows
  return rows
    .map((row, i) => ({ row, i, rel: matchRelevance(row, spec) }))
    .sort((a, b) => b.rel - a.rel || a.i - b.i)
    .slice(0, MAX_PER_INDEXER)
    .map((x) => x.row)
}

export async function searchIndexers(indexers, req, opts = {}) {
  const active = activeIndexers(indexers)
  const spec = indexerMatchSpec(req)
  const errors = []
  const settled = await Promise.allSettled(
    active.map(async (ix) => ({ indexer: ix, rows: await searchIndexer(ix, req, opts, spec) }))
  )
  const raw = []
  for (let i = 0; i < settled.length; i++) {
    const s = settled[i]
    if (s.status === 'fulfilled') raw.push(...s.value.rows)
    else
      errors.push({
        indexer: active[i].name,
        type: active[i].type,
        error: s.reason?.message || String(s.reason)
      })
  }
  return { candidates: dedupeCandidates(raw), errors }
}

export async function testIndexer(
  indexer,
  { timeoutMs = 8_000, allowPrivate = false, allowLan = false } = {}
) {
  if (!indexer || !QUERY_HANDLERS[indexer.type]) throw new Error('Unsupported indexer type')
  const base = String(indexer.url || '').replace(/\/+$/, '')
  if (indexer.type === 'stremio') {
    const manifestUrl = base.endsWith('/manifest.json') ? base : `${base}/manifest.json`
    const res = await httpJson(manifestUrl, { timeoutMs, allowPrivate, allowLan })
    if (res.status !== 200 || !res.data?.name)
      throw new Error(`Manifest check failed (HTTP ${res.status})`)
    return { ok: true, detail: `${res.data.name} v${res.data.version || '?'}` }
  }
  if (indexer.type === 'torznab' || indexer.type === 'newznab') {
    const u = new URL(base)
    u.searchParams.set('t', 'caps')
    if (indexer.apiKey) u.searchParams.set('apikey', indexer.apiKey)
    const res = await httpFetch(u.href, { timeoutMs, allowPrivate, allowLan })
    if (res.status !== 200 || !res.body.includes('<caps'))
      throw new Error(`Caps check failed (HTTP ${res.status})`)
    return { ok: true, detail: 'Caps verified' }
  }
  if (indexer.type === 'zilean') {
    const res = await httpFetch(`${base}/healthchecks/ping`, { timeoutMs, allowPrivate, allowLan })
    if (res.status < 200 || res.status >= 300)
      throw new Error(`Zilean ping failed (HTTP ${res.status})`)
    return { ok: true, detail: 'Zilean reachable' }
  }
  const res = await httpFetch(`${base}/?page=rss&q=test`, { timeoutMs, allowPrivate, allowLan })
  if (res.status < 200 || res.status >= 300) throw new Error(`Nyaa RSS failed (HTTP ${res.status})`)
  return { ok: true, detail: 'Nyaa RSS reachable' }
}
