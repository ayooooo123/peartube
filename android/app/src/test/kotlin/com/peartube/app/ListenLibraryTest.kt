package com.peartube.app

import com.peartube.app.ui.HomeArtistCircleItem
import com.peartube.app.ui.buildMusicArtists
import com.peartube.app.ui.listenArtistFallbackCells
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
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
    fun anAlbumThatNoDeviceHasDoesNotHideTheSuggestedCopy() {
        val gone = track("t1", 1, "So What", local = false).copy(swarmState = "settled", playable = false)
        val here = track("t2", 2, "Freddie Freeloader")
        fun suggested(vararg owned: Entry) = suggestedAlbumsNotOwned(LibraryCatalog.build(owned.toList()).albums, listOf(kindOfBlue))
        assertEquals("the library cannot play it", listOf(kindOfBlue), suggested(gone))
        assertEquals("one song of it is here", emptyList<SuggestedAlbum>(), suggested(gone, here))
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

    /** Calls the helper by name, so that this file also compiles, and fails, on code that has no Shuffle all. */
    @Suppress("UNCHECKED_CAST")
    private fun shufflePool(listed: List<TrackRow>): List<TrackRow> {
        val helper = Class.forName("com.peartube.app.ListenLibraryKt").methods.firstOrNull { it.name == "shuffleAllPool" }
        assertNotNull("there is no pool for Shuffle all", helper)
        return helper!!.invoke(null, listed) as List<TrackRow>
    }

    @Test
    fun shuffleAllDropsLockedAndUnavailableTracksAndKeepsTheListsNarrowing() {
        fun song(n: Int, local: Boolean = true) = albumTrack("album-a", n, "Artist A", "Album A", "Song $n", local)
        val catalog = LibraryCatalog.build(listOf(song(1), song(2, local = false), song(3)))
        fun pool(savedOnly: Boolean, filter: String) =
            shufflePool(listenTrackRows(catalog.albums, savedOnly, filter, TrackSort.LibraryOrder, ascending = true)).map { it.name }

        assertEquals("a track on another peer is in", listOf("Song 1", "Song 2", "Song 3"), pool(savedOnly = false, filter = ""))
        assertEquals(listOf("Song 1", "Song 3"), pool(savedOnly = true, filter = ""))
        assertEquals(listOf("Song 2"), pool(savedOnly = false, filter = "Song 2"))
        assertEquals(listOf("Song 3"), pool(savedOnly = true, filter = "Song 3"))
        assertEquals(emptyList<String>(), pool(savedOnly = false, filter = "no such words"))
        assertEquals(emptyList<TrackRow>(), shufflePool(emptyList()))

        val row = catalog.allTracks.first()
        val locked = row.copy(item = row.item.copy(entry = song(4).copy(locked = true)))
        val unavailable = row.copy(item = row.item.copy(entry = song(5).copy(swarmState = "settled", playable = false)))
        assertEquals(listOf(row), shufflePool(listOf(locked, row, unavailable)))
    }

    private fun albumTrack(rel: String, ep: Int, artist: String, album: String, title: String, local: Boolean) = Entry(
        key = "$rel-$ep",
        id = "mb:$rel:s01e0$ep",
        title = "$artist · $album",
        size = 30_000_000L,
        sha256 = "sha-$rel-$ep",
        local = local,
        cachedBytes = if (local) 30_000_000L else 0L,
        streamUrl = "http://127.0.0.1:8175/blob/$rel-$ep",
        season = 1,
        episode = ep,
        seriesKey = "mb:$rel",
        baseTitle = album,
        music = MusicMeta(title, artist),
    )

    @Test
    fun savedOnlyGridsKeepPartlySavedAlbumsAsTheyAre() {
        val catalog = LibraryCatalog.build(
            listOf(
                // Mixed: one saved track, one unsaved.
                albumTrack("kob", 1, "Miles Davis", "Kind of Blue", "So What", local = true),
                albumTrack("kob", 2, "Miles Davis", "Kind of Blue", "Freddie Freeloader", local = false),
                // All saved.
                albumTrack("gs", 1, "John Coltrane", "Giant Steps", "Giant Steps", local = true),
                albumTrack("gs", 2, "John Coltrane", "Giant Steps", "Cousin Mary", local = true),
                // None saved.
                albumTrack("ir", 1, "Radiohead", "In Rainbows", "15 Step", local = false),
            ),
        )
        val before = catalog.albums.toList()
        val byName = catalog.albums.associateBy { it.album }

        val grid = savedOnlyAlbums(catalog.albums)

        assertEquals(setOf("Kind of Blue", "Giant Steps"), grid.map { it.album }.toSet())
        assertEquals(setOf("John Coltrane", "Miles Davis"), buildArtists(grid).map { it.name }.toSet())
        // The partly saved album is the catalog's own tile: both tracks, still "1 of 2 saved", never "Saved on device".
        val mixed = grid.single { it.album == "Kind of Blue" }
        assertTrue(mixed === byName.getValue("Kind of Blue"))
        assertEquals(listOf("So What", "Freddie Freeloader"), mixed.toTrackItems().map { it.title })
        assertEquals("1 of 2 saved" to false, tileStateLabel(mixed))
        assertEquals("Saved on device" to true, tileStateLabel(grid.single { it.album == "Giant Steps" }))
        // The catalog itself does not change.
        assertEquals(before, catalog.albums)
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
            listenArtistFallbackCells(listOf(miles, radiohead, coltrane, daftPunk), savedOnly = false),
        )
    }

    @Test
    fun savedOnlyArtistsTabNeverFallsBackToArtistsWithoutSavedMusic() {
        val daftPunk = SuggestedArtist(name = "Daft Punk", genre = "Electronic", artUrl = "")
        fun fallbackNames(catalog: LibraryCatalog, savedOnly: Boolean) =
            listenArtistFallbackCells(buildMusicArtists(catalog, listOf(daftPunk), {}, {}), savedOnly).map { cell ->
                when (cell) {
                    is ListenGridCell.Owned -> "owned:${cell.item.name}"
                    ListenGridCell.SuggestedHeading -> "heading"
                    is ListenGridCell.Suggested -> "suggested:${cell.item.name}"
                }
            }
        val unsaved = LibraryCatalog.build(listOf(albumTrack("ir", 1, "Radiohead", "In Rainbows", "15 Step", local = false)))
        val partlySaved = LibraryCatalog.build(
            listOf(
                albumTrack("ir", 1, "Radiohead", "In Rainbows", "15 Step", local = false),
                albumTrack("kob", 1, "Miles Davis", "Kind of Blue", "So What", local = true),
                albumTrack("kob", 2, "Miles Davis", "Kind of Blue", "Freddie Freeloader", local = false),
            ),
        )

        // Empty control: nothing saved. The saved library grid is empty, and its fallback shows no artist either.
        assertEquals(emptyList<ArtistGroup>(), buildArtists(savedOnlyAlbums(unsaved.albums)))
        assertEquals(emptyList<String>(), fallbackNames(unsaved, savedOnly = true))
        // Non-empty control: one saved track keeps its artist in the saved library grid, and only that artist.
        assertEquals(listOf("Miles Davis"), buildArtists(savedOnlyAlbums(partlySaved.albums)).map { it.name })
        // Saved on device off: the fallback still lists the library artist unlabelled, then the suggestion.
        assertEquals(listOf("owned:Radiohead", "heading", "suggested:Daft Punk"), fallbackNames(unsaved, savedOnly = false))
    }
}
