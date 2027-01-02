package com.peartube.app

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.net.URLEncoder
import java.util.Locale

internal const val EXTERNAL_KEEP_SECRET = com.peartube.shared.EXTERNAL_KEEP_SECRET

internal fun resolveLoopbackUrl(baseUrl: String?, rawUrl: String): String =
    com.peartube.shared.extResolveLoopbackUrl(baseUrl, rawUrl)

enum class DebridProviderType(val id: String, val label: String) {
    RealDebrid("realdebrid", "Real-Debrid"),
    TorBox("torbox", "TorBox"),
    AllDebrid("alldebrid", "AllDebrid"),
    Premiumize("premiumize", "Premiumize"),
    DebridLink("debridlink", "Debrid-Link"),
    Torrin("torrin", "Torrin"),
    ;

    companion object {
        fun fromId(raw: String): DebridProviderType? =
            entries.firstOrNull { it.id.equals(raw.trim(), ignoreCase = true) }

        fun labelFor(raw: String): String =
            fromId(raw)?.label ?: raw.trim().replaceFirstChar { it.uppercase(Locale.ROOT) }
    }
}

enum class IndexerProviderType(val id: String, val label: String, val urlPlaceholder: String) {
    Stremio("stremio", "Stremio", "https://torrentio.strem.fun/manifest.json"),
    Torznab("torznab", "Torznab", "http://192.168.1.10:9696/1/api"),
    Newznab("newznab", "Newznab", "https://api.nzbgeek.info/api"),
    Zilean("zilean", "Zilean", "https://zilean.example.com"),
    Nyaa("nyaa", "Nyaa", "https://nyaa.si"),
    ;

    companion object {
        fun fromId(raw: String): IndexerProviderType? =
            entries.firstOrNull { it.id.equals(raw.trim(), ignoreCase = true) }

        fun labelFor(raw: String): String =
            fromId(raw)?.label ?: raw.trim().replaceFirstChar { it.uppercase(Locale.ROOT) }
    }
}

val EXTERNAL_MAX_RESOLUTIONS = com.peartube.shared.EXTERNAL_MAX_RESOLUTIONS

// Re-export wire DTOs generated from spec/external-dto.json in com.peartube.shared.
typealias ExternalDebridConfig = com.peartube.shared.ExternalDebridConfig
typealias ExternalIndexerConfig = com.peartube.shared.ExternalIndexerConfig
typealias ExternalUsenetServerConfig = com.peartube.shared.ExternalUsenetServerConfig
typealias ExternalUsenetBridgeConfig = com.peartube.shared.ExternalUsenetBridgeConfig
typealias ExternalUsenetConfig = com.peartube.shared.ExternalUsenetConfig
typealias ExternalTorrentConfig = com.peartube.shared.ExternalTorrentConfig
typealias ExternalHomeRelayConfig = com.peartube.shared.ExternalHomeRelayConfig
typealias ExternalRankingConfig = com.peartube.shared.ExternalRankingConfig
typealias ExternalTorrentCapability = com.peartube.shared.ExternalTorrentCapability
typealias ExternalCapabilities = com.peartube.shared.ExternalCapabilities
typealias ExternalStreamingConfig = com.peartube.shared.ExternalStreamingConfig
typealias ExternalTestResult = com.peartube.shared.ExternalTestResult
typealias ExternalScorePart = com.peartube.shared.ExternalScorePart
typealias ExternalIndexerError = com.peartube.shared.ExternalIndexerError
typealias ExternalCandidate = com.peartube.shared.ExternalCandidate
typealias ExternalGlobalHit = com.peartube.shared.ExternalGlobalHit
typealias ExternalSearchCounts = com.peartube.shared.ExternalSearchCounts
typealias ExternalPearTubeHits = com.peartube.shared.ExternalPearTubeHits
typealias ExternalSearchResult = com.peartube.shared.ExternalSearchResult
typealias ExternalPlayResult = com.peartube.shared.ExternalPlayResult
typealias ExternalRefreshResult = com.peartube.shared.ExternalRefreshResult
typealias ExternalSaveResult = com.peartube.shared.ExternalSaveResult
typealias CatalogBrowseItem = com.peartube.shared.CatalogBrowseItem
typealias CatalogBrowseResult = com.peartube.shared.CatalogBrowseResult
typealias CatalogEpisode = com.peartube.shared.CatalogEpisode
typealias CatalogTitleDetail = com.peartube.shared.CatalogTitleDetail

