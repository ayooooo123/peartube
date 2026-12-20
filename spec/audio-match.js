// JS reference of the shared audio track matcher. Twins: peartube-native
// `src/discover_audio.rs` and Android `TrackMatchVerifier` /
// `ExternalDiscoveryApi.parseBandcampTralbumStream`. All three run
// `spec/audio-match-vectors.json`. No app code calls it yet.

const REMIX_MARKERS = [
  'remix',
  'remixes',
  'remixed',
  'rmx',
  'rework',
  'reworked',
  're-edit',
  'bootleg',
  'vip mix',
  'dub mix'
]

const EDITION_NOISE = [
  'official',
  'audio',
  'video',
  'lyric',
  'remaster',
  'explicit',
  'clean',
  'hd',
  'hq',
  '4k',
  'feat',
  'ft.',
  'original mix'
]

const TITLE_NOISE = [
  'the',
  'a',
  'an',
  'and',
  'of',
  'feat',
  'ft',
  'featuring',
  'official',
  'audio',
  'video',
  'music',
  'lyric',
  'lyrics',
  'hd',
  'hq',
  '4k',
  'rip',
  'remaster',
  'remastered',
  'version',
  'edit',
  'explicit',
  'clean',
  'topic',
  'vevo'
]

const STOP = [
  'the',
  'and',
  'for',
  'with',
  'feat',
  'ft',
  'featuring',
  'official',
  'audio',
  'video',
  'music',
  'lyric',
  'lyrics',
  'hd',
  'hq',
  '4k',
  'remaster',
  'remastered',
  'version',
  'edit',
  'explicit',
  'clean',
  'topic',
  'vevo',
  'records',
  'album'
]

const UNWANTED = [
  'drum solo',
  'drum cover',
  'guitar cover',
  'bass cover',
  'piano cover',
  'vocal cover',
  'cover',
  'covers',
  'karaoke',
  'instrumental',
  'instrumentals',
  'tutorial',
  'how to play',
  'lesson',
  'reaction',
  'nightcore',
  'sped up',
  'slowed',
  '8d audio',
  '8-bit',
  '8 bit',
  'lullaby',
  'mashup',
  'medley',
  'parody',
  'tribute',
  'full album',
  'live',
  'concert',
  'unplugged',
  'acoustic',
  'demo',
  'demos',
  'reprise',
  'excerpt',
  'preview',
  'snippet',
  'teaser',
  'orchestral',
  'symphonic',
  'string quartet',
  'lo-fi',
  'lofi'
]

const VARIANT_MARKERS = UNWANTED.concat(REMIX_MARKERS)

// Separators are checked in this order; the first one present wins, not the earliest.
const PRIMARY_ARTIST_SEPARATORS = [
  ' feat.',
  ' feat ',
  ' ft.',
  ' ft ',
  ' featuring ',
  ' & ',
  ' x ',
  ', '
]

const PART_TOKENS = ['ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'pt', 'part']

// Unicode White_Space (Rust `trim` / `split_whitespace`); not JS `\s`, which adds U+FEFF and drops U+0085.
const WS = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const TRIM_RE = new RegExp(`^[${WS}]+|[${WS}]+$`, 'g')
const WS_RUN_RE = new RegExp(`[${WS}]+`)
const NON_ALNUM_RE = /[^a-z0-9]+/
const DIGITS_RE = /^[0-9]+$/

function trim(s) {
  return s.replace(TRIM_RE, '')
}

function splitWhitespace(s) {
  return s.split(WS_RUN_RE).filter((w) => w !== '')
}

function asciiLower(s) {
  return s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32))
}

function isAsciiAlnum(ch) {
  return ch !== undefined && /^[A-Za-z0-9]$/.test(ch)
}

function utf8Length(s) {
  let n = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if (cp < 0x80) n += 1
    else if (cp < 0x800) n += 2
    else if (cp < 0x10000) n += 3
    else n += 4
  }
  return n
}

function containsWordPhrase(haystack, phrase) {
  for (let idx = haystack.indexOf(phrase); idx !== -1;) {
    const end = idx + phrase.length
    if (!isAsciiAlnum(haystack[idx - 1]) && !isAsciiAlnum(haystack[end])) return true
    idx = haystack.indexOf(phrase, end)
  }
  return false
}

function stripEditionParens(raw) {
  const chars = Array.from(raw)
  let out = ''
  let i = 0
  while (i < chars.length) {
    const open = chars[i]
    if (open === '(' || open === '[') {
      const close = open === '(' ? ')' : ']'
      const end = chars.indexOf(close, i + 1)
      if (end !== -1) {
        const low = asciiLower(chars.slice(i + 1, end).join(''))
        // "(Clean Bandit Remix)" names a remix, not an edition.
        const namesRemix = REMIX_MARKERS.some((m) => containsWordPhrase(low, m))
        if (!namesRemix && EDITION_NOISE.some((k) => low.includes(k))) {
          out += ' '
          i = end + 1
          continue
        }
      }
    }
    out += open
    i += 1
  }
  return splitWhitespace(out).join(' ')
}

