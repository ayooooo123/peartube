package com.peartube.shared

import com.peartube.app.DiscoverChannelResult
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.LoopbackApi
import com.peartube.app.VideoStoryboard
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

/** Shared external video watch + creator channel loading controller for phone (`AppModel`) and TV (`TvModel`). */
class SharedExternalVideoController(
    private val scope: CoroutineScope,
    private val loopbackApi: LoopbackApi,
    private val isEngineReady: () -> Boolean = { true },
    private val ensureCreatorsLoaded: suspend () -> Unit = {},
    private val syncWatch: (DiscoverWatchResult) -> DiscoverWatchResult = { it },
    private val syncChannel: (DiscoverChannelResult) -> DiscoverChannelResult = { it },
    private val onWatchLoaded: () -> Unit = {},
    private val onChannelLoaded: () -> Unit = {},
) {
    val watchFlow = MutableStateFlow<DiscoverWatchResult?>(null)
    val watch: StateFlow<DiscoverWatchResult?> = watchFlow.asStateFlow()
    val loadingFlow = MutableStateFlow(false)
    val loading: StateFlow<Boolean> = loadingFlow.asStateFlow()
    val errorFlow = MutableStateFlow<String?>(null)
    val error: StateFlow<String?> = errorFlow.asStateFlow()
    val qualityFlow = MutableStateFlow<String?>(null)
    val quality: StateFlow<String?> = qualityFlow.asStateFlow()

    val channelFlow = MutableStateFlow<DiscoverChannelResult?>(null)
    val channel: StateFlow<DiscoverChannelResult?> = channelFlow.asStateFlow()
    val channelLoadingFlow = MutableStateFlow(false)
    val channelLoading: StateFlow<Boolean> = channelLoadingFlow.asStateFlow()
    val channelLoadingMoreFlow = MutableStateFlow(false)
    val channelLoadingMore: StateFlow<Boolean> = channelLoadingMoreFlow.asStateFlow()
    val channelTabFlow = MutableStateFlow("videos")
    val channelTab: StateFlow<String> = channelTabFlow.asStateFlow()
    val channelErrorFlow = MutableStateFlow<String?>(null)
    val channelError: StateFlow<String?> = channelErrorFlow.asStateFlow()

    private var watchJob: Job? = null
    private var channelJob: Job? = null
    private var watchRequestUrl = ""
    private var channelRequestKey = ""

    fun selectQuality(qualityId: String) { qualityId.trim().takeIf { it.isNotEmpty() }?.let { qualityFlow.value = it } }

    fun loadExternalVideo(url: String, source: String = "", quality: String = "", audioOnly: Boolean = false) {
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty()) return
        if (!isEngineReady()) {
            errorFlow.value = "The local peer engine is still starting. Wait a moment and try again."
            return
        }
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        watchJob?.cancel()
        if (watchRequestUrl != cleanUrl) {
            watchFlow.value = null
            qualityFlow.value = null
        }
        watchRequestUrl = cleanUrl
        loadingFlow.value = true
        errorFlow.value = null
        watchJob = scope.launch {
            try {
                ensureCreatorsLoaded()
                loopbackApi.discoverWatch(url = cleanUrl, source = cleanSource, quality = quality, audioOnly = audioOnly)
                    .onSuccess { parsed ->
                        if (watchRequestUrl != cleanUrl) return@onSuccess
                        val synced = syncWatch(parsed)
                        watchFlow.value = synced
                        qualityFlow.value = synced.selectedQuality.ifBlank { synced.qualities.firstOrNull()?.id }
                        errorFlow.value = null
                        onWatchLoaded()
                    }.onFailure { err ->
                        if (watchRequestUrl == cleanUrl) errorFlow.value = err.message ?: "Could not load external video."
                    }
            } finally {
                if (watchRequestUrl == cleanUrl) loadingFlow.value = false
            }
        }
    }

    fun switchCreatorChannelTab(tab: String) {
        val cleanTab = tab.trim().lowercase(Locale.ROOT)
        if (cleanTab.isEmpty() || channelTabFlow.value == cleanTab) return
        val cur = channelFlow.value ?: return
        channelTabFlow.value = cleanTab
        loadCreatorChannel(cur.creator.url, cur.creator.source, cur.creator.id, tab = cleanTab)
    }

    fun loadMoreCreatorChannel() {
        if (channelLoadingFlow.value || channelLoadingMoreFlow.value) return
        val cur = channelFlow.value ?: return
        val cursor = cur.nextCursor?.trim()?.takeIf { it.isNotEmpty() } ?: return
        loadCreatorChannel(cur.creator.url, cur.creator.source, cur.creator.id, tab = channelTabFlow.value, cursor = cursor, append = true)
    }

    fun loadCreatorChannel(
        url: String = "",
        source: String = "",
        creatorId: String = "",
        tab: String = channelTabFlow.value,
        cursor: String = "",
        append: Boolean = false,
    ) {
        val cleanUrl = url.trim()
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanId = creatorId.trim()
        val cleanTab = tab.trim().lowercase(Locale.ROOT).ifBlank { "videos" }
        val cleanCursor = cursor.trim()
        if (cleanUrl.isEmpty() && cleanId.isEmpty()) return
        if (!isEngineReady()) {
            channelErrorFlow.value = "The local peer engine is still starting. Wait a moment and try again."
            return
        }
        val key = "$cleanSource|$cleanId|$cleanUrl|$cleanTab"
        channelJob?.cancel()
        if (append) {
            channelLoadingMoreFlow.value = true
        } else {
            if (channelRequestKey != key) channelFlow.value = null
            channelLoadingFlow.value = true
            channelLoadingMoreFlow.value = false
        }
        channelRequestKey = key
        channelTabFlow.value = cleanTab
        channelErrorFlow.value = null
        channelJob = scope.launch {
            try {
                ensureCreatorsLoaded()
                loopbackApi.discoverChannel(url = cleanUrl, source = cleanSource, creatorId = cleanId, tab = cleanTab, cursor = cleanCursor)
                    .onSuccess { parsed ->
                        if (channelRequestKey != key) return@onSuccess
                        val synced = syncChannel(parsed)
                        val prev = if (append) channelFlow.value else null
                        channelFlow.value = if (prev != null) {
                            val seen = prev.items.mapTo(HashSet()) { it.id.ifBlank { it.url } }
                            prev.copy(
                                items = prev.items + synced.items.filter { seen.add(it.id.ifBlank { it.url }) },
                                nextCursor = synced.nextCursor,
                                hasMore = synced.hasMore,
                                totalItems = synced.totalItems ?: prev.totalItems,
                                tabs = synced.tabs.ifEmpty { prev.tabs },
                                errors = synced.errors.ifEmpty { prev.errors },
                            )
                        } else {
                            synced
                        }
                        channelErrorFlow.value = null
                        onChannelLoaded()
                    }.onFailure { err ->
                        if (channelRequestKey == key) channelErrorFlow.value = err.message ?: "Could not load creator channel."
                    }
            } finally {
                if (channelRequestKey == key) {
                    channelLoadingFlow.value = false
                    channelLoadingMoreFlow.value = false
                }
            }
        }
    }

    fun fetchStoryboardLater(url: String, apply: (VideoStoryboard) -> Unit) {
        scope.launch(Dispatchers.IO) {
            val sb = loopbackApi.discoverStoryboard(url).getOrNull() ?: return@launch
            withContext(Dispatchers.Main) { apply(sb) }
        }
    }
}
