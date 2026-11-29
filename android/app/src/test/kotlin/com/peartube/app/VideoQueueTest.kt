package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale
import kotlin.random.Random

class VideoQueueTest {
    private fun episodeItem(season: Int, ep: Int, show: String = "Breaking Bad"): VideoQueueItem {
        val code = "S%02dE%02d".format(Locale.ROOT, season, ep)
        val entry = Entry(
            key = "ep-$season-$ep",
            id = "imdb:tt0903747:s%02de%02d".format(Locale.ROOT, season, ep),
            title = "$show $code",
            size = 1_500_000_000L,
            sha256 = "sha-$season-$ep",
            local = true,
            streamUrl = "http://127.0.0.1:8175/blob/$season/$ep",
            season = season,
            episode = ep,
            seriesKey = "imdb:tt0903747",
            baseTitle = show,
        )
        return VideoQueueItem.fromEntry(
            entry = entry,
            showTitle = show,
            subtitle = "Episode $ep",
            imdbId = "tt0903747",
        )
    }

    private fun catalogMovie(imdbId: String, title: String, year: Int): VideoQueueItem =
        VideoQueueItem.fromCatalogMovie(imdbId = imdbId, title = title, year = year)

    @Test
    fun sequentialStartAndAdvance() {
        val items = (1..4).map { episodeItem(1, it) }
        val started = VideoQueueLogic.start(items, startIndex = 1, shuffle = false, label = "Breaking Bad")
        assertEquals(1, started.currentIndex)
        assertFalse(started.shuffleMode)
        assertEquals("Breaking Bad", started.sourceLabel)
        assertEquals("ep-1-2", started.currentItem?.entry?.key)
        assertEquals("ep-1-3", started.nextItem?.entry?.key)
        assertEquals(2, started.upNextCount)
        assertTrue(started.hasNext)

        val step2 = VideoQueueLogic.advance(started)
        assertNotNull(step2)
        assertEquals(2, step2?.currentIndex)
        assertEquals("ep-1-3", step2?.currentItem?.entry?.key)
        assertEquals(1, step2?.upNextCount)

        val step3 = step2?.let { VideoQueueLogic.advance(it) }
        assertNotNull(step3)
        assertEquals(3, step3?.currentIndex)
        assertFalse(step3?.hasNext ?: true)
        assertNull(step3?.let { VideoQueueLogic.advance(it) })
    }

    @Test
    fun shuffleStartReordersAllEpisodes() {
        val items = (1..10).map { episodeItem(1, it) }
        val shuffled = VideoQueueLogic.start(items, startIndex = 0, shuffle = true, label = "Breaking Bad", random = Random(42))
        assertTrue(shuffled.shuffleMode)
        assertEquals(0, shuffled.currentIndex)
        assertEquals(items.map { it.queueKey }.toSet(), shuffled.items.map { it.queueKey }.toSet())
        assertTrue(shuffled.items.map { it.queueKey } != items.map { it.queueKey })
        assertEquals(9, shuffled.upNextCount)
    }

    @Test
    fun enqueueSeedsActiveVideoOrStartsWhenIdle() {
        val movieA = catalogMovie("tt0133093", "The Matrix", 1999)
        val movieB = catalogMovie("tt1375666", "Inception", 2010)
        val movieC = catalogMovie("tt0816692", "Interstellar", 2014)

        // Idle: starts immediately
        val (idleState, shouldStart) = VideoQueueLogic.enqueue(VideoQueueState(), movieA)
        assertTrue(shouldStart)
        assertEquals(listOf(movieA), idleState.items)
        assertEquals(0, idleState.currentIndex)

        // Single active video with empty queue: seeds index 0 with active video and appends movieB
        val (seededState, shouldStartSeeded) = VideoQueueLogic.enqueue(
            state = VideoQueueState(),
            item = movieB,
            activePlayingItem = movieA,
        )
        assertFalse(shouldStartSeeded)
        assertEquals(listOf(movieA, movieB), seededState.items)
        assertEquals(0, seededState.currentIndex)

        // Play next inserts directly after currentIndex
        val (playNextState, shouldStartPlayNext) = VideoQueueLogic.enqueue(
            state = seededState,
            item = movieC,
            playNext = true,
        )
        assertFalse(shouldStartPlayNext)
        assertEquals(listOf(movieA, movieC, movieB), playNextState.items)
        assertEquals(0, playNextState.currentIndex)
    }

    @Test
    fun jumpRemoveShuffleUpcomingAndClearUpcoming() {
        val items = (1..6).map { episodeItem(1, it) }
        var state = VideoQueueLogic.start(items, startIndex = 1, shuffle = false, label = "Show")

        // Remove item before current adjusts currentIndex
        state = VideoQueueLogic.remove(state, 0)
        assertEquals(0, state.currentIndex)
        assertEquals("ep-1-2", state.currentItem?.entry?.key)

        // Remove current item is a no-op
        val unchanged = VideoQueueLogic.remove(state, 0)
        assertEquals(state, unchanged)

        // Shuffle upcoming preserves current and shuffles tail
        val beforeTail = state.upcomingItems.map { it.queueKey }
        val shuffled = VideoQueueLogic.shuffleUpcoming(state, random = Random(7))
        assertTrue(shuffled.shuffleMode)
        assertEquals("ep-1-2", shuffled.currentItem?.entry?.key)
        assertEquals(beforeTail.toSet(), shuffled.upcomingItems.map { it.queueKey }.toSet())

        // Jump to index 3
        val jumped = VideoQueueLogic.jump(shuffled, 3)
        assertNotNull(jumped)
        assertEquals(3, jumped?.currentIndex)

        // Clear upcoming keeps through currentIndex
        val cleared = jumped?.let { VideoQueueLogic.clearUpcoming(it) }
        assertNotNull(cleared)
        assertEquals(0, cleared?.upNextCount)
        assertFalse(cleared?.hasNext ?: true)
    }

    @Test
    fun catalogEpisodeFactoryFormatsCanonicalIdAndCode() {
        val ep = CatalogEpisode(
            id = "",
            season = 2,
            episode = 5,
            title = "Breakage",
        )
        val item = VideoQueueItem.fromCatalogEpisode(
            imdbId = "tt0903747",
            showTitle = "Breaking Bad",
            year = 2008,
            ep = ep,
            posterUrl = "https://example.com/p.jpg",
        )
        assertEquals("imdb:tt0903747:s02e05", item.id)
        assertEquals("tt0903747", item.imdbId)
        assertEquals("series", item.mediaType)
        assertEquals("Breaking Bad · S02E05", item.title)
        assertEquals("Breakage", item.subtitle)
        assertEquals("S02E05", item.episodeCode)
        assertTrue(item.isExternal)
    }
}
