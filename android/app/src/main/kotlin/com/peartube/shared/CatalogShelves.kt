package com.peartube.shared

import com.peartube.app.CatalogBrowseItem
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import kotlin.math.abs
import kotlin.random.Random

/**
 * Specification for a curated discovery shelf backed by `/v1/catalog/browse`.
 */
data class CatalogShelfSpec(
    val id: String,
    val title: String,
    val type: String,
    val list: String = "top",
    val genre: String = "",
    val seedImdb: String = "",
)

/**
 * Live state of a curated catalog shelf supporting infinite horizontal pagination
 * and zero cross-shelf duplicates.
 */
data class CatalogShelf(
    val id: String,
    val title: String,
    val type: String,
    val list: String = "top",
    val genre: String = "",
    val seedImdb: String = "",
    val items: List<CatalogBrowseItem> = emptyList(),
    val loadingMore: Boolean = false,
    val hasMore: Boolean = true,
    val nextSkip: Int = 0,
)

/**
 * Pure, unit-testable shelf curation, genre chips, and zero-duplicate pagination rules.
 */
object CatalogShelfLogic {
    val HOME_SHELF_SPECS: List<CatalogShelfSpec> = listOf(
        CatalogShelfSpec("home_trending_movies", "Trending Movies", type = "movie", list = "top"),
        CatalogShelfSpec("home_trending_series", "Trending TV Shows", type = "series", list = "top"),
        CatalogShelfSpec("home_scifi_movies", "Sci-Fi & Future Cinema", type = "movie", list = "top", genre = "Sci-Fi"),
        CatalogShelfSpec("home_drama_series", "Acclaimed Drama Series", type = "series", list = "imdbRating", genre = "Drama"),
        CatalogShelfSpec("home_action_movies", "Action & Adventure", type = "movie", list = "top", genre = "Action"),
        CatalogShelfSpec("home_crime_series", "Crime & Mystery Series", type = "series", list = "top", genre = "Crime"),
        CatalogShelfSpec("home_thriller_movies", "Edge-of-Your-Seat Thrillers", type = "movie", list = "top", genre = "Thriller"),
        CatalogShelfSpec("home_comedy_series", "Comedy Series", type = "series", list = "top", genre = "Comedy"),
        CatalogShelfSpec("home_top_rated_movies", "Critically Acclaimed Films", type = "movie", list = "imdbRating"),
        CatalogShelfSpec("home_scifi_series", "Sci-Fi & Fantasy Series", type = "series", list = "top", genre = "Sci-Fi"),
        CatalogShelfSpec("home_mystery_movies", "Mystery & Detective Films", type = "movie", list = "top", genre = "Mystery"),
        CatalogShelfSpec("home_thriller_series", "Binge-Worthy Thriller Series", type = "series", list = "top", genre = "Thriller"),
        CatalogShelfSpec("home_horror_movies", "Horror & Midnight Cinema", type = "movie", list = "top", genre = "Horror"),
        CatalogShelfSpec("home_top_rated_series", "Highest Rated TV Series", type = "series", list = "imdbRating"),
        CatalogShelfSpec("home_docs_movies", "Documentaries & True Stories", type = "movie", list = "top", genre = "Documentary"),
        CatalogShelfSpec("home_fantasy_movies", "Epic Fantasy & Adventure", type = "movie", list = "top", genre = "Fantasy"),
        CatalogShelfSpec("home_action_series", "Action & Spy Series", type = "series", list = "top", genre = "Action"),
        CatalogShelfSpec("home_comedy_movies", "Comedy Films", type = "movie", list = "top", genre = "Comedy"),
        CatalogShelfSpec("home_docs_series", "Docuseries & Real World", type = "series", list = "top", genre = "Documentary"),
        CatalogShelfSpec("home_animation_movies", "Animation & Family", type = "movie", list = "top", genre = "Animation"),
    )

