package com.peartube.receiver

import com.peartube.app.CatalogBrowseItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone

class TvCinemaKitTest {
    @Test
    fun parseRuntimeMsHandlesCommonFormatsAndRejectsUnknown() {
        assertEquals(173L * 60_000L, TvClockLogic.parseRuntimeMs("2h 53m"))
        assertEquals(127L * 60_000L, TvClockLogic.parseRuntimeMs("127 min"))
        assertEquals(60L * 60_000L, TvClockLogic.parseRuntimeMs("1h"))
        assertEquals(45L * 60_000L, TvClockLogic.parseRuntimeMs("45m"))
        assertEquals(95L * 60_000L, TvClockLogic.parseRuntimeMs("95"))
        assertNull(TvClockLogic.parseRuntimeMs(""))
        assertNull(TvClockLogic.parseRuntimeMs("   "))
        assertNull(TvClockLogic.parseRuntimeMs("unknown"))
        assertNull(TvClockLogic.parseRuntimeMs("0 min"))
    }

    @Test
    fun formatDurationShortFormatsHoursAndMinutesCompactly() {
        assertEquals("2h 53m", TvClockLogic.formatDurationShort(173L * 60_000L))
        assertEquals("1h", TvClockLogic.formatDurationShort(60L * 60_000L))
        assertEquals("42m", TvClockLogic.formatDurationShort(42L * 60_000L))
        assertEquals("", TvClockLogic.formatDurationShort(0L))
    }

    @Test
    fun formatEndsAtSupports12h24hAndMidnightRollover() {
        val utc = TimeZone.getTimeZone("UTC")
        val cal = Calendar.getInstance(utc).apply {
            set(2026, Calendar.NOVEMBER, 28, 20, 42, 0)
            set(Calendar.MILLISECOND, 0)
        }
        val nowMs = cal.timeInMillis
        val twoHours53 = 173L * 60_000L
        assertEquals("8:42 PM", TvClockLogic.formatWallClock(nowMs, is24Hour = false, timeZone = utc, locale = Locale.US))
        assertEquals("20:42", TvClockLogic.formatWallClock(nowMs, is24Hour = true, timeZone = utc, locale = Locale.US))
        assertEquals(
            "Ends at 11:35 PM",
            TvClockLogic.formatEndsAt(nowMs, twoHours53, is24Hour = false, timeZone = utc, locale = Locale.US),
        )
        assertEquals(
            "Ends at 23:35",
            TvClockLogic.formatEndsAt(nowMs, twoHours53, is24Hour = true, timeZone = utc, locale = Locale.US),
        )

        // Rollover past midnight: 20:42 + 4h 30m = 1:12 AM
        assertEquals(
            "Ends at 1:12 AM",
            TvClockLogic.formatEndsAt(nowMs, 270L * 60_000L, is24Hour = false, timeZone = utc, locale = Locale.US),
        )
        assertNull(TvClockLogic.formatEndsAt(nowMs, 0L, is24Hour = false, timeZone = utc, locale = Locale.US))
        assertNull(TvClockLogic.formatEndsAt(nowMs, -1000L, is24Hour = false, timeZone = utc, locale = Locale.US))
    }

    @Test
    fun seekStepMsAcceleratesProgressivelyWithHoldRepeatCount() {
        assertEquals(10_000L, TvClockLogic.seekStepMs(0))
        assertEquals(10_000L, TvClockLogic.seekStepMs(2))
        assertEquals(30_000L, TvClockLogic.seekStepMs(3))
        assertEquals(30_000L, TvClockLogic.seekStepMs(6))
        assertEquals(60_000L, TvClockLogic.seekStepMs(7))
        assertEquals(60_000L, TvClockLogic.seekStepMs(12))
        assertEquals(120_000L, TvClockLogic.seekStepMs(13))
        assertEquals(120_000L, TvClockLogic.seekStepMs(40))
    }

