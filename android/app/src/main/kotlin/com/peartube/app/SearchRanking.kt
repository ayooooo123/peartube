package com.peartube.app

import java.text.Normalizer
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min

/**
 * Zero-model, offline smart search & popularity ranking engine for PearTube Mobile.
 *
 * Combines:
 * - Diacritic/punctuation folding + possessive stripping
 * - Damerau-Levenshtein edit distance (catches typos & adjacent transpositions)
 * - Compact Metaphone-style phonetic key (catches sound-alike misspellings)
 * - Character trigram Dice similarity (catches partial / merged / split words)
 * - Weighted BM25-style token coverage + title/subtitle field weights
 * - Popularity signals (IMDb rating, subscriber count, poster/thumb quality, in-library boost)
 * - Dynamic section ordering & cross-category Top Result selection
 */
object SearchRanking {

    private val DIACRITICS = Regex("\\p{Mn}+")
    private val NON_ALNUM = Regex("[^a-z0-9]+")
    private val POSSESSIVE = Regex("['\u2019]s\\b")
    private val LEADING_ARTICLE = Regex("^(?:the|a|an)\\s+")

    /**
     * Words so common that a title holding them says nothing about the query. They never count as a match by
     * themselves when the query also has a meaningful word: "the waltons" must not find "Dark of the Moon".
     */
    private val STOP_WORDS = setOf("the", "a", "an", "of", "and", "in", "to")

    /** Lowest text relevance at which a title counts as a search match. */
    const val MATCH_THRESHOLD = 28.0

    /** What the Movies & TV results say while the catalog searches, after it failed or when it is off. */
    const val CATALOG_SEARCHING = "Searching movies & TV…"
    const val CATALOG_METADATA_OFF = "Movies and shows search is off while 2-Hop Private routing or P2P-only metadata is on."
    private const val CLEARNET_METADATA_DISABLED = "Clearnet metadata disabled"

    /** Lightweight domain + nickname synonyms so casual queries match real titles/creators cleanly. */
    private val SYNONYMS: Map<String, List<String>> = mapOf(
        "scifi" to listOf("sci", "fi", "science", "fiction"),
        "sci" to listOf("science", "scifi"),
        "doc" to listOf("documentary", "documentaries"),
        "docs" to listOf("documentary", "documentaries"),
        "anime" to listOf("animation", "japanese"),
        "ep" to listOf("episode"),
        "ost" to listOf("soundtrack", "score"),
        "soundtrack" to listOf("ost", "score"),
        "live" to listOf("concert", "stream"),
        "hiphop" to listOf("hip", "hop", "rap"),
        "rnb" to listOf("soul", "rhythm"),
        "tv" to listOf("series", "show"),
        "movie" to listOf("film"),
        "film" to listOf("movie"),
        "nick" to listOf("nicholas", "nicolas"),
        "nicholas" to listOf("nick"),
        "mike" to listOf("michael"),
        "michael" to listOf("mike"),
        "dave" to listOf("david"),
        "david" to listOf("dave"),
        "chris" to listOf("christopher"),
        "joe" to listOf("joseph"),
        "alex" to listOf("alexander", "alexandra"),
        "matt" to listOf("matthew"),
        "rob" to listOf("robert"),
        "bob" to listOf("robert"),
        "bill" to listOf("william"),
        "dan" to listOf("daniel"),
        "tom" to listOf("thomas"),
        "ben" to listOf("benjamin"),
        "sam" to listOf("samuel"),
        "tim" to listOf("timothy"),
        "steve" to listOf("stephen", "steven"),
        "jim" to listOf("james"),
        "jon" to listOf("jonathan"),
    )

    fun normalize(raw: String): String {
        if (raw.isBlank()) return ""
        val nfd = Normalizer.normalize(raw.lowercase(Locale.ROOT), Normalizer.Form.NFD)
        val noDiacritics = DIACRITICS.replace(nfd, "")
        val noPoss = POSSESSIVE.replace(noDiacritics, "")
        return NON_ALNUM.replace(noPoss, " ").trim()
    }

    fun tokenize(raw: String): List<String> =
        normalize(raw).split(' ').filter { it.isNotEmpty() }

    /**
     * Compact English phonetic key (Metaphone-inspired) so sound-alike typos such as
     * "fuentas"/"fuentes", "fantom"/"phantom", "kris"/"chris", "mikel"/"michael" collide.
     */
    fun phoneticKey(token: String): String = phoneticKeyOf(normalize(token).replace(" ", ""))

    /** [phoneticKey] of text that is already normalized and has no spaces. */
    private fun phoneticKeyOf(s: String): String {
        if (s.length < 3) return s
        var work = s
            .replace("ph", "f")
            .replace("gh", "f")
            .replace("ck", "k")
            .replace("qu", "k")
            .replace("ch", "k")
            .replace("sh", "s")
            .replace("sch", "sk")
            .replace("th", "t")
            .replace("wr", "r")
            .replace("kn", "n")
            .replace("gn", "n")
            .replace("wh", "w")
            .replace('c', 'k')
            .replace('z', 's')
            .replace("x", "ks")
            .replace('v', 'f')
            .replace('y', 'i')
        if (work.isEmpty()) return ""
        val sb = StringBuilder(work.length)
        var prev = '\u0000'
        for (i in work.indices) {
            val ch = work[i]
            if (ch == prev) continue
            prev = ch
            if (i == 0 || ch !in "aeiouh") {
                sb.append(ch)
            }
        }
        return sb.toString().take(8)
    }

