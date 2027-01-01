package com.peartube.shared

import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogBrowseResult
import com.peartube.app.LoopbackApi
import com.peartube.app.browseCatalog
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Shared curated shelf wave loader, single-shelf paginator, and similar-title engine router for phone & TV. */
object SharedShelfWaveLoader {
    suspend fun mergeShuffledPage(
        existing: List<CatalogBrowseItem>,
        incomingRaw: List<CatalogBrowseItem>,
        sessionSeed: Long,
        shuffleSalt: String,
        currentSkip: Int,
        skipShuffle: Boolean = false,
        globalExcludedIds: Set<String> = emptySet(),
    ): Triple<List<CatalogBrowseItem>, Boolean, Int> = withContext(Dispatchers.Default) {
        val incoming = if (skipShuffle) incomingRaw else CatalogShelfLogic.shuffleForSession(incomingRaw, sessionSeed, shuffleSalt)
        val merged = CatalogShelfLogic.mergePageItems(existing, incoming, globalExcludedIds = globalExcludedIds)
        Triple(merged, incomingRaw.isNotEmpty() && merged.size > existing.size, currentSkip + incomingRaw.size.coerceAtLeast(20))
    }

    /**
     * Loads curated shelves in progressive waves, preferring the engine's batched `POST /v1/catalog/shelves`
     * endpoint (`CatalogShelvesEngine.fetchShelves`) with automatic per-shelf `fetchPage` fallback.
     */
    suspend fun fetchShelfWaves(
        specs: List<CatalogShelfSpec>,
        sessionSeed: Long,
        loopbackApi: LoopbackApi? = null,
        surface: String = "",
        baseUrl: () -> String? = { null },
        rawById: LinkedHashMap<String, CatalogShelf> = LinkedHashMap(),
        waveDelayMs: Long = 180L,
        shuffleScopeSuffix: String = "",
        canContinue: () -> Boolean = { true },
        fetchPage: suspend (CatalogShelfSpec) -> List<CatalogBrowseItem>,
        onFetched: (CatalogShelfSpec, List<CatalogBrowseItem>) -> Unit = { _, _ -> },
        onSnapshot: (List<CatalogShelf>) -> Unit,
    ) {
        val waves = buildList {
            specs.take(4).takeIf { it.isNotEmpty() }?.let(::add)
            addAll(specs.drop(4).chunked(3))
        }
        val specById = specs.associateBy { it.id }
        var offset = 0
        for ((waveIdx, wave) in waves.withIndex()) {
            if (waveIdx > 0 && waveDelayMs > 0L) delay(waveDelayMs)
            if (!canContinue()) return
            val seenIds = rawById.values.flatMapTo(HashSet()) { s -> s.items.map(CatalogShelfLogic::normalizedKey) }
            val engineShelves = if (loopbackApi != null && surface.isNotBlank()) {
                CatalogShelvesEngine.fetchShelves(
                    api = loopbackApi, surface = surface, seed = sessionSeed,
                    offset = offset, limit = wave.size, excludeIds = seenIds, baseUrl = baseUrl(),
                ).getOrNull()?.shelves.orEmpty().filter { it.items.isNotEmpty() }
            } else {
                emptyList()
            }
            if (engineShelves.isNotEmpty()) {
                for (shelf in engineShelves) {
                    rawById[shelf.id] = shelf
                    specById[shelf.id]?.let { onFetched(it, shelf.items) }
                }
            } else {
                coroutineScope {
                    for ((spec, items) in wave.map { s -> async { s to fetchPage(s) } }.map { it.await() }) {
                        if (items.isEmpty()) continue
                        val scopeKey = if (shuffleScopeSuffix.isEmpty()) spec.id else "${spec.id}$shuffleScopeSuffix"
                        val shuffled = CatalogShelfLogic.shuffleForSession(items, sessionSeed, scopeKey)
                        rawById[spec.id] = CatalogShelf(
                            id = spec.id, title = spec.title, type = spec.type, list = spec.list, genre = spec.genre,
                            seedImdb = spec.seedImdb, items = shuffled, hasMore = items.size >= 15, nextSkip = items.size,
                        )
                        onFetched(spec, shuffled)
                    }
                }
            }
            offset += wave.size
            val waveSnapshot = specs.mapNotNull { rawById[it.id] }
            onSnapshot(withContext(Dispatchers.Default) { CatalogShelfLogic.deduplicateShelves(waveSnapshot).filter { it.items.isNotEmpty() } })
        }
    }