    @Test
    fun alphaIndexBucketsMapsLeadingLettersAndSymbolsToFirstIndex() {
        val titles = listOf("2001: A Space Odyssey", "Alien", "Arrival", "Blade Runner", "Dune")
        val buckets = TvClockLogic.alphaIndexBuckets(titles)
        assertEquals(0, buckets['#'])
        assertEquals(1, buckets['A'])
        assertEquals(3, buckets['B'])
        assertEquals(4, buckets['D'])
        assertNull(buckets['C'])
    }

    @Test
    fun homeAndDiscoverDefineAtLeastTenCuratedShelves() {
        assertTrue(TvShelfLogic.HOME_SHELF_SPECS.size >= 20)
        assertTrue(TvShelfLogic.DISCOVER_MOVIE_SHELF_SPECS.size >= 16)
        assertTrue(TvShelfLogic.DISCOVER_SERIES_SHELF_SPECS.size >= 14)
    }

    @Test
    fun formatSeekDeltaFormatsSignedSecondsAndMinutes() {
        assertEquals("+10s", TvClockLogic.formatSeekDelta(10_000L))
        assertEquals("+1m", TvClockLogic.formatSeekDelta(60_000L))
        assertEquals("+1m 30s", TvClockLogic.formatSeekDelta(90_000L))
        assertEquals("-20s", TvClockLogic.formatSeekDelta(-20_000L))
        assertEquals("0s", TvClockLogic.formatSeekDelta(0L))
    }

    @Test
    fun deduplicateShelvesRemovesIntraAndCrossShelfDuplicates() {
        val a = CatalogBrowseItem(id = "tt1", imdbId = "tt0000001", type = "movie", title = "Dune")
        val aUpper = CatalogBrowseItem(id = "TT1", imdbId = "TT0000001", type = "movie", title = "Dune")
        val b = CatalogBrowseItem(id = "tt2", imdbId = "tt0000002", type = "movie", title = "Arrival")
        val c = CatalogBrowseItem(id = "tt3", imdbId = "tt0000003", type = "movie", title = "Blade Runner")
        val shelves = listOf(
            TvCatalogShelf(id = "s1", title = "Trending", type = "movie", items = listOf(a, aUpper, b)),
            TvCatalogShelf(id = "s2", title = "Sci-Fi", type = "movie", items = listOf(b, c)),
        )
        val deduped = TvShelfLogic.deduplicateShelves(shelves)
        assertEquals(listOf("tt0000001", "tt0000002"), deduped[0].items.map { it.imdbId })
        assertEquals(listOf("tt0000003"), deduped[1].items.map { it.imdbId })
    }

    @Test
    fun mergePageItemsPreventsDuplicatesAcrossPaginationAndSiblingShelves() {
        val a = CatalogBrowseItem(id = "tt1", imdbId = "tt0000001", type = "movie", title = "Dune")
        val b = CatalogBrowseItem(id = "tt2", imdbId = "tt0000002", type = "movie", title = "Arrival")
        val c = CatalogBrowseItem(id = "tt3", imdbId = "tt0000003", type = "movie", title = "Interstellar")
        val merged = TvShelfLogic.mergePageItems(
            existing = listOf(a),
            incoming = listOf(a, b, c),
            globalExcludedIds = setOf("tt0000002"),
        )
        assertEquals(listOf("tt0000001", "tt0000003"), merged.map { it.imdbId })
    }