    /** Optimal string alignment (Damerau-Levenshtein) distance with early exit over [maxDist]. */
    fun damerauLevenshtein(a: String, b: String, maxDist: Int = 3): Int {
        if (a == b) return 0
        val la = a.length
        val lb = b.length
        if (abs(la - lb) > maxDist) return maxDist + 1
        if (la == 0) return lb
        if (lb == 0) return la

        val d = Array(la + 1) { IntArray(lb + 1) }
        for (i in 0..la) d[i][0] = i
        for (j in 0..lb) d[0][j] = j

        for (i in 1..la) {
            var rowMin = Int.MAX_VALUE
            val ca = a[i - 1]
            for (j in 1..lb) {
                val cb = b[j - 1]
                val cost = if (ca == cb) 0 else 1
                var best = min(min(d[i - 1][j] + 1, d[i][j - 1] + 1), d[i - 1][j - 1] + cost)
                if (i > 1 && j > 1 && ca == b[j - 2] && a[i - 2] == cb) {
                    best = min(best, d[i - 2][j - 2] + 1)
                }
                d[i][j] = best
                if (best < rowMin) rowMin = best
            }
            if (rowMin > maxDist) return maxDist + 1
        }
        return d[la][lb]
    }

    private fun trigrams(text: String): Set<String> {
        if (text.length < 3) return if (text.isEmpty()) emptySet() else setOf(text)
        val padded = " $text "
        val out = HashSet<String>(padded.length)
        for (i in 0..padded.length - 3) {
            out.add(padded.substring(i, i + 3))
        }
        return out
    }

    /** Dice coefficient over character trigrams in [0.0, 1.0]. */
    fun trigramSimilarity(a: String, b: String): Double = trigramSimilarity(a, trigrams(a), b, trigrams(b))

    private fun trigramSimilarity(a: String, ta: Set<String>, b: String, tb: Set<String>): Double {
        if (a.isEmpty() || b.isEmpty()) return 0.0
        if (a == b) return 1.0
        if (ta.isEmpty() || tb.isEmpty()) return 0.0
        var common = 0
        for (g in ta) {
            if (g in tb) common++
        }
        return (2.0 * common) / (ta.size + tb.size)
    }

    /** Everything [textRelevance] needs from one text. It depends on that text only, so a title is prepared once. */
    class SearchText(raw: String) {
        internal val norm = normalize(raw)
        internal val strip = LEADING_ARTICLE.replace(norm, "")
        internal val compact = norm.replace(" ", "")
        internal val tokens: Array<String> = if (norm.isEmpty()) emptyArray() else norm.split(' ').toTypedArray()
        internal val phons = Array(tokens.size) { i -> phoneticKeyOf(tokens[i]).let { if (it == tokens[i]) tokens[i] else it } }
        internal val meaningful =
            if (tokens.none { it in STOP_WORDS }) compact else tokens.filterNot { it in STOP_WORDS }.joinToString("")
        internal val grams = trigrams(norm)
        internal val compactGrams = if (compact == norm) grams else trigrams(compact)
        internal val meaningfulGrams = if (meaningful == compact) compactGrams else trigrams(meaningful)
    }

    /** The search text of one library tile: [name] is its title or album, [by] its year or artist. */
    class TileText(tile: LibraryTile) {
        private val isAlbum = tile.kind == LibraryKind.Album
        val name = SearchText(if (isAlbum) tile.album.ifBlank { tile.title } else tile.title)
        val by = SearchText(if (isAlbum) tile.artist else tile.year.orEmpty())

        /** Name and "artist album" of each track, in the order of the album's items. */
        val tracks: List<Pair<SearchText, SearchText>> = if (!isAlbum) emptyList() else {
            val credits = HashMap<String, SearchText>()
            tile.items.map { item ->
                val row = TrackRow(tile, item)
                SearchText(row.name) to credits.getOrPut("${row.artist} ${row.albumName}") { SearchText("${row.artist} ${row.albumName}") }
            }
        }
    }

    private fun maxEditsFor(tokenLen: Int): Int = when {
        tokenLen <= 3 -> 0
        tokenLen <= 6 -> 1
        else -> 2
    }

    /** Score of one query token against the tokens of [cand] in [0.0, 1.0], at least [floor]. Synonyms do not count here. */
    private fun tokenScore(qTok: String, qPhon: String, cand: SearchText, floor: Double = 0.0): Double {
        var best = floor
        val candTokens = cand.tokens
        val maxDist = maxEditsFor(qTok.length)
        for (i in candTokens.indices) {
            val cTok = candTokens[i]
            if (cTok == qTok) return 1.0
            if (cTok.startsWith(qTok)) {
                best = max(best, if (qTok.length >= 3) 0.92 else 0.78)
                continue
            }
            if (qTok.length >= 4 && cTok.contains(qTok)) {
                best = max(best, 0.80)
                continue
            }
            if (maxDist > 0) {
                val dist = damerauLevenshtein(qTok, cTok, maxDist)
                if (dist <= maxDist) {
                    val sim = 1.0 - (dist.toDouble() / max(qTok.length, cTok.length).toDouble())
                    best = max(best, (0.68 + sim * 0.22).coerceAtMost(0.90))
                    continue
                }
                // Prefix fuzzy match (e.g. "interstel" vs "interstellar")
                if (cTok.length > qTok.length && qTok.length >= 4) {
                    val prefix = cTok.substring(0, qTok.length)
                    val pDist = damerauLevenshtein(qTok, prefix, 1)
                    if (pDist <= 1) {
                        best = max(best, 0.78)
                        continue
                    }
                }
            }
            if (qPhon.length >= 3 && cand.phons[i] == qPhon) {
                best = max(best, 0.74)
            }
        }
        return best
    }

    /** A weak [score] of [qTok] is raised when [cand] or [more] holds a synonym of it. */
    private fun withSynonyms(qTok: String, score: Double, cand: SearchText, more: SearchText? = null): Double {
        if (score >= 0.85) return score
        val synonyms = SYNONYMS[qTok] ?: return score
        fun SearchText.hasSynonym() = tokens.any { token -> synonyms.any { token.startsWith(it) } }
        return if (cand.hasSynonym() || more?.hasSynonym() == true) 0.86 else score
    }

    /**
     * Computes a relevance score in [0.0, 140.0] for a candidate's [primary] title and optional
     * [secondary] subtitle/artist/channel text against [query]. Returns 0.0 if unrelated.
     */
    fun textRelevance(query: String, primary: String, secondary: String = ""): Double =
        textRelevance(SearchText(query), SearchText(primary), SearchText(secondary))

