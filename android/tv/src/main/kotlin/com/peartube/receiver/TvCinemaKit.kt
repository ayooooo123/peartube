package com.peartube.receiver

import android.text.format.DateFormat
import androidx.compose.animation.Crossfade
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusGroup
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.CatalogBrowseItem
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlin.math.roundToLong

/**
 * Persistent Recently Watched item covering local Library media, Discover/External movies & shows,
 * and external videos (YouTube/Rumble/Odysee/PeerTube).
 */
data class TvRecentWatchItem(
    val id: String,
    val kind: String, // "library" | "catalog" | "external_video"
    val title: String,
    val subtitle: String = "",
    val imdbId: String = "",
    val mediaType: String = "movie", // "movie" | "series" | "video"
    val entryKey: String = "",
    val tileKey: String = "",
    val externalUrl: String = "",
    val source: String = "",
    val backdropUrl: String = "",
    val thumbnailUrl: String = "",
    val year: Int? = null,
    val season: Int? = null,
    val episode: Int? = null,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val watchedAtMs: Long = 0L,
) {
    val progressFraction: Float
        get() = if (durationMs > 0L) (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f) else 0f

    val remainingMs: Long?
        get() = if (durationMs > 0L && positionMs > 0L && positionMs < durationMs - 30_000L) {
            (durationMs - positionMs).coerceAtLeast(60_000L)
        } else {
            null
        }
}

enum class TvWatchHistoryFilter(val label: String) {
    All("All"),
    InProgress("In Progress"),
    MoviesAndShows("Movies & Shows"),
    Videos("Videos"),
}

object TvRecentWatchLogic {
    const val MAX_ITEMS = 200
    private val TRAILING_EPISODE_RE = Regex(
        """\s*(?:[·\-]\s*)?(?:S\d{1,2}\s*E\d{1,3}|\d{1,2}x\d{1,3})\b.*$""",
        RegexOption.IGNORE_CASE,
    )

    fun normalizeImdbId(raw: String): String =
        raw.trim().removePrefix("imdb:").substringBefore(':').trim().lowercase(Locale.ROOT)

    fun stripEpisodeSuffix(title: String): String =
        title.trim().replace(TRAILING_EPISODE_RE, "").trim().ifBlank { title.trim() }

    fun isResumable(positionMs: Long, durationMs: Long): Boolean {
        if (positionMs < 5_000L) return false
        if (durationMs <= 0L) return true
        return positionMs < durationMs - 30_000L && (positionMs.toFloat() / durationMs.toFloat()) < 0.96f
    }

    fun resumePositionMs(item: TvRecentWatchItem?): Long {
        if (item == null) return 0L
        return if (isResumable(item.positionMs, item.durationMs)) item.positionMs else 0L
    }

    fun resumePositionMs(
        items: List<TvRecentWatchItem>,
        id: String = "",
        imdbId: String = "",
        season: Int? = null,
        episode: Int? = null,
        entryKey: String = "",
        externalUrl: String = "",
    ): Long {
        val cleanId = id.trim()
        val cleanImdb = normalizeImdbId(imdbId)
        val cleanEntryKey = entryKey.trim()
        val cleanExtUrl = externalUrl.trim()
        val matched = items.firstOrNull { item ->
            val episodeMatches = (season == null && episode == null) ||
                (item.season == season && item.episode == episode)
            when {
                cleanEntryKey.isNotEmpty() && item.entryKey == cleanEntryKey -> true
                cleanExtUrl.isNotEmpty() && item.externalUrl.equals(cleanExtUrl, ignoreCase = true) -> true
                cleanId.isNotEmpty() && item.id == cleanId && episodeMatches -> true
                cleanImdb.isNotEmpty() && normalizeImdbId(item.imdbId) == cleanImdb && episodeMatches -> true
                else -> false
            }
        }
        return resumePositionMs(matched)
    }

    fun latestWatchedForImdb(
        items: List<TvRecentWatchItem>,
        imdbId: String,
    ): TvRecentWatchItem? {
        val clean = normalizeImdbId(imdbId)
        if (clean.isEmpty()) return null
        return items.firstOrNull { normalizeImdbId(it.imdbId) == clean }
    }

    fun resolveResumeEpisode(
        routeSeason: Int?,
        routeEpisode: Int?,
        recent: TvRecentWatchItem?,
        localSeason: Int?,
        localEpisode: Int?,
    ): Pair<Int?, Int?> {
        if (routeSeason != null && routeEpisode != null) return routeSeason to routeEpisode
        if (recent?.season != null && recent.episode != null) return recent.season to recent.episode
        if (localSeason != null && localEpisode != null) return localSeason to localEpisode
        return (routeSeason ?: recent?.season ?: localSeason) to (routeEpisode ?: recent?.episode ?: localEpisode)
    }

    fun filter(
        items: List<TvRecentWatchItem>,
        filter: TvWatchHistoryFilter,
    ): List<TvRecentWatchItem> = when (filter) {
        TvWatchHistoryFilter.All -> items
        TvWatchHistoryFilter.InProgress -> items.filter { it.remainingMs != null && it.progressFraction in 0.01f..0.96f }
        TvWatchHistoryFilter.MoviesAndShows -> items.filter { it.kind != "external_video" && it.mediaType != "video" }
        TvWatchHistoryFilter.Videos -> items.filter { it.kind == "external_video" || it.mediaType == "video" }
    }

    fun formatWatchedAgo(
        watchedAtMs: Long,
        nowMs: Long = System.currentTimeMillis(),
        timeZone: TimeZone = TimeZone.getDefault(),
        locale: Locale = Locale.US,
    ): String {
        if (watchedAtMs <= 0L) return ""
        val diffMs = (nowMs - watchedAtMs).coerceAtLeast(0L)
        val mins = diffMs / 60_000L
        val hours = diffMs / 3_600_000L
        val days = diffMs / 86_400_000L
        return when {
            mins < 2L -> "Just now"
            mins < 60L -> "${mins}m ago"
            hours < 24L -> "${hours}h ago"
            days == 1L -> "Yesterday"
            days < 7L -> "${days}d ago"
            else -> {
                TvClockLogic.formatWithPattern(watchedAtMs, "MMM d", timeZone, locale)
            }
        }
    }

    fun upsert(
        existing: List<TvRecentWatchItem>,
        incoming: TvRecentWatchItem,
        maxItems: Int = MAX_ITEMS,
    ): List<TvRecentWatchItem> {
        val cleanId = incoming.id.trim()
        if (cleanId.isEmpty()) return existing
        val prev = existing.firstOrNull { it.id == cleanId }
        val merged = if (prev != null) {
            val episodeChanged = (incoming.season != null || incoming.episode != null) &&
                (prev.season != null || prev.episode != null) &&
                (incoming.season != prev.season || incoming.episode != prev.episode)
            incoming.copy(
                title = incoming.title.ifBlank { prev.title },
                subtitle = incoming.subtitle.ifBlank { prev.subtitle },
                imdbId = incoming.imdbId.ifBlank { prev.imdbId },
                entryKey = incoming.entryKey.ifBlank { prev.entryKey },
                tileKey = incoming.tileKey.ifBlank { prev.tileKey },
                externalUrl = incoming.externalUrl.ifBlank { prev.externalUrl },
                source = incoming.source.ifBlank { prev.source },
                backdropUrl = incoming.backdropUrl.ifBlank { prev.backdropUrl },
                thumbnailUrl = incoming.thumbnailUrl.ifBlank { prev.thumbnailUrl },
                year = incoming.year ?: prev.year,
                season = incoming.season ?: prev.season,
                episode = incoming.episode ?: prev.episode,
                positionMs = if (episodeChanged || incoming.positionMs > 0L) incoming.positionMs else prev.positionMs,
                durationMs = if (episodeChanged || incoming.durationMs > 0L) incoming.durationMs else prev.durationMs,
            )
        } else {
            incoming
        }
        return (listOf(merged) + existing.filterNot { it.id == cleanId }).take(maxItems.coerceAtLeast(1))
    }

    fun remove(existing: List<TvRecentWatchItem>, id: String): List<TvRecentWatchItem> =
        existing.filterNot { it.id == id }

