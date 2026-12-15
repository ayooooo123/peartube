import { send } from './art.js'
import { MEDIA_FILE } from './protocol.js'
import { logger } from '#logger'

// A debrid/CDN link hides the release name in ?filename= or content-disposition while its path is an opaque
// id (`/dld/<uuid>`), so the path alone would read a 60 GB MKV as a webpage.
export function fileName(raw, headers = {}) {
  const u = new URL(raw)
  const cd = String(headers['content-disposition'] || '')
  const star = cd.match(/filename\*=UTF-8''([^;]+)/i)
  let named = null
  try {
    named = star ? decodeURIComponent(star[1]) : null
  } catch (err) {
    logger.debug('content-disposition filename decode failed:', err?.message || err)
  }
  // Debrid edges send the release name unquoted (`filename=Dune.mkv`) about as often as quoted.
  const plain = cd.match(/filename=(?:"([^"]*)"|([^;\s]+))/i)
  const names = [u.searchParams.get('filename'), named, plain ? plain[1] || plain[2] : null]
  let fromPath = u.pathname.split('/').pop() || ''
  // A path with a stray `%` (`/dl/100%`) is not percent-encoded text; decode the rest, keep it as it came.
  try {
    fromPath = decodeURIComponent(fromPath)
  } catch (err) {
    logger.debug('url path filename decode failed:', err?.message || err)
  }
  return names.find((n) => n && MEDIA_FILE.test(n)) || fromPath
}

export function hostOf(raw) {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

export function guessSite(rawUrl, reported = '') {
  const s = String(reported || '').trim()
  if (s) return s
  const host = hostOf(rawUrl)
  if (!host) return ''
  if (host === 'soundcloud.com' || host.endsWith('.soundcloud.com') || host === 'on.soundcloud.com')
    return 'SoundCloud'
  if (host === 'bandcamp.com' || host.endsWith('.bandcamp.com')) return 'Bandcamp'
  if (host === 'mixcloud.com' || host.endsWith('.mixcloud.com')) return 'Mixcloud'
  if (host === 'rumble.com' || host.endsWith('.rumble.com')) return 'Rumble'
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be')
    return 'YouTube'
  return host
}

const NOISE =
  /\b(2160p|1080p|720p|576p|480p|4k|uhd|hdr10?|dv|bluray|blu-ray|bdrip|brrip|web-?dl|webrip|web|hdtv|dvdrip|remux|proper|repack|extended|unrated|x26[45]|h\.?26[45]|hevc|avc|av1|xvid|divx|aac|ac3|e?ac-?3|ddp?|dts|truehd|atmos|flac|opus|mp3)\b/i

export function parseName(raw) {
  let name = String(raw || '')
  try {
    name = decodeURIComponent(new URL(name).pathname.split('/').pop() || name)
  } catch (err) {
    logger.debug('parseName URL decode skipped:', err?.message || err)
  }
  const ext = (name.match(MEDIA_FILE) || [])[1]?.toLowerCase() || ''
  // A second media extension (`.mkv.mp4`) is part of the release name, not the title.
  const stem = name.replace(MEDIA_FILE, '').replace(MEDIA_FILE, '')
  const words = stem.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim()
  const ep = words.match(/\bS(\d{1,2})\s?E(\d{1,3})\b/i) || words.match(/\b(\d{1,2})x(\d{2,3})\b/)
  const year = [...words.matchAll(/[([]?\b(19[2-9]\d|20[0-4]\d)\b[)\]]?/g)].pop()
  // A year or episode marks where the title ends; release tags only when neither is there ("Charlotte's Web 2006").
  const marks = [ep?.index, year?.index].filter((i) => i != null && i > 0)
  const cuts = marks.length ? marks : [words.search(NOISE)].filter((i) => i > 0)
  const pick = (re) => (words.match(re) || [])[1] || ''
  const title =
    words
      .slice(0, cuts.length ? Math.min(...cuts) : words.length)
      .replace(/[[(-]+\s*$/, '')
      .trim() || words
  return {
    title,
    year: year ? Number(year[1]) : null,
    season: ep ? Number(ep[1]) : null,
    episode: ep ? Number(ep[2]) : null,
    resolution: pick(/\b(2160p|1080p|720p|576p|480p|4k)\b/i).toLowerCase(),
    codec: pick(/\b(x26[45]|h\.?26[45]|hevc|avc|av1|vp9|xvid|divx)\b/i).toLowerCase(),
    audio: pick(
      /\b(e?ac-?3|ddp?5\.1|ddp?|dts(?:-hd)?|truehd|atmos|aac|flac|opus|mp3)\b/i
    ).toLowerCase(),
    ext
  }
}

export const norm = (s) =>
  String(s)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^(the|a|an) /, '')
    .trim()

// A suggestion is taken without asking only when the title matches exactly and the year (if known) agrees.
export const strong = (c, parsed) =>
  norm(c.name) === norm(parsed.title) &&
  (c.type === 'series' || !parsed.year || c.year === parsed.year)

export async function cinemetaSearch(base, { title, year, season }) {
  if (!base || !title) return []
  const type = season ? 'series' : 'movie'
  const res = await send(`${base}/catalog/${type}/top/search=${encodeURIComponent(title)}.json`, {
    timeoutMs: 8000
  })
  if (res.status !== 200) return []
  let metas = []
  try {
    metas = JSON.parse(res.body).metas || []
  } catch (err) {
    logger.debug('cinemeta JSON parse failed:', err?.message || err)
  }
  const out = []
  for (const m of metas) {
    const imdb = String(m.imdb_id || m.id || '')
    if (!/^tt\d{5,10}$/.test(imdb)) continue
    const y = Number(String(m.releaseInfo || m.year || '').slice(0, 4)) || null
    out.push({
      imdb,
      type,
      name: String(m.name || ''),
      year: y,
      poster: typeof m.poster === 'string' ? m.poster : null
    })
  }
  // Only names sharing at least half their words with the parsed title; exact title first, then same year,
  // then Cinemeta's own order (a stable sort keeps it).
  const want = norm(title)
  const words = new Set(want.split(' '))
  const related = (c) => {
    const theirs = norm(c.name).split(' ')
    return theirs.filter((w) => words.has(w)).length / Math.max(theirs.length, words.size) >= 0.5
  }
  const score = (c) => (norm(c.name) === want ? 2 : 0) + (year && c.year === year ? 1 : 0)
  return out
    .filter(related)
    .sort((a, b) => score(b) - score(a))
    .slice(0, 6)
}

// The id and title an entry is announced under for a chosen candidate, in the shapes MediaStorm searches for.
export function candidateEntry(c, parsed) {
  if (c.type === 'series' && parsed.season != null && parsed.episode != null) {
    const se = `s${String(parsed.season).padStart(2, '0')}e${String(parsed.episode).padStart(2, '0')}`
    return { id: `imdb:${c.imdb}:${se}`, title: `${c.name} ${se.toUpperCase()}` }
  }
  return { id: `imdb:${c.imdb}`, title: c.year ? `${c.name} ${c.year}` : c.name }
}