/** What one catalog search found, movies and series asked together: the titles, or why there are none. */
data class CatalogSearchOutcome(
    val movies: List<CatalogBrowseItem>,
    val series: List<CatalogBrowseItem>,
    val error: String?,
    val note: String?,
    /** A half still waiting for its answer; its list is empty only because nothing came yet. */
    val moviesPending: Boolean = false,
    val seriesPending: Boolean = false,
    /** A half still waiting inside its limit: the search shows as running. */
    val searching: Boolean = false,
)

/**
 * How long a catalog search half may take before the screen says it got no answer, with a Retry. The search keeps
 * listening after it: a later answer still shows.
 */
const val CATALOG_SEARCH_LIMIT_MS = 15_000L

/**
 * Over HTTP, how long a catalog search socket may stay silent before the read gives up. A backstop for a dead
 * connection, far past the on-screen limit so a slow answer is never cut off. In-process HRPC has no such read limit.
 */
const val CATALOG_SEARCH_READ_TIMEOUT_MS = 120_000

/**
 * The movie and series requests of the latest catalog search, kept in [scope] so they outlive the search that
 * started them. Asking again for the same query, as Retry does, reuses a request still running or one that
 * answered; only a failed or provisional answer is asked again. A new query cancels the old query's requests.
 */
class CatalogSearchRequests(
    private val scope: CoroutineScope,
    private val fetch: suspend (type: String, query: String) -> Result<CatalogBrowseResult>,
) {
    private class Half(val answer: Deferred<Result<CatalogBrowseResult>>) {
        @Volatile var reusable = true
    }

    private var query = ""
    private val halves = HashMap<String, Half>()

    @Synchronized
    fun answer(query: String, type: String): Deferred<Result<CatalogBrowseResult>> {
        if (query != this.query) clear(query)
        halves[type]?.takeIf { it.reusable && !it.answer.isCancelled }?.let { return it.answer }
        lateinit var half: Half
        val answer = scope.async(Dispatchers.IO, start = CoroutineStart.LAZY) {
            fetch(type, query).also { result ->
                if (result.getOrNull()?.provisional != false) half.reusable = false
            }
        }
        half = Half(answer)
        halves[type] = half
        answer.start()
        return answer
    }

    @Synchronized
    fun clear(query: String = "") {
        halves.values.forEach { it.answer.cancel() }
        halves.clear()
        this.query = query
    }
}

/** The catalog search failure shown when a half got no answer within its limit. */
const val CATALOG_SEARCH_NO_ANSWER = "Movies and shows search got no answer. Check the connection and retry."

/**
 * Listens for the movie and series answers to [query] from [requests] and calls [publish] after each change, so
 * the half that answers first shows without waiting for the other; `done` is true once both answered. A half
 * still silent after [limitMs] publishes [CATALOG_SEARCH_NO_ANSWER] while the search keeps listening: its
 * answer, when it comes, replaces the message. Leaving this function never cancels the requests.
 */
suspend fun searchCatalogProgressively(
    requests: CatalogSearchRequests,
    query: String,
    limitMs: Long = CATALOG_SEARCH_LIMIT_MS,
    publish: (outcome: CatalogSearchOutcome, done: Boolean) -> Unit,
) = coroutineScope {
    // (isSeries, answer); a null answer means the half passed its limit and is still being waited for.
    val events = Channel<Pair<Boolean, Result<CatalogBrowseResult>?>>(4)
    for (isSeries in listOf(false, true)) {
        val answer = requests.answer(query, if (isSeries) "series" else "movie")
        launch {
            val early = withTimeoutOrNull(limitMs) { answer.await() }
            if (early == null) {
                events.send(isSeries to null)
                events.send(isSeries to answer.await())
            } else {
                events.send(isSeries to early)
            }
        }
    }
    var movies: Result<CatalogBrowseResult>? = null
    var series: Result<CatalogBrowseResult>? = null
    var moviesLate = false
    var seriesLate = false
    while (movies == null || series == null) {
        val (isSeries, answer) = events.receive()
        when {
            answer == null && isSeries -> seriesLate = true
            answer == null -> moviesLate = true
            isSeries -> series = answer
            else -> movies = answer
        }
        publish(catalogSearchOutcome(movies, series, moviesLate, seriesLate), movies != null && series != null)
    }
}