    /** The same score from prepared text. */
    fun textRelevance(query: SearchText, primary: SearchText, secondary: SearchText?): Double {
        val qNorm = query.norm
        if (qNorm.isEmpty()) return 0.0
        val pNorm = primary.norm
        val other = secondary?.takeIf { it.tokens.isNotEmpty() }
        if (pNorm.isEmpty() && other == null) return 0.0

        val qStrip = query.strip
        val pStrip = primary.strip

        val qCompact = query.compact
        val pCompact = primary.compact

        // Fast exact / prefix / compact (space-insensitive) boosts on primary title
        var base = 0.0
        when {
            pNorm == qNorm || (qStrip.length >= 3 && pStrip == qStrip) -> base = 100.0
            qCompact.length >= 4 && pCompact == qCompact -> base = 94.0
            qCompact.length >= 6 && pCompact.length >= 6 && damerauLevenshtein(qCompact, pCompact, 1) <= 1 -> base = 92.0
            pNorm.startsWith("$qNorm ") || pStrip.startsWith("$qStrip ") -> base = 88.0
            pNorm.startsWith(qNorm) || (qStrip.length >= 3 && pStrip.startsWith(qStrip)) -> base = 82.0
            qNorm.length >= 4 && pNorm.contains(qNorm) -> base = 74.0
            qCompact.length >= 5 && pCompact.contains(qCompact) -> base = 72.0
        }

        val qTokens = query.tokens
        val pTokens = primary.tokens

        var primarySum = 0.0
        var combinedSum = 0.0
        var matchedTokens = 0
        var meaningfulTokens = 0
        var meaningfulMatched = 0
        for (i in qTokens.indices) {
            val qt = qTokens[i]
            val qp = query.phons[i]
            val inPrimary = tokenScore(qt, qp, primary)
            val pScore = withSynonyms(qt, inPrimary, primary)
            val cScore = if (other == null) pScore else {
                max(pScore, withSynonyms(qt, tokenScore(qt, qp, other, inPrimary), primary, other) * 0.90)
            }
            primarySum += pScore
            combinedSum += cScore
            val meaningful = qt !in STOP_WORDS
            if (meaningful) meaningfulTokens++
            if (cScore >= 0.65) {
                matchedTokens++
                if (meaningful) meaningfulMatched++
            }
        }

        val primaryAvg = primarySum / qTokens.size
        val combinedAvg = combinedSum / qTokens.size
        val coverage = matchedTokens.toDouble() / qTokens.size

        // Stop words alone never match a query that has a meaningful word; merged or split typos of the
        // meaningful words ("waltns", "lordoftherings") still pass through the trigram check on those words.
        if (base == 0.0 && meaningfulTokens > 0 && meaningfulMatched == 0 &&
            trigramSimilarity(query.meaningful, query.meaningfulGrams, primary.meaningful, primary.meaningfulGrams) < 0.52
        ) {
            return 0.0
        }

        // Whole-string trigram similarity catches merged/split typos ("nickfuentas" vs "nick fuentes")
        val triSim = max(
            trigramSimilarity(qNorm, query.grams, pNorm, primary.grams),
            trigramSimilarity(qCompact, query.compactGrams, pCompact, primary.compactGrams),
        )

        // Require meaningful match so unrelated items stay at 0
        val minCoverage = if (qTokens.size == 1) 1.0 else if (qTokens.size == 2) 0.5 else 0.6
        if (base == 0.0 && coverage < minCoverage && triSim < 0.52) {
            return 0.0
        }

        var tokenBased = (primaryAvg * 58.0) + (combinedAvg * 24.0) + (triSim * 18.0)
        if (matchedTokens == qTokens.size) {
            tokenBased += 10.0
        } else {
            tokenBased *= (0.55 + 0.45 * coverage)
        }
        val trigramFloor = if (triSim >= 0.52) triSim * 76.0 else 0.0
        // Slight conciseness preference when titles match equally (exact short title > bloated title)
        val lengthPenalty = if (pTokens.size > qTokens.size + 4) {
            min(8.0, (pTokens.size - qTokens.size - 4) * 1.1)
        } else {
            0.0
        }

        val combined = max(max(base, tokenBased), trigramFloor) - lengthPenalty
        return if (combined < 22.0) 0.0 else combined.coerceIn(0.0, 130.0)
    }

    /** The library titles that match [query], best first. Runs for each typed letter, on [LibraryTile.searchText]. */
    fun matchLibrary(query: String, catalog: LibraryCatalog): LibraryMatches {
        val q = SearchText(query)
        fun <T> List<T>.ranked(threshold: Double, score: (Int, T) -> Double): List<T> =
            mapIndexedNotNull { i, item -> score(i, item).let { if (it >= threshold) item to it else null } }
                .sortedByDescending { it.second }.map { it.first }
        val tracks = catalog.albums.flatMap { it.searchText.tracks } // one for each row of allTracks
        return LibraryMatches(
            albums = catalog.albums.ranked(MATCH_THRESHOLD) { _, tile ->
                val text = tile.searchText
                max(textRelevance(q, text.name, text.by), textRelevance(q, text.by, text.name) * 0.92)
            },
            tracks = catalog.allTracks.ranked(30.0) { i, _ -> textRelevance(q, tracks[i].first, tracks[i].second) },
            films = (catalog.movies + catalog.series).ranked(MATCH_THRESHOLD) { _, tile ->
                textRelevance(q, tile.searchText.name, tile.searchText.by)
            },
            clips = catalog.clips.ranked(MATCH_THRESHOLD) { _, tile -> textRelevance(q, tile.searchText.name, null) },
        )
    }

    /** True if [primary] + [secondary] matches [query] with typo/phonetic tolerance. */
    fun matches(query: String, primary: String, secondary: String = ""): Boolean =
        textRelevance(query, primary, secondary) >= MATCH_THRESHOLD

