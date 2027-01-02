import { createServer } from 'node:http'

const DEFAULT_POSTER_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function xmlEscape(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function extractHashFromMagnet(magnet) {
  const m = /btih:([0-9a-fA-F]{40})/i.exec(String(magnet || ''))
  return m ? m[1].toLowerCase() : ''
}

function formatGiB(bytes) {
  const gib = Number(bytes || 0) / 1024 ** 3
  return `${Math.max(0.1, gib).toFixed(2)} GiB`
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.once('error', reject)
  })
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body)
  })
  res.end(body)
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  const body = Buffer.from(String(text), 'utf8')
  res.writeHead(status, { 'content-type': contentType, 'content-length': body.length })
  res.end(body)
}

function parseByteRange(rangeHeader, total) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || '').trim())
  if (!m || total <= 0) return null
  const [, rawStart, rawEnd] = m
  if (rawStart === '' && rawEnd === '') return null
  let start
  let end
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? total - 1 : Math.min(total - 1, Number(rawEnd))
  }
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start > end ||
    start >= total
  ) {
    return null
  }
  return { start, end }
}

function matchTorrent(item, filter) {
  if (filter.source && item.source && item.source !== 'all' && item.source !== filter.source)
    return false
  if (filter.imdbId && (!item.imdbId || item.imdbId.toLowerCase() !== filter.imdbId.toLowerCase()))
    return false
  if (filter.season !== null && (!Number.isInteger(item.season) || item.season !== filter.season))
    return false
  if (
    filter.episode !== null &&
    (!Number.isInteger(item.episode) || item.episode !== filter.episode)
  )
    return false
  if (filter.query) {
    const hay = `${item.title || ''} ${item.imdbId || ''}`.toLowerCase()
    const terms = filter.query.toLowerCase().split(/\s+/).filter(Boolean)
    if (terms.length && !terms.every((t) => hay.includes(t))) return false
  }
  return true
}

function checkBearer(req, expected) {
  const auth = String(req.headers.authorization || '')
  if (!auth.startsWith('Bearer ')) return false
  const tok = auth.slice('Bearer '.length).trim()
  if (!tok) return false
  if (expected) return tok === expected
  return true
}

function isEntryCached(debridCached, infoHash, provider) {
  const entry = debridCached.get(String(infoHash || '').toLowerCase())
  if (!entry) return false
  if (typeof entry === 'boolean') return entry
  if (entry.provider && provider && entry.provider !== provider) return false
  return Boolean(entry.cached)
}

function resolveDebridFiles(state, infoHash) {
  const cachedEntry = state.debridCached.get(infoHash)
  if (cachedEntry && typeof cachedEntry === 'object' && Array.isArray(cachedEntry.files)) {
    return cachedEntry.files
  }
  const match = state.torrents.find((t) => String(t.infoHash || '').toLowerCase() === infoHash)
  if (match && Array.isArray(match.files) && match.files.length) {
    return match.files.map((f, idx) => ({
      id: f.id ?? idx + 1,
      path: f.path,
      name: f.path,
      bytes: f.length ?? f.sizeBytes ?? 1024,
      size: f.length ?? f.sizeBytes ?? 1024
    }))
  }
  return [
    {
      id: 1,
      path: `${match?.title || infoHash || 'video'}.mkv`,
      name: `${match?.title || infoHash || 'video'}.mkv`,
      bytes: match?.sizeBytes || 1048576,
      size: match?.sizeBytes || 1048576
    }
  ]
}