    fun toJsonString(items: List<TvRecentWatchItem>): String {
        val arr = JSONArray()
        for (it in items) {
            val obj = JSONObject()
                .put("id", it.id)
                .put("kind", it.kind)
                .put("title", it.title)
                .put("subtitle", it.subtitle)
                .put("imdbId", it.imdbId)
                .put("mediaType", it.mediaType)
                .put("entryKey", it.entryKey)
                .put("tileKey", it.tileKey)
                .put("externalUrl", it.externalUrl)
                .put("source", it.source)
                .put("backdropUrl", it.backdropUrl)
                .put("thumbnailUrl", it.thumbnailUrl)
                .put("positionMs", it.positionMs)
                .put("durationMs", it.durationMs)
                .put("watchedAtMs", it.watchedAtMs)
            it.year?.let { y -> obj.put("year", y) }
            it.season?.let { s -> obj.put("season", s) }
            it.episode?.let { e -> obj.put("episode", e) }
            arr.put(obj)
        }
        return arr.toString()
    }

    fun fromJsonString(raw: String?): List<TvRecentWatchItem> {
        if (raw.isNullOrBlank()) return emptyList()
        return runCatching {
            val arr = JSONArray(raw)
            val out = ArrayList<TvRecentWatchItem>(arr.length())
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val id = obj.optString("id").trim()
                val title = obj.optString("title").trim()
                if (id.isEmpty() || title.isEmpty()) continue
                out.add(
                    TvRecentWatchItem(
                        id = id,
                        kind = obj.optString("kind", "catalog"),
                        title = title,
                        subtitle = obj.optString("subtitle"),
                        imdbId = obj.optString("imdbId"),
                        mediaType = obj.optString("mediaType", "movie"),
                        entryKey = obj.optString("entryKey"),
                        tileKey = obj.optString("tileKey"),
                        externalUrl = obj.optString("externalUrl"),
                        source = obj.optString("source"),
                        backdropUrl = obj.optString("backdropUrl"),
                        thumbnailUrl = obj.optString("thumbnailUrl"),
                        year = if (obj.has("year") && !obj.isNull("year")) obj.optInt("year") else null,
                        season = if (obj.has("season") && !obj.isNull("season")) obj.optInt("season") else null,
                        episode = if (obj.has("episode") && !obj.isNull("episode")) obj.optInt("episode") else null,
                        positionMs = obj.optLong("positionMs", 0L).coerceAtLeast(0L),
                        durationMs = obj.optLong("durationMs", 0L).coerceAtLeast(0L),
                        watchedAtMs = obj.optLong("watchedAtMs", 0L).coerceAtLeast(0L),
                    ),
                )
            }
            out
        }.getOrDefault(emptyList())
    }
}

/**
 * Persistent Search History entry so living-room users can jump back into prior searches in one click.
 */
data class TvSearchHistoryEntry(
    val query: String,
    val searchedAtMs: Long = 0L,
)

object TvSearchHistoryLogic {
    const val MAX_ITEMS = 40

    fun record(
        existing: List<TvSearchHistoryEntry>,
        rawQuery: String,
        nowMs: Long = System.currentTimeMillis(),
        maxItems: Int = MAX_ITEMS,
    ): List<TvSearchHistoryEntry> {
        val clean = rawQuery.trim()
        if (clean.length < 2) return existing
        val entry = TvSearchHistoryEntry(query = clean, searchedAtMs = nowMs)
        return (listOf(entry) + existing.filterNot { it.query.equals(clean, ignoreCase = true) })
            .take(maxItems.coerceAtLeast(1))
    }

    fun remove(
        existing: List<TvSearchHistoryEntry>,
        query: String,
    ): List<TvSearchHistoryEntry> = existing.filterNot { it.query.equals(query.trim(), ignoreCase = true) }

    fun matchingSuggestions(
        existing: List<TvSearchHistoryEntry>,
        rawPrefix: String,
        limit: Int = 8,
    ): List<TvSearchHistoryEntry> {
        val needle = rawPrefix.trim()
        if (needle.isEmpty()) return emptyList()
        return existing
            .filter { it.query.contains(needle, ignoreCase = true) && !it.query.equals(needle, ignoreCase = true) }
            .take(limit.coerceAtLeast(1))
    }

    fun toJsonString(items: List<TvSearchHistoryEntry>): String {
        val arr = JSONArray()
        for (item in items) {
            arr.put(
                JSONObject()
                    .put("query", item.query)
                    .put("searchedAtMs", item.searchedAtMs),
            )
        }
        return arr.toString()
    }

    fun fromJsonString(raw: String?): List<TvSearchHistoryEntry> {
        if (raw.isNullOrBlank()) return emptyList()
        return runCatching {
            val arr = JSONArray(raw)
            val out = ArrayList<TvSearchHistoryEntry>(arr.length())
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val q = obj.optString("query").trim()
                if (q.length < 2) continue
                out.add(
                    TvSearchHistoryEntry(
                        query = q,
                        searchedAtMs = obj.optLong("searchedAtMs", 0L).coerceAtLeast(0L),
                    ),
                )
            }
            out
        }.getOrDefault(emptyList())
    }
}

/**
 * Specification for a curated Movie/Series shelf on Home or Discover.
 */
data class TvShelfSpec(
    val id: String,
    val title: String,
    val type: String,
    val list: String = "top",
    val genre: String = "",
)

/**
 * Live state of a curated shelf supporting infinite horizontal pagination and zero cross-shelf duplicates.
 */
data class TvCatalogShelf(
    val id: String,
    val title: String,
    val type: String,
    val list: String = "top",
    val genre: String = "",
    val items: List<CatalogBrowseItem> = emptyList(),
    val loadingMore: Boolean = false,
    val hasMore: Boolean = true,
    val nextSkip: Int = 0,
)

/**
 * Pure, unit-testable shelf curation and zero-duplicate pagination rules.
 */
object TvShelfLogic {
    val HOME_SHELF_SPECS: List<TvShelfSpec> = listOf(
        TvShelfSpec("home_trending_movies", "Trending Movies", type = "movie", list = "top"),
        TvShelfSpec("home_trending_series", "Trending TV Shows", type = "series", list = "top"),
        TvShelfSpec("home_scifi_movies", "Sci-Fi & Future Cinema", type = "movie", list = "top", genre = "Sci-Fi"),
        TvShelfSpec("home_drama_series", "Acclaimed Drama Series", type = "series", list = "imdbRating", genre = "Drama"),
        TvShelfSpec("home_action_movies", "Action & Adventure", type = "movie", list = "top", genre = "Action"),
        TvShelfSpec("home_crime_series", "Crime & Mystery Series", type = "series", list = "top", genre = "Crime"),
        TvShelfSpec("home_thriller_movies", "Edge-of-Your-Seat Thrillers", type = "movie", list = "top", genre = "Thriller"),
        TvShelfSpec("home_comedy_series", "Comedy Series", type = "series", list = "top", genre = "Comedy"),
        TvShelfSpec("home_top_rated_movies", "Critically Acclaimed Films", type = "movie", list = "imdbRating"),
        TvShelfSpec("home_scifi_series", "Sci-Fi & Fantasy Series", type = "series", list = "top", genre = "Sci-Fi"),
        TvShelfSpec("home_mystery_movies", "Mystery & Detective Films", type = "movie", list = "top", genre = "Mystery"),
        TvShelfSpec("home_thriller_series", "Binge-Worthy Thriller Series", type = "series", list = "top", genre = "Thriller"),
        TvShelfSpec("home_horror_movies", "Horror & Midnight Cinema", type = "movie", list = "top", genre = "Horror"),
        TvShelfSpec("home_top_rated_series", "Highest Rated TV Series", type = "series", list = "imdbRating"),
        TvShelfSpec("home_docs_movies", "Documentaries & True Stories", type = "movie", list = "top", genre = "Documentary"),
        TvShelfSpec("home_fantasy_movies", "Epic Fantasy & Adventure", type = "movie", list = "top", genre = "Fantasy"),
        TvShelfSpec("home_action_series", "Action & Spy Series", type = "series", list = "top", genre = "Action"),
        TvShelfSpec("home_comedy_movies", "Comedy Films", type = "movie", list = "top", genre = "Comedy"),
        TvShelfSpec("home_docs_series", "Docuseries & Real World", type = "series", list = "top", genre = "Documentary"),
        TvShelfSpec("home_animation_movies", "Animation & Family", type = "movie", list = "top", genre = "Animation"),
    )