    val DISCOVER_MOVIE_SHELF_SPECS: List<CatalogShelfSpec> = listOf(
        CatalogShelfSpec("disc_m_top", "Trending Movies", type = "movie", list = "top"),
        CatalogShelfSpec("disc_m_rated", "Top Rated Cinema", type = "movie", list = "imdbRating"),
        CatalogShelfSpec("disc_m_action", "Action", type = "movie", list = "top", genre = "Action"),
        CatalogShelfSpec("disc_m_scifi", "Sci-Fi", type = "movie", list = "top", genre = "Sci-Fi"),
        CatalogShelfSpec("disc_m_thriller", "Thriller", type = "movie", list = "top", genre = "Thriller"),
        CatalogShelfSpec("disc_m_drama", "Drama", type = "movie", list = "top", genre = "Drama"),
        CatalogShelfSpec("disc_m_comedy", "Comedy", type = "movie", list = "top", genre = "Comedy"),
        CatalogShelfSpec("disc_m_horror", "Horror", type = "movie", list = "top", genre = "Horror"),
        CatalogShelfSpec("disc_m_crime", "Crime & Noir", type = "movie", list = "top", genre = "Crime"),
        CatalogShelfSpec("disc_m_mystery", "Mystery", type = "movie", list = "top", genre = "Mystery"),
        CatalogShelfSpec("disc_m_fantasy", "Fantasy", type = "movie", list = "top", genre = "Fantasy"),
        CatalogShelfSpec("disc_m_adventure", "Adventure", type = "movie", list = "top", genre = "Adventure"),
        CatalogShelfSpec("disc_m_bio", "Biography", type = "movie", list = "top", genre = "Biography"),
        CatalogShelfSpec("disc_m_history", "History & War", type = "movie", list = "top", genre = "History"),
        CatalogShelfSpec("disc_m_doc", "Documentary", type = "movie", list = "top", genre = "Documentary"),
        CatalogShelfSpec("disc_m_anim", "Animation", type = "movie", list = "top", genre = "Animation"),
    )

    val DISCOVER_SERIES_SHELF_SPECS: List<CatalogShelfSpec> = listOf(
        CatalogShelfSpec("disc_s_top", "Trending TV Shows", type = "series", list = "top"),
        CatalogShelfSpec("disc_s_rated", "Highest Rated Series", type = "series", list = "imdbRating"),
        CatalogShelfSpec("disc_s_drama", "Drama", type = "series", list = "top", genre = "Drama"),
        CatalogShelfSpec("disc_s_scifi", "Sci-Fi & Fantasy", type = "series", list = "top", genre = "Sci-Fi"),
        CatalogShelfSpec("disc_s_crime", "Crime & Mystery", type = "series", list = "top", genre = "Crime"),
        CatalogShelfSpec("disc_s_mystery", "Mystery", type = "series", list = "top", genre = "Mystery"),
        CatalogShelfSpec("disc_s_comedy", "Comedy", type = "series", list = "top", genre = "Comedy"),
        CatalogShelfSpec("disc_s_action", "Action & Adventure", type = "series", list = "top", genre = "Action"),
        CatalogShelfSpec("disc_s_thriller", "Thriller", type = "series", list = "top", genre = "Thriller"),
        CatalogShelfSpec("disc_s_horror", "Horror", type = "series", list = "top", genre = "Horror"),
        CatalogShelfSpec("disc_s_fantasy", "Fantasy", type = "series", list = "top", genre = "Fantasy"),
        CatalogShelfSpec("disc_s_adventure", "Adventure", type = "series", list = "top", genre = "Adventure"),
        CatalogShelfSpec("disc_s_doc", "Docuseries", type = "series", list = "top", genre = "Documentary"),
        CatalogShelfSpec("disc_s_anim", "Animation", type = "series", list = "top", genre = "Animation"),
    )

    val DISCOVER_GENRES: List<Pair<String, String>> = listOf(
        "" to "All",
        "Action" to "Action",
        "Sci-Fi" to "Sci-Fi",
        "Thriller" to "Thriller",
        "Drama" to "Drama",
        "Crime" to "Crime",
        "Mystery" to "Mystery",
        "Comedy" to "Comedy",
        "Horror" to "Horror",
        "Fantasy" to "Fantasy",
        "Adventure" to "Adventure",
        "Biography" to "Biography",
        "History" to "History",
        "Animation" to "Animation",
        "Documentary" to "Documentary",
    )

    private fun normalizeExcludedId(raw: String): String {
        val trimmed = raw.trim().lowercase(Locale.ROOT)
        if (trimmed.startsWith("imdb:")) {
            return trimmed.removePrefix("imdb:").substringBefore(':').trim()
        }
        return trimmed
    }

