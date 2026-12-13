package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// Discover suggestions (the built-in "Essential" picks) must never look like music the user holds.
class ListenLibraryTest {
    private fun track(key: String, ep: Int, title: String, local: Boolean = true) = Entry(
        key = key,
        id = "mb:kob:s01e0$ep",
        title = "Miles Davis · Kind of Blue",
        size = 30_000_000L,
        sha256 = "sha-$key",
        local = local,
        cachedBytes = if (local) 30_000_000L else 0L,
        streamUrl = "http://127.0.0.1:8175/blob/$key",
        season = 1,
        episode = ep,
        seriesKey = "mb:kob",
        baseTitle = "Kind of Blue",
        music = MusicMeta(title, "Miles Davis"),
    )

    private val kindOfBlue = SuggestedAlbum(title = "Kind of Blue", artist = "Miles Davis", year = "1959", artUrl = "")
    private val okComputer = SuggestedAlbum(title = "OK Computer", artist = "Radiohead", year = "1997", artUrl = "")

    @Test
    fun emptyLibraryShowsSuggestionsOnlyUnderTheSuggestedHeading() {
        val catalog = LibraryCatalog.build(emptyList())
        val suggested = suggestedAlbumsNotOwned(catalog.albums, listOf(kindOfBlue, okComputer))

        assertEquals(emptyList<TrackRow>(), catalog.allTracks)
        assertEquals(
            listOf(
                ListenAlbumCell.SuggestedHeading,
                ListenAlbumCell.Suggested(kindOfBlue),
                ListenAlbumCell.Suggested(okComputer),
            ),
            listenAlbumCells(catalog.albums, suggested, savedOnly = false),
        )
    }

    @Test
    fun ownedTracksStillListAndSuggestionsFollowThemWithoutDuplicates() {
        val catalog = LibraryCatalog.build(listOf(track("t1", 1, "So What"), track("t2", 2, "Freddie Freeloader")))
        val suggested = suggestedAlbumsNotOwned(catalog.albums, listOf(kindOfBlue, okComputer))

        assertEquals(listOf("So What", "Freddie Freeloader"), catalog.allTracks.map { it.name })
        assertEquals(listOf(okComputer), suggested)
        val cells = listenAlbumCells(catalog.albums, suggested, savedOnly = false)
        assertEquals(
            listOf(
                ListenAlbumCell.Owned(catalog.albums.single()),
                ListenAlbumCell.SuggestedHeading,
                ListenAlbumCell.Suggested(okComputer),
            ),
            cells,
        )
    }

    @Test
    fun emptyListenReachesTheTracksEmptyStateInsteadOfTheNoMusicPage() {
        // Nothing in the library, no Discover picks (for example private routing), and no saved songs.
        assertFalse(listenShowsNoMusicPage(ListenTab.Tracks, hasLibraryMusic = false, hasDiscoverMusic = false, hasSavedSongs = false))
        assertTrue(listenShowsNoMusicPage(ListenTab.ForYou, hasLibraryMusic = false, hasDiscoverMusic = false, hasSavedSongs = false))
        assertFalse(listenShowsNoMusicPage(ListenTab.ForYou, hasLibraryMusic = false, hasDiscoverMusic = true, hasSavedSongs = false))
        assertFalse(listenShowsNoMusicPage(ListenTab.Albums, hasLibraryMusic = true, hasDiscoverMusic = false, hasSavedSongs = false))
    }

    @Test
    fun savedOnlyViewShowsNoSuggestions() {
        val catalog = LibraryCatalog.build(listOf(track("t1", 1, "So What")))
        val cells = listenAlbumCells(catalog.albums, listOf(okComputer), savedOnly = true)
        assertTrue(cells.all { it is ListenAlbumCell.Owned })
        assertEquals(1, cells.size)
    }
}