    val DISCOVER_MOVIE_SHELF_SPECS: List<TvShelfSpec> = listOf(
        TvShelfSpec("disc_m_top", "Trending Movies", type = "movie", list = "top"),
        TvShelfSpec("disc_m_rated", "Top Rated Cinema", type = "movie", list = "imdbRating"),
        TvShelfSpec("disc_m_action", "Action", type = "movie", list = "top", genre = "Action"),
        TvShelfSpec("disc_m_scifi", "Sci-Fi", type = "movie", list = "top", genre = "Sci-Fi"),
        TvShelfSpec("disc_m_thriller", "Thriller", type = "movie", list = "top", genre = "Thriller"),
        TvShelfSpec("disc_m_drama", "Drama", type = "movie", list = "top", genre = "Drama"),
        TvShelfSpec("disc_m_comedy", "Comedy", type = "movie", list = "top", genre = "Comedy"),
        TvShelfSpec("disc_m_horror", "Horror", type = "movie", list = "top", genre = "Horror"),
        TvShelfSpec("disc_m_crime", "Crime & Noir", type = "movie", list = "top", genre = "Crime"),
        TvShelfSpec("disc_m_mystery", "Mystery", type = "movie", list = "top", genre = "Mystery"),
        TvShelfSpec("disc_m_fantasy", "Fantasy", type = "movie", list = "top", genre = "Fantasy"),
        TvShelfSpec("disc_m_adventure", "Adventure", type = "movie", list = "top", genre = "Adventure"),
        TvShelfSpec("disc_m_bio", "Biography", type = "movie", list = "top", genre = "Biography"),
        TvShelfSpec("disc_m_history", "History & War", type = "movie", list = "top", genre = "History"),
        TvShelfSpec("disc_m_doc", "Documentary", type = "movie", list = "top", genre = "Documentary"),
        TvShelfSpec("disc_m_anim", "Animation", type = "movie", list = "top", genre = "Animation"),
    )

    val DISCOVER_SERIES_SHELF_SPECS: List<TvShelfSpec> = listOf(
        TvShelfSpec("disc_s_top", "Trending TV Shows", type = "series", list = "top"),
        TvShelfSpec("disc_s_rated", "Highest Rated Series", type = "series", list = "imdbRating"),
        TvShelfSpec("disc_s_drama", "Drama", type = "series", list = "top", genre = "Drama"),
        TvShelfSpec("disc_s_scifi", "Sci-Fi & Fantasy", type = "series", list = "top", genre = "Sci-Fi"),
        TvShelfSpec("disc_s_crime", "Crime & Mystery", type = "series", list = "top", genre = "Crime"),
        TvShelfSpec("disc_s_mystery", "Mystery", type = "series", list = "top", genre = "Mystery"),
        TvShelfSpec("disc_s_comedy", "Comedy", type = "series", list = "top", genre = "Comedy"),
        TvShelfSpec("disc_s_action", "Action & Adventure", type = "series", list = "top", genre = "Action"),
        TvShelfSpec("disc_s_thriller", "Thriller", type = "series", list = "top", genre = "Thriller"),
        TvShelfSpec("disc_s_horror", "Horror", type = "series", list = "top", genre = "Horror"),
        TvShelfSpec("disc_s_fantasy", "Fantasy", type = "series", list = "top", genre = "Fantasy"),
        TvShelfSpec("disc_s_adventure", "Adventure", type = "series", list = "top", genre = "Adventure"),
        TvShelfSpec("disc_s_doc", "Docuseries", type = "series", list = "top", genre = "Documentary"),
        TvShelfSpec("disc_s_anim", "Animation", type = "series", list = "top", genre = "Animation"),
    )

    private fun normalizedKey(item: CatalogBrowseItem): String =
        item.imdbId.trim().lowercase(Locale.ROOT).ifBlank {
            "${item.type.lowercase(Locale.ROOT)}:${item.title.trim().lowercase(Locale.ROOT)}:${item.year ?: 0}"
        }

