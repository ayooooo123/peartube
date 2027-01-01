package com.peartube.shared

import com.peartube.app.Entry
import com.peartube.app.LibraryTile
import com.peartube.app.LoopbackApi
import com.peartube.app.prewarmExternalTitle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

/** Shared video playback queue job & prewarm orchestration for phone (`AppModel`) and TV (`TvModel`). */
class SharedVideoQueueController(
    private val scope: CoroutineScope,
    private val queueFlow: MutableStateFlow<VideoQueueState>,
    private val loopbackApi: LoopbackApi,
    private val warmLocalEntry: suspend (String) -> Unit,
    private val canPrewarmExternal: () -> Boolean = { true },
    private val usePrewarmQueryFields: Boolean = false,
    private val onPrewarmError: (String, Throwable) -> Unit = { _, _ -> },
) {
    private var seriesQueuePopulateJob: Job? = null
    private var prewarmJob: Job? = null
    private var lastPrewarmedKey: String? = null

    val isSeriesPopulateActive: Boolean get() = seriesQueuePopulateJob?.isActive == true

    fun cancelSeriesPopulate() {
        seriesQueuePopulateJob?.cancel()
        seriesQueuePopulateJob = null
    }

    fun cancelPrewarm(resetKey: Boolean = true) {
        prewarmJob?.cancel()
        prewarmJob = null
        if (resetKey) lastPrewarmedKey = null
    }

    fun resetPrewarmKey() { lastPrewarmedKey = null }

    fun clearQueue() {
        cancelSeriesPopulate()
        cancelPrewarm(resetKey = true)
        if (queueFlow.value.items.isNotEmpty() || queueFlow.value.currentIndex != -1) queueFlow.value = VideoQueueState()
    }

    fun prewarm(target: VideoQueueItem?, dedupeKey: String, skipOnlyIfActive: Boolean = false) {
        if (target == null) { cancelPrewarm(resetKey = true); return }
        if (dedupeKey.isNotBlank() && dedupeKey == lastPrewarmedKey && (!skipOnlyIfActive || prewarmJob?.isActive == true)) return
        prewarmJob?.cancel()
        lastPrewarmedKey = dedupeKey
        prewarmJob = scope.launch {
            if (target.isDiscoverVideo) return@launch
            val nextEntry = target.entry
            val isLocal = if (usePrewarmQueryFields) target.kind == VideoQueueItemKind.Local else nextEntry != null && nextEntry.sourceKind != "external"
            if (isLocal) {
                val key = nextEntry?.key?.takeIf { it.isNotBlank() } ?: return@launch
                runCatching { warmLocalEntry(key) }.onFailure { if (it is CancellationException) throw it; onPrewarmError("prewarmLocal", it) }
            } else {
                if (!canPrewarmExternal()) return@launch
                val queryTitle = if (usePrewarmQueryFields) target.showTitle.ifBlank { target.title } else target.title.substringBefore(" · ").trim().ifBlank { target.title }
                val mediaType = target.mediaType.ifBlank { if (target.season != null && target.episode != null) "series" else "movie" }
                runCatching {
                    loopbackApi.prewarmExternalTitle(
                        id = if (usePrewarmQueryFields) target.externalId else target.id,
                        imdbId = target.imdbId, type = mediaType, title = queryTitle, year = target.year,
                        season = target.season, episode = target.episode,
                        query = if (usePrewarmQueryFields) target.query else "",
                        preferExternal = if (usePrewarmQueryFields) target.preferExternal else false,
                    )
                }.onFailure { if (it is CancellationException) throw it; onPrewarmError("prewarmExternal", it) }
            }
        }
    }

    fun seedFallbackNextEpisode(
        imdbId: String, showTitle: String, year: Int?, season: Int, episode: Int,
        currentEntry: Entry? = null, localTile: LibraryTile? = null, tvStyle: Boolean = false, onSeeded: () -> Unit,
    ) {
        val next = SharedVideoQueueLogic.seedFallbackNextEpisodeState(
            queueFlow.value, imdbId, showTitle, year, season, episode, currentEntry, localTile, tvStyle,
        ) ?: return
        queueFlow.value = next
        onSeeded()
    }

    fun ensureSeriesQueueInBackground(
        imdbId: String, showTitle: String, year: Int?, season: Int, episode: Int,
        findLocalTile: (cleanImdb: String, resolvedTitle: String) -> LibraryTile?,
        awaitPlaybackMatch: suspend (cleanImdb: String) -> Boolean,
        onUpgraded: () -> Unit,
    ) {
        seriesQueuePopulateJob?.cancel()
        seriesQueuePopulateJob = scope.launch {
            upgradeSeriesQueueFromCatalog(
                loopbackApi, imdbId, showTitle, year, season, episode, queueFlow,
                findLocalTile, awaitPlaybackMatch, onUpgraded,
            )
        }
    }

    fun removeItem(
        index: Int, itemToPrewarm: (VideoQueueState) -> VideoQueueItem?, keyOf: (VideoQueueItem) -> String, onPrewarm: () -> Unit,
    ): Boolean {
        val prev = queueFlow.value
        val next = SharedVideoQueueLogic.remove(prev, index)
        if (next == prev) return false
        queueFlow.value = next
        if (itemToPrewarm(next)?.let(keyOf) != itemToPrewarm(prev)?.let(keyOf)) onPrewarm()
        return true
    }

    fun shuffleUpcoming(resetPrewarmKey: Boolean = false, onPrewarm: () -> Unit): Boolean {
        val prev = queueFlow.value
        val next = SharedVideoQueueLogic.shuffleUpcoming(prev)
        if (next == prev) return false
        queueFlow.value = next
        if (resetPrewarmKey) lastPrewarmedKey = null
        onPrewarm()
        return true
    }

    fun clearUpcoming(resetShuffle: Boolean, cancelPrewarmFirst: Boolean = false, onPrewarm: (() -> Unit)? = null) {
        if (cancelPrewarmFirst) cancelPrewarm(resetKey = true)
        queueFlow.value = SharedVideoQueueLogic.clearUpcoming(queueFlow.value, resetShuffle = resetShuffle)
        onPrewarm?.invoke()
    }
}
