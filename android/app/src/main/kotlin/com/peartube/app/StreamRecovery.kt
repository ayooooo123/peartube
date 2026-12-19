package com.peartube.app

import java.util.Locale

const val MAX_STREAM_CONNECTION_RETRIES = 2
const val MAX_UPSTREAM_REJECTION_RETRIES = 1
const val MAX_STREAM_FALLBACK_CANDIDATES = 3
const val BUFFERING_STALL_MIN_EPISODE_MS = 1_500L
const val BUFFERING_STALL_WINDOW_MS = 60_000L
const val BUFFERING_STALL_MAX_REBUFFERS = 3
const val BUFFERING_STALL_SUSTAINED_MS = 12_000L
const val BUFFERING_STALL_STARTUP_MS = 18_000L
const val BUFFERING_STALL_SEEK_GRACE_MS = 8_000L
const val DISCOVER_BUFFERING_STALL_SUSTAINED_MS = 45_000L
const val DISCOVER_BUFFERING_STALL_STARTUP_MS = 45_000L
const val DISCOVER_BUFFERING_STALL_SEEK_GRACE_MS = 25_000L
private const val BUFFERING_STALL_JUMP_DETECT_MS = 4_000L

/** How long a BitTorrent stream waits for its first piece before it says no peer sent it. */
const val BITTORRENT_START_WAIT_MS = 5 * 60_000L
private const val NO_TORRENT_PEERS_HINT = "no bittorrent peer"

/**
 * Single-source Discover streams (YouTube virtual WebM / Rumble HLS-TS) have no faster alternate
 * mirror to migrate to, so tolerate normal VPN/CDN buffering pauses and far seeks instead of
 * tearing down an active player in a reconnect loop.
 */
fun discoverBufferingStallTracker(): BufferingStallTracker = BufferingStallTracker(
    maxRebuffersInWindow = Int.MAX_VALUE,
    sustainedStallMs = DISCOVER_BUFFERING_STALL_SUSTAINED_MS,
    startupStallMs = DISCOVER_BUFFERING_STALL_STARTUP_MS,
    seekGraceMs = DISCOVER_BUFFERING_STALL_SEEK_GRACE_MS,
)

enum class PlaybackFailureKind {
    Connection,
    MediaFormat,
    BufferingStall,
    /** A torrent waited its whole start budget and no peer sent a piece: opening it again cannot help. */
    NoPeers,
    Unknown,
}

// All external providers can use the same loopback URL. Only torrents wait for peers.
internal val Entry.isBitTorrentStream: Boolean
    get() = sourceKind == "external" && source.equals("bittorrent", ignoreCase = true)

/** What a BitTorrent stream does before its first frame. */
sealed class TorrentStartStep {
    /** Keep the player open and show [label]. */
    data class Wait(val label: String) : TorrentStartStep()

    /** The player gave up on a late first piece: open the same stream again at once, still showing [label]. */
    data class Reopen(val label: String) : TorrentStartStep()

    /** Stop waiting and show [reason]; recovery may switch sources but does not reconnect this torrent. */
    data class GiveUp(val reason: String) : TorrentStartStep()
}

private fun formatWaited(ms: Long): String {
    val s = (ms / 1_000L).coerceAtLeast(0L)
    return "%d:%02d".format(Locale.ROOT, s / 60L, s % 60L)
}

/**
 * The player's read timeouts (10 s a read, 30 s of retries) are shorter than a phone can take to find
 * BitTorrent peers. A timeout before the first frame means the first piece is late, not that the
 * stream broke: reopening at once keeps a reader on the torrent, so the engine does not pause it and
 * drop the peers it found, and the screen keeps one "Finding peers" wait instead of a reconnect loop.
 */
fun torrentStartStep(
    playerError: String?,
    waitedMs: Long,
    capMs: Long = BITTORRENT_START_WAIT_MS,
): TorrentStartStep {
    if (waitedMs >= capMs) {
        return TorrentStartStep.GiveUp("No BitTorrent peer sent this video in ${capMs / 60_000L} min.")
    }
    val label = "Finding BitTorrent peers… ${formatWaited(waitedMs)}"
    val raw = playerError?.trim().orEmpty()
    if (raw.isEmpty()) return TorrentStartStep.Wait(label)
    val err = raw.lowercase(Locale.ROOT)
    if (err.contains("timed out") || err.contains("timeout")) return TorrentStartStep.Reopen(label)
    return TorrentStartStep.GiveUp(raw)
}

