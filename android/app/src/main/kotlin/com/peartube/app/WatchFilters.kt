package com.peartube.app

/**
 * What the Watch filters need to know about one item on Watch › Home (a title in the library, a recently watched
 * entry, an online shelf item). [kind] null: the item does not say. [genres] null: the catalog does not say, so a
 * genre filter never guesses it in.
 */
data class WatchFacts(val kind: LibraryKind?, val saved: Boolean, val genres: List<String>?)

/**
 * The whole filter state of Watch › Home: the kind pills (All · Movies · TV Shows · Clips), Saved, and the genre
 * chips. Every Home section keeps only the items [shows] accepts, and the empty state follows from them.
 */
data class WatchHomeFilter(
    val kind: WatchFilter = WatchFilter.All,
    val saved: Boolean = false,
    val genre: String = "",
) {
    /** The genre chips show under Movies and TV Shows, while Saved is off. */
    val genreChips: Boolean get() = genreChipsFor(kind, saved)

    fun shows(item: WatchFacts): Boolean {
        val kindOk = when (kind) {
            WatchFilter.All -> true
            WatchFilter.Movies -> item.kind == LibraryKind.Movie
            WatchFilter.Series -> item.kind == LibraryKind.Series
            WatchFilter.Clips -> item.kind == LibraryKind.Clip
        }
        return kindOk &&
            (!saved || item.saved) &&
            (genre.isEmpty() || item.genres.orEmpty().any { it.equals(genre, ignoreCase = true) })
    }

    companion object {
        private fun genreChipsFor(kind: WatchFilter, saved: Boolean) =
            !saved && (kind == WatchFilter.Movies || kind == WatchFilter.Series)

        /** The filter the controls describe: a genre counts only where its chips show. */
        fun of(kind: WatchFilter, saved: Boolean, genre: String) =
            WatchHomeFilter(kind, saved, if (genreChipsFor(kind, saved)) genre.trim() else "")
    }
}

/** A title is saved when this device holds at least one of its files ([isSaved]). */
fun savedTitle(tile: LibraryTile): Boolean = tile.saved > 0

/**
 * A title is on this phone when all of it is saved here ([isSaved]), the rule behind the title page's "On device" and
 * Listen's "Here". One saved version of a film or an episode is enough: a followed channel's other version of it must
 * not hide the copy this phone holds. [savedTitle] needs only one file, so a partly saved show is Saved but not here.
 */
fun onThisPhone(tile: LibraryTile): Boolean = tile.items.isNotEmpty() && if (tile.kind == LibraryKind.Album) {
    tile.items.all { isSaved(it.entry) }
} else {
    tile.items.groupBy { it.season to it.episode }.values.all { versions -> versions.any { isSaved(it.entry) } }
}

/** A title is watched when any of its files has a watch history entry; "Not watched" is the rest. */
fun watchedTitle(tile: LibraryTile, history: Map<String, WatchProgress>): Boolean =
    tile.items.any { it.entry.key in history }

/** A library title's facts for [WatchHomeFilter]; the relay catalog carries no genres. */
fun watchFacts(tile: LibraryTile): WatchFacts = WatchFacts(tile.kind, savedTitle(tile), genres = null)

/**
 * Where [tile] sits in catalog order: the latest index in [entryOrder] (position in `entries`) of its files, as
 * `latestOf` orders a channel's items. The catalog carries no date added yet, so this is the "Recently added" order.
 */
fun addedOrder(tile: LibraryTile, entryOrder: Map<String, Int>): Int =
    tile.items.maxOfOrNull { entryOrder[it.entry.key] ?: -1 } ?: -1

/** Catalog order of [entries] by key, for [addedOrder]. */
fun entryOrderOf(entries: List<Entry>): Map<String, Int> {
    val order = HashMap<String, Int>(entries.size)
    entries.forEachIndexed { i, e -> order[e.key] = i }
    return order
}