    fun normalizedKey(item: CatalogBrowseItem): String {
        val cleanImdb = item.imdbId
            .trim()
            .removePrefix("imdb:")
            .substringBefore(':')
            .trim()
            .lowercase(Locale.ROOT)
        if (cleanImdb.isNotEmpty()) return cleanImdb
        return "${item.type.trim().lowercase(Locale.ROOT)}:${item.title.trim().lowercase(Locale.ROOT)}:${item.year ?: 0}"
    }

    fun deduplicateShelves(
        rawShelves: List<CatalogShelf>,
        excludedIds: Set<String> = emptySet(),
    ): List<CatalogShelf> {
        val seen = HashSet<String>(excludedIds.size + rawShelves.size * 16)
        for (raw in excludedIds) {
            val norm = normalizeExcludedId(raw)
            if (norm.isNotEmpty()) seen.add(norm)
        }
        return rawShelves.map { shelf ->
            val unique = ArrayList<CatalogBrowseItem>(shelf.items.size)
            for (item in shelf.items) {
                val key = normalizedKey(item)
                if (seen.add(key)) {
                    unique.add(item)
                }
            }
            shelf.copy(items = unique)
        }
    }

    fun mergePageItems(
        existing: List<CatalogBrowseItem>,
        incoming: List<CatalogBrowseItem>,
        globalExcludedIds: Set<String> = emptySet(),
    ): List<CatalogBrowseItem> {
        val seen = HashSet<String>(globalExcludedIds.size + existing.size + incoming.size)
        for (raw in globalExcludedIds) {
            val norm = normalizeExcludedId(raw)
            if (norm.isNotEmpty()) seen.add(norm)
        }
        val out = ArrayList<CatalogBrowseItem>(existing.size + incoming.size)
        for (item in existing) {
            seen.add(normalizedKey(item))
            out.add(item)
        }
        for (item in incoming) {
            val key = normalizedKey(item)
            if (seen.add(key)) {
                out.add(item)
            }
        }
        return out
    }

    private fun fnv1a64(input: String): Long {
        var hash = 0xcbf29ce484222325uL.toLong()
        val prime = 0x100000001b3L
        for (byte in input.toByteArray(Charsets.UTF_8)) {
            hash = (hash xor (byte.toLong() and 0xffL)) * prime
        }
        return hash
    }

    internal fun mixSessionSeed(sessionSeed: Long, scopeKey: String): Long {
        var z = sessionSeed xor fnv1a64(scopeKey)
        z += 0x9e3779b97f4a7c15uL.toLong()
        z = (z xor (z ushr 30)) * 0xbf58476d1ce4e5b9uL.toLong()
        z = (z xor (z ushr 27)) * 0x94d049bb133111ebuL.toLong()
        return z xor (z ushr 31)
    }

    fun <T> shuffleForSession(
        items: List<T>,
        sessionSeed: Long,
        scopeKey: String,
    ): List<T> {
        if (items.size <= 1) return items
        val out = ArrayList(items)
        val rng = Random(mixSessionSeed(sessionSeed, scopeKey))
        for (i in out.lastIndex downTo 1) {
            val j = rng.nextInt(i + 1)
            if (j != i) {
                val tmp = out[i]
                out[i] = out[j]
                out[j] = tmp
            }
        }
        return out
    }
}

/**
 * Unified recently-watched record covering local library titles, external catalog streams,
 * and external creator videos.
 */