    /**
     * One Movies & TV result list for [query]: the library films and shows that match it and the catalog titles
     * in [rankedCatalog] order, sorted by text relevance. A library copy goes first on equal relevance, and a
     * catalog title the library already holds (same IMDb id) is left out. Catalog popularity orders only
     * catalog titles of equal relevance; catalog titles with no text match stay last, in catalog order.
     */
    fun watchSearchHits(
        query: String,
        libraryTitles: List<LibraryTile>,
        rankedCatalog: List<CatalogBrowseItem>,
    ): List<WatchSearchHit> {
        val hits = ArrayList<WatchSearchHit>(libraryTitles.size + rankedCatalog.size)
        val libraryImdb = HashSet<String>()
        val q = SearchText(query)
        for (tile in libraryTitles) {
            val rel = textRelevance(q, tile.searchText.name, tile.searchText.by)
            if (rel < MATCH_THRESHOLD) continue
            hits += WatchSearchHit.Library(tile, rel)
            tile.imdb?.takeIf { it.isNotBlank() }?.let { libraryImdb += it.lowercase(Locale.ROOT) }
        }
        for (item in rankedCatalog) {
            if (item.imdbId.isNotBlank() && item.imdbId.lowercase(Locale.ROOT) in libraryImdb) continue
            hits += WatchSearchHit.Catalog(item, textRelevance(query, item.title, item.year?.toString().orEmpty()))
        }
        // Stable: library hits precede catalog hits of equal relevance, and catalog hits keep their order.
        hits.sortByDescending { it.relevance }
        return hits
    }

    /**
     * The catalog's state line under Movies & TV search results, or null when there is nothing to say. It shows
     * beside library matches too: a library hit must not hide that the catalog is still searching, failed or is off.
     * [error] and [note] belong to the current query only; [hasCatalogTitles] counts catalog titles for it.
     */
    fun catalogSearchStatus(
        query: String,
        busy: Boolean,
        error: String?,
        note: String?,
        hasCatalogTitles: Boolean,
        hasAnyTitles: Boolean,
    ): CatalogSearchStatus? = when {
        busy && !hasCatalogTitles -> CatalogSearchStatus(CATALOG_SEARCHING, loading = true)
        !error.isNullOrBlank() -> CatalogSearchStatus(error, failed = true)
        note == CLEARNET_METADATA_DISABLED -> CatalogSearchStatus(CATALOG_METADATA_OFF)
        !note.isNullOrBlank() -> CatalogSearchStatus(note)
        !busy && !hasAnyTitles -> CatalogSearchStatus("No movies or shows match \"$query\".")
        else -> null
    }

    /** Parses compact counts like "21.5M subscribers", "450K", "1.2B" into approximate count. */
    fun parseCompactCount(raw: String): Long {
        val m = Regex("([0-9]+(?:\\.[0-9]+)?)\\s*([kmbKMB])?").find(raw.replace(",", "")) ?: return 0L
        val num = m.groupValues[1].toDoubleOrNull() ?: return 0L
        val mult = when (m.groupValues[2].lowercase(Locale.ROOT)) {
            "k" -> 1_000.0
            "m" -> 1_000_000.0
            "b" -> 1_000_000_000.0
            else -> 1.0
        }
        return (num * mult).toLong().coerceAtLeast(0L)
    }

    /** Detects explicit category intent from lightweight structural query cues. */
    fun detectQueryIntent(query: String): QueryIntent {
        val trimmed = query.trim()
        if (trimmed.startsWith("@")) return QueryIntent.Creator
        val tokens = tokenize(trimmed)
        if (tokens.isEmpty()) return QueryIntent.General
        if (tokens.any {
                it in setOf("channel", "creator", "streamer", "podcast", "rumble", "youtube", "odysee", "peertube")
            }
        ) {
            return QueryIntent.Creator
        }
        if (tokens.any { tok ->
                tok in setOf("movie", "film", "series", "show", "season", "episode", "episodes", "trailer") ||
                    (tok.length == 4 && tok.all { it.isDigit() } && (tok.toIntOrNull() ?: 0) in 1950..2028) ||
                    (tok.length >= 3 && tok.startsWith("s") && tok[1].isDigit() && tok[2].isDigit() && (tok.length == 3 || tok[3] == 'e'))
            }
        ) {
            return QueryIntent.MovieOrTv
        }
        if (tokens.any {
                it in setOf("song", "album", "track", "lyrics", "ost", "soundtrack", "score", "remix", "discography", "flac", "mp3")
            }
        ) {
            return QueryIntent.Music
        }
        return QueryIntent.General
    }

    /** True for auto-generated YouTube "- Topic" stub channels (e.g. "Nick Fuentes - Topic"). */
    fun isAutoTopicChannel(name: String): Boolean {
        val low = name.trim().lowercase(Locale.ROOT)
        return low.endsWith(" - topic") || low.endsWith(" \u2013 topic") || low.endsWith(" \u2014 topic")
    }

    /** True for secondary fan, clip, updates, archive, or reaction channels unless the query asked for it. */
    fun isSecondaryFanChannel(query: String, name: String, handle: String): Boolean {
        val qLow = normalize(query)
        val combined = "${normalize(name)} ${normalize(handle)}"
        val markers = listOf(
            "updates",
            "clips",
            "archive",
            "archives",
            "fan page",
            "fanpage",
            "reactions",
            "highlights",
            "best of",
            "reupload",
            "reuploads",
            "mirror",
            "unofficial",
        )
        return markers.any { m -> m in combined && m !in qLow }
    }

    /** Demotes movie/game soundtrack tracks ("Stay (From 'Interstellar')", "Main Theme", "OST") unless Music intent. */
    fun soundtrackPenalty(query: String, title: String, subtitle: String = ""): Double {
        if (detectQueryIntent(query) == QueryIntent.Music) return 0.0
        val low = "${title.lowercase(Locale.ROOT)} ${subtitle.lowercase(Locale.ROOT)}"
        return if ("(from " in low ||
            "soundtrack" in low ||
            "main theme" in low ||
            "original motion picture" in low ||
            " ost" in low ||
            low.endsWith(" ost")
        ) {
            -18.0
        } else {
            0.0
        }
    }

