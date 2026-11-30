package com.peartube.receiver

import com.peartube.app.CatalogEpisode
import com.peartube.app.Entry
import com.peartube.app.LibraryCatalog
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

class TvVideoQueueTest {
    private fun episodeEntry(
        key: String,
        imdb: String,
        show: String,
        season: Int,
        episode: Int,
        streamUrl: String = "http://127.0.0.1:8174/v1/blob/$key",
    ): Entry = Entry(
        key = key,
        id = "imdb:$imdb:s%02de%02d".format(season, episode),
        title = "$show S%02dE%02d".format(season, episode),
        size = 500_000_000L,
        sha256 = "",
        local = true,
        streamUrl = streamUrl,
        season = season,
        episode = episode,
        seriesKey = "imdb:$imdb",
        baseTitle = show,
        year = "2008",
    )

    private fun movieEntry(
        key: String,
        id: String,
        title: String,
        year: String? = "1999",
    ): Entry = Entry(
        key = key,
        id = id,
        title = title,
        size = 2_000_000_000L,
        sha256 = "",
        local = true,
        streamUrl = "http://127.0.0.1:8174/v1/blob/$key",
        baseTitle = title,
        year = year,
    )

    @Test
    fun prewarmPayloadAndResultParseMatchServerContract() {
        val payload = buildExternalPrewarmPayload(
            id = "imdb:tt0903747:s01e02",
            imdbId = "tt0903747",
            type = "SERIES",
            title = "Breaking Bad",
            year = 2008,
            season = 1,
            episode = 2,
            preferExternal = true,
        )
        assertEquals("imdb:tt0903747:s01e02", payload.getString("id"))
        assertEquals("tt0903747", payload.getString("imdbId"))
        assertEquals("series", payload.getString("type"))
        assertEquals("Breaking Bad", payload.getString("title"))
        assertEquals(2008, payload.getInt("year"))
        assertEquals(1, payload.getInt("season"))
        assertEquals(2, payload.getInt("episode"))
        assertTrue(payload.getBoolean("preferExternal"))
        assertFalse(payload.has("query"))

        val okRes = TvExternalPrewarmResult.from(
            JSONObject()
                .put("ok", true)
                .put("id", "imdb:tt0903747:s01e02")
                .put("mode", "external")
                .put("cached", true),
        )
        assertTrue(okRes.ok)
        assertEquals("imdb:tt0903747:s01e02", okRes.id)
        assertEquals("external", okRes.mode)
        assertTrue(okRes.cached)
        assertNull(okRes.reason)

        val errRes = TvExternalPrewarmResult.from(
            JSONObject()
                .put("ok", false)
                .put("id", "")
                .put("reason", "Missing canonical media id"),
        )
        assertFalse(errRes.ok)
        assertEquals("Missing canonical media id", errRes.reason)
    }

    @Test
    fun librarySeriesQueueSortsSequentiallyAndSupportsShuffleAcrossAllEpisodes() {
        val entries = listOf(
            episodeEntry("k-s2e1", "tt0903747", "Breaking Bad", 2, 1),
            episodeEntry("k-s1e3", "tt0903747", "Breaking Bad", 1, 3),
            episodeEntry("k-s1e1", "tt0903747", "Breaking Bad", 1, 1),
            episodeEntry("k-s1e2", "tt0903747", "Breaking Bad", 1, 2),
            episodeEntry("k-s2e2", "tt0903747", "Breaking Bad", 2, 2),
            episodeEntry("k-unplayable", "tt0903747", "Breaking Bad", 2, 3, streamUrl = ""),
        )
        val catalog = LibraryCatalog.build(entries)
        val tile = catalog.series.firstOrNull()
        assertNotNull(tile)

        val ordered = TvStateLogic.buildLibrarySeriesQueue(tile ?: return)
        assertEquals(5, ordered.size)
        assertEquals(
            listOf(1 to 1, 1 to 2, 1 to 3, 2 to 1, 2 to 2),
            ordered.map { it.season to it.episode },
        )
        assertTrue(ordered.all { it.kind == TvVideoQueueItemKind.Local })

        // Sequential start from S01E02 (index 1)
        val seq = TvStateLogic.startVideoQueue(ordered, startIndex = 1, shuffle = false, label = "Breaking Bad")
        assertEquals(1, seq.currentIndex)
        assertFalse(seq.shuffleMode)
        assertEquals("Breaking Bad", seq.sourceLabel)
        assertEquals(1 to 2, seq.currentItem?.season to seq.currentItem?.episode)
        assertEquals(1 to 3, seq.nextItem?.season to seq.nextItem?.episode)
        assertEquals(3, seq.remainingCount)
        assertTrue(seq.hasNext)

        // Shuffled start across all episodes preserves exact set and marks shuffleMode = true
        val shuf = TvStateLogic.startVideoQueue(
            items = ordered,
            startIndex = 0,
            shuffle = true,
            label = "Breaking Bad",
            random = Random(42),
        )
        assertEquals(0, shuf.currentIndex)
        assertTrue(shuf.shuffleMode)
        assertEquals(5, shuf.items.size)
        assertEquals(
            ordered.map { it.entry?.key }.toSet(),
            shuf.items.map { it.entry?.key }.toSet(),
        )
        assertNotEquals(ordered.map { it.entry?.key }, shuf.items.map { it.entry?.key })
    }