    fun deduplicateShelves(rawShelves: List<TvCatalogShelf>): List<TvCatalogShelf> {
        val seen = HashSet<String>()
        return rawShelves.map { shelf ->
            val unique = ArrayList<CatalogBrowseItem>(shelf.items.size)
            for (item in shelf.items) {
                val k = normalizedKey(item)
                if (seen.add(k)) {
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
        val seen = HashSet<String>(globalExcludedIds.map { it.trim().lowercase(Locale.ROOT) })
        val out = ArrayList<CatalogBrowseItem>(existing.size + incoming.size)
        for (item in existing) {
            seen.add(normalizedKey(item))
            out.add(item)
        }
        for (item in incoming) {
            val k = normalizedKey(item)
            if (seen.add(k)) {
                out.add(item)
            }
        }
        return out
    }

    fun <T> shuffleForSession(
        items: List<T>,
        sessionSeed: Long,
        scopeKey: String,
    ): List<T> = com.peartube.shared.CatalogShelfLogic.shuffleForSession(items, sessionSeed, scopeKey)
}

/**
 * Pure, unit-testable time, seek-acceleration, and A-Z indexing helpers for the living-room TV UI.
 */
object TvClockLogic {
    private val HOUR_MIN_REGEX = Regex("""(\d+)\s*h(?:ours?|rs?)?\s*(?:(\d+)\s*m(?:in(?:s|utes?)?)?)?""", RegexOption.IGNORE_CASE)
    private val MIN_ONLY_REGEX = Regex("""(\d+)\s*m(?:in(?:s|utes?)?)?""", RegexOption.IGNORE_CASE)
    private val BARE_NUM_REGEX = Regex("""^\d{1,4}$""")

    /**
     * Parses metadata runtimes like "127 min", "2h 53m", "1h", "45m", or "95" into milliseconds.
     * Returns null when the runtime is blank or not recognized (unknown stays unknown).
     */
    fun parseRuntimeMs(raw: String?): Long? {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return null
        val hm = HOUR_MIN_REGEX.find(text)
        if (hm != null) {
            val hours = hm.groupValues[1].toLongOrNull() ?: return null
            val mins = hm.groupValues[2].toLongOrNull() ?: 0L
            val totalMins = hours * 60L + mins
            return if (totalMins in 1L..2400L) totalMins * 60_000L else null
        }
        val mOnly = MIN_ONLY_REGEX.find(text)
        if (mOnly != null) {
            val mins = mOnly.groupValues[1].toLongOrNull() ?: return null
            return if (mins in 1L..2400L) mins * 60_000L else null
        }
        if (BARE_NUM_REGEX.matches(text)) {
            val mins = text.toLongOrNull() ?: return null
            return if (mins in 1L..2400L) mins * 60_000L else null
        }
        return null
    }

    /** Formats a positive duration into compact living-room text: "2h 53m", "1h", or "45m". */
    fun formatDurationShort(durationMs: Long): String {
        if (durationMs <= 0L) return ""
        val totalMin = (durationMs.toDouble() / 60_000.0).roundToLong().coerceAtLeast(1L)
        val hours = totalMin / 60L
        val mins = totalMin % 60L
        return when {
            hours > 0L && mins > 0L -> "${hours}h ${mins}m"
            hours > 0L -> "${hours}h"
            else -> "${mins}m"
        }
    }

    /** Formats signed quick-seek deltas like "+10s", "+1m 30s", or "-20s". */
    fun formatSeekDelta(deltaMs: Long): String {
        if (deltaMs == 0L) return "0s"
        val sign = if (deltaMs > 0L) "+" else "-"
        val totalSec = kotlin.math.abs(deltaMs) / 1000L
        val mins = totalSec / 60L
        val secs = totalSec % 60L
        return when {
            mins > 0L && secs > 0L -> "$sign${mins}m ${secs}s"
            mins > 0L -> "$sign${mins}m"
            else -> "$sign${secs}s"
        }
    }

    private val dateFormatCache = object : ThreadLocal<HashMap<String, SimpleDateFormat>>() {
        override fun initialValue(): HashMap<String, SimpleDateFormat> = HashMap(4)
    }

    internal fun formatWithPattern(
        millis: Long,
        pattern: String,
        timeZone: TimeZone = TimeZone.getDefault(),
        locale: Locale = Locale.US,
    ): String {
        val map = dateFormatCache.get() ?: HashMap<String, SimpleDateFormat>(4).also { dateFormatCache.set(it) }
        val key = "$pattern|${locale.toLanguageTag()}"
        val fmt = map.getOrPut(key) { SimpleDateFormat(pattern, locale) }
        if (fmt.timeZone != timeZone) {
            fmt.timeZone = timeZone
        }
        return fmt.format(Date(millis))
    }

    /** Formats wall-clock time like "8:42 PM" (12h) or "20:42" (24h). */
    fun formatWallClock(
        nowMillis: Long,
        is24Hour: Boolean,
        timeZone: TimeZone = TimeZone.getDefault(),
        locale: Locale = Locale.US,
    ): String {
        val pattern = if (is24Hour) "HH:mm" else "h:mm a"
        return formatWithPattern(nowMillis, pattern, timeZone, locale)
    }

    /**
     * Computes "Ends at 11:35 PM" (or "Ends at 23:35") from [nowMillis] + [remainingMs].
     * Returns null when [remainingMs] is <= 0.
     */
    fun formatEndsAt(
        nowMillis: Long,
        remainingMs: Long,
        is24Hour: Boolean,
        timeZone: TimeZone = TimeZone.getDefault(),
        locale: Locale = Locale.US,
    ): String? {
        if (remainingMs <= 0L) return null
        val finishMs = nowMillis + remainingMs
        return "Ends at ${formatWallClock(finishMs, is24Hour, timeZone, locale)}"
    }

    /**
     * Progressive D-pad seek step acceleration (Wholphin-style):
     * quick taps step 10s, holding smoothly ramps to 30s -> 60s -> 120s.
     */
    fun seekStepMs(repeatCount: Int): Long = when {
        repeatCount < 3 -> 10_000L
        repeatCount < 7 -> 30_000L
        repeatCount < 13 -> 60_000L
        else -> 120_000L
    }

    /**
     * Computes the first item index for each leading bucket ('#' and 'A'..'Z') over [titles].
     * Strips common leading English articles ("The ", "A ", "An ") only when sorting isn't strict,
     * keeping exact first-letter matching against displayed titles so D-pad jumps stay predictable.
     */
    fun alphaIndexBuckets(titles: List<String>): Map<Char, Int> {
        val out = linkedMapOf<Char, Int>()
        titles.forEachIndexed { idx, raw ->
            val trimmed = raw.trim()
            val first = trimmed.firstOrNull()?.uppercaseChar()
            val key = if (first != null && first in 'A'..'Z') first else '#'
            if (key !in out) {
                out[key] = idx
            }
        }
        return out
    }
}

@Stable
class TvClockState(initialNowMs: Long, val is24Hour: Boolean) {
    var nowMs by mutableLongStateOf(initialNowMs)
        internal set

    val wallClockText: String
        get() = TvClockLogic.formatWallClock(nowMs, is24Hour)

    fun endsAtText(remainingMs: Long?): String? {
        val rem = remainingMs ?: return null
        return TvClockLogic.formatEndsAt(nowMs, rem, is24Hour)
    }
}

val LocalTvClock = compositionLocalOf { TvClockState(System.currentTimeMillis(), is24Hour = false) }

@Composable
fun ProvideTvClock(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val is24Hour = remember(context) { DateFormat.is24HourFormat(context) }
    val state = remember(is24Hour) { TvClockState(System.currentTimeMillis(), is24Hour) }
    LaunchedEffect(state) {
        while (isActive) {
            val now = System.currentTimeMillis()
            state.nowMs = now
            val waitMs = (60_000L - (now % 60_000L)).coerceIn(1_000L, 60_000L)
            delay(waitMs)
        }
    }
    CompositionLocalProvider(LocalTvClock provides state, content = content)
}

enum class TvGlyph {
    Home,
    Library,
    Discover,
    Search,
    Providers,
    Account,
    Queue,
    Cast,
    Play,
    Shuffle,
    Sources,
    Back,
    Refresh,
    Menu,
}

@Composable
fun TvGlyphIcon(
    glyph: TvGlyph,
    tint: Color,
    modifier: Modifier = Modifier,
    size: Dp = 20.dp,
) {
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val stroke = Stroke(width = w * 0.095f, cap = StrokeCap.Round, join = StrokeJoin.Round)
        when (glyph) {
            TvGlyph.Home -> {
                val p = Path().apply {
                    moveTo(w * 0.14f, h * 0.48f)
                    lineTo(w * 0.50f, h * 0.16f)
                    lineTo(w * 0.86f, h * 0.48f)
                    moveTo(w * 0.24f, h * 0.44f)
                    lineTo(w * 0.24f, h * 0.84f)
                    lineTo(w * 0.76f, h * 0.84f)
                    lineTo(w * 0.76f, h * 0.44f)
                }
                drawPath(p, color = tint, style = stroke)
            }
            TvGlyph.Library -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.14f, h * 0.18f),
                    size = Size(w * 0.72f, h * 0.64f),
                    cornerRadius = CornerRadius(w * 0.12f, w * 0.12f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.36f, h * 0.18f), Offset(w * 0.36f, h * 0.82f), strokeWidth = stroke.width)
                drawLine(tint, Offset(w * 0.64f, h * 0.18f), Offset(w * 0.64f, h * 0.82f), strokeWidth = stroke.width)
            }
            TvGlyph.Discover -> {
                drawCircle(tint, radius = w * 0.36f, center = Offset(w * 0.5f, h * 0.5f), style = stroke)
                val diamond = Path().apply {
                    moveTo(w * 0.62f, h * 0.38f)
                    lineTo(w * 0.54f, h * 0.54f)
                    lineTo(w * 0.38f, h * 0.62f)
                    lineTo(w * 0.46f, h * 0.46f)
                    close()
                }
                drawPath(diamond, color = tint)
            }
            TvGlyph.Search -> {
                drawCircle(tint, radius = w * 0.27f, center = Offset(w * 0.43f, h * 0.43f), style = stroke)
                drawLine(tint, Offset(w * 0.63f, h * 0.63f), Offset(w * 0.84f, h * 0.84f), strokeWidth = stroke.width, cap = StrokeCap.Round)
            }
            TvGlyph.Providers -> {
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.16f, h * 0.20f),
                    size = Size(w * 0.68f, h * 0.24f),
                    cornerRadius = CornerRadius(w * 0.08f, w * 0.08f),
                    style = stroke,
                )
                drawRoundRect(
                    color = tint,
                    topLeft = Offset(w * 0.16f, h * 0.56f),
                    size = Size(w * 0.68f, h * 0.24f),
                    cornerRadius = CornerRadius(w * 0.08f, w * 0.08f),
                    style = stroke,
                )
                drawCircle(tint, radius = w * 0.045f, center = Offset(w * 0.30f, h * 0.32f))
                drawCircle(tint, radius = w * 0.045f, center = Offset(w * 0.30f, h * 0.68f))
            }
            TvGlyph.Account -> {
                drawCircle(tint, radius = w * 0.17f, center = Offset(w * 0.50f, h * 0.32f), style = stroke)
                val arc = Path().apply {
                    moveTo(w * 0.20f, h * 0.82f)
                    quadraticTo(w * 0.50f, h * 0.56f, w * 0.80f, h * 0.82f)
                }
                drawPath(arc, color = tint, style = stroke)
            }
            TvGlyph.Queue -> {
                drawLine(tint, Offset(w * 0.16f, h * 0.28f), Offset(w * 0.84f, h * 0.28f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.16f, h * 0.52f), Offset(w * 0.62f, h * 0.52f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.16f, h * 0.76f), Offset(w * 0.54f, h * 0.76f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                val play = Path().apply {
                    moveTo(w * 0.70f, h * 0.56f)
                    lineTo(w * 0.88f, h * 0.68f)
                    lineTo(w * 0.70f, h * 0.80f)
                    close()
                }
                drawPath(play, color = tint)
            }
            TvGlyph.Cast -> {
                val frame = Path().apply {
                    moveTo(w * 0.14f, h * 0.36f)
                    lineTo(w * 0.14f, h * 0.22f)
                    lineTo(w * 0.86f, h * 0.22f)
                    lineTo(w * 0.86f, h * 0.78f)
                    lineTo(w * 0.58f, h * 0.78f)
                }
                drawPath(frame, color = tint, style = stroke)
                drawCircle(tint, radius = w * 0.055f, center = Offset(w * 0.20f, h * 0.76f))
                drawArc(
                    color = tint,
                    startAngle = -90f,
                    sweepAngle = 90f,
                    useCenter = false,
                    topLeft = Offset(w * 0.04f, h * 0.58f),
                    size = Size(w * 0.34f, h * 0.34f),
                    style = stroke,
                )
                drawArc(
                    color = tint,
                    startAngle = -90f,
                    sweepAngle = 90f,
                    useCenter = false,
                    topLeft = Offset(-w * 0.08f, h * 0.44f),
                    size = Size(w * 0.58f, h * 0.58f),
                    style = stroke,
                )
            }
            TvGlyph.Play -> {
                val p = Path().apply {
                    moveTo(w * 0.26f, h * 0.18f)
                    lineTo(w * 0.82f, h * 0.50f)
                    lineTo(w * 0.26f, h * 0.82f)
                    close()
                }
                drawPath(p, color = tint)
            }
            TvGlyph.Shuffle -> {
                val p1 = Path().apply {
                    moveTo(w * 0.16f, h * 0.32f)
                    lineTo(w * 0.38f, h * 0.32f)
                    lineTo(w * 0.62f, h * 0.68f)
                    lineTo(w * 0.84f, h * 0.68f)
                }
                val p2 = Path().apply {
                    moveTo(w * 0.16f, h * 0.68f)
                    lineTo(w * 0.38f, h * 0.68f)
                    lineTo(w * 0.62f, h * 0.32f)
                    lineTo(w * 0.84f, h * 0.32f)
                }
                drawPath(p1, color = tint, style = stroke)
                drawPath(p2, color = tint, style = stroke)
                drawLine(tint, Offset(w * 0.74f, h * 0.22f), Offset(w * 0.84f, h * 0.32f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.74f, h * 0.42f), Offset(w * 0.84f, h * 0.32f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.74f, h * 0.58f), Offset(w * 0.84f, h * 0.68f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.74f, h * 0.78f), Offset(w * 0.84f, h * 0.68f), strokeWidth = stroke.width, cap = StrokeCap.Round)
            }
            TvGlyph.Sources -> {
                drawLine(tint, Offset(w * 0.16f, h * 0.30f), Offset(w * 0.84f, h * 0.30f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.16f, h * 0.52f), Offset(w * 0.84f, h * 0.52f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.16f, h * 0.74f), Offset(w * 0.84f, h * 0.74f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawCircle(tint, radius = w * 0.08f, center = Offset(w * 0.34f, h * 0.30f))
                drawCircle(tint, radius = w * 0.08f, center = Offset(w * 0.66f, h * 0.52f))
                drawCircle(tint, radius = w * 0.08f, center = Offset(w * 0.44f, h * 0.74f))
            }
            TvGlyph.Back -> {
                val p = Path().apply {
                    moveTo(w * 0.64f, h * 0.20f)
                    lineTo(w * 0.32f, h * 0.50f)
                    lineTo(w * 0.64f, h * 0.80f)
                }
                drawPath(p, color = tint, style = stroke)
            }
            TvGlyph.Refresh -> {
                drawArc(
                    color = tint,
                    startAngle = -55f,
                    sweepAngle = 290f,
                    useCenter = false,
                    topLeft = Offset(w * 0.18f, h * 0.18f),
                    size = Size(w * 0.64f, h * 0.64f),
                    style = stroke,
                )
                drawLine(tint, Offset(w * 0.76f, h * 0.16f), Offset(w * 0.76f, h * 0.36f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.58f, h * 0.36f), Offset(w * 0.76f, h * 0.36f), strokeWidth = stroke.width, cap = StrokeCap.Round)
            }
            TvGlyph.Menu -> {
                drawLine(tint, Offset(w * 0.18f, h * 0.30f), Offset(w * 0.82f, h * 0.30f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.18f, h * 0.50f), Offset(w * 0.82f, h * 0.50f), strokeWidth = stroke.width, cap = StrokeCap.Round)
                drawLine(tint, Offset(w * 0.18f, h * 0.70f), Offset(w * 0.82f, h * 0.70f), strokeWidth = stroke.width, cap = StrokeCap.Round)
            }
        }
    }
}

private fun TvTab.glyph(): TvGlyph = when (this) {
    TvTab.Home -> TvGlyph.Home
    TvTab.Library -> TvGlyph.Library
    TvTab.Discover -> TvGlyph.Discover
    TvTab.Search -> TvGlyph.Search
    TvTab.Providers -> TvGlyph.Providers
    TvTab.Account -> TvGlyph.Account
}

/**
 * Wholphin-style collapsible left navigation rail:
 * 64 dp icon strip at rest; expands smoothly to 212 dp with labels whenever D-pad focus enters it.
 */
@Composable
fun TvNavRail(
    activeTab: TvTab,
    isMainRoute: Boolean,
    tabFocusRequesters: Map<TvTab, FocusRequester>,
    castActive: Boolean,
    peerCount: Long,
    queuedCount: Int,
    onSelectTab: (TvTab) -> Unit,
    onOpenQueue: () -> Unit,
    onOpenCastQr: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var railExpanded by remember { mutableStateOf(false) }
    val width by animateDpAsState(
        targetValue = if (railExpanded) 224.dp else 58.dp,
        animationSpec = tween(durationMillis = 160),
        label = "tvNavRailWidth",
    )
    Box(modifier = modifier.fillMaxSize()) {
        // Silky full-width left gradient scrim when the drawer is expanded — zero hard vertical edge
        if (railExpanded) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        Brush.horizontalGradient(
                            0f to TvBg.copy(alpha = 0.99f),
                            0.22f to TvBg.copy(alpha = 0.97f),
                            0.36f to TvBg.copy(alpha = 0.72f),
                            0.58f to Color.Transparent,
                        ),
                    ),
            )
        }
        Column(
            modifier = Modifier
                .align(Alignment.CenterStart)
                .fillMaxHeight()
                .width(width)
                .background(
                    if (railExpanded) {
                        Brush.horizontalGradient(0f to Color.Transparent, 1f to Color.Transparent)
                    } else {
                        Brush.horizontalGradient(
                            0f to TvBg.copy(alpha = 0.76f),
                            0.80f to TvBg.copy(alpha = 0.42f),
                            1f to Color.Transparent,
                        )
                    },
                )
                .onFocusChanged { railExpanded = it.hasFocus }
                .padding(vertical = 20.dp, horizontal = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
        // Brand mark
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .clip(CircleShape)
                    .background(TvBrandSoft),
                contentAlignment = Alignment.Center,
            ) {
                Box(Modifier.size(10.dp).clip(CircleShape).background(TvBrand))
            }
            if (railExpanded) {
                Text(
                    text = "PearTube",
                    color = TvInk,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        Spacer(Modifier.height(8.dp))

        TvTab.entries.forEach { tab ->
            val selected = isMainRoute && activeTab == tab
            val req = tabFocusRequesters[tab]
            TvNavRailItem(
                glyph = tab.glyph(),
                label = tab.label,
                expanded = railExpanded,
                selected = selected,
                onClick = { onSelectTab(tab) },
                modifier = if (req != null) Modifier.focusRequester(req) else Modifier,
            )
        }

        Spacer(Modifier.weight(1f))

        if (queuedCount > 0) {
            TvNavRailItem(
                glyph = TvGlyph.Queue,
                label = "Up Next ($queuedCount)",
                expanded = railExpanded,
                selected = false,
                badgeCount = queuedCount,
                onClick = onOpenQueue,
            )
        }

        val castLabel = buildString {
            append(if (castActive) "Cast Active" else "Cast & Pair")
            if (peerCount > 0L) append(" · $peerCount")
        }
        TvNavRailItem(
            glyph = TvGlyph.Cast,
            label = castLabel,
            expanded = railExpanded,
            selected = castActive,
            statusDotColor = if (castActive) TvAccent else if (peerCount > 0L) TvBrand else null,
            onClick = onOpenCastQr,
        )
        }
    }
}

