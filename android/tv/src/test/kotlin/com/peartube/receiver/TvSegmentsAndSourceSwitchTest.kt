package com.peartube.receiver

import com.peartube.app.BufferingStallTracker
import com.peartube.app.Entry
import com.peartube.app.ExternalPlayResult
import com.peartube.app.MediaSegmentSpan
import com.peartube.app.MediaSegments
import com.peartube.app.SkipPrompt
import com.peartube.app.SkipPromptKind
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
    fun hudReplacementPreservesTwoItemShuffledMixedQueueAndEnforcesAtomicMovieAndEpisodeIdentity() {
        val movieItem = TvVideoQueueItem(
            kind = TvVideoQueueItemKind.External,
            title = "The Matrix",
            externalId = "imdb:tt0133093",
            imdbId = "tt0133093",
            mediaType = "movie",
            showTitle = "The Matrix",
            year = 1999,
        )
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
        val twoItemShuffledMovieQueue = TvVideoQueueState(
            items = listOf(movieItem, otherShow),
            currentIndex = 0,
            shuffleMode = true,
            sourceLabel = "Shuffled Movie Mix",
        )
        val activeMoviePlayback = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "The Matrix",
            streamUrl = "https://cdn.example/matrix-1.mkv",
            sessionId = 41L,
        )
        val movieHudTarget = TvExternalSourcesTarget(
            id = "imdb:tt0133093",
            imdbId = "tt0133093",
            type = "movie",
            title = "The Matrix",
            year = 1999,
            replacePlaybackSessionId = 41L,
            replaceQueueItem = movieItem,
        )

        // 1. Movie HUD external candidate with S01E03 in provider filename MUST stay an atomic movie (null S/E)!
        val externalMovieWithEpisodeFilename = ExternalPlayResult(
            mode = "external",
            streamUrl = "https://cdn.example/The.Matrix.S01E03.2160p.mkv",
            provider = "torbox",
            token = "tok-movie-ext",
            filename = "The.Matrix.S01E03.2160p.mkv",
        )
        val movieExtTransition = TvStateLogic.applyExternalPickerTransition(
            queue = twoItemShuffledMovieQueue,
            activePlayback = activeMoviePlayback,
            target = movieHudTarget,
            playResult = externalMovieWithEpisodeFilename,
            candidateDisplayTitle = "The.Matrix.S01E03.2160p.mkv",
        )
        val (queueAfterMovieExt, playAfterMovieExt) = requireNotNull(movieExtTransition)
        assertEquals(twoItemShuffledMovieQueue, queueAfterMovieExt)
        assertNull(playAfterMovieExt.external?.season)
        assertNull(playAfterMovieExt.external?.episode)
        assertEquals("movie", playAfterMovieExt.external?.mediaType)
        assertEquals("imdb:tt0133093", playAfterMovieExt.external?.id)
        val movieExtSpec = TvStateLogic.segmentsLookupSpec(playAfterMovieExt)
        assertEquals("segments:tt0133093:movie", movieExtSpec?.mediaKey)
        assertTrue(movieExtSpec?.isMovie == true)
        assertNull(movieExtSpec?.season)
        assertNull(movieExtSpec?.episode)

        // 2. External resolve returning a PearTube entry tagged with S01E03 / wrong IMDb MUST stay atomic movie!
        val misTaggedP2pMovie = sampleEntry(
            key = "p2p-movie-blob",
            id = "imdb:tt9999999:s01e03",
            title = "The.Matrix.S01E03.Remux.mkv",
            season = 1,
            episode = 3,
            baseTitle = "Wrong Series",
        )
        val movieP2pTransition = TvStateLogic.applyExternalPickerTransition(
            queue = twoItemShuffledMovieQueue,
            activePlayback = activeMoviePlayback,
            target = movieHudTarget,
            playResult = ExternalPlayResult(
                mode = "peartube",
                entry = misTaggedP2pMovie,
                filename = "The.Matrix.S01E03.Remux.mkv",
            ),
        )
        val (queueAfterMovieP2p, playAfterMovieP2p) = requireNotNull(movieP2pTransition)
        assertEquals(twoItemShuffledMovieQueue, queueAfterMovieP2p)
        assertEquals("p2p-movie-blob", playAfterMovieP2p.entry?.key)
        assertEquals("imdb:tt0133093", playAfterMovieP2p.entry?.id)
        assertNull(playAfterMovieP2p.entry?.season)
        assertNull(playAfterMovieP2p.entry?.episode)
        val movieP2pSpec = TvStateLogic.segmentsLookupSpec(playAfterMovieP2p)
        assertEquals("segments:tt0133093:movie", movieP2pSpec?.mediaKey)
        assertTrue(movieP2pSpec?.isMovie == true)

        // 3. Two-item shuffled mixed episode queue: catalog upgrade blocked, stale async rejected, conflicting tags overridden.
        val twoItemShuffledMixedQueue = TvVideoQueueState(
            items = listOf(ep3, otherShow),
            currentIndex = 0,
            shuffleMode = true,
            sourceLabel = "Shuffled Mix",
        )
        val activeEpPlayback = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "Sample Show S01E03",
            streamUrl = "https://cdn.example/s01e03.mkv",
            sessionId = 42L,
        )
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
        val epHudTarget = TvExternalSourcesTarget(
            id = "imdb:tt0903747:s01e03",
            imdbId = "tt0903747",
            type = "series",
            title = "Sample Show",
            season = 1,
            episode = 3,
            replacePlaybackSessionId = 42L,
            replaceQueueItem = ep3,
        )
        // Stale async completion after session change or queue advance returns null.
        assertNull(
            TvStateLogic.applyExternalPickerTransition(
                queue = twoItemShuffledMixedQueue,
                activePlayback = activeEpPlayback.copy(sessionId = 99L),
                target = epHudTarget,
                playResult = ExternalPlayResult(mode = "external", streamUrl = "https://cdn.example/late.mkv", token = "late"),
            ),
        )
        assertNull(
            TvStateLogic.applyExternalPickerTransition(
                queue = twoItemShuffledMixedQueue.copy(currentIndex = 1),
                activePlayback = activeEpPlayback,
                target = epHudTarget,
                playResult = ExternalPlayResult(mode = "external", streamUrl = "https://cdn.example/late.mkv", token = "late"),
            ),
        )
        // Library / Global P2P replacement with conflicting episode S01E04 keeps atomic target S01E03 & blob key.
        val conflictingP2pEp = sampleEntry(
            key = "p2p-blob-key-conflict",
            id = "imdb:tt9999999:s01e04",
            title = "Wrong Show S01E04.mkv",
            season = 1,
            episode = 4,
            baseTitle = "Wrong Show",
        )
        val epP2pTransition = TvStateLogic.applyExternalPickerTransition(
            queue = twoItemShuffledMixedQueue,
            activePlayback = activeEpPlayback,
            target = epHudTarget,
            playResult = ExternalPlayResult(mode = "peartube", entry = conflictingP2pEp),
        )
        val (queueAfterEpP2p, playAfterEpP2p) = requireNotNull(epP2pTransition)
        assertEquals(twoItemShuffledMixedQueue, queueAfterEpP2p)
        assertEquals("p2p-blob-key-conflict", playAfterEpP2p.entry?.key)
        assertEquals("imdb:tt0903747:s01e03", playAfterEpP2p.entry?.id)
        assertEquals(1, playAfterEpP2p.entry?.season)
        assertEquals(3, playAfterEpP2p.entry?.episode)
        assertEquals("segments:tt0903747:s1e3", TvStateLogic.segmentsLookupSpec(playAfterEpP2p)?.mediaKey)
    }

    @Test
    fun readinessRequiresRealPresentationAckSupersedesPendingResumeOnUserSeekAndKeepsStallRecovery() {
        // 1. Master-clock movement BEFORE any presented picture must NOT mark prompt ready!
        val clockMovedWithoutPresentation = TvStateLogic.advancePromptReadiness(
            current = TvPromptReadinessState(),
            snap = PlayerState(
                positionMs = 2_500L,
                durationMs = 2_700_000L,
                playing = true,
                buffering = false,
                videoWidth = 1920,
                presentedFrames = 0L,
                presentedSeekGeneration = 0L,
                requestedSeekGeneration = 0L,
            ),
        )
        assertFalse(clockMovedWithoutPresentation.promptReady)
        assertFalse(clockMovedWithoutPresentation.state.hasPresentedFrame)

        // Once first picture is genuinely presented (`presentedFrames > 0`), prompts become ready.
        val firstPresented = TvStateLogic.advancePromptReadiness(
            current = clockMovedWithoutPresentation.state,
            snap = PlayerState(
                positionMs = 2_600L,
                durationMs = 2_700_000L,
                playing = true,
                buffering = false,
                videoWidth = 1920,
                presentedFrames = 1L,
                presentedSeekGeneration = 0L,
                requestedSeekGeneration = 0L,
            ),
        )
        assertTrue(firstPresented.promptReady)

        // 2. Resume seek to 30 minutes (1_800_000ms), then user seeks to 20s (20_000ms) while resume is awaiting!
        val resume30m = 1_800_000L
        var readiness = TvPromptReadinessState(pendingSeekMs = resume30m)
        val stallTracker = BufferingStallTracker(
            sustainedStallMs = 15_000L,
            startupStallMs = 15_000L,
            seekGraceMs = 4_000L,
        )

        val issued = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(positionMs = 0L, durationMs = 2_700_000L, playing = true, buffering = false),
            nowUptimeMs = 1_000L,
        )
        assertEquals(resume30m, issued.seekToMs)
        assertEquals(1L, issued.state.awaitingSeekGeneration)
        assertFalse(issued.promptReady)
        stallTracker.notifySeek(1_000L)
        readiness = issued.state

        // Synchronous target echo AND master-clock tick before generation 1 presents: still NOT ready.
        val prePresentSnap = PlayerState(
            positionMs = resume30m + 500L,
            durationMs = 2_700_000L,
            playing = true,
            buffering = false,
            presentedFrames = 1L,
            presentedSeekGeneration = 0L,
            requestedSeekGeneration = 1L,
        )
        val echoStep = TvStateLogic.advancePromptReadiness(readiness, prePresentSnap)
        assertFalse(echoStep.promptReady)
        readiness = echoStep.state

        // User seeks to 20s while 30m resume is still awaiting -> supersedes 30m resume with generation 2!
        readiness = TvStateLogic.onUserSeek(readiness, prePresentSnap)
        assertNull(readiness.pendingSeekMs)
        assertEquals(2L, readiness.awaitingSeekGeneration)

        // Late presentation from superseded generation 1 must NOT unlock generation 2.
        val staleGen1 = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(
                positionMs = resume30m,
                durationMs = 2_700_000L,
                playing = true,
                buffering = false,
                presentedFrames = 2L,
                presentedSeekGeneration = 1L,
                requestedSeekGeneration = 2L,
            ),
        )
        assertFalse(staleGen1.promptReady)

        // Continuous buffering after seek still triggers BufferingStallTracker without marking ready.
        var stallReason: String? = null
        var nowMs = 2_000L
        while (nowMs <= 30_000L) {
            val bufSnap = PlayerState(
                positionMs = 20_000L,
                durationMs = 2_700_000L,
                playing = true,
                buffering = true,
                presentedFrames = 2L,
                presentedSeekGeneration = 1L,
                requestedSeekGeneration = 2L,
            )
            assertFalse(TvStateLogic.advancePromptReadiness(readiness, bufSnap).promptReady)
            val reason = stallTracker.onSample(
                nowMs = nowMs,
                buffering = true,
                positionMs = 20_000L,
                paused = false,
                seeking = false,
                ended = false,
            )
            if (reason != null && stallReason == null) stallReason = reason
            nowMs += 1_000L
        }
        assertNotNull("Continuous buffering after seek must reach automatic StreamRecovery", stallReason)

        // Real presentation ack for generation 2 at 20s IMMEDIATELY enables prompts at 20s (never waits for 30m)!
        val ackGen2At20s = TvStateLogic.advancePromptReadiness(
            current = readiness,
            snap = PlayerState(
                positionMs = 20_100L,
                durationMs = 2_700_000L,
                playing = true,
                buffering = false,
                presentedFrames = 3L,
                presentedSeekGeneration = 2L,
                requestedSeekGeneration = 2L,
                lastPresentedPtsMs = 20_000L,
            ),
        )
        assertTrue(ackGen2At20s.promptReady)
        assertTrue(
            TvStateLogic.isPromptReady(
                ackGen2At20s.state,
                PlayerState(
                    positionMs = 20_100L,
                    buffering = false,
                    presentedFrames = 3L,
                    presentedSeekGeneration = 2L,
                    requestedSeekGeneration = 2L,
                ),
            ),
        )
    }

    @Test
    fun creditsConfirmReadsFreshPositionAndFailsClosedInsidePostCreditsOrChangedSession() {
        val dur = 50L * 60_000L // 3_000_000ms
        val segs = MediaSegments(
            imdbId = "tt0903747",
            season = 1,
            episode = 1,
            source = "introdb",
            outro = MediaSegmentSpan(startMs = dur - 180_000L, endMs = dur - 60_000L),
            postCredits = MediaSegmentSpan(startMs = dur - 60_000L, endMs = dur),
        )
        val queue = TvVideoQueueState(
            items = listOf(
                TvVideoQueueItem(
                    kind = TvVideoQueueItemKind.External,
                    title = "Show · S01E01",
                    externalId = "imdb:tt0903747:s01e01",
                    imdbId = "tt0903747",
                    season = 1,
                    episode = 1,
                ),
                TvVideoQueueItem(
                    kind = TvVideoQueueItemKind.External,
                    title = "Show · S01E02",
                    externalId = "imdb:tt0903747:s01e02",
                    imdbId = "tt0903747",
                    season = 1,
                    episode = 2,
                ),
            ),
            currentIndex = 0,
        )
        val visibleCreditsPrompt = SkipPrompt(
            kind = SkipPromptKind.CreditsNextEpisode,
            label = "Skip Credits · Next Episode",
            targetMs = null,
            actionIsNext = true,
            key = "segment:outro:${dur - 180_000L}",
            subtitle = "Show · S01E02",
        )
        val nextKey = queue.nextItem?.prewarmDedupeKey

        // Positive control: fresh native position still inside outro -> confirmed!
        assertTrue(
            TvStateLogic.shouldConfirmCreditsAdvance(
                prompt = visibleCreditsPrompt,
                expectedHandle = 100L,
                liveHandle = 100L,
                expectedSessionId = 55L,
                liveSessionId = 55L,
                expectedNextKey = nextKey,
                liveQueue = queue,
                freshSnap = PlayerState(positionMs = dur - 120_000L, durationMs = dur, buffering = false),
                discoverChapters = emptyList(),
                isEpisode = true,
                isDiscoverVideo = false,
                isCast = false,
                liveSegments = segs,
            ),
        )

        // Old visible credits card clicked right after native playback crossed into postCredits -> FAIL CLOSED!
        assertFalse(
            TvStateLogic.shouldConfirmCreditsAdvance(
                prompt = visibleCreditsPrompt,
                expectedHandle = 100L,
                liveHandle = 100L,
                expectedSessionId = 55L,
                liveSessionId = 55L,
                expectedNextKey = nextKey,
                liveQueue = queue,
                freshSnap = PlayerState(positionMs = dur - 55_000L, durationMs = dur, buffering = false),
                discoverChapters = emptyList(),
                isEpisode = true,
                isDiscoverVideo = false,
                isCast = false,
                liveSegments = segs,
            ),
        )

        // Changed handle, changed session, changed next item, or failed native read -> FAIL CLOSED!
        assertFalse(
            TvStateLogic.shouldConfirmCreditsAdvance(
                prompt = visibleCreditsPrompt,
                expectedHandle = 100L,
                liveHandle = 101L,
                expectedSessionId = 55L,
                liveSessionId = 55L,
                expectedNextKey = nextKey,
                liveQueue = queue,
                freshSnap = PlayerState(positionMs = dur - 120_000L, durationMs = dur, buffering = false),
                discoverChapters = emptyList(),
                isEpisode = true,
                isDiscoverVideo = false,
                isCast = false,
                liveSegments = segs,
            ),
        )
        assertFalse(
            TvStateLogic.shouldConfirmCreditsAdvance(
                prompt = visibleCreditsPrompt,
                expectedHandle = 100L,
                liveHandle = 100L,
                expectedSessionId = 55L,
                liveSessionId = 56L,
                expectedNextKey = nextKey,
                liveQueue = queue,
                freshSnap = PlayerState(positionMs = dur - 120_000L, durationMs = dur, buffering = false),
                discoverChapters = emptyList(),
                isEpisode = true,
                isDiscoverVideo = false,
                isCast = false,
                liveSegments = segs,
            ),
        )
        assertFalse(
            TvStateLogic.shouldConfirmCreditsAdvance(
                prompt = visibleCreditsPrompt,
                expectedHandle = 100L,
                liveHandle = 100L,
                expectedSessionId = 55L,
                liveSessionId = 55L,
                expectedNextKey = "other-next-item",
                liveQueue = queue,
                freshSnap = PlayerState(positionMs = dur - 120_000L, durationMs = dur, buffering = false),
                discoverChapters = emptyList(),
                isEpisode = true,
                isDiscoverVideo = false,
                isCast = false,
                liveSegments = segs,
            ),
        )
        assertFalse(
            TvStateLogic.shouldConfirmCreditsAdvance(
                prompt = visibleCreditsPrompt,
                expectedHandle = 100L,
                liveHandle = 100L,
                expectedSessionId = 55L,
                liveSessionId = 55L,
                expectedNextKey = nextKey,
                liveQueue = queue,
                freshSnap = null,
                discoverChapters = emptyList(),
                isEpisode = true,
                isDiscoverVideo = false,
                isCast = false,
                liveSegments = segs,
            ),
        )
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
