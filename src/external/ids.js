import { ID, str } from '../protocol.js'

const epTag = (s, e) => `s${String(s).padStart(2, '0')}e${String(e).padStart(2, '0')}`

export function parseCanonicalId(req) {
  const raw = String(req.id || req.imdbId || '').trim()
  const epMatch = /^(?:imdb:)?(tt\d{5,10})(?::s(\d{1,2})e(\d{1,3})|:(\d{1,2}):(\d{1,3}))$/i.exec(
    raw
  )
  if (epMatch) {
    const imdbId = epMatch[1].toLowerCase()
    const season = Number(epMatch[2] || epMatch[4])
    const episode = Number(epMatch[3] || epMatch[5])
    return {
      id: `imdb:${imdbId}:${epTag(season, episode)}`,
      imdbId,
      type: 'series',
      season,
      episode
    }
  }
  const mMatch = /^(?:imdb:)?(tt\d{5,10})$/i.exec(raw)
  if (mMatch) {
    const imdbId = mMatch[1].toLowerCase()
    const season =
      Number.isInteger(Number(req.season)) &&
      req.season !== '' &&
      req.season !== null &&
      req.season !== undefined
        ? Number(req.season)
        : null
    const episode =
      Number.isInteger(Number(req.episode)) &&
      req.episode !== '' &&
      req.episode !== null &&
      req.episode !== undefined
        ? Number(req.episode)
        : null
    if (season !== null && episode !== null) {
      return {
        id: `imdb:${imdbId}:${epTag(season, episode)}`,
        imdbId,
        type: 'series',
        season,
        episode
      }
    }
    return {
      id: `imdb:${imdbId}`,
      imdbId,
      type: req.type === 'series' ? 'series' : 'movie',
      season: null,
      episode: null
    }
  }
  const lower = raw.toLowerCase()
  return {
    id: str(lower, ID) ? lower : '',
    imdbId: '',
    type: req.type === 'series' ? 'series' : 'movie',
    season: intField(req.season),
    episode: intField(req.episode)
  }
}

// JSON `null` / `''` mean "not given", not 0.
function intField(v) {
  if (v === null || v === undefined || v === '') return null
  return Number.isInteger(Number(v)) ? Number(v) : null
}

export function formatAcquireTitle(req, parsed) {
  const base = String(req.title || parsed.imdbId || 'Video').trim()
  if (parsed.season !== null && parsed.episode !== null) {
    const tag = `S${String(parsed.season).padStart(2, '0')}E${String(parsed.episode).padStart(2, '0')}`
    return new RegExp(tag, 'i').test(base) ? base : `${base} ${tag}`
  }
  if (req.year && !String(base).includes(String(req.year))) return `${base} ${req.year}`
  return base
}

// Prefer a copy held completely locally. For a remote channel entry that is not held locally,
// verify a peer is actually seeding it before committing to PearTube when external providers
// are configured — otherwise fall through cleanly to configured indexers/providers.
export async function pickPlayableLibraryEntry(node, hits, hasExternal) {
  if (!hits.length) return null
  const held = hits.find((e) => e.local || (e.size > 0 && e.cachedBytes >= e.size))
  if (held) return held
  if (!hasExternal) return hits[0]
  const remote = hits[0]
  const raw = (await node.findEntry?.(remote.key)?.catch?.(() => null)) || remote
  if (!raw?.blobs || !raw?.blob) return null
  if ((node.entryHealth?.(raw)?.peers || 0) > 0) return remote
  const status = node.status?.() || {}
  const connectedPeers = (Number(status.peers) || 0) + (Number(status.lanPeers) || 0)
  if (connectedPeers === 0) return null
  node.warm?.(raw)?.catch?.(() => {})
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150))
    if ((node.entryHealth?.(raw)?.peers || 0) > 0) return remote
  }
  return null
}
