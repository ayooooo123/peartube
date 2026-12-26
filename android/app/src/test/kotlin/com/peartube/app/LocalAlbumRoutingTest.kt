package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LocalAlbumRoutingTest {
    private fun musicEntry(
        key: String,
        artist: String,
        album: String,
        trackTitle: String,
        trackNo: Int,
        local: Boolean,
        size: Long = 10_000_000L,
        cachedBytes: Long = if (local) size else 0L,
    ): Entry = Entry(
        key = key,
        id = "mb:${album.lowercase()}:s01e${trackNo.toString().padStart(2, '0')}",
        title = "$artist · $album",
        size = size,
        sha256 = "sha-$key",
        local = local,
        cachedBytes = cachedBytes,
        streamUrl = "",
        season = 1,
        episode = trackNo,
        seriesKey = "mb:${album.lowercase()}",
        baseTitle = "$artist · $album",
        music = MusicMeta(title = trackTitle, artist = artist),
    )

    @Test
    fun findAlbumByMetaMatchesCaseAndPunctuationInsensitivelyAndPrefersSaved() {
        val entries = listOf(
            musicEntry("k1", "System of a Down", "Toxicity", "Prison Song", 1, local = true),
            musicEntry("k2", "System of a Down", "Toxicity", "Needles", 2, local = true),
            musicEntry("k3", "System of a Down", "Mezmerize", "B.Y.O.B.", 2, local = false, cachedBytes = 0L),
        )
        val catalog = LibraryCatalog.build(entries)

        val matched = catalog.findAlbumByMeta("  TOXICITY ", "system of a down")
        assertEquals("Toxicity", matched?.album)
        assertEquals(2, matched?.saved)
        assertEquals(true, matched?.allSaved)

        val matchedByTitleOnly = catalog.findAlbumByMeta("Mezmerize")
        assertEquals("Mezmerize", matchedByTitleOnly?.album)

        assertNull(catalog.findAlbumByMeta("Toxicity", "Different Artist"))
        assertNull(catalog.findAlbumByMeta("Hypnotize", "System of a Down"))
    }
}