    @Test
    fun recentWatchUpsertMovesToFrontPreservesMetadataAndCapsSize() {
        val first = TvRecentWatchItem(
            id = "ext:yt1",
            kind = "external_video",
            title = "Tech Review",
            externalUrl = "https://youtube.com/watch?v=abc",
            thumbnailUrl = "https://i.ytimg.com/vi/abc/hqdefault.jpg",
            positionMs = 15_000L,
            durationMs = 600_000L,
            watchedAtMs = 100L,
        )
        val second = TvRecentWatchItem(
            id = "cat:tt1234567",
            kind = "catalog",
            title = "The Odyssey",
            imdbId = "tt1234567",
            positionMs = 60_000L,
            durationMs = 9_000_000L,
            watchedAtMs = 200L,
        )
        var list = TvRecentWatchLogic.upsert(emptyList(), first, maxItems = 2)
        list = TvRecentWatchLogic.upsert(list, second, maxItems = 2)
        // Re-watching first updates position, preserves thumbnail, and moves it back to index 0
        list = TvRecentWatchLogic.upsert(
            list,
            TvRecentWatchItem(
                id = "ext:yt1",
                kind = "external_video",
                title = "Tech Review",
                positionMs = 95_000L,
                durationMs = 600_000L,
                watchedAtMs = 300L,
            ),
            maxItems = 2,
        )
        assertEquals(listOf("ext:yt1", "cat:tt1234567"), list.map { it.id })
        assertEquals(95_000L, list[0].positionMs)
        assertEquals("https://i.ytimg.com/vi/abc/hqdefault.jpg", list[0].thumbnailUrl)

        val encoded = TvRecentWatchLogic.toJsonString(list)
        val decoded = TvRecentWatchLogic.fromJsonString(encoded)
        assertEquals(list, decoded)
        assertEquals(emptyList<TvRecentWatchItem>(), TvRecentWatchLogic.fromJsonString("not-valid-json"))
        assertEquals(listOf("cat:tt1234567"), TvRecentWatchLogic.remove(decoded, "ext:yt1").map { it.id })
    }

    @Test
    fun recentWatchExtensiveCapacityFiltersAndRelativeTimeWork() {
        assertTrue(TvRecentWatchLogic.MAX_ITEMS >= 200)
        val movieInProgress = TvRecentWatchItem(
            id = "cat:tt1",
            kind = "catalog",
            title = "Dune",
            mediaType = "movie",
            positionMs = 1_200_000L,
            durationMs = 9_000_000L,
            watchedAtMs = 1_000_000L,
        )
        val finishedVideo = TvRecentWatchItem(
            id = "ext:yt1",
            kind = "external_video",
            title = "Camera Review",
            mediaType = "video",
            positionMs = 595_000L,
            durationMs = 600_000L,
            watchedAtMs = 1_000_000L,
        )
        val items = listOf(movieInProgress, finishedVideo)
        assertEquals(2, TvRecentWatchLogic.filter(items, TvWatchHistoryFilter.All).size)
        assertEquals(listOf("cat:tt1"), TvRecentWatchLogic.filter(items, TvWatchHistoryFilter.InProgress).map { it.id })
        assertEquals(listOf("cat:tt1"), TvRecentWatchLogic.filter(items, TvWatchHistoryFilter.MoviesAndShows).map { it.id })
        assertEquals(listOf("ext:yt1"), TvRecentWatchLogic.filter(items, TvWatchHistoryFilter.Videos).map { it.id })

        val now = 1_700_000_000_000L
        assertEquals("Just now", TvRecentWatchLogic.formatWatchedAgo(now - 30_000L, now))
        assertEquals("15m ago", TvRecentWatchLogic.formatWatchedAgo(now - 15 * 60_000L, now))
        assertEquals("3h ago", TvRecentWatchLogic.formatWatchedAgo(now - 3 * 3_600_000L, now))
        assertEquals("Yesterday", TvRecentWatchLogic.formatWatchedAgo(now - 30 * 3_600_000L, now))
        assertEquals("4d ago", TvRecentWatchLogic.formatWatchedAgo(now - 4 * 86_400_000L, now))
    }

