package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Keeps only non-obvious cross-source contracts that are hard to isolate deterministically in
 * device E2E tests (unifying stream + local FLAC identities and preferring local copies on play).
 */
class LikedSongsStoreTest {

    @Test
    fun canonicalSongIdUnifiesLibraryAndExternalCopies() {
        val streamId = canonicalSongId(
            title = "So What",
            artist = "Miles Davis",
            entryKey = "ext:ytm:ylXk1LBvIqU",
            externalVideoId = "ylXk1LBvIqU",
        )
        val flacId = canonicalSongId(
            title = "  So   What ",
            artist = "miles davis",
            entryKey = "k:album:kindofblue:s01e01",
        )
        assertEquals(streamId, flacId)
        assertTrue(streamId.startsWith("sig:"))
    }

    @Test
    fun playableResolutionPrefersLocalLibraryCopyOverStream() {
        val localEntry = Entry(
            key = "k:local:sowhat",
            id = "album:kob:s01e01",
            title = "Kind of Blue",
            size = 45_000_000L,
            sha256 = "abc",
            local = true,
            streamUrl = "http://127.0.0.1:8174/v1/blob/k:local:sowhat",
            music = MusicMeta(title = "So What", artist = "Miles Davis"),
            season = 1,
            episode = 1,
        )
        val catalog = LibraryCatalog.build(listOf(localEntry))
        val likedStream = SavedSongRecord(
            id = canonicalSongId("So What", "Miles Davis", externalVideoId = "ylXk1LBvIqU"),
            title = "So What",
            artist = "Miles Davis",
            album = "Kind of Blue",
            artUrl = "https://example.com/kob.jpg",
            externalVideoId = "ylXk1LBvIqU",
            externalStreamSource = "Streaming",
        )
        val playable = likedStream.toPlayableTrackItem(catalog)
        assertFalse(playable.isExternalStream)
        assertEquals("k:local:sowhat", playable.key)
        assertEquals("https://example.com/kob.jpg", playable.artUrl)
    }

    @Test
    fun favoriteArtistsPersistAndBlendIntoLikedSongsWithoutDuplicates() {
        val songA = SavedSongRecord(
            id = canonicalSongId("Payback", "Delete", externalVideoId = "vidPayback01"),
            title = "Payback",
            artist = "Delete",
            externalVideoId = "vidPayback01",
            timestampMs = 100L,
        )
        val songB = SavedSongRecord(
            id = canonicalSongId("Formula", "Delete", externalVideoId = "vidFormula02"),
            title = "Formula",
            artist = "Delete",
            externalVideoId = "vidFormula02",
            timestampMs = 90L,
        )
        val deleteArtist = FavoriteArtistRecord(
            browseId = "UCA2FXEWJelEn11VtIVlpnJA",
            name = "Delete",
            subscribers = "2.31K subscribers",
            songs = listOf(songA, songB),
        )

        val (followed, nowFav) = FavoriteArtistReducer.toggleFavorite(emptyList(), deleteArtist, nowMs = 500L)
        assertTrue(nowFav)
        assertEquals(1, followed.size)
        assertTrue(FavoriteArtistReducer.isFavorited(followed, "UCA2FXEWJelEn11VtIVlpnJA", "Delete"))

        val roundTrip = FavoriteArtistReducer.decode(FavoriteArtistReducer.encode(followed))
        assertEquals(1, roundTrip.size)
        assertEquals(listOf(songA.id, songB.id), roundTrip[0].songs.map { it.id })

        // Off: only individually liked songs appear.
        val likedOnly = FavoriteArtistReducer.mergeLikedWithFollowedArtists(listOf(songA), roundTrip, includeFollowed = false)
        assertEquals(listOf(songA.id), likedOnly.map { it.id })

        // On: followed artist's remaining songs blend in with zero duplicates.
        val blended = FavoriteArtistReducer.mergeLikedWithFollowedArtists(listOf(songA), roundTrip, includeFollowed = true)
        assertEquals(listOf(songA.id, songB.id), blended.map { it.id })

        val (unfollowed, afterToggle) = FavoriteArtistReducer.toggleFavorite(roundTrip, deleteArtist)
        assertFalse(afterToggle)
        assertTrue(unfollowed.isEmpty())
    }
}
