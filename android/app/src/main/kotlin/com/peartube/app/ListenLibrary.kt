package com.peartube.app

// The Listen tab's library views list only music the library holds. Discover suggestions that the user never saved
// stay apart: the Tracks tab never shows them, and the Albums tab shows them only after a "Suggested" heading.

/** Suggested albums that the library does not already hold, in Discover order, at most [limit]. */
fun suggestedAlbumsNotOwned(
    owned: List<LibraryTile>,
    suggestions: List<SuggestedAlbum>,
    limit: Int = 12,
): List<SuggestedAlbum> {
    val ownedSigs = owned.mapTo(HashSet()) { "${fold(it.artist)}|${fold(it.album.ifBlank { it.title })}" }
    return suggestions.filter { "${fold(it.artist)}|${fold(it.title)}" !in ownedSigs }.take(limit)
}

/** One cell of the Albums tab grid. */
sealed interface ListenAlbumCell {
    data class Owned(val album: LibraryTile) : ListenAlbumCell
    data object SuggestedHeading : ListenAlbumCell
    data class Suggested(val album: SuggestedAlbum) : ListenAlbumCell
}

/** The Albums tab grid: the owned albums, then (unless [savedOnly]) a Suggested heading and the suggestions. */
fun listenAlbumCells(
    owned: List<LibraryTile>,
    suggested: List<SuggestedAlbum>,
    savedOnly: Boolean,
): List<ListenAlbumCell> = buildList {
    owned.forEach { add(ListenAlbumCell.Owned(it)) }
    if (!savedOnly && suggested.isNotEmpty()) {
        add(ListenAlbumCell.SuggestedHeading)
        suggested.forEach { add(ListenAlbumCell.Suggested(it)) }
    }
}