function extractPrimaryArtist(raw) {
  const trimmed = trim(raw)
  if (trimmed === '') return ''
  const low = asciiLower(trimmed)
  for (const sep of PRIMARY_ARTIST_SEPARATORS) {
    const idx = low.indexOf(sep)
    if (idx === -1) continue
    const head = trimmed.slice(0, idx)
    // Rust compares the byte index: the head needs at least 2 UTF-8 bytes.
    if (utf8Length(head) >= 2) return trim(head)
  }
  return trimmed
}

function isPartOrNumberToken(tok) {
  if (tok === '') return false
  return DIGITS_RE.test(tok) || PART_TOKENS.includes(tok)
}

function titleTokensAndParts(raw) {
  const cleaned = asciiLower(stripEditionParens(raw)).replace(/['\u2019]/g, '')
  const rawToks = cleaned.split(NON_ALNUM_RE).filter((s) => s !== '')
  const out = []
  const parts = new Set()
  rawToks.forEach((tok, idx) => {
    if (TITLE_NOISE.includes(tok)) return
    // "i" is Roman numeral Part I only when it is not the leading word.
    const isPart = isPartOrNumberToken(tok) || (tok === 'i' && idx > 0)
    if (tok.length >= 2 || isPart) {
      const canonical = tok === 'pt' ? 'part' : tok
      if (isPart) parts.add(canonical)
      if (!out.includes(canonical)) out.push(canonical)
    }
  })
  return { tokens: out, parts }
}

function meaningfulTokens(raw) {
  const cleaned = asciiLower(stripEditionParens(raw))
  const out = []
  for (const tok of cleaned.split(NON_ALNUM_RE)) {
    if (tok === '' || STOP.includes(tok)) continue
    if ((tok.length >= 2 || DIGITS_RE.test(tok)) && !out.includes(tok)) out.push(tok)
  }
  return out
}

function isArtistSide(toks, artistTokens) {
  return (
    toks.size > 0 && artistTokens.every((t) => toks.has(t)) && toks.size <= artistTokens.length + 2
  )
}

function stripArtistFromCandTitle(candTitle, artistTokens) {
  if (artistTokens.length === 0) return candTitle
  for (const sep of [' - ', ' – ', ' — ', ' | ', ': ']) {
    const idx = candTitle.indexOf(sep)
    if (idx === -1) continue
    const left = candTitle.slice(0, idx)
    const right = candTitle.slice(idx + sep.length)
    const leftToks = new Set(meaningfulTokens(left))
    const rightToks = new Set(meaningfulTokens(right))
    if (isArtistSide(leftToks, artistTokens) && trim(right) !== '') return trim(right)
    if (isArtistSide(rightToks, artistTokens) && trim(left) !== '') return trim(left)
  }
  return candTitle
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}

function minDuration(expected) {
  const shortTarget = expected >= 1 && expected <= 60
  let min = 45
  if (shortTarget) min = 15
  else if (expected > 60) min = Math.round(expected * 0.65)
  return Math.max(min, shortTarget ? 15 : 45)
}

// Field names match the `match` cases of spec/audio-match-vectors.json.
export function isStrongTrackMatch({
  targetArtist,
  targetTitle,
  candArtist,
  candTitle,
  candDurationSec = 0,
  expectedDurationSec = 0,
  strictArtistField = false
}) {
  const cTitle = trim(candTitle)
  if (cTitle === '') return false
  if (candDurationSec > 0) {
    if (candDurationSec < minDuration(expectedDurationSec)) return false
    if (expectedDurationSec > 0) {
      const maxDur = Math.max(Math.round(expectedDurationSec * 1.45), expectedDurationSec + 60)
      if (candDurationSec > maxDur) return false
    } else if (candDurationSec > 900) {
      return false
    }
  }

  const targetLow = asciiLower(`${trim(targetArtist)} ${trim(targetTitle)}`)
  const candLow = asciiLower(`${trim(candArtist)} ${cTitle}`)
  for (const marker of VARIANT_MARKERS) {
    if (containsWordPhrase(candLow, marker) && !containsWordPhrase(targetLow, marker)) return false
  }

  // 1. Artist verification.
  const primaryArtist = extractPrimaryArtist(targetArtist)
  const artistTokens = meaningfulTokens(primaryArtist === '' ? targetArtist : primaryArtist)
  // With no Latin tokens, a strict source must state the same name.
  if (
    strictArtistField &&
    artistTokens.length === 0 &&
    (primaryArtist === '' || trim(candArtist).toLowerCase() !== primaryArtist.toLowerCase())
  ) {
    return false
  }
  if (artistTokens.length > 0) {
    if (strictArtistField) {
      const candArtistToks = new Set(meaningfulTokens(candArtist))
      if (candArtistToks.size === 0) return false
      if (!artistTokens.every((t) => candArtistToks.has(t))) return false
      let extra = 0
      for (const t of candArtistToks) if (!artistTokens.includes(t)) extra += 1
      if (extra > (artistTokens.length <= 1 ? 0 : 1)) return false
    } else {
      const candAll = new Set(meaningfulTokens(candLow))
      const hits = artistTokens.filter((t) => candAll.has(t)).length
      const required =
        artistTokens.length <= 3 ? artistTokens.length : Math.ceil((artistTokens.length * 3) / 4)
      if (hits < required) return false
    }
  }

  // 2. Title verification against the candidate title only.
  const target = titleTokensAndParts(targetTitle)
  if (target.tokens.length === 0) return false
  const strippedCTitle = stripArtistFromCandTitle(cTitle, artistTokens)
  const cand = titleTokensAndParts(strippedCTitle)
  let candTokens
  if (strictArtistField) {
    candTokens = new Set(cand.tokens)
  } else {
    // Drop artist tokens that the target title does not use.
    candTokens = new Set(
      cand.tokens.filter((t) => target.tokens.includes(t) || !artistTokens.includes(t))
    )
  }
  if (candTokens.size === 0) return false

  const candParts = new Set([...cand.parts].filter((p) => candTokens.has(p)))
  if (!setsEqual(target.parts, candParts)) return false

  const n = target.tokens.length
  const hits = target.tokens.filter((t) => candTokens.has(t)).length
  const requiredHits = n <= 4 ? n : Math.ceil((n * 85) / 100)
  if (hits < requiredHits) return false

  let extraTitle = 0
  for (const t of candTokens) if (!target.tokens.includes(t)) extraTitle += 1
  let maxExtraTitle = Math.min(Math.max(Math.floor(n / 5), 1), 2)
  if (n <= 2) maxExtraTitle = 0
  else if (n <= 4) maxExtraTitle = 1
  return extraTitle <= maxExtraTitle
}

function unescapeHtmlEntities(raw) {
  if (!raw.includes('&')) return raw
  return raw
    .replaceAll('&quot;', '"')
    .replaceAll('&#34;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function field(obj, key) {
  return isObject(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined
}

function stringField(obj, key) {
  const v = field(obj, key)
  return typeof v === 'string' ? v : ''
}

function durationField(obj, key) {
  const v = field(obj, key)
  return typeof v === 'number' ? Math.max(v, 0) : 0
}

export function parseBandcampTralbumStream(
  html,
  { targetArtist, targetTitle, expectedDurationSec = 0 }
) {
  const marker = 'data-tralbum="'
  const start = html.indexOf(marker)
  if (start === -1) return null
  const after = html.slice(start + marker.length)
  const end = after.indexOf('"')
  if (end === -1) return null
  let root
  try {
    root = JSON.parse(unescapeHtmlEntities(after.slice(0, end)))
  } catch {
    // Same as Rust `.ok()?`.
    return null
  }
  const artistName = trim(stringField(root, 'artist'))
  const trackinfo = field(root, 'trackinfo')
  if (!Array.isArray(trackinfo)) return null

  for (const item of trackinfo) {
    const title = trim(stringField(item, 'title'))
    // A track's own artist (split releases, compilations) wins over the album's.
    const ownArtist = trim(stringField(item, 'artist'))
    const trackArtist = ownArtist === '' ? artistName : ownArtist
    const duration = durationField(item, 'duration')
    const durSec = Math.trunc(duration)
    const file = field(item, 'file')
    if (!isObject(file)) continue
    let rawUrl = field(file, 'mp3-128')
    if (typeof rawUrl !== 'string') {
      rawUrl = Object.values(file).find((v) => typeof v === 'string') ?? ''
    }
    rawUrl = trim(rawUrl)
    if (rawUrl === '') continue
    const matches = (candArtist) =>
      isStrongTrackMatch({
        targetArtist,
        targetTitle,
        candArtist,
        candTitle: title,
        candDurationSec: durSec,
        expectedDurationSec,
        strictArtistField: true
      })
    // Remix releases name the remixer as track artist; when the target title names it, the
    // album artist must match instead.
    let remixerNamed = false
    if (ownArtist !== '') {
      const named = new Set(meaningfulTokens(targetTitle))
      const toks = meaningfulTokens(ownArtist)
      remixerNamed = toks.length > 0 && toks.every((t) => named.has(t))
    }
    if (!(matches(trackArtist) || (remixerNamed && matches(artistName)))) continue
    let streamUrl
    if (rawUrl.startsWith('//')) streamUrl = `https:${rawUrl}`
    else if (rawUrl.startsWith('https://')) streamUrl = rawUrl
    else continue
    return { streamUrl, durationMs: Math.trunc(duration * 1000) }
  }
  return null
}

export function ubitInfoMatches(
  info,
  { targetArtist, targetTitle, expectedDurationSec = 0, strictArtistField = false }
) {
  const title = trim(stringField(info, 'title'))
  let author = trim(stringField(info, 'author'))
  if (author === '') author = trim(stringField(info, 'uploader'))
  return isStrongTrackMatch({
    targetArtist,
    targetTitle,
    candArtist: author,
    candTitle: title,
    candDurationSec: Math.trunc(durationField(info, 'duration')),
    expectedDurationSec,
    strictArtistField
  })
}
