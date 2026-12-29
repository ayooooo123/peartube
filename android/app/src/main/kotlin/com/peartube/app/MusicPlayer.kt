package com.peartube.app

import android.content.Context
import android.util.AtomicFile
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerState
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.IpcByteSource
import com.peartube.shared.PlainRead
import com.peartube.shared.SealedFile
import com.peartube.shared.isP2PMediaTarget
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.random.Random

enum class RepeatMode {
    Off,
    All,
    One,
    ;

    fun next(): RepeatMode = when (this) {
        Off -> All
        All -> One
        One -> Off
    }

    companion object {
        fun parse(raw: String?): RepeatMode = when (raw?.lowercase()) {
            "all" -> All
            "one" -> One
            else -> Off
        }
    }
}

data class TrackItem(
    val entry: Entry,
    val title: String,
    val artist: String,
    val album: String,
    val albumKey: String,
    val hue: Int,
    val seed: Long,
    val trackNo: String = "",
    val disc: Int? = null,
    val track: Int? = null,
    val artUrl: String = "",
    val albumBrowseId: String = "",
    val externalStreamSource: String? = null,
    val externalSaveUrl: String? = null,
    val externalSaveKind: String? = null,
    val streamUserAgent: String = "",
    val streamContentType: String = "",
    val streamContentLength: Long = -1L,
    val externalVideoId: String = "",
    val expectedDurationSec: Int = 0,
) {
    val key: String get() = entry.key
    val monogramText: String get() = monogram(album.ifBlank { title })
    val isExternalStream: Boolean get() = !externalStreamSource.isNullOrBlank()

    /** A private library song: the engine serves its bytes only while the vault is unlocked. */
    val needsVault: Boolean get() = !isExternalStream && (entry.isPrivate || entry.locked)

    /** Returns the webpage, stream, magnet, or PearTube channel link where this track is streamed from. */
    fun copyableSourceLink(): String? {
        externalSaveUrl?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        externalVideoId.trim().takeIf { it.isNotEmpty() }?.let { return "https://www.youtube.com/watch?v=$it" }
        extractSourceLinkFromEntryId(entry.id)?.let { return it }
        entry.magnetUrl.trim().takeIf { it.isNotEmpty() }?.let { return it }
        remoteHttpUrlOrNull(entry.downloadUrl)?.let { return it }
        remoteHttpUrlOrNull(entry.streamUrl)?.let { return it }
        extractSourceLinkFromChannelSource(entry.source)?.let { return it }
        return null
    }

    fun toJson(): JSONObject = JSONObject()
        .put("entryKey", entry.key)
        .put("entryId", entry.id)
        .put("entryTitle", entry.title)
        .put("entrySize", entry.size)
        .put("entrySha256", entry.sha256)
        .put("entryLocal", entry.local)
        .put("entryCachedBytes", entry.cachedBytes)
        .put("entryStreamUrl", entry.streamUrl)
        .put("entryMagnetUrl", entry.magnetUrl)
        .put("entryDownloadUrl", entry.downloadUrl)
        .put("entrySource", entry.source)
        .put("entrySourceKind", entry.sourceKind)
        .put("entryPrivate", entry.isPrivate)
        .put("title", title)
        .put("artist", artist)
        .put("album", album)
        .put("albumKey", albumKey)
        .put("hue", hue)
        .put("seed", seed)
        .put("trackNo", trackNo)
        .apply {
            disc?.let { put("disc", it) }
            track?.let { put("track", it) }
            if (artUrl.isNotBlank()) put("artUrl", artUrl)
            if (albumBrowseId.isNotBlank()) put("albumBrowseId", albumBrowseId)
            externalStreamSource?.takeIf { it.isNotBlank() }?.let { put("externalStreamSource", it) }
            externalSaveUrl?.takeIf { it.isNotBlank() }?.let { put("externalSaveUrl", it) }
            externalSaveKind?.takeIf { it.isNotBlank() }?.let { put("externalSaveKind", it) }
            if (streamUserAgent.isNotBlank()) put("streamUserAgent", streamUserAgent)
            if (externalVideoId.isNotBlank()) put("externalVideoId", externalVideoId)
        }

    companion object {
        fun fromJson(json: JSONObject): TrackItem {
            val title = json.optString("title")
            val artist = json.optString("artist")
            val disc = if (json.isNull("disc")) null else json.optInt("disc")
            val track = if (json.isNull("track")) null else json.optInt("track")
            val artUrl = json.optString("artUrl")
            val albumBrowseId = json.optString("albumBrowseId")
            val externalStreamSource = if (json.isNull("externalStreamSource")) {
                null
            } else {
                json.optString("externalStreamSource").takeIf { it.isNotBlank() }
            }
            val externalSaveUrl = if (json.isNull("externalSaveUrl")) {
                null
            } else {
                json.optString("externalSaveUrl").takeIf { it.isNotBlank() }
            }
            val externalSaveKind = if (json.isNull("externalSaveKind")) {
                null
            } else {
                json.optString("externalSaveKind").takeIf { it.isNotBlank() }
            }
            val streamUserAgent = json.optString("streamUserAgent")
            val externalVideoId = json.optString("externalVideoId")
            val persistedStreamUrl = json.optString("entryStreamUrl")
            // Ephemeral loopback blob-server URLs change port across app restarts; clear them for
            // non-external library entries so resume resolves the live blob server cleanly.
            val sanitizedStreamUrl = if (externalStreamSource == null && isLoopbackStreamUrl(persistedStreamUrl)) {
                ""
            } else {
                persistedStreamUrl
            }
            val entry = Entry(
                key = json.getString("entryKey"),
                id = json.optString("entryId"),
                title = json.optString("entryTitle", title),
                size = json.optLong("entrySize"),
                sha256 = json.optString("entrySha256"),
                local = json.optBoolean("entryLocal"),
                cachedBytes = json.optLong("entryCachedBytes"),
                isPrivate = json.optBoolean("entryPrivate"),
                streamUrl = sanitizedStreamUrl,
                magnetUrl = json.optString("entryMagnetUrl"),
                downloadUrl = json.optString("entryDownloadUrl"),
                source = json.optString("entrySource"),
                sourceKind = json.optString("entrySourceKind"),
                season = disc,
                episode = track,
                music = MusicMeta(title = title.ifEmpty { null }, artist = artist.ifEmpty { null }),
            )
            return TrackItem(
                entry = entry,
                title = title,
                artist = artist,
                album = json.optString("album"),
                albumKey = json.optString("albumKey"),
                hue = json.optInt("hue"),
                seed = json.optLong("seed"),
                trackNo = json.optString("trackNo"),
                disc = disc,
                track = track,
                artUrl = artUrl,
                albumBrowseId = albumBrowseId,
                externalStreamSource = externalStreamSource,
                externalSaveUrl = externalSaveUrl,
                externalSaveKind = externalSaveKind,
                streamUserAgent = streamUserAgent,
                externalVideoId = externalVideoId,
            )
        }

        private val YT_ID_RE = Regex("^[A-Za-z0-9_-]{11}$")
        private val HEX64_RE = Regex("^[0-9a-fA-F]{64}$")

        fun isOpenableSourceLink(url: String?): Boolean = remoteHttpUrlOrNull(url) != null

        internal fun remoteHttpUrlOrNull(rawUrl: String?): String? {
            val raw = rawUrl?.trim().orEmpty()
            if (!raw.startsWith("http://", ignoreCase = true) && !raw.startsWith("https://", ignoreCase = true)) {
                return null
            }
            val host = runCatching { java.net.URI(raw).host?.lowercase(java.util.Locale.ROOT) }.getOrNull().orEmpty()
            if (host.isEmpty() || host in setOf("127.0.0.1", "localhost", "::1", "[::1]")) {
                return null
            }
            return raw
        }

        private fun extractSourceLinkFromEntryId(rawId: String): String? {
            val id = rawId.trim()
            if (id.isEmpty()) return null
            return when {
                id.startsWith("yt:", ignoreCase = true) -> {
                    val vid = id.substring(3).trim()
                    if (vid.isNotEmpty()) "https://www.youtube.com/watch?v=$vid" else null
                }
                id.startsWith("sc:", ignoreCase = true) -> remoteHttpUrlOrNull(id.substring(3))
                id.startsWith("ext:ytm:", ignoreCase = true) ||
                    id.startsWith("ext:global-radio:", ignoreCase = true) ||
                    id.startsWith("ext:radio:", ignoreCase = true) -> {
                    val suffix = id.substringAfterLast(':').trim()
                    if (YT_ID_RE.matches(suffix)) "https://www.youtube.com/watch?v=$suffix" else null
                }
                else -> null
            }
        }

        private fun extractSourceLinkFromChannelSource(rawSource: String): String? {
            val src = rawSource.trim()
            if (src.isEmpty()) return null
            if (src.startsWith("peartube://", ignoreCase = true) || src.startsWith("magnet:", ignoreCase = true)) {
                return src
            }
            remoteHttpUrlOrNull(src)?.let { return it }
            if (HEX64_RE.matches(src)) {
                return "peartube://channel/${src.lowercase(java.util.Locale.ROOT)}"
            }
            return null
        }
    }
}

data class MusicState(
    val queue: List<TrackItem> = emptyList(),
    val order: List<Int> = emptyList(),
    val index: Int = -1,
    val sourceLabel: String = "",
    val shuffle: Boolean = false,
    val repeat: RepeatMode = RepeatMode.Off,
    val autoplay: Boolean = true,
    val autoplayLoading: Boolean = false,
    val pausedForVideo: Boolean = false,
    val finished: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long? = null,
    val playing: Boolean = false,
    val buffering: Boolean = false,
    val error: String? = null,
    val audioCodec: String? = null,
    val audioOutput: String? = null,
    val updatedAt: Long = 0L,
) {
    val hasQueue: Boolean get() = order.isNotEmpty() && index in order.indices
    val currentTrack: TrackItem? get() = if (hasQueue) queue.getOrNull(order[index]) else null
    val orderedTracks: List<TrackItem> get() = order.mapNotNull { queue.getOrNull(it) }
    val upNextCount: Int get() = if (hasQueue) (order.size - index - 1).coerceAtLeast(0) else 0
    val positionText: String get() = if (hasQueue) "${index + 1} of ${order.size}" else "0 of 0"
}

data class QueueStep(
    val state: MusicState,
    val openTrack: TrackItem? = null,
    val seekToMs: Long? = null,
    val reachedEnd: Boolean = false,
    /** The queue ended because no device has any song that is left in it. */
    val noneLeft: Boolean = false,
)

/**
 * Pure queue state transitions and JSON serialization (JVM-testable, no Android framework imports).
 */
object MusicQueue {
    /**
     * Merges newly resolved stream fields onto the live queue item without overwriting
     * concurrent metadata enrichment (album, artist, artUrl, albumBrowseId, track number).
     */
    fun mergeResolvedStreamFields(existing: TrackItem, resolved: TrackItem): TrackItem =
        existing.copy(
            entry = existing.entry.copy(
                streamUrl = resolved.entry.streamUrl,
                size = resolved.entry.size,
            ),
            streamUserAgent = resolved.streamUserAgent,
            streamContentType = resolved.streamContentType,
            streamContentLength = resolved.streamContentLength,
            externalVideoId = resolved.externalVideoId.ifBlank { existing.externalVideoId },
            externalSaveUrl = resolved.externalSaveUrl ?: existing.externalSaveUrl,
            externalSaveKind = resolved.externalSaveKind ?: existing.externalSaveKind,
            externalStreamSource = resolved.externalStreamSource ?: existing.externalStreamSource,
        )

