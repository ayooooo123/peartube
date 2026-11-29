package com.peartube.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamRecoveryTest {
    private fun candidate(id: String, rejected: Boolean = false) = ExternalCandidate(
        id = id,
        title = "Release $id",
        kind = "magnet",
        rejected = rejected,
    )

    @Test
    fun classifiesHttpDemuxAndFormatErrorsAccurately() {
        assertEquals(
            PlaybackFailureKind.Connection,
            classifyPlaybackError("demux error: IO error: HTTP GET http://127.0.0.1:8174/v1/external/stream/abc bytes=1024-: status 502"),
        )
        assertEquals(
            PlaybackFailureKind.Connection,
            classifyPlaybackError("demux error: IO error: HTTP GET http://127.0.0.1:8174/v1/external/stream/abc: body truncated at pos 4096"),
        )
        assertEquals(
            PlaybackFailureKind.Connection,
            classifyPlaybackError("failed to open source: HTTP HEAD http://127.0.0.1:8174/v1/external/stream/abc: status 403"),
        )
        assertEquals(
            PlaybackFailureKind.Connection,
            classifyPlaybackError("failed to open demuxer: IO error: connection reset by peer"),
        )
        assertEquals(
            PlaybackFailureKind.MediaFormat,
            classifyPlaybackError("failed to open demuxer: unrecognized container format"),
        )
        assertEquals(
            PlaybackFailureKind.MediaFormat,
            classifyPlaybackError("demuxer panicked"),
        )
    }

    @Test
    fun externalStreamRetriesConnectionThenFallsBackToUntriedCandidates() {
        val pool = listOf(
            candidate("c1"),
            candidate("c2", rejected = true),
            candidate("c3"),
            candidate("c4"),
        )
        val httpDemuxError = "demux error: IO error: HTTP GET http://127.0.0.1:8174/v1/external/stream/tok: body truncated"

        val step1 = nextStreamRecoveryAction(
            error = httpDemuxError,
            isExternal = true,
            retryAttempt = 0,
            fallbackAttempt = 0,
            fallbackCandidates = pool,
            triedCandidateIds = setOf("c1"),
            searchedForFallbacks = false,
            hasSearchTarget = true,
        )
        assertEquals(StreamRecoveryAction.RetryCurrent(attempt = 1, maxAttempts = 2, delayMs = 1_200L), step1)

        val step2 = nextStreamRecoveryAction(
            error = httpDemuxError,
            isExternal = true,
            retryAttempt = 1,
            fallbackAttempt = 0,
            fallbackCandidates = pool,
            triedCandidateIds = setOf("c1"),
            searchedForFallbacks = false,
            hasSearchTarget = true,
        )
        assertEquals(StreamRecoveryAction.RetryCurrent(attempt = 2, maxAttempts = 2, delayMs = 2_500L), step2)

        // After connection retries exhaust, skips tried c1 and rejected c2 -> picks c3
        val step3 = nextStreamRecoveryAction(
            error = httpDemuxError,
            isExternal = true,
            retryAttempt = 2,
            fallbackAttempt = 0,
            fallbackCandidates = pool,
            triedCandidateIds = setOf("c1"),
            searchedForFallbacks = false,
            hasSearchTarget = true,
        )
        assertTrue(step3 is StreamRecoveryAction.FallbackCandidate)
        val fb = step3 as StreamRecoveryAction.FallbackCandidate
        assertEquals("c3", fb.candidate.id)
        assertEquals(1, fb.fallbackIndex)
        assertEquals(MAX_STREAM_FALLBACK_CANDIDATES, fb.maxFallbacks)
    }

    @Test
    fun formatErrorSkipsConnectionRetriesAndImmediatelyFallsBack() {
        val pool = listOf(candidate("c2"))
        val action = nextStreamRecoveryAction(
            error = "failed to open demuxer: invalid data in header",
            isExternal = true,
            retryAttempt = 0,
            fallbackAttempt = 0,
            fallbackCandidates = pool,
            triedCandidateIds = setOf("c1"),
            searchedForFallbacks = false,
            hasSearchTarget = true,
        )
        assertTrue(action is StreamRecoveryAction.FallbackCandidate)
        assertEquals("c2", (action as StreamRecoveryAction.FallbackCandidate).candidate.id)
    }

    @Test
    fun fetchesMoreCandidatesWhenPoolEmptyBeforeExhausting() {
        val fetch = nextStreamRecoveryAction(
            error = "demux error: IO error: status 503",
            isExternal = true,
            retryAttempt = MAX_STREAM_CONNECTION_RETRIES,
            fallbackAttempt = 0,
            fallbackCandidates = emptyList(),
            triedCandidateIds = setOf("c1"),
            searchedForFallbacks = false,
            hasSearchTarget = true,
        )
        assertEquals(StreamRecoveryAction.FetchMoreCandidates, fetch)

        val exhausted = nextStreamRecoveryAction(
            error = "demux error: IO error: status 503",
            isExternal = true,
            retryAttempt = MAX_STREAM_CONNECTION_RETRIES,
            fallbackAttempt = 0,
            fallbackCandidates = emptyList(),
            triedCandidateIds = setOf("c1"),
            searchedForFallbacks = true,
            hasSearchTarget = true,
        )
        assertEquals(StreamRecoveryAction.Exhausted, exhausted)
    }

    @Test
    fun nonExternalStreamRetriesConnectionThenExhaustsWithoutFallback() {
        val retry = nextStreamRecoveryAction(
            error = "demux error: IO error: HTTP GET http://127.0.0.1:8174/v1/blob: status 502",
            isExternal = false,
            retryAttempt = 0,
            fallbackAttempt = 0,
            fallbackCandidates = listOf(candidate("c1")),
            triedCandidateIds = emptySet(),
            searchedForFallbacks = false,
            hasSearchTarget = true,
        )
        assertEquals(StreamRecoveryAction.RetryCurrent(attempt = 1, maxAttempts = 2, delayMs = 1_200L), retry)

        val exhausted = nextStreamRecoveryAction(
            error = "demux error: IO error: HTTP GET http://127.0.0.1:8174/v1/blob: status 502",
            isExternal = false,
            retryAttempt = MAX_STREAM_CONNECTION_RETRIES,
            fallbackAttempt = 0,
            fallbackCandidates = listOf(candidate("c1")),
            triedCandidateIds = emptySet(),
            searchedForFallbacks = false,
            hasSearchTarget = true,
        )
        assertEquals(StreamRecoveryAction.Exhausted, exhausted)
    }

    @Test
    fun externalPlayAndRefreshResultsPreferDirectHttpsOverLoopbackProxy() {
        val playDirect = ExternalPlayResult.from(
            JSONObject()
                .put("mode", "external")
                .put("token", "b".repeat(48))
                .put("streamUrl", "/v1/external/stream/${"b".repeat(48)}")
                .put("directUrl", "https://store-01.torbox.app/d/abc/movie.mkv")
                .put("provider", "torbox"),
            "http://127.0.0.1:8174",
        )
        assertEquals("https://store-01.torbox.app/d/abc/movie.mkv", playDirect.directUrl)
        assertEquals("https://store-01.torbox.app/d/abc/movie.mkv", playDirect.playbackUrl)
        assertEquals("http://127.0.0.1:8174/v1/external/stream/${"b".repeat(48)}", playDirect.streamUrl)

        // Embedded torrent / NNTP have empty directUrl -> fall back to loopback streamUrl
        val playTorrent = ExternalPlayResult.from(
            JSONObject()
                .put("mode", "external")
                .put("token", "c".repeat(48))
                .put("streamUrl", "/v1/external/stream/${"c".repeat(48)}")
                .put("directUrl", "")
                .put("provider", "bittorrent"),
            "http://127.0.0.1:8174",
        )
        assertEquals("", playTorrent.directUrl)
        assertEquals("http://127.0.0.1:8174/v1/external/stream/${"c".repeat(48)}", playTorrent.playbackUrl)

        val parsed = ExternalRefreshResult.from(
            JSONObject()
                .put("ok", true)
                .put("refreshed", true)
                .put("token", "a".repeat(48))
                .put("streamUrl", "/v1/external/stream/${"a".repeat(48)}")
                .put("directUrl", "https://store-02.torbox.app/d/fresh/movie.mkv")
                .put("provider", "torbox"),
            "http://127.0.0.1:8174",
        )
        assertTrue(parsed.ok)
        assertTrue(parsed.refreshed)
        assertEquals("http://127.0.0.1:8174/v1/external/stream/${"a".repeat(48)}", parsed.streamUrl)
        assertEquals("https://store-02.torbox.app/d/fresh/movie.mkv", parsed.directUrl)
        assertEquals("https://store-02.torbox.app/d/fresh/movie.mkv", parsed.playbackUrl)
        assertEquals("torbox", parsed.provider)

        val notRefreshed = ExternalRefreshResult.from(JSONObject().put("ok", true).put("refreshed", false), null)
        assertTrue(notRefreshed.ok)
        assertFalse(notRefreshed.refreshed)
    }
}