    /**
     * True when [candidate] from autocomplete/spellcheck is a genuine typo correction of [rawQuery]
     * (e.g. "nivk fuentes" -> "nick fuentes", "interstelar" -> "interstellar"), and NOT merely a
     * longer query completion ("nick fuentes" -> "nick fuentes debate").
     */
    fun isSpellingCorrection(rawQuery: String, candidate: String): Boolean {
        val qNorm = normalize(rawQuery)
        val cNorm = normalize(candidate)
        if (qNorm.length < 4 || cNorm.length < 4 || qNorm == cNorm) return false
        if (cNorm.startsWith("$qNorm ") || qNorm.startsWith("$cNorm ")) return false
        val qToks = tokenize(qNorm)
        val cToks = tokenize(cNorm)
        if (qToks.isEmpty() || cToks.isEmpty() || abs(qToks.size - cToks.size) > 1) return false
        val maxEdits = if (qNorm.length <= 7) 1 else 2
        if (damerauLevenshtein(qNorm, cNorm, maxEdits) <= maxEdits) return true
        if (qToks.size == cToks.size) {
            var totalEdits = 0
            for (i in qToks.indices) {
                val qt = qToks[i]
                val ct = cToks[i]
                if (qt == ct) continue
                val d = damerauLevenshtein(qt, ct, 2)
                val phon = qt.length >= 4 && phoneticKey(qt) == phoneticKey(ct)
                if (d > 2 && !phon) return false
                totalEdits += min(d, 2)
            }
            return totalEdits in 1..3
        }
        return false
    }

    /** Popularity & authority bonus for a movie/TV catalog item in [-16.0, 46.0]. */
    fun catalogPopularityBonus(item: CatalogBrowseItem, inLibrary: Boolean): Double {
        var bonus = 0.0
        val rating = item.rating.trim().toDoubleOrNull() ?: 0.0
        if (rating > 0.0) {
            // Reward well-rated mainstream titles (e.g. 8.5 -> +18, 7.0 -> +12, 5.0 -> +4)
            bonus += ((rating - 4.0).coerceAtLeast(0.0) * 4.0).coerceAtMost(20.0)
            if (rating >= 6.0 && item.poster.isNotBlank()) {
                // Mainstream Movie/TV authority over soundtrack songs and random video clips
                bonus += 12.0
            }
        } else if (!inLibrary && !item.inLibrary) {
            // Penalize unrated stub catalog entries so they don't bury real creators & videos
            bonus -= if (item.poster.isBlank()) 16.0 else 6.0
        }
        if (item.poster.isNotBlank()) bonus += 5.0
        if (item.backdrop.isNotBlank()) bonus += 2.0
        val yr = item.year ?: 0
        if (yr in 1970..2028) bonus += 2.0
        if (inLibrary || item.inLibrary) bonus += 10.0
        if (item.savedLocally) bonus += 4.0
        return bonus
    }

    /** Popularity adjustment for a music artist's subscriber count, demoting tiny meme/spam pages. */
    private fun musicArtistPopularityBonus(subscribersText: String): Double {
        val subs = parseCompactCount(subscribersText)
        return when {
            subs <= 0L -> -14.0
            subs < 100L -> -20.0
            subs < 1_000L -> -10.0
            subs < 10_000L -> 0.0
            else -> (ln(subs.toDouble() / 1_000.0 + 1.0) * 2.4).coerceAtMost(20.0)
        }
    }

    /** Popularity adjustment for a music song's play/view count, demoting obscure low-play uploads. */
    private fun musicSongPopularityBonus(playsText: String): Double {
        val plays = parseCompactCount(playsText)
        return when {
            plays <= 0L -> 0.0
            plays < 1_000L -> -20.0
            plays < 10_000L -> -10.0
            else -> (ln(plays.toDouble() / 1_000.0 + 1.0) * 1.8).coerceAtMost(16.0)
        }
    }

    /**
     * Popularity & authority bonus for a creator suggestion in [-46.0, 56.0].
     * Demotes YouTube auto-generated "- Topic" channels and secondary clip/updates/fan pages,
     * and gives verified / well-followed official creator channels authority over commentary videos.
     */
    fun creatorPopularityBonus(suggestion: CreatorSuggestion, followed: Boolean, query: String = ""): Double {
        var bonus = 0.0
        val isTopic = isAutoTopicChannel(suggestion.name)
        val isFan = query.isNotBlank() && isSecondaryFanChannel(query, suggestion.name, suggestion.handle)
        val subs = parseCompactCount(suggestion.subscribers)

        if (isTopic) bonus -= 34.0
        if (isFan) bonus -= 16.0

        val nonYtSource = suggestion.source.lowercase(Locale.ROOT) in setOf("rumble", "odysee", "peertube")
        if (subs >= 1_000L) {
            bonus += (ln(subs.toDouble() / 1_000.0 + 1.0) * 3.0).coerceAtMost(20.0)
        } else if (subs > 0L) {
            bonus -= 16.0
        } else if (nonYtSource && !isTopic && !isFan) {
            // Non-YouTube platforms (e.g. Rumble oEmbed) do not expose subscriber counts;
            // do not penalize official non-fan creator channels for absent count metadata.
            bonus += 12.0
        } else if (!suggestion.verified && !followed) {
            bonus -= 6.0
        }

        if (suggestion.verified) bonus += 12.0
        if (!isTopic && !isFan) {
            if (suggestion.verified || subs >= 50_000L) {
                bonus += 18.0
            } else if (subs >= 10_000L) {
                bonus += 10.0
            }
        }
        if (suggestion.avatarUrl.isNotBlank()) bonus += 3.0
        if (followed) bonus += 8.0
        if (query.isNotBlank() && detectQueryIntent(query) == QueryIntent.Creator) bonus += 16.0
        return bonus
    }

