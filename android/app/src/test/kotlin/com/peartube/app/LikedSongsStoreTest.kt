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
}
