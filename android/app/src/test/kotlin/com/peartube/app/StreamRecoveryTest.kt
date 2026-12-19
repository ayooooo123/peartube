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
    fun onlyExternalBitTorrentGetsThePeerWaitEvenOnTheSameLoopbackRoute() {
        val entry = Entry(
            key = "ext-stream:test", id = "test", title = "Movie", size = 10,
            sha256 = "", local = false, streamUrl = "http://127.0.0.1:8174/v1/external/stream/test",
            sourceKind = "external", source = "BitTorrent",
        )
        // CI overlays this test on the old player too. Without the new policy
        // all of these URLs still receive the same short timeout.
        val policy = Class.forName("com.peartube.app.StreamRecoveryKt").methods
            .firstOrNull { it.name == "isBitTorrentStream" }
        fun waitsForPeers(item: Entry) = policy?.invoke(null, item) == true

        assertTrue(waitsForPeers(entry))
        assertFalse(waitsForPeers(entry.copy(source = "youtube")))
        assertFalse(waitsForPeers(entry.copy(source = "")))
        assertFalse(waitsForPeers(entry.copy(sourceKind = "local")))
    }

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

    @Test
    fun bufferingStallSkipsRetriesAndPrefersDifferentProviderThenSmallerRelease() {
        assertEquals(
            PlaybackFailureKind.BufferingStall,
            classifyPlaybackError("Repeated buffering stall (3 stalls in 60s)"),
        )
        assertEquals(
            PlaybackFailureKind.BufferingStall,
            classifyPlaybackError("Playback stalled while buffering (12s)"),
        )

        val torboxHuge = ExternalCandidate(
            id = "tb-remux",
            title = "Movie 2160p REMUX",
            kind = "magnet",
            sizeBytes = 42_000_000_000L,
            cachedProviders = listOf("torbox"),
        )
        val torboxSmall = ExternalCandidate(
            id = "tb-1080p",
            title = "Movie 1080p WEB-DL",
            kind = "magnet",
            sizeBytes = 8_000_000_000L,
            cachedProviders = listOf("torbox"),
        )
        val rd4k = ExternalCandidate(
            id = "rd-4k",
            title = "Movie 2160p WEB-DL",
            kind = "magnet",
            sizeBytes = 18_000_000_000L,
            cachedProviders = listOf("realdebrid"),
        )

        // With another provider available, skips RetryCurrent and immediately migrates off TorBox
        val actionDiffProvider = nextStreamRecoveryAction(
            error = "Repeated buffering stall (3 stalls in 60s)",
            isExternal = true,
            retryAttempt = 0,
            fallbackAttempt = 0,
            fallbackCandidates = listOf(torboxHuge, torboxSmall, rd4k),
            triedCandidateIds = setOf("tb-initial"),
            searchedForFallbacks = true,
            hasSearchTarget = true,
            stalledProvider = "torbox",
            stalledSizeBytes = 45_000_000_000L,
        )
        assertTrue(actionDiffProvider is StreamRecoveryAction.FallbackCandidate)
        assertEquals("rd-4k", (actionDiffProvider as StreamRecoveryAction.FallbackCandidate).candidate.id)

        // When only TorBox candidates exist, prefers the meaningfully smaller release (<=65% size)
        val actionSmaller = nextStreamRecoveryAction(
            error = "Playback stalled while buffering (12s)",
            isExternal = true,
            retryAttempt = 0,
            fallbackAttempt = 0,
            fallbackCandidates = listOf(torboxHuge, torboxSmall),
            triedCandidateIds = setOf("tb-initial"),
            searchedForFallbacks = true,
            hasSearchTarget = true,
            stalledProvider = "torbox",
            stalledSizeBytes = 45_000_000_000L,
        )
        assertTrue(actionSmaller is StreamRecoveryAction.FallbackCandidate)
        assertEquals("tb-1080p", (actionSmaller as StreamRecoveryAction.FallbackCandidate).candidate.id)
    }

    @Test
    fun bufferingStallTrackerTriggersOnRepeatedRebuffersAndRespectsPauseAndSeekGrace() {
        val tracker = BufferingStallTracker()

        // Smooth playback establishes hasPlayed = true
        assertEquals(null, tracker.onSample(1_000L, buffering = false, positionMs = 2_000L, paused = false, seeking = false, ended = false))

        // Brief 500ms blip does NOT count as a rebuffer episode
        assertEquals(null, tracker.onSample(2_000L, buffering = true, positionMs = 2_000L, paused = false, seeking = false, ended = false))
        assertEquals(null, tracker.onSample(2_500L, buffering = false, positionMs = 2_500L, paused = false, seeking = false, ended = false))

        // Seek jump activates 8s grace period so buffering right after seek is ignored
        assertEquals(null, tracker.onSample(3_000L, buffering = true, positionMs = 60_000L, paused = false, seeking = false, ended = false))
        assertEquals(null, tracker.onSample(5_000L, buffering = true, positionMs = 60_000L, paused = false, seeking = false, ended = false))
        assertEquals(null, tracker.onSample(6_000L, buffering = false, positionMs = 61_000L, paused = false, seeking = false, ended = false))

        // Paused buffering never triggers
        assertEquals(null, tracker.onSample(15_000L, buffering = true, positionMs = 61_000L, paused = true, seeking = false, ended = false))
        assertEquals(null, tracker.onSample(35_000L, buffering = true, positionMs = 61_000L, paused = true, seeking = false, ended = false))

        // 3 distinct rebuffer episodes >= 1.5s within 60s trigger migration on the 3rd stall
        assertEquals(null, tracker.onSample(40_000L, buffering = true, positionMs = 62_000L, paused = false, seeking = false, ended = false))
        assertEquals(null, tracker.onSample(41_600L, buffering = true, positionMs = 62_000L, paused = false, seeking = false, ended = false))
        assertEquals(null, tracker.onSample(43_000L, buffering = false, positionMs = 63_000L, paused = false, seeking = false, ended = false))

        assertEquals(null, tracker.onSample(50_000L, buffering = true, positionMs = 65_000L, paused = false, seeking = false, ended = false))
        assertEquals(null, tracker.onSample(51_600L, buffering = true, positionMs = 65_000L, paused = false, seeking = false, ended = false))
        assertEquals(null, tracker.onSample(53_000L, buffering = false, positionMs = 66_000L, paused = false, seeking = false, ended = false))

        assertEquals(null, tracker.onSample(60_000L, buffering = true, positionMs = 68_000L, paused = false, seeking = false, ended = false))
        val reason = tracker.onSample(61_600L, buffering = true, positionMs = 68_000L, paused = false, seeking = false, ended = false)
        assertTrue(reason != null && reason.contains("Repeated buffering"))
        assertEquals(PlaybackFailureKind.BufferingStall, classifyPlaybackError(reason))
    }

    @Test
    fun bufferingStallTrackerTriggersOnSustainedMidPlaybackAndStartupStalls() {
        val midTracker = BufferingStallTracker()
        assertEquals(null, midTracker.onSample(1_000L, buffering = false, positionMs = 5_000L, paused = false, seeking = false, ended = false))
        assertEquals(null, midTracker.onSample(2_000L, buffering = true, positionMs = 5_000L, paused = false, seeking = false, ended = false))
        assertEquals(null, midTracker.onSample(13_900L, buffering = true, positionMs = 5_000L, paused = false, seeking = false, ended = false))
        val midReason = midTracker.onSample(14_000L, buffering = true, positionMs = 5_000L, paused = false, seeking = false, ended = false)
        assertTrue(midReason != null && midReason.contains("Playback stalled"))

        val startupTracker = BufferingStallTracker()
        assertEquals(null, startupTracker.onSample(1_000L, buffering = true, positionMs = 0L, paused = false, seeking = false, ended = false))
        assertEquals(null, startupTracker.onSample(18_900L, buffering = true, positionMs = 0L, paused = false, seeking = false, ended = false))
        val startReason = startupTracker.onSample(19_000L, buffering = true, positionMs = 0L, paused = false, seeking = false, ended = false)
        assertTrue(startReason != null && startReason.contains("Stream stalled"))
    }

    /**
     * Before its first frame a torrent stream waits in one "Finding peers" state: a late first piece (the
     * player's read timeout) reopens the same stream in place instead of going to recovery, and only the
     * end of the start budget or a real error leaves the wait. A torrent no peer served is not retried.
     */
    @Test
    fun aTorrentStreamWaitsForItsFirstPieceInsteadOfReconnecting() {
        val lateRead = "failed to read for probe: timeout: per read"
        val dead = "failed to open source: HTTP GET probe http://127.0.0.1:8174/v1/external/stream/t (range): status 404"
        val expired = "No BitTorrent peer sent this video in 5 min."
        // The start API is loaded by name: CI proof runs this file against the base revision too, where it is
        // missing, so the base must first fail here by assertion.
        assertEquals("NoPeers", classifyPlaybackError(expired).name)
        val file = Class.forName("com.peartube.app.StreamRecoveryKt")
        val budget = file.getField("BITTORRENT_START_WAIT_MS").getLong(null)
        val long = Long::class.javaPrimitiveType
        val method = file.getMethod("torrentStartStep", String::class.java, long, long)
        fun step(error: String?, waitedMs: Long) = method.invoke(null, error, waitedMs, budget)!!
        fun expected(kind: String, text: String) =
            Class.forName("com.peartube.app.TorrentStartStep\$$kind").getConstructor(String::class.java).newInstance(text)

        data class Row(val name: String, val error: String?, val waitedMs: Long, val want: Any)
        val rows = listOf(
            Row("peers not found yet", null, 45_000L, expected("Wait", "Finding BitTorrent peers… 0:45")),
            Row("first piece late", lateRead, 40_000L, expected("Reopen", "Finding BitTorrent peers… 0:40")),
            Row("first piece late again", lateRead, 4 * 60_000L + 1_000L, expected("Reopen", "Finding BitTorrent peers… 4:01")),
            Row("stream session gone", dead, 3_000L, expected("GiveUp", dead)),
            Row("no peer in the budget", null, budget, expected("GiveUp", expired)),
            Row("late piece past the budget", lateRead, budget + 1L, expected("GiveUp", expired)),
        )
        for (row in rows) assertEquals(row.name, row.want, step(row.error, row.waitedMs))

        val result = step(null, budget)
        val noPeers = result.javaClass.getMethod("getReason").invoke(result) as String
        assertEquals("NoPeers", classifyPlaybackError(noPeers).name)
        fun recovery(candidates: List<ExternalCandidate>) = nextStreamRecoveryAction(
            error = noPeers,
            isExternal = true,
            retryAttempt = 0,
            fallbackAttempt = 0,
            fallbackCandidates = candidates,
            triedCandidateIds = emptySet(),
            searchedForFallbacks = true,
            hasSearchTarget = false,
        )
        assertEquals(StreamRecoveryAction.Exhausted, recovery(emptyList()))
        val next = recovery(listOf(candidate("other")))
        assertTrue(next is StreamRecoveryAction.FallbackCandidate && next.candidate.id == "other")
    }
}