    fun playList(
        state: MusicState,
        items: List<TrackItem>,
        startIndex: Int,
        sourceLabel: String,
        shuffleOn: Boolean? = null,
        nowMs: Long = System.currentTimeMillis(),
        random: Random = Random.Default,
    ): QueueStep {
        val nextShuffle = shuffleOn ?: state.shuffle
        if (items.isEmpty()) {
            return QueueStep(state.copy(shuffle = nextShuffle))
        }
        val order: List<Int>
        val index: Int
        if (nextShuffle && startIndex < 0) {
            order = items.indices.toList().shuffled(random)
            index = 0
        } else {
            val clamped = startIndex.coerceIn(0, items.lastIndex)
            if (nextShuffle) {
                val head = (0..clamped).toList()
                val tail = ((clamped + 1)..items.lastIndex).toList().shuffled(random)
                order = head + tail
                index = clamped
            } else {
                order = items.indices.toList()
                index = clamped
            }
        }
        val track = items[order[index]]
        val nextState = state.copy(
            queue = items,
            order = order,
            index = index,
            sourceLabel = sourceLabel,
            shuffle = nextShuffle,
            pausedForVideo = false,
            finished = false,
            positionMs = 0L,
            durationMs = null,
            playing = true,
            buffering = true,
            error = null,
            audioCodec = null,
            audioOutput = null,
            updatedAt = nowMs,
        )
        return QueueStep(state = nextState, openTrack = track)
    }

    fun playNext(
        state: MusicState,
        items: List<TrackItem>,
        sourceLabel: String = state.sourceLabel,
        nowMs: Long = System.currentTimeMillis(),
        random: Random = Random.Default,
    ): QueueStep {
        if (items.isEmpty()) return QueueStep(state)
        if (!state.hasQueue) {
            return playList(state, items, 0, sourceLabel.ifBlank { items.first().album }, state.shuffle, nowMs, random)
        }
        val base = state.queue.size
        val nextQueue = state.queue + items
        val addedIndices = (base until base + items.size).toList()
        val insertAt = (state.index + 1).coerceAtMost(state.order.size)
        val nextOrder = state.order.subList(0, insertAt) + addedIndices + state.order.subList(insertAt, state.order.size)
        return QueueStep(state.copy(queue = nextQueue, order = nextOrder, finished = false, updatedAt = nowMs))
    }

    fun playLast(
        state: MusicState,
        items: List<TrackItem>,
        sourceLabel: String = state.sourceLabel,
        nowMs: Long = System.currentTimeMillis(),
        random: Random = Random.Default,
    ): QueueStep {
        if (items.isEmpty()) return QueueStep(state)
        if (!state.hasQueue) {
            return playList(state, items, 0, sourceLabel.ifBlank { items.first().album }, state.shuffle, nowMs, random)
        }
        val base = state.queue.size
        val nextQueue = state.queue + items
        val addedIndices = (base until base + items.size).toList()
        val nextOrder = state.order + addedIndices
        return QueueStep(state.copy(queue = nextQueue, order = nextOrder, finished = false, updatedAt = nowMs))
    }

    fun toggleShuffle(
        state: MusicState,
        nowMs: Long = System.currentTimeMillis(),
        random: Random = Random.Default,
    ): MusicState {
        val nextShuffle = !state.shuffle
        if (!state.hasQueue || state.index + 1 >= state.order.size) {
            return state.copy(shuffle = nextShuffle, updatedAt = nowMs)
        }
        val head = state.order.subList(0, state.index + 1)
        val tail = state.order.subList(state.index + 1, state.order.size)
        val nextTail = if (nextShuffle) tail.shuffled(random) else tail.sorted()
        return state.copy(order = head + nextTail, shuffle = nextShuffle, updatedAt = nowMs)
    }

    fun cycleRepeat(state: MusicState, nowMs: Long = System.currentTimeMillis()): MusicState =
        state.copy(repeat = state.repeat.next(), updatedAt = nowMs)

    fun toggleAutoplay(state: MusicState, nowMs: Long = System.currentTimeMillis()): MusicState =
        state.copy(autoplay = !state.autoplay, updatedAt = nowMs)

    private fun filterUniqueCandidates(
        existingQueue: List<TrackItem>,
        candidates: List<TrackItem>,
    ): List<TrackItem> {
        val seenKeys = HashSet<String>(existingQueue.size * 2)
        val seenVideoIds = HashSet<String>(existingQueue.size)
        val seenSignatures = HashSet<String>(existingQueue.size)
        for (existing in existingQueue) {
            seenKeys.add(existing.key)
            if (existing.externalVideoId.isNotBlank()) seenVideoIds.add(existing.externalVideoId)
            val sig = "${fold(existing.artist)}|${fold(existing.title)}"
            if (sig != "|") seenSignatures.add(sig)
        }
        val fresh = ArrayList<TrackItem>()
        for (cand in candidates) {
            if (cand.key in seenKeys) continue
            if (cand.externalVideoId.isNotBlank() && cand.externalVideoId in seenVideoIds) continue
            val sig = "${fold(cand.artist)}|${fold(cand.title)}"
            if (sig != "|" && sig in seenSignatures) continue
            seenKeys.add(cand.key)
            if (cand.externalVideoId.isNotBlank()) seenVideoIds.add(cand.externalVideoId)
            if (sig != "|") seenSignatures.add(sig)
            fresh.add(cand)
        }
        return fresh
    }

    fun appendAutoplay(
        state: MusicState,
        candidates: List<TrackItem>,
        nowMs: Long = System.currentTimeMillis(),
    ): MusicState {
        if (!state.hasQueue || candidates.isEmpty()) return state
        val fresh = filterUniqueCandidates(state.queue, candidates)
        if (fresh.isEmpty()) return state
        val base = state.queue.size
        val nextQueue = state.queue + fresh
        val addedIndices = (base until base + fresh.size).toList()
        return state.copy(
            queue = nextQueue,
            order = state.order + addedIndices,
            updatedAt = nowMs,
        )
    }

    /**
     * Merges late-arriving Global Radio tracks (e.g. slower artist seeds or 1-hop related-artist
     * discoveries) into Up Next after the first [preserveLeadingUpNext] upcoming tracks so the
     * active track and immediate lookahead remain undisturbed while discoveries interleave smoothly.
     */
    fun mergeIntoUpNext(
        state: MusicState,
        candidates: List<TrackItem>,
        preserveLeadingUpNext: Int = 2,
        nowMs: Long = System.currentTimeMillis(),
    ): MusicState {
        if (!state.hasQueue || candidates.isEmpty()) return state
        val fresh = filterUniqueCandidates(state.queue, candidates)
        if (fresh.isEmpty()) return state

        val base = state.queue.size
        val nextQueue = state.queue + fresh
        val addedIndices = (base until base + fresh.size).toList()

        val headCount = (state.index + 1).coerceIn(0, state.order.size)
        val head = state.order.subList(0, headCount)
        val existingTail = state.order.subList(headCount, state.order.size)
        val leadCount = preserveLeadingUpNext.coerceIn(0, existingTail.size)
        val preservedLead = existingTail.subList(0, leadCount)
        val remainingTail = existingTail.subList(leadCount, existingTail.size)

        val interleaved = ArrayList<Int>(remainingTail.size + addedIndices.size)
        var oldIdx = 0
        var newIdx = 0
        while (oldIdx < remainingTail.size || newIdx < addedIndices.size) {
            if (newIdx < addedIndices.size) interleaved.add(addedIndices[newIdx++])
            if (oldIdx < remainingTail.size) interleaved.add(remainingTail[oldIdx++])
        }

        return state.copy(
            queue = nextQueue,
            order = head + preservedLead + interleaved,
            updatedAt = nowMs,
        )
    }

    fun next(
        state: MusicState,
        userTriggered: Boolean,
        nowMs: Long = System.currentTimeMillis(),
    ): QueueStep {
        if (!state.hasQueue) return QueueStep(state)
        if (!userTriggered && state.repeat == RepeatMode.One) {
            return QueueStep(
                state = state.copy(pausedForVideo = false, finished = false, positionMs = 0L, playing = true, error = null, updatedAt = nowMs),
                openTrack = state.currentTrack,
            )
        }
        // Songs that no device has right now are passed over; a repeating queue is searched once, not for ever.
        // Next never comes back to the song that plays, unless it is the only one.
        val ahead = when {
            state.repeat != RepeatMode.All -> state.order.lastIndex - state.index
            userTriggered && state.order.size > 1 -> state.order.lastIndex
            else -> state.order.size
        }
        val nextIndex = (1..ahead).asSequence()
            .map { (state.index + it) % state.order.size }
            .firstOrNull { !noDeviceHasIt(state.queue[state.order[it]].entry) }
        if (nextIndex != null) {
            val track = state.queue[state.order[nextIndex]]
            return QueueStep(
                state = state.copy(
                    index = nextIndex,
                    pausedForVideo = false,
                    finished = false,
                    positionMs = 0L,
                    durationMs = null,
                    playing = true,
                    buffering = true,
                    error = null,
                    updatedAt = nowMs,
                ),
                openTrack = track,
            )
        }
        val noneLeft = ahead > 0
        return QueueStep(
            state = state.copy(
                playing = false,
                buffering = false,
                finished = true,
                error = if (noneLeft) NONE_LEFT else state.error,
                updatedAt = nowMs,
            ),
            reachedEnd = true,
            noneLeft = noneLeft,
        )
    }

    fun previous(
        state: MusicState,
        nowMs: Long = System.currentTimeMillis(),
    ): QueueStep {
        if (!state.hasQueue) return QueueStep(state)
        if (state.positionMs > 3_000L) {
            return QueueStep(
                state = state.copy(positionMs = 0L, pausedForVideo = false, finished = false, updatedAt = nowMs),
                seekToMs = 0L,
            )
        }
        val prevIndex = when {
            state.index > 0 -> state.index - 1
            state.repeat == RepeatMode.All -> state.order.lastIndex
            else -> return QueueStep(
                state = state.copy(positionMs = 0L, pausedForVideo = false, finished = false, updatedAt = nowMs),
                seekToMs = 0L,
            )
        }
        val track = state.queue[state.order[prevIndex]]
        return QueueStep(
            state = state.copy(
                index = prevIndex,
                pausedForVideo = false,
                finished = false,
                positionMs = 0L,
                durationMs = null,
                playing = true,
                buffering = true,
                error = null,
                updatedAt = nowMs,
            ),
            openTrack = track,
        )
    }

    fun jumpTo(
        state: MusicState,
        orderIndex: Int,
        nowMs: Long = System.currentTimeMillis(),
    ): QueueStep {
        if (orderIndex !in state.order.indices) return QueueStep(state)
        val track = state.queue[state.order[orderIndex]]
        return QueueStep(
            state = state.copy(
                index = orderIndex,
                pausedForVideo = false,
                finished = false,
                positionMs = 0L,
                durationMs = null,
                playing = true,
                buffering = true,
                error = null,
                updatedAt = nowMs,
            ),
            openTrack = track,
        )
    }

    fun removeFromQueue(
        state: MusicState,
        orderIndex: Int,
        nowMs: Long = System.currentTimeMillis(),
    ): QueueStep {
        if (orderIndex !in state.order.indices) return QueueStep(state)
        if (state.order.size <= 1) {
            return QueueStep(
                state = state.copy(
                    queue = emptyList(),
                    order = emptyList(),
                    index = -1,
                    sourceLabel = "",
                    pausedForVideo = false,
                    finished = true,
                    positionMs = 0L,
                    durationMs = null,
                    playing = false,
                    buffering = false,
                    error = null,
                    updatedAt = nowMs,
                ),
                reachedEnd = true,
            )
        }
        val nextOrder = state.order.toMutableList().apply { removeAt(orderIndex) }
        return when {
            orderIndex < state.index -> QueueStep(
                state = state.copy(order = nextOrder, index = state.index - 1, finished = false, updatedAt = nowMs),
            )
            orderIndex > state.index -> QueueStep(
                state = state.copy(order = nextOrder, finished = false, updatedAt = nowMs),
            )
            else -> {
                val nextIdx = orderIndex.coerceAtMost(nextOrder.lastIndex)
                val nextTrack = state.queue[nextOrder[nextIdx]]
                QueueStep(
                    state = state.copy(
                        order = nextOrder,
                        index = nextIdx,
                        finished = false,
                        positionMs = 0L,
                        durationMs = null,
                        buffering = state.playing,
                        error = null,
                        updatedAt = nowMs,
                    ),
                    openTrack = if (state.playing) nextTrack else null,
                )
            }
        }
    }

