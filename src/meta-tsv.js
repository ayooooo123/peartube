import { createReadStream } from 'node:fs'
import b4a from 'b4a'
import { cleanText } from './protocol.js'

async function * readLines (filePath) {
  const stream = createReadStream(filePath)
  let carry = ''
  let first = true
  try {
    for await (const chunk of stream) {
      carry += typeof chunk === 'string' ? chunk : b4a.toString(chunk, 'utf8')
      const parts = carry.split(/\r?\n/)
      carry = parts.pop() || ''
      for (const raw of parts) {
        const line = first ? raw.replace(/^\uFEFF/, '') : raw
        first = false
        yield line
      }
    }
    if (carry) yield first ? carry.replace(/^\uFEFF/, '') : carry
  } finally {
    stream.destroy()
  }
}

const IMDB_ID_RE = /^tt\d{5,10}$/
const YEAR_RE = /^\d{4}$/
const TYPE_TO_KIND = Object.freeze({
  movie: 'movie',
  tvMovie: 'movie',
  tvSeries: 'series',
  tvMiniSeries: 'series'
})

function cleanCol (raw) {
  if (!raw || raw === '\\N') return ''
  return raw.trim()
}

function parseRatingX10 (raw) {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.min(100, Math.max(0, Math.round(n * 10))) : 0
}

function parseYear (raw) {
  const s = cleanCol(raw)
  return YEAR_RE.test(s) ? Math.min(0xffff, Number(s)) : 0
}

function parseRuntimeMin (raw) {
  const s = cleanCol(raw)
  if (!s) return 0
  const n = Number(s)
  return Number.isFinite(n) && n > 0 ? Math.min(0xffff, Math.round(n)) : 0
}

function parseGenres (raw) {
  const s = cleanCol(raw)
  if (!s) return []
  return s.split(',').map(g => cleanText(g)).filter(Boolean).slice(0, 16)
}

export async function readImdbRatings (ratingsPath, minVotes = 1000) {
  const min = Math.max(0, Number(minVotes) || 0)
  const ratings = new Map()
  for await (const line of readLines(ratingsPath)) {
    if (!line) continue
    const cols = line.split('\t')
    if (cols.length < 3 || cols[0] === 'tconst') continue
    const tconst = cleanCol(cols[0]).toLowerCase()
    if (!IMDB_ID_RE.test(tconst)) continue
    const votes = Number(cleanCol(cols[2]))
    if (!Number.isFinite(votes) || votes < min) continue
    ratings.set(tconst, { ratingX10: parseRatingX10(cleanCol(cols[1])), votes })
  }
  return ratings
}

function parseBasicsRow (line, ratingsMap, now) {
  const cols = line.split('\t')
  if (cols.length < 3) return null
  const tconstRaw = cleanCol(cols[0])
  if (tconstRaw === 'tconst') return { header: true }
  const tconst = tconstRaw.toLowerCase()
  if (!IMDB_ID_RE.test(tconst)) return null
  if (cleanCol(cols[4]) === '1') return null
  const kind = TYPE_TO_KIND[cleanCol(cols[1])]
  if (!kind) return null
  const rating = ratingsMap ? ratingsMap.get(tconst) : null
  if (ratingsMap && !rating) return null
  const title = cleanText(cleanCol(cols[2]) || cleanCol(cols[3]))
  if (!title) return null
  const genres = parseGenres(cols[8])
  return {
    card: {
      id: `imdb:${tconst}`,
      kind,
      title,
      subtitle: cleanText(genres.slice(0, 2).join(' · ')),
      year: parseYear(cols[5]),
      ratingX10: rating ? rating.ratingX10 : 0,
      genres,
      runtimeMin: parseRuntimeMin(cols[7]),
      posterHash: '',
      backdropHash: '',
      updatedAt: now
    }
  }
}

export async function ingestImdbTsv (mirror, opts = {}) {
  const {
    basicsPath,
    ratingsPath = null,
    minVotes = 1000,
    limit = 50_000,
    rebuild = true
  } = opts
  if (!basicsPath) throw new Error('ingestImdbTsv requires basicsPath')
  const maxRows = Math.max(0, Number(limit) || 0)
  const ratingsMap = ratingsPath ? await readImdbRatings(ratingsPath, minVotes) : null
  let skipped = 0
  let yielded = 0
  const now = Date.now()

  async function * streamCards () {
    if (maxRows === 0) return
    for await (const line of readLines(basicsPath)) {
      if (!line) continue
      const parsed = parseBasicsRow(line, ratingsMap, now)
      if (parsed?.header) continue
      if (!parsed) {
        skipped++
        continue
      }
      yielded++
      yield parsed
      if (yielded >= maxRows) break
    }
  }

  const res = await mirror.ingestRecords(streamCards())
  const snapshot = rebuild ? await mirror.rebuildSnapshot() : null
  return { imported: res.cards, skipped, snapshot }
}
