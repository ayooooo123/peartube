package com.peartube.shared

import android.graphics.Bitmap
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogBrowseResult
import com.peartube.app.CatalogTitleDetail
import com.peartube.app.CinemaDiscoverData
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.CinemaEpisodeMeta
import com.peartube.app.CinemaTitleMeta
import com.peartube.app.LoopbackApi
import com.peartube.app.MetaCard
import com.peartube.app.MetaList
import com.peartube.app.ThumbHash
import com.peartube.app.browseCatalog
import com.peartube.app.extractImdbId
import com.peartube.app.fold
import com.peartube.app.imdbBackdropUrl
import com.peartube.app.imdbPosterUrl
import com.peartube.app.resolveLoopbackThumbUrl
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URLEncoder
import java.util.Base64
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

internal inline fun runDiscoverQuietly(op: String, block: () -> Unit) {
    runCatching(block).onFailure { err ->
        runCatching { android.util.Log.d("PearTubeDiscover", "$op failed", err) }.getOrNull()
    }
}

internal fun logDiscoverWarn(msg: String) {
    runCatching { android.util.Log.w("PearTubeDiscover", msg) }.getOrNull()
}

internal fun JSONObject.optStr(key: String): String =
    if (isNull(key)) "" else optString(key, "").trim()

internal fun normalizeThumbUrl(raw: String): String {
    val trimmed = raw.trim()
    return when {
        trimmed.startsWith("//") -> "https:$trimmed"
        trimmed.startsWith("http://", ignoreCase = true) -> "https://${trimmed.substring(7)}"
        else -> trimmed
    }
}

internal fun encodeQueryParams(vararg pairs: Pair<String, String>): String =
    pairs.mapNotNull { (k, v) ->
        val clean = v.trim()
        if (clean.isEmpty()) null else "$k=${URLEncoder.encode(clean, "UTF-8")}"
    }.joinToString("&")

/** Thread-safe in-memory TTL cache shared across discovery, metadata, and audio resolution. */
internal class TtlCache<V : Any>(private val ttlMs: Long) {
    private val map = ConcurrentHashMap<String, Pair<Long, V>>()

    fun get(key: String, now: Long = System.currentTimeMillis()): V? =
        map[key]?.takeIf { now - it.first < ttlMs }?.second

    fun put(key: String, value: V, now: Long = System.currentTimeMillis()) {
        map[key] = now to value
    }

    fun clear() = map.clear()
}

/**
 * Local P2P-first metadata cache, fail-closed policy state, write-through pipeline,
 * IMDb/cinema catalog cache, and album art URL cache shared by phone and TV.
 */
internal object DiscoveryMetaCache {
    private val ARTIST_SPLIT_RE = Regex(
        "\\s*(?:,|&|\\band\\b|\\bfeat\\.?|\\bft\\.?|\\bfeaturing\\b|\\bwith\\b|\\bx\\b)\\s*",
        RegexOption.IGNORE_CASE,
    )
    private val YEAR_FOUR_RE = Regex("(19|20)[0-9]{2}")
    private val RUNTIME_MINS_RE = Regex("^([0-9]+)\\s*(?:min|mins|m)\\b", RegexOption.IGNORE_CASE)
    private val TITLE_STRIP_EP_RE = Regex("\\s+S[0-9]+E[0-9]+$", RegexOption.IGNORE_CASE)
    private val TITLE_STRIP_PAREN_YEAR_RE = Regex("\\s+\\((19|20)[0-9]{2}\\)$")
    private val METAHUB_ART_URL_RE = Regex(
        "^https://images\\.metahub\\.space/(poster|background)/[^/]+/(tt[0-9]{5,10})/img(?:\\?.*)?$",
        RegexOption.IGNORE_CASE,
    )
    private val EDITION_NOISE_KEYS = listOf(
        "soundcloud", "youtube", "rumble", "flac", "mp3", "aac", "opus", "24bit",
        "remaster", "deluxe", "expanded", "explicit", "clean", "bonus", "edition",
        "anniversary", "special", "standard", "complete", "soundtrack", "original", "version",
    )

    private const val MAX_META_WRITEBACK_ART_BYTES = 256 * 1024
    private const val CINEMA_DISCOVER_DISK_TTL_MS = 30 * 60_000L
    private const val P2P_MISS_TTL_MS = 2 * 60_000L

    private val albumArtUrlCache = ConcurrentHashMap<String, String>()
    private val albumArtNegativeCache = ConcurrentHashMap<String, Long>()
    private val albumArtInFlight = ConcurrentHashMap<String, CompletableDeferred<String?>>()
    private val titleImdbCache = ConcurrentHashMap<String, String>()
    private val titleMetaCache = ConcurrentHashMap<String, CinemaTitleMeta>()
    private val imdbPosterUrlCache = ConcurrentHashMap<String, String>()
    private val imdbBackdropUrlCache = ConcurrentHashMap<String, String>()
    private val imdbP2pMissCache = ConcurrentHashMap<String, Long>()
    private val cinemaDiscoverCache = ConcurrentHashMap<String, CinemaDiscoverData>()

    @Volatile internal var localApiBaseUrl: String? = null
    @Volatile internal var failClosedMeta: Boolean = false
    @Volatile internal var clearnetRequestHook: ((String) -> Unit)? = null
    @Volatile internal var onAlbumArtRemembered: ((artist: String, album: String, url: String) -> Unit)? = null

    private val _localMetaEpoch = MutableStateFlow(0)
    val localMetaEpoch: StateFlow<Int> = _localMetaEpoch.asStateFlow()
    internal val localMetaClient = LoopbackApi { localApiBaseUrl }

    private val metaWritebackScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val metaWritebackChannel = Channel<JSONObject>(capacity = 64)
    private val metaWritebackSeen = ConcurrentHashMap.newKeySet<String>()

    init {
        metaWritebackScope.launch {
            for (payload in metaWritebackChannel) {
                runDiscoverQuietly("meta writeback") { localMetaClient.postMetaCache(payload) }
            }
        }
    }

