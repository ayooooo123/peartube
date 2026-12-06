package com.peartube.receiver

import com.peartube.app.BufferingStallTracker
import com.peartube.app.Entry
import com.peartube.app.MediaSegmentSpan
import com.peartube.app.MediaSegments
import com.peartube.app.player.PlayerState
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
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
    fun hudReplacementPreservesTwoItemShuffledMixedQueueRejectsStaleAndOverridesConflictingTags() {
        val ep3 = TvVideoQueueItem(
            kind = TvVideoQueueItemKind.External,
            title = "Sample Show · S01E03",
            externalId = "imdb:tt0903747:s01e03",
            imdbId = "tt0903747",
            mediaType = "series",
            showTitle = "Sample Show",
            season = 1,
            episode = 3,
        )
        val otherShow = TvVideoQueueItem(
            kind = TvVideoQueueItemKind.Local,
            title = "Other Show · S02E01",
            entry = sampleEntry(key = "local-next", id = "no-imdb-local", title = "Other Show S02E01"),
            season = 2,
            episode = 1,
        )
        val twoItemShuffledMixedQueue = TvVideoQueueState(
            items = listOf(ep3, otherShow),
            currentIndex = 0,
            shuffleMode = true,
            sourceLabel = "Shuffled Mix",
        )
        val activePlayback = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "Sample Show S01E03",
            streamUrl = "https://cdn.example/s01e03.mkv",
            sessionId = 42L,
        )

        // 1. Two-item shuffled or mixed queues must NEVER be rewritten by catalog series queue upgrade.
        assertFalse(
            TvStateLogic.canUpgradeQueueWithCatalogSeries(
                curQueue = twoItemShuffledMixedQueue,
                imdbId = "tt0903747",
                fullQueueSize = 10,
            ),
        )
        assertFalse(
            TvStateLogic.canUpgradeQueueWithCatalogSeries(
                curQueue = twoItemShuffledMixedQueue.copy(shuffleMode = false),
                imdbId = "tt0903747",
                fullQueueSize = 10,
            ),
        )
        // Same-series unshuffled 2-item fallback queue IS eligible for catalog upgrade.
        val sameSeriesTwoItem = TvVideoQueueState(
            items = listOf(ep3, ep3.copy(episode = 4, externalId = "imdb:tt0903747:s01e04")),
            currentIndex = 0,
            shuffleMode = false,
            sourceLabel = "Sample Show",
        )
        assertTrue(
            TvStateLogic.canUpgradeQueueWithCatalogSeries(
                curQueue = sameSeriesTwoItem,
                imdbId = "tt0903747",
                fullQueueSize = 10,
            ),
        )

        // 2. Explicit HUD replacement plan validates captured session & queue slot.
        val hudTarget = TvExternalSourcesTarget(
            id = "imdb:tt0903747:s01e03",
            imdbId = "tt0903747",
            type = "series",
            title = "Sample Show",
            season = 1,
            episode = 3,
            replacePlaybackSessionId = 42L,
            replaceQueueItem = ep3,
        )
        val validPlan = TvStateLogic.resolvePickerReplacementPlan(
            queue = twoItemShuffledMixedQueue,
            activePlayback = activePlayback,
            target = hudTarget,
        )
        assertTrue(validPlan.preserveQueue)
        assertFalse(validPlan.staleReplacement)
        assertEquals("tt0903747", validPlan.canonicalTarget?.imdbId)
        assertEquals(1, validPlan.canonicalTarget?.season)
        assertEquals(3, validPlan.canonicalTarget?.episode)

        // Late async completion after the user switched to another session or advanced the queue is rejected as stale.
        val staleAfterSessionChange = TvStateLogic.resolvePickerReplacementPlan(
            queue = twoItemShuffledMixedQueue,
            activePlayback = activePlayback.copy(sessionId = 99L),
            target = hudTarget,
        )
        assertTrue(staleAfterSessionChange.staleReplacement)
        assertFalse(staleAfterSessionChange.preserveQueue)

        val staleAfterQueueAdvance = TvStateLogic.resolvePickerReplacementPlan(
            queue = twoItemShuffledMixedQueue.copy(currentIndex = 1),
            activePlayback = activePlayback,
            target = hudTarget,
        )
        assertTrue(staleAfterQueueAdvance.staleReplacement)
        assertFalse(staleAfterQueueAdvance.preserveQueue)

        // 3. Conflicting tags on a replacement P2P/library entry must NOT override the picker's canonical target.
        val conflictingP2pEntry = sampleEntry(
            key = "p2p-blob-key-conflict",
            id = "imdb:tt9999999:s01e04",
            title = "Wrong Show S01E04.mkv",
            season = 1,
            episode = 4,
            baseTitle = "Wrong Show",
        )
        val replacedEntry = TvStateLogic.enrichP2PEntryWithTarget(
            entry = conflictingP2pEntry,
            target = hudTarget,
            forceTargetIdentity = true,
        )
        assertEquals("p2p-blob-key-conflict", replacedEntry.key)
        assertEquals("imdb:tt0903747:s01e03", replacedEntry.id)
        assertEquals(1, replacedEntry.season)
        assertEquals(3, replacedEntry.episode)
        assertEquals("Sample Show", replacedEntry.baseTitle)

        // Even if a playback carries an un-rewritten entry, canonicalTarget drives segmentsLookupSpec.
        val playbackWithCanonical = TvActivePlayback(
            kind = TvPlaybackKind.Local,
            title = conflictingP2pEntry.title,
            streamUrl = conflictingP2pEntry.streamUrl,
            entry = conflictingP2pEntry,
            sessionId = 43L,
            canonicalTarget = validPlan.canonicalTarget,
        )
        val spec = TvStateLogic.segmentsLookupSpec(playbackWithCanonical)
        assertNotNull(spec)
        assertEquals("segments:tt0903747:s1e3", spec?.mediaKey)
        assertEquals("tt0903747", spec?.imdbId)
        assertEquals(1, spec?.season)
        assertEquals(3, spec?.episode)
    }

    @Test
    fun resumeReadinessRejectsSmallStaleSamplesImmediateTargetEchoAndDoesNotBlockStallRecovery() {
        val resumeMs = 4_000L
        var readiness = TvPromptReadinessState(pendingSeekMs = resumeMs)
        val stallTracker = BufferingStallTracker(
            sustainedStallMs = 15_000L,
            startupStallMs = 15_000L,
            seekGraceMs = 4_000L,
        )

        // 1. Duration arrives while position is 0ms -> issues resume seek & one-shot notifySeek; NOT ready.
        val step1 = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = 0L, durationMs = 2_700_000L, playing = true, buffering = false, videoWidth = 1920),
            nowUptimeMs = 1_000L,
        )
        assertEquals(resumeMs, step1.seekToMs)
        assertFalse(step1.promptReady)
        stallTracker.notifySeek(1_000L)
        readiness = step1.state

        // 2. Small stale pre-seek sample (500ms for a 4,000ms resume!) MUST be rejected (no 5s tolerance).
        val staleSmall = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = 500L, durationMs = 2_700_000L, playing = true, buffering = false, videoWidth = 1920),
            nowUptimeMs = 1_200L,
        )
        assertFalse(staleSmall.promptReady)
        readiness = staleSmall.state

        // 3. Engine publishes requested target position synchronously before rendering advances -> still NOT ready!
        val echoedTarget = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = resumeMs, durationMs = 2_700_000L, playing = true, buffering = false, videoWidth = 1920),
            nowUptimeMs = 1_400L,
        )
        assertFalse(echoedTarget.promptReady)
        readiness = echoedTarget.state

        // 4. Continuous buffering after seek: NEVER marks timeout as rendered frame AND stall recovery fires!
        var stallReason: String? = null
        var nowMs = 2_000L
        while (nowMs <= 30_000L) {
            val bufSnap = PlayerState(
                positionMs = resumeMs,
                durationMs = 2_700_000L,
                playing = true,
                buffering = true,
                videoWidth = 1920,
            )
            val bufStep = TvStateLogic.advancePromptReadiness(readiness, bufSnap, nowUptimeMs = nowMs)
            assertFalse("Continuous buffering must never mark prompt ready", bufStep.promptReady)
            readiness = bufStep.state
            val reason = stallTracker.onSample(
                nowMs = nowMs,
                buffering = true,
                positionMs = resumeMs,
                paused = false,
                seeking = false, // ReceiverActivity only passes quickSeekTargetMs != null here.
                ended = false,
            )
            if (reason != null && stallReason == null) {
                stallReason = reason
            }
            nowMs += 1_000L
        }
        assertNotNull("Continuous buffering after resume seek must still trigger automatic StreamRecovery", stallReason)

        // 5. Once playback stops buffering AND clock advances past target (4,250ms > 4,000ms), prompt becomes ready!
        val readyStep = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = resumeMs + 250L, durationMs = 2_700_000L, playing = true, buffering = false, videoWidth = 1920),
            nowUptimeMs = 31_000L,
        )
        assertTrue(readyStep.promptReady)
        assertNull(readyStep.state.awaitingResumeSeekMs)
        assertTrue(TvStateLogic.isPromptReady(readyStep.state, PlayerState(positionMs = resumeMs + 250L, playing = true, buffering = false)))
    }

    @Test
    fun delayedSegmentCompletionRebindsOnSameEpisodeRetryAndDropsAfterEpisodeSwitch() = runBlocking {
        val controller = TvSegmentsSessionController()
        var activeSessionId: Long? = 10L
        var fetchCount = 0
        val ep1Deferred = CompletableDeferred<MediaSegments?>()
        val ep2Deferred = CompletableDeferred<MediaSegments?>()

        val ep1Playback1 = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "Sample Show S01E01",
            streamUrl = "https://cdn.example/s01e01-a.mkv",
            external = ActiveExternalPlayback(
                token = "tok1",
                id = "imdb:tt0903747:s01e01",
                title = "Sample Show S01E01",
                imdbId = "tt0903747",
                mediaType = "series",
                season = 1,
                episode = 1,
            ),
            sessionId = 10L,
        )
        val ep1Segs = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 1,
            source = "introdb",
            intro = MediaSegmentSpan(15_000L, 65_000L),
        )
        val ep2Segs = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 2,
            source = "introdb",
            intro = MediaSegmentSpan(90_000L, 145_000L),
        )

        // 1. Start session 10 (S01E01) with in-flight delayed segment lookup.
        controller.loadForPlayback(
            scope = this,
            playback = ep1Playback1,
            currentActiveSessionId = { activeSessionId },
            fetcher = { spec ->
                fetchCount++
                if (spec.episode == 1) ep1Deferred.await() else ep2Deferred.await()
            },
        )
        yield()
        assertEquals(1, fetchCount)
        assertTrue(controller.state.value.loading)

        // 2. Same-episode retry creates session 11 while ep1Deferred is STILL pending -> rebinds without refetch!
        activeSessionId = 11L
        val ep1Retry = ep1Playback1.copy(streamUrl = "https://cdn.example/s01e01-b.mkv", sessionId = 11L)
        controller.loadForPlayback(
            scope = this,
            playback = ep1Retry,
            currentActiveSessionId = { activeSessionId },
            fetcher = {
                fetchCount++
                ep1Deferred.await()
            },
        )
        yield()
        assertEquals(1, fetchCount)

        // Complete delayed ep1 fetch -> lands on rebound session 11, NOT stale session 10!
        ep1Deferred.complete(ep1Segs)
        yield()
        assertEquals(ep1Segs, TvStateLogic.segmentsForSession(controller.state.value, 11L))
        assertNull(TvStateLogic.segmentsForSession(controller.state.value, 10L))

        // 3. Switch to S01E02 (session 12) with delayed fetch, then immediately switch away to S01E03 (session 13).
        activeSessionId = 12L
        val ep2Playback = ep1Playback1.copy(
            title = "Sample Show S01E02",
            external = ep1Playback1.external?.copy(id = "imdb:tt0903747:s01e02", episode = 2),
            sessionId = 12L,
        )
        controller.loadForPlayback(
            scope = this,
            playback = ep2Playback,
            currentActiveSessionId = { activeSessionId },
            fetcher = {
                fetchCount++
                ep2Deferred.await()
            },
        )
        yield()
        assertEquals(2, fetchCount)
        assertNull(TvStateLogic.segmentsForSession(controller.state.value, 12L))

        // Switch to S01E03 (session 13) BEFORE ep2Deferred completes.
        val ep3Deferred = CompletableDeferred<MediaSegments?>()
        activeSessionId = 13L
        val ep3Playback = ep1Playback1.copy(
            title = "Sample Show S01E03",
            external = ep1Playback1.external?.copy(id = "imdb:tt0903747:s01e03", episode = 3),
            sessionId = 13L,
        )
        controller.loadForPlayback(
            scope = this,
            playback = ep3Playback,
            currentActiveSessionId = { activeSessionId },
            fetcher = {
                fetchCount++
                ep3Deferred.await()
            },
        )
        yield()
        ep2Deferred.complete(ep2Segs)
        yield()
        // Late ep2 completion must NEVER leak onto session 13!
        assertNull(TvStateLogic.segmentsForSession(controller.state.value, 13L))
        assertNull(TvStateLogic.segmentsForSession(controller.state.value, 12L))

        val ep3Segs = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 3,
            source = "introdb",
            intro = MediaSegmentSpan(20_000L, 80_000L),
        )
        ep3Deferred.complete(ep3Segs)
        yield()
        assertEquals(ep3Segs, TvStateLogic.segmentsForSession(controller.state.value, 13L))
    }
}
