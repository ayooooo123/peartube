package com.peartube.app

import com.peartube.shared.BecauseYouWatchedLogic
import com.peartube.shared.CatalogShelf
import com.peartube.shared.CatalogShelfLogic
import com.peartube.shared.CatalogShelvesEngine
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import com.peartube.shared.SimilarTitlesLogic
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CatalogShelfLogicTest {

    @Test
    fun curatedShelfSpecCountsAndUniqueness() {
        assertEquals(20, CatalogShelfLogic.HOME_SHELF_SPECS.size)
        assertEquals(16, CatalogShelfLogic.DISCOVER_MOVIE_SHELF_SPECS.size)
        assertEquals(14, CatalogShelfLogic.DISCOVER_SERIES_SHELF_SPECS.size)
        assertEquals(15, CatalogShelfLogic.DISCOVER_GENRES.size)

        assertEquals(20, CatalogShelfLogic.HOME_SHELF_SPECS.map { it.id }.toSet().size)
        assertEquals(16, CatalogShelfLogic.DISCOVER_MOVIE_SHELF_SPECS.map { it.id }.toSet().size)
        assertEquals(14, CatalogShelfLogic.DISCOVER_SERIES_SHELF_SPECS.map { it.id }.toSet().size)
        assertEquals("" to "All", CatalogShelfLogic.DISCOVER_GENRES.first())

        assertTrue(CatalogShelfLogic.HOME_SHELF_SPECS.any { it.type == "movie" })
        assertTrue(CatalogShelfLogic.HOME_SHELF_SPECS.any { it.type == "series" })
        assertTrue(CatalogShelfLogic.DISCOVER_MOVIE_SHELF_SPECS.all { it.type == "movie" })
        assertTrue(CatalogShelfLogic.DISCOVER_SERIES_SHELF_SPECS.all { it.type == "series" })
    }

    @Test
    fun deduplicateShelvesEnforcesZeroCrossShelfDuplicatesAndExclusions() {
        val dune = CatalogBrowseItem(id = "imdb:tt1160419", imdbId = "tt1160419", type = "movie", title = "Dune", year = 2021)
        val duneUpper = CatalogBrowseItem(id = "imdb:TT1160419", imdbId = "TT1160419", type = "movie", title = "Dune", year = 2021)
        val arrival = CatalogBrowseItem(id = "imdb:tt2543164", imdbId = "tt2543164", type = "movie", title = "Arrival", year = 2016)
        val bladeRunner = CatalogBrowseItem(id = "imdb:tt1856101", imdbId = "tt1856101", type = "movie", title = "Blade Runner 2049", year = 2017)
        val noImdb1 = CatalogBrowseItem(id = "custom:1", imdbId = "", type = "movie", title = "Indie Film", year = 2023)
        val noImdb2 = CatalogBrowseItem(id = "custom:2", imdbId = "", type = "movie", title = "  indie film ", year = 2023)

        val shelves = listOf(
            CatalogShelf(id = "s1", title = "Trending", type = "movie", items = listOf(dune, arrival, noImdb1)),
            CatalogShelf(id = "s2", title = "Sci-Fi", type = "movie", items = listOf(duneUpper, bladeRunner, noImdb2)),
        )

        val deduped = CatalogShelfLogic.deduplicateShelves(shelves)
        assertEquals(listOf("tt1160419", "tt2543164", ""), deduped[0].items.map { it.imdbId })
        assertEquals(listOf("tt1856101"), deduped[1].items.map { it.imdbId })

        val allKeys = deduped.flatMap { it.items }.map { CatalogShelfLogic.normalizedKey(it) }
        assertEquals(allKeys.size, allKeys.toSet().size)

        val withExclusions = CatalogShelfLogic.deduplicateShelves(
            rawShelves = shelves,
            excludedIds = setOf("imdb:TT2543164"),
        )
        assertEquals(listOf("tt1160419", ""), withExclusions[0].items.map { it.imdbId })
        assertEquals(listOf("tt1856101"), withExclusions[1].items.map { it.imdbId })
    }

    @Test
    fun mergePageItemsPreservesExistingAndHonorsGlobalExclusions() {
        val a = CatalogBrowseItem(id = "tt1", imdbId = "tt0000001", type = "movie", title = "Dune")
        val b = CatalogBrowseItem(id = "tt2", imdbId = "tt0000002", type = "movie", title = "Arrival")
        val c = CatalogBrowseItem(id = "tt3", imdbId = "tt0000003", type = "movie", title = "Interstellar")
        val d = CatalogBrowseItem(id = "tt4", imdbId = "tt0000004", type = "movie", title = "Solaris")

        val merged = CatalogShelfLogic.mergePageItems(
            existing = listOf(a),
            incoming = listOf(a.copy(imdbId = "TT0000001"), b, c, d),
            globalExcludedIds = setOf("tt0000002", "imdb:TT0000004"),
        )
        assertEquals(listOf("tt0000001", "tt0000003"), merged.map { it.imdbId })
    }

    @Test
    fun recentWatchUpsertResetsProgressOnEpisodeSwitchAndCapsAtMaxItems() {
        val ep1 = RecentWatchEntry(
            id = "imdb:tt0903747",
            kind = "catalog",
            title = "Breaking Bad",
            subtitle = "S01E01",
            imdbId = "tt0903747",
            mediaType = "series",
            season = 1,
            episode = 1,
            genres = listOf("Crime", "Drama"),
            positionMs = 1_500_000L,
            durationMs = 3_000_000L,
            watchedAtMs = 1000L,
        )
        val afterEp1 = RecentWatchStoreLogic.upsert(emptyList(), ep1)
        assertEquals(1, afterEp1.size)
        assertEquals(1_500_000L, afterEp1.first().positionMs)

        // Same episode with 0 position preserves prior progress and metadata
        val sameEpRefresh = ep1.copy(positionMs = 0L, durationMs = 0L, genres = emptyList(), watchedAtMs = 2000L)
        val afterRefresh = RecentWatchStoreLogic.upsert(afterEp1, sameEpRefresh)
        assertEquals(1_500_000L, afterRefresh.first().positionMs)
        assertEquals(3_000_000L, afterRefresh.first().durationMs)
        assertEquals(listOf("Crime", "Drama"), afterRefresh.first().genres)

        // Switching to S01E02 resets positionMs and durationMs while keeping genres
        val ep2 = ep1.copy(
            subtitle = "S01E02",
            season = 1,
            episode = 2,
            genres = emptyList(),
            positionMs = 0L,
            durationMs = 0L,
            watchedAtMs = 3000L,
        )
        val afterEp2 = RecentWatchStoreLogic.upsert(afterRefresh, ep2)
        assertEquals(1, afterEp2.size)
        assertEquals(1, afterEp2.first().season)
        assertEquals(2, afterEp2.first().episode)
        assertEquals(0L, afterEp2.first().positionMs)
        assertEquals(0L, afterEp2.first().durationMs)
        assertEquals(listOf("Crime", "Drama"), afterEp2.first().genres)

        // Cap enforcement at MAX_ITEMS (200)
        var list = emptyList<RecentWatchEntry>()
        for (i in 1..210) {
            list = RecentWatchStoreLogic.upsert(
                list,
                RecentWatchEntry(
                    id = "item:$i",
                    kind = "catalog",
                    title = "Title $i",
                    watchedAtMs = i.toLong(),
                ),
            )
        }
        assertEquals(RecentWatchStoreLogic.MAX_ITEMS, list.size)
        assertEquals("item:210", list.first().id)

        val removed = RecentWatchStoreLogic.remove(list, "item:210")
        assertEquals(RecentWatchStoreLogic.MAX_ITEMS - 1, removed.size)
        assertEquals("item:209", removed.first().id)
    }

    @Test
    fun recentWatchResumableThresholdsAndJsonRoundTrip() {
        val tooEarly = RecentWatchEntry(id = "a", kind = "library", title = "A", positionMs = 4_000L, durationMs = 1_000_000L)
        val inProgress = RecentWatchEntry(id = "b", kind = "catalog", title = "B", positionMs = 120_000L, durationMs = 1_000_000L)
        val unknownDur = RecentWatchEntry(id = "c", kind = "external_video", title = "C", positionMs = 30_000L, durationMs = 0L)
        val completed = RecentWatchEntry(id = "d", kind = "library", title = "D", positionMs = 960_000L, durationMs = 1_000_000L)

        assertFalse(RecentWatchStoreLogic.isResumable(tooEarly))
        assertEquals(0L, RecentWatchStoreLogic.resumePositionMs(tooEarly))

        assertTrue(RecentWatchStoreLogic.isResumable(inProgress))
        assertEquals(120_000L, RecentWatchStoreLogic.resumePositionMs(inProgress))

        assertTrue(RecentWatchStoreLogic.isResumable(unknownDur))
        assertEquals(30_000L, RecentWatchStoreLogic.resumePositionMs(unknownDur))

        assertFalse(RecentWatchStoreLogic.isResumable(completed))
        assertEquals(0L, RecentWatchStoreLogic.resumePositionMs(completed))

        val rich = RecentWatchEntry(
            id = "imdb:tt1375666",
            kind = "catalog",
            title = "Inception",
            subtitle = "2010",
            imdbId = "tt1375666",
            mediaType = "movie",
            entryKey = "k:1",
            externalUrl = "",
            source = "torrentio",
            backdropUrl = "https://images.metahub.space/background/medium/tt1375666/img",
            thumbnailUrl = "https://images.metahub.space/poster/medium/tt1375666/img",
            year = 2010,
            season = null,
            episode = null,
            genres = listOf("Sci-Fi", "Action"),
            positionMs = 420_000L,
            durationMs = 8_880_000L,
            watchedAtMs = 9_999L,
        )
        val encoded = RecentWatchStoreLogic.toJsonString(listOf(rich, unknownDur))
        val decoded = RecentWatchStoreLogic.fromJsonString(encoded)
        assertEquals(2, decoded.size)
        assertEquals(rich, decoded.first())
        assertEquals(emptyList<RecentWatchEntry>(), RecentWatchStoreLogic.fromJsonString("{not valid json"))
    }

    @Test
    fun becauseYouWatchedSelectsDistinctGenreAnchorsAndExcludesWatchedIds() {
        val recent = listOf(
            // External video (no imdbId) -> skipped
            RecentWatchEntry(
                id = "extvid:1",
                kind = "external_video",
                title = "Tech Talk",
                mediaType = "video",
                watchedAtMs = 6000L,
            ),
            // No genres -> skipped
            RecentWatchEntry(
                id = "imdb:tt0000010",
                kind = "catalog",
                title = "No Genre Movie",
                imdbId = "tt0000010",
                mediaType = "movie",
                genres = emptyList(),
                watchedAtMs = 5500L,
            ),
            // Anchor 1: Movie Sci-Fi
            RecentWatchEntry(
                id = "imdb:tt1160419",
                kind = "catalog",
                title = "Dune",
                imdbId = "TT1160419",
                mediaType = "movie",
                genres = listOf("Sci-Fi", "Adventure"),
                watchedAtMs = 5000L,
            ),
            // Duplicate (movie, Sci-Fi) -> skipped by genre dedup
            RecentWatchEntry(
                id = "imdb:tt0816692",
                kind = "library",
                title = "Interstellar",
                imdbId = "tt0816692",
                mediaType = "movie",
                genres = listOf("Sci-Fi", "Drama"),
                watchedAtMs = 4000L,
            ),
            // Anchor 2: Series Sci-Fi (different mediaType from movie Sci-Fi -> kept, strips episode suffix!)
            RecentWatchEntry(
                id = "imdb:tt3230854",
                kind = "catalog",
                title = "The Expanse · S02E05",
                imdbId = "imdb:tt3230854",
                mediaType = "series",
                season = 2,
                episode = 5,
                genres = listOf("Sci-Fi", "Drama"),
                watchedAtMs = 3000L,
            ),
            // Anchor 3: Movie Thriller
            RecentWatchEntry(
                id = "imdb:tt1392214",
                kind = "library",
                title = "Prisoners",
                imdbId = "tt1392214",
                mediaType = "movie",
                genres = listOf("Thriller", "Crime"),
                watchedAtMs = 2000L,
            ),
            // Anchor 4: Movie Comedy (exceeds maxShelves = 3)
            RecentWatchEntry(
                id = "imdb:tt2278388",
                kind = "catalog",
                title = "The Grand Budapest Hotel",
                imdbId = "tt2278388",
                mediaType = "movie",
                genres = listOf("Comedy"),
                watchedAtMs = 1000L,
            ),
        )

        val allSpecs = BecauseYouWatchedLogic.buildSpecs(recent, typeFilter = null, maxShelves = 3)
        assertEquals(3, allSpecs.size)
        assertEquals("byw_tt1160419", allSpecs[0].id)
        assertEquals("Because you watched Dune", allSpecs[0].title)
        assertEquals("movie", allSpecs[0].type)
        assertEquals("imdbRating", allSpecs[0].list)
        assertEquals("Sci-Fi", allSpecs[0].genre)
        assertEquals("tt1160419", allSpecs[0].seedImdb)

        assertEquals("byw_tt3230854", allSpecs[1].id)
        assertEquals("Because you watched The Expanse", allSpecs[1].title)
        assertEquals("series", allSpecs[1].type)
        assertEquals("Sci-Fi", allSpecs[1].genre)
        assertEquals("tt3230854", allSpecs[1].seedImdb)

        assertEquals("byw_tt1392214", allSpecs[2].id)
        assertEquals("Because you watched Prisoners", allSpecs[2].title)
        assertEquals("Thriller", allSpecs[2].genre)
        assertEquals("tt1392214", allSpecs[2].seedImdb)

        val movieSpecs = BecauseYouWatchedLogic.buildSpecs(recent, typeFilter = "movie", maxShelves = 3)
        assertEquals(listOf("byw_tt1160419", "byw_tt1392214", "byw_tt2278388"), movieSpecs.map { it.id })

        val seriesSpecs = BecauseYouWatchedLogic.buildSpecs(recent, typeFilter = "series", maxShelves = 3)
        assertEquals(listOf("byw_tt3230854"), seriesSpecs.map { it.id })

        val watchedIds = BecauseYouWatchedLogic.watchedImdbIds(recent)
        assertEquals(
            setOf("tt0000010", "tt1160419", "tt0816692", "tt3230854", "tt1392214", "tt2278388"),
            watchedIds,
        )

        // Watched IDs are excluded when deduplicating recommendation shelves
        val recShelf = CatalogShelf(
            id = "byw_tt1160419",
            title = "Because you watched Dune",
            type = "movie",
            list = "imdbRating",
            genre = "Sci-Fi",
            items = listOf(
                CatalogBrowseItem(id = "tt1160419", imdbId = "tt1160419", type = "movie", title = "Dune"),
                CatalogBrowseItem(id = "tt0816692", imdbId = "tt0816692", type = "movie", title = "Interstellar"),
                CatalogBrowseItem(id = "tt2543164", imdbId = "tt2543164", type = "movie", title = "Arrival"),
            ),
        )
        val filtered = CatalogShelfLogic.deduplicateShelves(listOf(recShelf), excludedIds = watchedIds)
        assertEquals(listOf("tt2543164"), filtered.single().items.map { it.imdbId })
    }

    @Test
    fun shuffleForSessionIsDeterministicPerSeedVariesAcrossSeedsAndPreservesPaginationPrefix() {
        val items = (1..20).map { i ->
            CatalogBrowseItem(id = "imdb:tt00000%02d".format(i), imdbId = "tt00000%02d".format(i), type = "movie", title = "Movie $i")
        }

        // Single-element and empty lists stay unchanged
        assertEquals(emptyList<CatalogBrowseItem>(), CatalogShelfLogic.shuffleForSession(emptyList<CatalogBrowseItem>(), 123L, "scope"))
        assertEquals(listOf(items.first()), CatalogShelfLogic.shuffleForSession(listOf(items.first()), 123L, "scope"))

        // Same seed + scope -> identical permutation
        val run1 = CatalogShelfLogic.shuffleForSession(items, sessionSeed = 42L, scopeKey = "home_trending_movies:p0")
        val run2 = CatalogShelfLogic.shuffleForSession(items, sessionSeed = 42L, scopeKey = "home_trending_movies:p0")
        assertEquals(run1, run2)
        assertEquals(items.toSet(), run1.toSet())
        assertNotEquals(items, run1)

        // Different seed -> different order; different scope -> different order
        val otherSeed = CatalogShelfLogic.shuffleForSession(items, sessionSeed = 9999L, scopeKey = "home_trending_movies:p0")
        val otherScope = CatalogShelfLogic.shuffleForSession(items, sessionSeed = 42L, scopeKey = "home_action_movies:p0")
        assertNotEquals(run1, otherSeed)
        assertNotEquals(run1, otherScope)

        // Pagination prefix stability: page 0 prefix stays intact when page 1 is shuffled and merged
        val page0 = CatalogShelfLogic.shuffleForSession(items.take(10), sessionSeed = 42L, scopeKey = "home_trending_movies:p0")
        val page1 = CatalogShelfLogic.shuffleForSession(items.drop(8), sessionSeed = 42L, scopeKey = "home_trending_movies:skip:10")
        val merged = CatalogShelfLogic.mergePageItems(page0, page1)
        assertEquals(page0, merged.take(page0.size))
        assertEquals(items.size, merged.size)
        assertEquals(items.toSet(), merged.toSet())
    }

    @Test
    fun similarListsArePinnedOnlyAfterAFinalEngineAnswer() {
        // A provisional engine list (film-series lookup still pending) must be asked for again.
        assertFalse(SimilarTitlesLogic.canPinSimilar(hasImdb = true, engineProvisional = true))
        // Relay unreachable: the genre-row fallback is shown but not kept.
        assertFalse(SimilarTitlesLogic.canPinSimilar(hasImdb = true, engineProvisional = null))
        assertTrue(SimilarTitlesLogic.canPinSimilar(hasImdb = true, engineProvisional = false))
        assertTrue(SimilarTitlesLogic.canPinSimilar(hasImdb = false, engineProvisional = null))
        val parsed = CatalogBrowseResult.from(
            org.json.JSONObject("""{"items":[],"source":"cinemeta","provisional":true}"""),
            null,
        )
        assertTrue(parsed.provisional)
    }

    @Test
    fun similarTitlesBuildQuerySpecsNormalizesGenresAndHandlesFallbacks() {
        val multi = SimilarTitlesLogic.buildQuerySpecs(
            mediaType = "Series",
            genres = listOf("Science Fiction", "Action & Adventure", "Drama"),
        )
        assertEquals(
            listOf(
                SimilarTitlesLogic.SimilarQuerySpec("series", "top", "Sci-Fi"),
                SimilarTitlesLogic.SimilarQuerySpec("series", "imdbRating", "Sci-Fi"),
                SimilarTitlesLogic.SimilarQuerySpec("series", "top", "Action"),
            ),
            multi,
        )

        val single = SimilarTitlesLogic.buildQuerySpecs(
            mediaType = "movie",
            genres = listOf("Sci-Fi & Fantasy", "Sci-Fi"),
        )
        assertEquals(
            listOf(
                SimilarTitlesLogic.SimilarQuerySpec("movie", "top", "Sci-Fi"),
                SimilarTitlesLogic.SimilarQuerySpec("movie", "imdbRating", "Sci-Fi"),
            ),
            single,
        )

        val fallback = SimilarTitlesLogic.buildQuerySpecs(
            mediaType = "movie",
            genres = listOf("UnknownGenre"),
        )
        assertEquals(
            listOf(
                SimilarTitlesLogic.SimilarQuerySpec("movie", "top", ""),
                SimilarTitlesLogic.SimilarQuerySpec("movie", "imdbRating", ""),
            ),
            fallback,
        )
    }

    @Test
    fun similarTitlesRankExcludesSelfDeduplicatesRicherMetadataAndRanksByRelevance() {
        val selfByImdb = CatalogBrowseItem(
            id = "imdb:TT1160419",
            imdbId = "imdb:TT1160419:s01e01",
            type = "movie",
            title = "Dune: Part One",
            year = 2021,
            rating = "8.5",
            genres = listOf("Sci-Fi", "Adventure"),
        )
        val selfByTitle = CatalogBrowseItem(
            id = "custom:dune",
            imdbId = "",
            type = "movie",
            title = "  dune ",
            year = 2021,
            rating = "8.5",
            genres = listOf("Sci-Fi", "Adventure"),
        )
        val strongSparse = CatalogBrowseItem(
            id = "imdb:tt2543164",
            imdbId = "tt2543164",
            type = "movie",
            title = "Arrival",
            year = 2016,
            genres = listOf("Sci-Fi"),
        )
        val strongRich = CatalogBrowseItem(
            id = "imdb:tt2543164",
            imdbId = "TT2543164",
            type = "movie",
            title = "Arrival",
            year = 2020,
            rating = "8.9",
            poster = "https://img/arrival.jpg",
            backdrop = "https://img/arrival-bg.jpg",
            description = "Linguist communicates with visitors.",
            genres = listOf("Science Fiction", "Adventure"),
        )
        val mediumMatch = CatalogBrowseItem(
            id = "imdb:tt1856101",
            imdbId = "tt1856101",
            type = "movie",
            title = "Blade Runner 2049",
            year = 2017,
            rating = "8.0",
            genres = listOf("Sci-Fi", "Drama"),
        )
        val weakMatch = CatalogBrowseItem(
            id = "imdb:tt0107048",
            imdbId = "tt0107048",
            type = "movie",
            title = "Groundhog Day",
            year = 1993,
            rating = "6.0",
            genres = listOf("Comedy"),
        )

        val ranked = SimilarTitlesLogic.rankSimilar(
            targetImdbId = "tt1160419",
            targetTitle = "Dune",
            targetType = "movie",
            targetGenres = listOf("Sci-Fi", "Adventure"),
            targetYear = 2021,
            candidates = listOf(selfByImdb, selfByTitle, weakMatch, strongSparse, mediumMatch, strongRich),
            sessionSeed = 77L,
            limit = 10,
        )

        // Excludes both self variants and deduplicates Arrival keeping richer metadata
        assertEquals(3, ranked.size)
        assertEquals(listOf("TT2543164", "tt1856101", "tt0107048"), ranked.map { it.imdbId })
        assertEquals("https://img/arrival.jpg", ranked.first().poster)
        assertEquals("8.9", ranked.first().rating)

        // Deterministic for identical seed
        val rankedAgain = SimilarTitlesLogic.rankSimilar(
            targetImdbId = "tt1160419",
            targetTitle = "Dune",
            targetType = "movie",
            targetGenres = listOf("Sci-Fi", "Adventure"),
            targetYear = 2021,
            candidates = listOf(weakMatch, strongSparse, mediumMatch, strongRich),
            sessionSeed = 77L,
            limit = 10,
        )
        assertEquals(ranked, rankedAgain)

        // Respects limit
        val limited = SimilarTitlesLogic.rankSimilar(
            targetImdbId = "tt1160419",
            targetTitle = "Dune",
            targetType = "movie",
            targetGenres = listOf("Sci-Fi", "Adventure"),
            targetYear = 2021,
            candidates = listOf(weakMatch, strongRich, mediumMatch),
            sessionSeed = 77L,
            limit = 2,
        )
        assertEquals(2, limited.size)
    }

    @Test
    fun parsesEngineCatalogShelvesResponseWithGenresAndPaginationMetadata() {
        val payload = JSONObject()
            .put("surface", "home")
            .put("source", "cinemeta")
            .put("totalShelves", 20)
            .put("offset", 0)
            .put("hasMoreShelves", true)
            .put(
                "genres",
                JSONArray()
                    .put(JSONObject().put("id", "").put("label", "All"))
                    .put(JSONObject().put("id", "Sci-Fi").put("label", "Sci-Fi")),
            )
            .put(
                "shelves",
                JSONArray().put(
                    JSONObject()
                        .put("id", "home_trending_movies")
                        .put("title", "Trending Movies")
                        .put("type", "movie")
                        .put("list", "top")
                        .put("genre", "")
                        .put("hasMore", true)
                        .put("nextSkip", 20)
                        .put(
                            "items",
                            JSONArray().put(
                                JSONObject()
                                    .put("imdbId", "tt1160419")
                                    .put("id", "imdb:tt1160419")
                                    .put("type", "movie")
                                    .put("title", "Dune")
                                    .put("year", 2021)
                                    .put("poster", "/v1/poster/tt1160419"),
                            ),
                        ),
                ),
            )

        val parsed = CatalogShelvesEngine.parseShelvesResponse(payload, "http://127.0.0.1:8174")
        assertEquals("home", parsed.surface)
        assertEquals(20, parsed.totalShelves)
        assertTrue(parsed.hasMoreShelves)
        assertEquals(listOf("" to "All", "Sci-Fi" to "Sci-Fi"), parsed.genres)
        assertEquals(1, parsed.shelves.size)
        val shelf = parsed.shelves.single()
        assertEquals("home_trending_movies", shelf.id)
        assertEquals(20, shelf.nextSkip)
        assertTrue(shelf.hasMore)
        assertEquals(1, shelf.items.size)
        assertEquals("tt1160419", shelf.items.single().imdbId)
        assertEquals("http://127.0.0.1:8174/v1/poster/tt1160419", shelf.items.single().poster)
    }
}