@Composable
private fun TvNavRailItem(
    glyph: TvGlyph,
    label: String,
    expanded: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    badgeCount: Int = 0,
    statusDotColor: Color? = null,
) {
    var focused by remember { mutableStateOf(false) }
    val bg by animateColorAsState(
        targetValue = when {
            focused -> TvPearl
            selected -> TvBrandSoft.copy(alpha = 0.85f)
            else -> Color.Transparent
        },
        label = "railItemBg",
    )
    val contentColor = when {
        focused -> TvPearlInk
        selected -> TvBrandHover
        else -> TvDim
    }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(44.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(bg)
            .then(
                if (focused) Modifier.border(2.dp, TvBrandRing, RoundedCornerShape(12.dp))
                else Modifier,
            )
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(contentAlignment = Alignment.Center) {
            TvGlyphIcon(glyph = glyph, tint = contentColor, size = 20.dp)
            if (!expanded && statusDotColor != null) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(statusDotColor),
                )
            } else if (!expanded && badgeCount > 0) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(TvAccent),
                )
            }
        }
        if (expanded) {
            Text(
                text = label,
                color = contentColor,
                fontSize = 14.sp,
                fontWeight = if (focused || selected) FontWeight.Bold else FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (statusDotColor != null) {
                Box(Modifier.size(8.dp).clip(CircleShape).background(statusDotColor))
            }
        }
    }
}

