package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.lang.ref.WeakReference
import java.text.Normalizer
import java.util.Locale
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/** Search scores every text exactly as before titles were prepared once, see [FrozenSearchScore]. */
class SearchScoreUnchangedTest {
    private val titles = listOf(
        "Moonlight", "Moonrise Kingdom", "Dark of the Moon", "The Dark Side of the Moon", "The Waltons", "Interstellar",
        "The Lord of the Rings: The Fellowship of the Ring", "Schindler's List", "Schindler’s Ark", "12 Monkeys", "S.W.A.T.",
        "Sci-Fi Nights", "Science Fiction Theatre", "Nicholas Nickleby", "Michael Clayton", "Phantom Thread", "AC/DC Live",
        "Amélie", "Les Misérables", "Señorita Über Ångström", "İstanbul Işık", "ISTANBUL ışıklar", "Ελλάδα", "Война и мир",
        "千と千尋の神隠し", "東京 Tokyo Story", "ألف ليلة وليلة", "🎬 Movie Night 🌙", "🌙", "A", "It", "Up", "The The", "To the A",
        " ", "x".repeat(300), "Very long moon title ".repeat(200), "Moonlight", "Moonlight", "Episode One", "Dan Daniel Dave David",
    )
    private val films = LibraryCatalog.build(titles.mapIndexed { i, title ->
        Entry("k$i", "imdb:tt${1000 + i}", title, 5, "h$i", true, streamUrl = "", sourceKind = "channel", baseTitle = title,
            year = if (i % 3 == 0) null else "${1960 + i}")
    }).movies

    private val queries = titles.map { it.take(60) }.flatMap { t ->
        listOf(
            t, t.lowercase(), t.take(1), t.take(2), t.take(5), t.replace(" ", ""), t.take(2) + t.drop(3),
            if (t.length > 4) t.take(2) + t[3] + t[2] + t.drop(4) else t, t.replace('i', 'y'), "$t moon",
        )
    }.toSet() + listOf("", "  ", "the", "of the", "sci", "scifi", "ost", "film", "nick", "mike", "fantom thred", "waltns", "lordoftherings", "q".repeat(3000))

    @Test
    fun scoresRowsAndOrderAreTheSameAsBefore() {
        assertTrue("${queries.size} queries", queries.size >= 200)
        var rows = 0
        for (q in queries) {
            for ((i, title) in titles.withIndex()) for (second in listOf("", titles[(i * 5 + 1) % titles.size])) {
                val was = FrozenSearchScore.textRelevance(q, title, second)
                assertEquals("\"$q\" on \"$title\" + \"$second\"", was, SearchRanking.textRelevance(q, title, second), 0.0)
            }
            val before = films.map { it.key to FrozenSearchScore.textRelevance(q, it.title, it.year.orEmpty()) }
                .filter { it.second >= SearchRanking.MATCH_THRESHOLD }.sortedByDescending { it.second }
            val now = SearchRanking.watchSearchHits(q, films, emptyList()).map { (it as WatchSearchHit.Library).tile.key to it.relevance }
            assertEquals(q, before, now)
            rows += now.size
        }
        assertTrue("$rows rows", rows > 500)
    }

    /** A vault lock or an account switch replaces the library, and nothing may hold the old titles after it. */
    @Test
    fun searchKeepsNothingOfAReplacedLibrary() {
        fun library(title: String) = listOf(Entry("k", "imdb:tt1", title, 5, "h", true, streamUrl = "", sourceKind = "channel", baseTitle = title))
        var current = LibraryCatalog.build(library("Moonlight"))
        assertEquals(1, SearchRanking.watchSearchHits("moon", current.movies, emptyList()).size)
        val old = WeakReference(current.movies.first())
        current = LibraryCatalog.build(library("Quiet Harbour"), current)
        for (i in 0 until 50) {
            if (old.get() == null) break
            System.gc()
            Thread.sleep(20)
        }
        assertNull(old.get())
        assertTrue(SearchRanking.watchSearchHits("moon", current.movies, emptyList()).isEmpty())
    }
}

/**
 * Search's text score as it was at d4836b6f2, before titles were prepared once. When the score is changed on purpose,
 * delete this object and the test that uses it.
 */
