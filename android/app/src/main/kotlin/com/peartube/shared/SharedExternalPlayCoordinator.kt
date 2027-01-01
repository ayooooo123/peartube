package com.peartube.shared

import com.peartube.app.DebridProviderType
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.Entry
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalImageCache
import com.peartube.app.ExternalPlayResult
import com.peartube.app.ExternalSearchResult
import com.peartube.app.ExternalStreamingConfig
import com.peartube.app.ExternalTestResult
import com.peartube.app.LibraryTile
import com.peartube.app.LoopbackApi
import com.peartube.app.MAX_STREAM_FALLBACK_CANDIDATES
import com.peartube.app.MediaSegments
import com.peartube.app.SkipPrompt
import com.peartube.app.StreamRecoveryAction
import com.peartube.app.VideoQualityOption
import com.peartube.app.detectSkipCreditsOrNextPrompt
import com.peartube.app.detectSkipIntroPrompt
import com.peartube.app.getCatalogTitle
import com.peartube.app.getExternalConfig
import com.peartube.app.nextStreamRecoveryAction
import com.peartube.app.player.Chapter
import com.peartube.app.resolveExternalCandidate
import com.peartube.app.saveExternalStream
import com.peartube.app.searchExternalStreams
import com.peartube.app.testExternalTarget
import com.peartube.app.updateExternalConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.Locale

data class PreparedExternalPlay(
    val streamUrl: String,
    val canonicalId: String,
    val cleanTitle: String,
    val extImdb: String,
    val entry: Entry,
    val session: ActiveExternalPlayback,
)

/** Shared builder for launching a resolved external stream across both phone and TV. */
fun prepareExternalPlayLaunch(
    result: ExternalPlayResult,
    fallbackId: String,
    fallbackImdbId: String,
    fallbackTitle: String,
    fallbackYear: Int?,
    mediaType: String,
    season: Int?,
    episode: Int?,
    extraCandidates: List<ExternalCandidate> = emptyList(),
    triedCandidateIds: Set<String> = emptySet(),
    fallbackAttempt: Int = 0,
    searchedForFallbacks: Boolean = false,
    stripEpisodeFromBaseTitle: Boolean = false,
): PreparedExternalPlay? {
    val streamUrl = result.playbackUrl
    if (streamUrl.isEmpty()) return null
    val canonicalId = SharedVideoQueueLogic.buildCanonicalExternalId(fallbackId, fallbackImdbId, season, episode)
    val baseTitleRaw = fallbackTitle.trim().ifBlank { result.candidate?.displayTitle.orEmpty() }
        .ifBlank { result.filename }.ifBlank { "Stream" }
    val cleanTitle = buildString {
        append(baseTitleRaw)
        if (season != null && episode != null) {
            val tag = "S%02dE%02d".format(Locale.ROOT, season, episode)
            if (!baseTitleRaw.contains(tag, ignoreCase = true)) append(" ").append(tag)
        }
    }
    val effectiveToken = result.token.ifBlank { result.streamToken }
    val tokenKey = effectiveToken.ifBlank { ExternalImageCache.sha256Hex(streamUrl).take(16) }
    val currentCandId = result.candidate?.id.orEmpty().trim()
    val allTried = buildSet {
        addAll(triedCandidateIds)
        if (currentCandId.isNotEmpty()) add(currentCandId)
    }
    val fallbackPool = (result.candidates + extraCandidates)
        .asSequence().filter { !it.rejected && it.id.isNotBlank() && it.id !in allTried }.distinctBy { it.id }.toList()
    val resolvedMediaType = mediaType.trim().lowercase(Locale.ROOT).ifBlank { if (season != null) "series" else "movie" }
    val extImdb = fallbackImdbId.trim().ifBlank { SharedVideoQueueLogic.normalizeImdb(canonicalId) }
    val rawBase = fallbackTitle.trim().ifBlank { cleanTitle }
    val entryBaseTitle = if (stripEpisodeFromBaseTitle) SharedVideoQueueLogic.stripEpisodeSuffix(rawBase).ifBlank { cleanTitle } else rawBase
    val entry = Entry(
        key = "ext-stream:$tokenKey", id = canonicalId.ifBlank { "ext:$tokenKey" }, title = cleanTitle,
        size = result.sizeBytes, sha256 = "", local = false, streamUrl = streamUrl,
        source = result.provider.ifBlank { "external" }, sourceKind = "external",
        season = season, episode = episode, baseTitle = entryBaseTitle, year = fallbackYear?.toString(),
    )
    val session = ActiveExternalPlayback(
        token = effectiveToken, id = canonicalId, title = cleanTitle, year = fallbackYear, provider = result.provider,
        canSaveToPearTube = (result.canSaveToPearTube || result.canSave) && effectiveToken.isNotBlank(),
        homeRelayConfigured = result.homeRelayConfigured, imdbId = extImdb, mediaType = resolvedMediaType,
        season = season, episode = episode, currentCandidateId = currentCandId,
        currentSizeBytes = result.sizeBytes.takeIf { it > 0L } ?: result.candidate?.sizeBytes ?: 0L,
        fallbackCandidates = fallbackPool, triedCandidateIds = allTried,
        searchedForFallbacks = searchedForFallbacks, retryAttempt = 0, fallbackAttempt = fallbackAttempt,
    )
    return PreparedExternalPlay(streamUrl, canonicalId, cleanTitle, extImdb, entry, session)
}

