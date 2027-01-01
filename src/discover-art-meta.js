// Discovery art & metadata helpers: P2P-first album art cascade (Cover Art Archive,
// Deezer, iTunes, MusicBrainz), spelling correction (Google Suggest), actor headshot
// (Wikipedia REST), creator typeahead (reusing YouTube InnerTube), and track album meta.
import { safeJson } from './discover-feeds.js'
import { resolveYoutubeChannelIdInnerTube, searchYoutubeInnerTube } from './discover-channels.js'
import { BROWSER_UA } from './external/http-client.js'
import { logger } from '#logger'

const ALLOWED_IMAGE_HOSTS = [
  'mzstatic.com',
  'dzcdn.net',
  'deezer.com',
  'coverartarchive.org',
  'archive.org',
  'googleusercontent.com',
  'ytimg.com',
  'ggpht.com',
  'upload.wikimedia.org',
  'metahub.space'
]
const HEX32_RE = /^[0-9a-f]{32}$/i
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COMP_RE =
  /\b(greatest hits|best of|anthology|essential|collection|karaoke|tribute|lullaby|soundtrack|now that's what i call|top \d+|hits of|various artists)\b/i
const EDITION_RE =
  /\s*[[(](?:[^)\]]*\b(?:deluxe|expanded|remaster(?:ed)?|anniversary|special|bonus|edition|version|explicit|clean|single|ep|mono|stereo|live|super deluxe|collector'?s?)\b[^)\]]*)[\])]\s*$/i
const HANDLE_RE = /^@?[A-Za-z0-9._-]{2,40}$/
const WIKI_UA = 'ActorMetadata/1.0 (https://github.com/ayooooo123)'

export function normalizeHttpsUrl(raw) {
  let s = String(raw || '').trim()
  if (!s) return ''
  if (s.startsWith('//')) s = `https:${s}`
  else if (s.startsWith('http://')) s = `https://${s.slice(7)}`
  return /^https:\/\//i.test(s) ? s : ''
}

export function isAllowedImageUrl(rawUrl, allowHosts = ALLOWED_IMAGE_HOSTS) {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    const h = u.hostname.toLowerCase()
    return allowHosts.some((suf) => h === suf || h.endsWith(`.${suf}`))
  } catch {
    return false
  }
}

export function primaryArtist(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const lower = s.toLowerCase()
  let cut = s.length
  for (const sep of [',', ' & ', ' feat. ', ' feat ', ' ft. ', ' ft ', ' featuring ', ' with ']) {
    const idx = lower.indexOf(sep)
    if (idx > 0 && idx < cut) cut = idx
  }
  return s.slice(0, cut).trim()
}

export function stripAlbumEditionTags(raw) {
  let s = String(raw || '').trim()
  for (let i = 0; i < 3; i++) {
    const next = s.replace(EDITION_RE, '').trim()
    if (next === s) break
    s = next
  }
  return s
}

export const foldArtText = (raw) =>
  String(raw || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]+/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export const upsizeItunesArt = (raw) =>
  normalizeHttpsUrl(raw)
    .replace('/100x100bb', '/600x600bb')
    .replace('/60x60bb', '/600x600bb')

export function normalizeMbUuid(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^mb:/i, '')
    .toLowerCase()
  if (UUID_RE.test(clean)) return { hex32: clean.replace(/-/g, ''), hyphenated: clean }
  if (HEX32_RE.test(clean)) {
    const h = `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`
    return { hex32: clean, hyphenated: h }
  }
  return null
}

function findMbPair(mbid, releaseKeys = []) {
  const direct = normalizeMbUuid(mbid)
  if (direct) return direct
  for (const rk of Array.isArray(releaseKeys) ? releaseKeys : []) {
    const hit = normalizeMbUuid(rk)
    if (hit) return hit
  }
  return null
}

function parseYear(raw) {
  const m = /\b(19\d\d|20\d\d)\b/.exec(String(raw || ''))
  return m ? Number(m[1]) : null
}

function scoreAlbumMatch(candArtist, candAlbum, targetArtist, targetAlbum, { targetYear, candYear } = {}) {
  const ca = foldArtText(candArtist)
  const cb = foldArtText(candAlbum)
  const ta = foldArtText(targetArtist)
  const tb = foldArtText(targetAlbum)
  if (!cb) return -100
  let score = 0
  if (tb) {
    if (cb === tb) score += 60
    else if (cb.includes(tb) || tb.includes(cb)) score += 35
    else return -50
  }
  if (ta) {
    if (ca === ta) score += 45
    else if (ca.includes(ta) || ta.includes(ca)) score += 25
    else score -= 35
  }
  if (COMP_RE.test(candAlbum) && !COMP_RE.test(targetAlbum)) score -= 30
  if (targetYear && candYear) {
    const diff = Math.abs(targetYear - candYear)
    if (diff === 0) score += 15
    else if (diff <= 1) score += 8
    else if (diff >= 10) score -= 12
  }
  return score
}

function pickBestItunesArt(data, artist, album, { isAlbum, targetYear }) {
  const rows = Array.isArray(data?.results) ? data.results : []
  let best = null
  for (const r of rows) {
    const art = upsizeItunesArt(r?.artworkUrl100 || r?.artworkUrl60)
    if (!art || !isAllowedImageUrl(art)) continue
    const title = isAlbum ? r?.collectionName : r?.collectionName || r?.trackName
    const score = scoreAlbumMatch(r?.artistName, title, artist, album, {
      targetYear,
      candYear: parseYear(r?.releaseDate)
    })
    if (score >= 30 && (!best || score > best.score)) best = { score, art }
  }
  return best?.art || null
}

function pickBestDeezerArt(data, artist, album, { isAlbum }) {
  const rows = Array.isArray(data?.data) ? data.data : []
  let best = null
  for (const r of rows) {
    const rawArt = isAlbum
      ? r?.cover_big || r?.cover_xl || r?.cover_medium
      : r?.album?.cover_big || r?.album?.cover_xl || r?.album?.cover_medium
    const art = normalizeHttpsUrl(rawArt)
    if (!art || !isAllowedImageUrl(art)) continue
    const title = isAlbum ? r?.title : r?.album?.title || r?.title
    const score = scoreAlbumMatch(r?.artist?.name, title, artist, album)
    if (score >= 30 && (!best || score > best.score)) best = { score, art }
  }
  return best?.art || null
}

function levenshtein(a, b) {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]
      prev[j] =
        a[i - 1] === b[j - 1] ? diag : 1 + Math.min(prev[j], prev[j - 1], diag)
      diag = tmp
    }
  }
  return prev[b.length]
}

