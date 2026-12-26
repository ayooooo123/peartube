package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

class GlobalRadioEngineTest {
    private val nowMs = 1_750_000_000_000L

    private fun song(
        artist: String,
        title: String,
        videoId: String = "",
        playCount: Int = 1,
        ageDays: Long = 1L,
    ): SavedSongRecord = SavedSongRecord(
        id = canonicalSongId(title, artist, externalVideoId = videoId),
        title = title,
        artist = artist,
        externalVideoId = videoId,
        timestampMs = nowMs - ageDays * 86_400_000L,
        playCount = playCount,
    )

    private fun libraryRow(artist: String, title: String, key: String = "lib:$artist:$title"): TrackRow {
        val entry = Entry(
            key = key,
            id = key,
            title = "Album",
            size = 5_000_000L,
            sha256 = "abc",
            local = true,
            streamUrl = "http://127.0.0.1:8175/blob/$key",
            music = MusicMeta(title = title, artist = artist),
        )
        val item = TileItem(entry = entry, season = 1, episode = 1)
        val tile = LibraryTile(
            key = "album:$artist",
            kind = LibraryKind.Album,
            title = "Album",
            artist = artist,
            album = "Album",
            items = listOf(item),
            saved = 1,
            seed = 1L,
            hue = 120,
        )
        return TrackRow(album = tile, item = item)
    }

    private fun suggestion(
        videoId: String,
        artist: String,
        title: String,
        durationSecs: Int = 215,
    ): RadioTrackSuggestion = RadioTrackSuggestion(
        videoId = videoId,
        title = title,
        artist = artist,
        album = "Single",
        durationSecs = durationSecs,
        artUrl = "https://img.example/$videoId.jpg",
    )

    @Test
    fun strictNoveltyExcludesLibraryLikedAndRecentEvenWithNoisyYoutubeTitles() {
        val liked = listOf(song("Radiohead", "Weird Fishes", videoId = "vidLiked001", playCount = 5))
        val recent = listOf(song("Khruangbin", "Time (You and I)", videoId = "vidRecnt001", playCount = 2))
        val library = listOf(libraryRow("Daft Punk", "Digital Love"))

        val profile = GlobalRadioEngine.buildTasteProfile(
            likedSongs = liked,
            recentSongs = recent,
            favoriteArtists = emptyList(),
            libraryTracks = library,
            nowMs = nowMs,
        )
        val seed = RadioSeed(RadioSeedKind.CoreFavorite, artist = "Radiohead", title = "Weird Fishes", weight = 4.0)
        val candidates = listOf(
            // Known tracks disguised with YouTube edition/audio suffixes
            RadioCandidate(suggestion("vidDupLib01", "Daft Punk", "Digital Love (Official Audio)"), seed, 0),
            RadioCandidate(suggestion("vidDupLik01", "Radiohead", "Weird Fishes (Remastered 2023)"), seed, 1),
            RadioCandidate(suggestion("vidDupRec01", "Khruangbin", "Time (You and I) [Official Video]"), seed, 2),
            // Genuinely new discoveries
            RadioCandidate(suggestion("vidNovel001", "Air", "La Femme d'Argent"), seed, 3),
            RadioCandidate(suggestion("vidNovel002", "Zero 7", "In the Waiting Line"), seed, 4),
            RadioCandidate(suggestion("vidNovel003", "Parcels", "Tieduprightnow"), seed, 5),
            RadioCandidate(suggestion("vidNovel004", "Caribou", "Odessa"), seed, 6),
        )

        val ranked = GlobalRadioEngine.rankAndSequence(
            candidates = candidates,
            profile = profile,
            desiredCount = 10,
            nowMs = nowMs,
            rng = Random(42),
        )

        val titles = ranked.map { it.suggestion.title }
        assertEquals(4, ranked.size)
        assertFalse(titles.any { it.contains("Digital Love") })
        assertFalse(titles.any { it.contains("Weird Fishes") })
        assertFalse(titles.any { it.contains("Time (You and I)") })
        assertTrue(titles.containsAll(listOf("La Femme d'Argent", "In the Waiting Line", "Tieduprightnow", "Odessa")))
    }