sealed class StreamRecoveryAction {
    data class RetryCurrent(
        val attempt: Int,
        val maxAttempts: Int,
        val delayMs: Long,
    ) : StreamRecoveryAction()

    data class FallbackCandidate(
        val candidate: ExternalCandidate,
        val fallbackIndex: Int,
        val maxFallbacks: Int,
    ) : StreamRecoveryAction()

    data object FetchMoreCandidates : StreamRecoveryAction()

    data object Exhausted : StreamRecoveryAction()
}

fun connectionRetryDelayMs(attemptIndex: Int): Long = when {
    attemptIndex <= 0 -> 1_200L
    attemptIndex == 1 -> 2_500L
    else -> 3_500L
}

private val HTTP_BAD_REQUEST_PATTERN = Regex(
    """\b(?:http(?:/\d+(?:\.\d+)?)?|status)\s*[:=]?\s*400\b""",
)

/**
 * True when the visible playback error is an upstream HTTP 400 rejection (e.g. a debrid CDN
 * refusing a stale resolved link with `status 400 Bad Request`). Retrying the same link is
 * pointless, so recovery refreshes the link at most once before moving to another source.
 */
fun isUpstreamBadRequestFailure(error: String?): Boolean {
    val text = error?.trim()?.lowercase(Locale.ROOT).orEmpty()
    if (text.isEmpty()) return false
    return HTTP_BAD_REQUEST_PATTERN.containsMatchIn(text)
}

/** True only when refreshing the resolved link produced a different, non-blank URL worth trying. */
fun refreshedStreamUrlChanged(currentUrl: String?, refreshedUrl: String?): Boolean {
    val fresh = refreshedUrl?.trim().orEmpty()
    if (fresh.isEmpty()) return false
    return fresh != currentUrl?.trim().orEmpty()
}

/**
 * Decide whether the bounded HTTP 400 retry should use the refreshed result. A changed URL is
 * always worth one try. A proxy-only provider keeps the same loopback stream URL even after the
 * server rotates the upstream link, so a successful refresh also earns the single retry; when
 * neither changed, skip retrying the rejected URL.
 */
fun shouldRetryRefreshedStreamUrl(
    currentUrl: String?,
    refreshedUrl: String?,
    refreshSucceeded: Boolean,
): Boolean = refreshedStreamUrlChanged(currentUrl, refreshedUrl) || refreshSucceeded

fun streamRecoveryExhaustedMessage(
    error: String?,
    isExternal: Boolean,
    fallbackAttempt: Int,
    isBufferingStall: Boolean = false,
): String {
    if (isBufferingStall) return "No faster alternate source available; continuing current stream."
    val reason = when {
        isUpstreamBadRequestFailure(error) -> "provider rejected the request (HTTP 400)"
        classifyPlaybackError(error) == PlaybackFailureKind.MediaFormat -> "unsupported or corrupt media format"
        else -> "stream connection failed"
    }
    val alternates = fallbackAttempt.coerceAtLeast(0)
    return when {
        isExternal && alternates > 0 -> "All $alternates alternate source${if (alternates == 1) "" else "s"} failed ($reason)."
        isExternal -> "Stream failed ($reason) and no alternate source was available."
        else -> "Playback failed ($reason)."
    }
}

private val CONNECTION_ERROR_HINTS = listOf(
    "http ",
    "http/",
    "https",
    "status 4",
    "status 5",
    "body truncated",
    "unexpected eof",
    "if-range",
    "content-range",
    "content-length",
    "io error",
    "timed out",
    "timeout",
    "connection",
    "broken pipe",
    "reset by peer",
    "refused",
    "unreachable",
    "network",
    "socket",
    "dns",
    "tls",
    "ssl",
    "stream session expired",
    "failed to open source",
    "waiting for peers",
    "upstream",
    "torbox",
    "debrid",
    "not cached",
)

private val FORMAT_ERROR_HINTS = listOf(
    "failed to open demuxer",
    "demuxer panicked",
    "unsupported",
    "corrupt",
    "invalid data",
    "no playable",
    "unknown container",
    "codec",
)

private val BUFFERING_STALL_HINTS = listOf(
    "repeated buffering",
    "buffering stall",
    "playback stalled",
    "stream stalled",
)

