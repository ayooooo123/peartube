// The song id every client gives a song, so a like made on one device marks the same song on the others. The rule
// and its cases live in spec/song-id-vectors.json; the Android and desktop apps test against the same file.
// The web page embeds these functions as they are (src/ui.js), so each keeps its regexes inside its own body.

// Case, width and punctuation fold away; so do the accents of Latin and Greek letters. A mark stays where its
// script uses it as a letter: Cyrillic й and ё, and the marks of Indic, Arabic and other scripts. Turkish has two
// i's; both fold to i, and a Greek final sigma folds to σ.
export function fold(s) {
  const accentBase =
    /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF\u2C60-\u2C7F\uA720-\uA7FF\u0370-\u03FF\u1F00-\u1FFF]/
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/(.)[\u0300-\u036F]+/gu, (all, base) => (accentBase.test(base) ? base : all))
    .replace(/ı/g, 'i')
    .replace(/ς/g, 'σ')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()
}

// A title without its featured credits: "(feat. X)", "[ft. X]", "(featuring X)" and a trailing "feat. X".
export function stripFeat(s) {
  return String(s || '')
    .replace(/\s*[([]\s*(?:feat\.?|ft\.?|featuring)\b[^)\]]*[)\]]/gi, '')
    .replace(/\s+(?:feat\.?|ft\.?|featuring)\b.*$/i, '')
    .trim()
}

// sig:<artist>|<title> when both fold to text (the album never counts), else vid:<video id>, else key:<entry key>,
// else title:<title>, else ''. A title that is only a credit keeps its credit.
export function songId({ title = '', artist = '', videoId = '', entryKey = '' } = {}) {
  const t = fold(stripFeat(title) || title)
  const a = fold(artist)
  if (a && t) return 'sig:' + a + '|' + t
  const vid = String(videoId || '').trim()
  if (vid) return 'vid:' + vid
  const key = String(entryKey || '').trim()
  if (key) return 'key:' + key
  return t ? 'title:' + t : ''
}

// The id of a stored like under the current rule, so likes saved under an older rule move to it once.
export function likedSongId(stored) {
  const id = songId({
    title: stored.title,
    artist: stored.artist,
    videoId: stored.externalVideoId,
    entryKey: stored.entryKey
  })
  return id || String(stored.id || '')
}