private object FrozenSearchScore {
    private val DIACRITICS = Regex("\\p{Mn}+")
    private val NON_ALNUM = Regex("[^a-z0-9]+")
    private val POSSESSIVE = Regex("['\u2019]s\\b")
    private val LEADING_ARTICLE = Regex("^(?:the|a|an)\\s+")

    private val STOP_WORDS = setOf("the", "a", "an", "of", "and", "in", "to")
    private const val MATCH_THRESHOLD = 28.0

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

    fun phoneticKey(token: String): String {
        val s = normalize(token).replace(" ", "")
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
    fun trigramSimilarity(a: String, b: String): Double {
        if (a.isEmpty() || b.isEmpty()) return 0.0
        if (a == b) return 1.0
        val ta = trigrams(a)
        val tb = trigrams(b)
        if (ta.isEmpty() || tb.isEmpty()) return 0.0
        var common = 0
        for (g in ta) {
            if (g in tb) common++
        }
        return (2.0 * common) / (ta.size + tb.size)
    }

    private fun maxEditsFor(tokenLen: Int): Int = when {
        tokenLen <= 3 -> 0
        tokenLen <= 6 -> 1
        else -> 2
    }

    /** Score of one query token against candidate tokens in [0.0, 1.0]. */
    private fun tokenScore(qTok: String, qPhon: String, candTokens: List<String>, candPhons: List<String>): Double {
        var best = 0.0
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
            if (qPhon.length >= 3 && candPhons[i] == qPhon) {
                best = max(best, 0.74)
            }
        }
        if (best < 0.85) {
            SYNONYMS[qTok]?.forEach { syn ->
                if (candTokens.any { it == syn || it.startsWith(syn) }) {
                    best = max(best, 0.86)
                }
            }
        }
        return best
    }

    /**
     * Computes a relevance score in [0.0, 140.0] for a candidate's [primary] title and optional
     * [secondary] subtitle/artist/channel text against [query]. Returns 0.0 if unrelated.
     */
    fun textRelevance(query: String, primary: String, secondary: String = ""): Double {
        val qNorm = normalize(query)
        if (qNorm.isEmpty()) return 0.0
        val pNorm = normalize(primary)
        val sNorm = normalize(secondary)
        if (pNorm.isEmpty() && sNorm.isEmpty()) return 0.0

        val qStrip = LEADING_ARTICLE.replace(qNorm, "")
        val pStrip = LEADING_ARTICLE.replace(pNorm, "")

        val qCompact = qNorm.replace(" ", "")
        val pCompact = pNorm.replace(" ", "")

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

        val qTokens = qNorm.split(' ').filter { it.isNotEmpty() }
        val pTokens = pNorm.split(' ').filter { it.isNotEmpty() }
        val sTokens = sNorm.split(' ').filter { it.isNotEmpty() }
        val allTokens = if (sTokens.isEmpty()) pTokens else pTokens + sTokens
        if (qTokens.isEmpty() || allTokens.isEmpty()) return base

        val pPhons = pTokens.map { phoneticKey(it) }
        val allPhons = allTokens.map { phoneticKey(it) }

        var primarySum = 0.0
        var combinedSum = 0.0
        var matchedTokens = 0
        var meaningfulTokens = 0
        var meaningfulMatched = 0
        for (qt in qTokens) {
            val qp = phoneticKey(qt)
            val pScore = tokenScore(qt, qp, pTokens, pPhons)
            val cScore = if (sTokens.isEmpty()) pScore else max(pScore, tokenScore(qt, qp, allTokens, allPhons) * 0.90)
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

        // Whole-string trigram similarity catches merged/split typos ("nickfuentas" vs "nick fuentes")
        val triSim = max(trigramSimilarity(qNorm, pNorm), trigramSimilarity(qCompact, pCompact))

        // Stop words alone never match a query that has a meaningful word; merged or split typos of the
        // meaningful words ("waltns", "lordoftherings") still pass through the trigram check on those words.
        if (base == 0.0 && meaningfulTokens > 0 && meaningfulMatched == 0 &&
            meaningfulTrigramSimilarity(qTokens, pTokens) < 0.52
        ) {
            return 0.0
        }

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

    private fun meaningfulTrigramSimilarity(qTokens: List<String>, pTokens: List<String>): Double {
        val q = qTokens.filterNot { it in STOP_WORDS }.joinToString("")
        val p = pTokens.filterNot { it in STOP_WORDS }.joinToString("")
        return trigramSimilarity(q, p)
    }
}