    @Test
    fun multiSeedConsensusBullseyeWinsOpeningSlotOverSingleSeedPick() {
        val seedA = RadioSeed(RadioSeedKind.CoreFavorite, artist = "Daft Punk", title = "Veridis Quo", weight = 3.5)
        val seedB = RadioSeed(RadioSeedKind.CoreFavorite, artist = "Radiohead", title = "Reckoner", weight = 3.5)
        val profile = GlobalRadioEngine.buildTasteProfile(
            likedSongs = listOf(
                song("Daft Punk", "Veridis Quo", playCount = 4),
                song("Radiohead", "Reckoner", playCount = 4),
            ),
            recentSongs = emptyList(),
            favoriteArtists = emptyList(),
            libraryTracks = emptyList(),
            nowMs = nowMs,
        )

        val candidates = listOf(
            // Single-seed rank-0 pick
            RadioCandidate(suggestion("vidSingle01", "Justice", "Safe and Sound"), seedA, rankInPool = 0),
            // Brand-new track recommended independently by BOTH seeds (ranks 3 and 4)
            RadioCandidate(suggestion("vidConsen01", "Air", "Alone in Kyoto"), seedA, rankInPool = 3),
            RadioCandidate(suggestion("vidConsen01", "Air", "Alone in Kyoto"), seedB, rankInPool = 4),
            RadioCandidate(suggestion("vidOther001", "Massive Attack", "Teardrop"), seedB, rankInPool = 1),
        )

        val ranked = GlobalRadioEngine.rankAndSequence(
            candidates = candidates,
            profile = profile,
            desiredCount = 4,
            nowMs = nowMs,
            rng = Random(7),
        )

        assertEquals("Alone in Kyoto", ranked.first().suggestion.title)
        assertEquals(2, ranked.first().consensusCount)
        assertEquals("Matched from your favorites", ranked.first().reason)
    }

    @Test
    fun sequenceEnforcesArtistSpacingLibraryArtistCapAndNewArtistDiscovery() {
        // User already owns 6 tracks by "Heavy Owned Band" -> cap to at most 1 new track from them.
        val heavyLibrary = (1..6).map { i -> libraryRow("Heavy Owned Band", "Owned Track $i", "lib:h:$i") }
        val profile = GlobalRadioEngine.buildTasteProfile(
            likedSongs = listOf(song("Heavy Owned Band", "Owned Track 1", playCount = 5)),
            recentSongs = emptyList(),
            favoriteArtists = emptyList(),
            libraryTracks = heavyLibrary,
            nowMs = nowMs,
        )
        val seed = RadioSeed(RadioSeedKind.CoreFavorite, artist = "Heavy Owned Band", title = "Owned Track 1", weight = 4.0)

        val candidates = listOf(
            RadioCandidate(suggestion("vidHeavy001", "Heavy Owned Band", "Unheard B-Side 1"), seed, 0),
            RadioCandidate(suggestion("vidHeavy002", "Heavy Owned Band", "Unheard B-Side 2"), seed, 1),
            RadioCandidate(suggestion("vidHeavy003", "Heavy Owned Band", "Unheard B-Side 3"), seed, 2),
            RadioCandidate(suggestion("vidNewA0001", "New Artist A", "Song A1"), seed, 0, fromRelatedArtist = true),
            RadioCandidate(suggestion("vidNewA0002", "New Artist A", "Song A2"), seed, 1, fromRelatedArtist = true),
            RadioCandidate(suggestion("vidNewA0003", "New Artist A", "Song A3"), seed, 2, fromRelatedArtist = true),
            RadioCandidate(suggestion("vidNewB0001", "New Artist B", "Song B1"), seed, 1, fromRelatedArtist = true),
            RadioCandidate(suggestion("vidNewC0001", "New Artist C", "Song C1"), seed, 2, fromRelatedArtist = true),
            RadioCandidate(suggestion("vidNewD0001", "New Artist D", "Song D1"), seed, 3, fromRelatedArtist = true),
            RadioCandidate(suggestion("vidNewE0001", "New Artist E", "Song E1"), seed, 4, fromRelatedArtist = true),
        )

        val ranked = GlobalRadioEngine.rankAndSequence(
            candidates = candidates,
            profile = profile,
            desiredCount = 7,
            nowMs = nowMs,
            rng = Random(99),
        )

        assertEquals(7, ranked.size)
        // Zero back-to-back same artist
        for (i in 1 until ranked.size) {
            assertFalse(
                "Back-to-back same artist at $i: ${ranked[i].suggestion.artist}",
                fold(ranked[i].suggestion.artist) == fold(ranked[i - 1].suggestion.artist),
            )
        }
        val heavyCount = ranked.count { it.suggestion.artist == "Heavy Owned Band" }
        assertTrue("Expected at most 1 track for heavily-owned library artist, got $heavyCount", heavyCount <= 1)
        val newArtistCount = ranked.count { it.isNewArtist }
        assertTrue("Expected majority brand-new artists, got $newArtistCount/${ranked.size}", newArtistCount >= 5)
    }