data class RecentWatchEntry(
    val id: String,
    val kind: String,
    val title: String,
    val subtitle: String = "",
    val imdbId: String = "",
    val mediaType: String = "movie",
    val entryKey: String = "",
    val externalUrl: String = "",
    val source: String = "",
    val backdropUrl: String = "",
    val thumbnailUrl: String = "",
    val year: Int? = null,
    val season: Int? = null,
    val episode: Int? = null,
    val genres: List<String> = emptyList(),
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val watchedAtMs: Long = 0L,
) {
    val progressFraction: Float
        get() = if (durationMs > 0L && positionMs > 0L) {
            (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
        } else {
            0f
        }

    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("kind", kind)
        .put("title", title)
        .put("subtitle", subtitle)
        .put("imdbId", imdbId)
        .put("mediaType", mediaType)
        .put("entryKey", entryKey)
        .put("externalUrl", externalUrl)
        .put("source", source)
        .put("backdropUrl", backdropUrl)
        .put("thumbnailUrl", thumbnailUrl)
        .apply {
            if (year != null && year > 0) put("year", year)
            if (season != null && season > 0) put("season", season)
            if (episode != null && episode > 0) put("episode", episode)
            if (genres.isNotEmpty()) {
                val arr = JSONArray()
                genres.forEach { g -> if (g.isNotBlank()) arr.put(g.trim()) }
                put("genres", arr)
            }
        }
        .put("positionMs", positionMs.coerceAtLeast(0L))
        .put("durationMs", durationMs.coerceAtLeast(0L))
        .put("watchedAtMs", watchedAtMs.coerceAtLeast(0L))

    companion object {
        fun fromJson(obj: JSONObject): RecentWatchEntry? {
            val id = obj.optString("id", "").trim()
            val title = obj.optString("title", "").trim()
            if (id.isEmpty() || title.isEmpty()) return null
            val kind = obj.optString("kind", "").trim().ifBlank { "catalog" }
            val genresArr = obj.optJSONArray("genres")
            val genres = if (genresArr == null) {
                emptyList()
            } else {
                buildList(genresArr.length()) {
                    for (i in 0 until genresArr.length()) {
                        val g = genresArr.optString(i, "").trim()
                        if (g.isNotEmpty()) add(g)
                    }
                }
            }
            val year = obj.optInt("year", 0).takeIf { it > 0 }
            val season = obj.optInt("season", 0).takeIf { it > 0 }
            val episode = obj.optInt("episode", 0).takeIf { it > 0 }
            return RecentWatchEntry(
                id = id,
                kind = kind,
                title = title,
                subtitle = obj.optString("subtitle", "").trim(),
                imdbId = obj.optString("imdbId", "").trim(),
                mediaType = obj.optString("mediaType", "movie").trim().ifBlank { "movie" },
                entryKey = obj.optString("entryKey", "").trim(),
                externalUrl = obj.optString("externalUrl", "").trim(),
                source = obj.optString("source", "").trim(),
                backdropUrl = obj.optString("backdropUrl", "").trim(),
                thumbnailUrl = obj.optString("thumbnailUrl", "").trim(),
                year = year,
                season = season,
                episode = episode,
                genres = genres,
                positionMs = obj.optLong("positionMs", 0L).coerceAtLeast(0L),
                durationMs = obj.optLong("durationMs", 0L).coerceAtLeast(0L),
                watchedAtMs = obj.optLong("watchedAtMs", 0L).coerceAtLeast(0L),
            )
        }
    }
}

/**
 * Pure immutable persistence and resume rules for recently watched media.
 */
object RecentWatchStoreLogic {
    const val MAX_ITEMS = 200
    private const val MIN_RESUME_POSITION_MS = 5_000L
    private const val MAX_RESUME_FRACTION = 0.95

    /** A 0 position for the same episode keeps the old one, unless [atStart]: the user went back to the start. */
    fun upsert(
        existing: List<RecentWatchEntry>,
        entry: RecentWatchEntry,
        maxItems: Int = MAX_ITEMS,
        atStart: Boolean = false,
    ): List<RecentWatchEntry> {
        val cleanId = entry.id.trim()
        if (cleanId.isEmpty() || entry.title.isBlank()) return existing
        val prev = existing.firstOrNull { it.id == cleanId }
        val episodeSwitched = prev != null &&
            (prev.season != null || prev.episode != null || entry.season != null || entry.episode != null) &&
            (prev.season != entry.season || prev.episode != entry.episode)

        val nextPositionMs = when {
            episodeSwitched || atStart -> entry.positionMs.coerceAtLeast(0L)
            entry.positionMs > 0L -> entry.positionMs
            else -> prev?.positionMs ?: 0L
        }
        val nextDurationMs = when {
            episodeSwitched -> entry.durationMs.coerceAtLeast(0L)
            entry.durationMs > 0L -> entry.durationMs
            else -> prev?.durationMs ?: 0L
        }
        val cleanGenres = entry.genres.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        val merged = entry.copy(
            id = cleanId,
            title = entry.title.trim(),
            subtitle = entry.subtitle.trim().ifBlank { if (episodeSwitched) "" else prev?.subtitle.orEmpty() },
            imdbId = entry.imdbId.trim().ifBlank { prev?.imdbId.orEmpty() },
            mediaType = entry.mediaType.trim().lowercase(Locale.ROOT).ifBlank { prev?.mediaType ?: "movie" },
            entryKey = entry.entryKey.trim().ifBlank { prev?.entryKey.orEmpty() },
            externalUrl = entry.externalUrl.trim().ifBlank { prev?.externalUrl.orEmpty() },
            source = entry.source.trim().ifBlank { prev?.source.orEmpty() },
            backdropUrl = entry.backdropUrl.trim().ifBlank { prev?.backdropUrl.orEmpty() },
            thumbnailUrl = entry.thumbnailUrl.trim().ifBlank { prev?.thumbnailUrl.orEmpty() },
            year = entry.year ?: prev?.year,
            season = entry.season ?: if (episodeSwitched) null else prev?.season,
            episode = entry.episode ?: if (episodeSwitched) null else prev?.episode,
            genres = cleanGenres.ifEmpty { prev?.genres.orEmpty() },
            positionMs = nextPositionMs,
            durationMs = nextDurationMs,
            watchedAtMs = if (entry.watchedAtMs > 0L) entry.watchedAtMs else maxOf(prev?.watchedAtMs ?: 0L, System.currentTimeMillis()),
        )
        return (listOf(merged) + existing.filterNot { it.id == cleanId })
            .sortedByDescending { it.watchedAtMs }
            .take(maxItems.coerceAtLeast(1))
    }

    fun remove(existing: List<RecentWatchEntry>, id: String): List<RecentWatchEntry> =
        existing.filterNot { it.id == id }

    fun isResumable(entry: RecentWatchEntry): Boolean {
        if (entry.positionMs < MIN_RESUME_POSITION_MS) return false
        if (entry.durationMs <= 0L) return true
        val fraction = entry.positionMs.toDouble() / entry.durationMs.toDouble()
        return fraction < MAX_RESUME_FRACTION
    }

    fun resumePositionMs(entry: RecentWatchEntry): Long =
        if (isResumable(entry)) entry.positionMs else 0L

    fun toJsonString(items: List<RecentWatchEntry>): String {
        val arr = JSONArray()
        items.forEach { arr.put(it.toJson()) }
        return JSONObject()
            .put("version", 1)
            .put("items", arr)
            .toString()
    }

    fun fromJsonString(raw: String): List<RecentWatchEntry> = runCatching {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        val obj = JSONObject(trimmed)
        val arr = obj.optJSONArray("items") ?: return emptyList()
        val seen = HashSet<String>(arr.length())
        buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val entry = arr.optJSONObject(i)?.let(RecentWatchEntry::fromJson) ?: continue
                if (seen.add(entry.id)) add(entry)
            }
        }.sortedByDescending { it.watchedAtMs }.take(MAX_ITEMS)
    }.getOrDefault(emptyList())
}