function handleCinemeta(state, pathname, res) {
  state.counts.cinemeta += 1
  const catMatch = /^\/cinemeta\/catalog\/(movie|series)\/([^/]+?)(?:\/([^/]+))?\.json$/.exec(
    pathname
  )
  if (catMatch) {
    const mediaType = catMatch[1]
    const extra = decodeURIComponent(catMatch[3] || '')
    let search = ''
    for (const seg of extra.split('&')) {
      if (seg.startsWith('search=')) search = decodeURIComponent(seg.slice('search='.length))
    }
    const items = state.catalogMetas.filter((m) => {
      if (m.type !== mediaType) return false
      if (search && !m.name.toLowerCase().includes(search.toLowerCase())) return false
      return true
    })
    return sendJson(res, 200, { metas: items })
  }
  const metaMatch = /^\/cinemeta\/meta\/(movie|series)\/([^/]+)\.json$/.exec(pathname)
  if (metaMatch) {
    const mediaType = metaMatch[1]
    const imdbId = decodeURIComponent(metaMatch[2])
    const found = state.catalogMetas.find((m) => m.id === imdbId)
    if (found) return sendJson(res, 200, { meta: found })
    const tMatch = state.torrents.find(
      (t) => (t.imdbId || '').toLowerCase() === imdbId.toLowerCase()
    )
    return sendJson(res, 200, {
      meta: {
        id: imdbId,
        type: mediaType,
        name: tMatch?.title || `Title ${imdbId}`,
        releaseInfo: '2024',
        imdbRating: '8.5',
        genres: ['Drama'],
        videos:
          mediaType === 'series'
            ? [
                {
                  season: 1,
                  episode: 1,
                  number: 1,
                  name: 'Pilot',
                  released: '2024-01-01T00:00:00.000Z'
                }
              ]
            : undefined
      }
    })
  }
  return sendJson(res, 404, { error: 'not found' })
}

function handleStremio(state, pathname, res) {
  state.counts.stremio += 1
  state.counts.totalExternalIndexers += 1
  if (pathname === '/stremio/manifest.json') {
    return sendJson(res, 200, {
      id: 'org.peartube.mock.stremio',
      name: 'Mock Stremio Addon',
      version: '1.0.0',
      resources: ['stream'],
      types: ['movie', 'series'],
      idPrefixes: ['tt']
    })
  }
  const streamMatch = /^\/stremio\/stream\/(movie|series)\/(.+)\.json$/.exec(pathname)
  if (streamMatch) {
    let decodedId
    try {
      decodedId = decodeURIComponent(streamMatch[2])
    } catch {
      return sendJson(res, 400, { error: 'invalid_stream_id' })
    }
    const parts = decodedId.split(':')
    const imdbId = parts[0]
    const season = parts.length >= 3 ? Number(parts[1]) : null
    const episode = parts.length >= 3 ? Number(parts[2]) : null
    const matches = state.torrents.filter((t) =>
      matchTorrent(t, { source: 'stremio', imdbId, season, episode, query: '' })
    )
    const streams = matches.map((t) => {
      const hint = t.cachedHint ? '⚡ ' : ''
      const sources = Array.isArray(t.trackers)
        ? t.trackers.map((tr) => `tracker:${tr}`)
        : undefined
      return {
        name: `${hint}MockStremio\n1080p`,
        title: `${t.title}\n👤 ${t.seeders || 12} 💾 ${formatGiB(t.sizeBytes || 1073741824)}`,
        infoHash: t.infoHash || undefined,
        fileIdx: Number.isInteger(t.fileIdx) ? t.fileIdx : undefined,
        url: t.directUrl || undefined,
        sources,
        behaviorHints: {
          filename: t.filename || `${t.title}.mkv`,
          videoSize: t.sizeBytes || 1073741824
        }
      }
    })
    return sendJson(res, 200, { streams })
  }
  return sendJson(res, 404, { error: 'not found' })
}