    @Test
    fun catalogSeriesQueuePairsLocalCopiesAndKeepsExternalCanonicalIds() {
        val localEp1 = episodeEntry("k-s1e1", "tt0903747", "Breaking Bad", 1, 1)
        val localTile = LibraryCatalog.build(listOf(localEp1)).series.first()

        val catalogEps = listOf(
            CatalogEpisode(id = "imdb:tt0903747:s01e03", season = 1, episode = 3, title = "...And the Bag's in the River"),
            CatalogEpisode(id = "imdb:tt0903747:s01e01", season = 1, episode = 1, title = "Pilot", inLibrary = true),
            CatalogEpisode(id = "imdb:tt0903747:s01e02", season = 1, episode = 2, title = "Cat's in the Bag..."),
        )

        val queueItems = TvStateLogic.buildCatalogSeriesQueue(
            imdbId = "tt0903747",
            showTitle = "Breaking Bad",
            year = 2008,
            episodes = catalogEps,
            localTile = localTile,
        )
        assertEquals(3, queueItems.size)
        assertEquals(listOf(1, 2, 3), queueItems.map { it.episode })

        // S01E01 matched local copy -> Local; S01E02 & S01E03 -> External
        assertEquals(TvVideoQueueItemKind.Local, queueItems[0].kind)
        assertEquals("k-s1e1", queueItems[0].entry?.key)
        assertEquals(TvVideoQueueItemKind.External, queueItems[1].kind)
        assertEquals("imdb:tt0903747:s01e02", queueItems[1].externalId)
        assertEquals("tt0903747", queueItems[1].imdbId)
        assertEquals(TvVideoQueueItemKind.External, queueItems[2].kind)

        val started = TvStateLogic.startVideoQueue(queueItems, startIndex = 0, shuffle = false, label = "Breaking Bad")
        val prewarm = TvStateLogic.itemToPrewarm(started)
        assertEquals(TvVideoQueueItemKind.External, prewarm?.kind)
        assertEquals("imdb:tt0903747:s01e02", prewarm?.externalId)
    }

    @Test
    fun manualEnqueueSupportsIdleSinglePlaybackActiveQueueAndPlayNext() {
        val m1 = TvVideoQueueItem.fromLibraryEntry(movieEntry("m1", "imdb:tt0133093", "The Matrix", "1999"))
        val m2 = TvVideoQueueItem.fromCatalogMovie(imdbId = "tt0816692", title = "Interstellar", year = 2014)
        val m3 = TvVideoQueueItem.fromLibraryEntry(movieEntry("m3", "clip:demo", "Demo Clip", null))

        // 1. Enqueue while idle keeps currentIndex = -1 and builds pending queue
        var q = TvVideoQueueState()
        q = TvStateLogic.enqueueVideo(q, m1, activePlayback = null, playNext = false)
        q = TvStateLogic.enqueueVideo(q, m2, activePlayback = null, playNext = false)
        q = TvStateLogic.enqueueVideo(q, m3, activePlayback = null, playNext = true)
        assertEquals(-1, q.currentIndex)
        assertFalse(q.isActive)
        assertEquals(listOf(m3.title, m1.title, m2.title), q.items.map { it.title })
        assertEquals(3, q.remainingCount)
        assertEquals(m3, TvStateLogic.itemToPrewarm(q))

        // 2. Starting a standalone movie attaches pending queued videos right behind it
        val m0 = TvVideoQueueItem.fromLibraryEntry(movieEntry("m0", "imdb:tt0083658", "Blade Runner", "1982"))
        val attached = TvStateLogic.attachPendingQueueToStandalonePlay(q, m0)
        assertEquals(0, attached.currentIndex)
        assertEquals(listOf(m0.title, m3.title, m1.title, m2.title), attached.items.map { it.title })
        assertEquals(m3, attached.nextItem)

        // 3. Standalone play with NO pending queue stays empty (single-video playback untouched)
        val standalone = TvStateLogic.attachPendingQueueToStandalonePlay(TvVideoQueueState(), m0)
        assertTrue(standalone.items.isEmpty())
        assertFalse(standalone.hasNext)

        // 4. Enqueue while playing a single local video wraps active playback as index 0
        val activeLocal = TvActivePlayback(
            kind = TvPlaybackKind.Local,
            title = "Blade Runner",
            streamUrl = "http://127.0.0.1:8174/v1/blob/m0",
            entry = movieEntry("m0", "imdb:tt0083658", "Blade Runner", "1982"),
        )
        val seeded = TvStateLogic.enqueueVideo(TvVideoQueueState(), m2, activePlayback = activeLocal, playNext = false)
        assertEquals(0, seeded.currentIndex)
        assertEquals(2, seeded.items.size)
        assertEquals("Blade Runner", seeded.currentItem?.title)
        assertEquals("Interstellar", seeded.nextItem?.title)

        // 5. Enqueue with playNext = true on active queue inserts right after currentIndex
        val withPlayNext = TvStateLogic.enqueueVideo(seeded, m3, activePlayback = activeLocal, playNext = true)
        assertEquals(listOf("Blade Runner", "Demo Clip", "Interstellar"), withPlayNext.items.map { it.title })
        assertEquals(0, withPlayNext.currentIndex)

        // 6. Enqueue while Cast is active leaves Cast untouched (pending queue with currentIndex = -1)
        val activeCast = TvActivePlayback(
            kind = TvPlaybackKind.Cast,
            title = "Phone Cast",
            streamUrl = "http://127.0.0.1:8175/cast/1",
            castCommandSeq = 7L,
        )
        val castQueued = TvStateLogic.enqueueVideo(TvVideoQueueState(), m1, activePlayback = activeCast, playNext = false)
        assertEquals(-1, castQueued.currentIndex)
        assertEquals(listOf("The Matrix"), castQueued.items.map { it.title })
    }

