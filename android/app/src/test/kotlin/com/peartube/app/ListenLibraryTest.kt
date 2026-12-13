package com.peartube.app

import com.peartube.app.ui.HomeArtistCircleItem
import com.peartube.app.ui.listenArtistCells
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
                ListenGridCell.SuggestedHeading,
                ListenGridCell.Suggested(kindOfBlue),
                ListenGridCell.Suggested(okComputer),
            ),
            listenGridCells(catalog.albums, suggested, savedOnly = false),
        )
    }

    @Test
    fun ownedTracksStillListAndSuggestionsFollowThemWithoutDuplicates() {
        val catalog = LibraryCatalog.build(listOf(track("t1", 1, "So What"), track("t2", 2, "Freddie Freeloader")))
        val suggested = suggestedAlbumsNotOwned(catalog.albums, listOf(kindOfBlue, okComputer))

        assertEquals(listOf("So What", "Freddie Freeloader"), catalog.allTracks.map { it.name })
        assertEquals(listOf(okComputer), suggested)
        val cells = listenGridCells(catalog.albums, suggested, savedOnly = false)
        assertEquals(
            listOf(
                ListenGridCell.Owned(catalog.albums.single()),
                ListenGridCell.SuggestedHeading,
                ListenGridCell.Suggested(okComputer),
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
        val cells = listenGridCells(catalog.albums, listOf(okComputer), savedOnly = true)
        assertEquals(listOf(ListenGridCell.Owned(catalog.albums.single())), cells)
    }

    @Test
    fun savedOnlyKeepsSavedTracksOfAPartlySavedAlbum() {
        val catalog = LibraryCatalog.build(listOf(track("t1", 1, "So What"), track("t2", 2, "Freddie Freeloader", local = false)))
        fun names(savedOnly: Boolean) =
            listenTrackRows(catalog.albums, savedOnly, filter = "", sort = TrackSort.LibraryOrder, ascending = true).map { it.name }

        assertEquals(listOf("So What"), names(savedOnly = true))
        assertEquals(listOf("So What", "Freddie Freeloader"), names(savedOnly = false))
    }

    private fun artist(name: String, inLibrary: Boolean) =
        HomeArtistCircleItem(key = name, name = name, subtitle = "", artUrl = "", hue = 0, inLibrary = inLibrary, onClick = {})

    @Test
    fun ownedArtistsNeverSitUnderTheSuggestedHeading() {
        // Mixed ownership, as the Artists tab gets it when its library grid is empty: owned and suggested in one list.
        val miles = artist("Miles Davis", inLibrary = true)
        val radiohead = artist("Radiohead", inLibrary = false)
        val coltrane = artist("John Coltrane", inLibrary = true)
        val daftPunk = artist("Daft Punk", inLibrary = false)

        assertEquals(
            listOf(
                ListenGridCell.Owned(miles),
                ListenGridCell.Owned(coltrane),
                ListenGridCell.SuggestedHeading,
                ListenGridCell.Suggested(radiohead),
                ListenGridCell.Suggested(daftPunk),
            ),
            listenArtistCells(listOf(miles, radiohead, coltrane, daftPunk), savedOnly = false),
        )
        // Saved on device: the owned artists stay, and no suggestion appears.
        assertEquals(
            listOf(ListenGridCell.Owned(miles), ListenGridCell.Owned(coltrane)),
            listenArtistCells(listOf(miles, radiohead, coltrane, daftPunk), savedOnly = true),
        )
    }
}
