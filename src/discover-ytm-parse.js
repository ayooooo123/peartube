// Pure parsers for YouTube Music InnerTube (search, artist, album, radio) and
// iTunes / Deezer music discovery responses.
import { parseClockToSec, textRuns } from './discover-feeds.js'
import { primaryArtist } from './discover-art-meta.js'
import { isAllowedImageUrl, normalizeHttpsUrl, upsizeItunesArt } from './discover-art-urls.js'

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/

export function bestYtmThumb(node) {
  const list =
    node?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
    node?.croppedSquareThumbnailRenderer?.thumbnail?.thumbnails ||
    node?.thumbnail?.thumbnails ||
    node?.thumbnails ||
    []
  const raw = list[list.length - 1]?.url || ''
  return normalizeHttpsUrl(raw).replace(/=w\d+-h\d+[^&]*/i, '=w544-h544-l90-rj')
}

function formatDurationText(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0))
  return s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : ''
}

export function walkNodes(root, matchKey, out, limit = 60) {
  if (!root || out.length >= limit) return
  if (Array.isArray(root)) {
    for (const el of root) {
      walkNodes(el, matchKey, out, limit)
      if (out.length >= limit) break
    }
    return
  }
  if (typeof root !== 'object') return
  if (root[matchKey]) {
    out.push(root[matchKey])
    if (out.length >= limit) return
  }
  for (const [k, v] of Object.entries(root)) {
    if (k === matchKey) continue
    walkNodes(v, matchKey, out, limit)
    if (out.length >= limit) break
  }
}

const extractFlexTexts = (r) =>
  (r?.flexColumns || []).map((c) =>
    textRuns(c?.musicResponsiveListItemFlexColumnRenderer?.text).trim()
  )

const extractBrowseEndpoint = (runs) => {
  for (const run of Array.isArray(runs) ? runs : []) {
    const bid = run?.navigationEndpoint?.browseEndpoint?.browseId
    if (bid) return String(bid)
  }
  return ''
}

export function parseResponsiveSong(r) {
  const vid =
    r?.playlistItemData?.videoId ||
    r?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
      ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
    ''
  if (!VIDEO_ID_RE.test(vid)) return null
  const cols = extractFlexTexts(r)
  const title = cols[0] || ''
  if (!title) return null
  const col1Runs = r?.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []
  const parts = (cols[1] || '')
    .split(/\s*[•·]\s*/)
    .map((s) => s.trim())
    .filter((p) => p && !/^(song|video|single|ep)$/i.test(p))
  let durationSecs = 0
  let durationText = ''
  for (const p of parts) {
    if (/^\d+:\d{2}(?::\d{2})?$/.test(p)) {
      durationText = p
      durationSecs = parseClockToSec(p) || 0
    }
  }
  const nonDur = parts.filter((p) => p !== durationText && !/\bplays?\b/i.test(p))
  const playsText = parts.find((p) => /\bplays?\b/i.test(p)) || ''
  const findBid = (prefix) =>
    col1Runs.find((x) =>
      String(x?.navigationEndpoint?.browseEndpoint?.browseId || '').startsWith(prefix)
    )?.navigationEndpoint?.browseEndpoint?.browseId || ''
  return {
    id: vid,
    videoId: vid,
    title,
    artist: nonDur[0] || '',
    artistBrowseId: findBid('UC'),
    album: nonDur[1] || '',
    albumBrowseId: findBid('MPREb_'),
    durationSecs,
    durationText: durationText || formatDurationText(durationSecs),
    playsText,
    artUrl: bestYtmThumb(r?.thumbnail),
    previewUrl: ''
  }
}

export function parseYtmSearch(data, query) {
  const artists = []
  const songs = []
  const albums = []
  const seenA = new Set()
  const seenS = new Set()
  const seenAl = new Set()
  const items = []
  walkNodes(data, 'musicResponsiveListItemRenderer', items, 80)
  for (const r of items) {
    const browseId = String(r?.navigationEndpoint?.browseEndpoint?.browseId || '').trim()
    const cols = extractFlexTexts(r)
    const artUrl = bestYtmThumb(r?.thumbnail)
    if (browseId.startsWith('UC')) {
      if (cols[0] && !seenA.has(browseId)) {
        seenA.add(browseId)
        artists.push({
          browseId,
          name: cols[0],
          genre: 'Music',
          subscribers: cols[1] || '',
          artUrl
        })
      }
      continue
    }
    if (browseId.startsWith('MPREb_')) {
      if (cols[0] && !seenAl.has(browseId)) {
        seenAl.add(browseId)
        const parts = (cols[1] || '')
          .split(/\s*[•·]\s*/)
          .map((s) => s.trim())
          .filter(Boolean)
        const year = parts.find((p) => /^(19|20)\d\d$/.test(p)) || ''
        const artist = parts.find((p) => p !== year && !/^(album|single|ep)$/i.test(p)) || ''
        albums.push({ browseId, title: cols[0], artist, year, subtitle: cols[1] || '', artUrl })
      }
      continue
    }
    const song = parseResponsiveSong(r)
    if (song && !seenS.has(song.videoId)) {
      seenS.add(song.videoId)
      songs.push(song)
    }
  }
  return { query, artists, songs, albums }
}

