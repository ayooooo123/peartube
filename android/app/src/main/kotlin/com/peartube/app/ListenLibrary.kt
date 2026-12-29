package com.peartube.app

// The Listen tab's library views list only music the library holds. Discover suggestions that the user never saved
// stay apart: the Tracks tab never shows them, and the Albums tab shows them only after a "Suggested" heading.

/**
 * True when Listen shows one full-page "No music yet" message instead of its tabs: nothing in the library, no
 * Discover picks, and no saved songs. The Tracks tab keeps its own empty state, so that it can offer Explore music.
 */
fun listenShowsNoMusicPage(tab: ListenTab, hasLibraryMusic: Boolean, hasDiscoverMusic: Boolean, hasSavedSongs: Boolean): Boolean =
    tab != ListenTab.Tracks && !hasLibraryMusic && !hasDiscoverMusic && !hasSavedSongs

/**
 * The Tracks tab rows: library tracks only, never suggestions. With [savedOnly], keep each saved track, even when
 * the rest of its album is not saved.
 */
fun listenTrackRows(
    albums: List<LibraryTile>,
    savedOnly: Boolean,
    filter: String,
    sort: TrackSort,
    ascending: Boolean,
): List<TrackRow> {
    val rows = buildTrackRows(albums, filter, sort, ascending)
    return if (savedOnly) rows.filter { isSaved(it.entry) } else rows
}

/** False when no device has any song of this album. */
fun LibraryTile.isReachable(): Boolean = items.any { !noDeviceHasIt(it.entry) }

/** Where Play starts in a list: its first song that some device may have, or its first song when none has any. */
fun List<TrackItem>.firstToPlay(): Int = indexOfFirst { !noDeviceHasIt(it.entry) }.coerceAtLeast(0)

/**
 * What Shuffle all plays from the [listed] rows: every track that can play, whether it is on this phone or
 * streams from a peer. Locked and unavailable tracks drop out. When no device has any of them, the pool keeps
 * them, so that the player can say so.
 */
fun shuffleAllPool(listed: List<TrackRow>): List<TrackRow> =
    listed.filter { isPlayableMusicEntry(it.entry) }.ifEmpty { listed.filter { isListedSong(it.entry) } }

/**
 * The Albums and Artists grids with Saved on device on: every album that has at least one saved track. Each tile
 * stays as the catalog built it, so a partly saved album never gets the "Saved on device" label, its peek reads
 * "1 of 2 saved", and its actions cover the whole album.
 */
fun savedOnlyAlbums(albums: List<LibraryTile>): List<LibraryTile> =
    albums.filter { album -> album.items.any { isSaved(it.entry) } }

/** Suggested albums that the library does not already hold, in Discover order, at most [limit]. */
fun suggestedAlbumsNotOwned(
    owned: List<LibraryTile>,
    suggestions: List<SuggestedAlbum>,
    limit: Int = 12,
): List<SuggestedAlbum> {
    val ownedSigs = owned.filter { it.isReachable() }.mapTo(HashSet()) { "${fold(it.artist)}|${fold(it.album.ifBlank { it.title })}" }
    return suggestions.filter { "${fold(it.artist)}|${fold(it.title)}" !in ownedSigs }.take(limit)
}

/** One cell of a Listen library grid (Albums or Artists): an owned item, the Suggested heading, or a suggestion. */
sealed interface ListenGridCell<out O, out S> {
    data class Owned<O>(val item: O) : ListenGridCell<O, Nothing>
    data object SuggestedHeading : ListenGridCell<Nothing, Nothing>
    data class Suggested<S>(val item: S) : ListenGridCell<Nothing, S>
}

/**
 * A Listen library grid: every owned item without a label, then (unless [savedOnly]) the Suggested heading and the
 * suggestions. Only suggestions sit under the heading, so the grid never labels an owned item "Not in your library".
 */
fun <O, S> listenGridCells(owned: List<O>, suggested: List<S>, savedOnly: Boolean): List<ListenGridCell<O, S>> = buildList {
    owned.forEach { add(ListenGridCell.Owned(it)) }
    if (!savedOnly && suggested.isNotEmpty()) {
        add(ListenGridCell.SuggestedHeading)
        suggested.forEach { add(ListenGridCell.Suggested(it)) }
    }
}
