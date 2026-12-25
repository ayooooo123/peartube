// How a search title answers a query: global search (src/search.js), the relay's answer (src/search-query.js) and
// the page's library search (src/ui.js) rank the same way. The page carries rankKit's own source text, so it holds
// everything it uses: no imports, no names from outside it, no Unicode property escapes (the apps' worklet runs
// QuickJS).
export const { fold, words, matches, rankTitle, byRelevance, rankedFirst, catalogRanked } =
  rankKit()

export function rankKit() {
  const MAX_QUERY = 120
  const MAX_WORDS = 8

  // A query and a title fold the same way: case, width and the accents of Latin and Greek letters go; a mark stays
  // where its script uses it as a letter (Cyrillic й and ё, Indic, Arabic). Turkish has two i's; both fold to i,
  // and a Greek final sigma folds to σ.
  const ACCENT_BASE =
    /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF\u2C60-\u2C7F\uA720-\uA7FF\u0370-\u03FF\u1F00-\u1FFF]/
  function fold(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/(.)[\u0300-\u036F]+/g, (all, base) => (ACCENT_BASE.test(base) ? base : all))
      .replace(/ı/g, 'i')
      .replace(/ς/g, 'σ')
  }
  // Words split at spaces, ASCII punctuation, and the punctuation a phone keyboard types instead (’ “ ” – — … « » ·
  // ¿ and CJK marks), so "Schindler’s List" splits like "Schindler's List". fold() has already turned fullwidth forms
  // and no-break spaces into ASCII.
  const SEP = /[\s!-/:-@[-`{-~\u00A1-\u00BF\u2010-\u2027\u2030-\u205E\u3000-\u303F]+/
  const tokens = (s) =>
    fold(s)
      .split(SEP)
      .filter((w) => w.length >= 2)
  // A query as words: folded, split as above, at most 8 words of 2 or more characters. No RegExp is built from it.
  function words(q) {
    return fold(q)
      .slice(0, MAX_QUERY)
      .split(SEP)
      .filter((w) => w.length >= 2)
      .slice(0, MAX_WORDS)
  }

  // ---- Relevance. A hit matches when every word of the query is in its folded text (title and id), in any order; a
  // year (1900-2099) in the query is optional, since many titles do not carry one, unless the query is only years.
  // Matches rank by how the title's words compare with the query's, never by where they were found:
  //   exact   the same words in the same order ("Weeds" for weeds, "WALL·E" for wall-e, "The Office" for office)
  //   prefix  the query's words start the title ("Weeds S01E01", "Weeds 2005 1080p")
  //   phrase  the query's words stand together inside the title ("In the Weeds")
  //   words   every query word is a whole word of the title, apart
  //   part    the rest: a word only inside a longer one ("Weedsgiving"), or found in the id
  // Year words are left out of that comparison. Within a level a title whose year is a query year comes first, one with
  // only other years comes after one with none, and fewer extra words come first. A leading "the" or "an" does not count.
  const YEAR = /^(19|20)\d\d$/
  const ARTICLE = new Set(['the', 'an'])
  const EXACT = 5
  const PREFIX = 4
  const PHRASE = 3
  const WHOLE = 2
  const PART = 1
  const isYear = (w) => YEAR.test(w)
  const required = (ws) => (ws.some((w) => !isYear(w)) ? ws.filter((w) => !isYear(w)) : ws)
  const bare = (ws) => (ws.length > 1 && ARTICLE.has(ws[0]) ? ws.slice(1) : ws)

  // Whether folded `text` holds every required word of `ws` (words()).
  const matches = (text, ws) => ws.length > 0 && required(ws).every((w) => text.includes(w))

  function startsAt(t, q, at) {
    for (let i = 0; i < q.length; i++) if (t[at + i] !== q[i]) return false
    return true
  }

  // How well `title` answers query words `ws` (words()): higher first. Matching is matches()' call.
  function rankTitle(title, ws) {
    if (!ws.length) return 0
    const all = tokens(title)
    const core = required(ws)
    const onlyYears = core.length === ws.length && ws.every(isYear)
    const t = bare(onlyYears ? all : all.filter((w) => !isYear(w)))
    const q = bare(core)
    let level = PART
    if (t.length === q.length && startsAt(t, q, 0)) level = EXACT
    else if (startsAt(t, q, 0)) level = PREFIX
    else if (t.some((_, i) => i > 0 && startsAt(t, q, i))) level = PHRASE
    else if (q.every((w) => t.includes(w))) level = WHOLE
    let year = 0
    const asked = onlyYears ? [] : ws.filter(isYear)
    if (asked.length) {
      const has = all.filter(isYear)
      if (has.some((y) => asked.includes(y))) year = 1
      else if (has.length) year = -1
    }
    return level * 1000 + year * 100 - Math.min(99, Math.max(0, t.length - q.length))
  }

  // Items sorted by rankTitle() of `titleOf(item)` for `ws`, best first; equal ranks keep their order.
  function byRelevance(items, ws, titleOf) {
    return items
      .map((item, i) => ({ item, i, rank: rankTitle(titleOf(item), ws) }))
      .sort((a, b) => b.rank - a.rank || a.i - b.i)
      .map((r) => r.item)
  }

  // The best `cap` of `items` for query text `q`, ranked as byRelevance() does, and how many there were. Every exact
  // title stays, even past the cap: a cap cuts noise, never the title asked for.
  function rankedFirst(items, q, titleOf, cap) {
    const ws = words(q)
    const ranked = items
      .map((item, i) => ({ item, i, rank: rankTitle(titleOf(item), ws) }))
      .sort((a, b) => b.rank - a.rank || a.i - b.i)
    // An exact title ranks at least EXACT * 1000 less 100 (another year) and 99 (extra year words).
    const exact = ranked.filter((r) => r.rank >= EXACT * 1000 - 199).length
    return { shown: ranked.slice(0, Math.max(cap, exact)).map((r) => r.item), total: items.length }
  }

  // The movies and series a catalog found for `q`, as one ranked list: a series that is the title asked for comes
  // before movies that only hold its words. On equal ranks a series comes first.
  const catalogRanked = (movies, series, q, cap) =>
    rankedFirst([...series, ...movies], q, (i) => i.title, cap).shown

  return { fold, words, matches, rankTitle, byRelevance, rankedFirst, catalogRanked }
}