sealed interface RetryStepOutcome {
    data object Launched : RetryStepOutcome
    data class ContinueWith(val updatedExt: ActiveExternalPlayback?) : RetryStepOutcome
}

/** Shared stream recovery cascade covering RetryCurrent, FetchMoreCandidates, FallbackCandidate, and Exhausted. */
suspend fun runStreamRecoveryCascade(
    loopbackApi: LoopbackApi,
    initialExt: ActiveExternalPlayback?,
    isExternal: Boolean,
    effectiveError: String,
    manualRetry: Boolean,
    isBufferingStall: Boolean,
    isBadRequest: Boolean = false,
    maxFallbackStreams: Int = MAX_STREAM_FALLBACK_CANDIDATES,
    isSessionActive: () -> Boolean,
    getLocalRetryAttempt: () -> Int,
    onStatus: (String) -> Unit,
    onClearRecovery: () -> Unit,
    onNotice: (String) -> Unit,
    onExtUpdated: (ActiveExternalPlayback) -> Unit,
    onRetryCurrent: suspend (action: StreamRecoveryAction.RetryCurrent, ext: ActiveExternalPlayback?) -> RetryStepOutcome,
    onLaunchFallback: (
        playResult: ExternalPlayResult,
        ext: ActiveExternalPlayback,
        remaining: List<ExternalCandidate>,
        updatedTried: Set<String>,
        fallbackIndex: Int,
    ) -> Unit,
    onExhausted: (fallbackAttempt: Int) -> Unit,
) {
    var currentExt = initialExt
    try {
        var exhausted = false
        while (!exhausted) {
            if (!isSessionActive()) return
            val ext = currentExt
            val action = nextStreamRecoveryAction(
                error = effectiveError, isExternal = isExternal && ext != null,
                retryAttempt = ext?.retryAttempt ?: getLocalRetryAttempt(),
                fallbackAttempt = ext?.fallbackAttempt ?: 0,
                fallbackCandidates = ext?.fallbackCandidates.orEmpty(),
                triedCandidateIds = ext?.triedCandidateIds.orEmpty(),
                searchedForFallbacks = ext?.searchedForFallbacks ?: true,
                hasSearchTarget = ext?.hasSearchTarget ?: false,
                maxFallbackStreams = maxFallbackStreams,
                stalledProvider = if (isBufferingStall) ext?.provider.orEmpty() else "",
                stalledSizeBytes = if (isBufferingStall) ext?.currentSizeBytes ?: 0L else 0L,
            )
            when (action) {
                is StreamRecoveryAction.RetryCurrent -> {
                    onStatus(if (isBadRequest) "Refreshing stream link after HTTP 400…" else "Reconnecting stream (${action.attempt}/${action.maxAttempts})…")
                    if (!manualRetry && action.delayMs > 0L) delay(action.delayMs)
                    if (!isSessionActive()) return
                    when (val outcome = onRetryCurrent(action, ext)) {
                        RetryStepOutcome.Launched -> return
                        is RetryStepOutcome.ContinueWith -> {
                            currentExt = outcome.updatedExt
                            if (outcome.updatedExt != null) onExtUpdated(outcome.updatedExt)
                        }
                    }
                }
                is StreamRecoveryAction.FetchMoreCandidates -> {
                    if (ext == null) { exhausted = true; continue }
                    onStatus("Finding alternate sources…")
                    val (baseTitle, cleanImdb, resolvedType) = ext.searchCoords()
                    val fetched = loopbackApi.searchExternalStreams(
                        id = ext.id, imdbId = cleanImdb, type = resolvedType, title = baseTitle,
                        year = ext.year, season = ext.season, episode = ext.episode,
                    ).getOrNull()?.candidates.orEmpty().filterNot { it.rejected || it.id.isBlank() }
                    if (!isSessionActive()) return
                    val updated = ext.copy(fallbackCandidates = (ext.fallbackCandidates + fetched).distinctBy { it.id }, searchedForFallbacks = true)
                    currentExt = updated
                    onExtUpdated(updated)
                }
                is StreamRecoveryAction.FallbackCandidate -> {
                    if (ext == null) { exhausted = true; continue }
                    val nextCand = action.candidate
                    onStatus(
                        when {
                            isBufferingStall -> "Stream buffering — switching to a faster source (${action.fallbackIndex}/${action.maxFallbacks})…"
                            isBadRequest -> "Stream rejected (HTTP 400) — switching to another source (${action.fallbackIndex}/${action.maxFallbacks})…"
                            else -> "Switching to another source (${action.fallbackIndex}/${action.maxFallbacks})…"
                        },
                    )
                    val updatedTried = ext.triedCandidateIds + nextCand.id
                    val remaining = ext.fallbackCandidates.filterNot { it.id == nextCand.id }
                    val playResult = loopbackApi.resolveExternalCandidate(nextCand.id, avoidProvider = if (isBufferingStall) ext.provider else "").getOrNull()
                    if (!isSessionActive()) return
                    if (playResult != null && (playResult.isPearTube || playResult.playbackUrl.isNotBlank())) {
                        onClearRecovery()
                        val label = DebridProviderType.labelFor(playResult.provider.ifBlank { nextCand.indexers.firstOrNull().orEmpty().ifBlank { "external" } })
                        onNotice(
                            when {
                                isBufferingStall -> "Switched to faster stream ($label)."
                                isBadRequest -> "Stream rejected (HTTP 400); switched to alternate stream ($label)."
                                else -> "Switched to alternate stream ($label)."
                            },
                        )
                        onLaunchFallback(playResult, ext, remaining, updatedTried, action.fallbackIndex)
                        return
                    }
                    val afterMiss = ext.copy(fallbackCandidates = remaining, triedCandidateIds = updatedTried, fallbackAttempt = action.fallbackIndex)
                    currentExt = afterMiss
                    onExtUpdated(afterMiss)
                }
                is StreamRecoveryAction.Exhausted -> exhausted = true
            }
        }
        onExhausted(currentExt?.fallbackAttempt ?: 0)
    } catch (e: Exception) {
        if (e is CancellationException) throw e
        onExhausted(currentExt?.fallbackAttempt ?: 0)
    }
}