    /** Popularity/quality bonus for a music item, penalizing karaoke/tribute/cover/soundtrack noise. */
    fun musicQualityBonus(
        title: String,
        subtitle: String = "",
        hasArt: Boolean = true,
        inLibrary: Boolean = false,
        query: String = "",
    ): Double {
        val low = "${title.lowercase(Locale.ROOT)} ${subtitle.lowercase(Locale.ROOT)}"
        var bonus = if (hasArt) 4.0 else 0.0
        if (inLibrary) bonus += 10.0
        if ("karaoke" in low || "tribute" in low || "8-bit" in low || "ringtone" in low) bonus -= 25.0
        if ("lullaby" in low || "instrumental cover" in low) bonus -= 18.0
        if (query.isNotBlank()) bonus += soundtrackPenalty(query, title, subtitle)
        return bonus
    }

    /** Ranks Movies & TV catalog items by query relevance + IMDb rating/popularity + library presence. */
    fun rankCatalogItems(
        query: String,
        items: List<CatalogBrowseItem>,
        libraryImdbIds: Set<String>,
    ): List<CatalogBrowseItem> {
        if (items.size <= 1) return items
        val scored = items.mapIndexed { idx, item ->
            val rel = textRelevance(query, item.title, item.year?.toString().orEmpty())
            val inLib = item.inLibrary || item.imdbId.lowercase(Locale.ROOT) in libraryImdbIds
            val baseRel = if (rel > 0.0) rel else max(10.0, 22.0 - idx * 2.0)
            val score = baseRel + catalogPopularityBonus(item, inLib) - (idx * 0.45)
            Triple(item, rel, score)
        }
        // Drop unrelated unrated noise (e.g. Cinemeta false-positive foreign titles) when real matches exist
        val hasRealMatch = scored.any { it.second > 0.0 }
        val filtered = if (hasRealMatch) {
            scored.filter { (item, rel, _) -> rel > 0.0 || item.rating.isNotBlank() || item.inLibrary }
        } else {
            scored
        }
        return filtered.sortedByDescending { it.third }.map { it.first }
    }

    /** Ranks creators by query relevance + verified/follower authority + follow status. */
    fun rankCreators(
        query: String,
        creators: List<CreatorSuggestion>,
        followedIds: Set<String>,
        followedUrls: Set<String>,
    ): List<CreatorSuggestion> {
        if (creators.size <= 1) return creators
        return creators.mapIndexed { idx, c ->
            val rel = max(
                textRelevance(query, c.name, c.handle),
                textRelevance(query, c.handle.removePrefix("@"), c.name),
            )
            val baseRel = if (rel > 0.0) rel else max(14.0, 28.0 - idx * 2.0)
            val followed = c.id in followedIds || c.url.lowercase(Locale.ROOT) in followedUrls
            c to (baseRel + creatorPopularityBonus(c, followed, query) - idx * 0.4)
        }.sortedByDescending { it.second }.map { it.first }
    }

    /** Ranks external video results (YouTube, Rumble, Odysee, PeerTube) by relevance + quality. */
    fun rankVideos(query: String, items: List<DiscoverItem>): List<DiscoverItem> {
        if (items.size <= 1) return items
        return items.mapIndexed { idx, item ->
            val rel = textRelevance(query, item.title, item.creatorName)
            val baseRel = if (rel > 0.0) rel else max(16.0, 32.0 - idx * 1.5)
            var bonus = soundtrackPenalty(query, item.title, item.creatorName)
            if (item.thumbnail.isNotBlank()) bonus += 4.0
            if ((item.durationSec ?: 0L) >= 60L) bonus += 3.0
            if (item.inLibrary) bonus += 8.0
            item to (baseRel + bonus - idx * 0.35)
        }.sortedByDescending { it.second }.map { it.first }
    }

    /** Ranks YTM Music search results by relevance + plays/subscribers + demoting karaoke/tribute/soundtrack noise. */
    fun rankMusicResult(query: String, result: YtmSearchResult): YtmSearchResult {
        if (result.isEmpty) return result
        val rankedArtists = if (result.artists.size <= 1) {
            result.artists
        } else {
            result.artists.mapIndexed { idx, a ->
                val rel = textRelevance(query, a.name, a.subscribers)
                val baseRel = if (rel > 0.0) rel else max(16.0, 32.0 - idx * 2.0)
                val pop = musicArtistPopularityBonus(a.subscribers)
                val qual = musicQualityBonus(a.name, hasArt = a.artUrl.isNotBlank(), query = query)
                a to (baseRel + pop + qual - idx * 0.4)
            }.sortedByDescending { it.second }.map { it.first }
        }
        val rankedSongs = if (result.songs.size <= 1) {
            result.songs
        } else {
            result.songs.mapIndexed { idx, s ->
                val rel = textRelevance(query, s.title, "${s.artist} ${s.album}")
                val baseRel = if (rel > 0.0) rel else max(16.0, 32.0 - idx * 1.5)
                val pop = musicSongPopularityBonus(s.playsText)
                val qual = musicQualityBonus(s.title, s.artist, hasArt = s.artUrl.isNotBlank(), query = query)
                s to (baseRel + pop + qual - idx * 0.35)
            }.sortedByDescending { it.second }.map { it.first }
        }
        val rankedAlbums = if (result.albums.size <= 1) {
            result.albums
        } else {
            result.albums.mapIndexed { idx, alb ->
                val rel = textRelevance(query, alb.title, alb.artist)
                val baseRel = if (rel > 0.0) rel else max(16.0, 32.0 - idx * 1.5)
                val qual = musicQualityBonus(alb.title, alb.artist, hasArt = alb.artUrl.isNotBlank(), query = query)
                alb to (baseRel + qual - idx * 0.35)
            }.sortedByDescending { it.second }.map { it.first }
        }
        return result.copy(artists = rankedArtists, songs = rankedSongs, albums = rankedAlbums)
    }