/**
 * Apple TV+ / Velvet floating frosted-glass top navigation bar:
 * Full edge-to-edge 1920px canvas below — zero permanent left sidebar clutter, zero left-edge trap.
 * Press Up from any screen's top row to glide into the pill bar; press Down to return to content.
 */
@Composable
fun TvTopNavBar(
    activeTab: TvTab,
    tabFocusRequesters: Map<TvTab, FocusRequester>,
    castActive: Boolean,
    peerCount: Long,
    queuedCount: Int,
    onSelectTab: (TvTab) -> Unit,
    onOpenQueue: () -> Unit,
    onOpenCastQr: () -> Unit,
    downTarget: FocusRequester? = null,
    musicState: TvMusicPlayerState = TvMusicPlayerState(),
    onOpenMusicPlayer: () -> Unit = {},
    showLinkTv: Boolean = false,
    onLinkTv: () -> Unit = {},
    modifier: Modifier = Modifier,
    showTabs: Boolean = true,
    videoLauncher: FocusRequester? = null,
    onOpenVideoPlayer: (() -> Unit)? = null,
) {
    val clock = LocalTvClock.current
    val downMod = Modifier.focusProperties {
        if (downTarget != null) down = downTarget
        if (onOpenVideoPlayer != null && videoLauncher != null) up = videoLauncher
    }
    val navigation: @Composable RowScope.(Boolean) -> Unit = { compact ->
        // Official PearTube rounded-square violet emblem + crisp wordmark
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(
                        Brush.linearGradient(
                            0f to TvBrandHover,
                            1f to TvBrand,
                        ),
                    ),
                contentAlignment = Alignment.Center,
            ) {
                TvGlyphIcon(TvGlyph.Play, tint = TvWhite, size = 14.dp)
            }
            if (!compact) {
                Text(
                    text = "PearTube",
                    color = TvPearl,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.ExtraBold,
                    letterSpacing = (-0.5).sp,
                )
            }
            if (castActive) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(TvAccent),
                )
            }
        }

        // Floating translucent glass pill capsule
        Row(
            modifier = Modifier
                .clip(CircleShape)
                .background(TvSurface.copy(alpha = 0.82f))
                .padding(horizontal = 6.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            TvTab.entries.forEach { tab ->
                val selected = activeTab == tab
                val req = tabFocusRequesters[tab]
                TvTopNavPillItem(
                    label = tab.label,
                    selected = selected,
                    compact = compact,
                    onClick = { onSelectTab(tab) },
                    modifier = downMod.then(if (req != null) Modifier.focusRequester(req) else Modifier),
                )
            }
        }

        // Right ambient cluster: Now Playing music pill (when active), Queue (when active), Cast icon button, Wall Clock
        val showMusicPill = musicState.isActive && !musicState.expanded
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (showLinkTv) {
                TvTopNavPillItem(
                    label = "Link TV",
                    selected = true,
                    compact = compact,
                    onClick = onLinkTv,
                    modifier = downMod.semantics {
                        contentDescription = "Link this TV to your phone"
                    },
                )
            }
            if (showMusicPill) {
                TvMusicTopNavPill(
                    state = musicState,
                    onClick = onOpenMusicPlayer,
                    modifier = if (compact) downMod.widthIn(max = 108.dp) else downMod,
                )
            }
            if (queuedCount > 0 && !showMusicPill) {
                TvTopNavIconPill(
                    glyph = TvGlyph.Queue,
                    label = "Queue ($queuedCount)",
                    tint = TvAccent,
                    onClick = onOpenQueue,
                    modifier = downMod,
                )
            }
            if (!showMusicPill || !musicState.isCast) {
                TvTopNavIconPill(
                    glyph = TvGlyph.Cast,
                    label = if (castActive) "Casting" else "Cast",
                    tint = if (castActive) TvAccent else TvInk.copy(alpha = 0.86f),
                    statusDot = if (castActive) TvAccent else if (peerCount > 0L) TvBrand else null,
                    onClick = onOpenCastQr,
                    modifier = downMod,
                )
            }
            if (!compact) {
                Text(
                    text = clock.wallClockText,
                    color = TvWhite.copy(alpha = 0.92f),
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
    }
    val bar = modifier.fillMaxWidth().padding(horizontal = 44.dp, vertical = 12.dp)
    if (onOpenVideoPlayer == null) {
        Row(
            modifier = bar,
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) { navigation(false) }
        return
    }

    // Only the existing actions scroll. Up from any tab jumps to the fixed video action.
    Row(
        modifier = bar,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.End,
    ) {
        if (showTabs) {
            BoxWithConstraints(Modifier.weight(1f)) {
                // Give the actions priority over the wordmark and clock. Keep scrolling for enlarged text.
                val compact = maxWidth < 1040.dp
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()).widthIn(min = maxWidth).focusGroup(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) { navigation(compact) }
            }
            Spacer(Modifier.width(12.dp))
        }
        TvFilterChip(
            label = "Now playing",
            selected = false,
            restColor = TvBrandSoft.copy(alpha = 0.94f),
            onClick = onOpenVideoPlayer,
            modifier = Modifier
                .testTag("tv.nowPlaying")
                .then(if (videoLauncher != null) Modifier.focusRequester(videoLauncher) else Modifier)
                .focusProperties { if (downTarget != null) down = downTarget },
        )
    }
}

@Composable
private fun TvTopNavPillItem(
    label: String,
    selected: Boolean,
    compact: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var focused by remember { mutableStateOf(false) }
    val bg = when {
        focused -> TvPearl
        selected -> TvWhite.copy(alpha = 0.15f)
        else -> Color.Transparent
    }
    val fg = when {
        focused -> TvPearlInk
        selected -> TvWhite
        else -> TvInk.copy(alpha = 0.72f)
    }
    Box(
        modifier = modifier
            .graphicsLayer {
                val s = if (focused) 1.04f else 1f
                scaleX = s
                scaleY = s
            }
            .clip(CircleShape)
            .background(bg)
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = if (compact) 8.dp else 16.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = fg,
            fontSize = 14.sp,
            fontWeight = if (focused || selected) FontWeight.Bold else FontWeight.Medium,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
private fun TvTopNavIconPill(
    glyph: TvGlyph,
    label: String,
    tint: Color,
    statusDot: Color? = null,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var focused by remember { mutableStateOf(false) }
    val bg = if (focused) TvPearl else TvSurface.copy(alpha = 0.72f)
    val fg = if (focused) TvPearlInk else tint
    Row(
        modifier = modifier
            .graphicsLayer {
                val s = if (focused) 1.06f else 1f
                scaleX = s
                scaleY = s
            }
            .clip(CircleShape)
            .background(bg)
            .border(if (focused) TvStrokeFocus else 0.dp, if (focused) TvBrandRing else Color.Transparent, CircleShape)
            .semantics { contentDescription = label }
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box {
            TvGlyphIcon(glyph = glyph, tint = fg, size = 16.dp)
            if (statusDot != null && !focused) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(statusDot),
                )
            }
        }
        if (focused || label.startsWith("Queue")) {
            Text(
                text = label,
                color = fg,
                fontSize = 13.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
            )
        }
    }
}

/**
 * Full-bleed crossfading backdrop with vivid Velvet left vignette, gentle top scrim, and dithered bottom fade.
 * Leaves the right 55% of the artwork bright and vivid.
 */