/** Shared external provider config / test / candidate-save runner for phone and TV models. */
class SharedExternalConfigActions(
    private val scope: CoroutineScope,
    private val loopbackApi: LoopbackApi,
    private val config: MutableStateFlow<ExternalStreamingConfig?>,
    private val configBusy: MutableStateFlow<Boolean>,
    private val configError: MutableStateFlow<String?>,
    private val configMessage: MutableStateFlow<String?>? = null,
    private val testBusy: MutableStateFlow<Boolean>,
    private val testResult: MutableStateFlow<Pair<String, ExternalTestResult>?>,
    private val onNotice: (String) -> Unit,
    private val isReady: () -> Boolean = { true },
) {
    fun load() {
        if (!isReady()) return
        scope.launch {
            configBusy.value = true
            configError.value = null
            loopbackApi.getExternalConfig()
                .onSuccess { config.value = it }
                .onFailure { if (config.value == null) configError.value = it.message ?: "Could not load external streaming configuration." }
            configBusy.value = false
        }
    }

    fun update(patch: JSONObject, successMessage: String?, failureFallback: String, onSuccess: (() -> Unit)? = null) {
        scope.launch {
            configBusy.value = true
            configError.value = null
            configMessage?.value = null
            loopbackApi.updateExternalConfig(patch).onSuccess { cfg ->
                config.value = cfg
                if (!successMessage.isNullOrBlank()) {
                    configMessage?.value = successMessage
                    onNotice(successMessage)
                }
                onSuccess?.invoke()
            }.onFailure { err ->
                val msg = err.message ?: failureFallback
                configError.value = msg
                onNotice(msg)
            }
            configBusy.value = false
        }
    }

    fun testTarget(targetKey: String, kind: String, id: String? = null, targetConfig: JSONObject? = null, noticeDetail: Boolean = false) {
        scope.launch {
            testBusy.value = true
            testResult.value = null
            configError.value = null
            loopbackApi.testExternalTarget(kind = kind, id = id, config = targetConfig).onSuccess { res ->
                testResult.value = targetKey to res
                if (noticeDetail) onNotice(res.detail)
            }.onFailure { err ->
                val msg = err.message ?: "Connection test failed."
                testResult.value = targetKey to ExternalTestResult(ok = false, detail = msg)
                if (noticeDetail) onNotice(msg)
            }
            testBusy.value = false
        }
    }
}

