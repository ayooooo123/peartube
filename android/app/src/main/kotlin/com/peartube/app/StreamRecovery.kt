package com.peartube.app

import java.util.Locale

internal const val MAX_STREAM_CONNECTION_RETRIES = 2
internal const val MAX_STREAM_FALLBACK_CANDIDATES = 3

internal enum class PlaybackFailureKind {
    Connection,
    MediaFormat,
    Unknown,
}

internal sealed class StreamRecoveryAction {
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

internal fun connectionRetryDelayMs(attemptIndex: Int): Long = when {
    attemptIndex <= 0 -> 1_200L
    attemptIndex == 1 -> 2_500L
    else -> 3_500L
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

internal fun classifyPlaybackError(error: String?): PlaybackFailureKind {
    val text = error?.trim()?.lowercase(Locale.ROOT).orEmpty()
    if (text.isEmpty()) return PlaybackFailureKind.Unknown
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

internal fun nextUntriedFallbackCandidate(
    candidates: List<ExternalCandidate>,
    triedCandidateIds: Set<String>,
): ExternalCandidate? = candidates.firstOrNull { cand ->
    !cand.rejected && cand.id.isNotBlank() && cand.id !in triedCandidateIds
}

internal fun nextStreamRecoveryAction(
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
): StreamRecoveryAction {
    val kind = classifyPlaybackError(error)
    if (kind != PlaybackFailureKind.MediaFormat && retryAttempt < maxConnectionRetries) {
        return StreamRecoveryAction.RetryCurrent(
            attempt = retryAttempt + 1,
            maxAttempts = maxConnectionRetries,
            delayMs = connectionRetryDelayMs(retryAttempt),
        )
    }
    if (!isExternal || fallbackAttempt >= maxFallbackStreams) {
        return StreamRecoveryAction.Exhausted
    }
    val nextCandidate = nextUntriedFallbackCandidate(fallbackCandidates, triedCandidateIds)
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
