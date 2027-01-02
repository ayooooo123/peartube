export function createTitleSuggestions({ fold, libraryTiles, trackName, allYt, ytFull }) {
  const YT_BRACKET =
    /[([][^()[\]]*\b(official|video|audio|lyrics?|visuali[sz]er|hd|hq|4k|remaster(ed)?|full\s+album|black\s+screen)\b[^()[\]]*[)\]]/gi
  const YT_YEAR = /[([]\s*((19|20)[0-9]{2})\s*[)\]]/g
  const YT_TAIL =
    /(\s*[-–—|~:•]\s*|\s+)(full\s+album|official\s+(music\s+)?(video|audio)|lyrics?(\s+video)?|hd|hq|4k)$/i
  const YT_NOISE =
    /\b(?:(?:best|high|highest|top|super|ultra|max(?:imum)?|great)\s+(?:sound\s+|audio\s+)?quality|(?:hq|hd|hi[- ]?res|4k|8k|uhd|fhd|full\s+hd|ultra\s+hd|[0-9]{3,4}p(?:\s?(?:60|50|30)(?:\s?fps)?)?|[0-9]{2,3}\s?fps|[0-9]{3}\s?kbps)(?:\s+(?:audio|sound|version|quality))?|official\s+(?:music\s+|lyrics?\s+|hd\s+|4k\s+)?(?:video|audio|visuali[sz]er|clip|m\/v)|official\s+lyrics?|lyrics?\s+video|with\s+lyrics|full\s+(?:album|ep|lp)|(?:(?:19|20)[0-9]{2}\s+)?(?:digitally\s+)?remaster(?:ed)?(?:\s+(?:19|20)[0-9]{2})?(?:\s+version)?|m\/v)\b/gi
  const YT_MARKS = /[\u0300-\u036f]|[\u1ab0-\u1aff]|[\u1dc0-\u1dff]|[\u20d0-\u20ff]|[\ufe20-\ufe2f]/g
  const ytUnquote = (s) => {
    const m = s.match(/^["“”„«‹'‘’]\s*(.+?)\s*["“”»›'‘’]$/)
    return m ? m[1] : s
  }
  function ytClean(title) {
    // NFC first, so an accent that has its own letter (é) stays and only decoration left over is dropped.
    let s = String(title || '')
      .normalize('NFC')
      .replace(YT_MARKS, '')
    const year = (s.match(/[([]\s*((19|20)[0-9]{2})\s*[)\]]/) || [])[1] || ''
    s = s.replace(YT_BRACKET, ' ').replace(YT_YEAR, ' ').replace(YT_NOISE, ' ')
    s = s
      .replace(/[([]\s*[)\]]/g, ' ')
      .replace(/([([])\s+/g, '$1')
      .replace(/\s+([)\]])/g, '$1')
      .replace(/\s*([-–—|~:•])(?:\s*[-–—|~:•])+\s*/g, ' $1 ')
      .replace(/^\s*[-–—|~:•]+\s*/, '')
      .replace(/\s+/g, ' ')
      .trim()
    for (let was = ''; was !== s;) {
      was = s
      s = s
        .replace(YT_TAIL, '')
        .replace(/\s*[-–—|~:•]$/, '')
        .trim()
    }
    return { text: ytUnquote(s), year }
  }
  const ytCleanTitle = (s) => ytClean(s).text
  const ytSplit = (s) => {
    const m = s.match(/^(.+?)\s+[-–—]\s+(.+)$/)
    return m ? [m[1].trim(), ytUnquote(m[2].trim())] : [null, s]
  }
  // A title prefix alone is not enough evidence to assign an artist.
  const ytTitleCase = (s) =>
    s === s.toLowerCase() ? s.replace(/(^|\s)\S/g, (c) => c.toUpperCase()) : s
  function ytEvidence(queries, pool) {
    const known = new Map()
    const queryKeys = queries.map(fold)
    queries.forEach((query, i) => {
      if (queryKeys[i]) known.set(queryKeys[i], { name: query.trim(), lib: false })
    })
    for (const tile of libraryTiles()) {
      if (tile.kind !== 'album') continue
      const key = fold(tile.artist)
      if (key) known.set(key, { name: tile.artist, lib: true })
    }
    const lefts = new Map()
    const rights = new Set()
    for (const r of new Map(pool.map((r) => [r.videoId, r])).values()) {
      const [left, right] = ytSplit(ytCleanTitle(r.title))
      if (!left) continue
      const key = fold(left)
      lefts.set(key, (lefts.get(key) || 0) + 1)
      rights.add(fold(right))
    }
    return { known, lefts, rights, queries: queryKeys }
  }
  function ytArtistByInitials(f, ev) {
      for (const [k, v] of ev.known) {
        const words = k.split(' ')
        for (let n = 3; n <= words.length; n++) {
          if (
            words
              .slice(0, n)
              .map((w) => w[0])
              .join('') !== f
          )
            continue
          if (v.lib) {
            if (n === words.length) return v.name
            continue
          }
          const lib = ev.known.get(words.slice(0, n).join(' '))
          if (lib && lib.lib) return lib.name
          const typed = v.name.split(/\s+/)
          if (typed.length === words.length) return ytTitleCase(typed.slice(0, n).join(' '))
        }
      }
    return null
  }
  function ytArtistOf(left, right, ev) {
    const f = fold(left)
    if (!f) return null
    const hit = ev.known.get(f)
    if (hit && hit.lib) return hit.name
    if (ev.rights.has(f)) return null
    if (hit) return left
    if (ev.queries.some((q) => q.startsWith(f + ' '))) return left
    if (!f.includes(' ') && f.length >= 3) {
      const artist = ytArtistByInitials(f, ev)
      if (artist !== null) return artist
    }
    if ((ev.lefts.get(f) || 0) >= 2) return left
    const r = fold(right)
    if (r && ev.queries.some((q) => q === r || q.endsWith(' ' + r))) return left
    return null
  }
  function ytPrefix(s, ev) {
    const words = s.split(' ')
    for (let n = words.length - 1; n >= 1; n--) {
      const lead = words.slice(0, n).join(' ')
      const f = fold(lead)
      const hit = ev.known.get(f)
      const rest = ytUnquote(words.slice(n).join(' '))
      if (hit && hit.lib) return [hit.name, rest]
      if (ev.lefts.get(f) && !ev.rights.has(f)) return [lead, rest]
    }
    return null
  }
  // Without an artist, match only a unique multi-word song title.
  function ytLibraryTrack(title, artist) {
    const name = fold(title)
    if (!name || (!artist && !name.includes(' '))) return null
    const artistKey = fold(artist)
    const matches = (e) => fold(trackName(e)) === name
    let best = null
    for (const tile of libraryTiles()) {
      if (tile.kind !== 'album' || (artist && fold(tile.artist) !== artistKey)) continue
      let track = tile.items.find((item) => matches(item.e))?.e
      if (!track) {
        for (const item of tile.items) {
          track = item.alts.find(matches)
          if (track) break
        }
      }
      if (!track) continue
      if (best && !artist) return null
      const match = { tile, name: trackName(track) }
      if (artist && !allYt(tile)) return match
      best ||= match
    }
    return best
  }
  function ytSuggest(rows, queries, pool) {
    const ev = ytEvidence(queries, [...rows, ...(pool || [])]),
      known = ev.known,
      clean = rows.map((r) => ytClean(r.title))
    const read = clean.map((c) => {
      const [left, right] = ytSplit(c.text),
        a = left && ytArtistOf(left, right, ev)
      return a
        ? [a, right]
        : left
          ? [null, fold(left) === fold(right) ? right : c.text, true]
          : ytPrefix(c.text, ev) || [null, c.text]
    })
    const count = new Map()
    for (const [a] of read) if (a) count.set(fold(a), (count.get(fold(a)) || 0) + 1)
    const top = [...count].sort((x, y) => y[1] - x[1])[0]
    let artist =
      top && top[1] * 2 >= rows.length ? read.find((p) => p[0] && fold(p[0]) === top[0])[0] : ''
    let titles = read.map((p, i) =>
      p[0] && artist && fold(p[0]) === fold(artist) ? p[1] : p[0] ? clean[i].text : p[1]
    )
    if (!artist) {
      const ch = rows.map((r) => r.channel).find(Boolean)
      if (ch)
        artist = ch
          .replace(/\s+-\s+Topic$/i, '')
          .replace(/(VEVO|\s+Official)$/i, '')
          .trim()
    }
    let album = '',
      year = '',
      hint = ''
    if (rows.length === 1 && ytFull(rows[0])) {
      album = artist || !read[0][2] ? titles[0] : ''
      year = clean[0].year || (rows[0].title.match(/\b(19|20)[0-9]{2}\b/) || [''])[0]
    } else if (rows.length === 1) {
      let libArtist = artist
      if (!libArtist) {
        for (const [key, entry] of known) {
          if (entry.lib && ev.queries.some((q) => q === key || q.startsWith(key + ' '))) {
            libArtist = entry.name
            break
          }
        }
      }
      const lib = ytLibraryTrack(titles[0], libArtist)
      if (lib) {
        artist = lib.tile.artist
        album = lib.tile.album
        titles = [lib.name]
        hint = 'Artist and album match this song in your library. Check them.'
      } else {
        album = titles[0]
        year = clean[0].year
      }
    }
    titles = titles.map((t) => t || '')
    if (!hint) {
      const single = rows.length === 1 && !ytFull(rows[0])
      const names = [artist && 'artist', album && !single && 'album', year && 'year'].filter(
        Boolean
      )
      const said =
        names.length > 1
          ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]
          : names[0] || ''
      const from = said
        ? said[0].toUpperCase() +
          said.slice(1) +
          ' from the video ' +
          (rows.length > 1 ? 'titles' : 'title')
        : ''
      hint = single
        ? from
          ? from + '; album is the song name.'
          : 'Album is the song name, as for a single.'
        : from
          ? from + '. Check ' + (names.length > 1 ? 'them.' : 'it.')
          : ''
    }
    return { artist, album, year, titles, hint }
  }
  return { ytCleanTitle, ytSuggest }
}