    fun clearUpNext(state: MusicState, nowMs: Long = System.currentTimeMillis()): MusicState {
        if (!state.hasQueue) return state
        return state.copy(order = state.order.take(state.index + 1), updatedAt = nowMs)
    }
    /**
     * Removes library tracks that are no longer in [entries], keeping external streams and the
     * relative order of the remaining queue. Only tracks from sources present in [entries] can be
     * removed: a partial catalog list still holds the other sources' tracks. When the current
     * track disappears, the next surviving track takes its place paused at 0; when nothing
     * survives, the queue is cleared.
     */
    fun reconcileWithEntries(
        state: MusicState,
        entries: List<Entry>,
        nowMs: Long = System.currentTimeMillis(),
    ): MusicState {
        if (!state.hasQueue || entries.isEmpty()) return state
        val availableKeys = entries.mapTo(HashSet()) { it.key }
        val presentSources = entries.mapTo(HashSet()) { it.source }
        val keepOld = state.queue.indices.filter { idx ->
            val item = state.queue[idx]
            item.isExternalStream ||
                item.key in availableKeys ||
                item.entry.source !in presentSources
        }
        if (keepOld.size == state.queue.size) return state
        if (keepOld.isEmpty()) {
            return state.copy(
                queue = emptyList(),
                order = emptyList(),
                index = -1,
                sourceLabel = "",
                pausedForVideo = false,
                finished = true,
                positionMs = 0L,
                durationMs = null,
                playing = false,
                buffering = false,
                error = null,
                updatedAt = nowMs,
            )
        }
        val oldToNew = HashMap<Int, Int>(keepOld.size)
        keepOld.forEachIndexed { newIdx, oldIdx -> oldToNew[oldIdx] = newIdx }
        val newQueue = keepOld.map { state.queue[it] }
        val newOrder = state.order.mapNotNull { oldToNew[it] }.ifEmpty { newQueue.indices.toList() }
        val oldCurrent = state.order.getOrNull(state.index)
        val newCurrent = oldCurrent?.let { oldToNew[it] }
        val newIndex = if (newCurrent != null) {
            newOrder.indexOf(newCurrent).takeIf { it >= 0 } ?: 0
        } else {
            // The removed current leaves the next surviving track at the number of survivors before it.
            state.order.take(state.index).count { oldToNew.containsKey(it) }
                .coerceIn(0, newOrder.lastIndex)
        }
        val keptCurrent = newCurrent != null
        return state.copy(
            queue = newQueue,
            order = newOrder,
            index = newIndex,
            positionMs = if (keptCurrent) state.positionMs else 0L,
            durationMs = if (keptCurrent) state.durationMs else null,
            playing = if (keptCurrent) state.playing else false,
            buffering = if (keptCurrent) state.buffering else false,
            error = if (keptCurrent) state.error else null,
            finished = if (keptCurrent) state.finished else false,
            updatedAt = nowMs,
        )
    }

    /**
     * Returns up to [count] distinct upcoming tracks after the current position, wrapping around
     * to the start of the queue when [RepeatMode.All] is active.
     */
    fun upcomingTracks(state: MusicState, count: Int = 3): List<TrackItem> {
        if (!state.hasQueue || count <= 0 || state.order.size <= 1) return emptyList()
        val currentKey = state.currentTrack?.key
        val out = ArrayList<TrackItem>(count)
        val seen = HashSet<String>(count + 1)
        if (currentKey != null) seen.add(currentKey)

        var idx = state.index + 1
        while (idx < state.order.size && out.size < count) {
            val item = state.queue.getOrNull(state.order[idx])
            if (item != null && !noDeviceHasIt(item.entry) && seen.add(item.key)) {
                out.add(item)
            }
            idx++
        }
        if (state.repeat == RepeatMode.All && out.size < count) {
            var wrap = 0
            while (wrap < state.index && out.size < count) {
                val item = state.queue.getOrNull(state.order[wrap])
                if (item != null && !noDeviceHasIt(item.entry) && seen.add(item.key)) {
                    out.add(item)
                }
                wrap++
            }
        }
        return out
    }

    fun pauseForVideo(state: MusicState, nowMs: Long = System.currentTimeMillis()): MusicState {
        if (!state.hasQueue) return state
        return state.copy(
            playing = false,
            buffering = false,
            pausedForVideo = true,
            updatedAt = nowMs,
        )
    }

    fun stop(state: MusicState, nowMs: Long = System.currentTimeMillis()): MusicState =
        state.copy(
            queue = emptyList(),
            order = emptyList(),
            index = -1,
            sourceLabel = "",
            pausedForVideo = false,
            finished = true,
            positionMs = 0L,
            durationMs = null,
            playing = false,
            buffering = false,
            error = null,
            audioCodec = null,
            audioOutput = null,
            updatedAt = nowMs,
        )

    fun applyRemoteState(
        cur: MusicState,
        remote: AccountMusicState,
        availableEntries: List<Entry>,
    ): MusicState? {
        if (cur.playing || remote.updatedAt <= cur.updatedAt) return null
        val keys = if (remote.queueKeys.isNotEmpty()) {
            remote.queueKeys
        } else {
            listOfNotNull(remote.trackKey.takeIf { it.isNotBlank() })
        }
        if (keys.isEmpty()) {
            if (!remote.finished) return null
            return stop(cur, nowMs = remote.updatedAt).copy(
                repeat = RepeatMode.parse(remote.repeatMode),
                shuffle = remote.shuffle,
                autoplayLoading = false,
                finished = true,
            )
        }
        if (availableEntries.isEmpty()) return null
        val byKey = availableEntries.associateBy { it.key }
        val mapped = ArrayList<Pair<Int, TrackItem>>(keys.size)
        for ((origIdx, key) in keys.withIndex()) {
            val entry = byKey[key] ?: continue
            val item = TrackItem(
                entry = entry,
                title = trackName(entry),
                artist = entry.music?.artist.orEmpty(),
                album = entry.title,
                albumKey = "album:${entry.seriesKey.ifEmpty { entry.id }}",
                hue = (sleeveHash(fold(entry.title)) % 360L).toInt(),
                seed = sleeveHash(fold(entry.title)),
                trackNo = trackNo(entry),
                disc = entry.season,
                track = entry.episode,
            )
            mapped.add(origIdx to item)
        }
        if (mapped.isEmpty()) return null

        val items = mapped.map { it.second }
        val origToNew = HashMap<Int, Int>(mapped.size)
        for ((newIdx, pair) in mapped.withIndex()) {
            origToNew[pair.first] = newIdx
        }

        val remappedOrder = ArrayList<Int>(items.size)
        val seenNew = HashSet<Int>(items.size)
        for (origIdx in remote.order) {
            val newIdx = origToNew[origIdx]
            if (newIdx != null && seenNew.add(newIdx)) {
                remappedOrder.add(newIdx)
            }
        }
        for (newIdx in items.indices) {
            if (seenNew.add(newIdx)) {
                remappedOrder.add(newIdx)
            }
        }

        val trackKeyPos = if (remote.trackKey.isNotBlank()) {
            remappedOrder.indexOfFirst { items[it].key == remote.trackKey }
        } else {
            -1
        }
        val targetIndex = if (trackKeyPos >= 0) {
            trackKeyPos
        } else {
            val clampedOrigOrderPos = remote.index.coerceIn(0, (remote.order.size - 1).coerceAtLeast(0))
            val targetOrigItemIdx = remote.order.getOrNull(clampedOrigOrderPos) ?: remote.index
            val targetNewItemIdx = origToNew[targetOrigItemIdx]
            val posInRemapped = if (targetNewItemIdx != null) remappedOrder.indexOf(targetNewItemIdx) else -1
            if (posInRemapped >= 0) posInRemapped else remote.index.coerceIn(0, items.lastIndex)
        }

        val currentItem = items[remappedOrder[targetIndex]]
        val resolvedLabel = remote.sourceLabel.ifBlank {
            currentItem.album.ifBlank { currentItem.title }
        }
        return cur.copy(
            queue = items,
            order = remappedOrder,
            index = targetIndex,
            sourceLabel = resolvedLabel,
            shuffle = remote.shuffle,
            repeat = RepeatMode.parse(remote.repeatMode),
            pausedForVideo = remote.pausedForVideo,
            finished = remote.finished,
            positionMs = remote.positionMs.coerceAtLeast(0L),
            playing = false,
            buffering = false,
            error = null,
            audioCodec = null,
            audioOutput = null,
            updatedAt = remote.updatedAt,
        )
    }

    fun toJson(state: MusicState): JSONObject = JSONObject()
        .put("shuffle", state.shuffle)
        .put("repeat", state.repeat.name.lowercase())
        .put("autoplay", state.autoplay)
        .put("index", state.index)
        .put("sourceLabel", state.sourceLabel)
        .put("positionMs", state.positionMs)
        .put("durationMs", state.durationMs ?: JSONObject.NULL)
        .put("pausedForVideo", state.pausedForVideo)
        .put("finished", state.finished)
        .put("updatedAt", state.updatedAt)
        .put("order", JSONArray(state.order))
        .put("queue", JSONArray().apply { state.queue.forEach { put(it.toJson()) } })

    fun fromJson(json: JSONObject): MusicState {
        val queueArr = json.optJSONArray("queue")
        val queue = if (queueArr == null) emptyList() else List(queueArr.length()) {
            TrackItem.fromJson(queueArr.getJSONObject(it))
        }
        val orderArr = json.optJSONArray("order")
        val order = if (orderArr == null) {
            queue.indices.toList()
        } else {
            List(orderArr.length()) { orderArr.getInt(it) }.filter { it in queue.indices }
        }
        val rawIndex = json.optInt("index", -1)
        val index = if (order.isEmpty()) -1 else rawIndex.coerceIn(0, order.lastIndex)
        return MusicState(
            queue = queue,
            order = order,
            index = index,
            sourceLabel = json.optString("sourceLabel"),
            shuffle = json.optBoolean("shuffle", false),
            repeat = RepeatMode.parse(json.optString("repeat")),
            autoplay = json.optBoolean("autoplay", true),
            pausedForVideo = json.optBoolean("pausedForVideo", false),
            finished = json.optBoolean("finished", false),
            positionMs = json.optLong("positionMs", 0L).coerceAtLeast(0L),
            durationMs = if (json.isNull("durationMs")) null else json.optLong("durationMs").takeIf { it > 0L },
            playing = false,
            buffering = false,
            error = null,
            updatedAt = json.optLong("updatedAt", 0L),
        )
    }
}

internal fun isLoopbackStreamUrl(url: String): Boolean {
    val clean = url.trim().lowercase()
    return clean.startsWith("http://127.0.0.1:") || clean.startsWith("http://localhost:")
}

internal fun isMatchingExternalTrack(
    current: TrackItem?,
    song: YtmSongItem,
    fallbackArtist: String = "",
): Boolean {
    if (current == null) return false
    val songVid = song.videoId.trim()
    val curVid = current.externalVideoId.trim()
    if (songVid.isNotEmpty() && curVid.isNotEmpty() && curVid == songVid) {
        return true
    }
    val targetTitle = fold(song.title)
    if (targetTitle.isEmpty() || fold(current.title) != targetTitle) return false
    val targetArtist = fold(song.artist.ifBlank { fallbackArtist })
    val curArtist = fold(current.artist)
    return targetArtist.isEmpty() || curArtist.isEmpty() || curArtist == targetArtist
}

internal object ExternalStreamRetryPolicy {
    const val TIMEOUT_FAIL_FAST_MS = 6_000L
    const val MAX_INITIAL_START_AUTO_SKIPS = 1
    const val MAX_TRANSITION_AUTO_SKIPS = 2
    const val MAX_TRANSITION_TIMEOUT_AUTO_SKIPS = 1