fun classifyPlaybackError(error: String?): PlaybackFailureKind {
    val text = error?.trim()?.lowercase(Locale.ROOT).orEmpty()
    if (text.isEmpty()) return PlaybackFailureKind.Unknown
    if (text.contains(NO_TORRENT_PEERS_HINT)) return PlaybackFailureKind.NoPeers
    if (BUFFERING_STALL_HINTS.any { text.contains(it) }) {
        return PlaybackFailureKind.BufferingStall
    }
    if (CONNECTION_ERROR_HINTS.any { text.contains(it) }) {
        return PlaybackFailureKind.Connection
    }
    if (FORMAT_ERROR_HINTS.any { text.contains(it) }) {
        return PlaybackFailureKind.MediaFormat
    }
    if (text.contains("demux error")) {
        return PlaybackFailureKind.Connection
    }
    return PlaybackFailureKind.Unknown
}

/**
 * Tracks continuous and repeated buffering stalls on an active playback session so slow or
 * throttled debrid edges (which never emit a hard socket error) automatically trigger stream
 * migration without false-triggering during pause or seeks.
 */
class BufferingStallTracker(
    private val minEpisodeMs: Long = BUFFERING_STALL_MIN_EPISODE_MS,
    private val rollingWindowMs: Long = BUFFERING_STALL_WINDOW_MS,
    private val maxRebuffersInWindow: Int = BUFFERING_STALL_MAX_REBUFFERS,
    private val sustainedStallMs: Long = BUFFERING_STALL_SUSTAINED_MS,
    private val startupStallMs: Long = BUFFERING_STALL_STARTUP_MS,
    private val seekGraceMs: Long = BUFFERING_STALL_SEEK_GRACE_MS,
) {
    private var hasPlayed = false
    private var lastPositionMs = 0L
    private var seekGraceUntilMs = 0L
    private var bufferingSinceMs = 0L
    private var currentEpisodeCounted = false
    private var triggered = false
    private val recentRebufferTimestamps = ArrayDeque<Long>()

    fun reset() {
        hasPlayed = false
        lastPositionMs = 0L
        seekGraceUntilMs = 0L
        bufferingSinceMs = 0L
        currentEpisodeCounted = false
        triggered = false
        recentRebufferTimestamps.clear()
    }

    fun notifySeek(nowMs: Long) {
        seekGraceUntilMs = maxOf(seekGraceUntilMs, nowMs + seekGraceMs)
        bufferingSinceMs = 0L
        currentEpisodeCounted = false
    }

    fun onSample(
        nowMs: Long,
        buffering: Boolean,
        positionMs: Long,
        paused: Boolean,
        seeking: Boolean,
        ended: Boolean,
    ): String? {
        if (triggered || ended) return null

        val safePos = positionMs.coerceAtLeast(0L)
        if (hasPlayed && kotlin.math.abs(safePos - lastPositionMs) > BUFFERING_STALL_JUMP_DETECT_MS) {
            notifySeek(nowMs)
        }
        lastPositionMs = safePos

        if (seeking) {
            notifySeek(nowMs)
            return null
        }
        if (paused) {
            bufferingSinceMs = 0L
            currentEpisodeCounted = false
            return null
        }
        if (!buffering) {
            if (safePos > 0L) {
                hasPlayed = true
            }
            bufferingSinceMs = 0L
            currentEpisodeCounted = false
            return null
        }

        if (nowMs < seekGraceUntilMs) {
            bufferingSinceMs = 0L
            currentEpisodeCounted = false
            return null
        }

        if (bufferingSinceMs == 0L) {
            bufferingSinceMs = nowMs
            currentEpisodeCounted = false
        }
        val elapsedMs = (nowMs - bufferingSinceMs).coerceAtLeast(0L)

        if (hasPlayed && !currentEpisodeCounted && elapsedMs >= minEpisodeMs) {
            currentEpisodeCounted = true
            recentRebufferTimestamps.addLast(nowMs)
            while (recentRebufferTimestamps.isNotEmpty() && nowMs - recentRebufferTimestamps.first() > rollingWindowMs) {
                recentRebufferTimestamps.removeFirst()
            }
            if (recentRebufferTimestamps.size >= maxRebuffersInWindow) {
                triggered = true
                return "Repeated buffering stall (${recentRebufferTimestamps.size} stalls in ${rollingWindowMs / 1_000L}s)"
            }
        }

        val thresholdMs = if (hasPlayed) sustainedStallMs else startupStallMs
        if (elapsedMs >= thresholdMs) {
            triggered = true
            return if (hasPlayed) {
                "Playback stalled while buffering (${elapsedMs / 1_000L}s)"
            } else {
                "Stream stalled waiting to start (${elapsedMs / 1_000L}s)"
            }
        }
        return null
    }
}