@Composable
fun TvFullBleedBackdrop(
    backdropUrl: String,
    fallbackTitle: String,
    seed: Long,
    modifier: Modifier = Modifier,
    fallbackPosterUrl: String = "",
    legacyCacheUrls: List<String> = emptyList(),
    bottomScrimAlpha: Float = 0.96f,
) {
    val metaEpoch by com.peartube.app.ExternalDiscoveryApi.localMetaEpoch.collectAsState()
    Box(modifier = modifier.fillMaxSize().background(TvBg)) {
        Crossfade(
            targetState = Triple(backdropUrl, fallbackPosterUrl, seed),
            animationSpec = tween(durationMillis = 320),
            label = "tvBackdropFade",
        ) { (url, posterFallback, curSeed) ->
            var loadedBackdrop by remember(url, metaEpoch) {
                mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(
                    if (url.isNotBlank()) {
                        com.peartube.app.ExternalImageCache.get(url, TvImageCache.BACKDROP_MAX_W, TvImageCache.BACKDROP_MAX_H)
                    } else {
                        null
                    },
                )
            }
            var loadedFallback by remember(posterFallback, metaEpoch) {
                mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(
                    if (posterFallback.isNotBlank()) {
                        com.peartube.app.ExternalImageCache.get(posterFallback, TvImageCache.POSTER_MAX_W, TvImageCache.POSTER_MAX_H)
                    } else {
                        null
                    },
                )
            }
            LaunchedEffect(url, posterFallback, legacyCacheUrls, metaEpoch) {
                TvImageCache.loadImageResolvingBridgeAttach(
                    primaryUrl = url,
                    fallbackUrl = posterFallback,
                    legacyCacheUrls = legacyCacheUrls,
                    maxWidthPx = TvImageCache.BACKDROP_MAX_W,
                    maxHeightPx = TvImageCache.BACKDROP_MAX_H,
                    opaque = true,
                    loader = { u, legacy ->
                        val isFallback = u == posterFallback && u != url
                        com.peartube.app.ExternalImageCache.load(
                            rawUrl = u,
                            maxWidthPx = if (isFallback) TvImageCache.POSTER_MAX_W else TvImageCache.BACKDROP_MAX_W,
                            maxHeightPx = if (isFallback) TvImageCache.POSTER_MAX_H else TvImageCache.BACKDROP_MAX_H,
                            opaque = true,
                            legacyCacheUrls = legacy,
                        )
                    },
                ) { loaded ->
                    loadedBackdrop = loaded
                    if (loaded != null) loadedFallback = null
                }
            }
            val bmp = loadedBackdrop ?: loadedFallback
            if (bmp != null) {
                androidx.compose.foundation.Image(
                    bitmap = bmp,
                    contentDescription = fallbackTitle,
                    contentScale = ContentScale.Crop,
                    alignment = androidx.compose.ui.BiasAlignment(0f, -0.35f),
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                val sleeve = tvSleeveColor(curSeed)
                Box(
                    Modifier
                        .fillMaxSize()
                        .background(
                            Brush.radialGradient(
                                0f to sleeve.copy(alpha = 0.55f),
                                1f to TvBg,
                            ),
                        ),
                )
            }
        }
        Box(Modifier.fillMaxSize().background(TvTopScrim))
        Box(Modifier.fillMaxSize().background(TvHeroScrim))
        Box(
            Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.62f)
                .align(Alignment.BottomCenter)
                .ditheredCubicScrim(TvBg, maxAlpha = bottomScrimAlpha),
        )
    }
}

/**
 * Quiet Velvet-style ambient top header: section label on left, subtle live status + wall clock on right.
 */