/**
 * Pure recommendation shelf builder derived from recently watched movies and shows.
 */
object BecauseYouWatchedLogic {
    private val EPISODE_SUFFIX_REGEX = Regex(
        """(?:\s*[-–—·•:]?\s*(?:\(?\bS\d{1,2}\s*E\d{1,3}\b\)?|\bSeason\s+\d+\s+Episode\s+\d+\b)).*$""",
        RegexOption.IGNORE_CASE,
    )

    fun normalizeImdbId(raw: String): String {
        val cleaned = raw.trim()
            .removePrefix("imdb:")
            .substringBefore(':')
            .trim()
            .lowercase(Locale.ROOT)
        return if (cleaned.startsWith("tt") && cleaned.length > 2) cleaned else ""
    }

    fun stripEpisodeSuffix(title: String): String {
        val stripped = title.replace(EPISODE_SUFFIX_REGEX, "").trim()
        return stripped.ifBlank { title.trim() }
    }

    fun buildSpecs(
        recent: List<RecentWatchEntry>,
        typeFilter: String? = null,
        maxShelves: Int = 3,
    ): List<CatalogShelfSpec> {
        if (maxShelves <= 0 || recent.isEmpty()) return emptyList()
        val normFilter = typeFilter?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() }
        val seenImdb = HashSet<String>()
        val seenTypeGenre = HashSet<Pair<String, String>>()
        val specs = ArrayList<CatalogShelfSpec>(maxShelves)

