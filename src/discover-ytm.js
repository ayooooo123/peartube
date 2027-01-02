// Music discovery, YouTube Music InnerTube (search, artist, album, radio), audio
// stream resolution, and iTunes/Deezer music catalog fallback.
import { safeJson, textRuns } from './discover-feeds.js'
import { searchYoutubeInnerTube } from './discover-channels.js'
import { primaryArtist } from './discover-art-meta.js'
import {
  VIDEO_ID_RE,
  assembleMusicBuckets,
  bestYtmThumb,
  parseDeezerTrackRows,
  parseItunesTrackRows,
  parseResponsiveSong,
  parseYtmAlbumPage,
  parseYtmArtistPage,
  parseYtmRadioNext,
  parseYtmSearch,
  walkNodes
} from './discover-ytm-parse.js'
import { BROWSER_UA } from './external/http-client.js'
import { logger } from '#logger'

const YTM_CLIENT = {
  clientName: 'WEB_REMIX',
  clientVersion: '1.20260101.01.00',
  hl: 'en',
  gl: 'US'
}
const YTM_SONGS_PARAMS = 'EgWKAQIIAWoMEAMQBBAJEAoQBRAV'
const YTM_ARTISTS_PARAMS = 'EgWKAQIgAWoMEAMQBBAJEAoQBRAV'

const MOOD_SEEDS = {
  jazz: ['Miles Davis', 'John Coltrane', 'Bill Evans', 'Herbie Hancock', 'Kamasi Washington'],
  electronic: ['Aphex Twin', 'Boards of Canada', 'Four Tet', 'Floating Points', 'Daft Punk'],
  indie: ['Radiohead', 'Tame Impala', 'Beach House', 'Khruangbin', 'Bon Iver'],
  hiphop: ['MF DOOM', 'Nujabes', 'J Dilla', 'Kendrick Lamar', 'A Tribe Called Quest'],
  ambient: ['Brian Eno', 'Nils Frahm', 'Max Richter', 'Ryuichi Sakamoto', 'Stars of the Lid'],
  soul: ['Marvin Gaye', 'Erykah Badu', "D'Angelo", 'Sade', 'Anderson .Paak'],
  rock: ['Pink Floyd', 'Fleetwood Mac', 'Talking Heads', 'King Crimson', 'The Smiths'],
  featured: ['Radiohead', 'Miles Davis', 'Daft Punk', 'Khruangbin', 'Bonobo']
}

const emptyAudioReply = (videoId, watchUrl, source, error, networkBlocked = false) => ({
  streamUrl: '',
  videoId,
  durationMs: 0,
  userAgent: BROWSER_UA,
  watchUrl,
  source,
  isHls: false,
  contentType: '',
  contentLength: 0,
  error,
  networkBlocked
})