    /** Computes section scores so the All tab dynamically shows the most relevant category first. */
    fun rankTopSections(
        query: String,
        matchedFilms: List<LibraryTile>,
        matchedAlbums: List<LibraryTile>,
        matchedTracks: List<TrackRow>,
        matchedClips: List<LibraryTile>,
        catalogItems: List<CatalogBrowseItem>,
        musicResult: YtmSearchResult,
        creators: List<CreatorSuggestion>,
        videos: List<DiscoverItem>,
        libraryImdbIds: Set<String>,
        followedIds: Set<String>,
        followedUrls: Set<String>,
    ): List<TopSectionKind> {
        val scores = linkedMapOf<TopSectionKind, Double>()
        val intent = detectQueryIntent(query)
        val isHandle = query.trim().startsWith("@")

        val libBest = maxOf(
            matchedFilms.firstOrNull()?.let { textRelevance(query, it.title) + 18.0 } ?: 0.0,
            matchedAlbums.firstOrNull()?.let { textRelevance(query, it.album.ifBlank { it.title }, it.artist) + 16.0 } ?: 0.0,
            matchedTracks.firstOrNull()?.let { textRelevance(query, it.name, "${it.artist} ${it.albumName}") + 14.0 } ?: 0.0,
            matchedClips.firstOrNull()?.let { textRelevance(query, it.title) + 14.0 } ?: 0.0,
        )
        scores[TopSectionKind.Library] = libBest

        val catBest = catalogItems.firstOrNull()?.let { cat ->
            val rel = textRelevance(query, cat.title, cat.year?.toString().orEmpty())
            val inLib = cat.inLibrary || cat.imdbId.lowercase(Locale.ROOT) in libraryImdbIds
            val intentBoost = if (intent == QueryIntent.MovieOrTv) 18.0 else 0.0
            if (rel > 0.0) rel + catalogPopularityBonus(cat, inLib) + intentBoost else 12.0 + catalogPopularityBonus(cat, inLib) * 0.4
        } ?: 0.0
        scores[TopSectionKind.Catalog] = if (isHandle) catBest * 0.2 else catBest

        val musicIntentBoost = if (intent == QueryIntent.Music) 18.0 else 0.0
        val musicBest = maxOf(
            musicResult.artists.firstOrNull()?.let { art ->
                val rel = textRelevance(query, art.name, art.subscribers)
                val pop = musicArtistPopularityBonus(art.subscribers)
                if (rel > 0.0) (rel + pop + musicIntentBoost).coerceAtLeast(0.0) else 12.0
            } ?: 0.0,
            musicResult.songs.firstOrNull()?.let { s ->
                val rel = textRelevance(query, s.title, s.artist)
                val pop = musicSongPopularityBonus(s.playsText)
                if (rel > 0.0) (rel + pop + musicQualityBonus(s.title, s.artist, query = query) + musicIntentBoost).coerceAtLeast(0.0) else 12.0
            } ?: 0.0,
            musicResult.albums.firstOrNull()?.let { alb ->
                val rel = textRelevance(query, alb.title, alb.artist)
                if (rel > 0.0) (rel + musicQualityBonus(alb.title, alb.artist, query = query) + musicIntentBoost).coerceAtLeast(0.0) else 10.0
            } ?: 0.0,
        )
        scores[TopSectionKind.Music] = if (isHandle) musicBest * 0.2 else musicBest

        val creatorBest = creators.firstOrNull()?.let { c ->
            val rel = max(
                textRelevance(query, c.name, c.handle),
                textRelevance(query, c.handle.removePrefix("@"), c.name),
            )
            val followed = c.id in followedIds || c.url.lowercase(Locale.ROOT) in followedUrls
            val base = if (rel > 0.0) rel else 16.0
            base + creatorPopularityBonus(c, followed, query) + (if (isHandle) 35.0 else 0.0)
        } ?: 0.0
        scores[TopSectionKind.Creators] = creatorBest

        val videoBest = videos.firstOrNull()?.let { v ->
            val rel = textRelevance(query, v.title, v.creatorName)
            val base = if (rel > 0.0) rel else 16.0
            base + (if (v.thumbnail.isNotBlank()) 6.0 else 0.0) + (if (v.inLibrary) 8.0 else 0.0)
        } ?: 0.0
        scores[TopSectionKind.Videos] = videoBest

        return TopSectionKind.entries.sortedByDescending { scores[it] ?: 0.0 }
    }