        for (entry in recent.sortedByDescending { it.watchedAtMs }) {
            val normImdb = normalizeImdbId(entry.imdbId)
            if (normImdb.isEmpty() || !seenImdb.add(normImdb)) continue
            val primaryGenre = entry.genres.firstOrNull { it.isNotBlank() }?.trim() ?: continue
            val mediaType = if (
                entry.mediaType.equals("series", ignoreCase = true) ||
                entry.season != null ||
                entry.episode != null
            ) {
                "series"
            } else {
                "movie"
            }
            if (normFilter != null && mediaType != normFilter) continue
            val typeGenreKey = mediaType to primaryGenre.lowercase(Locale.ROOT)
            if (!seenTypeGenre.add(typeGenreKey)) continue

            val cleanTitle = stripEpisodeSuffix(entry.title)
            specs.add(
                CatalogShelfSpec(
                    id = "byw_$normImdb",
                    title = "Because you watched $cleanTitle",
                    type = mediaType,
                    list = "imdbRating",
                    genre = primaryGenre,
                    seedImdb = normImdb,
                ),
            )
            if (specs.size >= maxShelves) break
        }
        return specs
    }

    fun watchedImdbIds(recent: List<RecentWatchEntry>): Set<String> {
        val out = HashSet<String>(recent.size)
        for (entry in recent) {
            val norm = normalizeImdbId(entry.imdbId)
            if (norm.isNotEmpty()) out.add(norm)
        }
        return out
    }
}

/**
 * Pure query-plan and ranking logic for "Similar Movies" / "Similar Shows" shelves.
 */
object SimilarTitlesLogic {
    data class SimilarQuerySpec(
        val type: String,
        val list: String,
        val genre: String,
    )

    /**
     * A Similar list may be kept for the session only after a final engine answer.
     * `engineProvisional` is null when the engine was not reached (relay failure), true when it
     * answered with a provisional list, and false for a final answer. Titles without an IMDb ID
     * never ask the engine, so their genre-row list is final.
     */
    fun canPinSimilar(hasImdb: Boolean, engineProvisional: Boolean?): Boolean =
        !hasImdb || engineProvisional == false

    private val CANONICAL_GENRES: List<String> = listOf(
        "Action",
        "Adventure",
        "Animation",
        "Biography",
        "Comedy",
        "Crime",
        "Documentary",
        "Drama",
        "Fantasy",
        "History",
        "Horror",
        "Mystery",
        "Romance",
        "Sci-Fi",
        "Thriller",
        "Family",
        "War",
        "Western",
        "Music",
    )

    private val CANONICAL_BY_LOWER: Map<String, String> = buildMap {
        for (g in CANONICAL_GENRES) {
            put(g.lowercase(Locale.ROOT), g)
        }
        put("science fiction", "Sci-Fi")
        put("sci-fi & fantasy", "Sci-Fi")
        put("sci-fi and fantasy", "Sci-Fi")
        put("scifi", "Sci-Fi")
        put("action & adventure", "Action")
        put("action and adventure", "Action")
    }

    fun normalizeGenre(raw: String): String? {
        val clean = raw.trim().lowercase(Locale.ROOT)
        if (clean.isEmpty()) return null
        return CANONICAL_BY_LOWER[clean]
    }

    private fun canonicalGenreKey(raw: String): String =
        normalizeGenre(raw)?.lowercase(Locale.ROOT) ?: raw.trim().lowercase(Locale.ROOT)

    fun buildQuerySpecs(
        mediaType: String,
        genres: List<String>,
    ): List<SimilarQuerySpec> {
        val normType = if (mediaType.trim().equals("series", ignoreCase = true)) "series" else "movie"
        val canonical = genres.mapNotNull(::normalizeGenre).distinct().take(2)
        return when {
            canonical.size >= 2 -> listOf(
                SimilarQuerySpec(type = normType, list = "top", genre = canonical[0]),
                SimilarQuerySpec(type = normType, list = "imdbRating", genre = canonical[0]),
                SimilarQuerySpec(type = normType, list = "top", genre = canonical[1]),
            )
            canonical.size == 1 -> listOf(
                SimilarQuerySpec(type = normType, list = "top", genre = canonical[0]),
                SimilarQuerySpec(type = normType, list = "imdbRating", genre = canonical[0]),
            )
            else -> listOf(
                SimilarQuerySpec(type = normType, list = "top", genre = ""),
                SimilarQuerySpec(type = normType, list = "imdbRating", genre = ""),
            )
        }
    }