export function createDiscoverMusic({
  fetchBytes,
  watchVideo = null,
  youtubeSiteBase = 'https://www.youtube.com',
  ytmBase = 'https://music.youtube.com',
  itunesBase = 'https://itunes.apple.com',
  deezerBase = 'https://api.deezer.com',
  now = () => Date.now()
}) {
  const musicCache = new Map()

  async function ytmPost(endpoint, payload, timeoutMs = 8000) {
    if (typeof fetchBytes !== 'function') return null
    try {
      const res = await fetchBytes(
        `${ytmBase.replace(/\/+$/, '')}/youtubei/v1/${endpoint}?prettyPrint=false`,
        {
          method: 'POST',
          body: JSON.stringify({ ...payload, context: { client: YTM_CLIENT } }),
          timeoutMs,
          maxBytes: 4 * 1024 * 1024,
          headers: {
            'content-type': 'application/json',
            'user-agent': BROWSER_UA,
            origin: 'https://music.youtube.com',
            referer: 'https://music.youtube.com/'
          }
        }
      )
      return res && res.status >= 200 && res.status < 300 ? safeJson(res.body) : null
    } catch (err) {
      logger.debug(`ytmPost(${endpoint}) failed:`, err?.message || err)
      return null
    }
  }

  async function getJson(url, timeoutMs = 6000) {
    if (typeof fetchBytes !== 'function') return null
    try {
      const res = await fetchBytes(url, {
        timeoutMs,
        maxBytes: 4 * 1024 * 1024,
        headers: { accept: 'application/json', 'user-agent': BROWSER_UA }
      })
      return res && res.status >= 200 && res.status < 300 ? safeJson(res.body) : null
    } catch (err) {
      logger.debug('discover-ytm getJson failed:', err?.message || err)
      return null
    }
  }

  async function fetchItunesOrDeezer(term, { artistTerm = false, limit = 10 } = {}) {
    const enc = encodeURIComponent(term)
    const attr = artistTerm ? '&attribute=artistTerm' : ''
    const it = await getJson(
      `${itunesBase.replace(/\/+$/, '')}/search?term=${enc}&media=music&entity=song${attr}&limit=${limit}`
    )
    const itRows = parseItunesTrackRows(it)
    if (itRows.length) return { rows: itRows, source: 'itunes' }
    const dz = await getJson(
      `${deezerBase.replace(/\/+$/, '')}/search/track?q=${enc}&limit=${limit}`
    )
    return { rows: parseDeezerTrackRows(dz), source: 'deezer' }
  }

  async function p2pMusicDiscover(meta, mood, query) {
    const artists = []
    const seenA = new Set()
    const albums = []
    const seenAl = new Set()
    const addCard = (title, artist, year, posterHash, genre = 'Music') => {
      if (!title) return
      const artUrl = posterHash ? `/v1/art/${posterHash}` : ''
      const alKey = `${artist.toLowerCase()}::${title.toLowerCase()}`
      if (!seenAl.has(alKey)) {
        seenAl.add(alKey)
        albums.push({
          browseId: '',
          title,
          artist,
          year: year ? String(year) : '',
          subtitle: artist,
          artUrl
        })
      }
      if (artist && !seenA.has(artist.toLowerCase())) {
        seenA.add(artist.toLowerCase())
        artists.push({ browseId: '', name: artist, genre, subscribers: '', artUrl })
      }
    }
    const logErr = (label, fb) => (err) => {
      logger.debug(`${label}:`, err?.message || err)
      return fb
    }
    if (query && meta.searchIndex) {
      const [albHits, artHits] = await Promise.all([
        meta.searchIndex('album', query, { limit: 16 }).catch(logErr('p2p album search', [])),
        meta.searchIndex('artist', query, { limit: 8 }).catch(logErr('p2p artist search', []))
      ])
      for (const h of Array.isArray(albHits) ? albHits : []) {
        addCard(h.title, String(h.subtitle || '').trim(), h.year, h.posterHash, 'P2P Catalog')
      }
      for (const h of Array.isArray(artHits) ? artHits : []) {
        const name = String(h.title || '').trim()
        if (name && !seenA.has(name.toLowerCase())) {
          seenA.add(name.toLowerCase())
          artists.push({
            browseId: h.id || '',
            name,
            genre: h.subtitle || 'P2P Catalog',
            subscribers: '',
            artUrl: h.posterHash ? `/v1/art/${h.posterHash}` : ''
          })
        }
      }
    } else if (meta.getList) {
      let list = await meta.getList('album', mood).catch(logErr('p2p music list', null))
      if (!list?.cards?.length && mood !== 'featured') {
        list = await meta.getList('album', 'featured').catch(logErr('p2p featured list', null))
      }
      for (const c of list?.cards || []) {
        addCard(
          c.title,
          String(c.subtitle || '').trim(),
          c.year,
          c.posterHash,
          c.genres?.[0] || 'Music'
        )
      }
    }
    return artists.length || albums.length
      ? { mood, query, artists, songs: [], albums, source: 'p2p' }
      : null
  }

  async function discoverMusic(
    { mood = 'featured', query = '', seedArtists = [], skipLocalMeta = false } = {},
    { meta = null, clearnetBlocked = false } = {}
  ) {
    const cleanMood =
      String(mood || 'featured')
        .trim()
        .toLowerCase() || 'featured'
    const cleanQuery = String(query || '').trim()
    if (!skipLocalMeta && meta) {
      const p2p = await p2pMusicDiscover(meta, cleanMood, cleanQuery)
      if (p2p) return p2p
    }
    if (clearnetBlocked) {
      return {
        mood: cleanMood,
        query: cleanQuery,
        artists: [],
        songs: [],
        albums: [],
        source: 'p2p-only',
        error: 'Clearnet music discovery is disabled in P2P-only / Private Routing mode.'
      }
    }

    const seeds = Array.isArray(seedArtists) ? seedArtists.slice(0, 5) : []
    const cacheKey = `${cleanMood}::${cleanQuery.toLowerCase()}::${seeds.join('|')}`
    const hit = musicCache.get(cacheKey)
    if (hit && now() - hit.at < 300_000) return hit.value

    let result
    if (cleanQuery) {
      const [top, songsData, artistsData] = await Promise.all([
        ytmPost('search', { query: cleanQuery }),
        ytmPost('search', { query: cleanQuery, params: YTM_SONGS_PARAMS }),
        ytmPost('search', { query: cleanQuery, params: YTM_ARTISTS_PARAMS })
      ])
      const pTop = parseYtmSearch(top, cleanQuery)
      const pSongs = parseYtmSearch(songsData, cleanQuery)
      const pArtists = parseYtmSearch(artistsData, cleanQuery)
      const mergedArtists = []
      const seenA = new Set()
      for (const a of [...pTop.artists, ...pArtists.artists]) {
        if (a.browseId && !seenA.has(a.browseId)) {
          seenA.add(a.browseId)
          mergedArtists.push(a)
        }
      }
      const mergedSongs = []
      const seenS = new Set()
      for (const s of [...pSongs.songs, ...pTop.songs]) {
        if (s.videoId && !seenS.has(s.videoId)) {
          seenS.add(s.videoId)
          mergedSongs.push(s)
        }
      }
      if (mergedArtists.length || mergedSongs.length || pTop.albums.length) {
        result = {
          mood: cleanMood,
          query: cleanQuery,
          artists: mergedArtists.slice(0, 15),
          songs: mergedSongs.slice(0, 20),
          albums: pTop.albums.slice(0, 12),
          source: 'ytm'
        }
      } else {
        const fb = await fetchItunesOrDeezer(cleanQuery, { limit: 36 })
        result = assembleMusicBuckets(cleanMood, cleanQuery, [fb.rows], fb.source)
      }
    } else {
      const seedList =
        cleanMood === 'library' && seeds.length
          ? [...new Set(seeds.map(primaryArtist).filter(Boolean))].slice(0, 5)
          : MOOD_SEEDS[cleanMood] || MOOD_SEEDS.featured
      const fetched = await Promise.all(
        seedList.map((term) => fetchItunesOrDeezer(term, { artistTerm: true, limit: 10 }))
      )
      const source = fetched.find((f) => f.rows.length)?.source || 'itunes'
      result = assembleMusicBuckets(
        cleanMood,
        cleanQuery,
        fetched.map((f) => f.rows),
        source
      )
    }

    if (result.artists.length || result.songs.length || result.albums.length) {
      if (musicCache.size > 48) musicCache.clear()
      musicCache.set(cacheKey, { at: now(), value: result })
    }
    return result
  }

  async function musicArtist(
    { browseId = '', name = '', section = 'page', params = '' } = {},
    { clearnetBlocked = false } = {}
  ) {
    if (clearnetBlocked) return null
    let bid = String(browseId || '').trim()
    if (!bid && name) {
      const found = await discoverMusic({ query: name, skipLocalMeta: true })
      bid = found.artists[0]?.browseId || ''
    }
    if (!bid) return null
    const data = await ytmPost('browse', params ? { browseId: bid, params } : { browseId: bid })
    if (!data) return null
    if (section === 'songs') {
      const nodes = []
      walkNodes(data, 'musicResponsiveListItemRenderer', nodes, 120)
      return { browseId: bid, songs: nodes.map(parseResponsiveSong).filter(Boolean) }
    }
    if (section === 'releases') {
      const cards = []
      walkNodes(data, 'musicTwoRowItemRenderer', cards, 120)
      const releases = cards
        .map((c) => ({
          browseId: String(c?.navigationEndpoint?.browseEndpoint?.browseId || ''),
          title: textRuns(c?.title).trim(),
          artist: name || '',
          year: (/\b(19|20)\d\d\b/.exec(textRuns(c?.subtitle)) || [])[0] || '',
          subtitle: textRuns(c?.subtitle).trim(),
          artUrl: bestYtmThumb(c?.thumbnailRenderer)
        }))
        .filter((r) => r.browseId && r.title)
      return { browseId: bid, releases }
    }
    return parseYtmArtistPage(data, bid, name)
  }

  async function musicAlbum(
    { browseId = '', artist = '', title = '' } = {},
    { clearnetBlocked = false } = {}
  ) {
    if (clearnetBlocked) return null
    let bid = String(browseId || '').trim()
    if (!bid && title) {
      const found = await discoverMusic({
        query: [artist, title].filter(Boolean).join(' '),
        skipLocalMeta: true
      })
      bid = found.albums[0]?.browseId || ''
    }
    if (!bid) return null
    const data = await ytmPost('browse', { browseId: bid })
    return data ? parseYtmAlbumPage(data, bid, artist, title) : null
  }

  async function musicRadio(
    {
      seedVideoId = '',
      playlistId = '',
      params = '',
      artist = '',
      title = '',
      excludeVideoIds = [],
      limit = 20
    } = {},
    { clearnetBlocked = false } = {}
  ) {
    if (clearnetBlocked) return { tracks: [] }
    const cap = Math.max(1, Math.min(50, Math.trunc(Number(limit)) || 20))
    const pid = String(playlistId || '').trim()
    let vid = String(seedVideoId || '').trim()
    if (!pid && !VIDEO_ID_RE.test(vid)) {
      const q = [artist, title].filter(Boolean).join(' ').trim()
      if (q.length >= 2) {
        const res = await discoverMusic({ query: q, skipLocalMeta: true })
        vid = res.songs.find((s) => VIDEO_ID_RE.test(s.videoId))?.videoId || ''
      }
    }
    const payload = { isAudioOnly: true }
    if (pid) {
      payload.playlistId = pid
      if (params) payload.params = String(params).trim()
      if (VIDEO_ID_RE.test(vid)) payload.videoId = vid
    } else if (VIDEO_ID_RE.test(vid)) {
      payload.videoId = vid
      payload.playlistId = `RDAMVM${vid}`
    } else {
      return { tracks: [] }
    }
    const data = await ytmPost('next', payload)
    const excluded = new Set(Array.isArray(excludeVideoIds) ? excludeVideoIds : [])
    if (!pid && VIDEO_ID_RE.test(vid)) excluded.add(vid)
    return { tracks: parseYtmRadioNext(data, [...excluded], cap) }
  }

  async function resolveAudio(
    { videoId = '', artist = '', title = '' } = {},
    { clearnetBlocked = false } = {}
  ) {
    if (clearnetBlocked) {
      return emptyAudioReply(
        '',
        '',
        'p2p-only',
        'Clearnet audio resolve is disabled in P2P-only / Private Routing mode'
      )
    }
    let vid = String(videoId || '').trim()
    if (!VIDEO_ID_RE.test(vid)) {
      const q = [artist, title].filter(Boolean).join(' ').trim()
      if (q.length < 2)
        return emptyAudioReply('', '', 'youtube', 'videoId or artist/title is required')
      const found = await searchYoutubeInnerTube(`${q} official audio`, fetchBytes, () => '', {
        limit: 6,
        apiBase: youtubeSiteBase
      }).catch((err) => {
        logger.debug('resolveAudio search failed:', err?.message || err)
        return { items: [] }
      })
      const pick =
        (found.items || []).find((it) => it.duration >= 60 && it.duration <= 900) ||
        (found.items || [])[0]
      vid = pick?.itemId || ''
    }
    if (!VIDEO_ID_RE.test(vid)) {
      return emptyAudioReply('', '', 'youtube', 'No matching audio track found')
    }
    const watchUrl = `https://www.youtube.com/watch?v=${vid}`
    if (typeof watchVideo !== 'function') {
      return emptyAudioReply(vid, watchUrl, 'youtube', 'Video resolver unavailable')
    }
    try {
      const watched = await watchVideo({ url: watchUrl })
      return {
        streamUrl: watched?.audioUrl || watched?.streamUrl || '',
        videoId: vid,
        durationMs: Math.max(0, Math.round((Number(watched?.duration) || 0) * 1000)),
        userAgent: BROWSER_UA,
        watchUrl,
        source: watched?.source || 'youtube',
        isHls: Boolean(watched?.isHls),
        contentType: watched?.audioMime || 'audio/mp4',
        contentLength: Number(watched?.audioSize) || 0
      }
    } catch (err) {
      const msg = err?.message || String(err)
      return emptyAudioReply(
        vid,
        watchUrl,
        'youtube',
        msg,
        /bot|sign in|403|429|blocked/i.test(msg)
      )
    }
  }

  return { discoverMusic, musicArtist, musicAlbum, musicRadio, resolveAudio }
}