    fun loadMoreIntoShelfList(
        scope: CoroutineScope,
        flow: MutableStateFlow<List<CatalogShelf>>,
        shelfId: String,
        sessionSeed: Long,
        loopbackApi: LoopbackApi? = null,
        surface: String = "",
        baseUrl: () -> String? = { null },
        canLoad: () -> Boolean,
        extraExcludedIds: Set<String> = emptySet(),
        fetchPage: suspend (CatalogShelf) -> Result<CatalogBrowseResult>,
    ) {
        if (!canLoad()) return
        val currentList = flow.value
        val idx = currentList.indexOfFirst { it.id == shelfId }
        if (idx < 0) return
        val shelf = currentList[idx]
        if (shelf.loadingMore || !shelf.hasMore) return
        flow.value = currentList.toMutableList().also { it[idx] = shelf.copy(loadingMore = true) }
        scope.launch {
            val preSiblingIds = buildSet {
                addAll(extraExcludedIds)
                for (other in currentList) if (other.id != shelfId) for (item in other.items) add(CatalogShelfLogic.normalizedKey(item))
            }
            val engineShelf = if (loopbackApi != null && surface.isNotBlank()) {
                CatalogShelvesEngine.fetchShelves(
                    api = loopbackApi, surface = surface, seed = sessionSeed, shelfId = shelf.id,
                    skip = shelf.nextSkip, excludeIds = preSiblingIds, type = shelf.type, list = shelf.list,
                    genre = shelf.genre, title = shelf.title, seedImdb = shelf.seedImdb, baseUrl = baseUrl(),
                ).getOrNull()?.shelves?.firstOrNull { it.id == shelf.id || it.items.isNotEmpty() }
            } else {
                null
            }
            val res = if (engineShelf != null) {
                Result.success(CatalogBrowseResult(items = engineShelf.items))
            } else {
                fetchPage(shelf)
            }
            val latestList = flow.value
            val latestIdx = latestList.indexOfFirst { it.id == shelfId }
            if (latestIdx < 0) return@launch
            val latestShelf = latestList[latestIdx]
            val siblingIds = buildSet {
                addAll(extraExcludedIds)
                for (other in latestList) if (other.id != shelfId) for (item in other.items) add(CatalogShelfLogic.normalizedKey(item))
            }
            res.onSuccess { page ->
                val (merged, hasMore, nextSkip) = mergeShuffledPage(
                    latestShelf.items, page.items, sessionSeed, "${shelf.id}:skip:${latestShelf.nextSkip}",
                    latestShelf.nextSkip, skipShuffle = engineShelf != null, globalExcludedIds = siblingIds,
                )
                flow.value = latestList.toMutableList().also {
                    it[latestIdx] = latestShelf.copy(
                        items = merged,
                        loadingMore = false,
                        hasMore = if (engineShelf != null) engineShelf.hasMore && merged.size > latestShelf.items.size else hasMore,
                        nextSkip = if (engineShelf != null && engineShelf.nextSkip > latestShelf.nextSkip) engineShelf.nextSkip else nextSkip,
                    )
                }
            }.onFailure {
                flow.value = latestList.toMutableList().also { it[latestIdx] = latestShelf.copy(loadingMore = false) }
            }
        }
    }

    /**
     * Loads similar titles via engine `GET /v1/catalog/similar/:id` (with server-side genre fallback)
     * and falls back to local `SimilarTitlesLogic` browse+rank if the engine endpoint is unavailable.
     * Returns `items to shouldPinInCache`.
     */
    suspend fun fetchSimilarTitles(
        loopbackApi: LoopbackApi,
        imdbId: String,
        normType: String,
        title: String,
        genres: List<String>,
        year: Int?,
        sessionSeed: Long,
        baseUrl: String? = null,
        readBrowseCache: (SimilarTitlesLogic.SimilarQuerySpec) -> List<CatalogBrowseItem>?,
        writeBrowseCache: (SimilarTitlesLogic.SimilarQuerySpec, List<CatalogBrowseItem>) -> Unit,
    ): Pair<List<CatalogBrowseItem>, Boolean> {
        val normImdb = BecauseYouWatchedLogic.normalizeImdbId(imdbId)
        val engine = CatalogShelvesEngine.fetchSimilar(
            api = loopbackApi, imdbId = normImdb, mediaType = normType, title = title,
            genres = genres, year = year, seed = sessionSeed, limit = 18, baseUrl = baseUrl,
        ).getOrNull()
        val pin = SimilarTitlesLogic.canPinSimilar(hasImdb = normImdb.isNotEmpty(), engineProvisional = engine?.provisional)
        val engineItems = engine?.items.orEmpty()
        if (engineItems.isNotEmpty()) return engineItems to pin
        val specs = SimilarTitlesLogic.buildQuerySpecs(normType, genres)
        val candidates = coroutineScope {
            specs.map { spec ->
                async {
                    readBrowseCache(spec) ?: loopbackApi.browseCatalog(type = spec.type, list = spec.list, genre = spec.genre)
                        .getOrNull()?.items.orEmpty().also { if (it.isNotEmpty()) writeBrowseCache(spec, it) }
                }
            }.flatMap { it.await() }
        }
        val ranked = withContext(Dispatchers.Default) {
            SimilarTitlesLogic.rankSimilar(
                targetImdbId = normImdb.ifEmpty { imdbId }, targetTitle = title, targetType = normType,
                targetGenres = genres, targetYear = year, candidates = candidates, sessionSeed = sessionSeed,
            )
        }
        return ranked to (ranked.isNotEmpty() && pin)
    }
}