    fun shouldAutoSkip(
        isExternalStream: Boolean,
        autoSkipDepth: Int,
        upNextCount: Int,
        resolveElapsedMs: Long,
        isInitialStart: Boolean,
        isUserSelectedTrack: Boolean = false,
    ): Boolean {
        if (!isExternalStream || upNextCount <= 0) return false
        val isTimeout = resolveElapsedMs >= TIMEOUT_FAIL_FAST_MS
        if (isInitialStart) {
            // Never silently jump to a different song when the user explicitly tapped a specific track.
            if (isUserSelectedTrack) return false
            // Fail fast on startup timeouts so outages surface immediately; allow 1 retry on fast rejection.
            if (isTimeout) return false
            return autoSkipDepth < MAX_INITIAL_START_AUTO_SKIPS
        }
        // Preserve endless-radio resilience on normal track transitions: allow 1 retry even on a
        // transient slow resolve, and up to 2 retries on fast per-track rejections.
        val maxSkips = if (isTimeout) MAX_TRANSITION_TIMEOUT_AUTO_SKIPS else MAX_TRANSITION_AUTO_SKIPS
        return autoSkipDepth < maxSkips
    }
}

/**
 * Serializes rapid state persistence onto a single in-flight writer coroutine while coalescing
 * intermediate snapshots so concurrent AtomicFile writes never race on the same `.new` file.
 */
internal class CoalescingStateWriter<T : Any>(
    private val scope: CoroutineScope,
    private val write: (T) -> Unit,
) {
    private val pending = AtomicReference<T?>(null)
    private val draining = AtomicBoolean(false)
    private val flushEpoch = AtomicLong(0L)
    private val writeLock = Any()

    fun submit(snapshot: T) {
        pending.set(snapshot)
        scheduleDrain()
    }

    /** Writes [snapshot] synchronously now and drops any older queued snapshot. */
    fun flush(snapshot: T) {
        pending.set(null)
        flushEpoch.incrementAndGet()
        synchronized(writeLock) { write(snapshot) }
    }

    private fun scheduleDrain() {
        if (!draining.compareAndSet(false, true)) return
        scope.launch(Dispatchers.IO) {
            try {
                while (true) {
                    val epoch = flushEpoch.get()
                    val next = pending.getAndSet(null) ?: break
                    synchronized(writeLock) {
                        if (flushEpoch.get() != epoch) continue
                        write(next)
                    }
                }
            } finally {
                draining.set(false)
                if (pending.get() != null) {
                    scheduleDrain()
                }
            }
        }
    }
}

/**
 * Atomic durable storage for the persisted music queue and playback position. With a vault the titles are sealed
 * under the device key, like watch history; the plaintext file goes only after its sealed replacement is on disk.
 * A sealed queue that does not open is kept, and a queue made meanwhile is stored beside it ([SealedFile]).
 */
internal class MusicStateStore @JvmOverloads constructor(file: File, private val vaultConfigured: () -> Boolean = { false }) {
    private val plainFile = AtomicFile(file)
    private val directory = file.parentFile
    private val sealedFile = SealedFile.personal(
        File(directory, "music-state.sealed"),
        { MusicQueue.toJson(it).toString() },
        ::parse,
        ::newerQueue,
    )

    /** False until the sealed queue was loaded; a save then replaces it, also with an empty queue. */
    private var sealedLoaded = false

    fun load(): MusicState {
        val sealed = sealedFile.load().also { sealedLoaded = it.whole }.value
        val plain = readPlain().value
        val state = listOfNotNull(sealed, plain).maxByOrNull { it.updatedAt } ?: return MusicState()
        if (plain != null && vaultConfigured()) save(state)
        return state
    }

    private fun parse(text: String): MusicState = MusicQueue.fromJson(JSONObject(text))

    private fun readPlain(): PlainRead<MusicState?> = PlainRead.of(plainFile, null) { text, _ -> parse(text) }

    /** The newer of two queues. An empty one never wins: the app shows it only because the other did not open. */
    private fun newerQueue(older: MusicState, newer: MusicState): MusicState =
        if (older.hasQueue && (!newer.hasQueue || newer.updatedAt < older.updatedAt)) older else newer

    fun save(state: MusicState) {
        if (vaultConfigured()) {
            if (sealedFile.save(state, sealedLoaded) && plainFile.baseFile.exists()) readPlain().retire(plainFile)
            return
        }
        var stream: FileOutputStream? = null
        try {
            directory?.mkdirs()
            val bytes = MusicQueue.toJson(state).toString().toByteArray(Charsets.UTF_8)
            stream = plainFile.startWrite()
            stream.write(bytes)
            plainFile.finishWrite(stream)
            stream = null
            // finishWrite only logs a failed rename, so the sealed file goes once the new one reads back whole.
            if (sealedLoaded && plainFile.readFully().contentEquals(bytes)) sealedFile.delete()
        } catch (_: Exception) {
            stream?.let(plainFile::failWrite)
        }
    }
}

private const val NONE_LEFT = "No device has the songs left in this queue right now"

/** Why the library song [entry] stopped, in words for the screen. Only a finished lookup reads as "nobody has it". */
internal fun songFailureText(failure: IpcByteSource.Failure, entry: Entry, online: Boolean): String = when {
    !failure.timedOut -> "Could not read this song: ${failure.reason.ifBlank { "unknown error" }}"
    entry.local || (entry.size > 0L && entry.cachedBytes >= entry.size) ->
        "This phone has the song but could not read it in time"
    !online -> "You are offline. Could not check which device has this song"
    !noDeviceHasIt(entry) -> "Could not read this song in time"
    isDownloading(entry) -> "Still downloading, and no device that has it answered"
    entry.cachedBytes > 0L -> "Only partly on this phone, and no device that has the rest answered"
    else -> "Not on this phone, and no device that has it answered"
}

/**
 * Manages AAudio-only playback via NativePlayer.openWithOptions (no video Surface needed),
 * 250 ms polling, auto-advance, lookahead prefetching of the next 3 tracks, and AtomicFile
 * persistence in dataDir/music-state.json (music-state.sealed with a vault).
 */