export function parseYtmArtistPage(data, browseId, fallbackName = '') {
  const hdr =
    data?.header?.musicImmersiveHeaderRenderer || data?.header?.musicVisualHeaderRenderer || {}
  const artistName = textRuns(hdr?.title).trim() || fallbackName
  const radioEp = hdr?.startRadioButton?.buttonRenderer?.navigationEndpoint?.watchEndpoint || {}
  const songNodes = []
  walkNodes(data, 'musicResponsiveListItemRenderer', songNodes, 30)
  const topSongs = songNodes.map(parseResponsiveSong).filter(Boolean).slice(0, 10)
  const albums = []
  const singles = []
  const relatedArtists = []
  const shelves = []
  walkNodes(data, 'musicCarouselShelfRenderer', shelves, 16)
  let albumsBrowseId = ''
  let albumsBrowseParams = ''
  let singlesBrowseId = ''
  let singlesBrowseParams = ''
  for (const sh of shelves) {
    const heading = textRuns(sh?.header?.musicCarouselShelfBasicHeaderRenderer?.title).toLowerCase()
    const moreEp =
      sh?.header?.musicCarouselShelfBasicHeaderRenderer?.moreContentButton?.buttonRenderer
        ?.navigationEndpoint?.browseEndpoint
    const cards = []
    walkNodes(sh, 'musicTwoRowItemRenderer', cards, 20)
    for (const c of cards) {
      const cid = String(c?.navigationEndpoint?.browseEndpoint?.browseId || '')
      const title = textRuns(c?.title).trim()
      const sub = textRuns(c?.subtitle).trim()
      const artUrl = bestYtmThumb(c?.thumbnailRenderer)
      if (!cid || !title) continue
      const year = (/\b(19|20)\d\d\b/.exec(sub) || [])[0] || ''
      if (cid.startsWith('UC')) {
        relatedArtists.push({ browseId: cid, name: title, genre: '', subscribers: sub, artUrl })
      } else if (heading.includes('single')) {
        singles.push({ browseId: cid, title, artist: artistName, year, subtitle: sub, artUrl })
      } else if (cid.startsWith('MPREb_')) {
        albums.push({ browseId: cid, title, artist: artistName, year, subtitle: sub, artUrl })
      }
    }
    if (moreEp?.browseId) {
      if (heading.includes('single')) {
        singlesBrowseId = moreEp.browseId
        singlesBrowseParams = moreEp.params || ''
      } else if (heading.includes('album')) {
        albumsBrowseId = moreEp.browseId
        albumsBrowseParams = moreEp.params || ''
      }
    }
  }
  const songShelf = []
  walkNodes(data, 'musicShelfRenderer', songShelf, 4)
  const songsMore = songShelf[0]?.bottomEndpoint?.browseEndpoint || {}
  return {
    browseId,
    name: artistName,
    monthlyListeners: textRuns(hdr?.monthlyListenerCount).trim(),
    description: textRuns(hdr?.description).trim(),
    artUrl: bestYtmThumb(hdr?.thumbnail),
    topSongs,
    albums,
    singles,
    relatedArtists,
    songsBrowseId: songsMore.browseId || '',
    songsBrowseParams: songsMore.params || '',
    albumsBrowseId,
    albumsBrowseParams,
    singlesBrowseId,
    singlesBrowseParams,
    radioPlaylistId: radioEp.playlistId || '',
    radioParams: radioEp.params || '',
    radioVideoId: radioEp.videoId || ''
  }
}

export function parseYtmAlbumPage(data, browseId, fallbackArtist = '', fallbackTitle = '') {
  const hdr =
    data?.contents?.twoColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
      ?.sectionListRenderer?.contents?.[0]?.musicResponsiveHeaderRenderer ||
    data?.header?.musicDetailHeaderRenderer ||
    {}
  const albumTitle = textRuns(hdr?.title).trim() || fallbackTitle
  const subRuns = hdr?.straplineTextOne?.runs || hdr?.subtitle?.runs || []
  const albumArtist = textRuns(hdr?.straplineTextOne).trim() || fallbackArtist
  const subtitle = textRuns(hdr?.subtitle).trim()
  const year = (/\b(19|20)\d\d\b/.exec(subtitle) || [])[0] || ''
  const artUrl = bestYtmThumb(hdr?.thumbnail)
  const nodes = []
  walkNodes(data, 'musicResponsiveListItemRenderer', nodes, 120)
  const tracks = nodes
    .map((n) => {
      const s = parseResponsiveSong(n)
      return s
        ? {
            ...s,
            artist: s.artist || albumArtist,
            album: albumTitle,
            albumBrowseId: browseId,
            artUrl: s.artUrl || artUrl
          }
        : null
    })
    .filter(Boolean)
  return {
    browseId,
    title: albumTitle,
    artist: albumArtist,
    artistBrowseId: extractBrowseEndpoint(subRuns),
    year,
    subtitle,
    artUrl,
    tracks
  }
}