    @Test
    fun searchHistoryDeduplicatesCaseInsensitivelySuggestsAndRoundTripsJson() {
        var hist = TvSearchHistoryLogic.record(emptyList(), "a", nowMs = 10L)
        assertTrue(hist.isEmpty())
        hist = TvSearchHistoryLogic.record(hist, "  Sci-Fi  ", nowMs = 100L)
        hist = TvSearchHistoryLogic.record(hist, "Action", nowMs = 200L)
        hist = TvSearchHistoryLogic.record(hist, "sci-fi", nowMs = 300L)
        assertEquals(listOf("sci-fi", "Action"), hist.map { it.query })
        assertEquals(300L, hist.first().searchedAtMs)

        hist = TvSearchHistoryLogic.record(hist, "Sci-Fi Classics", nowMs = 400L)
        val suggestions = TvSearchHistoryLogic.matchingSuggestions(hist, "sci")
        assertEquals(listOf("Sci-Fi Classics", "sci-fi"), suggestions.map { it.query })

        val json = TvSearchHistoryLogic.toJsonString(hist)
        val decoded = TvSearchHistoryLogic.fromJsonString(json)
        assertEquals(hist, decoded)
        assertEquals(emptyList<TvSearchHistoryEntry>(), TvSearchHistoryLogic.fromJsonString("broken"))
        assertEquals(listOf("Sci-Fi Classics", "Action"), TvSearchHistoryLogic.remove(decoded, "SCI-FI").map { it.query })
    }

    @Test
    fun loopbackThumbUrlRebasesStaleEphemeralPortAcrossRestarts() {
        val rebased = TvImageCache.resolveLoopbackImageUrl(
            rawUrl = "http://127.0.0.1:41234/v1/discover/thumb?url=https%3A%2F%2Fi.ytimg.com%2Fvi%2Fabc%2Fhqdefault.jpg",
            apiUrl = "http://127.0.0.1:52999",
        )
        assertEquals(
            "http://127.0.0.1:52999/v1/discover/thumb?url=https%3A%2F%2Fi.ytimg.com%2Fvi%2Fabc%2Fhqdefault.jpg",
            rebased,
        )
        assertEquals(
            "https://images.metahub.space/background/large/tt1234567/img",
            TvImageCache.resolveLoopbackImageUrl(
                rawUrl = "https://images.metahub.space/background/large/tt1234567/img",
                apiUrl = "http://127.0.0.1:52999",
            ),
        )
    }