/**
 * Reads the movie and series answers of one catalog search, either still pending (null); an error or note counts
 * only when no answer so far found anything.
 */
fun catalogSearchOutcome(
    movies: Result<CatalogBrowseResult>?,
    series: Result<CatalogBrowseResult>?,
    moviesLate: Boolean = false,
    seriesLate: Boolean = false,
): CatalogSearchOutcome {
    val movieResult = movies?.getOrNull()
    val seriesResult = series?.getOrNull()
    val movieItems = movieResult?.items.orEmpty()
    val seriesItems = seriesResult?.items.orEmpty()
    val empty = movieItems.isEmpty() && seriesItems.isEmpty()
    return CatalogSearchOutcome(
        movies = movieItems,
        series = seriesItems,
        error = if (!empty) null else movies?.exceptionOrNull()?.message
            ?: series?.exceptionOrNull()?.message
            ?: movieResult?.error?.takeIf { it.isNotBlank() }
            ?: seriesResult?.error?.takeIf { it.isNotBlank() }
            ?: CATALOG_SEARCH_NO_ANSWER.takeIf { (movies == null && moviesLate) || (series == null && seriesLate) },
        note = if (!empty) null else movieResult?.note?.takeIf { it.isNotBlank() }
            ?: seriesResult?.note?.takeIf { it.isNotBlank() },
        moviesPending = movies == null,
        seriesPending = series == null,
        searching = (movies == null && !moviesLate) || (series == null && !seriesLate),
    )
}

suspend fun LoopbackApi.getExternalConfig(): Result<ExternalStreamingConfig> = requestJson(
    method = "GET",
    path = "/v1/external/config",
    readTimeoutMs = 10_000,
).mapCatching { ExternalStreamingConfig.from(it) }

suspend fun LoopbackApi.updateExternalConfig(patch: JSONObject): Result<ExternalStreamingConfig> = requestJson(
    method = "PUT",
    path = "/v1/external/config",
    body = patch,
    readTimeoutMs = 15_000,
).mapCatching { ExternalStreamingConfig.from(it) }

suspend fun LoopbackApi.testExternalTarget(
    kind: String,
    id: String? = null,
    config: JSONObject? = null,
): Result<ExternalTestResult> {
    val payload = JSONObject().put("kind", kind.trim()).apply {
        id?.trim()?.takeIf { it.isNotEmpty() }?.let { put("id", it) }
        if (config != null) put("config", config)
    }
    return requestJson(
        method = "POST",
        path = "/v1/external/test",
        body = payload,
        readTimeoutMs = 20_000,
    ).mapCatching { ExternalTestResult.from(it) }
}

suspend fun LoopbackApi.searchExternalStreams(
    id: String = "",
    imdbId: String = "",
    type: String = "movie",
    title: String = "",
    year: Int? = null,
    season: Int? = null,
    episode: Int? = null,
    query: String = "",
): Result<ExternalSearchResult> {
    val payload = buildExternalPlayPayload(id, imdbId, type, title, year, season, episode, query, false, null)
    val base = baseUrl()
    return requestJson(
        method = "POST",
        path = "/v1/external/search",
        body = payload,
        readTimeoutMs = 25_000,
    ).mapCatching { ExternalSearchResult.from(it, base) }
}

private fun buildExternalPlayPayload(
    id: String,
    imdbId: String,
    type: String,
    title: String,
    year: Int?,
    season: Int?,
    episode: Int?,
    query: String,
    preferExternal: Boolean,
    candidateId: String?,
): JSONObject = JSONObject().apply {
    if (id.isNotBlank()) put("id", id.trim())
    if (imdbId.isNotBlank()) put("imdbId", imdbId.trim())
    if (type.isNotBlank()) put("type", type.trim().lowercase(Locale.ROOT))
    if (title.isNotBlank()) put("title", title.trim())
    if (year != null && year > 0) put("year", year)
    if (season != null && season >= 0) put("season", season)
    if (episode != null && episode >= 1) put("episode", episode)
    if (query.isNotBlank()) put("query", query.trim())
    if (preferExternal) put("preferExternal", true)
    candidateId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("candidateId", it) }
}