    private fun rebaseP2pArtHashCache(
        cache: ConcurrentHashMap<String, String>,
        kind: String,
        newBase: String?,
    ) {
        val preserved = HashMap<String, String>()
        for ((tt, existingUrl) in cache.entries) {
            val req = parseIpcArtUrl(existingUrl) ?: continue
            val hash = ExternalImageCache.extractP2pArtHash(req) ?: continue
            preserved[tt] = if (newBase.isNullOrEmpty()) {
                "/v1/$kind/$tt?hash=$hash"
            } else {
                "$newBase/v1/$kind/$tt?hash=$hash"
            }
        }
        cache.clear()
        cache.putAll(preserved)
    }

    /**
     * Thread-safe runtime configuration for P2P-first metadata & fail-closed privacy mode.
     * Returns true if the endpoint or privacy mode changed.
     */
    fun configureLocalMeta(apiBaseUrl: String?, failClosed: Boolean): Boolean {
        val normalized = apiBaseUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
        val changed = localApiBaseUrl != normalized || failClosedMeta != failClosed
        localApiBaseUrl = normalized
        failClosedMeta = failClosed
        ExternalImageCache.updateFailClosedPolicy(failClosed)
        ActiveEngineBridge.setApiReady(normalized != null)
        if (normalized != null) {
            ExternalImageCache.rememberLoopbackOrigin(normalized)
        }
        if (changed) {
            titleMetaCache.clear()
            cinemaDiscoverCache.clear()
            titleImdbCache.clear()
            // Preserve verified 64-hex P2P art hashes across origin, null-restart, and privacy transitions so pinned
            // Rust ABI v2 can still resolve locally held P2P artwork in private mode, while dropping clearnet URLs.
            rebaseP2pArtHashCache(imdbPosterUrlCache, "poster", normalized)
            rebaseP2pArtHashCache(imdbBackdropUrlCache, "backdrop", normalized)
            imdbP2pMissCache.clear()
            albumArtNegativeCache.clear()
            metaWritebackSeen.clear()
            ExternalImageCache.clearNegativeCache()
            _localMetaEpoch.value = _localMetaEpoch.value + 1
        }
        return changed
    }

    fun clearImdbArtUrlCachesForTesting() {
        imdbPosterUrlCache.clear()
        imdbBackdropUrlCache.clear()
    }

    fun isFailClosed(): Boolean = failClosedMeta

    fun hasEngineEndpoint(): Boolean =
        localApiBaseUrl != null || ActiveEngineBridge.current()?.isBinaryRpc == true

    private fun canWriteThroughLocalMeta(): Boolean = !failClosedMeta && hasEngineEndpoint()

    private fun resolveCachedImdbArtUrl(raw: String?): String? {
        val clean = raw?.trim().orEmpty()
        if (clean.isEmpty()) return null
        if (!clean.startsWith("/")) return clean
        val base = localApiBaseUrl
            ?: if (ActiveEngineBridge.current()?.isBinaryRpc == true) "http://peartube.ipc" else return null
        return "$base$clean"
    }

    fun cachedImdbPosterUrl(tt: String): String? = resolveCachedImdbArtUrl(imdbPosterUrlCache[tt])

    fun cachedImdbBackdropUrl(tt: String): String? = resolveCachedImdbArtUrl(imdbBackdropUrlCache[tt])

    fun localLegacyArtUrl(tt: String, kind: String): String? {
        val base = localApiBaseUrl ?: return null
        return "$base/v1/$kind/$tt"
    }

    fun resolveLocalArtUrl(rawPath: String?, hashFallback: String = ""): String {
        val base = localApiBaseUrl
            ?: if (ActiveEngineBridge.current()?.isBinaryRpc == true) "http://peartube.ipc" else return ""
        val path = rawPath?.trim().orEmpty().ifBlank {
            if (hashFallback.length == 64) "/v1/art/$hashFallback" else ""
        }
        if (path.isEmpty()) return ""
        return resolveLoopbackThumbUrl(base, path).orEmpty()
    }

