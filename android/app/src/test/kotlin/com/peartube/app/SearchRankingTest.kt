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

    @Test
    fun officialRumbleCreatorCrushesYouTubeTopicUpdatesAndReactionVideos() {
        val ytTopic = CreatorSuggestion(
            id = "youtube:UCtopic",
            source = "youtube",
            name = "Nick Fuentes - Topic",
            handle = "",
            url = "https://www.youtube.com/channel/UCtopic",
            avatarUrl = "https://yt.example/topic.jpg",
            subscribers = "120 subscribers",
            verified = false,
        )
        val rumbleUpdates = CreatorSuggestion(
            id = "rumble:c/NickFuentesUpdates",
            source = "rumble",
            name = "Nick Fuentes Updates",
            handle = "@NickFuentesUpdates",
            url = "https://rumble.com/c/NickFuentesUpdates",
            avatarUrl = "https://rumble.example/updates.jpg",
            subscribers = "187,563 followers",
            verified = true,
        )
        val rumbleOfficial = CreatorSuggestion(
            id = "rumble:c/nickjfuentes",
            source = "rumble",
            name = "Nicholas J. Fuentes",
            handle = "@nickjfuentes",
            url = "https://rumble.com/c/nickjfuentes",
            avatarUrl = "https://rumble.example/official.png",
            subscribers = "733,409 followers",
            verified = true,
        )
        val reactionVideo = DiscoverItem(
            id = "youtube:abc12345678",
            source = "youtube",
            title = "Nick Fuentes EXPLODES On Tucker Carlson...",
            creatorName = "Bless God Studios",
            url = "https://www.youtube.com/watch?v=abc12345678",
            thumbnail = "/v1/discover/thumb/abc",
            durationSec = 860L,
        )

        val rankedCreators = SearchRanking.rankCreators(
            query = "nick fuentes",
            creators = listOf(ytTopic, rumbleUpdates, rumbleOfficial),
            followedIds = emptySet(),
            followedUrls = emptySet(),
        )
        assertEquals("rumble:c/nickjfuentes", rankedCreators.first().id)
        assertEquals("youtube:UCtopic", rankedCreators.last().id)

        val top = SearchRanking.selectTopResult(
            query = "nick fuentes",
            matchedFilms = emptyList(),
            matchedAlbums = emptyList(),
            catalogItems = emptyList(),
            musicResult = YtmSearchResult("nick fuentes"),
            creators = rankedCreators,
            videos = listOf(reactionVideo),
            libraryImdbIds = emptySet(),
            followedIds = emptySet(),
            followedUrls = emptySet(),
        )
        assertTrue("Expected official Rumble creator hero, got $top", top is UnifiedTopResult.Creator)
        assertEquals("rumble:c/nickjfuentes", (top as UnifiedTopResult.Creator).suggestion.id)
    }

    @Test
    fun interstellarMovieBeatsSoundtrackTrack() {
        val movie = CatalogBrowseItem(
            imdbId = "tt0816692",
            id = "imdb:tt0816692",
            type = "movie",
            title = "Interstellar",
            year = 2014,
            poster = "https://images.metahub.space/poster/small/tt0816692/img",
            rating = "8.7",
        )
        val soundtrackSong = YtmSongItem(
            videoId = "ost12345678",
            title = "Stay (From \"Interstellar\")",
            artist = "Hans Zimmer",
            album = "Interstellar (Original Motion Picture Soundtrack)",
            durationText = "6:52",
            playsText = "120M plays",
            artUrl = "https://yt.example/ost.jpg",
        )
        val top = SearchRanking.selectTopResult(
            query = "interstellar",
            matchedFilms = emptyList(),
            matchedAlbums = emptyList(),
            catalogItems = listOf(movie),
            musicResult = YtmSearchResult("interstellar", songs = listOf(soundtrackSong)),
            creators = emptyList(),
            videos = emptyList(),
            libraryImdbIds = emptySet(),
            followedIds = emptySet(),
            followedUrls = emptySet(),
        )
        assertTrue("Expected Movie hero, got $top", top is UnifiedTopResult.CatalogMovie)
    }

    @Test
    fun preflightSpellingCorrectionValidatesTyposOnly() {
        assertTrue(SearchRanking.isSpellingCorrection("nivk fuentes", "nick fuentes"))
        assertTrue(SearchRanking.isSpellingCorrection("interstelar", "interstellar"))
        assertTrue(SearchRanking.isSpellingCorrection("radiohed", "radiohead"))
        assertFalse(SearchRanking.isSpellingCorrection("nick fuentes", "nick fuentes"))
        assertFalse(SearchRanking.isSpellingCorrection("nick fuentes", "nick fuentes debate"))
        assertFalse(SearchRanking.isSpellingCorrection("batman", "batman begins"))
    }

    @Test
    fun rankMusicResultRanksEstablishedArtistAboveZeroSubscriberStub() {
        val stub = YtmArtistSummary(
            browseId = "UCstub000000000000000001",
            name = "Delete",
            subscribers = "",
            artUrl = "https://yt3.googleusercontent.com/stub",
        )
        val established = YtmArtistSummary(
            browseId = "UCA2FXEWJelEn11VtIVlpnJA",
            name = "Delete",
            subscribers = "2.31K subscribers",
            artUrl = "https://yt3.googleusercontent.com/delete",
        )
        val ranked = SearchRanking.rankMusicResult(
            "delete",
            YtmSearchResult(query = "delete", artists = listOf(stub, established)),
        )
        assertEquals("UCA2FXEWJelEn11VtIVlpnJA", ranked.artists.first().browseId)
    }
}