export function isSpellingCorrection(rawQuery, candidate) {
  const q = foldArtText(rawQuery)
  const c = foldArtText(candidate)
  if (!q || !c || q === c) return false
  if (c.startsWith(`${q} `) || q.startsWith(`${c} `)) return false
  const qw = q.split(' ')
  const cw = c.split(' ')
  if (Math.abs(qw.length - cw.length) > 1) return false
  if (Math.abs(q.length - c.length) > 3) return false
  const dist = levenshtein(q, c)
  const maxDist = Math.max(1, Math.min(3, Math.floor(q.length / 4) + 1))
  return dist > 0 && dist <= maxDist
}

export function createDiscoverArtMeta({
  fetchBytes,
  registerThumb = () => '',
  itunesBase = 'https://itunes.apple.com',
  deezerBase = 'https://api.deezer.com',
  musicbrainzBase = 'https://musicbrainz.org',
  suggestBase = 'https://suggestqueries.google.com',
  wikipediaBase = 'https://en.wikipedia.org',
  youtubeSiteBase = 'https://www.youtube.com',
  now = () => Date.now()
}) {
  const creatorCache = new Map()
  const artCache = new Map()

  async function fetchJson(url, headers = {}, timeoutMs = 6000) {
    if (typeof fetchBytes !== 'function') return null
    try {
      const res = await fetchBytes(url, {
        timeoutMs,
        maxBytes: 2 * 1024 * 1024,
        headers: { accept: 'application/json', 'user-agent': BROWSER_UA, ...headers }
      })
      if (!res || res.status < 200 || res.status >= 300) return null
      return safeJson(res.body)
    } catch (err) {
      logger.debug('discover-art-meta fetchJson failed:', err?.message || err)
      return null
    }
  }

  async function resolveAlbumArt(
    { artist = '', album = '', year = '', mbid = '', dzAlbum = '', releaseKeys = [] } = {},
    { meta = null, clearnetBlocked = false } = {}
  ) {
    const cleanArtist = primaryArtist(artist)
    const cleanAlbum = stripAlbumEditionTags(album) || String(album || '').trim()
    const term = [cleanArtist, cleanAlbum].filter(Boolean).join(' ')
    const mbPair = findMbPair(mbid, releaseKeys)
    const coverUrls = []
    let thumbHash = null
    const logErr = (label, fb) => (err) => {
      logger.debug(`${label}:`, err?.message || err)
      return fb
    }

    if (meta) {
      if (mbPair && meta.getCard) {
        const card = await meta.getCard(`mb:${mbPair.hex32}`).catch(logErr('album-art getCard', null))
        if (card?.thumbHash?.byteLength) thumbHash = card.thumbHash.toString('base64')
        if (card?.posterHash) coverUrls.push(`/v1/art/${card.posterHash}`)
      }
      if (!coverUrls.length && term.length >= 2 && meta.searchIndex) {
        const hits = await meta
          .searchIndex('album', term, { limit: 6 })
          .catch(logErr('album-art searchIndex', []))
        const ta = foldArtText(cleanArtist)
        const tb = foldArtText(cleanAlbum)
        for (const h of Array.isArray(hits) ? hits : []) {
          const ft = foldArtText(h?.title)
          const fs = foldArtText(h?.subtitle)
          const albOk = !tb || ft === tb || ft.includes(tb) || tb.includes(ft)
          const artOk = !ta || !fs || fs.includes(ta) || ta.includes(fs)
          if (!albOk || !artOk) continue
          if (!thumbHash && h?.thumbHash?.byteLength) thumbHash = h.thumbHash.toString('base64')
          if (h?.posterHash) {
            coverUrls.push(`/v1/art/${h.posterHash}`)
            break
          }
        }
      }
      if (coverUrls.length) return { coverUrls, artUrl: coverUrls[0], thumbHash, source: 'p2p' }
    }

    if (clearnetBlocked) return { coverUrls: [], artUrl: null, thumbHash, source: 'p2p-only' }

    const cacheKey = `${cleanArtist.toLowerCase()}|${cleanAlbum.toLowerCase()}|${year}|${mbPair?.hex32 || ''}|${dzAlbum}`
    const hit = artCache.get(cacheKey)
    if (hit && now() - hit.at < 30 * 60_000) return hit.value

    if (mbPair) {
      coverUrls.push(`https://coverartarchive.org/release/${mbPair.hyphenated}/front-500`)
      coverUrls.push(`https://coverartarchive.org/release-group/${mbPair.hyphenated}/front-500`)
    }
    const cleanDz = String(dzAlbum || '').trim()
    if (/^\d{1,15}$/.test(cleanDz)) {
      const dz = await fetchJson(`${deezerBase.replace(/\/+$/, '')}/album/${cleanDz}`)
      const art = normalizeHttpsUrl(dz?.cover_big || dz?.cover_xl || dz?.cover_medium)
      if (art && isAllowedImageUrl(art)) coverUrls.unshift(art)
    }

    const targetYear = parseYear(year)
    if (!coverUrls.length && term.length >= 2) {
      const enc = encodeURIComponent(term)
      const itB = itunesBase.replace(/\/+$/, '')
      const dzB = deezerBase.replace(/\/+$/, '')
      const probes = [
        [`${itB}/search?term=${enc}&media=music&entity=album&limit=8`, (d) => pickBestItunesArt(d, cleanArtist, cleanAlbum, { isAlbum: true, targetYear })],
        [`${itB}/search?term=${enc}&media=music&entity=song&limit=6`, (d) => pickBestItunesArt(d, cleanArtist, cleanAlbum, { isAlbum: false, targetYear })],
        [`${dzB}/search/album?q=${enc}&limit=6`, (d) => pickBestDeezerArt(d, cleanArtist, cleanAlbum, { isAlbum: true })],
        [`${dzB}/search/track?q=${enc}&limit=6`, (d) => pickBestDeezerArt(d, cleanArtist, cleanAlbum, { isAlbum: false })]
      ]
      for (const [url, pick] of probes) {
        const art = pick(await fetchJson(url))
        if (art) {
          coverUrls.push(art)
          break
        }
      }
      if (!coverUrls.length && cleanAlbum) {
        const mbq = cleanArtist
          ? `releasegroup:"${cleanAlbum}" AND artist:"${cleanArtist}"`
          : `releasegroup:"${cleanAlbum}"`
        const mb = await fetchJson(
          `${musicbrainzBase.replace(/\/+$/, '')}/ws/2/release-group/?query=${encodeURIComponent(mbq)}&fmt=json&limit=5`,
          { 'user-agent': WIKI_UA }
        )
        const ta = foldArtText(cleanArtist)
        const tb = foldArtText(cleanAlbum)
        for (const rg of Array.isArray(mb?.['release-groups']) ? mb['release-groups'] : []) {
          if (Number(rg?.score) < 70 || !UUID_RE.test(String(rg?.id || ''))) continue
          const rt = foldArtText(rg?.title)
          if (tb && rt !== tb && !rt.includes(tb) && !tb.includes(rt)) continue
          const ra = foldArtText(rg?.['artist-credit']?.[0]?.name)
          if (ta && ra && ra !== ta && !ra.includes(ta) && !ta.includes(ra)) continue
          coverUrls.push(`https://coverartarchive.org/release-group/${rg.id}/front-500`)
          break
        }
      }
    }

    const value = { coverUrls, artUrl: coverUrls[0] || null, thumbHash, source: coverUrls.length ? 'clearnet' : 'none' }
    if (artCache.size > 256) artCache.clear()
    artCache.set(cacheKey, { at: now(), value })
    return value
  }

  async function fetchSpellingCorrection(rawQuery, { clearnetBlocked = false } = {}) {
    const query = String(rawQuery || '').trim()
    if (clearnetBlocked || query.length < 4 || query.length > 80 || query.startsWith('@') || query.includes('://')) {
      return { query, corrected: null, suggestions: [] }
    }
    const data = await fetchJson(
      `${suggestBase.replace(/\/+$/, '')}/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(query)}`,
      {},
      2500
    )
    const suggestions = Array.isArray(data?.[1]) ? data[1].map((s) => String(s || '').trim()).filter(Boolean) : []
    const corrected = suggestions.slice(0, 4).find((cand) => isSpellingCorrection(query, cand)) || null
    return { query, corrected, suggestions: suggestions.slice(0, 8) }
  }

  async function fetchActorHeadshot(rawName, { clearnetBlocked = false } = {}) {
    const name = String(rawName || '').trim()
    if (clearnetBlocked || !name || name.length > 100) return { name, url: null }
    const slug = encodeURIComponent(name.replace(/\s+/g, '_'))
    const data = await fetchJson(
      `${wikipediaBase.replace(/\/+$/, '')}/api/rest_v1/page/summary/${slug}`,
      { 'api-user-agent': WIKI_UA, 'user-agent': WIKI_UA },
      4000
    )
    const thumb = normalizeHttpsUrl(data?.thumbnail?.source)
    const url = thumb && isAllowedImageUrl(thumb, ['upload.wikimedia.org']) ? thumb : null
    return { name, url }
  }

  async function searchCreatorsTypeahead(
    { q = '', limit = 8 } = {},
    { clearnetBlocked = false } = {}
  ) {
    const trimmed = String(q || '').trim()
    const cap = Math.max(1, Math.min(12, Math.trunc(Number(limit)) || 8))
    if (clearnetBlocked || trimmed.length < 2 || /^(?:https?|peartube):\/\//i.test(trimmed)) {
      return { results: [] }
    }
    const key = `${trimmed.toLowerCase()}:${cap}`
    const cached = creatorCache.get(key)
    if (cached && now() - cached.at < 120_000) return { results: cached.results }

    const searchRes = await searchYoutubeInnerTube(trimmed, fetchBytes, registerThumb, {
      limit: cap,
      apiBase: youtubeSiteBase
    }).catch((err) => {
      logger.debug('creator typeahead searchYoutubeInnerTube failed:', err?.message || err)
      return { creators: [] }
    })

    const out = []
    const seen = new Set()
    const pushCreator = (c) => {
      if (!c) return
      const dk = (c.handle || c.id || c.url || c.name || '').toLowerCase()
      if (!dk || seen.has(dk)) return
      seen.add(dk)
      out.push({
        id: c.id || '',
        source: c.source || 'youtube',
        name: c.name || c.handle || '',
        handle: c.handle || '',
        subtitle: c.subscriberText || c.handle || '',
        subscribers: c.subscriberText || '',
        url: c.url || '',
        avatarUrl: c.avatar || '',
        verified: Boolean(c.verified)
      })
    }

    if (HANDLE_RE.test(trimmed)) {
      const cleanHandle = trimmed.startsWith('@') ? trimmed : `@${trimmed}`
      const cid = await resolveYoutubeChannelIdInnerTube(cleanHandle, fetchBytes, {
        apiBase: youtubeSiteBase
      }).catch((err) => {
        logger.debug('creator typeahead handle resolve skipped:', err?.message || err)
        return ''
      })
      if (cid) {
        const match = (searchRes.creators || []).find((c) => c.channelId === cid)
        if (match) pushCreator(match)
        else {
          pushCreator({
            id: `youtube:${cid}`,
            source: 'youtube',
            name: cleanHandle,
            handle: cleanHandle,
            url: `${youtubeSiteBase.replace(/\/+$/, '')}/channel/${cid}`,
            avatar: ''
          })
        }
      }
    }
    for (const c of searchRes.creators || []) {
      pushCreator(c)
      if (out.length >= cap) break
    }
    if (out.length) {
      if (creatorCache.size > 64) creatorCache.clear()
      creatorCache.set(key, { at: now(), results: out })
    }
    return { results: out }
  }

  async function resolveTrackAlbumMeta(
    { artist = '', title = '', albumBrowseId = '' } = {},
    { meta = null, clearnetBlocked = false } = {}
  ) {
    const cleanArtist = primaryArtist(artist)
    const cleanTitle = String(title || '').trim()
    if (!cleanTitle) return null
    if (meta?.searchIndex) {
      const q = [cleanArtist, cleanTitle].filter(Boolean).join(' ')
      const hits = await meta.searchIndex('album', q, { limit: 4 }).catch((err) => {
        logger.debug('track-meta p2p search failed:', err?.message || err)
        return []
      })
      const hit = Array.isArray(hits) ? hits.find((h) => h?.title) : null
      if (hit) {
        return {
          album: hit.title,
          albumBrowseId: albumBrowseId || hit.id || '',
          artist: hit.subtitle || cleanArtist,
          year: hit.year ? String(hit.year) : '',
          artUrl: hit.posterHash ? `/v1/art/${hit.posterHash}` : '',
          trackNumber: null,
          mbid: hit.id?.startsWith('mb:') ? hit.id.slice(3) : '',
          dzAlbum: ''
        }
      }
    }
    if (clearnetBlocked) return null

    const term = [cleanArtist, cleanTitle].filter(Boolean).join(' ')
    const enc = encodeURIComponent(term)
    const dz = await fetchJson(`${deezerBase.replace(/\/+$/, '')}/search/track?q=${enc}&limit=6`)
    const ta = foldArtText(cleanArtist)
    const tt = foldArtText(cleanTitle)
    for (const row of Array.isArray(dz?.data) ? dz.data : []) {
      const rt = foldArtText(row?.title)
      const ra = foldArtText(row?.artist?.name)
      const titleOk = rt === tt || rt.includes(tt) || tt.includes(rt)
      const artOk = !ta || ra === ta || ra.includes(ta) || ta.includes(ra)
      if (!titleOk || !artOk || !row?.album?.title) continue
      return {
        album: String(row.album.title).trim(),
        albumBrowseId: albumBrowseId || '',
        artist: String(row.artist?.name || cleanArtist).trim(),
        year: '',
        artUrl: normalizeHttpsUrl(row.album.cover_big || row.album.cover_xl || row.album.cover_medium),
        trackNumber: null,
        mbid: '',
        dzAlbum: row.album.id ? String(row.album.id) : ''
      }
    }

    const it = await fetchJson(
      `${itunesBase.replace(/\/+$/, '')}/search?term=${enc}&media=music&entity=song&limit=8`
    )
    for (const row of Array.isArray(it?.results) ? it.results : []) {
      const rt = foldArtText(row?.trackName)
      const ra = foldArtText(row?.artistName)
      if ((rt === tt || rt.includes(tt)) && (!ta || ra.includes(ta) || ta.includes(ra)) && row?.collectionName) {
        return {
          album: String(row.collectionName).trim(),
          albumBrowseId: albumBrowseId || '',
          artist: String(row.artistName || cleanArtist).trim(),
          year: parseYear(row.releaseDate) ? String(parseYear(row.releaseDate)) : '',
          artUrl: upsizeItunesArt(row.artworkUrl100 || row.artworkUrl60),
          trackNumber: Number.isInteger(row.trackNumber) ? row.trackNumber : null,
          mbid: '',
          dzAlbum: ''
        }
      }
    }
    return null
  }

  return {
    resolveAlbumArt,
    fetchSpellingCorrection,
    fetchActorHeadshot,
    searchCreatorsTypeahead,
    resolveTrackAlbumMeta
  }
}
