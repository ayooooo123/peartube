package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SearchRankingTest {

    @Test
    fun catchesCommonTyposTranspositionsAndMergedWords() {
        assertTrue(SearchRanking.matches("interstelar", "Interstellar"))
        assertTrue(SearchRanking.matches("batamn", "The Batman"))
        assertTrue(SearchRanking.matches("nick fuentse", "Nick Fuentes Explains"))
        assertTrue(SearchRanking.matches("nickfuentes", "Nick Fuentes"))
        assertTrue(SearchRanking.matches("radiohed", "Radiohead"))
        assertFalse(SearchRanking.matches("interstelar", "Cooking with Gordon Ramsay"))
    }

    @Test
    fun catchesPhoneticLookalikes() {
        assertEquals(SearchRanking.phoneticKey("phantom"), SearchRanking.phoneticKey("fantom"))
        assertEquals(SearchRanking.phoneticKey("chris"), SearchRanking.phoneticKey("kris"))
        assertTrue(SearchRanking.matches("fantom thread", "Phantom Thread"))
        assertTrue(SearchRanking.matches("nick fuentas", "Nick Fuentes"))
    }

    @Test
    fun ranksMainstreamRatedMoviesAboveObscureDocs() {
        val obscureDoc = CatalogBrowseItem(
            imdbId = "tt9999999",
            id = "imdb:tt9999999",
            type = "movie",
            title = "Batman Unmasked Fan Documentary",
            year = 2019,
            poster = "",
            rating = "",
        )
        val mainstream = CatalogBrowseItem(
            imdbId = "tt1877830",
            id = "imdb:tt1877830",
            type = "movie",
            title = "The Batman",
            year = 2022,
            poster = "https://images.metahub.space/poster/small/tt1877830/img",
            rating = "7.8",
        )
        val ranked = SearchRanking.rankCatalogItems("batman", listOf(obscureDoc, mainstream), emptySet())
        assertEquals("tt1877830", ranked.first().imdbId)
    }

    @Test
    fun suggestsDidYouMeanForMisspelledQuery() {
        val suggestion = SearchRanking.didYouMean(
            "interstelar",
            listOf("The Godfather", "Interstellar", "Inception"),
        )
        assertEquals("Interstellar", suggestion)
        assertNull(SearchRanking.didYouMean("interstellar", listOf("Interstellar")))
    }

    @Test
    fun parsesCompactSubscriberCounts() {
        assertEquals(21_500_000L, SearchRanking.parseCompactCount("21.5M subscribers"))
        assertEquals(450_000L, SearchRanking.parseCompactCount("450K"))
        assertEquals(0L, SearchRanking.parseCompactCount(""))
    }

    @Test
    fun exactTitleMatchScoresHigherThanSubstringAndFuzzy() {
        val exact = SearchRanking.textRelevance("interstellar", "Interstellar")
        val prefix = SearchRanking.textRelevance("interstellar", "Interstellar Overdrive Live")
        val fuzzy = SearchRanking.textRelevance("interstelar", "Interstellar")
        assertTrue("exact ($exact) > prefix ($prefix)", exact > prefix)
        assertTrue("fuzzy ($fuzzy) > 50", fuzzy > 50.0)
        assertNotNull(SearchRanking.didYouMean("radiohed", listOf("Radiohead", "Coldplay")))
    }

    @Test
    fun realCreatorBeatsTinyMemeMusicArtistAndNicknameMatches() {
        val memeArtist = YtmArtistSummary(
            browseId = "UCtiny",
            name = "Nick Fuentes",
            subscribers = "22 subscribers",
        )
        val realCreator = CreatorSuggestion(
            id = "rumble:c/nickjfuentes",
            source = "rumble",
            name = "Nicholas J. Fuentes",
            handle = "nickjfuentes",
            url = "https://rumble.com/c/nickjfuentes",
            avatarUrl = "",
            subscribers = "500K followers",
        )
        val top = SearchRanking.selectTopResult(
            query = "nick fuentes",
            matchedFilms = emptyList(),
            matchedAlbums = emptyList(),
            catalogItems = emptyList(),
            musicResult = YtmSearchResult("nick fuentes", artists = listOf(memeArtist)),
            creators = listOf(realCreator),
            videos = emptyList(),
            libraryImdbIds = emptySet(),
            followedIds = emptySet(),
            followedUrls = emptySet(),
        )
        assertTrue("Expected real Creator to beat 22-sub artist, got $top", top is UnifiedTopResult.Creator)
    }
}