/** Shared candidate save target resolution + RPC execution. */
suspend fun saveExternalCandidateToTarget(
    loopbackApi: LoopbackApi,
    candidate: ExternalCandidate,
    pickerTarget: ExternalSourcesTarget?,
    explicitTarget: String?,
    homeRelayConfigured: Boolean,
    debridCount: Int,
    onSuccess: (title: String, dest: String) -> Unit,
    onError: (String) -> Unit,
) {
    val localTorrentOnly = candidate.kind.equals("magnet", ignoreCase = true) && !candidate.cached && debridCount == 0
    val cleanExplicit = explicitTarget?.trim()?.lowercase(Locale.ROOT)?.takeIf { it == "relay" || it == "local" }
    val resolvedTarget = cleanExplicit ?: if (homeRelayConfigured && !localTorrentOnly) "relay" else "local"
    val canonicalId = SharedVideoQueueLogic.buildCanonicalExternalId(
        pickerTarget?.id.orEmpty(), pickerTarget?.imdbId.orEmpty(), pickerTarget?.season, pickerTarget?.episode,
    )
    loopbackApi.saveExternalStream(
        candidateId = candidate.id, id = canonicalId,
        title = pickerTarget?.title.orEmpty().ifBlank { candidate.displayTitle },
        year = pickerTarget?.year, target = resolvedTarget,
    ).onSuccess { saved ->
        val dest = if (saved.target == "relay") "Home Relay" else "PearTube"
        onSuccess(saved.title.ifBlank { candidate.displayTitle }, dest)
    }.onFailure { err ->
        onError(err.message ?: "Could not queue release.")
    }
}