    @Test
    fun queueAdvanceJumpRemoveShuffleUpcomingClearAndEofAutoAdvanceIsolation() {
        val items = (1..6).map { ep ->
            TvVideoQueueItem.fromLibraryEntry(
                episodeEntry("k-$ep", "tt0903747", "Breaking Bad", 1, ep),
                titleOverride = "Breaking Bad · S01E0$ep",
            )
        }
        var q = TvStateLogic.startVideoQueue(items, startIndex = 1, shuffle = false, label = "Breaking Bad")
        assertEquals(1, q.currentIndex)

        // Shuffle upcoming preserves indices 0..1 and shuffles 2..5
        val shuffledUp = TvStateLogic.shuffleUpcomingVideoQueue(q, random = Random(99))
        assertTrue(shuffledUp.shuffleMode)
        assertEquals(q.items.take(2), shuffledUp.items.take(2))
        assertEquals(q.items.drop(2).toSet(), shuffledUp.items.drop(2).toSet())
        assertNotEquals(q.items.drop(2), shuffledUp.items.drop(2))

        // Remove before currentIndex shifts currentIndex down by 1
        val removedBefore = TvStateLogic.removeVideoQueueItem(q, 0)
        assertEquals(0, removedBefore.currentIndex)
        assertEquals("Breaking Bad · S01E02", removedBefore.currentItem?.title)

        // Removing the currently playing item is a safe no-op
        val removedCurrent = TvStateLogic.removeVideoQueueItem(q, 1)
        assertEquals(q, removedCurrent)

        // Remove after currentIndex preserves currentIndex
        val removedAfter = TvStateLogic.removeVideoQueueItem(q, 2)
        assertEquals(1, removedAfter.currentIndex)
        assertEquals("Breaking Bad · S01E04", removedAfter.nextItem?.title)

        // Advance and jump
        q = TvStateLogic.advanceVideoQueue(q)
        assertEquals(2, q.currentIndex)
        assertEquals("Breaking Bad · S01E03", q.currentItem?.title)

        q = TvStateLogic.jumpVideoQueue(q, 4)
        assertEquals(4, q.currentIndex)
        assertEquals("Breaking Bad · S01E05", q.currentItem?.title)
        assertEquals("Breaking Bad · S01E06", q.nextItem?.title)

        // EOF auto-advance returns nextItem for Local & External, NEVER for Cast or single-video/end-of-queue
        assertEquals("Breaking Bad · S01E06", TvStateLogic.nextItemForAutoAdvance(TvPlaybackKind.Local, q)?.title)
        assertEquals("Breaking Bad · S01E06", TvStateLogic.nextItemForAutoAdvance(TvPlaybackKind.External, q)?.title)
        assertNull(TvStateLogic.nextItemForAutoAdvance(TvPlaybackKind.Cast, q))
        assertNull(TvStateLogic.nextItemForAutoAdvance(TvPlaybackKind.Local, TvVideoQueueState()))

        // Clear upcoming keeps only current item at index 0 -> no auto-advance on EOF
        val cleared = TvStateLogic.clearUpcomingVideoQueue(q)
        assertEquals(1, cleared.items.size)
        assertEquals(0, cleared.currentIndex)
        assertEquals("Breaking Bad · S01E05", cleared.currentItem?.title)
        assertFalse(cleared.hasNext)
        assertNull(TvStateLogic.nextItemForAutoAdvance(TvPlaybackKind.Local, cleared))
        assertNull(TvStateLogic.itemToPrewarm(cleared))
    }
}