class MusicPlayerController(
    private val context: Context,
    private val scope: CoroutineScope,
    private val dataDir: File,
    private val resolveStreamUrl: suspend (Entry) -> Entry,
    private val prefetchLibraryTrack: suspend (Entry) -> Unit = {},
    private val fetchAutoplayTracks: suspend (TrackItem, Set<String>) -> List<TrackItem> = { _, _ -> emptyList() },
    private val onStartingMusic: () -> Unit,
    private val onPlaybackActiveChanged: (Boolean) -> Unit,
    private val onStatePersisted: (MusicState) -> Unit = {},
    private val onTrackFeedback: (TrackItem, TrackFeedbackKind) -> Unit = { _, _ -> },
    private val audioCache: AudioStreamCache = AudioStreamCache(File(context.cacheDir, "music-queue-cache")),
    private val vaultConfigured: () -> Boolean = { false },
    private val vaultLocked: () -> Boolean = { false },
    private val online: () -> Boolean = { true },
    /** Asks the engine for its list again, when it can know more about the song on screen than the app. */
    private val refreshLibrary: () -> Unit = {},
    private val onNotice: (String) -> Unit = {},
) {
    private val stateStore = MusicStateStore(File(dataDir, "music-state.json"), vaultConfigured)
    private val _state = MutableStateFlow(stateStore.load())
    val state: StateFlow<MusicState> = _state.asStateFlow()

    private var handle: Long = 0L
    private var openedKey: String? = null

    /** Where the open library track's bytes come from, and its catalog entry; null for a URL or no track. */
    private var openedSource: Pair<IpcByteSource, Entry>? = null

    /** Says why the read of the current song failed, from what the engine's list says about the song. */
    private var whyItFailed: ((Entry) -> String)? = null
    private var openJob: Job? = null
    private var pollJob: Job? = null
    private var autoplayJob: Job? = null
    private var prefetchJob: Job? = null
    private var lastPrefetchSignature: String = ""
    private var pinnedCacheKeys: Set<String> = emptySet()
    private var lastAutoplaySeedKey: String? = null
    private var pendingSeekMs: Long? = null
    private var pendingRemoteState: AccountMusicState? = null
    private var persistCounter = 0

    /** After a lock (or a locked start) a list may still be loading: see [keptWhileLoading]. */
    private var provingAfterLock = vaultLocked()
    private val seenAfterLock = HashSet<String>()

    /** Library tracks that failed one after the other while shuffling; [skipFailedTrack] stops at the limit. */
    private var failedInARow = 0

    /** Orders a shuffled list; tests set a seeded one. */
    internal var shuffleRandom: Random = Random.Default

    private val stateWriter = CoalescingStateWriter<MusicState>(scope, ::writeAtomicState)

    private fun persist(snapshot: MusicState, notifyRemote: Boolean = true) {
        if (notifyRemote) onStatePersisted(snapshot)
        stateWriter.submit(snapshot)
    }

    /** Writes the latest state synchronously; call when leaving the foreground. */
    fun persistNow(notifyRemote: Boolean = true) {
        val snapshot = _state.value
        if (notifyRemote) onStatePersisted(snapshot)
        stateWriter.flush(snapshot)
    }

    private fun writeAtomicState(snapshot: MusicState) {
        stateStore.save(snapshot)
    }

    /** Applies a newer music playback snapshot synced from another linked device without auto-playing. */
    fun applyRemoteState(remote: AccountMusicState, availableEntries: List<Entry>) {
        val cur = _state.value
        if (cur.playing) return
        if (remote.updatedAt <= cur.updatedAt) return
        val restored = MusicQueue.applyRemoteState(cur, remote, availableEntries)
        if (restored == null) {
            if (remote.queueKeys.isNotEmpty() || remote.trackKey.isNotBlank()) {
                pendingRemoteState = remote
            }
            return
        }
        pendingRemoteState = null
        _state.value = restored
        persist(restored, notifyRemote = false)
    }

    fun playTrackList(
        items: List<TrackItem>,
        startIndex: Int = 0,
        sourceLabel: String = "",
        shuffleOn: Boolean? = null,
    ) {
        if (items.isEmpty()) return
        // A Shuffle that can play nothing leaves the music and the queue as they are. A song the user tapped always opens.
        if (startIndex < 0 && items.all { noDeviceHasIt(it.entry) }) {
            onNotice("No device has these songs right now")
            return
        }
        pendingRemoteState = null
        autoplayJob?.cancel()
        lastAutoplaySeedKey = null
        onStartingMusic()
        failedInARow = 0
        val picked = MusicQueue.playList(_state.value, items, startIndex, sourceLabel, shuffleOn, random = shuffleRandom)
        // A shuffled start passes over songs that no device has.
        val step = if (startIndex < 0 && picked.openTrack?.let { noDeviceHasIt(it.entry) } == true) {
            MusicQueue.next(picked.state, userTriggered = true)
        } else {
            picked
        }
        _state.value = step.state.copy(autoplayLoading = false)
        persist(step.state)
        if (step.openTrack != null) {
            val isExplicitTrackPick = sourceLabel != GLOBAL_RADIO_SOURCE_LABEL && startIndex >= 0
            openAndPlay(
                track = step.openTrack,
                seekMs = 0L,
                isInitialStart = true,
                isUserSelectedTrack = isExplicitTrackPick,
            )
        } else {
            schedulePrefetchUpcoming()
        }
        maybeRefillAutoplay()
    }

    fun playNext(items: List<TrackItem>, sourceLabel: String = "") {
        if (items.isEmpty()) return
        val wasEmpty = !_state.value.hasQueue
        if (wasEmpty) onStartingMusic()
        val step = MusicQueue.playNext(_state.value, items, sourceLabel)
        _state.value = step.state
        persist(step.state)
        step.openTrack?.let { openAndPlay(it, seekMs = 0L) }
        schedulePrefetchUpcoming()
    }

    fun playLast(items: List<TrackItem>, sourceLabel: String = "") {
        if (items.isEmpty()) return
        val wasEmpty = !_state.value.hasQueue
        if (wasEmpty) onStartingMusic()
        val step = MusicQueue.playLast(_state.value, items, sourceLabel)
        _state.value = step.state
        persist(step.state)
        step.openTrack?.let { openAndPlay(it, seekMs = 0L) }
        schedulePrefetchUpcoming()
    }

    fun togglePlayPause() {
        val cur = _state.value
        if (cur.playing) pause() else play()
    }

    fun pause() {
        val cur = _state.value
        if (!cur.hasQueue || !cur.playing) return
        val h = handle
        if (h != 0L) runCatching { NativePlayer.pause(h) }
        val paused = cur.copy(playing = false, buffering = false, updatedAt = System.currentTimeMillis())
        _state.value = paused
        persist(paused)
        onPlaybackActiveChanged(false)
    }

    fun play() {
        val cur = _state.value
        val track = cur.currentTrack ?: return
        if (track.needsVault && vaultLocked()) return
        if (cur.playing && handle != 0L && openedKey == track.key) return
        onStartingMusic()
        pendingRemoteState = null
        val resumed = cur.copy(pausedForVideo = false, finished = false, playing = true, error = null, updatedAt = System.currentTimeMillis())
        _state.value = resumed
        persist(resumed)
        // A player that failed never reads again, so Play after an error opens the track anew.
        if (cur.error != null) closeHandle()
        val h = handle
        if (h != 0L && openedKey == track.key) {
            runCatching { NativePlayer.play(h) }
            onPlaybackActiveChanged(true)
            ensurePolling(h)
            schedulePrefetchUpcoming()
        } else {
            openAndPlay(track, seekMs = cur.positionMs)
            schedulePrefetchUpcoming()
        }
    }

    fun next() {
        val before = _state.value
        before.currentTrack?.let { curTrack ->
            val posMs = before.positionMs
            val durMs = before.durationMs ?: 0L
            val quickSkip = posMs in 2_000L until 25_000L && (durMs <= 0L || posMs < (durMs * 20L) / 100L)
            val mostlyHeard = posMs >= 90_000L || (durMs > 0L && posMs >= (durMs * 65L) / 100L)
            if (quickSkip) {
                onTrackFeedback(curTrack, TrackFeedbackKind.QuickSkip)
            } else if (mostlyHeard) {
                onTrackFeedback(curTrack, TrackFeedbackKind.Completed)
            }
        }
        val step = MusicQueue.next(_state.value, userTriggered = true)
        if (step.openTrack != null) {
            _state.value = step.state
            persist(step.state)
            onStartingMusic()
            openAndPlay(step.openTrack, seekMs = 0L)
            schedulePrefetchUpcoming()
            maybeRefillAutoplay()
        } else if (step.reachedEnd) {
            val keepSong = step.noneLeft && (handle != 0L || openJob?.isActive == true) && before.error == null
            if (before.autoplay && before.hasQueue && before.repeat != RepeatMode.All) {
                maybeRefillAutoplay(advanceWhenReady = true, force = true, keepSong = keepSong)
            } else if (keepSong) {
                onNotice(NONE_LEFT)
            } else {
                _state.value = step.state
                persist(step.state)
                closeHandle()
                onPlaybackActiveChanged(false)
            }
        }
    }

    fun previous() {
        val step = MusicQueue.previous(_state.value)
        _state.value = step.state
        persist(step.state)
        when {
            step.openTrack != null -> {
                onStartingMusic()
                openAndPlay(step.openTrack, seekMs = 0L)
                schedulePrefetchUpcoming()
            }
            step.seekToMs != null -> seekTo(step.seekToMs)
        }
    }

    fun jumpTo(orderIndex: Int) {
        val step = MusicQueue.jumpTo(_state.value, orderIndex)
        _state.value = step.state
        persist(step.state)
        step.openTrack?.let {
            onStartingMusic()
            openAndPlay(it, seekMs = 0L)
            schedulePrefetchUpcoming()
            maybeRefillAutoplay()
        }
    }

    /** Moves to the track at [orderIndex] and [ms] in it without playing: the next play starts there. */
    fun placeAt(orderIndex: Int, ms: Long) {
        val step = MusicQueue.jumpTo(_state.value, orderIndex)
        if (step.openTrack == null) return
        closeHandle()
        val placed = step.state.copy(positionMs = ms.coerceAtLeast(0L), playing = false, buffering = false)
        _state.value = placed
        persist(placed)
    }

    fun seekTo(ms: Long) {
        val cur = _state.value
        val dur = cur.durationMs
        val target = if (dur != null && dur > 0L) ms.coerceIn(0L, dur) else ms.coerceAtLeast(0L)
        val next = cur.copy(positionMs = target, updatedAt = System.currentTimeMillis())
        _state.value = next
        persist(next, notifyRemote = false)
        val h = handle
        if (h != 0L) {
            runCatching { NativePlayer.seek(h, target) }
        } else {
            pendingSeekMs = target
        }
    }

    fun toggleShuffle() {
        val next = MusicQueue.toggleShuffle(_state.value)
        _state.value = next
        persist(next)
        schedulePrefetchUpcoming()
    }

    fun cycleRepeat() {
        val next = MusicQueue.cycleRepeat(_state.value)
        _state.value = next
        persist(next)
        schedulePrefetchUpcoming()
        if (next.repeat != RepeatMode.One) {
            maybeRefillAutoplay()
        }
    }

    fun toggleAutoplay() {
        val next = MusicQueue.toggleAutoplay(_state.value)
        _state.value = next.copy(autoplayLoading = if (next.autoplay) next.autoplayLoading else false)
        persist(next)
        if (next.autoplay) {
            lastAutoplaySeedKey = null
            maybeRefillAutoplay()
        } else {
            autoplayJob?.cancel()
            autoplayJob = null
        }
    }

    /** Ensures infinite radio autoplay is active without toggling it off when already enabled. */
    fun ensureAutoplayEnabled(refillNow: Boolean = true) {
        val cur = _state.value
        val next = if (cur.autoplay) cur else cur.copy(autoplay = true, updatedAt = System.currentTimeMillis())
        if (!cur.autoplay) {
            _state.value = next
            persist(next)
        }
        if (refillNow && next.hasQueue) {
            lastAutoplaySeedKey = null
            maybeRefillAutoplay(force = true)
        }
    }

    fun removeFromQueue(orderIndex: Int) {
        val step = MusicQueue.removeFromQueue(_state.value, orderIndex)
        _state.value = step.state
        persist(step.state)
        when {
            step.reachedEnd -> {
                closeHandle()
                onPlaybackActiveChanged(false)
            }
            step.openTrack != null -> {
                openAndPlay(step.openTrack, seekMs = 0L)
                schedulePrefetchUpcoming()
                maybeRefillAutoplay()
            }
            else -> {
                schedulePrefetchUpcoming()
                maybeRefillAutoplay()
            }
        }
    }

    fun clearAudioCache(): Long {
        val current = _state.value.currentTrack
        val keepKey = current?.let { AudioStreamCache.cacheKeyFor(it) }?.takeIf { it.isNotBlank() }
        return audioCache.clearUnpinned(keepKey = keepKey)
    }

    fun clearUpNext() {
        autoplayJob?.cancel()
        autoplayJob = null
        prefetchJob?.cancel()
        prefetchJob = null
        lastPrefetchSignature = ""
        val next = MusicQueue.clearUpNext(_state.value).copy(autoplayLoading = false)
        _state.value = next
        persist(next)
    }

    /**
     * Removes unplayed upcoming tracks by [normalizedArtist] (used when the user quick-skips or
     * dislikes an artist during Global Radio) and triggers a background refill when needed.
     */
    fun pruneArtistFromUpNext(normalizedArtist: String) {
        if (normalizedArtist.isEmpty()) return
        val cur = _state.value
        if (!cur.hasQueue || cur.upNextCount <= 0) return
        val head = cur.order.take(cur.index + 1)
        val tail = cur.order.drop(cur.index + 1).filter { idx ->
            val item = cur.queue.getOrNull(idx) ?: return@filter false
            val itemNorm = fold(ExternalDiscoveryApi.extractPrimaryArtist(item.artist).ifBlank { item.artist })
            itemNorm != normalizedArtist
        }
        if (tail.size == cur.upNextCount) return
        val nextState = cur.copy(order = head + tail, updatedAt = System.currentTimeMillis())
        _state.value = nextState
        persist(nextState)
        schedulePrefetchUpcoming()
        maybeRefillAutoplay()
    }

    /**
     * Merges late-arriving radio tracks into Up Next only if the user is still listening to
     * [expectedSourceLabel]. Safe to call from background discovery jobs.
     */
    fun mergeRadioTracksIntoUpNext(
        tracks: List<TrackItem>,
        expectedSourceLabel: String = GLOBAL_RADIO_SOURCE_LABEL,
    ) {
        if (tracks.isEmpty()) return
        val cur = _state.value
        if (!cur.hasQueue || cur.sourceLabel != expectedSourceLabel) return
        val merged = MusicQueue.mergeIntoUpNext(cur, tracks)
        if (merged == cur) return
        _state.value = merged
        persist(merged)
        schedulePrefetchUpcoming()
    }

    /**
     * Resolves a castable stream URL for [track]. Library P2P tracks return "" so the cast engine
     * sends their `peartube://watch/...` URI; external/cached tracks return a loopback or HTTPS URL
     * that the cast stream relay exposes to the TV receiver.
     */
    suspend fun resolveCastStreamUrl(track: TrackItem): String {
        if (!track.isExternalStream) return ""
        val cachedLocalFile = withContext(Dispatchers.IO) {
            audioCache.getCachedFile(AudioStreamCache.cacheKeyFor(track))
        }
        if (cachedLocalFile != null) {
            return withContext(Dispatchers.IO) {
                LocalStreamProxy.registerFile(cachedLocalFile)
            }
        }
        var rawUrl = track.entry.streamUrl.trim()
        var userAgent = track.streamUserAgent
        var contentLength = if (track.streamContentType.isNotBlank()) track.streamContentLength else -1L
        var contentType = track.streamContentType.ifBlank { "audio/mp4" }
        if (rawUrl.isBlank()) {
            val fresh = withContext(Dispatchers.IO) {
                runCatching {
                    ExternalDiscoveryApi.resolveBestAudioStreamOutcome(
                        videoId = track.externalVideoId,
                        artist = track.artist,
                        title = track.title,
                    ).stream
                }.getOrNull()
            }
            if (fresh != null) {
                if (fresh.isHls) {
                    val hlsFile = withContext(Dispatchers.IO) {
                        audioCache.prefetchHlsAudio(AudioStreamCache.cacheKeyFor(track), fresh.streamUrl, fresh.userAgent)
                    }
                    if (hlsFile != null) {
                        return withContext(Dispatchers.IO) {
                            LocalStreamProxy.registerFile(hlsFile, fresh.contentType)
                        }
                    }
                    return ""
                }
                rawUrl = fresh.streamUrl.trim()
                userAgent = fresh.userAgent
                contentLength = fresh.contentLength
                contentType = fresh.contentType
            }
        }
        if (rawUrl.isBlank()) return ""
        return if (rawUrl.startsWith("https://", ignoreCase = true) && userAgent.isNotBlank()) {
            withContext(Dispatchers.IO) {
                LocalStreamProxy.register(rawUrl, userAgent, contentLength, contentType)
            }
        } else {
            rawUrl
        }
    }

    /** Rule 3: Music waits for a video. Pauses audio, retains track, position, and queue. */
    fun pauseForVideo() {
        val cur = _state.value
        if (!cur.hasQueue) return
        val wasActive = cur.playing || handle != 0L || openJob?.isActive == true
        if (!wasActive && cur.pausedForVideo) return
        openJob?.cancel()
        openJob = null
        val h = handle
        if (h != 0L) {
            runCatching { NativePlayer.pause(h) }
        }
        pollJob?.cancel()
        pollJob = null
        // Close the native handle so the video player owns audio cleanly, while keeping track & position.
        closeHandle()
        val waiting = MusicQueue.pauseForVideo(cur)
        _state.value = waiting
        persist(waiting)
        onPlaybackActiveChanged(false)
    }

    /**
     * The vault locks: a private song stops here, before the engine cuts its bytes. Otherwise the player reports an
     * error, and the queue moves on or keeps a player that never reads again. Track, queue and position stay, and
     * the next Play opens the song anew. Other music plays on.
     */
    fun onVaultLock() {
        provingAfterLock = true
        seenAfterLock.clear()
        if (_state.value.currentTrack?.needsVault == true) parkForVault()
    }

    private fun parkForVault() {
        val cur = _state.value
        if (!cur.playing && !cur.buffering && handle == 0L) return
        openJob?.cancel()
        openJob = null
        closeHandle()
        val parked = cur.copy(
            positionMs = pendingSeekMs ?: cur.positionMs,
            playing = false,
            buffering = false,
            error = null,
            updatedAt = if (cur.playing) System.currentTimeMillis() else cur.updatedAt,
        )
        pendingSeekMs = null
        _state.value = parked
        persist(parked, notifyRemote = false)
        onPlaybackActiveChanged(false)
    }

    /**
     * Queued songs that a list after an unlock lacks but may still bring. The engine does not say when its list is
     * complete, and time proves nothing. So a song counts as deleted only when a list since the unlock had it or the
     * user removed it; any other stays queued, and Play tells why it cannot open.
     */
    private fun keptWhileLoading(queue: List<TrackItem>, entries: List<Entry>): List<Entry> {
        if (!provingAfterLock) return emptyList()
        entries.mapTo(seenAfterLock) { it.key }
        return queue.filter { !it.isExternalStream && it.key !in seenAfterLock }.map { it.entry }
    }

    /** The reason to show when [track] does not open: [failure], unless no list since the unlock had the song. */
    private fun openFailure(track: TrackItem, failure: String): String =
        if (provingAfterLock && !track.isExternalStream && track.key !in seenAfterLock) {
            "This song is not in your library right now. It may still be loading, or it was removed."
        } else {
            failure
        }

    /** The user removed [key] from the library: the next list without it drops it from the queue. */
    fun onEntryRemoved(key: String) {
        seenAfterLock += key
    }

    fun stopMusic() {
        pendingRemoteState = null
        openJob?.cancel()
        openJob = null
        autoplayJob?.cancel()
        autoplayJob = null
        prefetchJob?.cancel()
        prefetchJob = null
        lastPrefetchSignature = ""
        updatePinnedCacheKeys(emptySet())
        lastAutoplaySeedKey = null
        closeHandle()
        val stopped = MusicQueue.stop(_state.value).copy(autoplayLoading = false)
        _state.value = stopped
        persist(stopped)
        onPlaybackActiveChanged(false)
    }

    /** Updates entry metadata/streamUrls when fresh catalog entries arrive from the worker. */
    fun refreshEntries(entries: List<Entry>) {
        val pending = pendingRemoteState
        if (pending != null && entries.isNotEmpty()) {
            if (_state.value.playing || pending.updatedAt <= _state.value.updatedAt) {
                pendingRemoteState = null
            } else {
                applyRemoteState(pending, entries)
            }
        }
        val cur = _state.value
        if (cur.queue.isEmpty() || entries.isEmpty()) return
        val byKey = entries.associateBy { it.key }
        val byIdHash = entries
            .filter { it.id.isNotBlank() && it.sha256.isNotBlank() }
            .associateBy { "${it.id}|${it.sha256}" }
        var changed = false
        val updatedQueue = cur.queue.map { item ->
            if (item.isExternalStream) return@map item
            val fresh = byKey[item.key]
                ?: if (item.entry.id.isNotBlank() && item.entry.sha256.isNotBlank()) {
                    byIdHash["${item.entry.id}|${item.entry.sha256}"]
                } else {
                    null
                }
            if (fresh != null && fresh != item.entry) {
                changed = true
                item.copy(entry = fresh)
            } else {
                item
            }
        }
        val updated = if (changed) withFreshReason(cur, cur.copy(queue = updatedQueue)) else cur
        // A locked vault's list proves nothing about what was deleted.
        val reconciled = if (vaultLocked()) {
            updated
        } else {
            MusicQueue.reconcileWithEntries(updated, entries + keptWhileLoading(updated.queue, entries))
        }
        if (reconciled != cur) {
            val currentRemoved = reconciled.currentTrack?.key != updated.currentTrack?.key
            val queueChanged = reconciled != updated || updated.queue.map { it.key } != cur.queue.map { it.key }
            _state.value = reconciled
            if (queueChanged) persist(reconciled, notifyRemote = false)
            if (currentRemoved) {
                closeHandle()
                onPlaybackActiveChanged(false)
            }
        }
    }

    /** [after], where the text about the failed song says what its fresh entry says. */
    private fun withFreshReason(before: MusicState, after: MusicState): MusicState {
        val why = whyItFailed ?: return after
        val old = before.currentTrack?.entry ?: return after
        val fresh = after.currentTrack?.entry ?: return after
        return if (before.error == why(old)) after.copy(error = why(fresh)) else after
    }

    /** Enriches a queued streaming track with resolved album, artist, artUrl, or track number. */
    fun updateTrackMetadata(
        trackKey: String,
        album: String? = null,
        artist: String? = null,
        artUrl: String? = null,
        albumBrowseId: String? = null,
        trackNumber: Int? = null,
    ) {
        val cur = _state.value
        if (cur.queue.isEmpty()) return
        var changed = false
        val updated = cur.queue.map { item ->
            if (item.key != trackKey) {
                item
            } else {
                val nextAlbum = album?.trim()?.takeIf { it.isNotBlank() } ?: item.album
                val nextArtist = artist?.trim()?.takeIf { it.isNotBlank() } ?: item.artist
                val nextArt = artUrl?.trim()?.takeIf { it.isNotBlank() } ?: item.artUrl
                val nextBrowseId = albumBrowseId?.trim()?.takeIf { it.isNotBlank() } ?: item.albumBrowseId
                val nextTrack = trackNumber?.takeIf { it > 0 } ?: item.track
                val nextTrackNo = if (nextTrack != null && item.trackNo.isBlank()) {
                    nextTrack.toString().padStart(2, '0')
                } else {
                    item.trackNo
                }
                if (nextAlbum != item.album ||
                    nextArtist != item.artist ||
                    nextArt != item.artUrl ||
                    nextBrowseId != item.albumBrowseId ||
                    nextTrack != item.track
                ) {
                    changed = true
                    item.copy(
                        album = nextAlbum,
                        artist = nextArtist,
                        artUrl = nextArt,
                        albumBrowseId = nextBrowseId,
                        track = nextTrack,
                        trackNo = nextTrackNo,
                    )
                } else {
                    item
                }
            }
        }
        if (changed) {
            val nextState = cur.copy(queue = updated, updatedAt = System.currentTimeMillis())
            _state.value = nextState
            persist(nextState)
        }
    }

    /** With [keepSong], the user pressed Next: the current song plays on when autoplay finds no next one either. */
    private fun maybeRefillAutoplay(
        advanceWhenReady: Boolean = false,
        force: Boolean = false,
        keepSong: Boolean = false,
    ) {
        val cur = _state.value
        if (!cur.autoplay || !cur.hasQueue) return
        if (cur.repeat == RepeatMode.One && !advanceWhenReady) return
        val refillThreshold = if (cur.sourceLabel == GLOBAL_RADIO_SOURCE_LABEL) 4 else 2
        if (!force && cur.upNextCount > refillThreshold) return
        val seed = cur.currentTrack ?: return
        if (seed.title.isBlank() && seed.artist.isBlank() && seed.externalVideoId.isBlank()) return
        if (!force && autoplayJob?.isActive == true) return
        if (!force && lastAutoplaySeedKey == seed.key && cur.upNextCount > 0) return

        autoplayJob?.cancel()
        lastAutoplaySeedKey = seed.key
        val existingIds = cur.queue.mapNotNull { it.externalVideoId.takeIf { id -> id.isNotBlank() } }.toSet()
        _state.value = _state.value.copy(autoplayLoading = true)
        autoplayJob = scope.launch {
            val fetched = try {
                fetchAutoplayTracks(seed, existingIds)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                emptyList()
            }
            withContext(Dispatchers.Main.immediate + NonCancellable) {
                val latest = _state.value
                if (!latest.hasQueue || !latest.autoplay) {
                    _state.value = latest.copy(autoplayLoading = false)
                    return@withContext
                }
                val appended = MusicQueue.appendAutoplay(latest, fetched).copy(autoplayLoading = false)
                _state.value = appended
                persist(appended)
                schedulePrefetchUpcoming()
                if (advanceWhenReady) {
                    val step = MusicQueue.next(appended, userTriggered = keepSong)
                    if (step.noneLeft && keepSong) {
                        onNotice(NONE_LEFT)
                        return@withContext
                    }
                    _state.value = step.state
                    persist(step.state)
                    if (step.openTrack != null) {
                        onStartingMusic()
                        openAndPlay(step.openTrack, seekMs = 0L)
                        schedulePrefetchUpcoming()
                        maybeRefillAutoplay()
                    } else {
                        closeHandle()
                        onPlaybackActiveChanged(false)
                    }
                }
            }
        }
    }

    private fun updatePinnedCacheKeys(next: Set<String>) {
        val toUnpin = pinnedCacheKeys - next
        val toPin = next - pinnedCacheKeys
        toUnpin.forEach(audioCache::unpin)
        toPin.forEach(audioCache::pin)
        pinnedCacheKeys = next
    }

    /**
     * Pre-resolves and caches the next 3 upcoming tracks in the queue (both external HTTPS streams
     * into [AudioStreamCache] and remote P2P library tracks via [prefetchLibraryTrack]) so manual
     * skips and auto-advance transitions start immediately — even with the Android screen locked.
     */
    private fun schedulePrefetchUpcoming(count: Int = PREFETCH_LOOKAHEAD) {
        val cur = _state.value
        if (!cur.hasQueue) return
        // Defer prefetch until the active track has finished opening so it never competes with
        // Track 0 stream resolution or initial buffering on slow mobile links.
        if (openJob?.isActive == true && openedKey != cur.currentTrack?.key) return
        val upcoming = MusicQueue.upcomingTracks(cur, count)
        val desiredPins = buildSet {
            cur.currentTrack?.takeIf { it.isExternalStream }?.let { add(AudioStreamCache.cacheKeyFor(it)) }
            upcoming.filter { it.isExternalStream }.forEach { add(AudioStreamCache.cacheKeyFor(it)) }
        }
        updatePinnedCacheKeys(desiredPins)
        val sig = upcoming.joinToString("|") { it.key }
        if (sig.isEmpty() || sig == lastPrefetchSignature) return
        lastPrefetchSignature = sig
        prefetchJob?.cancel()
        prefetchJob = scope.launch(Dispatchers.IO) {
            // Wait until the active track is settled so browsing or rapid skips never fire
            // background YouTube /player bursts.
            delay(PREFETCH_DELAY_MS)
            for (nextTrack in upcoming) {
                if (!nextTrack.isExternalStream) {
                    // The list can say more about the song than when this was planned.
                    val entry = _state.value.queue.firstOrNull { it.key == nextTrack.key }?.entry ?: continue
                    if (!isSaved(entry) && !noDeviceHasIt(entry)) runCatching { prefetchLibraryTrack(entry) }
                    continue
                }
                val cacheKey = AudioStreamCache.cacheKeyFor(nextTrack)
                if (audioCache.isCached(cacheKey)) continue
                val existingUrl = nextTrack.entry.streamUrl.trim()
                var resolvedUrl = existingUrl
                var userAgent = nextTrack.streamUserAgent
                var isHls = false
                var contentType = "audio/mp4"
                if (resolvedUrl.isBlank()) {
                    val fresh = runCatching {
                        ExternalDiscoveryApi.resolveBestAudioStreamOutcome(
                            videoId = nextTrack.externalVideoId,
                            artist = nextTrack.artist,
                            title = nextTrack.title,
                            expectedDurationSec = nextTrack.expectedDurationSec,
                        ).stream
                    }.getOrNull() ?: continue
                    resolvedUrl = fresh.streamUrl
                    userAgent = fresh.userAgent
                    isHls = fresh.isHls
                    contentType = fresh.contentType
                    val resolvedWatchUrl = fresh.watchUrl.ifBlank {
                        if (!fresh.isHls) TrackItem.remoteHttpUrlOrNull(fresh.streamUrl).orEmpty() else ""
                    }.ifBlank {
                        fresh.videoId.trim().takeIf { it.isNotEmpty() }?.let { "https://www.youtube.com/watch?v=$it" }.orEmpty()
                    }.ifBlank { nextTrack.externalSaveUrl.orEmpty() }
                    val resolvedSourceLabel = AudioStreamSource.fromId(fresh.source)?.label ?: nextTrack.externalStreamSource
                    val updatedTrack = nextTrack.copy(
                        entry = nextTrack.entry.copy(streamUrl = if (fresh.isHls) "" else fresh.streamUrl),
                        streamUserAgent = fresh.userAgent,
                        externalVideoId = fresh.videoId.ifBlank { nextTrack.externalVideoId },
                        externalSaveUrl = resolvedWatchUrl.takeIf { it.isNotBlank() },
                        externalSaveKind = if (fresh.source == AudioStreamSource.YOUTUBE.id || fresh.source == AudioStreamSource.HOME_RELAY.id) {
                            "youtube"
                        } else {
                            fresh.source
                        },
                        externalStreamSource = resolvedSourceLabel,
                    )
                    withContext(Dispatchers.Main.immediate) {
                        val latest = _state.value
                        val updatedQueue = latest.queue.map { if (it.key == nextTrack.key) updatedTrack else it }
                        if (updatedQueue != latest.queue) {
                            _state.value = latest.copy(queue = updatedQueue)
                        }
                    }
                    audioCache.saveSourceMeta(
                        cacheKey = cacheKey,
                        watchUrl = resolvedWatchUrl,
                        source = fresh.source,
                        videoId = updatedTrack.externalVideoId,
                    )
                } else {
                    val existingLink = nextTrack.copyableSourceLink().orEmpty()
                    if (existingLink.isNotEmpty()) {
                        audioCache.saveSourceMeta(
                            cacheKey = cacheKey,
                            watchUrl = existingLink,
                            source = nextTrack.externalSaveKind.orEmpty(),
                            videoId = nextTrack.externalVideoId,
                        )
                    }
                }
                if (resolvedUrl.isNotBlank()) {
                    when {
                        isHls -> audioCache.prefetchHlsAudio(cacheKey, resolvedUrl, userAgent)
                        contentType.equals("audio/mpeg", ignoreCase = true) ->
                            audioCache.prefetchParallel(cacheKey, resolvedUrl, userAgent)
                        else -> audioCache.prefetch(cacheKey, resolvedUrl, userAgent)
                    }
                }
            }
        }
    }

    /**
     * While shuffling, a library track that cannot open or play gives way to the next one. Returns false when the
     * track must show its error instead: the user tapped this very track, nothing follows, or [MAX_SHUFFLE_SKIPS]
     * tracks failed in a row (the engine or the network is down, not one track).
     */
    private fun skipFailedTrack(isUserSelectedTrack: Boolean): Boolean {
        val cur = _state.value
        if (!cur.playing || !cur.shuffle || cur.currentTrack?.isExternalStream != false) return false
        if (isUserSelectedTrack || cur.upNextCount == 0 || failedInARow >= MAX_SHUFFLE_SKIPS) {
            failedInARow = 0
            return false
        }
        // As a user's Next: Repeat one must not open the failed track again.
        val step = MusicQueue.next(cur, userTriggered = true)
        val track = step.openTrack?.takeIf { it.key != cur.currentTrack?.key } ?: return false
        failedInARow++
        _state.value = step.state
        persist(step.state)
        openAndPlay(track, seekMs = 0L)
        maybeRefillAutoplay()
        return true
    }

    private fun openAndPlay(
        track: TrackItem,
        seekMs: Long,
        autoSkipDepth: Int = 0,
        isInitialStart: Boolean = false,
        isUserSelectedTrack: Boolean = false,
    ) {
        openJob?.cancel()
        pollJob?.cancel()
        closeHandle()
        whyItFailed = null
        pendingSeekMs = seekMs.takeIf { it > 0L }
        if (track.needsVault && vaultLocked()) {
            parkForVault()
            return
        }
        onPlaybackActiveChanged(true)
        openJob = scope.launch {
            var activeTrack = track
            val soundfont = SoundFont.file(dataDir).takeIf { it.isFile }?.path
            val bridge = ActiveEngineBridge.current()?.takeIf { it.isBinaryRpc }

            if (!track.isExternalStream) {
                val resolved = runCatching { resolveStreamUrl(track.entry) }.getOrDefault(track.entry)
                val rawUrl = resolved.streamUrl.trim()
                val useIpcSource = bridge != null &&
                    isP2PMediaTarget(resolved.key, rawUrl, resolved.locked, resolved.sourceKind)
                if (!useIpcSource && rawUrl.isBlank()) {
                    ensureActive()
                    if (skipFailedTrack(isUserSelectedTrack)) return@launch
                    _state.value = _state.value.copy(
                        playing = false,
                        buffering = false,
                        error = openFailure(track, "Track stream is not available yet."),
                    )
                    onPlaybackActiveChanged(false)
                    return@launch
                }
                val playerUrl = if (useIpcSource) {
                    ""
                } else {
                    withContext(Dispatchers.IO) {
                        LocalStreamProxy.resolvePlayerUrl(rawUrl, activeTrack.streamUserAgent)
                    }
                }
                val ipcSource = if (useIpcSource) bridge?.let { IpcByteSource(it, resolved.key) } else null
                var failure: String? = null
                val opened = withContext(Dispatchers.IO + NonCancellable) {
                    try {
                        if (ipcSource != null) {
                            NativePlayer.openWithSource(
                                resolved.size.takeIf { it > 0L } ?: -1L,
                                null,
                                soundfont,
                                "auto",
                                "off",
                                false,
                                ipcSource,
                            )
                        } else {
                            NativePlayer.openWithOptions(playerUrl, soundfont, "auto", "off", false)
                        }
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        failure = "The player did not start: ${e.message ?: e}"
                        0L
                    }
                }
                val openJobActive = isActive
                withContext(Dispatchers.Main.immediate + NonCancellable) {
                    val stillCurrent = openJobActive && _state.value.currentTrack?.key == track.key && _state.value.playing
                    if (!stillCurrent) {
                        if (opened != 0L) runCatching { NativePlayer.close(opened) }
                        return@withContext
                    }
                    if (opened == 0L) {
                        if (skipFailedTrack(isUserSelectedTrack)) return@withContext
                        _state.value = _state.value.copy(
                            playing = false,
                            buffering = false,
                            error = openFailure(track, failure ?: "The player did not start."),
                        )
                        onPlaybackActiveChanged(false)
                        return@withContext
                    }
                    handle = opened
                    openedKey = track.key
                    openedSource = ipcSource?.let { it to resolved }
                    ensurePolling(opened, isUserSelectedTrack)
                    schedulePrefetchUpcoming()
                }
                return@launch
            }

            // External stream path with multi-source load balancing & automatic playback failover.
            var resolveElapsedMs = 0L
            var resolveErrorMessage: String? = null
            var resolveNetworkBlocked = false
            var openedHandle = 0L
            var openFailure: String? = null
            val failedSources = LinkedHashSet<AudioStreamSource>()

            for (attempt in 0 until MAX_SOURCE_FAILOVERS) {
                currentCoroutineContext().ensureActive()
                var resolvedSource: AudioStreamSource? = null
                var playerUrl = ""

                val cachedLocalFile = if (attempt == 0) {
                    withContext(Dispatchers.IO) {
                        audioCache.getCachedFile(AudioStreamCache.cacheKeyFor(activeTrack))
                    }
                } else {
                    null
                }

                if (cachedLocalFile != null) {
                    val cachedMeta = withContext(Dispatchers.IO) {
                        audioCache.getSourceMeta(AudioStreamCache.cacheKeyFor(activeTrack))
                    }
                    if (cachedMeta != null) {
                        val restoredUrl = cachedMeta.watchUrl.ifBlank { activeTrack.externalSaveUrl.orEmpty() }
                        val restoredVid = cachedMeta.videoId.ifBlank { activeTrack.externalVideoId }
                        val restoredKind = cachedMeta.source.ifBlank { activeTrack.externalSaveKind.orEmpty() }
                        val restoredLabel = AudioStreamSource.fromId(restoredKind)?.label ?: activeTrack.externalStreamSource
                        val enriched = activeTrack.copy(
                            externalSaveUrl = restoredUrl.takeIf { it.isNotBlank() },
                            externalVideoId = restoredVid,
                            externalSaveKind = restoredKind.takeIf { it.isNotBlank() },
                            externalStreamSource = restoredLabel,
                        )
                        if (enriched != activeTrack) {
                            activeTrack = enriched
                            withContext(Dispatchers.Main.immediate) {
                                val cur = _state.value
                                val updatedQueue = cur.queue.map { if (it.key == track.key) activeTrack else it }
                                if (updatedQueue != cur.queue) {
                                    _state.value = cur.copy(queue = updatedQueue)
                                }
                            }
                        }
                    }
                    playerUrl = withContext(Dispatchers.IO) {
                        LocalStreamProxy.registerFile(cachedLocalFile)
                    }
                } else {
                    val existingUrl = if (attempt == 0) activeTrack.entry.streamUrl.trim() else ""
                    if (existingUrl.isNotBlank()) {
                        resolvedSource = AudioStreamSource.fromId(activeTrack.externalSaveKind.orEmpty())
                            ?: AudioStreamSource.YOUTUBE
                        val seededType = activeTrack.streamContentType
                        val seededLength = if (seededType.isNotBlank()) activeTrack.streamContentLength else -1L
                        playerUrl = withContext(Dispatchers.IO) {
                            LocalStreamProxy.resolvePlayerUrl(
                                url = existingUrl,
                                userAgent = activeTrack.streamUserAgent,
                                contentLength = seededLength,
                                contentType = seededType.ifBlank { "audio/mp4" },
                            )
                        }
                    } else {
                        val resolveStartMs = System.currentTimeMillis()
                        val outcome = ExternalDiscoveryApi.resolveBestAudioStreamOutcome(
                            videoId = activeTrack.externalVideoId,
                            artist = activeTrack.artist,
                            title = activeTrack.title,
                            expectedDurationSec = activeTrack.expectedDurationSec,
                            excludeSources = failedSources,
                        )
                        resolveElapsedMs = (System.currentTimeMillis() - resolveStartMs).coerceAtLeast(0L)
                        val fresh = outcome.stream
                        if (fresh == null) {
                            resolveErrorMessage = outcome.errorMessage
                            resolveNetworkBlocked = outcome.networkBlocked
                            break
                        }
                        resolvedSource = AudioStreamSource.fromId(fresh.source)
                        val sourceLabel = AudioStreamSource.fromId(fresh.source)?.label ?: "Streaming"
                        val updatedEntry = activeTrack.entry.copy(
                            streamUrl = if (fresh.isHls) "" else fresh.streamUrl,
                            size = fresh.contentLength.takeIf { it > 0L } ?: 0L,
                        )
                        val resolvedWatchUrl = fresh.watchUrl.ifBlank {
                            if (!fresh.isHls) TrackItem.remoteHttpUrlOrNull(fresh.streamUrl).orEmpty() else ""
                        }.ifBlank {
                            fresh.videoId.trim().takeIf { it.isNotEmpty() }?.let { "https://www.youtube.com/watch?v=$it" }.orEmpty()
                        }.ifBlank { activeTrack.externalSaveUrl.orEmpty() }
                        activeTrack = activeTrack.copy(
                            entry = updatedEntry,
                            streamUserAgent = fresh.userAgent,
                            streamContentType = fresh.contentType,
                            streamContentLength = fresh.contentLength,
                            externalVideoId = fresh.videoId.ifBlank { activeTrack.externalVideoId },
                            externalSaveUrl = resolvedWatchUrl.takeIf { it.isNotBlank() },
                            externalSaveKind = fresh.source,
                            externalStreamSource = sourceLabel,
                        )
                        val metaCacheKey = AudioStreamCache.cacheKeyFor(activeTrack)
                        val metaVideoId = activeTrack.externalVideoId
                        scope.launch(Dispatchers.IO) {
                            audioCache.saveSourceMeta(
                                cacheKey = metaCacheKey,
                                watchUrl = resolvedWatchUrl,
                                source = fresh.source,
                                videoId = metaVideoId,
                            )
                        }
                        withContext(Dispatchers.Main.immediate) {
                            val cur = _state.value
                            val updatedQueue = cur.queue.map { existing ->
                                if (existing.key == track.key) {
                                    MusicQueue.mergeResolvedStreamFields(existing, activeTrack)
                                } else {
                                    existing
                                }
                            }
                            _state.value = cur.copy(
                                queue = updatedQueue,
                                durationMs = fresh.durationMs.takeIf { it > 0L } ?: cur.durationMs,
                            )
                        }
                        if (fresh.isHls) {
                            val hlsFile = withContext(Dispatchers.IO) {
                                audioCache.prefetchHlsAudio(
                                    cacheKey = AudioStreamCache.cacheKeyFor(activeTrack),
                                    playlistUrl = fresh.streamUrl,
                                    userAgent = fresh.userAgent,
                                )
                            }
                            if (hlsFile == null) {
                                if (resolvedSource != null) {
                                    failedSources.add(resolvedSource)
                                    AudioStreamBalancer.recordFailure(resolvedSource, reason = "HLS audio assembly failed")
                                }
                                continue
                            }
                            playerUrl = withContext(Dispatchers.IO) {
                                LocalStreamProxy.registerFile(hlsFile, fresh.contentType)
                            }
                        } else if (fresh.contentType.equals("audio/mpeg", ignoreCase = true)) {
                            // `oxideav-mp3` walks every frame header to EOF during open().
                            // Download in 4 parallel byte-range slices into AudioStreamCache first
                            // (~1s cold, 0ms cached) so Mp3Demuxer::open() scans local flash in ~5ms
                            // instead of stalling ~7s across serial 1 MiB HTTP chunks.
                            val cachedMp3 = withContext(Dispatchers.IO) {
                                audioCache.prefetchParallel(
                                    cacheKey = AudioStreamCache.cacheKeyFor(activeTrack),
                                    url = fresh.streamUrl,
                                    userAgent = fresh.userAgent,
                                )
                            }
                            playerUrl = withContext(Dispatchers.IO) {
                                if (cachedMp3 != null) {
                                    LocalStreamProxy.registerFile(cachedMp3, fresh.contentType)
                                } else {
                                    LocalStreamProxy.resolvePlayerUrl(
                                        url = fresh.streamUrl,
                                        userAgent = fresh.userAgent,
                                        contentLength = fresh.contentLength,
                                        contentType = fresh.contentType,
                                    )
                                }
                            }
                        } else {
                            playerUrl = withContext(Dispatchers.IO) {
                                LocalStreamProxy.resolvePlayerUrl(
                                    url = fresh.streamUrl,
                                    userAgent = fresh.userAgent,
                                    contentLength = fresh.contentLength,
                                    contentType = fresh.contentType,
                                )
                            }
                        }
                    }
                }

                if (playerUrl.isBlank()) {
                    if (resolvedSource != null) failedSources.add(resolvedSource)
                    continue
                }

                var attemptFailure: String? = null
                val candidateHandle = withContext(Dispatchers.IO + NonCancellable) {
                    try {
                        NativePlayer.openWithOptions(playerUrl, soundfont, "auto", "off", false)
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        attemptFailure = e.message ?: e.toString()
                        0L
                    }
                }
                if (candidateHandle != 0L) {
                    openedHandle = candidateHandle
                    if (resolvedSource != null) {
                        AudioStreamBalancer.recordSuccess(resolvedSource)
                    }
                    break
                }

                // Playback open failed (e.g. CDN returned 403/502 on HTTP HEAD): mark this source
                // degraded and seamlessly fail over to the next healthy audio provider.
                openFailure = attemptFailure
                if (resolvedSource != null) {
                    failedSources.add(resolvedSource)
                    AudioStreamBalancer.recordFailure(resolvedSource, reason = attemptFailure ?: "open failed")
                } else {
                    break
                }
            }

            val openJobActive = isActive
            withContext(Dispatchers.Main.immediate + NonCancellable) {
                val stillCurrent = openJobActive && _state.value.currentTrack?.key == track.key && _state.value.playing
                if (!stillCurrent) {
                    if (openedHandle != 0L) runCatching { NativePlayer.close(openedHandle) }
                    return@withContext
                }
                if (openedHandle == 0L) {
                    if (!resolveNetworkBlocked && ExternalStreamRetryPolicy.shouldAutoSkip(
                            isExternalStream = activeTrack.isExternalStream,
                            autoSkipDepth = autoSkipDepth,
                            upNextCount = _state.value.upNextCount,
                            resolveElapsedMs = resolveElapsedMs,
                            isInitialStart = isInitialStart,
                            isUserSelectedTrack = isUserSelectedTrack,
                        )
                    ) {
                        val step = MusicQueue.next(_state.value, userTriggered = false)
                        _state.value = step.state
                        persist(step.state)
                        if (step.openTrack != null) {
                            openAndPlay(
                                track = step.openTrack,
                                seekMs = 0L,
                                autoSkipDepth = autoSkipDepth + 1,
                                isInitialStart = isInitialStart,
                                isUserSelectedTrack = isUserSelectedTrack,
                            )
                            return@withContext
                        }
                    }
                    val friendlyError = when {
                        !resolveErrorMessage.isNullOrBlank() -> resolveErrorMessage
                        openFailure != null && openFailure.contains("HTTP HEAD", ignoreCase = true) ->
                            "Stream source rejected playback right now — try Find Lossless on Soulseek."
                        !openFailure.isNullOrBlank() ->
                            "Could not play this track right now — try Find Lossless on Soulseek."
                        else ->
                            "Track stream is not available right now — try Find Lossless on Soulseek."
                    }
                    _state.value = _state.value.copy(
                        playing = false,
                        buffering = false,
                        error = friendlyError,
                    )
                    onPlaybackActiveChanged(false)
                    return@withContext
                }
                handle = openedHandle
                openedKey = track.key
                ensurePolling(openedHandle)
                schedulePrefetchUpcoming()
            }
        }
    }

    private fun ensurePolling(h: Long, isUserSelectedTrack: Boolean = false) {
        pollJob?.cancel()
        pollJob = scope.launch {
            while (handle == h && h != 0L) {
                val ps = runCatching { PlayerState.parse(NativePlayer.state(h)) }.getOrNull()
                if (ps != null) {
                    val seek = pendingSeekMs
                    if (seek != null && ps.durationMs != null && ps.durationMs > 0L) {
                        pendingSeekMs = null
                        runCatching { NativePlayer.seek(h, seek.coerceAtMost(ps.durationMs)) }
                    }
                    val activeAudioCodec = ps.tracks
                        .firstOrNull { t -> t.kind == "audio" && (ps.audio == null || t.stream == ps.audio) }
                        ?.codec
                        ?.trim()
                        ?.takeIf { it.isNotEmpty() }
                    val activeAudioOutput = ps.audioOutput?.trim()?.takeIf { it.isNotEmpty() }
                    val cur = _state.value
                    if (ps.ended) {
                        cur.currentTrack?.let { onTrackFeedback(it, TrackFeedbackKind.Completed) }
                        val step = MusicQueue.next(cur, userTriggered = false)
                        if (step.openTrack != null) {
                            // Transition directly into playing+buffering for the next track so the
                            // foreground service wake lock and worklet stay continuously held across
                            // screen-locked track changes.
                            _state.value = step.state
                            persist(step.state)
                            openAndPlay(step.openTrack, seekMs = 0L)
                            schedulePrefetchUpcoming()
                            maybeRefillAutoplay()
                        } else if (cur.autoplay && cur.hasQueue) {
                            _state.value = cur.copy(buffering = true, updatedAt = System.currentTimeMillis())
                            maybeRefillAutoplay(advanceWhenReady = true, force = true)
                        } else {
                            _state.value = step.state
                            persist(step.state)
                            closeHandle()
                            onPlaybackActiveChanged(false)
                        }
                        break
                    }
                    // The player itself retries a failing read for up to a minute and shows only "buffering" meanwhile.
                    val readFailure = openedSource?.first?.failure
                    val gaveUp = ps.error == null && ps.playing && ps.buffering &&
                        readFailure != null && readFailure.waitedMs() >= SONG_WAIT_MS
                    if (ps.error == null && !gaveUp) {
                        if (ps.positionMs > 0L) {
                            failedInARow = 0
                            // A song that is partly here can start with no device at all: only the engine's list shows
                            // whether bytes arrive. Ask at the start and every 5 s while the song has its mark.
                            if (ps.playing && (cur.positionMs == 0L || persistCounter % 20 == 0) &&
                                cur.currentTrack?.let { !it.isExternalStream && noDeviceHasIt(it.entry) } == true
                            ) {
                                refreshLibrary()
                            }
                        }
                    } else {
                        // The lookup of this try can have its answer by now, and the engine does not announce it.
                        if (cur.error == null && readFailure?.timedOut == true) refreshLibrary()
                        if (cur.error == null && skipFailedTrack(isUserSelectedTrack)) break
                    }
                    val updated = cur.copy(
                        positionMs = ps.positionMs,
                        durationMs = ps.durationMs ?: cur.durationMs,
                        playing = ps.playing && !gaveUp,
                        buffering = ps.buffering && ps.error == null && !gaveUp,
                        // A failing read names why from the song and its own entry; the player's own error keeps the
                        // screen's text for the track that failed.
                        error = when {
                            readFailure != null && (gaveUp || ps.error != null) ->
                                openedSource?.let { (_, entry) ->
                                    val wasOnline = online()
                                    val why = { e: Entry -> songFailureText(readFailure, e, wasOnline) }
                                    whyItFailed = why
                                    // The queue holds what the engine's last list said about the song.
                                    why(cur.queue.firstOrNull { it.key == entry.key }?.entry ?: entry)
                                }
                            ps.error != null ->
                                ps.error?.let(LocalStreamProxy::playbackError)
                                    ?.let { reason -> cur.currentTrack?.let { openFailure(it, reason) } ?: reason }
                            else -> null
                        },
                        audioCodec = activeAudioCodec ?: cur.audioCodec,
                        audioOutput = activeAudioOutput ?: cur.audioOutput,
                    )
                    _state.value = updated
                    if (gaveUp) {
                        closeHandle()
                        onPlaybackActiveChanged(false)
                        break
                    }
                    if (++persistCounter % 20 == 0) persist(updated)
                    if (!ps.playing && !ps.buffering) {
                        // Stay attached while paused so togglePlayPause is instant, just poll slower.
                        delay(500)
                        continue
                    }
                }
                delay(250)
            }
        }
    }

    private fun closeHandle() {
        pollJob?.cancel()
        pollJob = null
        val h = handle
        handle = 0L
        openedKey = null
        openedSource = null
        if (h != 0L) {
            scope.launch(Dispatchers.IO) {
                runCatching { NativePlayer.close(h) }
            }
        }
    }

    companion object {
        /** How long a library song may load while its reads fail before the player stops and says why. */
        private const val SONG_WAIT_MS = 30_000L
        private const val PREFETCH_LOOKAHEAD = 1
        private const val PREFETCH_DELAY_MS = 4_000L

        private const val MAX_SOURCE_FAILOVERS = 3
        private const val MAX_SHUFFLE_SKIPS = 5
    }
}