@Composable
fun TvAmbientTopBar(
    sectionLabel: String,
    modifier: Modifier = Modifier,
    leadingContent: (@Composable () -> Unit)? = null,
    statusPill: String? = null,
    statusColor: Color = TvAccent,
) {
    val clock = LocalTvClock.current
    Row(
        modifier = modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        if (leadingContent != null) {
            Box(Modifier.weight(1f)) {
                leadingContent()
            }
        } else {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = sectionLabel,
                    color = TvInk.copy(alpha = 0.88f),
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (!statusPill.isNullOrBlank()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(Modifier.size(7.dp).clip(CircleShape).background(statusColor))
                    Text(
                        text = statusPill,
                        color = TvDim,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
            Text(
                text = clock.wallClockText,
                color = TvInk.copy(alpha = 0.90f),
                fontSize = 16.sp,
                fontWeight = FontWeight.Medium,
            )
        }
    }
}

/**
 * Data payload for the Velvet + Wholphin full-bleed focus stage.
 */
data class TvStagePreview(
    val key: String,
    val title: String,
    val eyebrow: String = "",
    val subtitle: String = "",
    val year: Int? = null,
    val runtimeMs: Long? = null,
    val remainingMs: Long? = null,
    val rating: String = "",
    val genres: List<String> = emptyList(),
    val description: String = "",
    val backdropUrl: String = "",
    val fallbackPosterUrl: String = "",
    val legacyCacheUrls: List<String> = emptyList(),
    val logoUrl: String = "",
    val seed: Long = 0L,
    val badge: String = "",
)

/**
 * Velvet + Wholphin focus-driven hero stage:
 * ClearLogo (or bold typography), single metadata line with bold "Ends at HH:MM", and 2-line synopsis.
 */
@Composable
fun TvFocusStageHeader(
    stage: TvStagePreview,
    modifier: Modifier = Modifier,
    maxDescriptionLines: Int = 2,
    compact: Boolean = false,
) {
    val clock = LocalTvClock.current
    val effectiveRemainingMs = stage.remainingMs?.takeIf { it > 0L } ?: stage.runtimeMs?.takeIf { it > 0L }
    val endsAt = clock.endsAtText(effectiveRemainingMs)
    val facts = buildList {
        stage.year?.takeIf { it > 0 }?.let { add(it.toString()) }
        stage.runtimeMs?.takeIf { it > 0L }?.let { add(TvClockLogic.formatDurationShort(it)) }
        stage.remainingMs?.takeIf { it > 0L && it != stage.runtimeMs }?.let {
            add("${TvClockLogic.formatDurationShort(it)} left")
        }
        stage.rating.takeIf { it.isNotBlank() }?.let { add("★ $it") }
        stage.badge.takeIf { it.isNotBlank() }?.let { add(it) }
    }

    Column(
        modifier = modifier.fillMaxWidth(0.62f),
        verticalArrangement = Arrangement.spacedBy(if (compact) 5.dp else 8.dp),
    ) {
        if (stage.eyebrow.isNotBlank()) {
            Text(
                text = stage.eyebrow,
                color = TvBrandHover,
                fontSize = 11.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = 1.2.sp,
                maxLines = 1,
            )
        }
        TvClearLogo(
            logoUrl = stage.logoUrl,
            fallbackTitle = stage.title,
            compact = compact,
        )
        if (stage.subtitle.isNotBlank()) {
            Text(
                text = stage.subtitle,
                color = TvInk.copy(alpha = 0.90f),
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (facts.isNotEmpty() || endsAt != null) {
            Text(
                text = buildAnnotatedString {
                    if (facts.isNotEmpty()) {
                        withStyle(SpanStyle(color = TvDim, fontWeight = FontWeight.Medium)) {
                            append(facts.joinToString("  ·  "))
                        }
                    }
                    if (endsAt != null) {
                        if (facts.isNotEmpty()) {
                            withStyle(SpanStyle(color = TvDim)) { append("  ·  ") }
                        }
                        withStyle(SpanStyle(color = TvInk, fontWeight = FontWeight.Bold)) {
                            append(endsAt)
                        }
                    }
                },
                fontSize = 14.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (stage.genres.isNotEmpty()) {
            Text(
                text = stage.genres.take(3).joinToString(" · "),
                color = TvDim.copy(alpha = 0.85f),
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (stage.description.isNotBlank()) {
            Text(
                text = stage.description,
                color = TvInk.copy(alpha = 0.82f),
                fontSize = 14.sp,
                lineHeight = 20.sp,
                maxLines = maxDescriptionLines,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * Velvet-style underlined category tab strip with an optional subtle horizontal rule beneath.
 */
@Composable
fun <T> TvInlineTabStrip(
    items: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    selectOnFocus: Boolean = false,
    showDivider: Boolean = true,
    firstItemFocusRequester: FocusRequester? = null,
) {
    Column(modifier = modifier) {
        Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(26.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            items.forEachIndexed { idx, (value, label) ->
                var focused by remember { mutableStateOf(false) }
                val isSelected = value == selected
                Column(
                    modifier = Modifier
                        .then(
                            if (idx == 0 && firstItemFocusRequester != null) {
                                Modifier.focusRequester(firstItemFocusRequester)
                            } else {
                                Modifier
                            },
                        )
                        .width(IntrinsicSize.Max)
                        .clip(RoundedCornerShape(6.dp))
                        .background(if (focused) TvWhite.copy(alpha = 0.10f) else Color.Transparent)
                        .tvClickable(
                            onFocusChange = { focused = it },
                            onFocused = if (selectOnFocus) ({ onSelect(value) }) else null,
                            onClick = { onSelect(value) },
                        )
                        .padding(horizontal = 2.dp, vertical = 4.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = label,
                        color = when {
                            focused -> TvWhite
                            isSelected -> TvWhite
                            else -> TvDim
                        },
                        fontSize = 15.sp,
                        fontWeight = if (isSelected || focused) FontWeight.Bold else FontWeight.Medium,
                        maxLines = 1,
                    )
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(2.dp)
                            .clip(CircleShape)
                            .background(
                                when {
                                    focused -> TvBrandRing
                                    isSelected -> TvWhite
                                    else -> Color.Transparent
                                },
                            ),
                    )
                }
            }
        }
        if (showDivider) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(1.dp)
                    .background(TvDivider),
            )
        }
    }
}

/**
 * Wholphin-style compact interactive metadata/stream/version chip for full-bleed detail headers.
 */
@Composable
fun TvMediaChip(
    label: String,
    modifier: Modifier = Modifier,
    highlight: Boolean = false,
    onLongClick: (() -> Unit)? = null,
    onClick: (() -> Unit)? = null,
    restColor: Color = TvCardElevated.copy(alpha = 0.85f),
) {
    var focused by remember { mutableStateOf(false) }
    val bg = when {
        focused -> TvPearl
        highlight -> TvBrandSoft.copy(alpha = 0.85f)
        else -> restColor
    }
    val borderColor = when {
        focused -> TvBrandRing
        highlight -> TvBrand.copy(alpha = 0.65f)
        else -> Color.Transparent
    }
    val textColor = when {
        focused -> TvPearlInk
        highlight -> TvInk
        else -> TvInk.copy(alpha = 0.88f)
    }
    val base = modifier
        .clip(RoundedCornerShape(8.dp))
        .background(bg)
        .border(if (focused) TvStrokeFocus else if (highlight) TvStrokeHairline else 0.dp, borderColor, RoundedCornerShape(8.dp))
    Box(
        modifier = if (onClick != null) {
            base.tvClickable(onFocusChange = { focused = it }, onLongClick = onLongClick, onClick = onClick)
                .padding(horizontal = 11.dp, vertical = 6.dp)
        } else {
            base.padding(horizontal = 11.dp, vertical = 6.dp)
        },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = textColor,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Wholphin-style circular secondary action button (used beside the pearl-white primary Play/Resume pill).
 */
@Composable
fun TvCircleActionButton(
    glyph: TvGlyph,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    accent: Color = TvInk,
) {
    var focused by remember { mutableStateOf(false) }
    Row(
        modifier = modifier
            .graphicsLayer {
                val s = if (focused) 1.05f else 1f
                scaleX = s
                scaleY = s
            }
            .clip(CircleShape)
            .background(if (focused) TvPearl else TvSurface.copy(alpha = 0.86f))
            .border(if (focused) 2.5.dp else 0.dp, if (focused) TvBrandRing else Color.Transparent, CircleShape)
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TvGlyphIcon(
            glyph = glyph,
            tint = if (focused) TvPearlInk else accent,
            size = 18.dp,
        )
        if (focused) {
            Text(
                text = label,
                color = TvPearlInk,
                fontSize = 14.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
            )
        }
    }
}

/**
 * Apple TV+ editorial shelf heading (non-focusable so vertical D-pad glides 1-click per shelf).
 */
@Composable
fun TvShelfHeader(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String = "",
) {
    Row(
        modifier = modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            text = title,
            color = TvWhite.copy(alpha = 0.94f),
            fontSize = 18.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = (-0.2).sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (subtitle.isNotBlank()) {
            Text(
                text = subtitle,
                color = TvDim,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
            )
        }
    }
}

/**
 * Apple TV+ 2:3 trailing "See All" card at the end of a horizontal shelf.
 */
@Composable
fun TvSeeAllPosterCard(
    shelfTitle: String,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    var focused by remember { mutableStateOf(false) }
    Box(
        modifier = modifier
            .graphicsLayer {
                val s = if (focused) 1.05f else 1f
                scaleX = s
                scaleY = s
            }
            .aspectRatio(2f / 3f)
            .clip(RoundedCornerShape(8.dp))
            .background(if (focused) TvPearl else TvCardElevated.copy(alpha = 0.86f))
            .border(
                width = if (focused) TvStrokeFocus else 0.dp,
                color = if (focused) TvWhite else Color.Transparent,
                shape = RoundedCornerShape(8.dp),
            )
            .videoReturnCard()
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(14.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = "›",
                color = if (focused) TvPearlInk else TvWhite,
                fontSize = 30.sp,
                fontWeight = FontWeight.Bold,
            )
            Text(
                text = "See All",
                color = if (focused) TvPearlInk else TvWhite,
                fontSize = 14.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
            )
            Text(
                text = shelfTitle,
                color = if (focused) TvPearlInk.copy(alpha = 0.72f) else TvDim,
                fontSize = 11.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                textAlign = androidx.compose.ui.text.style.TextAlign.Center,
            )
        }
    }
}

/**
 * Velvet-style subtle remote hint bar anchored at the bottom edge of browse screens.
 */
@Composable
fun TvRemoteHintsBar(
    leftHint: String = "← Menu",
    rightHints: List<String> = listOf("OK Open / Play", "Hold OK for actions"),
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier.fillMaxWidth().padding(top = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = leftHint,
            color = TvDim.copy(alpha = 0.72f),
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(18.dp)) {
            rightHints.forEach { hint ->
                Text(
                    text = hint,
                    color = TvDim.copy(alpha = 0.72f),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                )
            }
        }
    }
}

/**
 * Wholphin-style right-edge vertical A-Z scrubber for large Library/Discover grids.
 */
@Composable
fun TvAlphabetScrubber(
    availableBuckets: Map<Char, Int>,
    activeChar: Char?,
    onJumpToIndex: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (availableBuckets.size < 3) return
    val letters = remember { listOf('#') + ('A'..'Z').toList() }
    Column(
        modifier = modifier
            .fillMaxHeight()
            .width(28.dp)
            .padding(vertical = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.SpaceEvenly,
    ) {
        letters.forEach { ch ->
            val targetIdx = availableBuckets[ch]
            val enabled = targetIdx != null
            val isActive = ch == activeChar
            var focused by remember { mutableStateOf(false) }
            Box(
                modifier = Modifier
                    .size(20.dp)
                    .clip(CircleShape)
                    .background(
                        when {
                            focused -> TvBrand
                            isActive -> TvBrandSoft
                            else -> Color.Transparent
                        },
                    )
                    .then(
                        if (enabled) {
                            Modifier.tvClickable(
                                onFocusChange = { focused = it },
                                onClick = { onJumpToIndex(targetIdx) },
                            )
                        } else {
                            Modifier
                        },
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = ch.toString(),
                    color = when {
                        focused -> TvBrandOn
                        isActive -> TvBrandHover
                        enabled -> TvDim
                        else -> TvMuted.copy(alpha = 0.35f)
                    },
                    fontSize = 10.sp,
                    fontWeight = if (focused || isActive) FontWeight.Bold else FontWeight.Medium,
                )
            }
        }
    }
}

/**
 * Subtle floating item counter pill ("14 / 128") for TV poster grids (Wholphin style).
 */
@Composable
fun TvPositionCounter(
    currentIndex: Int,
    totalCount: Int,
    modifier: Modifier = Modifier,
) {
    if (totalCount <= 0) return
    val displayIdx = (currentIndex + 1).coerceIn(1, totalCount)
    Box(
        modifier = modifier
            .tvPanel(CircleShape, TvCardElevated.copy(alpha = 0.86f))
            .padding(horizontal = 12.dp, vertical = 4.dp),
    ) {
        Text(
            text = "$displayIdx / $totalCount",
            color = TvDim,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

data class TvQuickAction(
    val label: String,
    val primary: Boolean = false,
    val accent: Color = TvInk,
    val onClick: () -> Unit,
)

data class TvQuickActionMenu(
    val title: String,
    val subtitle: String = "",
    val actions: List<TvQuickAction>,
)

@Composable
fun TvQuickActionDialog(
    menu: TvQuickActionMenu,
    onDismiss: () -> Unit,
) {
    val firstFocus = remember { FocusRequester() }
    LaunchedEffect(menu.title) {
        delay(50)
        runCatching { firstFocus.requestFocus() }
    }
    TvModalOverlay(
        title = menu.title,
        subtitle = menu.subtitle.ifBlank { null },
        onDismiss = onDismiss,
        maxWidth = 460.dp,
        autoFocusClose = false,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            menu.actions.forEachIndexed { idx, action ->
                TvFocusButton(
                    label = action.label,
                    primary = action.primary,
                    accent = action.accent,
                    modifier = Modifier
                        .fillMaxWidth()
                        .then(if (idx == 0) Modifier.focusRequester(firstFocus) else Modifier),
                    onClick = {
                        onDismiss()
                        action.onClick()
                    },
                )
            }
        }
    }
}
