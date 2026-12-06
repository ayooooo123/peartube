package com.peartube.receiver

import com.peartube.app.Entry
import com.peartube.app.MediaSegmentSpan
import com.peartube.app.MediaSegments
import com.peartube.app.player.PlayerState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TvSegmentsAndSourceSwitchTest {

    private fun sampleEntry(
        key: String = "blob-abc123",
        id: String = "local-file-01",
        title: String = "Sample Show S01E03 1080p.mkv",
        season: Int? = null,
        episode: Int? = null,
        baseTitle: String = "",
    ): Entry = Entry(
        key = key,
        id = id,
        title = title,
        size = 1_500_000_000L,
        sha256 = "deadbeef",
        local = true,
        streamUrl = "http://127.0.0.1:8080/blob/$key",
        season = season,
        episode = episode,
        baseTitle = baseTitle,
    )

    @Test
    fun sameEpisodeHudSourceSwitchPreservesMixedShuffledQueueAndCarriesCanonicalImdbIdentity() {
        val ep1 = TvVideoQueueItem(
            kind = TvVideoQueueItemKind.External,
            title = "Sample Show · S01E03",
            externalId = "imdb:tt0903747:s01e03",
            imdbId = "tt0903747",
            mediaType = "series",
            showTitle = "Sample Show",
            season = 1,
            episode = 3,
        )
        val ep2 = TvVideoQueueItem(
            kind = TvVideoQueueItemKind.Local,
            title = "Other Show · S02E01",
            entry = sampleEntry(key = "local-next", id = "no-imdb-local", title = "Other Show S02E01"),
            season = 2,
            episode = 1,
        )
        val mixedQueue = TvVideoQueueState(
            items = listOf(ep1, ep2),
            currentIndex = 0,
            shuffleMode = true,
            sourceLabel = "Mixed Queue",
        )
        val activePlayback = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "Sample Show S01E03",
            streamUrl = "https://cdn.example/s01e03.mkv",
            sessionId = 42L,
        )

        val hudTarget = TvExternalSourcesTarget(
            id = "imdb:tt0903747:s01e03",
            imdbId = "tt0903747",
            type = "series",
            title = "Sample Show",
            season = 1,
            episode = 3,
            replacePlaybackSessionId = 42L,
            replaceQueueItem = ep1,
        )
        assertTrue(
            TvStateLogic.shouldPreserveQueueForPickerTarget(
                queue = mixedQueue,
                activePlayback = activePlayback,
                target = hudTarget,
            ),
        )

        // Even when current playback has no IMDb ID (local item in a shuffled queue), matching sessionId preserves queue.
        val localNoImdbTarget = TvExternalSourcesTarget(
            title = "Other Show",
            season = 2,
            episode = 1,
            replacePlaybackSessionId = 42L,
            replaceQueueItem = ep2,
        )
        assertTrue(
            TvStateLogic.shouldPreserveQueueForPickerTarget(
                queue = mixedQueue.copy(currentIndex = 1),
                activePlayback = activePlayback,
                target = localNoImdbTarget,
            ),
        )

        // Different episode or null target (catalog search play) must NOT hijack active queue.
        assertFalse(
            TvStateLogic.shouldPreserveQueueForPickerTarget(
                queue = mixedQueue,
                activePlayback = activePlayback,
                target = null,
            ),
        )
        val otherEpisodeTarget = hudTarget.copy(episode = 4, replacePlaybackSessionId = null)
        assertFalse(
            TvStateLogic.shouldPreserveQueueForPickerTarget(
                queue = mixedQueue,
                activePlayback = activePlayback,
                target = otherEpisodeTarget,
            ),
        )

        // Enriching a P2P/library entry carries canonical IMDb + season/episode without modifying entry.key.
        val rawP2p = sampleEntry(key = "p2p-blob-key-99", id = "release-hash-99", title = "Sample Show S01E03")
        val enriched = TvStateLogic.enrichP2PEntryWithTarget(rawP2p, target = hudTarget)
        assertEquals("p2p-blob-key-99", enriched.key)
        assertEquals("imdb:tt0903747:s01e03", enriched.id)
        assertEquals(1, enriched.season)
        assertEquals(3, enriched.episode)
        assertEquals("Sample Show", enriched.baseTitle)

        // Enriched P2P entry resolves a valid segmentsLookupSpec for IntroDB / P2P segment lookup.
        val p2pPlayback = TvActivePlayback(
            kind = TvPlaybackKind.Local,
            title = enriched.title,
            streamUrl = enriched.streamUrl,
            entry = enriched,
            sessionId = 43L,
        )
        val spec = TvStateLogic.segmentsLookupSpec(p2pPlayback)
        assertNotNull(spec)
        assertEquals("segments:tt0903747:s1e3", spec?.mediaKey)
        assertEquals("tt0903747", spec?.imdbId)
        assertEquals(1, spec?.season)
        assertEquals(3, spec?.episode)
        assertFalse(spec?.isMovie ?: true)
    }

    @Test
    fun promptReadinessBlocksPreSeekAndBufferingSamplesUntilPostSeekFrameLands() {
        val resumeMs = 600_000L
        var readiness = TvPromptReadinessState(pendingSeekMs = resumeMs)

        // 1. Pre-seek sample before duration is known: NOT ready, no seek issued yet.
        val step1 = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = 0L, durationMs = null, buffering = false, videoWidth = 1920),
            nowUptimeMs = 1_000L,
        )
        assertNull(step1.seekToMs)
        assertFalse(step1.promptReady)
        readiness = step1.state

        // 2. Duration arrives while position is still 0ms: issues resume seek, still NOT ready!
        val step2 = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = 0L, durationMs = 2_700_000L, buffering = false, videoWidth = 1920),
            nowUptimeMs = 1_200L,
        )
        assertEquals(resumeMs, step2.seekToMs)
        assertFalse(step2.promptReady)
        assertEquals(resumeMs, step2.state.awaitingResumeSeekMs)
        readiness = step2.state

        // 3. Stale pre-seek position after seek issued: still NOT ready (no bogus Skip Intro flash at 0:00!).
        val step3 = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = 500L, durationMs = 2_700_000L, buffering = false, videoWidth = 1920),
            nowUptimeMs = 1_400L,
        )
        assertFalse(step3.promptReady)
        readiness = step3.state

        // 4. Buffering at target position: still NOT ready.
        val step4 = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = resumeMs, durationMs = 2_700_000L, buffering = true, videoWidth = 1920),
            nowUptimeMs = 1_600L,
        )
        assertFalse(step4.promptReady)
        readiness = step4.state

        // 5. Non-buffering sample at target position: ready!
        val step5 = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = resumeMs + 400L, durationMs = 2_700_000L, buffering = false, videoWidth = 1920),
            nowUptimeMs = 1_800L,
        )
        assertTrue(step5.promptReady)
        assertNull(step5.state.awaitingResumeSeekMs)
        assertTrue(TvStateLogic.isPromptReady(step5.state, PlayerState(positionMs = resumeMs + 400L, buffering = false)))

        // Fresh start without resume seek: stays NOT ready at position 0 or while buffering.
        val fresh0 = TvStateLogic.advancePromptReadiness(
            current = TvPromptReadinessState(),
            snap = PlayerState(positionMs = 0L, durationMs = 2_700_000L, buffering = false, videoWidth = 1920),
            nowUptimeMs = 2_000L,
        )
        assertFalse(fresh0.promptReady)
        val freshBuffering = TvStateLogic.advancePromptReadiness(
            current = fresh0.state,
            snap = PlayerState(positionMs = 1_000L, durationMs = 2_700_000L, buffering = true, videoWidth = 1920),
            nowUptimeMs = 2_200L,
        )
        assertFalse(freshBuffering.promptReady)
        val freshReady = TvStateLogic.advancePromptReadiness(
            current = freshBuffering.state,
            snap = PlayerState(positionMs = 1_500L, durationMs = 2_700_000L, buffering = false, videoWidth = 1920),
            nowUptimeMs = 2_400L,
        )
        assertTrue(freshReady.promptReady)
    }

    @Test
    fun sessionOwnedSegmentsGatePreventsCrossEpisodeLeakAndSupportsRecoveryRebind() {
        val segs = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 1,
            source = "introdb",
            intro = MediaSegmentSpan(15_000L, 65_000L),
        )
        val stateSession10 = TvPlaybackSegmentsState(
            sessionId = 10L,
            mediaKey = "segments:tt0903747:s1e1",
            segments = segs,
            loading = false,
        )
        assertEquals(segs, TvStateLogic.segmentsForSession(stateSession10, 10L))
        // Different episode session MUST NOT read previous episode's segments.
        assertNull(TvStateLogic.segmentsForSession(stateSession10, 11L))
        assertNull(TvStateLogic.segmentsForSession(stateSession10, null))

        // After same-episode recovery re-binds sessionId to 12L, session 12L reads the segments cleanly.
        val rebound = stateSession10.copy(sessionId = 12L)
        assertEquals(segs, TvStateLogic.segmentsForSession(rebound, 12L))
        assertNull(TvStateLogic.segmentsForSession(rebound, 10L))
    }
}
