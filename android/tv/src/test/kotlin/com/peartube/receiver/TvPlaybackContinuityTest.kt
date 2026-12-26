package com.peartube.receiver

import com.peartube.app.CatalogEpisode
import com.peartube.app.DiscoverItem
import com.peartube.app.DiscoverWatchCreator
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.Entry
import com.peartube.app.VideoChapter
import com.peartube.app.normalizePlaybackChapters
import com.peartube.app.recordWatchedDiscoverUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TvPlaybackContinuityTest {

    @Test
    fun catalogSeriesQueueFiltersSeasonZeroSpecialsUnlessStartingInSeasonZero() {
        val episodes = listOf(
            CatalogEpisode(id = "imdb:tt0903747:s00e01", season = 0, episode = 1, title = "Special"),
            CatalogEpisode(id = "imdb:tt0903747:s02e01", season = 2, episode = 1, title = "Seven Thirty-Seven"),
            CatalogEpisode(id = "imdb:tt0903747:s01e02", season = 1, episode = 2, title = "Cat's in the Bag..."),
            CatalogEpisode(id = "imdb:tt0903747:s01e01", season = 1, episode = 1, title = "Pilot"),
        )

        val regularQueue = TvStateLogic.buildCatalogSeriesQueue(
            imdbId = "tt0903747",
            showTitle = "Breaking Bad",
            year = 2008,
            episodes = episodes,
            startSeason = 1,
        )
        assertEquals(
            listOf(1 to 1, 1 to 2, 2 to 1),
            regularQueue.map { it.season to it.episode },
        )

        // Cross-season advance goes directly from S01E02 to S02E01
        val started = TvStateLogic.startVideoQueue(regularQueue, startIndex = 1, shuffle = false, label = "Breaking Bad")
        assertEquals(1 to 2, started.currentItem?.season to started.currentItem?.episode)
        assertEquals(2 to 1, started.nextItem?.season to started.nextItem?.episode)

        // Starting explicitly in Season 0 retains Season 0 specials
        val specialsQueue = TvStateLogic.buildCatalogSeriesQueue(
            imdbId = "tt0903747",
            showTitle = "Breaking Bad",
            year = 2008,
            episodes = episodes,
            startSeason = 0,
        )
        assertEquals(
            listOf(0 to 1, 1 to 1, 1 to 2, 2 to 1),
            specialsQueue.map { it.season to it.episode },
        )
    }

    @Test
    fun discoverVideoQueueBuildsAdvancesAndAppendsWithoutLooping() {
        val watched = LinkedHashSet<String>()
        recordWatchedDiscoverUrl(watched, "https://youtube.com/watch?v=v0")

        val watchA = DiscoverWatchResult(
            id = "v1",
            source = "youtube",
            title = "Video One",
            webpageUrl = "https://youtube.com/watch?v=v1",
            creator = DiscoverWatchCreator(name = "Channel A"),
            chapters = listOf(
                VideoChapter(title = "Intro", startSec = 0L, endSec = 25L),
                VideoChapter(title = "Body", startSec = 25L, endSec = 280L),
            ),
            related = listOf(
                DiscoverItem(id = "live", source = "youtube", title = "Live", url = "https://youtube.com/watch?v=live", isLive = true),
                DiscoverItem(id = "seen", source = "youtube", title = "Already Watched", url = "https://youtube.com/watch?v=v0"),
                DiscoverItem(id = "v2", source = "youtube", title = "Video Two", url = "https://youtube.com/watch?v=v2", creatorName = "Channel B"),
                DiscoverItem(id = "v3", source = "rumble", title = "Video Three", url = "https://rumble.com/v3", creatorName = "Channel C"),
            ),
        )

        recordWatchedDiscoverUrl(watched, watchA.webpageUrl)
        val queue = TvStateLogic.buildDiscoverVideoQueue(watchA, watched)
        assertEquals(3, queue.items.size)
        assertEquals(0, queue.currentIndex)
        assertEquals(TvVideoQueueItemKind.DiscoverVideo, queue.currentItem?.kind)
        assertEquals("https://youtube.com/watch?v=v1", queue.currentItem?.discoverUrl)
        assertEquals("https://youtube.com/watch?v=v2", queue.nextItem?.discoverUrl)

        // Verify chapters normalize cleanly for TV scrub bar & skip prompts
        val chapters = normalizePlaybackChapters(emptyList(), watchA.chapters, durationMs = 300_000L)
        assertEquals(2, chapters.size)
        assertEquals(25_000L, chapters[0].endMs)

        // EOF auto-advance returns next DiscoverVideo item
        val autoNext = TvStateLogic.nextItemForAutoAdvance(TvPlaybackKind.External, queue)
        assertNotNull(autoNext)
        assertEquals(TvVideoQueueItemKind.DiscoverVideo, autoNext?.kind)
        assertEquals("https://youtube.com/watch?v=v2", autoNext?.discoverUrl)

        // Advance and append related from v2 without re-adding v1 or v3
        val stepped = TvStateLogic.advanceVideoQueue(queue)
        assertEquals(1, stepped.currentIndex)
        recordWatchedDiscoverUrl(watched, "https://youtube.com/watch?v=v2")
        val watchB = DiscoverWatchResult(
            id = "v2",
            source = "youtube",
            title = "Video Two",
            webpageUrl = "https://youtube.com/watch?v=v2",
            related = listOf(
                DiscoverItem(id = "v1-loop", source = "youtube", title = "Video One", url = "https://youtube.com/watch?v=v1"),
                DiscoverItem(id = "v3-dup", source = "rumble", title = "Video Three", url = "https://rumble.com/v3"),
                DiscoverItem(id = "v4", source = "youtube", title = "Video Four", url = "https://youtube.com/watch?v=v4"),
            ),
        )
        val extended = TvStateLogic.appendDiscoverRelatedToQueue(stepped, watchB, watched)
        assertEquals(
            listOf(
                "https://youtube.com/watch?v=v1",
                "https://youtube.com/watch?v=v2",
                "https://rumble.com/v3",
                "https://youtube.com/watch?v=v4",
            ),
            extended.items.map { it.discoverUrl },
        )
    }

    @Test
    fun standaloneMovieClearsStaleQueueAndStopsWhileActiveEpisodeMatchesSession() {
        val ep1 = TvVideoQueueItem(
            kind = TvVideoQueueItemKind.External,
            title = "Show · S01E01",
            externalId = "imdb:tt0903747:s01e01",
            imdbId = "tt0903747",
            mediaType = "series",
            season = 1,
            episode = 1,
        )
        val ep2 = ep1.copy(title = "Show · S01E02", externalId = "imdb:tt0903747:s01e02", episode = 2)
        val activeSeriesQueue = TvStateLogic.startVideoQueue(listOf(ep1, ep2), startIndex = 0, label = "Show")
        assertTrue(activeSeriesQueue.hasNext)

        // Playing a standalone movie clears the active series queue -> stops at EOF
        val movieItem = TvVideoQueueItem.fromCatalogMovie(imdbId = "tt0133093", title = "The Matrix", year = 1999)
        val afterMovie = TvStateLogic.attachPendingQueueToStandalonePlay(activeSeriesQueue, movieItem)
        assertTrue(afterMovie.items.isEmpty())
        assertFalse(afterMovie.hasNext)
        assertNull(TvStateLogic.nextItemForAutoAdvance(TvPlaybackKind.External, afterMovie))

        // Active playback matching check used by ensureSeriesQueueForActivePlayback (replaces dead-code curQueue.currentItem check)
        val activeEpPlayback = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "Breaking Bad S01E02",
            streamUrl = "http://127.0.0.1:8174/stream/1",
            entry = Entry(
                key = "ext-stream:abc",
                id = "imdb:tt0903747:s01e02",
                title = "Breaking Bad S01E02",
                size = 0L,
                sha256 = "",
                local = false,
                streamUrl = "http://127.0.0.1:8174/stream/1",
                season = 1,
                episode = 2,
            ),
            external = ActiveExternalPlayback(
                id = "imdb:tt0903747:s01e02",
                imdbId = "tt0903747",
                mediaType = "series",
                season = 1,
                episode = 2,
            ),
        )
        assertTrue(TvStateLogic.isActivePlaybackSameEpisode(activeEpPlayback, "tt0903747", 1, 2))
        assertFalse(TvStateLogic.isActivePlaybackSameEpisode(activeEpPlayback, "tt0903747", 1, 3))
        assertFalse(TvStateLogic.isActivePlaybackSameEpisode(activeEpPlayback, "tt9999999", 1, 2))
        assertFalse(TvStateLogic.isActivePlaybackSameEpisode(null, "tt0903747", 1, 2))
    }

    @Test
    fun fallbackNextEpisodeSeedsSeriesQueueWhenCatalogMetadataIsMissing() {
        assertEquals(1 to 5, TvStateLogic.parseSeasonEpisodeFromTitle("Dragon Ball S01E05 1080p"))
        assertEquals(2 to 12, TvStateLogic.parseSeasonEpisodeFromTitle("Dragon.Ball.2x12.mkv"))
        assertNull(TvStateLogic.parseSeasonEpisodeFromTitle("The Matrix 1999 2160p"))

        // Dragon Ball tt0088509 has no Season 1 metadata in Cinemeta: fallback still queues S01E02
        val pair = TvStateLogic.buildFallbackNextEpisodeQueue(
            imdbId = "tt0088509",
            showTitle = "Dragon Ball S01E01",
            year = 1986,
            season = 1,
            episode = 1,
        )
        assertEquals(2, pair.size)
        assertEquals("Dragon Ball · S01E01", pair[0].title)
        assertEquals("Dragon Ball · S01E02", pair[1].title)
        assertEquals("imdb:tt0088509:s01e02", pair[1].externalId)
        assertEquals("tt0088509", pair[1].imdbId)
        assertEquals(1, pair[1].season)
        assertEquals(2, pair[1].episode)

        // Ended external episode with empty queue still resolves next episode via fallbackNextEpisodeItem
        val endedDragonBall = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "Dragon Ball S01E01",
            streamUrl = "http://127.0.0.1:8174/stream/db1",
            external = ActiveExternalPlayback(
                id = "imdb:tt0088509:s01e01",
                imdbId = "tt0088509",
                mediaType = "series",
                season = 1,
                episode = 1,
            ),
        )
        val fallbackNext = TvStateLogic.fallbackNextEpisodeItem(endedDragonBall)
        assertNotNull(fallbackNext)
        assertEquals(1, fallbackNext?.season)
        assertEquals(2, fallbackNext?.episode)
        assertEquals("imdb:tt0088509:s01e02", fallbackNext?.externalId)

        // Ended raw external search result with SxxEyy only in title also resolves next episode
        val endedTitleOnlyEp = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "Dragon Ball S01E04 1080p",
            streamUrl = "http://127.0.0.1:8174/stream/db4",
            external = ActiveExternalPlayback(
                id = "ext:db4",
                imdbId = "",
                mediaType = "series",
                season = null,
                episode = null,
            ),
        )
        val titleOnlyNext = TvStateLogic.fallbackNextEpisodeItem(endedTitleOnlyEp)
        assertNotNull(titleOnlyNext)
        assertEquals(1, titleOnlyNext?.season)
        assertEquals(5, titleOnlyNext?.episode)
        assertEquals("Dragon Ball S01E05", titleOnlyNext?.query)

        // Movies, Discover videos, and Cast sessions NEVER synthesize a fake next episode
        val moviePlay = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "The Matrix",
            streamUrl = "http://127.0.0.1:8174/stream/m1",
            external = ActiveExternalPlayback(id = "imdb:tt0133093", imdbId = "tt0133093", mediaType = "movie"),
        )
        assertNull(TvStateLogic.fallbackNextEpisodeItem(moviePlay))

        val ytPlay = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "YouTube Video S01E01 Review",
            streamUrl = "http://127.0.0.1:8174/stream/yt1",
            external = ActiveExternalPlayback(
                id = "yt1",
                discoverUrl = "https://youtube.com/watch?v=abc",
                discoverSource = "youtube",
            ),
        )
        assertNull(TvStateLogic.fallbackNextEpisodeItem(ytPlay))

        val castPlay = TvActivePlayback(
            kind = TvPlaybackKind.Cast,
            title = "Dragon Ball S01E01",
            streamUrl = "http://127.0.0.1:8174/stream/c1",
        )
        assertNull(TvStateLogic.fallbackNextEpisodeItem(castPlay))
    }

    @Test
    fun backCancelsAPendingChapterScrubBeforeTheHudOrPlaybackReactsToIt() {
        assertEquals(
            "playing with the HUD up: Back only cancels the scrub",
            TvStateLogic.PlayerBack.CancelScrub,
            TvStateLogic.playerBackAction(scrubPending = true, upNextCountdown = false, sheetOpen = false, skipPromptWithHudHidden = false, hudVisibleWhilePlaying = true),
        )
        assertEquals(
            "paused: Back cancels the scrub, it does not stop playback",
            TvStateLogic.PlayerBack.CancelScrub,
            TvStateLogic.playerBackAction(scrubPending = true, upNextCountdown = false, sheetOpen = false, skipPromptWithHudHidden = false, hudVisibleWhilePlaying = false),
        )
        assertEquals(
            TvStateLogic.PlayerBack.HideHud,
            TvStateLogic.playerBackAction(scrubPending = false, upNextCountdown = false, sheetOpen = false, skipPromptWithHudHidden = false, hudVisibleWhilePlaying = true),
        )
        assertEquals(
            TvStateLogic.PlayerBack.Stop,
            TvStateLogic.playerBackAction(scrubPending = false, upNextCountdown = false, sheetOpen = false, skipPromptWithHudHidden = false, hudVisibleWhilePlaying = false),
        )
    }

    @Test
    fun discoverTitlesGetAFurthestPositionKeyToo() {
        assertEquals("lib:1", TvStateLogic.chapterFurthestKey("lib:1", ""))
        assertEquals("ext:https://youtube.com/watch?v=a", TvStateLogic.chapterFurthestKey(null, "https://youtube.com/watch?v=a"))
        assertEquals(
            "a quality switch changes the synthetic entry key, not the Discover key",
            "ext:https://youtube.com/watch?v=a",
            TvStateLogic.chapterFurthestKey("discover-watch:a:720p", "https://youtube.com/watch?v=a"),
        )
        assertNull(TvStateLogic.chapterFurthestKey(null, ""))
    }
}
