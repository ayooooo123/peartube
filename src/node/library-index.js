const IMDB_TITLE = /^imdb:(tt\d{5,10})(?::s(\d{2})e(\d{2}))?/i

export function matchesTitle(entry, wanted) {
  return wanted.has(IMDB_TITLE.exec(entry?.id)?.[1])
}

// Source diffs append in place but replace the array on edits, forks and removals.
// Index only membership: cached bytes and vault access can change without a view update.
const revisions = new WeakMap()

export function* titleRows(entries, wanted) {
  let index = revisions.get(entries)
  if (!index) {
    index = { length: 0, byTitle: new Map() }
    revisions.set(entries, index)
  }
  for (; index.length < entries.length; index.length++) {
    const row = entries[index.length]
    const title = IMDB_TITLE.exec(row.entry?.id)?.[1]
    if (!title) continue
    const rows = index.byTitle.get(title)
    if (rows) rows.push(row)
    else index.byTitle.set(title, [row])
  }
  for (const title of wanted) {
    const rows = index.byTitle.get(title)
    if (rows) yield* rows
  }
}

export function indexLibrary(entries) {
  const byImdb = new Map()
  for (const entry of entries || []) {
    const match = IMDB_TITLE.exec(entry?.id)
    if (!match) continue
    const [, title, season, episode] = match
    let bucket = byImdb.get(title)
    if (!bucket) {
      bucket = { count: 0, saved: false, episodes: new Set() }
      byImdb.set(title, bucket)
    }
    bucket.count++
    if (entry.local || (entry.size > 0 && entry.cachedBytes >= entry.size)) bucket.saved = true
    if (season && episode) bucket.episodes.add('s' + season + 'e' + episode)
  }
  return byImdb
}