/** Fetches full catalog episodes for a series and upgrades [queueFlow] when playback still matches. */
suspend fun upgradeSeriesQueueFromCatalog(
    loopbackApi: LoopbackApi,
    imdbId: String,
    showTitle: String,
    year: Int?,
    season: Int,
    episode: Int,
    queueFlow: MutableStateFlow<VideoQueueState>,
    findLocalTile: (cleanImdb: String, resolvedTitle: String) -> LibraryTile?,
    awaitPlaybackMatch: suspend (cleanImdb: String) -> Boolean,
    onUpgraded: () -> Unit,
) {
    val cleanImdb = SharedVideoQueueLogic.normalizeImdb(imdbId)
    if (cleanImdb.isEmpty()) return
    val detail = loopbackApi.getCatalogTitle(cleanImdb, type = "series").getOrNull() ?: return
    if (detail.episodes.isEmpty()) return
    val resolvedTitle = detail.title.ifBlank { showTitle }
    val merged = SharedVideoQueueLogic.buildCatalogSeriesQueue(
        imdbId = cleanImdb, showTitle = resolvedTitle, year = detail.year ?: year,
        episodes = detail.episodes, localTile = findLocalTile(cleanImdb, resolvedTitle),
        startSeason = season, posterUrl = detail.poster,
    )
    if (merged.size <= 1) return
    val startIdx = merged.indexOfFirst { it.season == season && it.episode == episode }
    if (startIdx < 0 || !awaitPlaybackMatch(cleanImdb)) return
    if (SharedVideoQueueLogic.canUpgradeQueueWithCatalogSeries(queueFlow.value, cleanImdb, merged.size)) {
        queueFlow.value = SharedVideoQueueLogic.start(merged, startIndex = startIdx, shuffle = false, label = resolvedTitle)
        onUpgraded()
    }
}

data class PreparedDiscoverVideoSelection(
    val entry: Entry,
    val session: ActiveExternalPlayback,
    val activeQualityId: String,
    val streamUrl: String,
    val canonicalId: String,
    val cleanTitle: String,
    val sourceTag: String,
)

