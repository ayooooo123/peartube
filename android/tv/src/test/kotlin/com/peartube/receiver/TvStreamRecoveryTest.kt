package com.peartube.receiver

import com.peartube.app.ExternalCandidate
import com.peartube.app.PlaybackFailureKind
import com.peartube.app.StreamRecoveryAction
import com.peartube.app.classifyPlaybackError
import com.peartube.app.nextStreamRecoveryAction
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TvStreamRecoveryTest {
    private fun candidate(id: String, rejected: Boolean = false) = ExternalCandidate(
        id = id,
        title = "Release $id",
        kind = "magnet",
        rejected = rejected,
    )

    @Test
    fun torboxErrorsClassifyAsConnectionAndFallBackAcrossUpToFiveCandidates() {
        assertEquals(
            PlaybackFailureKind.Connection,
            classifyPlaybackError("TorBox requestdl failed (500)"),
        )
        assertEquals(
            PlaybackFailureKind.Connection,
            classifyPlaybackError("TorBox torrent not cached yet (queued)"),
        )
        assertEquals(
            PlaybackFailureKind.Connection,
            classifyPlaybackError("Upstream answered HTTP 403"),
        )

        val pool = listOf(
            candidate("c1"),
            candidate("c2", rejected = true),
            candidate("c3"),
            candidate("c4"),
            candidate("c5"),
            candidate("c6"),
            candidate("c7"),
        )
        val action1 = nextStreamRecoveryAction(
            error = "Upstream answered HTTP 502",
            isExternal = true,
            retryAttempt = 2,
            fallbackAttempt = 0,
            fallbackCandidates = pool,
            triedCandidateIds = setOf("c1"),
            searchedForFallbacks = false,
            hasSearchTarget = true,
            maxFallbackStreams = 5,
        )
        assertTrue(action1 is StreamRecoveryAction.FallbackCandidate)
        val fb1 = action1 as StreamRecoveryAction.FallbackCandidate
        assertEquals("c3", fb1.candidate.id)
        assertEquals(1, fb1.fallbackIndex)
        assertEquals(5, fb1.maxFallbacks)

        val action5 = nextStreamRecoveryAction(
            error = "Upstream answered HTTP 502",
            isExternal = true,
            retryAttempt = 2,
            fallbackAttempt = 4,
            fallbackCandidates = pool,
            triedCandidateIds = setOf("c1", "c3", "c4", "c5", "c6"),
            searchedForFallbacks = true,
            hasSearchTarget = true,
            maxFallbackStreams = 5,
        )
        assertTrue(action5 is StreamRecoveryAction.FallbackCandidate)
        val fb5 = action5 as StreamRecoveryAction.FallbackCandidate
        assertEquals("c7", fb5.candidate.id)
        assertEquals(5, fb5.fallbackIndex)

        val exhausted = nextStreamRecoveryAction(
            error = "Upstream answered HTTP 502",
            isExternal = true,
            retryAttempt = 2,
            fallbackAttempt = 5,
            fallbackCandidates = pool,
            triedCandidateIds = setOf("c1", "c3", "c4", "c5", "c6", "c7"),
            searchedForFallbacks = true,
            hasSearchTarget = true,
            maxFallbackStreams = 5,
        )
        assertEquals(StreamRecoveryAction.Exhausted, exhausted)
    }

    @Test
    fun activeExternalPlaybackHasSearchTargetOnlyForCatalogAndDebridStreams() {
        val catalogSession = ActiveExternalPlayback(
            token = "tok123",
            id = "imdb:tt0133093",
            imdbId = "tt0133093",
            title = "The Matrix",
            provider = "torbox",
        )
        assertTrue(catalogSession.hasSearchTarget)

        val discoverVideoSession = ActiveExternalPlayback(
            id = "yt:abc123",
            title = "MKBHD Review",
            provider = "youtube",
            discoverUrl = "https://www.youtube.com/watch?v=abc123",
        )
        assertFalse(discoverVideoSession.hasSearchTarget)

        val emptySession = ActiveExternalPlayback()
        assertFalse(emptySession.hasSearchTarget)
    }

    @Test
    fun tvTorboxBufferingStallImmediatelyMigratesToAlternateOrSmallerCandidate() {
        val torboxBig = ExternalCandidate(
            id = "tb-big",
            title = "Superman 2160p REMUX",
            kind = "magnet",
            sizeBytes = 40_000_000_000L,
            cachedProviders = listOf("torbox"),
        )
        val torboxWebDl = ExternalCandidate(
            id = "tb-webdl",
            title = "Superman 1080p WEB-DL",
            kind = "magnet",
            sizeBytes = 6_500_000_000L,
            cachedProviders = listOf("torbox"),
        )
        val action = nextStreamRecoveryAction(
            error = "Repeated buffering stall (3 stalls in 60s)",
            isExternal = true,
            retryAttempt = 0,
            fallbackAttempt = 0,
            fallbackCandidates = listOf(torboxBig, torboxWebDl),
            triedCandidateIds = setOf("tb-0"),
            searchedForFallbacks = true,
            hasSearchTarget = true,
            maxFallbackStreams = 5,
            stalledProvider = "torbox",
            stalledSizeBytes = 38_000_000_000L,
        )
        assertTrue(action is StreamRecoveryAction.FallbackCandidate)
        val fb = action as StreamRecoveryAction.FallbackCandidate
        assertEquals("tb-webdl", fb.candidate.id)
        assertEquals(1, fb.fallbackIndex)
        assertEquals(5, fb.maxFallbacks)
    }
}