    @Test
    fun quickSkipAndDislikeSuppressTrackAndPenalizeArtistInFutureBatches() {
        val feedback = TasteFeedbackSnapshot(
            artistAdjustments = mapOf(fold("Annoying Artist") to -4.0),
            suppressedTracks = mapOf(
                canonicalRadioTrackSignature("Okay Artist", "Skipped Song") to (nowMs + 86_400_000L),
            ),
        )
        val profile = GlobalRadioEngine.buildTasteProfile(
            likedSongs = listOf(song("Great Artist", "Favorite Hit", playCount = 3)),
            recentSongs = emptyList(),
            favoriteArtists = emptyList(),
            libraryTracks = emptyList(),
            feedback = feedback,
            nowMs = nowMs,
        )
        val seed = RadioSeed(RadioSeedKind.CoreFavorite, artist = "Great Artist", title = "Favorite Hit", weight = 3.0)
        val candidates = listOf(
            RadioCandidate(suggestion("vidBadArt01", "Annoying Artist", "Some Song"), seed, 0),
            RadioCandidate(suggestion("vidSkipTr01", "Okay Artist", "Skipped Song"), seed, 1),
            RadioCandidate(suggestion("vidGoodTr01", "Okay Artist", "Different Great Song"), seed, 2),
            RadioCandidate(suggestion("vidFresh001", "Fresh Artist", "Brand New Gem"), seed, 3),
        )

        val ranked = GlobalRadioEngine.rankAndSequence(
            candidates = candidates,
            profile = profile,
            feedback = feedback,
            desiredCount = 5,
            nowMs = nowMs,
            rng = Random(13),
        )

        val videoIds = ranked.map { it.suggestion.videoId }
        assertFalse("Heavily penalized artist must be filtered out", "vidBadArt01" in videoIds)
        assertFalse("Suppressed skipped song must be filtered out", "vidSkipTr01" in videoIds)
        assertTrue("vidGoodTr01" in videoIds)
        assertTrue("vidFresh001" in videoIds)
    }

    @Test
    fun junkFilterRejectsNonMusicAndHonorsUserPreferenceOverride() {
        assertTrue(GlobalRadioEngine.isLowQualityJunk("Song (Slowed + Reverb)", "Some DJ", 200))
        assertTrue(GlobalRadioEngine.isLowQualityJunk("Classic Hit (Karaoke Version)", "Backing Band", 210))
        assertTrue(GlobalRadioEngine.isLowQualityJunk("Artist Interview Podcast", "Radio Show", 300))
        assertTrue(GlobalRadioEngine.isLowQualityJunk("Short Skit", "Band", 40))
        assertTrue(GlobalRadioEngine.isLowQualityJunk("Full Album Mix", "Band", 3600))
        assertFalse(GlobalRadioEngine.isLowQualityJunk("Midnight City", "M83", 243))
        // If the user explicitly listens to nightcore, don't filter it out.
        assertFalse(
            GlobalRadioEngine.isLowQualityJunk(
                title = "Angel With A Shotgun (Nightcore)",
                artist = "Nightcore",
                durationSecs = 185,
                allowedKeywords = setOf("nightcore"),
            ),
        )
    }

    @Test
    fun selectDiverseSeedsSpansDistinctArtistsAndSubtitleNamesTopTaste() {
        val liked = listOf(
            song("Radiohead", "Nude", videoId = "vidSeed0001", playCount = 8, ageDays = 1),
            song("Radiohead", "Jigsaw Falling Into Place", videoId = "vidSeed0002", playCount = 7, ageDays = 2),
            song("Khruangbin", "White Gloves", videoId = "vidSeed0003", playCount = 6, ageDays = 3),
            song("Tame Impala", "Let It Happen", videoId = "vidSeed0004", playCount = 5, ageDays = 4),
        )
        val recent = listOf(
            song("Bonobo", "Kerala", videoId = "vidSeed0005", playCount = 3, ageDays = 0),
        )
        val followed = listOf(
            FavoriteArtistRecord(browseId = "UC_FOURTET", name = "Four Tet"),
        )
        val profile = GlobalRadioEngine.buildTasteProfile(
            likedSongs = liked,
            recentSongs = recent,
            favoriteArtists = followed,
            libraryTracks = emptyList(),
            nowMs = nowMs,
        )

        val seeds = GlobalRadioEngine.selectDiverseSeeds(profile, targetCount = 4, rng = Random(21))
        assertEquals(4, seeds.size)
        val distinctArtists = seeds.map { fold(it.artist) }.toSet()
        assertEquals("Every selected seed must belong to a distinct artist", 4, distinctArtists.size)

        val subtitle = GlobalRadioEngine.buildTasteSubtitle(profile)
        assertTrue("Expected subtitle to reference top taste artist, got: $subtitle", subtitle.contains("Radiohead"))
    }
}