function handleTorznab(state, url, res) {
  state.counts.torznab += 1
  state.counts.totalExternalIndexers += 1
  const t = url.searchParams.get('t') || 'search'
  if (t === 'caps') {
    return sendText(
      res,
      200,
      '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes"/><movie-search available="yes"/><tv-search available="yes"/></searching></caps>',
      'application/xml; charset=utf-8'
    )
  }
  const imdbId = url.searchParams.get('imdbid') || ''
  const rawSeason = url.searchParams.get('season')
  const rawEp = url.searchParams.get('ep')
  const season = rawSeason !== null && rawSeason !== '' ? Number(rawSeason) : null
  const episode = rawEp !== null && rawEp !== '' ? Number(rawEp) : null
  const query = url.searchParams.get('q') || ''
  const matches = state.torrents.filter((item) =>
    matchTorrent(item, { source: 'torznab', imdbId, season, episode, query })
  )
  const itemsXml = matches
    .map((item) => {
      const trParams = Array.isArray(item.trackers)
        ? item.trackers
            .filter(Boolean)
            .map((tr) => `&tr=${encodeURIComponent(tr)}`)
            .join('')
        : ''
      const magnet =
        item.magnet ||
        (item.infoHash
          ? `magnet:?xt=urn:btih:${item.infoHash}&dn=${encodeURIComponent(item.title)}${trParams}`
          : '')
      const size = item.sizeBytes || 1073741824
      const seeders = item.seeders || 10
      return [
        '<item>',
        `<title>${xmlEscape(item.title)}</title>`,
        `<link>${xmlEscape(magnet)}</link>`,
        `<enclosure url="${xmlEscape(magnet)}" length="${size}" type="application/x-bittorrent"/>`,
        `<torznab:attr name="infohash" value="${xmlEscape(item.infoHash || '')}"/>`,
        `<torznab:attr name="magneturl" value="${xmlEscape(magnet)}"/>`,
        `<torznab:attr name="seeders" value="${seeders}"/>`,
        `<torznab:attr name="size" value="${size}"/>`,
        '</item>'
      ].join('')
    })
    .join('')
  const rss = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>${itemsXml}</channel></rss>`
  return sendText(res, 200, rss, 'application/xml; charset=utf-8')
}

function handleNewznab(state, url, baseUrl, res) {
  state.counts.newznab += 1
  state.counts.totalExternalIndexers += 1
  const t = url.searchParams.get('t') || 'search'
  if (t === 'caps') {
    return sendText(
      res,
      200,
      '<?xml version="1.0" encoding="UTF-8"?><caps><searching><search available="yes"/><movie-search available="yes"/><tv-search available="yes"/></searching></caps>',
      'application/xml; charset=utf-8'
    )
  }
  const imdbId = url.searchParams.get('imdbid') || ''
  const query = url.searchParams.get('q') || ''
  const matches = state.torrents.filter(
    (item) =>
      item.nzbUrl &&
      matchTorrent(item, { source: 'newznab', imdbId, season: null, episode: null, query })
  )
  const list =
    matches.length || state.torrentsExplicitlySet
      ? matches
      : [
          {
            title: query || imdbId || 'Mock.NZB.Release.1080p',
            nzbUrl: `${baseUrl}/nzb/default.nzb`,
            sizeBytes: 1048576,
            seeders: 5
          }
        ]
  const itemsXml = list
    .map((item) => {
      const nzbUrl = item.nzbUrl.startsWith('http') ? item.nzbUrl : `${baseUrl}${item.nzbUrl}`
      const size = item.sizeBytes || 1048576
      return [
        '<item>',
        `<title>${xmlEscape(item.title)}</title>`,
        `<link>${xmlEscape(nzbUrl)}</link>`,
        `<enclosure url="${xmlEscape(nzbUrl)}" length="${size}" type="application/x-nzb"/>`,
        `<newznab:attr name="size" value="${size}"/>`,
        `<newznab:attr name="grabs" value="${item.seeders || 5}"/>`,
        '</item>'
      ].join('')
    })
    .join('')
  const rss = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>${itemsXml}</channel></rss>`
  return sendText(res, 200, rss, 'application/xml; charset=utf-8')
}

function handleNzb(state, pathname, res) {
  state.counts.nzb += 1
  state.counts.totalExternalIndexers += 1
  const name = decodeURIComponent(pathname.slice('/nzb/'.length) || 'release.nzb').replace(
    /\.nzb$/i,
    ''
  )
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">',
    `<file poster="mock@peartube.test" date="1700000000" subject='${xmlEscape(name)} "${xmlEscape(name)}.mkv" yEnc (1/1)'>`,
    '<groups><group>alt.binaries.test</group></groups>',
    '<segments><segment bytes="65536" number="1">seg1@peartube.test</segment></segments>',
    '</file>',
    '</nzb>'
  ].join('')
  return sendText(res, 200, xml, 'application/x-nzb; charset=utf-8')
}