/** Shared resolver turning a [DiscoverWatchResult] into a playable [Entry] + [ActiveExternalPlayback]. */
fun prepareDiscoverVideoSelection(
    baseApiUrl: String, watch: DiscoverWatchResult, requestedQualityId: String?, defaultSourceTag: String,
    homeRelayConfigured: Boolean, saved: Boolean, includeQualityVariants: Boolean = true, includeCaptions: Boolean = true,
): PreparedDiscoverVideoSelection? {
    val base = baseApiUrl.trim().trimEnd('/')
    if (base.isEmpty()) return null
    val requested = requestedQualityId?.trim().orEmpty().ifBlank { watch.selectedQuality.trim() }
    val cleanTitle = watch.title.ifBlank { "External video" }
    val sourceTag = watch.source.ifBlank { defaultSourceTag }
    fun synthEntry(keySuffix: String, idVal: String, url: String) = Entry(
        key = "discover-watch:$keySuffix", id = idVal, title = cleanTitle, size = 0L, sha256 = "",
        local = false, streamUrl = url, source = sourceTag, sourceKind = "external", baseTitle = cleanTitle,
    )
    val variants = if (includeQualityVariants) {
        val prelimId = watch.acquireId.ifBlank { watch.id }.ifBlank { "ext:${ExternalImageCache.sha256Hex(watch.webpageUrl).take(12)}" }
        watch.qualities.mapNotNull { q ->
            SharedVideoQueueLogic.resolveLoopbackStreamUrl(base, q.streamUrl).takeIf { it.isNotEmpty() }
                ?.let { url -> q to synthEntry("${watch.id}:${q.id}", prelimId, url) }
        }
    } else {
        emptyList()
    }
    val pickedOpt = pickVideoQualityOption(watch, requested)
    val pickedPair = if (includeQualityVariants) {
        variants.firstOrNull { (q, _) -> requested.isNotEmpty() && q.id.equals(requested, ignoreCase = true) }
            ?: variants.firstOrNull { (q, _) -> watch.selectedQuality.isNotBlank() && q.id.equals(watch.selectedQuality, ignoreCase = true) }
            ?: variants.firstOrNull()
    } else null
    val resolvedUrl = pickedPair?.second?.streamUrl
        ?: SharedVideoQueueLogic.resolveLoopbackStreamUrl(base, pickedOpt?.streamUrl?.takeIf { it.isNotBlank() } ?: watch.streamUrl)
    if (resolvedUrl.isEmpty()) return null
    val canonicalId = watch.acquireId.ifBlank { watch.id }.ifBlank { "ext:${ExternalImageCache.sha256Hex(watch.webpageUrl.ifBlank { resolvedUrl }).take(12)}" }
    val activeQualityId = pickedPair?.first?.id ?: pickedOpt?.id?.takeIf { it.isNotBlank() } ?: requested.ifBlank { watch.selectedQuality }
    val selectedEntry = pickedPair?.second ?: synthEntry("${watch.id.ifBlank { canonicalId }}:${activeQualityId.ifBlank { "default" }}", canonicalId, resolvedUrl)
    val captions = if (includeCaptions) {
        watch.subtitles.mapNotNull { track -> SharedVideoQueueLogic.resolveLoopbackStreamUrl(base, track.url).takeIf { it.isNotEmpty() }?.let { track.copy(url = it) } }
    } else emptyList()
    val session = ActiveExternalPlayback(
        token = "", id = canonicalId, title = cleanTitle, provider = sourceTag,
        canSaveToPearTube = watch.webpageUrl.isNotBlank(), homeRelayConfigured = homeRelayConfigured, saved = saved,
        discoverUrl = watch.webpageUrl, discoverSource = sourceTag, discoverCreatorName = watch.creator.displayName,
        qualityVariants = variants, selectedQualityId = activeQualityId, discoverChapters = watch.chapters,
        discoverStoryboard = watch.storyboard, discoverCaptions = captions, discoverWatch = watch,
    )
    return PreparedDiscoverVideoSelection(selectedEntry, session, activeQualityId, resolvedUrl, canonicalId, cleanTitle, sourceTag)
}

/** Shared active external stream save runner for phone (`AppModel`) and TV (`TvModel`). */
suspend fun saveActiveExternalStreamToTarget(
    loopbackApi: LoopbackApi, active: ActiveExternalPlayback, explicitTarget: String?,
    discoverUrlOverride: String? = null, idOverride: String? = null,
    onSaved: (savedTarget: String, savedTitle: String, destination: String) -> Unit, onError: (String) -> Unit,
) {
    val isLocalTorrent = active.provider.equals("bittorrent", ignoreCase = true)
    val resolvedTarget = explicitTarget ?: if (active.homeRelayConfigured && !isLocalTorrent) "relay" else "local"
    loopbackApi.saveExternalStream(
        token = active.token, url = discoverUrlOverride, id = idOverride ?: active.id,
        title = active.title, year = active.year, target = resolvedTarget,
    ).onSuccess { saved ->
        onSaved(saved.target, saved.title.ifBlank { active.title }, if (saved.target == "relay") "Home Relay" else "PearTube")
    }.onFailure { err -> onError(err.message ?: "Could not save stream.") }
}

/** Entries published by the local device's own channel (shared by phone and TV). */
fun localOwnPublishedEntries(entries: List<Entry>, ownChannel: String): List<Entry> =
    entries.filter { it.local && (ownChannel.isEmpty() || it.source == ownChannel || !it.key.startsWith("channel:")) }