suspend fun LoopbackApi.playExternalTitle(
    id: String = "",
    imdbId: String = "",
    type: String = "movie",
    title: String = "",
    year: Int? = null,
    season: Int? = null,
    episode: Int? = null,
    query: String = "",
    preferExternal: Boolean = false,
    candidateId: String? = null,
): Result<ExternalPlayResult> {
    val payload = buildExternalPlayPayload(
        id = id,
        imdbId = imdbId,
        type = type,
        title = title,
        year = year,
        season = season,
        episode = episode,
        query = query,
        preferExternal = preferExternal,
        candidateId = candidateId,
    )
    val base = baseUrl()
    return requestJson(
        method = "POST",
        path = "/v1/external/play",
        body = payload,
        readTimeoutMs = 35_000,
    ).mapCatching { ExternalPlayResult.from(it, base) }
}

suspend fun LoopbackApi.prewarmExternalTitle(
    id: String = "",
    imdbId: String = "",
    type: String = "movie",
    title: String = "",
    year: Int? = null,
    season: Int? = null,
    episode: Int? = null,
    query: String = "",
    preferExternal: Boolean = false,
    candidateId: String? = null,
): Result<JSONObject> {
    val payload = buildExternalPlayPayload(
        id = id,
        imdbId = imdbId,
        type = type,
        title = title,
        year = year,
        season = season,
        episode = episode,
        query = query,
        preferExternal = preferExternal,
        candidateId = candidateId,
    )
    return requestJson(
        method = "POST",
        path = "/v1/external/prewarm",
        body = payload,
        readTimeoutMs = 25_000,
    )
}

suspend fun LoopbackApi.resolveExternalCandidate(
    candidateId: String,
    avoidProvider: String = "",
): Result<ExternalPlayResult> {
    val cleanId = candidateId.trim()
    if (cleanId.isEmpty()) {
        return Result.failure(LoopbackApiException("Candidate id is required."))
    }
    val base = baseUrl()
    val body = JSONObject().put("candidateId", cleanId)
    val cleanAvoid = avoidProvider.trim()
    if (cleanAvoid.isNotEmpty()) {
        body.put("avoidProvider", cleanAvoid)
    }
    return requestJson(
        method = "POST",
        path = "/v1/external/resolve",
        body = body,
        readTimeoutMs = 30_000,
    ).mapCatching { ExternalPlayResult.from(it, base) }
}

suspend fun LoopbackApi.refreshExternalStream(token: String): Result<ExternalRefreshResult> {
    val cleanToken = token.trim()
    if (cleanToken.isEmpty()) {
        return Result.failure(LoopbackApiException("Stream token is required."))
    }
    val base = baseUrl()
    return requestJson(
        method = "POST",
        path = "/v1/external/refresh",
        body = JSONObject().put("token", cleanToken),
        readTimeoutMs = 20_000,
    ).mapCatching { ExternalRefreshResult.from(it, base) }
}

suspend fun LoopbackApi.saveExternalStream(
    token: String? = null,
    candidateId: String? = null,
    url: String? = null,
    id: String = "",
    title: String = "",
    year: Int? = null,
    target: String? = null,
    isPrivate: Boolean = false,
): Result<ExternalSaveResult> {
    val payload = JSONObject().apply {
        token?.trim()?.takeIf { it.isNotEmpty() }?.let { put("token", it) }
        candidateId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("candidateId", it) }
        url?.trim()?.takeIf { it.isNotEmpty() }?.let { put("url", it) }
        if (id.isNotBlank()) put("id", id.trim())
        if (title.isNotBlank()) put("title", title.trim())
        if (year != null && year > 0) put("year", year)
        target?.trim()?.takeIf { it.isNotEmpty() }?.let { put("target", it.lowercase(Locale.ROOT)) }
        if (isPrivate) put("private", true)
    }
    return requestJson(
        method = "POST",
        path = "/v1/external/save",
        body = payload,
        readTimeoutMs = 30_000,
    ).mapCatching { ExternalSaveResult.from(it) }
}

private suspend inline fun <T> LoopbackApi.getAndParseOnDefault(
    path: String,
    readTimeoutMs: Int,
    crossinline parse: (JSONObject, String?) -> T,
): Result<T> {
    val base = baseUrl()
    val json = requestJson(method = "GET", path = path, readTimeoutMs = readTimeoutMs)
        .getOrElse { return Result.failure(it) }
    return withContext(Dispatchers.Default) {
        try {
            Result.success(parse(json, base))
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            Result.failure(e)
        }
    }
}