export function parseYtmRadioNext(data, excludeVideoIds = [], limit = 25) {
  const excluded = new Set(excludeVideoIds || [])
  const renderers = []
  walkNodes(data, 'playlistPanelVideoRenderer', renderers, 60)
  const out = []
  for (const r of renderers) {
    const videoId = String(r?.videoId || '').trim()
    if (!VIDEO_ID_RE.test(videoId) || excluded.has(videoId)) continue
    const title = textRuns(r?.title).trim()
    const durationSecs = parseClockToSec(textRuns(r?.lengthText)) || 0
    if (!title || durationSecs < 45 || durationSecs > 1200) continue
    const runs = r?.longBylineText?.runs || r?.shortBylineText?.runs || []
    let artist = textRuns(r?.shortBylineText).trim()
    let album = ''
    for (const run of runs) {
      const t = String(run?.text || '').trim()
      if (!t || /^[•·&,]$/.test(t)) continue
      const bid = String(run?.navigationEndpoint?.browseEndpoint?.browseId || '')
      if (bid.startsWith('MPREb_') && !album) album = t
      else if (bid.startsWith('UC') && !artist) artist = t
    }
    excluded.add(videoId)
    out.push({ videoId, title, artist, album, durationSecs, artUrl: bestYtmThumb(r?.thumbnail) })
    if (out.length >= limit) break
  }
  return out
}

export function parseItunesTrackRows(data) {
  const out = []
  for (const r of Array.isArray(data?.results) ? data.results : []) {
    const title = String(r?.trackName || '').trim()
    const artist = String(r?.artistName || '').trim()
    if (!title || !artist) continue
    const durationSecs = Math.round((Number(r?.trackTimeMillis) || 0) / 1000)
    const year = String(r?.releaseDate || '').slice(0, 4)
    out.push({
      id: r?.trackId ? String(r.trackId) : `${artist}-${title}`,
      videoId: '',
      title,
      artist,
      primaryArtist: primaryArtist(artist),
      album: String(r?.collectionName || '').trim(),
      genre: String(r?.primaryGenreName || 'Music').trim(),
      year: /^\d{4}$/.test(year) ? year : '',
      durationSecs,
      durationText: formatDurationText(durationSecs),
      artUrl: upsizeItunesArt(r?.artworkUrl100 || r?.artworkUrl60),
      previewUrl: normalizeHttpsUrl(r?.previewUrl)
    })
  }
  return out
}

export function parseDeezerTrackRows(data) {
  const out = []
  for (const r of Array.isArray(data?.data) ? data.data : []) {
    const title = String(r?.title || '').trim()
    const artist = String(r?.artist?.name || '').trim()
    if (!title || !artist) continue
    const art = normalizeHttpsUrl(
      r?.album?.cover_big || r?.album?.cover_xl || r?.album?.cover_medium || r?.artist?.picture_big
    )
    const durationSecs = Number(r?.duration) || 0
    out.push({
      id: r?.id ? `dz:${r.id}` : `${artist}-${title}`,
      videoId: '',
      title,
      artist,
      primaryArtist: primaryArtist(artist),
      album: String(r?.album?.title || '').trim(),
      genre: 'Music',
      year: '',
      durationSecs,
      durationText: formatDurationText(durationSecs),
      artUrl: isAllowedImageUrl(art) ? art : '',
      previewUrl: normalizeHttpsUrl(r?.preview)
    })
  }
  return out
}

export function assembleMusicBuckets(mood, query, buckets, source) {
  const maxLen = buckets.reduce((m, b) => Math.max(m, b.length), 0)
  const interleaved = []
  for (let i = 0; i < maxLen; i++) {
    for (const b of buckets) if (b[i]) interleaved.push(b[i])
  }
  const artists = []
  const seenA = new Set()
  const songs = []
  const seenS = new Set()
  const albums = []
  const seenAl = new Set()
  for (const row of interleaved) {
    const pa = row.primaryArtist || row.artist
    const paKey = pa.toLowerCase()
    if (artists.length < 8 && paKey && !seenA.has(paKey)) {
      seenA.add(paKey)
      artists.push({
        browseId: '',
        name: pa,
        genre: row.genre,
        subscribers: '',
        artUrl: row.artUrl
      })
    }
    const sKey = `${row.artist.toLowerCase()}::${row.title.toLowerCase()}`
    if (songs.length < 12 && !seenS.has(sKey)) {
      seenS.add(sKey)
      songs.push({
        id: row.id,
        videoId: row.videoId || '',
        title: row.title,
        artist: row.artist,
        artistBrowseId: '',
        album: row.album,
        albumBrowseId: '',
        durationSecs: row.durationSecs,
        durationText: row.durationText,
        playsText: '',
        artUrl: row.artUrl,
        previewUrl: row.previewUrl
      })
    }
    if (row.album && albums.length < 8) {
      const alKey = `${paKey}::${row.album.toLowerCase()}`
      if (!seenAl.has(alKey)) {
        seenAl.add(alKey)
        albums.push({
          browseId: '',
          title: row.album,
          artist: pa,
          year: row.year,
          subtitle: row.year,
          artUrl: row.artUrl
        })
      }
    }
  }
  return { mood, query, artists, songs, albums, source }
}
