package com.peartube.shared

import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogBrowseResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Shared curated shelf wave loader and single-shelf page merger for phone (`AppModel`) and TV (`TvModel`). */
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

    suspend fun fetchShelfWaves(
        specs: List<CatalogShelfSpec>,
        sessionSeed: Long,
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
        for ((waveIdx, wave) in waves.withIndex()) {
            if (waveIdx > 0 && waveDelayMs > 0L) delay(waveDelayMs)
            if (!canContinue()) return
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
            val waveSnapshot = specs.mapNotNull { rawById[it.id] }
            onSnapshot(withContext(Dispatchers.Default) { CatalogShelfLogic.deduplicateShelves(waveSnapshot).filter { it.items.isNotEmpty() } })
        }
    }

    fun loadMoreIntoShelfList(
        scope: CoroutineScope,
        flow: MutableStateFlow<List<CatalogShelf>>,
        shelfId: String,
        sessionSeed: Long,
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
            val res = fetchPage(shelf)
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
                    latestShelf.nextSkip, globalExcludedIds = siblingIds,
                )
                flow.value = latestList.toMutableList().also {
                    it[latestIdx] = latestShelf.copy(items = merged, loadingMore = false, hasMore = hasMore, nextSkip = nextSkip)
                }
            }.onFailure {
                flow.value = latestList.toMutableList().also { it[latestIdx] = latestShelf.copy(loadingMore = false) }
            }
        }
    }
}