    private fun metadataRichness(item: CatalogBrowseItem): Int {
        var score = item.genres.size * 2
        if (item.poster.isNotBlank()) score += 2
        if (item.backdrop.isNotBlank()) score += 2
        if (item.rating.isNotBlank()) score += 2
        if (item.description.isNotBlank()) score += 1
        if (item.runtime.isNotBlank()) score += 1
        if (item.year != null && item.year > 0) score += 1
        if (item.inLibrary) score += 1
        return score
    }

    private data class ScoredSimilar(
        val key: String,
        val item: CatalogBrowseItem,
        val score: Double,
    )

    fun rankSimilar(
        targetImdbId: String,
        targetTitle: String,
        targetType: String,
        targetGenres: List<String>,
        targetYear: Int?,
        candidates: List<CatalogBrowseItem>,
        sessionSeed: Long,
        limit: Int = 18,
    ): List<CatalogBrowseItem> {
        if (limit <= 0 || candidates.isEmpty()) return emptyList()

        val normTargetImdb = BecauseYouWatchedLogic.normalizeImdbId(targetImdbId)
        val normTargetType = if (targetType.trim().equals("series", ignoreCase = true)) "series" else "movie"
        val normTargetTitle = targetTitle.trim().lowercase(Locale.ROOT)
        val normTargetScope = normTargetImdb.ifEmpty { "$normTargetType:$normTargetTitle" }

        val targetGenreList = targetGenres.map(::canonicalGenreKey).filter { it.isNotEmpty() }.distinct()
        val targetGenreSet = targetGenreList.toSet()
        val primaryTargetGenre = targetGenreList.firstOrNull()

        val deduped = LinkedHashMap<String, CatalogBrowseItem>(candidates.size)
        for (cand in candidates) {
            val candImdb = BecauseYouWatchedLogic.normalizeImdbId(cand.imdbId)
            val candType = if (cand.type.trim().equals("series", ignoreCase = true)) "series" else "movie"
            val candTitle = cand.title.trim().lowercase(Locale.ROOT)
            if (normTargetImdb.isNotEmpty() && candImdb == normTargetImdb) continue
            if (normTargetTitle.isNotEmpty() && candType == normTargetType && candTitle == normTargetTitle) continue

            val key = CatalogShelfLogic.normalizedKey(cand)
            val prev = deduped[key]
            if (prev == null || metadataRichness(cand) > metadataRichness(prev)) {
                deduped[key] = cand
            }
        }

        if (deduped.isEmpty()) return emptyList()

        val scored = ArrayList<ScoredSimilar>(deduped.size)
        for ((candKey, cand) in deduped) {
            var score = 0.0

            val candGenres = cand.genres.map(::canonicalGenreKey).filter { it.isNotEmpty() }.toSet()
            if (targetGenreSet.isNotEmpty() && candGenres.isNotEmpty()) {
                val shared = targetGenreSet.count { it in candGenres }
                val union = targetGenreSet.size + candGenres.size - shared
                if (union > 0) {
                    score += (shared.toDouble() / union.toDouble()) * 5.0
                }
                if (primaryTargetGenre != null && primaryTargetGenre in candGenres) {
                    score += 1.5
                }
                if (shared >= 2) {
                    score += 1.2
                }
            }

            val candYear = cand.year
            if (targetYear != null && targetYear > 0 && candYear != null && candYear > 0) {
                val diff = abs(targetYear - candYear)
                score += when {
                    diff <= 3 -> 1.0
                    diff <= 8 -> 0.6
                    diff <= 15 -> 0.25
                    else -> 0.0
                }
            }

            val parsedRating = cand.rating.trim().toDoubleOrNull()?.takeIf { it.isFinite() }
            if (parsedRating != null) {
                score += ((parsedRating - 5.5).coerceIn(0.0, 4.5)) * 0.35
            }

            val jitter = Random(CatalogShelfLogic.mixSessionSeed(sessionSeed, "sim:$normTargetScope:$candKey")).nextDouble() * 0.45
            score += jitter

            scored.add(ScoredSimilar(key = candKey, item = cand, score = score))
        }

        scored.sortWith(compareByDescending<ScoredSimilar> { it.score }.thenBy { it.key })
        return scored.take(limit).map { it.item }
    }
}