/** Shared skip-credits / skip-intro prompt selector for phone (`PlayScreen`) and TV (`ReceiverActivity`). */
fun detectVisibleSkipPrompt(
    positionMs: Long,
    durationMs: Long?,
    chapters: List<Chapter>,
    isEpisode: Boolean,
    isDiscoverVideo: Boolean,
    hasNext: Boolean,
    nextTitle: String,
    segments: MediaSegments? = null,
    dismissedKeys: Set<String> = emptySet(),
): SkipPrompt? {
    val credits = detectSkipCreditsOrNextPrompt(
        positionMs = positionMs, durationMs = durationMs, chapters = chapters,
        isEpisode = isEpisode, isExternalVideo = isDiscoverVideo,
        hasNext = hasNext, nextTitle = nextTitle, segments = segments,
    )?.takeIf { it.key !in dismissedKeys }
    return credits ?: detectSkipIntroPrompt(
        positionMs = positionMs, durationMs = durationMs, chapters = chapters,
        isEpisode = isEpisode, segments = segments,
    )?.takeIf { it.key !in dismissedKeys }
}

/** Shared external sources picker search/refresh/close controller for phone (`AppModel`) and TV (`TvModel`). */
class SharedExternalSourcesController(
    private val scope: CoroutineScope,
    private val loopbackApi: LoopbackApi,
    private val stateFlow: MutableStateFlow<ExternalSearchState>,
    private val failureFallback: String = "Could not search streams.",
    private val onAfterSearchSuccess: (suspend (target: ExternalSourcesTarget, result: ExternalSearchResult) -> Unit)? = null,
) {
    var activeSearchJob: Job? = null
        private set

    fun open(
        id: String = "", imdbId: String = "", type: String = "movie", title: String = "", year: Int? = null,
        season: Int? = null, episode: Int? = null, query: String = "", replacePlaybackSessionId: Long? = null,
        replaceQueueItem: VideoQueueItem? = null, onOpened: (() -> Unit)? = null,
    ) {
        val target = ExternalSourcesTarget(
            id = id.trim(), imdbId = imdbId.trim(), type = type.trim().lowercase(Locale.ROOT).ifBlank { "movie" },
            title = title.trim(), year = year, season = season, episode = episode, query = query.trim(),
            replacePlaybackSessionId = replacePlaybackSessionId, replaceQueueItem = replaceQueueItem,
        )
        stateFlow.value = ExternalSearchState(target = target, busy = true)
        onOpened?.invoke()
        runSearch(target)
    }

    fun refresh() {
        val target = stateFlow.value.target ?: return
        stateFlow.value = stateFlow.value.copy(busy = true, stillLooking = false, error = null)
        runSearch(target)
    }

    fun close(onClosed: (() -> Unit)? = null) {
        activeSearchJob?.cancel()
        activeSearchJob = null
        stateFlow.value = ExternalSearchState()
        onClosed?.invoke()
    }

    fun suspendSearchForEnginePause(): Job? {
        val state = stateFlow.value
        if (!state.busy && !state.stillLooking) return null
        val cut = activeSearchJob?.also { it.cancel() }
        stateFlow.value = state.copy(busy = true, stillLooking = false)
        return cut
    }

    fun runSearch(target: ExternalSourcesTarget) {
        activeSearchJob?.cancel()
        activeSearchJob = scope.launch {
            val res = loopbackApi.searchExternalStreams(
                id = target.id, imdbId = target.imdbId, type = target.type, title = target.title,
                year = target.year, season = target.season, episode = target.episode, query = target.query,
            )
            if (stateFlow.value.target != target) return@launch
            res.onSuccess { sr ->
                if (onAfterSearchSuccess != null) onAfterSearchSuccess.invoke(target, sr)
                else stateFlow.value = stateFlow.value.copy(busy = false, result = sr, error = null)
            }.onFailure { err ->
                stateFlow.value = stateFlow.value.copy(busy = false, error = err.message ?: failureFallback)
            }
        }
    }
}