private fun cleanImdbId(raw: String): String =
    raw.trim().removePrefix("imdb:").substringBefore(':').trim()

suspend fun LoopbackApi.browseCatalog(
    type: String = "movie",
    list: String = "top",
    genre: String = "",
    query: String = "",
    skip: Int = 0,
    readTimeoutMs: Int = 15_000,
): Result<CatalogBrowseResult> {
    val params = buildList {
        val cleanType = if (type.equals("series", ignoreCase = true)) "series" else "movie"
        add("type=${URLEncoder.encode(cleanType, "UTF-8")}")
        add("list=${URLEncoder.encode(list.trim().ifBlank { "top" }, "UTF-8")}")
        genre.trim().takeIf { it.isNotEmpty() }?.let { add("genre=${URLEncoder.encode(it, "UTF-8")}") }
        query.trim().takeIf { it.isNotEmpty() }?.let { add("q=${URLEncoder.encode(it, "UTF-8")}") }
        if (skip > 0) add("skip=$skip")
    }
    return getAndParseOnDefault("/v1/catalog/browse?${params.joinToString("&")}", readTimeoutMs, com.peartube.shared.CatalogBrowseResult::from)
}

suspend fun LoopbackApi.getSimilarCatalog(
    imdbId: String,
    type: String = "",
    skip: Int = 0,
    limit: Int = 24,
): Result<CatalogBrowseResult> {
    val cleanImdb = cleanImdbId(imdbId)
    if (cleanImdb.isEmpty()) return Result.failure(LoopbackApiException("IMDb id is required."))
    val encodedId = URLEncoder.encode(cleanImdb, "UTF-8").replace("+", "%20")
    val params = buildList {
        val cleanType = type.trim().lowercase(Locale.ROOT)
        if (cleanType == "series" || cleanType == "movie") add("type=$cleanType")
        if (skip > 0) add("skip=$skip")
        if (limit > 0 && limit != 24) add("limit=$limit")
    }
    val querySuffix = if (params.isNotEmpty()) "?${params.joinToString("&")}" else ""
    return getAndParseOnDefault("/v1/catalog/similar/$encodedId$querySuffix", 20_000, com.peartube.shared.CatalogBrowseResult::from)
}

suspend fun LoopbackApi.getCatalogTitle(
    imdbId: String,
    type: String = "",
): Result<CatalogTitleDetail> {
    val cleanImdb = cleanImdbId(imdbId)
    if (cleanImdb.isEmpty()) return Result.failure(LoopbackApiException("IMDb id is required."))
    val encodedId = URLEncoder.encode(cleanImdb, "UTF-8").replace("+", "%20")
    val querySuffix = type.trim().takeIf { it.isNotEmpty() }?.let {
        "?type=${URLEncoder.encode(it.lowercase(Locale.ROOT), "UTF-8")}"
    }.orEmpty()
    return getAndParseOnDefault("/v1/catalog/title/$encodedId$querySuffix", 15_000, com.peartube.shared.CatalogTitleDetail::from)
}

private val SEGMENTS_IMDB_RE = Regex("^tt\\d{5,12}$", RegexOption.IGNORE_CASE)
internal const val SEGMENTS_HRPC_TIMEOUT_MS = 9_500
internal const val SEGMENTS_OUTER_TIMEOUT_MS = 10_000L

suspend fun LoopbackApi.fetchSegments(
    imdbId: String,
    season: Int? = null,
    episode: Int? = null,
    isMovie: Boolean = false,
): MediaSegments? {
    val cleanImdb = cleanImdbId(imdbId).lowercase(Locale.ROOT)
    if (!SEGMENTS_IMDB_RE.matches(cleanImdb)) return null
    val query = if (isMovie) {
        "imdbId=${URLEncoder.encode(cleanImdb, "UTF-8")}&isMovie=1"
    } else {
        if (season == null || episode == null || season < 1 || episode < 1) return null
        "imdbId=${URLEncoder.encode(cleanImdb, "UTF-8")}&season=$season&episode=$episode"
    }
    return try {
        withTimeoutOrNull(SEGMENTS_OUTER_TIMEOUT_MS) {
            requestJson(
                method = "GET",
                path = "/v1/meta/segments?$query",
                readTimeoutMs = SEGMENTS_HRPC_TIMEOUT_MS,
            ).getOrNull()?.let(MediaSegments::fromJson)
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }
}