    @Test
    fun recentWatchResumePositionEpisodeResolutionAndEpisodeSwitchResetWork() {
        assertEquals("tt1234567", TvRecentWatchLogic.normalizeImdbId("imdb:TT1234567:s01e02"))
        assertEquals("Dragon Ball Super: Beerus", TvRecentWatchLogic.stripEpisodeSuffix("Dragon Ball Super: Beerus S01E02"))
        assertEquals("Dune", TvRecentWatchLogic.stripEpisodeSuffix("Dune"))

        assertEquals(false, TvRecentWatchLogic.isResumable(4_000L, 1_000_000L))
        assertEquals(true, TvRecentWatchLogic.isResumable(187_000L, 1_397_000L))
        assertEquals(false, TvRecentWatchLogic.isResumable(1_375_000L, 1_397_000L))
        assertEquals(false, TvRecentWatchLogic.isResumable(970_000L, 1_000_000L))
        assertEquals(true, TvRecentWatchLogic.isResumable(45_000L, 0L))

        val ep2 = TvRecentWatchItem(
            id = "cat:tt35891234",
            kind = "catalog",
            title = "Dragon Ball Super: Beerus S01E02",
            imdbId = "tt35891234",
            mediaType = "series",
            season = 1,
            episode = 2,
            positionMs = 187_000L,
            durationMs = 1_397_000L,
            watchedAtMs = 1_000L,
        )
        val yt = TvRecentWatchItem(
            id = "ext:yt1",
            kind = "external_video",
            title = "Pickleball Match",
            mediaType = "video",
            externalUrl = "https://www.youtube.com/watch?v=JeGbHLHXx6g",
            positionMs = 420_000L,
            durationMs = 1_800_000L,
            watchedAtMs = 900L,
        )
        val finishedMovie = TvRecentWatchItem(
            id = "cat:tt0000099",
            kind = "catalog",
            title = "Finished Film",
            imdbId = "tt0000099",
            mediaType = "movie",
            positionMs = 5_980_000L,
            durationMs = 6_000_000L,
            watchedAtMs = 800L,
        )
        val list = listOf(ep2, yt, finishedMovie)

        // Exact episode resumes at saved position; another episode starts at 0
        assertEquals(
            187_000L,
            TvRecentWatchLogic.resumePositionMs(list, imdbId = "imdb:tt35891234", season = 1, episode = 2),
        )
        assertEquals(
            0L,
            TvRecentWatchLogic.resumePositionMs(list, imdbId = "tt35891234", season = 1, episode = 1),
        )
        assertEquals(
            420_000L,
            TvRecentWatchLogic.resumePositionMs(list, externalUrl = "https://www.youtube.com/watch?v=JeGbHLHXx6g"),
        )
        assertEquals(
            0L,
            TvRecentWatchLogic.resumePositionMs(list, imdbId = "tt0000099"),
        )

        // Detail page episode resolution prioritizes route > recent > local
        val latest = TvRecentWatchLogic.latestWatchedForImdb(list, "imdb:tt35891234")
        assertEquals(ep2, latest)
        assertEquals(1 to 2, TvRecentWatchLogic.resolveResumeEpisode(null, null, latest, 1, 1))
        assertEquals(2 to 5, TvRecentWatchLogic.resolveResumeEpisode(2, 5, latest, 1, 1))

        // Re-upserting same episode with 0ms keeps saved progress; switching to S01E03 resets it
        val sameEp = TvRecentWatchLogic.upsert(
            list,
            ep2.copy(positionMs = 0L, durationMs = 0L, watchedAtMs = 2_000L),
        )
        assertEquals(187_000L, sameEp.first().positionMs)
        assertEquals(1_397_000L, sameEp.first().durationMs)

        val nextEp = TvRecentWatchLogic.upsert(
            sameEp,
            ep2.copy(
                title = "Dragon Ball Super: Beerus S01E03",
                season = 1,
                episode = 3,
                positionMs = 0L,
                durationMs = 0L,
                watchedAtMs = 3_000L,
            ),
        )
        assertEquals(1, nextEp.first().season)
        assertEquals(3, nextEp.first().episode)
        assertEquals(0L, nextEp.first().positionMs)
        assertEquals(0L, nextEp.first().durationMs)
    }

    @Test
    fun tvShelfShuffleForSessionIsStablePerSeedAndVariesAcrossSessions() {
        val items = (1..16).map { idx ->
            CatalogBrowseItem(id = "imdb:tt00001%02d".format(idx), imdbId = "tt00001%02d".format(idx), type = "movie", title = "Film $idx")
        }

        val first = TvShelfLogic.shuffleForSession(items, sessionSeed = 101L, scopeKey = "home_trending_movies")
        val second = TvShelfLogic.shuffleForSession(items, sessionSeed = 101L, scopeKey = "home_trending_movies")
        assertEquals(first, second)
        assertEquals(items.toSet(), first.toSet())
        assertNotEquals(items, first)

        val differentSeed = TvShelfLogic.shuffleForSession(items, sessionSeed = 202L, scopeKey = "home_trending_movies")
        val differentScope = TvShelfLogic.shuffleForSession(items, sessionSeed = 101L, scopeKey = "home_scifi_movies")
        assertNotEquals(first, differentSeed)
        assertNotEquals(first, differentScope)

        val page0 = TvShelfLogic.shuffleForSession(items.take(8), sessionSeed = 101L, scopeKey = "home_trending_movies")
        val page1 = TvShelfLogic.shuffleForSession(items.drop(6), sessionSeed = 101L, scopeKey = "home_trending_movies:skip:8")
        val merged = TvShelfLogic.mergePageItems(page0, page1)
        assertEquals(page0, merged.take(page0.size))
        assertEquals(items.size, merged.size)
    }
}