private fun candidateUsesDifferentProvider(
    cand: ExternalCandidate,
    avoidProvider: String,
): Boolean {
    val avoid = avoidProvider.trim().lowercase(Locale.ROOT)
    if (avoid.isEmpty()) return false
    if (cand.kind.equals("nzb", ignoreCase = true) && avoid != "usenet" && avoid != "nntp") {
        return true
    }
    if (cand.isP2pMagnet && avoid != "torrent" && avoid != "peartube") {
        return true
    }
    val cached = cand.cachedProviders
        .map { it.trim().lowercase(Locale.ROOT) }
        .filter { it.isNotEmpty() }
    if (cached.any { it != avoid }) {
        return true
    }
    val pt = cand.providerType.trim().lowercase(Locale.ROOT)
    return pt.isNotEmpty() && pt != avoid
}

fun nextUntriedFallbackCandidate(
    candidates: List<ExternalCandidate>,
    triedCandidateIds: Set<String>,
    preferAvoidProvider: String = "",
    preferSmallerThanBytes: Long = 0L,
): ExternalCandidate? {
    val eligible = candidates.filter { cand ->
        !cand.rejected && cand.id.isNotBlank() && cand.id !in triedCandidateIds
    }
    if (eligible.isEmpty()) return null

    val avoid = preferAvoidProvider.trim().lowercase(Locale.ROOT)
    if (avoid.isEmpty() && preferSmallerThanBytes <= 0L) {
        return eligible.first()
    }

    if (avoid.isNotEmpty()) {
        val diffProvider = eligible.filter { candidateUsesDifferentProvider(it, avoid) }
        if (diffProvider.isNotEmpty()) {
            if (preferSmallerThanBytes > 0L) {
                diffProvider.firstOrNull { it.sizeBytes in 1L..preferSmallerThanBytes }?.let { return it }
            }
            return diffProvider.first()
        }
    }

    if (preferSmallerThanBytes > 0L) {
        val targetMax = (preferSmallerThanBytes * 65L) / 100L
        if (targetMax > 0L) {
            eligible.firstOrNull { it.sizeBytes in 1L..targetMax }?.let { return it }
        }
        eligible
            .filter { it.sizeBytes in 1L until preferSmallerThanBytes }
            .minByOrNull { it.sizeBytes }
            ?.let { return it }
    }

    return eligible.first()
}

fun nextStreamRecoveryAction(
    error: String?,
    isExternal: Boolean,
    retryAttempt: Int,
    fallbackAttempt: Int,
    fallbackCandidates: List<ExternalCandidate>,
    triedCandidateIds: Set<String>,
    searchedForFallbacks: Boolean,
    hasSearchTarget: Boolean,
    maxConnectionRetries: Int = MAX_STREAM_CONNECTION_RETRIES,
    maxFallbackStreams: Int = MAX_STREAM_FALLBACK_CANDIDATES,
    stalledProvider: String = "",
    stalledSizeBytes: Long = 0L,
): StreamRecoveryAction {
    val kind = classifyPlaybackError(error)
    val badRequest = isUpstreamBadRequestFailure(error)
    val maxCurrentRetries = if (badRequest) {
        minOf(maxConnectionRetries.coerceAtLeast(0), MAX_UPSTREAM_REJECTION_RETRIES)
    } else {
        maxConnectionRetries
    }
    val preferAvoid = if (kind == PlaybackFailureKind.BufferingStall) stalledProvider else ""
    val preferSmaller = if (kind == PlaybackFailureKind.BufferingStall) stalledSizeBytes else 0L
    val nextCandidate = if (isExternal && fallbackAttempt < maxFallbackStreams) {
        nextUntriedFallbackCandidate(
            candidates = fallbackCandidates,
            triedCandidateIds = triedCandidateIds,
            preferAvoidProvider = preferAvoid,
            preferSmallerThanBytes = preferSmaller,
        )
    } else {
        null
    }
    val hasAlternateSource = nextCandidate != null || (isExternal && fallbackAttempt < maxFallbackStreams && !searchedForFallbacks && hasSearchTarget)
    val skipCurrentRetries = kind == PlaybackFailureKind.MediaFormat ||
        kind == PlaybackFailureKind.NoPeers ||
        (kind == PlaybackFailureKind.BufferingStall && hasAlternateSource)
    if (!skipCurrentRetries && retryAttempt < maxCurrentRetries) {
        return StreamRecoveryAction.RetryCurrent(
            attempt = retryAttempt + 1,
            maxAttempts = maxCurrentRetries,
            delayMs = if (badRequest) 0L else connectionRetryDelayMs(retryAttempt),
        )
    }
    if (!isExternal || fallbackAttempt >= maxFallbackStreams) {
        return StreamRecoveryAction.Exhausted
    }
    if (nextCandidate != null) {
        return StreamRecoveryAction.FallbackCandidate(
            candidate = nextCandidate,
            fallbackIndex = fallbackAttempt + 1,
            maxFallbacks = maxFallbackStreams,
        )
    }
    if (!searchedForFallbacks && hasSearchTarget) {
        return StreamRecoveryAction.FetchMoreCandidates
    }
    return StreamRecoveryAction.Exhausted
}