    fun resolveEngineAssetUrl(raw: String, apiBaseUrl: String? = localApiBaseUrl): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
            val base = apiBaseUrl?.trimEnd('/')
                ?: if (ActiveEngineBridge.current()?.isBinaryRpc == true) "http://peartube.ipc" else return ""
            return "$base$trimmed"
        }
        return normalizeThumbUrl(trimmed)
    }

    fun rememberCardArtAndThumb(card: MetaCard, posterUrl: String, backdropUrl: String) {
        val tt = extractImdbId(card.id)
        if (tt != null) {
            if (posterUrl.isNotBlank()) imdbPosterUrlCache[tt] = posterUrl
            if (backdropUrl.isNotBlank()) imdbBackdropUrlCache[tt] = backdropUrl
        }
        if (card.thumbHash.isNotBlank()) {
            ThumbHash.rememberThumbHash(card.id, card.thumbHash)
            if (tt != null) {
                ThumbHash.rememberThumbHash("imdb:$tt", card.thumbHash)
                ThumbHash.rememberThumbHash(tt, card.thumbHash)
            }
            if (posterUrl.isNotBlank()) ThumbHash.rememberThumbHash(posterUrl, card.thumbHash)
            if (backdropUrl.isNotBlank()) ThumbHash.rememberThumbHash(backdropUrl, card.thumbHash)
        }
    }

    fun rememberAlbumCardThumbAndArt(
        id: String,
        artist: String,
        album: String,
        artUrl: String,
        thumbHash: String,
        rememberAlbum: Boolean = true,
    ) {
        if (thumbHash.isNotBlank()) {
            if (id.isNotBlank()) ThumbHash.rememberThumbHash(id, thumbHash)
            if (artUrl.isNotBlank()) ThumbHash.rememberThumbHash(artUrl, thumbHash)
            albumArtThumbKey(artist, album)?.let { ThumbHash.rememberThumbHash(it, thumbHash) }
        }
        if (rememberAlbum && artUrl.isNotBlank() && artist.isNotBlank()) {
            rememberAlbumArtUrl(artist, album, artUrl)
        }
    }

    private fun enqueueMetaWriteback(dedupKey: String, payload: JSONObject) {
        if (!canWriteThroughLocalMeta()) return
        if (metaWritebackSeen.contains(dedupKey)) return
        if (metaWritebackChannel.trySend(payload).isSuccess) {
            if (metaWritebackSeen.size >= 1024) metaWritebackSeen.clear()
            metaWritebackSeen.add(dedupKey)
        }
    }

    fun parseMetahubArtUrl(url: String): Pair<String, Boolean>? {
        val m = METAHUB_ART_URL_RE.matchEntire(url.trim()) ?: return null
        val slot = m.groupValues[1].lowercase(Locale.ROOT)
        val tt = m.groupValues[2].lowercase(Locale.ROOT)
        return tt to (slot == "background")
    }

    private fun buildBaseCardPayload(
        imdbId: String,
        kind: String,
        title: String,
        yearRaw: String,
        ratingRaw: String,
        runtimeRaw: String,
        genres: List<String>,
    ): JSONObject? {
        val tt = extractImdbId(imdbId) ?: return null
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty()) return null
        val year = YEAR_FOUR_RE.find(yearRaw)?.value?.toIntOrNull() ?: 0
        val ratingDouble = ratingRaw.trim().toDoubleOrNull()
        val ratingX10 = if (ratingDouble != null && ratingDouble.isFinite() && ratingDouble > 0.0) {
            Math.round(ratingDouble * 10.0).toInt().coerceIn(1, 100)
        } else {
            0
        }
        val runtimeMin = Regex("(\\d+)").find(runtimeRaw)?.groupValues?.get(1)?.toIntOrNull()?.coerceIn(0, 0xffff) ?: 0
        return JSONObject().apply {
            put("id", "imdb:$tt")
            put("kind", if (kind.equals("series", ignoreCase = true)) "series" else "movie")
            put("title", cleanTitle)
            if (year > 0) put("year", year)
            if (ratingX10 > 0) put("ratingX10", ratingX10)
            if (runtimeMin > 0) put("runtimeMin", runtimeMin)
            if (genres.isNotEmpty()) put("genres", JSONArray(genres.take(16)))
        }
    }

    fun buildMetaCardCachePayload(item: CinemaDiscoverItem): JSONObject? =
        buildBaseCardPayload(item.imdbId, item.kind, item.title, item.year, item.rating, item.runtime, item.genres)

    fun buildMetaDetailCachePayload(meta: CinemaTitleMeta): JSONObject? {
        val tt = extractImdbId(meta.imdbId) ?: return null
        val base = buildBaseCardPayload(
            meta.imdbId, meta.kind, meta.title, meta.year, meta.rating, meta.runtime, meta.genres,
        ) ?: return null
        val itemsArr = JSONArray()
        meta.episodes.values
            .sortedWith(compareBy<CinemaEpisodeMeta> { it.season }.thenBy { it.episode })
            .take(512)
            .forEach { ep ->
                if (ep.season >= 0 && ep.episode > 0) {
                    val sPad = ep.season.toString().padStart(2, '0')
                    val ePad = ep.episode.toString().padStart(2, '0')
                    itemsArr.put(
                        JSONObject().apply {
                            put("label", ep.name.ifBlank { "Episode ${ep.episode}" })
                            put("subId", "imdb:$tt:s${sPad}e${ePad}")
                            put("season", ep.season)
                            put("number", ep.episode)
                            put("runtimeMin", 0)
                        },
                    )
                }
            }
        val detailObj = JSONObject().apply {
            put("synopsis", meta.description)
            put("cast", JSONArray(meta.cast.take(64)))
            put("directors", JSONArray())
            put("tags", JSONArray(meta.genres.take(32)))
            put("items", itemsArr)
            put("externalIds", JSONArray().put(JSONObject().put("key", "imdb").put("value", tt)))
        }
        return base.put("detail", detailObj)
    }

    fun writeThroughTitleMeta(meta: CinemaTitleMeta) {
        if (!canWriteThroughLocalMeta()) return
        val payload = buildMetaDetailCachePayload(meta) ?: return
        val tt = extractImdbId(meta.imdbId) ?: return
        enqueueMetaWriteback("detail:$tt", payload)
    }

    fun writeThroughDiscoverItems(items: List<CinemaDiscoverItem>) {
        if (!canWriteThroughLocalMeta()) return
        for (item in items.take(40)) {
            val tt = extractImdbId(item.imdbId) ?: continue
            val payload = buildMetaCardCachePayload(item) ?: continue
            enqueueMetaWriteback("card:$tt", payload)
        }
    }

    fun writeThroughArtBytes(url: String, rawBytes: ByteArray, decoded: Bitmap) {
        if (!canWriteThroughLocalMeta()) return
        val (tt, isBackdrop) = parseMetahubArtUrl(url) ?: return
        val slot = if (isBackdrop) "backdrop" else "poster"
        val dedupKey = "art:$tt:$slot"
        if (metaWritebackSeen.contains(dedupKey)) return
        val outBytes = if (rawBytes.size in 1..MAX_META_WRITEBACK_ART_BYTES) {
            rawBytes
        } else {
            val baos = ByteArrayOutputStream()
            val ok = runCatching { decoded.compress(Bitmap.CompressFormat.JPEG, 82, baos) }.getOrDefault(false)
            if (!ok) return
            val compressed = baos.toByteArray()
            if (compressed.isEmpty() || compressed.size > MAX_META_WRITEBACK_ART_BYTES) return
            compressed
        }
        val b64 = Base64.getEncoder().encodeToString(outBytes)
        val payload = JSONObject().apply {
            put("id", "imdb:$tt")
            put(if (isBackdrop) "backdropBase64" else "posterBase64", b64)
        }
        enqueueMetaWriteback(dedupKey, payload)
    }

    private suspend fun fetchLocalImdbArtPair(tt: String): Pair<String, String>? {
        if (localApiBaseUrl == null) return null
        val missedAt = imdbP2pMissCache[tt]
        if (missedAt != null && System.currentTimeMillis() - missedAt < P2P_MISS_TTL_MS) return null
        val card = localMetaClient.getMetaCard("imdb:$tt")
        if (card == null) {
            imdbP2pMissCache[tt] = System.currentTimeMillis()
            return null
        }
        val posterUrl = resolveLocalArtUrl(card.posterUrl, card.posterHash)
        val backdropUrl = resolveLocalArtUrl(card.backdropUrl, card.backdropHash)
        rememberCardArtAndThumb(card, posterUrl, backdropUrl)
        imdbP2pMissCache.remove(tt)
        return backdropUrl to posterUrl
    }

    suspend fun resolveImdbPosterUrl(imdb: String?): String? = withContext(Dispatchers.IO) {
        val tt = extractImdbId(imdb) ?: return@withContext null
        cachedImdbPosterUrl(tt)?.let { return@withContext it }
        fetchLocalImdbArtPair(tt)?.second?.takeIf { it.isNotBlank() }?.let { return@withContext it }
        if (failClosedMeta) return@withContext null
        ExternalImageCache.metahubArtUrl(tt, "poster")
    }

    suspend fun resolveImdbArtUrls(imdb: String?): Pair<String?, String?> = withContext(Dispatchers.IO) {
        val tt = extractImdbId(imdb) ?: return@withContext (null to null)
        val cachedBackdrop = cachedImdbBackdropUrl(tt)
        val cachedPoster = cachedImdbPosterUrl(tt)
        if (cachedBackdrop != null || cachedPoster != null) {
            return@withContext (cachedBackdrop to cachedPoster)
        }
        fetchLocalImdbArtPair(tt)?.let { (backdrop, poster) ->
            if (backdrop.isNotBlank() || poster.isNotBlank()) {
                return@withContext (backdrop.ifBlank { null } to poster.ifBlank { null })
            }
        }
        if (failClosedMeta) return@withContext (null to null)
        ExternalImageCache.metahubArtUrl(tt, "backdrop") to ExternalImageCache.metahubArtUrl(tt, "poster")
    }

    fun cachedTitleImdb(title: String, isSeries: Boolean): String? {
        val key = titleImdbCacheKey(title, isSeries) ?: return null
        return titleImdbCache[key]?.takeIf { it.isNotEmpty() }
    }

    fun cachedTitleMeta(imdb: String?, isSeries: Boolean): CinemaTitleMeta? {
        val tt = extractImdbId(imdb) ?: return null
        val kind = if (isSeries) "series" else "movie"
        return titleMetaCache["$kind:$tt"]
    }

    suspend fun resolveTitleImdb(title: String, isSeries: Boolean): String? = withContext(Dispatchers.IO) {
        val cleanTitle = cleanLookupTitle(title)
        val key = titleImdbCacheKey(cleanTitle, isSeries) ?: return@withContext null
        titleImdbCache[key]?.let { cached -> return@withContext cached.takeIf { it.isNotEmpty() } }
        val kind = if (isSeries) "series" else "movie"

        // Step 1: P2P metadata search first
        if (localApiBaseUrl != null) {
            val hits = localMetaClient.searchMeta(kind = kind, query = cleanTitle, limit = 8)
            val targetFold = fold(cleanTitle)
            val best = hits.firstOrNull { extractImdbId(it.id) != null && fold(it.title) == targetFold }
                ?: hits.firstOrNull { extractImdbId(it.id) != null }
            val tt = best?.let { extractImdbId(it.id) }
            if (tt != null) {
                val posterUrl = resolveLocalArtUrl(best.posterUrl, best.posterHash)
                if (posterUrl.isNotBlank()) imdbPosterUrlCache[tt] = posterUrl
                if (best.thumbHash.isNotBlank()) {
                    ThumbHash.rememberThumbHash("imdb:$tt", best.thumbHash)
                    ThumbHash.rememberThumbHash(tt, best.thumbHash)
                    if (posterUrl.isNotBlank()) ThumbHash.rememberThumbHash(posterUrl, best.thumbHash)
                }
                titleImdbCache[key] = tt
                return@withContext tt
            }
        }

        // Step 2: Fail closed when Private Routing or P2P-only metadata is active
        if (failClosedMeta) return@withContext null

        val diskDir = ExternalImageCache.diskDirectory()
        val idFile = diskDir?.let { File(it, "imdb_${ExternalImageCache.sha256Hex(key)}.id") }
        if (idFile != null && idFile.isFile) {
            val saved = runCatching { idFile.readText(Charsets.UTF_8).trim() }.getOrNull()
            if (saved != null) {
                titleImdbCache[key] = saved
                return@withContext saved.takeIf { it.isNotEmpty() }
            }
        }
        if (!hasEngineEndpoint()) return@withContext null
        val browse = localMetaClient.browseCatalog(type = kind, list = "top", query = cleanTitle).getOrNull()
            ?: return@withContext null

        val resolved = pickBestCatalogSearchImdb(browse.items, cleanTitle).orEmpty()
        titleImdbCache[key] = resolved
        if (idFile != null) {
            runDiscoverQuietly("write titleImdb") {
                idFile.parentFile?.mkdirs()
                idFile.writeText(resolved, Charsets.UTF_8)
            }
        }
        resolved.takeIf { it.isNotEmpty() }
    }

    suspend fun loadTitleMeta(imdb: String?, isSeries: Boolean): CinemaTitleMeta? = withContext(Dispatchers.IO) {
        val tt = extractImdbId(imdb) ?: return@withContext null
        val kind = if (isSeries) "series" else "movie"
        val cacheKey = "$kind:$tt"
        titleMetaCache[cacheKey]?.let { return@withContext it }

        // Step 1: Query local P2P metadata card & detail first
        if (localApiBaseUrl != null) {
            val canonicalId = "imdb:$tt"
            val (card, detail) = coroutineScope {
                val c = async { localMetaClient.getMetaCard(canonicalId) }
                val d = async { localMetaClient.getMetaDetail(canonicalId) }
                c.await() to d.await()
            }
            if (card != null || detail != null) {
                val posterUrl = resolveLocalArtUrl(card?.posterUrl, card?.posterHash.orEmpty())
                    .ifBlank { if (failClosedMeta) "" else ExternalImageCache.metahubArtUrl(tt, "poster").orEmpty() }
                val backdropUrl = resolveLocalArtUrl(
                    detail?.backdropUrl ?: card?.backdropUrl,
                    detail?.backdropHash?.ifBlank { card?.backdropHash.orEmpty() } ?: card?.backdropHash.orEmpty(),
                ).ifBlank { if (failClosedMeta) "" else ExternalImageCache.metahubArtUrl(tt, "backdrop").orEmpty() }
                if (card != null) {
                    rememberCardArtAndThumb(card, posterUrl, backdropUrl)
                } else if (backdropUrl.isNotBlank()) {
                    imdbBackdropUrlCache[tt] = backdropUrl
                }
                val episodes = LinkedHashMap<Pair<Int, Int>, CinemaEpisodeMeta>()
                for (item in detail?.items.orEmpty()) {
                    val s = item.season ?: continue
                    val e = item.number ?: continue
                    if (s <= 0 || e <= 0) continue
                    episodes[s to e] = CinemaEpisodeMeta(
                        season = s,
                        episode = e,
                        name = item.label,
                        overview = "",
                        thumbnailUrl = if (failClosedMeta) "" else "https://episodes.metahub.space/$tt/$s/$e/w780.jpg",
                    )
                }
                val meta = CinemaTitleMeta(
                    imdbId = tt,
                    kind = card?.kind?.takeIf { it.isNotBlank() } ?: kind,
                    title = card?.title.orEmpty(),
                    year = card?.year?.toString().orEmpty(),
                    rating = card?.ratingX10?.let { "%.1f".format(Locale.ROOT, it / 10.0) }.orEmpty(),
                    runtime = card?.runtimeMin?.let { formatCinemaRuntime("$it min") }.orEmpty(),
                    genres = card?.genres.orEmpty(),
                    description = detail?.synopsis?.ifBlank { card?.subtitle.orEmpty() } ?: card?.subtitle.orEmpty(),
                    cast = detail?.cast.orEmpty(),
                    posterUrl = posterUrl,
                    backdropUrl = backdropUrl,
                    episodes = episodes,
                )
                titleMetaCache[cacheKey] = meta
                return@withContext meta
            }
        }

        // Step 2: Privacy fail-closed — zero clearnet/engine-catalog calls
        if (failClosedMeta) return@withContext null

        // Step 3: Offline disk cache -> engine /v1/catalog/title/:id
        val metaFile = ExternalImageCache.diskDirectory()?.let { File(it, "meta_${kind}_${tt}.json") }
        if (metaFile != null && metaFile.isFile && metaFile.length() > 0L) {
            val fromDisk = runCatching {
                val detail = CatalogTitleDetail.from(JSONObject(metaFile.readText(Charsets.UTF_8)), localApiBaseUrl)
                if (detail.title.isNotBlank() || detail.imdbId.isNotBlank()) {
                    catalogTitleDetailToCinemaMeta(detail, tt, kind)
                } else {
                    null
                }
            }.getOrNull()
            if (fromDisk != null) {
                titleMetaCache[cacheKey] = fromDisk
                writeThroughTitleMeta(fromDisk)
                return@withContext fromDisk
            } else {
                runDiscoverQuietly("delete corrupt meta") { metaFile.delete() }
            }
        }

        if (!hasEngineEndpoint()) return@withContext null
        val encodedTt = URLEncoder.encode(tt, "UTF-8").replace("+", "%20")
        val json = localMetaClient.requestJson(
            method = "GET",
            path = "/v1/catalog/title/$encodedTt?type=$kind",
            readTimeoutMs = 15_000,
        ).getOrNull() ?: return@withContext null
        val parsed = catalogTitleDetailToCinemaMeta(CatalogTitleDetail.from(json, localApiBaseUrl), tt, kind)
        titleMetaCache[cacheKey] = parsed
        writeThroughTitleMeta(parsed)
        writeDiskCacheText(metaFile, json.toString(), atomic = true)
        parsed
    }

    private fun cinemaGenreToSlugs(genre: String): List<String> {
        val lower = genre.trim().lowercase(Locale.ROOT)
        return when (lower) {
            "", "popular" -> listOf("popular", "top")
            "top rated", "top-rated" -> listOf("top-rated", "top_rated")
            else -> {
                val slug = lower.replace(Regex("[^a-z0-9]+"), "-").trim('-')
                if (slug.isEmpty()) listOf("popular") else listOf("genre/$slug", slug, "popular/$slug")
            }
        }
    }

    private suspend fun fetchLocalMetaListForSlugs(kind: String, slugs: List<String>): MetaList? {
        for (slug in slugs) {
            val list = localMetaClient.getMetaList(kind, slug)
            if (list != null && list.cards.isNotEmpty()) return list
        }
        return null
    }

    private fun metaCardToCinemaDiscoverItem(card: MetaCard, fallbackKind: String): CinemaDiscoverItem {
        val tt = extractImdbId(card.id) ?: card.id
        val posterUrl = resolveLocalArtUrl(card.posterUrl, card.posterHash)
            .ifBlank { if (failClosedMeta || !tt.startsWith("tt")) "" else ExternalImageCache.metahubArtUrl(tt, "poster").orEmpty() }
        val backdropUrl = resolveLocalArtUrl(card.backdropUrl, card.backdropHash)
            .ifBlank { if (failClosedMeta || !tt.startsWith("tt")) "" else ExternalImageCache.metahubArtUrl(tt, "backdrop").orEmpty() }
        rememberCardArtAndThumb(card, posterUrl, backdropUrl)
        return CinemaDiscoverItem(
            imdbId = tt,
            kind = card.kind.ifBlank { fallbackKind },
            title = card.title,
            year = card.year?.toString().orEmpty(),
            rating = card.ratingX10?.let { "%.1f".format(Locale.ROOT, it / 10.0) }.orEmpty(),
            runtime = card.runtimeMin?.let { formatCinemaRuntime("$it min") }.orEmpty(),
            genres = card.genres,
            description = card.subtitle,
            posterUrl = posterUrl,
            backdropUrl = backdropUrl,
            cast = emptyList(),
        )
    }

    suspend fun discoverCinema(genre: String = "Popular"): CinemaDiscoverData = withContext(Dispatchers.IO) {
        val normGenre = genre.trim().ifBlank { "Popular" }
        cinemaDiscoverCache[normGenre]?.let { return@withContext it }

        // Step 1: Query local P2P metadata lists first
        if (localApiBaseUrl != null) {
            val slugs = cinemaGenreToSlugs(normGenre)
            val (movieList, seriesList) = coroutineScope {
                val m = async { fetchLocalMetaListForSlugs("movie", slugs) }
                val s = async { fetchLocalMetaListForSlugs("series", slugs) }
                m.await() to s.await()
            }
            val p2pMovies = movieList?.cards.orEmpty().filter { it.title.isNotBlank() }
                .map { metaCardToCinemaDiscoverItem(it, "movie") }
            val p2pSeries = seriesList?.cards.orEmpty().filter { it.title.isNotBlank() }
                .map { metaCardToCinemaDiscoverItem(it, "series") }
            if (p2pMovies.isNotEmpty() || p2pSeries.isNotEmpty()) {
                val data = CinemaDiscoverData(genre = normGenre, movies = p2pMovies, series = p2pSeries)
                cinemaDiscoverCache[normGenre] = data
                return@withContext data
            }
        }

        // Step 2: Fail closed with zero clearnet/engine-catalog calls
        if (failClosedMeta) return@withContext CinemaDiscoverData(genre = normGenre)

        // Step 3: Offline disk cache -> engine /v1/catalog/browse
        val diskDir = ExternalImageCache.diskDirectory()
        val diskKey = ExternalImageCache.sha256Hex(normGenre.lowercase(Locale.ROOT))
        val movieFile = diskDir?.let { File(it, "cinema_movie_${diskKey}.json") }
        val seriesFile = diskDir?.let { File(it, "cinema_series_${diskKey}.json") }
        val now = System.currentTimeMillis()
        if (movieFile != null && seriesFile != null &&
            movieFile.isFile && seriesFile.isFile &&
            now - movieFile.lastModified() < CINEMA_DISCOVER_DISK_TTL_MS &&
            now - seriesFile.lastModified() < CINEMA_DISCOVER_DISK_TTL_MS
        ) {
            val mItems = runCatching {
                CatalogBrowseResult.from(JSONObject(movieFile.readText(Charsets.UTF_8)), localApiBaseUrl).items
            }.getOrNull()
            val sItems = runCatching {
                CatalogBrowseResult.from(JSONObject(seriesFile.readText(Charsets.UTF_8)), localApiBaseUrl).items
            }.getOrNull()
            if (mItems != null && sItems != null) {
                val movies = catalogBrowseItemsToCinema(mItems, "movie")
                val series = catalogBrowseItemsToCinema(sItems, "series")
                if (movies.isNotEmpty() || series.isNotEmpty()) {
                    val data = CinemaDiscoverData(genre = normGenre, movies = movies, series = series)
                    cinemaDiscoverCache[normGenre] = data
                    return@withContext data
                }
            }
        }

        if (!hasEngineEndpoint()) return@withContext CinemaDiscoverData(genre = normGenre)
        val isPopular = normGenre.equals("Popular", ignoreCase = true)
        val isTopRated = normGenre.equals("Top Rated", ignoreCase = true)
        val listId = if (isTopRated) "imdbRating" else "top"
        val genreParam = if (isPopular || isTopRated) "" else normGenre
        val genreQuery = genreParam.takeIf { it.isNotEmpty() }?.let { "&genre=${URLEncoder.encode(it, "UTF-8")}" }.orEmpty()

        val (moviesJson, seriesJson) = coroutineScope {
            val m = async {
                localMetaClient.requestJson("GET", "/v1/catalog/browse?type=movie&list=$listId$genreQuery", readTimeoutMs = 15_000).getOrNull()
            }
            val s = async {
                localMetaClient.requestJson("GET", "/v1/catalog/browse?type=series&list=$listId$genreQuery", readTimeoutMs = 15_000).getOrNull()
            }
            m.await() to s.await()
        }

        val movies = moviesJson?.let { catalogBrowseItemsToCinema(CatalogBrowseResult.from(it, localApiBaseUrl).items, "movie") }.orEmpty()
        val series = seriesJson?.let { catalogBrowseItemsToCinema(CatalogBrowseResult.from(it, localApiBaseUrl).items, "series") }.orEmpty()
        val data = CinemaDiscoverData(genre = normGenre, movies = movies, series = series)
        if (movies.isNotEmpty() || series.isNotEmpty()) {
            cinemaDiscoverCache[normGenre] = data
            writeThroughDiscoverItems(movies)
            writeThroughDiscoverItems(series)
            moviesJson?.let { writeDiskCacheText(movieFile, it.toString()) }
            seriesJson?.let { writeDiskCacheText(seriesFile, it.toString()) }
        }
        data
    }

    private fun cleanLookupTitle(raw: String): String {
        var cleaned = raw.trim().replace(TITLE_STRIP_EP_RE, "").trim()
        val withoutParenYear = cleaned.replace(TITLE_STRIP_PAREN_YEAR_RE, "").trim()
        if (withoutParenYear.isNotEmpty()) cleaned = withoutParenYear
        return cleaned
    }

    private fun titleImdbCacheKey(title: String, isSeries: Boolean): String? {
        val cleaned = cleanLookupTitle(title).lowercase(Locale.ROOT)
        if (cleaned.length < 2) return null
        return "${if (isSeries) "series" else "movie"}|$cleaned"
    }

    fun formatCinemaRuntime(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.equals("null", ignoreCase = true) || trimmed.equals("N/A", ignoreCase = true)) {
            return ""
        }
        val totalMins = RUNTIME_MINS_RE.find(trimmed)?.groupValues?.getOrNull(1)?.toIntOrNull()
        if (totalMins != null && totalMins >= 60) {
            val hrs = totalMins / 60
            val mins = totalMins % 60
            return if (mins > 0) "${hrs}h ${mins}m" else "${hrs}h"
        }
        return trimmed
    }

    fun catalogBrowseItemsToCinema(items: List<CatalogBrowseItem>, kind: String): List<CinemaDiscoverItem> {
        val out = ArrayList<CinemaDiscoverItem>(minOf(items.size, 24))
        val seen = HashSet<String>()
        for (item in items) {
            val tt = extractImdbId(item.imdbId.ifBlank { item.id }) ?: continue
            if (!seen.add(tt)) continue
            val title = item.title.trim()
            if (title.isEmpty()) continue
            val posterUrl = item.poster.takeIf { ExternalImageCache.isAllowedUrl(it) } ?: imdbPosterUrl(tt).orEmpty()
            val backdropUrl = item.backdrop.takeIf { ExternalImageCache.isAllowedUrl(it) } ?: imdbBackdropUrl(tt).orEmpty()
            out.add(
                CinemaDiscoverItem(
                    imdbId = tt,
                    kind = kind,
                    title = title,
                    year = item.year?.takeIf { it > 0 }?.toString().orEmpty(),
                    rating = item.rating.trim(),
                    runtime = formatCinemaRuntime(item.runtime),
                    genres = item.genres,
                    description = item.description.trim(),
                    posterUrl = posterUrl,
                    backdropUrl = backdropUrl,
                    cast = emptyList(),
                ),
            )
            if (out.size >= 24) break
        }
        return out
    }

    fun catalogTitleDetailToCinemaMeta(
        detail: CatalogTitleDetail,
        fallbackImdb: String,
        fallbackKind: String,
    ): CinemaTitleMeta {
        val tt = extractImdbId(detail.imdbId.ifBlank { detail.id }) ?: fallbackImdb
        val posterUrl = detail.poster.takeIf { ExternalImageCache.isAllowedUrl(it) } ?: imdbPosterUrl(tt).orEmpty()
        val backdropUrl = detail.backdrop.takeIf { ExternalImageCache.isAllowedUrl(it) } ?: imdbBackdropUrl(tt).orEmpty()
        val episodes = LinkedHashMap<Pair<Int, Int>, CinemaEpisodeMeta>()
        for (ep in detail.episodes) {
            if (ep.season <= 0 || ep.episode <= 0) continue
            val thumbUrl = ep.thumbnail.takeIf { ExternalImageCache.isAllowedUrl(it) }
                ?: if (failClosedMeta) "" else "https://episodes.metahub.space/$tt/${ep.season}/${ep.episode}/w780.jpg"
            episodes[ep.season to ep.episode] = CinemaEpisodeMeta(
                season = ep.season,
                episode = ep.episode,
                name = ep.title.trim(),
                overview = ep.overview.trim(),
                thumbnailUrl = thumbUrl,
            )
        }
        return CinemaTitleMeta(
            imdbId = tt,
            kind = detail.type.ifBlank { fallbackKind },
            title = detail.title.trim(),
            year = detail.year?.takeIf { it > 0 }?.toString().orEmpty(),
            rating = detail.rating.trim(),
            runtime = formatCinemaRuntime(detail.runtime),
            genres = detail.genres,
            description = detail.description.trim(),
            cast = detail.cast,
            posterUrl = posterUrl,
            backdropUrl = backdropUrl,
            episodes = episodes,
        )
    }

    fun pickBestCatalogSearchImdb(items: List<CatalogBrowseItem>, targetTitle: String): String? {
        val targetFold = targetTitle.trim().lowercase(Locale.ROOT)
        var fallback: String? = null
        for (item in items) {
            val tt = extractImdbId(item.imdbId.ifBlank { item.id }) ?: continue
            if (fallback == null) fallback = tt
            if (item.title.trim().lowercase(Locale.ROOT) == targetFold) return tt
        }
        return fallback
    }

    fun extractPrimaryArtist(rawArtist: String): String {
        val trimmed = rawArtist.trim()
        if (trimmed.isEmpty()) return ""
        return ARTIST_SPLIT_RE.split(trimmed, limit = 2).firstOrNull()?.trim().orEmpty().ifBlank { trimmed }
    }

    private fun albumArtCandidateKeys(artist: String, album: String): List<String> {
        val primaryKey = albumArtCacheKey(artist, album) ?: return emptyList()
        val primary = extractPrimaryArtist(artist)
        val altKey = if (primary.isNotBlank() && !primary.equals(artist.trim(), ignoreCase = true)) {
            albumArtCacheKey(primary, album)?.takeIf { it != primaryKey }
        } else {
            null
        }
        return if (altKey != null) listOf(primaryKey, altKey) else listOf(primaryKey)
    }

    fun albumArtSyncKey(artist: String, album: String): String? {
        val b = fold(album)
        if (b.isEmpty()) return null
        return "art:${fold(artist)}::$b"
    }

    fun rememberAlbumArtUrl(artist: String, album: String, artUrl: String, notifySync: Boolean = true): Boolean {
        val cleanUrl = artUrl.trim()
        if (cleanUrl.isEmpty() || !ExternalImageCache.isAllowedUrl(cleanUrl)) return false
        val keys = albumArtCandidateKeys(artist, album)
        val diskDir = ExternalImageCache.diskDirectory()
        var onDisk = diskDir != null
        for (key in keys) {
            albumArtUrlCache[key] = cleanUrl
            albumArtNegativeCache.remove(key)
            if (diskDir != null) {
                val written = runCatching {
                    diskDir.mkdirs()
                    ExternalImageCache.writeDiskAtomic(
                        File(diskDir, "alb_${ExternalImageCache.sha256Hex(key)}.url"),
                        cleanUrl.toByteArray(Charsets.UTF_8),
                    )
                }.getOrDefault(false)
                if (!written) onDisk = false
            }
        }
        if (notifySync && cleanUrl.startsWith("https://", ignoreCase = true)) {
            onAlbumArtRemembered?.invoke(artist, album, cleanUrl)
        }
        return onDisk
    }

    fun clearAlbumArtMemoryCacheForTesting() {
        albumArtUrlCache.clear()
        albumArtNegativeCache.clear()
        albumArtInFlight.clear()
    }

    fun cachedAlbumArtUrl(artist: String, album: String): String? {
        for (key in albumArtCandidateKeys(artist, album)) {
            albumArtUrlCache[key]?.takeIf { it.isNotEmpty() }?.let { return it }
        }
        return null
    }

    private fun readDiskCachedAlbumArtUrl(keys: List<String>): String? {
        val diskDir = ExternalImageCache.diskDirectory() ?: return null
        for (ck in keys) {
            val metaFile = File(diskDir, "alb_${ExternalImageCache.sha256Hex(ck)}.url")
            if (metaFile.isFile) {
                val saved = runCatching { metaFile.readText(Charsets.UTF_8).trim() }.getOrNull().orEmpty()
                if (saved.isNotEmpty() && ExternalImageCache.isAllowedUrl(saved) &&
                    (!failClosedMeta || ExternalImageCache.isLoopbackUrl(saved))
                ) {
                    return saved
                }
            }
        }
        return null
    }

    suspend fun resolveAlbumArtUrl(artist: String, album: String): String? = withContext(Dispatchers.IO) {
        val keys = albumArtCandidateKeys(artist, album)
        val key = keys.firstOrNull() ?: return@withContext null
        cachedAlbumArtUrl(artist, album)?.let { cached ->
            if (!failClosedMeta || ExternalImageCache.isLoopbackUrl(cached)) return@withContext cached
        }

        // Step 0: Instant disk URL cache hit BEFORE any P2P meta.search IPC or network call.
        readDiskCachedAlbumArtUrl(keys)?.let { saved ->
            for (k in keys) albumArtUrlCache[k] = saved
            return@withContext saved
        }

        val failedAt = albumArtNegativeCache[key]
        if (failedAt != null && System.currentTimeMillis() - failedAt < 30_000L) return@withContext null

        // Deduplicate concurrent lookups for the same album (e.g. 14 track rows rendering at once).
        val deferred = CompletableDeferred<String?>()
        val existing = albumArtInFlight.putIfAbsent(key, deferred)
        if (existing != null) {
            return@withContext existing.await()?.takeIf { !failClosedMeta || ExternalImageCache.isLoopbackUrl(it) }
        }

        var result: String? = null
        try {
            val cleanArtist = extractPrimaryArtist(artist)
            val cleanAlbum = stripAlbumEditionTags(album).ifBlank { album.trim() }
            val term = if (cleanArtist.equals(cleanAlbum, ignoreCase = true)) {
                cleanArtist
            } else {
                listOf(cleanArtist, cleanAlbum).filter { it.isNotBlank() }.joinToString(" ")
            }
            if (term.length < 2) return@withContext null

            // Step 1: Check local P2P metadata search for album artwork on disk miss
            if (hasEngineEndpoint()) {
                val hits = localMetaClient.searchMeta(kind = "album", query = term, limit = 6)
                val targetAlbum = fold(cleanAlbum)
                val targetArtist = fold(cleanArtist)
                val matched = hits.firstOrNull { hit ->
                    val fTitle = fold(hit.title)
                    val fSub = fold(hit.subtitle)
                    (targetAlbum.isEmpty() || fTitle == targetAlbum || fTitle.contains(targetAlbum) || targetAlbum.contains(fTitle)) &&
                        (targetArtist.isEmpty() || fSub.isEmpty() || fSub.contains(targetArtist) || targetArtist.contains(fSub)) &&
                        (!hit.posterUrl.isNullOrBlank() || hit.posterHash.length == 64 || hit.thumbHash.isNotBlank())
                }
                if (matched != null) {
                    val p2pUrl = resolveLocalArtUrl(matched.posterUrl, matched.posterHash)
                    if (matched.thumbHash.isNotBlank()) {
                        ThumbHash.rememberThumbHash("alb:$key", matched.thumbHash)
                        if (p2pUrl.isNotBlank()) ThumbHash.rememberThumbHash(p2pUrl, matched.thumbHash)
                    }
                    if (p2pUrl.isNotBlank()) {
                        rememberAlbumArtUrl(artist, album, p2pUrl)
                        result = p2pUrl
                        return@withContext p2pUrl
                    }
                }
            }

            // Step 2: Fail closed when Private Routing or P2P-only metadata is active
            if (failClosedMeta || !hasEngineEndpoint()) return@withContext null

            val payload = JSONObject().put("artist", cleanArtist).put("album", cleanAlbum)
            val json = localMetaClient.requestJson("POST", "/v1/discover/album-art", body = payload, readTimeoutMs = 12_000)
                .getOrNull()
            val resolved = json?.let { resp ->
                val th = resp.optStr("thumbHash")
                val candidates = buildList {
                    resp.optStr("artUrl").takeIf { it.isNotEmpty() }?.let(::add)
                    val arr = resp.optJSONArray("coverUrls")
                    if (arr != null) {
                        for (i in 0 until arr.length()) {
                            val u = if (arr.isNull(i)) "" else arr.optString(i, "").trim()
                            if (u.isNotEmpty()) add(u)
                        }
                    }
                }
                val picked = candidates
                    .map { resolveEngineAssetUrl(it) }
                    .firstOrNull { it.isNotEmpty() && ExternalImageCache.isAllowedUrl(it) }
                    .orEmpty()
                if (th.isNotEmpty()) {
                    ThumbHash.rememberThumbHash("alb:$key", th)
                    if (picked.isNotEmpty()) ThumbHash.rememberThumbHash(picked, th)
                }
                picked
            }.orEmpty()

            if (resolved.isNotEmpty()) {
                rememberAlbumArtUrl(artist, album, resolved)
                result = resolved
                return@withContext resolved
            }
            albumArtNegativeCache[key] = System.currentTimeMillis()
            null
        } finally {
            albumArtInFlight.remove(key, deferred)
            deferred.complete(result)
        }
    }

    fun stripAlbumEditionTags(raw: String): String {
        var cur = raw.trim()
        while (true) {
            val trimmed = cur.trimEnd()
            val openChar = when {
                trimmed.endsWith("]") -> '['
                trimmed.endsWith(")") -> '('
                else -> null
            } ?: break
            val idx = trimmed.lastIndexOf(openChar)
            if (idx <= 0) break
            val tag = trimmed.substring(idx + 1, trimmed.length - 1).lowercase(Locale.ROOT)
            if (EDITION_NOISE_KEYS.none { tag.contains(it) }) break
            val next = trimmed.substring(0, idx).trimEnd()
            if (next.isEmpty() || next.length >= cur.length) break
            cur = next
        }
        return cur
    }

    fun albumArtThumbKey(artist: String, album: String): String? =
        albumArtCacheKey(artist, album)?.let { "alb:$it" }

    fun albumArtCacheKey(artist: String, album: String): String? {
        val b = fold(album)
        if (b.isEmpty()) return null
        return "${fold(artist)}|$b"
    }

    private fun writeDiskCacheText(file: File?, text: String, atomic: Boolean = false) {
        if (file == null || text.isBlank()) return
        if (atomic) {
            ExternalImageCache.writeDiskAtomic(file, text.toByteArray(Charsets.UTF_8))
        } else {
            runDiscoverQuietly("writeDiskCacheText") {
                file.parentFile?.mkdirs()
                file.writeText(text, Charsets.UTF_8)
            }
        }
    }
}