    /** Picks the single strongest cross-category Best Match hero card for [query]. */
    fun selectTopResult(
        query: String,
        matchedFilms: List<LibraryTile>,
        matchedAlbums: List<LibraryTile>,
        catalogItems: List<CatalogBrowseItem>,
        musicResult: YtmSearchResult,
        creators: List<CreatorSuggestion>,
        videos: List<DiscoverItem>,
        libraryImdbIds: Set<String>,
        followedIds: Set<String>,
        followedUrls: Set<String>,
    ): UnifiedTopResult? {
        val intent = detectQueryIntent(query)
        val candidates = ArrayList<UnifiedTopResult>(8)
        matchedFilms.firstOrNull()?.let { tile ->
            val rel = textRelevance(query, tile.title)
            if (rel >= 45.0) candidates += UnifiedTopResult.LibraryTitle(tile, rel + 18.0)
        }
        matchedAlbums.firstOrNull()?.let { alb ->
            val rel = textRelevance(query, alb.album.ifBlank { alb.title }, alb.artist)
            if (rel >= 45.0) candidates += UnifiedTopResult.LibraryAlbum(alb, rel + 16.0)
        }
        catalogItems.firstOrNull()?.let { cat ->
            val rel = textRelevance(query, cat.title, cat.year?.toString().orEmpty())
            val inLib = cat.inLibrary || cat.imdbId.lowercase(Locale.ROOT) in libraryImdbIds
            val intentBoost = if (intent == QueryIntent.MovieOrTv) 18.0 else 0.0
            if (rel >= 40.0) {
                candidates += UnifiedTopResult.CatalogMovie(cat, inLib, rel + catalogPopularityBonus(cat, inLib) + intentBoost)
            }
        }
        val musicIntentBoost = if (intent == QueryIntent.Music) 18.0 else 0.0
        musicResult.artists.firstOrNull()?.let { art ->
            val rel = textRelevance(query, art.name, art.subscribers)
            if (rel >= 55.0) {
                candidates += UnifiedTopResult.MusicArtist(art, rel + musicArtistPopularityBonus(art.subscribers) + musicIntentBoost)
            }
        }
        musicResult.songs.firstOrNull()?.let { song ->
            val rel = textRelevance(query, song.title, song.artist)
            if (rel >= 55.0) {
                candidates += UnifiedTopResult.MusicSong(
                    song,
                    rel + musicSongPopularityBonus(song.playsText) + musicQualityBonus(song.title, song.artist, query = query) + musicIntentBoost,
                )
            }
        }
        musicResult.albums.firstOrNull()?.let { alb ->
            val rel = textRelevance(query, alb.title, alb.artist)
            if (rel >= 55.0) {
                candidates += UnifiedTopResult.MusicAlbum(alb, rel + musicQualityBonus(alb.title, alb.artist, query = query) + musicIntentBoost)
            }
        }
        creators.firstOrNull()?.let { c ->
            val rel = max(
                textRelevance(query, c.name, c.handle),
                textRelevance(query, c.handle.removePrefix("@"), c.name),
            )
            if (rel >= 45.0) {
                val followed = c.id in followedIds || c.url.lowercase(Locale.ROOT) in followedUrls
                candidates += UnifiedTopResult.Creator(c, followed, rel + creatorPopularityBonus(c, followed, query))
            }
        }
        videos.firstOrNull()?.let { v ->
            val rel = textRelevance(query, v.title, v.creatorName)
            if (rel >= 45.0) {
                candidates += UnifiedTopResult.Video(
                    v,
                    rel + (if (v.thumbnail.isNotBlank()) 6.0 else 0.0) + soundtrackPenalty(query, v.title, v.creatorName),
                )
            }
        }
        return candidates.maxByOrNull { it.score }
    }

    /**
     * Suggests a likely spelling correction when [query] has a strong fuzzy/phonetic match
     * against one of [candidates] whose normalized text differs from [query].
     */
    fun didYouMean(query: String, candidates: List<String>): String? {
        val qNorm = normalize(query)
        if (qNorm.length < 4) return null
        if (candidates.any { normalize(it) == qNorm }) return null
        var bestTitle: String? = null
        var bestScore = 0.0
        for (raw in candidates) {
            val cNorm = normalize(raw)
            if (cNorm.isEmpty() || cNorm == qNorm || cNorm.contains(qNorm) || qNorm.contains(cNorm)) continue
            val dist = damerauLevenshtein(qNorm, cNorm, 2)
            val tri = trigramSimilarity(qNorm, cNorm)
            val phonMatch = phoneticKey(qNorm) == phoneticKey(cNorm) && qNorm.length >= 4
            if (dist <= 2 || (tri >= 0.62 && abs(qNorm.length - cNorm.length) <= 3) || phonMatch) {
                val score = (if (dist <= 2) 100.0 - dist * 15.0 else 0.0) + tri * 50.0 + (if (phonMatch) 20.0 else 0.0)
                if (score > bestScore) {
                    bestScore = score
                    bestTitle = raw.trim()
                }
            }
        }
        return bestTitle
    }
}

/** What [SearchRanking.matchLibrary] found, best match first in each list. */
class LibraryMatches(
    val albums: List<LibraryTile> = emptyList(),
    val tracks: List<TrackRow> = emptyList(),
    val films: List<LibraryTile> = emptyList(),
    val clips: List<LibraryTile> = emptyList(),
)

/** One Movies & TV search result: a library copy or a catalog title, with its text relevance to the query. */
sealed class WatchSearchHit {
    abstract val title: String
    abstract val relevance: Double

    data class Library(val tile: LibraryTile, override val relevance: Double) : WatchSearchHit() {
        override val title: String get() = tile.title
    }

    data class Catalog(val item: CatalogBrowseItem, override val relevance: Double) : WatchSearchHit() {
        override val title: String get() = item.title
    }
}

data class CatalogSearchStatus(val text: String, val loading: Boolean = false, val failed: Boolean = false)

enum class QueryIntent {
    General,
    Creator,
    MovieOrTv,
    Music,
}

enum class TopSectionKind {
    Library,
    Catalog,
    Music,
    Creators,
    Videos,
}

/** Unified cross-category Top Result hero item shown at the top of Mobile Search. */
sealed class UnifiedTopResult(val score: Double) {
    class LibraryTitle(val tile: LibraryTile, score: Double) : UnifiedTopResult(score)
    class LibraryAlbum(val album: LibraryTile, score: Double) : UnifiedTopResult(score)
    class CatalogMovie(val item: CatalogBrowseItem, val inLibrary: Boolean, score: Double) : UnifiedTopResult(score)
    class MusicArtist(val artist: YtmArtistSummary, score: Double) : UnifiedTopResult(score)
    class MusicSong(val song: YtmSongItem, score: Double) : UnifiedTopResult(score)
    class MusicAlbum(val album: YtmAlbumSummary, score: Double) : UnifiedTopResult(score)
    class Creator(val suggestion: CreatorSuggestion, val followed: Boolean, score: Double) : UnifiedTopResult(score)
    class Video(val item: DiscoverItem, score: Double) : UnifiedTopResult(score)
}

private val SEARCH_LINK_HEX_KEY_RE = Regex("^[0-9a-fA-F]{64}$")

internal fun isSearchLink(raw: String): Boolean {
    val trimmed = raw.trim()
    return trimmed.startsWith("peartube://", ignoreCase = true) ||
        trimmed.startsWith("http://", ignoreCase = true) ||
        trimmed.startsWith("https://", ignoreCase = true) ||
        SEARCH_LINK_HEX_KEY_RE.matches(trimmed)
}