/**
 * Reliable resume-seek state machine for recovered or reopened streams (including YouTube virtual
 * WebM and Rumble HLS-TS streams whose duration may start as null/0 or drop an early seek right
 * after `NativePlayer.open`).
 *
 * While [shouldPreserveResumeProgress] is true, callers must keep the saved resume position rather
 * than overwriting `lastGoodPositionMs` or `watchHistory` with pre-seek `0:00` playback ticks.
 */
class ResumeSeekController(
    val targetPositionMs: Long,
    private val maxAttempts: Int = 3,
    private val retryDelayMs: Long = 1_500L,
    private val verifyTimeoutMs: Long = 2_500L,
    private val landedToleranceMs: Long = 5_000L,
    private val maxBufferingWaitMs: Long = 25_000L,
) {
    private var completed: Boolean = targetPositionMs <= 0L
    private var attempts: Int = 0
    private var lastSeekAtMs: Long = 0L

    /** True while waiting for the initial resume seek to issue and settle near [targetPositionMs]. */
    val shouldPreserveResumeProgress: Boolean
        get() = !completed

    /** Cancels automatic resume if the user explicitly seeks or scrubs. */
    fun notifyUserSeek() {
        completed = true
    }

    /**
     * Evaluates the latest player sample and returns the seek target in ms when `NativePlayer.seek`
     * should be issued, or `null` otherwise.
     */
    fun onSample(
        nowMs: Long,
        positionMs: Long,
        durationMs: Long?,
        buffering: Boolean,
    ): Long? {
        if (completed) return null
        val validDuration = durationMs?.takeIf { it > 0L }
        val seekTarget = if (validDuration != null) {
            val safeCap = (validDuration - 1_000L).coerceAtLeast(0L)
            targetPositionMs.coerceAtMost(if (safeCap > 0L) safeCap else validDuration)
        } else {
            targetPositionMs
        }
        if (seekTarget <= 0L) {
            completed = true
            return null
        }

        // Wait until the stream reports a positive duration OR starts advancing (unbounded HLS-TS).
        if (attempts == 0) {
            if (validDuration == null && positionMs <= 0L) return null
            attempts = 1
            lastSeekAtMs = nowMs
            return seekTarget
        }

        val landedThreshold = (seekTarget - landedToleranceMs).coerceAtLeast(1_000L)
        if (positionMs >= landedThreshold) {
            completed = true
            return null
        }

        val elapsed = nowMs - lastSeekAtMs
        if (buffering) {
            // Give the seek time to buffer, but bound indefinite waits so a stalled seek cannot
            // suppress watch-progress updates or stall recovery forever.
            val capMs = if (attempts >= maxAttempts) verifyTimeoutMs * 4L else maxBufferingWaitMs
            if (elapsed >= capMs) {
                completed = true
            }
            return null
        }

        val restartedNearZero = positionMs < minOf(seekTarget / 2L, 10_000L)
        if (restartedNearZero && elapsed >= retryDelayMs && attempts < maxAttempts) {
            attempts += 1
            lastSeekAtMs = nowMs
            return seekTarget
        }

        if (attempts >= maxAttempts && elapsed >= verifyTimeoutMs) {
            completed = true
        }
        return null
    }
}