function handleZilean(state, pathname, url, res) {
  state.counts.zilean += 1
  state.counts.totalExternalIndexers += 1
  if (pathname === '/zilean/healthchecks/ping') {
    return sendText(res, 200, 'Healthy')
  }
  if (pathname === '/zilean/dmm/filtered') {
    const imdbId = url.searchParams.get('ImdbId') || ''
    const query = url.searchParams.get('Query') || ''
    const rawS = url.searchParams.get('Season')
    const rawE = url.searchParams.get('Episode')
    const season = rawS !== null && rawS !== '' ? Number(rawS) : null
    const episode = rawE !== null && rawE !== '' ? Number(rawE) : null
    const matches = state.torrents.filter(
      (t) => t.infoHash && matchTorrent(t, { source: 'zilean', imdbId, season, episode, query })
    )
    const rows = matches.map((t) => ({
      info_hash: t.infoHash,
      raw_title: t.title,
      parsed_title: t.title,
      size: t.sizeBytes || 1073741824
    }))
    return sendJson(res, 200, rows)
  }
  return sendJson(res, 404, { error: 'not found' })
}

function handleNyaa(state, url, res) {
  state.counts.nyaa += 1
  state.counts.totalExternalIndexers += 1
  const query = url.searchParams.get('q') || ''
  const matches = state.torrents.filter(
    (t) =>
      t.infoHash &&
      matchTorrent(t, { source: 'nyaa', imdbId: '', season: null, episode: null, query })
  )
  const itemsXml = matches
    .map((item) =>
      [
        '<item>',
        `<title>${xmlEscape(item.title)}</title>`,
        `<nyaa:infoHash>${xmlEscape(item.infoHash)}</nyaa:infoHash>`,
        `<nyaa:seeders>${item.seeders || 8}</nyaa:seeders>`,
        `<nyaa:size>${formatGiB(item.sizeBytes || 1073741824)}</nyaa:size>`,
        '</item>'
      ].join('')
    )
    .join('')
  const rss = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:nyaa="https://nyaa.si/xmlns/nyaa"><channel>${itemsXml}</channel></rss>`
  return sendText(res, 200, rss, 'application/xml; charset=utf-8')
}

async function handleRd(state, req, pathname, baseUrl, res) {
  state.counts.rd += 1
  if (!checkBearer(req, state.rdToken)) return sendJson(res, 401, { error: 'bad_token' })
  if (req.method === 'GET' && pathname === '/rd/user') {
    return sendJson(res, 200, { username: 'mock-rd-user', type: 'premium' })
  }
  if (req.method === 'POST' && pathname === '/rd/torrents/addMagnet') {
    const raw = await readBody(req)
    const magnet = new URLSearchParams(raw).get('magnet') || ''
    const infoHash = extractHashFromMagnet(magnet)
    const id = `rd-${++state.seq}`
    const cached = isEntryCached(state.debridCached, infoHash, 'rd')
    state.rdTorrents.set(id, { id, infoHash, cached, files: resolveDebridFiles(state, infoHash) })
    return sendJson(res, 201, { id, uri: `${baseUrl}/rd/torrents/info/${id}` })
  }
  const infoMatch = /^\/rd\/torrents\/info\/([^/]+)$/.exec(pathname)
  if (req.method === 'GET' && infoMatch) {
    const rec = state.rdTorrents.get(decodeURIComponent(infoMatch[1]))
    if (!rec) return sendJson(res, 404, { error: 'unknown_torrent' })
    return sendJson(res, 200, {
      id: rec.id,
      status: rec.cached ? 'downloaded' : 'queued',
      files: rec.files,
      links: rec.cached ? [`${baseUrl}/cdn/${rec.infoHash || rec.id}`] : []
    })
  }
  const selMatch = /^\/rd\/torrents\/selectFiles\/([^/]+)$/.exec(pathname)
  if (req.method === 'POST' && selMatch) {
    await readBody(req)
    if (!state.rdTorrents.has(decodeURIComponent(selMatch[1])))
      return sendJson(res, 404, { error: 'unknown_torrent' })
    res.writeHead(204)
    res.end()
    return
  }
  if (req.method === 'POST' && pathname === '/rd/unrestrict/link') {
    const raw = await readBody(req)
    const link = new URLSearchParams(raw).get('link') || `${baseUrl}/cdn/default.mkv`
    let pathKey = '/cdn/default.mkv'
    try {
      pathKey = new URL(link).pathname
    } catch {
      pathKey = '/cdn/default.mkv'
    }
    const cdn = state.cdnFiles.get(pathKey)
    const hash = pathKey.replace(/^\/cdn\//, '')
    const tMatch = state.torrents.find((t) => String(t.infoHash || '').toLowerCase() === hash)
    return sendJson(res, 200, {
      download: link,
      filename: tMatch?.filename || `${tMatch?.title || hash || 'video'}.mkv`,
      filesize: cdn ? cdn.buf.length : tMatch?.sizeBytes || 1048576
    })
  }
  return sendJson(res, 404, { error: 'not found' })
}

async function handleTb(state, req, url, baseUrl, res) {
  const pathname = url.pathname
  state.counts.tb += 1
  if (!checkBearer(req, state.tbToken)) return sendJson(res, 401, { detail: 'bad_token' })
  if (req.method === 'GET' && pathname === '/tb/user/me') {
    return sendJson(res, 200, { success: true, data: { email: 'mock-tb@peartube.test' } })
  }
  if (req.method === 'GET' && pathname === '/tb/torrents/checkcached') {
    const hashes = (url.searchParams.get('hash') || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
    const data = {}
    for (const h of hashes) {
      if (isEntryCached(state.debridCached, h, 'tb')) data[h] = { name: 'cached' }
    }
    return sendJson(res, 200, { success: true, data })
  }
  if (req.method === 'POST' && pathname === '/tb/torrents/createtorrent') {
    const raw = await readBody(req)
    const magnet = new URLSearchParams(raw).get('magnet') || ''
    const infoHash = extractHashFromMagnet(magnet)
    const torrentId = ++state.seq
    const cached = isEntryCached(state.debridCached, infoHash, 'tb')
    state.tbTorrents.set(String(torrentId), {
      id: torrentId,
      infoHash,
      cached,
      files: resolveDebridFiles(state, infoHash)
    })
    return sendJson(res, 200, { success: true, data: { torrent_id: torrentId } })
  }
  if (req.method === 'GET' && pathname === '/tb/torrents/mylist') {
    const tid = url.searchParams.get('id') || ''
    const rec = state.tbTorrents.get(String(tid))
    if (!rec) return sendJson(res, 404, { success: false, detail: 'not_found' })
    return sendJson(res, 200, {
      success: true,
      data: {
        id: rec.id,
        name: rec.files[0]?.name || 'video.mkv',
        download_state: rec.cached ? 'cached' : 'queued',
        download_present: rec.cached,
        download_finished: rec.cached,
        files: rec.files
      }
    })
  }
  if (req.method === 'GET' && pathname === '/tb/torrents/requestdl') {
    const tid = url.searchParams.get('torrent_id') || ''
    const rec = state.tbTorrents.get(String(tid))
    if (!rec) return sendJson(res, 404, { success: false, detail: 'not_found' })
    if (!rec.cached) return sendJson(res, 404, { success: false, detail: 'torrent_not_cached' })
    const key = rec.infoHash || String(rec.id)
    return sendJson(res, 200, { success: true, data: `${baseUrl}/cdn/${key}` })
  }
  return sendJson(res, 404, { detail: 'not found' })
}

function handleCdn(state, req, pathname, res) {
  state.counts.cdn += 1
  const entry = state.cdnFiles.get(pathname)
  if (!entry) return sendText(res, 404, 'Not Found')
  const { buf, contentType } = entry
  const total = buf.length
  const rangeHdr = req.headers.range
  if (rangeHdr) {
    const parsed = parseByteRange(rangeHdr, total)
    if (!parsed) {
      res.writeHead(416, { 'content-range': `bytes */${total}`, 'accept-ranges': 'bytes' })
      res.end()
      return
    }
    const len = parsed.end - parsed.start + 1
    res.writeHead(206, {
      'content-type': contentType,
      'content-length': len,
      'content-range': `bytes ${parsed.start}-${parsed.end}/${total}`,
      'accept-ranges': 'bytes'
    })
    if (req.method === 'HEAD') res.end()
    else res.end(buf.subarray(parsed.start, parsed.end + 1))
    return
  }
  res.writeHead(200, {
    'content-type': contentType,
    'content-length': total,
    'accept-ranges': 'bytes'
  })
  if (req.method === 'HEAD') res.end()
  else res.end(buf)
}

export async function startMockEcosystem(opts = {}) {
  const counts = {
    cinemeta: 0,
    stremio: 0,
    torznab: 0,
    newznab: 0,
    nzb: 0,
    zilean: 0,
    nyaa: 0,
    rd: 0,
    tb: 0,
    cdn: 0,
    totalExternalIndexers: 0
  }

  const state = {
    counts,
    seq: 0,
    rdToken: opts.rdToken || '',
    tbToken: opts.tbToken || '',
    torrentsExplicitlySet: Array.isArray(opts.torrents),
    torrents: Array.isArray(opts.torrents) ? [...opts.torrents] : [],
    debridCached: new Map(),
    cdnFiles: new Map(),
    rdTorrents: new Map(),
    tbTorrents: new Map(),
    catalogMetas: Array.isArray(opts.catalogMetas)
      ? [...opts.catalogMetas]
      : [
          {
            id: 'tt0133093',
            type: 'movie',
            name: 'The Matrix',
            releaseInfo: '1999',
            imdbRating: '8.7',
            genres: ['Action', 'Sci-Fi'],
            poster: DEFAULT_POSTER_DATA_URL,
            background: DEFAULT_POSTER_DATA_URL
          },
          {
            id: 'tt0903747',
            type: 'series',
            name: 'Breaking Bad',
            releaseInfo: '2008-2013',
            imdbRating: '9.5',
            genres: ['Crime', 'Drama'],
            poster: DEFAULT_POSTER_DATA_URL,
            background: DEFAULT_POSTER_DATA_URL,
            videos: [
              {
                season: 1,
                episode: 1,
                number: 1,
                name: 'Pilot',
                released: '2008-01-20T00:00:00.000Z'
              }
            ]
          }
        ]
  }

  const setDebridCached = (mapOrObj) => {
    state.debridCached.clear()
    if (!mapOrObj) return
    const entries = mapOrObj instanceof Map ? mapOrObj.entries() : Object.entries(mapOrObj)
    for (const [k, v] of entries) state.debridCached.set(String(k).toLowerCase(), v)
  }
  if (opts.debridCached) setDebridCached(opts.debridCached)

  let baseUrl = ''
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', baseUrl || 'http://127.0.0.1')
    const pathname = url.pathname
    try {
      if (pathname.startsWith('/cinemeta/')) return handleCinemeta(state, pathname, res)
      if (pathname.startsWith('/stremio/')) return handleStremio(state, pathname, res)
      if (pathname === '/torznab') return handleTorznab(state, url, res)
      if (pathname === '/newznab') return handleNewznab(state, url, baseUrl, res)
      if (pathname.startsWith('/nzb/')) return handleNzb(state, pathname, res)
      if (pathname.startsWith('/zilean/')) return handleZilean(state, pathname, url, res)
      if (pathname.startsWith('/nyaa')) return handleNyaa(state, url, res)
      if (pathname.startsWith('/rd/')) return await handleRd(state, req, pathname, baseUrl, res)
      if (pathname.startsWith('/tb/')) return await handleTb(state, req, url, baseUrl, res)
      if (pathname.startsWith('/cdn/')) return handleCdn(state, req, pathname, res)
      return sendJson(res, 404, { error: 'not found' })
    } catch (err) {
      return sendJson(res, 500, { error: err.message })
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      baseUrl = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })

  return {
    baseUrl,
    counts,
    resetCounts() {
      for (const k of Object.keys(counts)) counts[k] = 0
    },
    setTorrents(list) {
      state.torrentsExplicitlySet = true
      state.torrents = Array.isArray(list) ? [...list] : []
    },
    setDebridCached,
    registerCdnFile(path, buf, contentType = 'application/octet-stream') {
      const key = path.startsWith('/cdn/') ? path : `/cdn/${path.replace(/^\/+/, '')}`
      const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
      state.cdnFiles.set(key, { buf: data, contentType })
      return `${baseUrl}${key}`
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }
}
